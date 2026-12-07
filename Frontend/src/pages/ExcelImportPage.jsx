import { useState, useMemo, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { importInvoices, importBills } from '../api/import.api';
import Loader from '../components/Loader';
import ErrorMessage from '../components/ErrorMessage';
import PeriodSelector from '../components/PeriodSelector';
import { SegmentedControl } from '../components/ui/SegmentedControl';
import { getLastMonthPeriod } from '../utils/validators';
import {
  parseFlipkartGstrReport,
  buildFlipkartImportPayload,
  resolveIndianStateCode
} from '../utils/flipkartImportParser';

const SAMPLE_SALES = [
  {
    'Invoice Number': 'INV-001',
    'Invoice Date': '30-10-2026',
    'Document Type': 'INVOICE',
    'Customer Name': 'om enterprises',
    'Customer GSTIN': '06AAHBP8621K1ZR',
    'Customer Address': 'Plot 45, Phase 1, Industrial Area, Gurugram, Haryana',
    'Place of Supply': '06',
    'Item Name': 'BOPP TAPE',
    'HSN/SAC': '5603',
    'Unit (UQC)': 'PCS',
    'Quantity': 1,
    'Rate': 100,
    'Discount': 0,
    'Taxable Amount': 100,
    'GST Rate (%)': 18,
    'IGST Amount': 0,
    'CGST Amount': 9,
    'SGST Amount': 9,
    'Cess Amount': 0,
    'Tax Preference': 'TAXABLE',
    'E-Commerce Table': '',
    'E-Com Operator GSTIN': '',
    'Total Amount': 118
  },
  {
    'Invoice Number': 'CN-001',
    'Invoice Date': '30-10-2026',
    'Document Type': 'CREDIT_NOTE',
    'Customer Name': 'Rahul Retail',
    'Customer GSTIN': '',
    'Customer Address': 'Shop 12, Main Market, Faridabad, Haryana',
    'Place of Supply': '06',
    'Item Name': 'Office Chair',
    'HSN/SAC': '9403',
    'Unit (UQC)': 'NOS',
    'Quantity': 1,
    'Rate': 500,
    'Discount': 0,
    'Taxable Amount': 500,
    'GST Rate (%)': 18,
    'IGST Amount': 0,
    'CGST Amount': 45,
    'SGST Amount': 45,
    'Cess Amount': 0,
    'Tax Preference': 'TAXABLE',
    'E-Commerce Table': 'SUPECOM_52',
    'E-Com Operator GSTIN': '06AACCF0683K1ZL',
    'Total Amount': 590
  }
];

const SAMPLE_PURCHASES = [
  {
    'Bill Number': 'BILL-001',
    'Bill Date': '30-10-2026',
    'Document Type': 'INVOICE',
    'Category': 'Inventory',
    'Vendor Name': 'Godrej Supplies Ltd',
    'Vendor GSTIN': '06AAACG1234D1Z9',
    'Vendor State': '06',
    'Place of Supply': '06',
    'Item Name': 'Raw Metal Sheets',
    'HSN/SAC': '7208',
    'Unit (UQC)': 'PCS',
    'Quantity': 10,
    'Rate': 350,
    'Discount': 0,
    'Taxable Amount': 3500,
    'GST Rate (%)': 18,
    'Tax Preference': 'TAXABLE',
    'IGST Amount': 0,
    'CGST Amount': 315,
    'SGST Amount': 315,
    'Cess Rate (%)': 0,
    'Cess Amount': 0,
    'Total Amount': 4130,
    'RCM': false,
    'ITC Eligible': true
  }
];

export default function ExcelImportPage() {
  const { user } = useAuth();
  const [importType, setImportType] = useState('sales'); // 'sales' | 'bills'
  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState(null);
  const [parsedRows, setParsedRows] = useState([]);
  const [flipkartReport, setFlipkartReport] = useState(null);
  const [flipkartPeriod, setFlipkartPeriod] = useState(() => getLastMonthPeriod());
  const [skipDuplicates, setSkipDuplicates] = useState(true);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const fileInputRef = useRef(null);
  const activeReaderRef = useRef(null);
  const mountedRef = useRef(true);
  const fileReadIdRef = useRef(0);
  const revokeTimerRef = useRef(null);
  const importLockRef = useRef(false);
  const sellerGstinFallback = user?.currentWorkspace?.gstin || user?.gstin || '';
  const sellerStateCode = resolveIndianStateCode(user?.currentWorkspace?.stateCode, '');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (activeReaderRef.current && activeReaderRef.current.readyState === FileReader.LOADING) {
        activeReaderRef.current.abort();
      }
      if (revokeTimerRef.current) {
        clearTimeout(revokeTimerRef.current);
      }
    };
  }, []);

  const flipkartPrepared = useMemo(() => {
    if (!flipkartReport) return null;
    return buildFlipkartImportPayload(flipkartReport, {
      period: flipkartPeriod,
      sellerGstinFallback
    });
  }, [flipkartReport, flipkartPeriod, sellerGstinFallback]);

  const salesDistribution = useMemo(() => {
    if (importType !== 'sales' || parsedRows.length === 0) return null;
    const b2bRows = [];
    const b2clRows = [];
    const b2csRows = [];
    const cdnrRows = [];
    const expRows = [];
    const nilRows = [];
    const ecomRows = [];

    for (const row of parsedRows) {
      if (!row || typeof row !== 'object') continue;
      const docType = String(row['Document Type'] || row['documentType'] || 'INVOICE').toUpperCase();
      const rawPos = String(
        row['Place of Supply'] ||
        row['Delivered State Code'] ||
        row['Delivered State (PoS)'] ||
        row['pos'] ||
        ''
      ).trim();
      const pos = resolveIndianStateCode(rawPos, rawPos);
      const gstin = String(row['Customer GSTIN'] || row['customerGstin'] || '').trim().toUpperCase();
      const rawAmount = row['Total Amount'] ?? row['totalAmount'] ?? 0;
      const totalAmount =
        typeof rawAmount === 'number'
          ? (Number.isFinite(rawAmount) ? rawAmount : 0)
          : (parseFloat(String(rawAmount).replace(/[^0-9.-]/g, '')) || 0);
      const taxPref = String(row['Tax Preference'] || row['taxPreference'] || 'TAXABLE').trim().toUpperCase();
      const ecomTable = String(row['E-Commerce Table'] || row['ecomReportingTable'] || '').trim().toUpperCase();
      const ecomOp = String(row['E-Com Operator GSTIN'] || row['ecomOperatorGstin'] || '').trim();

      if (ecomTable || ecomOp) {
        ecomRows.push(row);
      }

      if (docType === 'CREDIT_NOTE' || docType === 'DEBIT_NOTE') {
        cdnrRows.push(row);
      } else if (pos === '96' || String(row['isExport'] || row['Is Export']).toLowerCase() === 'true') {
        expRows.push(row);
      } else if (['NIL', 'EXEMPT', 'NON_GST'].includes(taxPref)) {
        nilRows.push(row);
      } else if (ecomTable === 'SUPECOM_95' || ecomTable === 'ECOM_95') {
        // Handled strictly in Table 14(b) / Table 15
      } else if (gstin.length === 15) {
        b2bRows.push(row);
      } else if (totalAmount > 100000 && pos.length === 2 && (!sellerStateCode || pos !== sellerStateCode)) {
        b2clRows.push(row);
      } else {
        b2csRows.push(row);
      }
    }

    return { b2bRows, b2clRows, b2csRows, cdnrRows, expRows, nilRows, ecomRows };
  }, [importType, parsedRows, sellerStateCode]);

  const previewHeaders = useMemo(
    () => (parsedRows.length > 0 ? Object.keys(parsedRows[0] || {}).slice(0, 6) : []),
    [parsedRows]
  );

  const resetState = () => {
    fileReadIdRef.current += 1;
    if (activeReaderRef.current && activeReaderRef.current.readyState === FileReader.LOADING) {
      activeReaderRef.current.abort();
    }
    setSelectedFile(null);
    setParsedRows([]);
    setFlipkartReport(null);
    setError(null);
    setResult(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleDrag = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dragenter' || e.type === 'dragover') setDragActive(true);
    else if (e.type === 'dragleave') setDragActive(false);
  };

  const processFile = (file) => {
    if (!file) return;
    if (!/\.(xlsx|xls|csv)$/i.test(file.name || '')) {
      setError(new Error('Unsupported file format. Please upload an .xlsx, .xls, or .csv file.'));
      return;
    }

    setSelectedFile(file);
    setError(null);
    setResult(null);

    if (activeReaderRef.current && activeReaderRef.current.readyState === FileReader.LOADING) {
      activeReaderRef.current.abort();
    }

    const readId = ++fileReadIdRef.current;
    const reader = new FileReader();
    activeReaderRef.current = reader;
    reader.onload = async (event) => {
      try {
        const XLSX = await import('xlsx');
        if (!mountedRef.current || readId !== fileReadIdRef.current) return;

        const data = new Uint8Array(event.target.result);
        const workbook = XLSX.read(data, { type: 'array', cellDates: true });
        const firstSheetName = workbook.SheetNames[0];
        if (!firstSheetName) {
          throw new Error('Workbook contains no sheets or readable data.');
        }

        if (importType === 'sales') {
          const fkParsed = parseFlipkartGstrReport(workbook, XLSX);
          if (fkParsed) {
            setFlipkartReport(fkParsed);
            setParsedRows([]);
            return;
          }
        }

        setFlipkartReport(null);
        const worksheet = workbook.Sheets[firstSheetName];
        // defval: '' ensures empty cells become empty strings, not undefined
        const rows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });
        if (!rows || rows.length === 0) {
          setError(new Error('The uploaded file is empty or missing data rows.'));
        } else {
          setParsedRows(rows);
        }
      } catch (err) {
        if (!mountedRef.current || readId !== fileReadIdRef.current) return;
        setError(new Error('Failed to read spreadsheet: ' + (err?.message || 'Unknown parse error')));
      }
    };
    reader.onerror = () => {
      if (!mountedRef.current || readId !== fileReadIdRef.current) return;
      setError(new Error('Failed to read file from disk.'));
    };
    reader.readAsArrayBuffer(file);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      processFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e) => {
    if (e.target.files && e.target.files[0]) {
      processFile(e.target.files[0]);
    }
  };

  const handleImport = async () => {
    if (importLockRef.current) return;

    if (flipkartReport && flipkartPrepared) {
      if (flipkartPrepared.rows.length === 0 && flipkartPrepared.docSeries.length === 0) {
        setError(new Error('No net taxable supplies or document series found in this Flipkart report.'));
        return;
      }
      importLockRef.current = true;
      setLoading(true);
      setError(null);
      setResult(null);
      try {
        const res = await importInvoices(flipkartPrepared.rows, {
          skipDuplicates,
          docSeries: flipkartPrepared.docSeries,
          sellerGstin: flipkartReport.sellerGstin || ''
        });
        if (mountedRef.current) setResult(res);
      } catch (err) {
        if (mountedRef.current) setError(err);
      } finally {
        importLockRef.current = false;
        if (mountedRef.current) setLoading(false);
      }
      return;
    }

    if (parsedRows.length === 0) return;
    importLockRef.current = true;
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      let res;
      if (importType === 'sales') {
        res = await importInvoices(parsedRows, { skipDuplicates });
      } else {
        res = await importBills(parsedRows, { skipDuplicates });
      }
      if (mountedRef.current) setResult(res);
    } catch (err) {
      if (mountedRef.current) setError(err);
    } finally {
      importLockRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  };

  const handleDownload = async (format = 'xlsx') => {
    try {
      const isSales = importType === 'sales';
      const filename = isSales
        ? `sales_invoices_sample_template.${format}`
        : `purchase_bills_sample_template.${format}`;
      const data = isSales ? SAMPLE_SALES : SAMPLE_PURCHASES;
      const sheetName = isSales ? 'Sales Invoices' : 'Purchase Bills';

      // Lightweight native CSV download without loading xlsx bundle
      if (format === 'csv') {
        const headers = Object.keys(data[0] || {});
        const csvLines = [
          headers.map((h) => `"${String(h).replace(/"/g, '""')}"`).join(','),
          ...data.map((row) =>
            headers.map((h) => `"${String(row[h] ?? '').replace(/"/g, '""')}"`).join(',')
          ),
        ];
        const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        if (revokeTimerRef.current) clearTimeout(revokeTimerRef.current);
        revokeTimerRef.current = setTimeout(() => URL.revokeObjectURL(url), 1000);
        return;
      }

      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(data);
      const standardCols = [
        { wch: 16 }, // Invoice/Bill Number
        { wch: 14 }, // Date
        { wch: 16 }, // Document Type
        { wch: 22 }, // Party Name
        { wch: 18 }, // Party GSTIN
        { wch: 16 }, // Place of Supply
        { wch: 22 }, // Item Name
        { wch: 12 }, // HSN/SAC
        { wch: 12 }, // Unit (UQC)
        { wch: 10 }, // Quantity
        { wch: 10 }, // Rate
        { wch: 10 }, // Discount
        { wch: 16 }, // Taxable Amount
        { wch: 14 }, // GST Rate (%)
        { wch: 14 }, // IGST Amount
        { wch: 14 }, // CGST Amount
        { wch: 14 }, // SGST Amount
        { wch: 16 }  // Total Amount
      ];
      ws['!cols'] = standardCols;

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
      XLSX.writeFile(wb, filename, { bookType: format });
    } catch {
      const isSales = importType === 'sales';
      const fallbackUrl = `/api/import/template/${isSales ? 'sales' : 'bills'}?format=${format}`;
      window.location.href = fallbackUrl;
    }
  };

  return (
    <div>
      <div className="zoho-page-header">
        <h1 className="fw-bold fs-4 text-dark mb-1">Excel & CSV Data Import</h1>
        <p className="text-secondary small mb-0">
          Bulk import your sales invoices and purchase bills. <span className="text-success fw-semibold">Backend auto-cleans trailing spaces, formats dates, and validates GSTINs.</span>
        </p>
      </div>

      <div className="zoho-page-body" style={{ maxWidth: '900px' }}>
        {/* Active Client Workspace Context Banner */}
        <div className="card border-0 mb-4 rounded-3 p-3 text-xs" style={{ backgroundColor: '#f8fafc', borderLeft: '4px solid #4f46e5', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
          <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
            <div>
              <div className="d-flex align-items-center gap-2 flex-wrap">
                <span className="badge px-2.5 py-1 small fw-bold" style={{ backgroundColor: '#e0e7ff', color: '#4338ca' }}>
                  🏢 Active Client: {user?.currentWorkspace?.tradeName || user?.currentWorkspace?.name || user?.workspaceName || 'Client Workspace'}
                </span>
                {user?.currentWorkspace?.gstin || user?.gstin ? (
                  <span className="badge px-2 py-1 small font-monospace" style={{ backgroundColor: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' }}>
                    GSTIN: {user?.currentWorkspace?.gstin || user?.gstin}
                  </span>
                ) : (
                  <span className="badge px-2 py-1 small" style={{ backgroundColor: '#fef3c7', color: '#b45309' }}>
                    Unlinked GSTIN
                  </span>
                )}
                {user?.currentWorkspace?.stateCode && (
                  <span className="badge px-2 py-1 small" style={{ backgroundColor: '#f1f5f9', color: '#475569' }}>
                    State: {user.currentWorkspace.stateName || user.currentWorkspace.stateCode} ({user.currentWorkspace.stateCode})
                  </span>
                )}
              </div>
              <div className="text-secondary small mt-1.5" style={{ fontSize: '11px', lineHeight: '1.5' }}>
                <strong className="text-dark">Seller / Supplier Profile:</strong> All imported sales invoices will automatically be assigned to this client. Their registered business address (<span className="text-dark font-medium">{user?.currentWorkspace?.address || 'Configured in Workspace Settings'}</span>) and GST details will show on all printed Tax Invoices and GSTR-1 filings.
              </div>
            </div>
            <Link to="/settings" className="btn btn-outline-secondary btn-sm" style={{ fontSize: '11px' }}>
              ⚙️ Client Settings
            </Link>
          </div>
        </div>

        {/* Import Type Selector */}
        <div className="card border shadow-sm bg-white p-3 mb-4">
          <div className="d-flex align-items-center justify-content-between flex-wrap gap-3">
            <div className="d-flex align-items-center flex-wrap gap-2">
              <span className="fw-semibold text-dark small">Select Module to Import:</span>
              <SegmentedControl
                ariaLabel="Select import module type"
                size="sm"
                value={importType}
                onChange={(val) => {
                  if (loading) return;
                  setImportType(val);
                  resetState();
                }}
                options={[
                  { value: 'sales', label: 'Sales Invoices' },
                  { value: 'bills', label: 'Purchase Bills' },
                ]}
              />
            </div>
            <div className="d-flex align-items-center gap-2">
              <button
                type="button"
                className="btn btn-primary btn-sm d-inline-flex align-items-center gap-1.5 shadow-xs"
                onClick={() => handleDownload('xlsx')}
                title="Download Microsoft Excel Spreadsheet (.xlsx)"
              >
                <span>📗</span>
                <span>Download Excel (.xlsx)</span>
              </button>
              <button
                type="button"
                className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1.5 shadow-xs"
                onClick={() => handleDownload('csv')}
                title="Download CSV spreadsheet (.csv)"
              >
                <span>📄</span>
                <span>CSV (.csv)</span>
              </button>
            </div>
          </div>
        </div>

        {/* Upload Box */}
        <div className="card border shadow-sm bg-white p-4 mb-4">
          <h2 className="fs-6 fw-bold text-dark mb-3">
            Upload {importType === 'sales' ? 'Sales Invoices' : 'Purchase Bills'} Spreadsheet (.xlsx, .xls, .csv)
          </h2>

          <div
            role="button"
            tabIndex={0}
            aria-label={`Upload ${importType === 'sales' ? 'Sales Invoices' : 'Purchase Bills'} spreadsheet`}
            className={`border rounded-3 p-5 text-center ${dragActive ? 'border-primary bg-primary-subtle' : 'border-dashed bg-light'}`}
            style={{ borderStyle: 'dashed', borderWidth: '2px', cursor: 'pointer' }}
            onDragEnter={handleDrag}
            onDragLeave={handleDrag}
            onDragOver={handleDrag}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
          >
            <div className="fs-1 mb-2" aria-hidden="true">📊</div>
            <div className="fw-semibold text-dark mb-1">
              {selectedFile ? selectedFile.name : 'Choose an Excel (.xlsx, .xls) or CSV (.csv) file or drag and drop it here'}
            </div>
            <div className="text-muted small mb-3">
              Supports standard Sales/Purchase Excel &amp; CSV sheets plus Flipkart GSTR-1 &amp; GSTR-8 multi-sheet reports.
            </div>
            <label htmlFor="excelFileInput" className="visually-hidden">
              Select spreadsheet file
            </label>
            <input
              ref={fileInputRef}
              id="excelFileInput"
              type="file"
              accept=".xlsx, .xls, .csv"
              className="d-none"
              onClick={(e) => e.stopPropagation()}
              onChange={handleFileChange}
            />
            <span className="btn btn-outline-primary btn-sm">
              Browse File
            </span>
          </div>

          {error && (
            <div className="mt-3">
              <ErrorMessage error={error} />
            </div>
          )}

          {/* Flipkart GSTR-1 / GSTR-8 Summary Preview */}
          {flipkartReport && flipkartPrepared && !result && (
            <div className="mt-4 pt-3 border-top">
              <div className="d-flex flex-wrap justify-content-between align-items-center gap-3 mb-3">
                <div>
                  <div className="fw-bold text-dark d-flex align-items-center gap-2">
                    <span>🛒</span>
                    <span>Flipkart GSTR-1 &amp; GSTR-8 Summary Report Detected</span>
                    {flipkartReport.isEmpty ? (
                      <span className="badge bg-warning-subtle text-warning border border-warning-subtle">
                        No Sales / Nil Period
                      </span>
                    ) : (
                      <span className="badge bg-success-subtle text-success border border-success-subtle">
                        Ready to Import
                      </span>
                    )}
                  </div>
                  <div className="text-muted small mt-1">
                    Seller GSTIN: <strong>{flipkartReport.sellerGstin || '—'}</strong>
                    {flipkartReport.operatorGstin && (
                      <> • Flipkart Operator (Table 14a TCS): <strong className="font-monospace">{flipkartReport.operatorGstin}</strong></>
                    )}
                  </div>
                </div>
                <div className="d-flex align-items-center gap-2">
                  <span className="small fw-semibold text-dark">Target Return Period:</span>
                  <PeriodSelector
                    selectedPeriod={flipkartPeriod}
                    onPeriodChange={setFlipkartPeriod}
                  />
                </div>
              </div>

              {flipkartReport.isEmpty && (
                <div className="alert alert-info py-2 px-3 small mb-3">
                  ℹ️ This Flipkart report contains <strong>0 taxable supply or TCS rows</strong> across all sheets ({(flipkartReport.sheetNames || []).join(', ') || 'workbook'}). If you had no sales in this period, file a <strong>Nil GSTR-1</strong> directly from GST Return Hub.
                </div>
              )}

              {flipkartReport.sellerGstin &&
                (user?.currentWorkspace?.gstin || user?.gstin) &&
                flipkartReport.sellerGstin !== String(user?.currentWorkspace?.gstin || user?.gstin).toUpperCase() && (
                  <div className="alert alert-warning py-2 px-3 small mb-3">
                    ⚠️ Report Seller GSTIN (<strong>{flipkartReport.sellerGstin}</strong>) does not match your active workspace GSTIN (<strong>{user?.currentWorkspace?.gstin || user?.gstin}</strong>).
                  </div>
                )}

              <div className="row g-2 mb-3">
                <div className="col-6 col-md-3">
                  <div className="p-2.5 bg-light border rounded-2">
                    <div className="text-[10px] text-muted font-monospace fw-bold">NET B2CS TAXABLE</div>
                    <div className="fw-bold text-dark fs-6 mt-1">₹{flipkartReport.totals.netTaxable.toFixed(2)}</div>
                    <div className="text-[11px] text-teal-600">{flipkartPrepared.rows.length} Net Invoice Entry(s)</div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="p-2.5 bg-light border rounded-2">
                    <div className="text-[10px] text-muted font-monospace fw-bold">NET GST LIABILITY</div>
                    <div className="fw-bold text-dark fs-6 mt-1">₹{flipkartReport.totals.netTax.toFixed(2)}</div>
                    <div className="text-[11px] text-primary">Table 7 &amp; Table 14(a)</div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="p-2.5 bg-light border rounded-2">
                    <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 12 HSN</div>
                    <div className="fw-bold text-dark fs-6 mt-1">
                      {flipkartReport.hsnRows[0]?.hsn || '—'}
                    </div>
                    <div className="text-[11px] text-success">
                      Qty: {flipkartReport.hsnRows[0]?.qty ?? 0} NOS
                    </div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="p-2.5 bg-light border rounded-2">
                    <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 13 SERIES</div>
                    <div className="fw-bold text-dark fs-6 mt-1">
                      {flipkartReport.docSeriesRows[0]?.totnum ?? 0} Invoices
                    </div>
                    <div className="text-[11px] text-secondary truncate">
                      {flipkartReport.docSeriesRows[0]
                        ? `${flipkartReport.docSeriesRows[0].from} → ${flipkartReport.docSeriesRows[0].to}`
                        : 'No series sheet'}
                    </div>
                  </div>
                </div>
              </div>

              {(flipkartReport.intraB2csRows.length > 0 || flipkartReport.interB2csRows.length > 0) && (
                <div className="table-responsive border rounded mb-3" style={{ maxHeight: '220px' }}>
                  <table className="table table-sm table-hover mb-0 small">
                    <thead className="table-light sticky-top">
                      <tr>
                        <th>Section / State (POS)</th>
                        <th className="text-end">Gross (₹)</th>
                        <th className="text-end">Returns (₹)</th>
                        <th className="text-end">Net Taxable (₹)</th>
                        <th className="text-end">Tax (₹)</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {flipkartReport.intraB2csRows.map((r, i) => (
                        <tr key={`7a-${i}`}>
                          <td>7(A)(2) Intra-State</td>
                          <td className="text-end">{r.grossTaxable.toFixed(2)}</td>
                          <td className="text-end">{r.returnTaxable.toFixed(2)}</td>
                          <td className="text-end fw-semibold">{r.netTaxable.toFixed(2)}</td>
                          <td className="text-end">{(r.cgstAmount + r.sgstAmount).toFixed(2)}</td>
                          <td>
                            {r.netTaxable > 0
                              ? <span className="badge bg-success-subtle text-success">Import to Table 7 &amp; 14a</span>
                              : <span className="badge bg-secondary-subtle text-secondary">Net ₹0 (Returns offset)</span>}
                          </td>
                        </tr>
                      ))}
                      {flipkartReport.interB2csRows.map((r, i) => (
                        <tr key={`7b-${i}`}>
                          <td>7(B)(2) {r.stateName} ({r.posCode || r.stateCodeIso || '?'})</td>
                          <td className="text-end">{r.grossTaxable.toFixed(2)}</td>
                          <td className="text-end">{r.returnTaxable.toFixed(2)}</td>
                          <td className="text-end fw-semibold">{r.netTaxable.toFixed(2)}</td>
                          <td className="text-end">{r.igstAmount.toFixed(2)}</td>
                          <td>
                            {r.netTaxable > 0
                              ? <span className="badge bg-success-subtle text-success">Import to Table 7 &amp; 14a</span>
                              : <span className="badge bg-secondary-subtle text-secondary">Net ₹0 (Returns offset)</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="d-flex justify-content-between align-items-center flex-wrap gap-2">
                <div className="d-flex align-items-center gap-3">
                  <button
                    type="button"
                    className="btn btn-outline-secondary btn-sm"
                    onClick={resetState}
                    disabled={loading}
                  >
                    Clear File
                  </button>
                  <label className="form-check-label small text-muted d-flex align-items-center gap-1">
                    <input
                      type="checkbox"
                      className="form-check-input mt-0"
                      checked={skipDuplicates}
                      onChange={(e) => setSkipDuplicates(e.target.checked)}
                    />
                    Skip duplicate entries
                  </label>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm px-4 fw-semibold d-flex align-items-center gap-2"
                  onClick={handleImport}
                  disabled={loading || (flipkartPrepared.rows.length === 0 && flipkartPrepared.docSeries.length === 0)}
                >
                  {loading ? (
                    <>
                      <Loader size="sm" />
                      <span>Importing Flipkart Summary...</span>
                    </>
                  ) : (
                    <span>
                      Import {flipkartPrepared.rows.length} Net Entry(s) &amp; Table 13 Series
                    </span>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Parsed Preview Table & GSTR-1 Section Distribution */}
          {parsedRows.length > 0 && !result && (
            <div className="mt-4 pt-3 border-top">
              <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
                <span className="small fw-semibold text-dark">
                  Found <span className="badge bg-primary text-white">{parsedRows.length}</span> rows in{' '}
                  <code className="text-dark">{selectedFile?.name}</code>
                </span>
                <label className="form-check-label small text-muted d-flex align-items-center gap-1">
                  <input
                    type="checkbox"
                    className="form-check-input mt-0"
                    checked={skipDuplicates}
                    onChange={(e) => setSkipDuplicates(e.target.checked)}
                  />
                  Skip existing records if duplicate number
                </label>
              </div>

              {/* GSTR-1 Section Auto-Distribution Cards */}
              {salesDistribution && (
                <div className="mb-4 p-3 bg-slate-50 border rounded-3">
                  <div className="d-flex align-items-center justify-content-between mb-2">
                    <span className="small fw-bold text-dark d-flex align-items-center gap-1.5">
                      <span>📊</span>
                      <span>Auto-Distributed GSTR-1 Sections Preview</span>
                    </span>
                    <span className="text-muted text-[11px]">Based on GSTIN, POS, Amount &amp; E-Com Table</span>
                  </div>

                  <div className="row g-2">
                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 4 (B2B)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.b2bRows.length} Invoices</div>
                        <div className="text-[11px] text-primary">Registered Buyers</div>
                      </div>
                    </div>

                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 5 (B2CL)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.b2clRows.length} Invoices</div>
                        <div className="text-[11px] text-indigo-600">Inter-state &gt; ₹1L</div>
                      </div>
                    </div>

                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 7 (B2CS)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.b2csRows.length} Invoices</div>
                        <div className="text-[11px] text-teal-600">Consumer / Small</div>
                      </div>
                    </div>

                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 8 (NIL)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.nilRows.length} Invoices</div>
                        <div className="text-[11px] text-info">Nil / Exempt / Non-GST</div>
                      </div>
                    </div>

                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 9B (CDNR)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.cdnrRows.length} Notes</div>
                        <div className="text-[11px] text-amber-600">Credit / Debit</div>
                      </div>
                    </div>

                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 6A (EXP)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.expRows.length} Invoices</div>
                        <div className="text-[11px] text-purple-600">Exports</div>
                      </div>
                    </div>

                    <div className="col-6 col-md">
                      <div className="p-2.5 bg-white border rounded-2 shadow-2xs">
                        <div className="text-[10px] text-muted font-monospace fw-bold">TABLE 14/15 (E-COM)</div>
                        <div className="fw-bold text-dark fs-6 mt-1">{salesDistribution.ecomRows.length} Rows</div>
                        <div className="text-[11px] text-secondary">E-Com / TCS</div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Preview Table snippet */}
              <div className="table-responsive border rounded mb-3" style={{ maxHeight: '220px' }}>
                <table className="table table-sm table-hover mb-0 small">
                  <thead className="table-light sticky-top">
                    <tr>
                      {previewHeaders.map((key) => (
                        <th key={key} className="text-nowrap">{key}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {parsedRows.slice(0, 5).map((row, i) => (
                      <tr key={i}>
                        {previewHeaders.map((key) => {
                          const val = row?.[key];
                          const displayVal =
                            val instanceof Date
                              ? val.toLocaleDateString('en-IN')
                              : String(val ?? '');
                          return (
                            <td key={key} className="text-nowrap">{displayVal}</td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {parsedRows.length > 5 && (
                <div className="text-muted small fst-italic mb-3">
                  + {parsedRows.length - 5} more rows ready for import.
                </div>
              )}

              <div className="d-flex justify-content-between align-items-center">
                <button
                  type="button"
                  className="btn btn-outline-secondary btn-sm"
                  onClick={resetState}
                  disabled={loading}
                >
                  Clear File
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm px-4 fw-semibold d-flex align-items-center gap-2"
                  onClick={handleImport}
                  disabled={loading || parsedRows.length === 0}
                >
                  {loading ? (
                    <>
                      <Loader size="sm" />
                      <span>Ingesting records...</span>
                    </>
                  ) : (
                    <span>Import {parsedRows.length} Records</span>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Import Result Feedback */}
          {result && (
            <div className="mt-4 pt-3 border-top">
              <div className={`alert ${result.errors?.length > 0 ? 'alert-warning' : 'alert-success'} py-3 px-3 rounded-2 mb-3`} role="status">
                <div className="d-flex align-items-center justify-content-between mb-2">
                  <div className="fw-bold fs-6">
                    {result.errors?.length > 0 ? '⚠️ Import Completed with Warnings' : '✓ Import Completed Successfully!'}
                  </div>
                  <div>
                    <span className="badge bg-success me-1">{result.importedCount || 0} Imported</span>
                    {result.skippedCount > 0 && (
                      <span className="badge bg-secondary me-1">{result.skippedCount} Skipped</span>
                    )}
                    {result.docSeriesImportedCount > 0 && (
                      <span className="badge bg-info text-dark me-1">{result.docSeriesImportedCount} Table 13 Series</span>
                    )}
                    {result.errors?.length > 0 && (
                      <span className="badge bg-danger">{result.errors.length} Failed</span>
                    )}
                  </div>
                </div>
                <p className="small mb-2">
                  Processed {result.totalProcessed ?? (flipkartPrepared?.rows?.length || parsedRows.length)} transaction(s) into your active workspace.
                </p>
                <div className="d-flex gap-2 flex-wrap">
                  {importType === 'sales' ? (
                    <>
                      <Link to="/returns/gstr1" className="btn btn-sm btn-success fw-semibold">
                        🚀 Proceed to GSTR-1 Preparation →
                      </Link>
                      <Link to="/sales/invoices" className="btn btn-sm btn-outline-dark fw-semibold">
                        📋 View Invoices
                      </Link>
                    </>
                  ) : (
                    <Link to="/purchases/bills" className="btn btn-sm btn-outline-dark fw-semibold">
                      📥 View Purchase Bills
                    </Link>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary"
                    onClick={resetState}
                  >
                    Import Another File
                  </button>
                </div>
              </div>

              {result.errors?.length > 0 && (
                <div className="border border-danger rounded p-3 bg-light">
                  <h4 className="fs-6 fw-bold text-danger mb-2">Row Errors:</h4>
                  <ul className="small text-danger mb-0 ps-3" style={{ maxHeight: '150px', overflowY: 'auto' }}>
                    {result.errors.map((err, idx) => (
                      <li key={idx}>
                        {err.invoiceNumber || err.billNumber ? `[${err.invoiceNumber || err.billNumber}] ` : ''}
                        {err.row ? `Row ${err.row}: ` : ''}
                        {err.error || err.message || 'Invalid row data. Please check required fields.'}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Templates Info Box */}
        <div className="card border shadow-sm bg-white p-4">
          <h3 className="fs-6 fw-bold text-dark mb-2">Spreadsheet Guidelines</h3>
          <p className="text-muted small mb-3">
            To ensure zero validation errors, follow standard GST specifications:
          </p>
          <div className="row g-3 small text-secondary">
            <div className="col-md-6">
              <div className="p-3 border rounded bg-light">
                <div className="fw-bold text-dark mb-1">Sales Invoices &amp; Flipkart Report Format</div>
                <p className="mb-0">
                  Includes Invoice Number, Invoice Date (DD-MM-YYYY), Document Type (INVOICE/CREDIT_NOTE), Customer Name, Customer GSTIN, Place of Supply (e.g., 06 or IN-GJ / Gujarat), Item Name, HSN/SAC, Unit (UQC), Quantity, Rate, Discount, Taxable Amount, GST Rate (%), IGST, CGST, SGST, Cess Amount, Tax Preference (TAXABLE/NIL/EXEMPT/NON_GST), E-Commerce Table (SUPECOM_52/SUPECOM_95/ECOM_95), E-Com Operator GSTIN, and Total Amount. Multi-sheet Flipkart GSTR-1/GSTR-8 reports are also auto-detected.
                </p>
              </div>
            </div>
            <div className="col-md-6">
              <div className="p-3 border rounded bg-light">
                <div className="fw-bold text-dark mb-1">Purchase Bills Format</div>
                <p className="mb-0">
                  Includes Bill Number, Bill Date, Document Type (INVOICE/CREDIT_NOTE/DEBIT_NOTE), Category, Vendor Name/GSTIN/State, Place of Supply, Item Name, HSN/SAC, Unit (UQC), Quantity, Rate, Discount, Taxable Amount, GST Rate, Tax Preference, IGST/CGST/SGST, Cess Rate/Amount, Total Amount per line, RCM, and ITC Eligible. For unregistered vendors, enter Vendor State when GST is charged. Use the same bill number and vendor for each line of a multi-item bill. Tax and total values are checked against the calculated values; rows with mismatches are not imported.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}