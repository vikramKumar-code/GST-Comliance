import { useState, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  UploadCloud,
  FileSpreadsheet,
  Download,
  CheckCircle2,
  AlertTriangle,
  Trash2,
  ShieldCheck,
  FileCheck,
  BarChart3
} from 'lucide-react';
import useFocusTrap from '../../hooks/useFocusTrap';
import { importInvoices } from '../../api/import.api';
import { deleteAllInvoices } from '../../api/invoices.api';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import ErrorMessage from '../ErrorMessage';
import ConfirmDialog from '../common/ConfirmDialog';
import PlatformLogo from './PlatformLogo';
import { formatCurrency, formatPeriod, formatDate } from '../../utils/format';
import {
  parseGstEcoWorkbook,
  computePlatformTable14Summary,
  downloadGstEcoTemplate,
  exportGstEcoReport,
  isValidOperatorGstin
} from '../../utils/gstEcoParsers';

export default function GstEcoPlatformModal({
  isOpen,
  onClose,
  platform,
  period,
  sellerGstin,
  savedRows = [],
  onImported,
  onOpenPrepareGstr1,
  onOpenFileGstr1
}) {
  const [activeTab, setActiveTab] = useState('import');
  const [operatorGstin, setOperatorGstin] = useState('');
  const [selectedFile, setSelectedFile] = useState(null);
  const [parsedPreview, setParsedPreview] = useState(null);
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [error, setError] = useState(null);
  const [successMsg, setSuccessMsg] = useState(null);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [prevOpenKey, setPrevOpenKey] = useState('');
  const fileInputRef = useRef(null);
  const modalRef = useFocusTrap(isOpen, onClose);

  const currentOpenKey = isOpen && platform ? `${platform.id}:${period}` : '';
  if (currentOpenKey && currentOpenKey !== prevOpenKey) {
    setPrevOpenKey(currentOpenKey);
    setSelectedFile(null);
    setParsedPreview(null);
    setError(null);
    setSuccessMsg(null);
    const existingEtin = savedRows.find((r) => r?.ecomOperatorGstin)?.ecomOperatorGstin || '';
    setOperatorGstin(existingEtin);
    setActiveTab(savedRows.length > 0 ? 'report' : 'import');
  } else if (!currentOpenKey && prevOpenKey) {
    setPrevOpenKey('');
  }

  const savedSummary = useMemo(
    () => computePlatformTable14Summary(savedRows, platform?.id),
    [savedRows, platform?.id]
  );

  const previewRowsWithEtin = useMemo(() => {
    if (!parsedPreview?.rows) return [];
    const cleanEtin = String(operatorGstin || '').trim().toUpperCase();
    return parsedPreview.rows.map((r) => ({
      ...r,
      ecomOperatorGstin: cleanEtin || r.ecomOperatorGstin || ''
    }));
  }, [parsedPreview, operatorGstin]);

  const previewSummary = useMemo(
    () => computePlatformTable14Summary(previewRowsWithEtin, platform?.id),
    [previewRowsWithEtin, platform?.id]
  );

  if (!isOpen || !platform) return null;

  const homeState = sellerGstin?.length >= 2 ? sellerGstin.slice(0, 2) : '06';
  const cleanEtinInput = String(operatorGstin || '').trim().toUpperCase();
  const hasEtinError =
    parsedPreview &&
    previewRowsWithEtin.some((r) => !isValidOperatorGstin(r.ecomOperatorGstin));

  const handleFilePick = async (file) => {
    if (!file) return;
    setSelectedFile(file);
    setError(null);
    setSuccessMsg(null);
    setParsing(true);
    try {
      const XLSX = await import('xlsx');
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array' });
      const parsed = parseGstEcoWorkbook(workbook, XLSX, platform.id, {
        period,
        sellerGstin,
        operatorGstin: cleanEtinInput
      });
      setParsedPreview(parsed);
      if (!cleanEtinInput && parsed.detectedOperatorGstin) {
        setOperatorGstin(parsed.detectedOperatorGstin);
      }
    } catch (err) {
      setParsedPreview(null);
      setError(err instanceof Error ? err : new Error(String(err || 'Failed to parse file.')));
    } finally {
      setParsing(false);
    }
  };

  const handleSaveImport = async () => {
    if (!parsedPreview || previewRowsWithEtin.length === 0) return;
    if (hasEtinError) {
      setError(
        new Error(
          `Enter a valid 15-character ${platform.name} Operator GSTIN before saving.`
        )
      );
      return;
    }

    setSaving(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const CHUNK_SIZE = 2500;
      let totalImported = 0;
      for (let i = 0; i < previewRowsWithEtin.length; i += CHUNK_SIZE) {
        const chunk = previewRowsWithEtin.slice(i, i + CHUNK_SIZE);
        const res = await importInvoices(chunk, {
          skipDuplicates,
          docSeries: i === 0 ? (parsedPreview.docSeries || []) : [],
          sellerGstin: parsedPreview.sellerGstin || sellerGstin || ''
        });
        totalImported += Number(res?.importedCount ?? res?.data?.importedCount ?? 0);
      }
      setSuccessMsg(`${totalImported} ${platform.name} entries imported.`);
      setParsedPreview(null);
      setSelectedFile(null);
      await onImported?.();
      setActiveTab('report');
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleClearPlatformPeriod = async () => {
    setShowClearConfirm(false);
    setClearing(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await deleteAllInvoices({
        period,
        ecomPlatform: platform.id,
        ecomReportingTable: platform.ecomReportingTable
      });
      const deleted = res?.data?.deletedCount ?? res?.deletedCount ?? 0;
      setSuccessMsg(`Cleared ${deleted} ${platform.name} entries.`);
      await onImported?.();
      setActiveTab('import');
    } catch (err) {
      setError(err);
    } finally {
      setClearing(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-3 sm:p-5 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gst-eco-modal-title"
    >
      <div
        ref={modalRef}
        className="w-full max-w-5xl rounded-lg bg-white shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]"
      >
        {/* Header */}
        <div className="px-4 py-3.5 sm:px-5 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3.5 min-w-0">
            <PlatformLogo platformId={platform.id} size="md" />
            <div className="min-w-0">
              <div className="flex items-center gap-2.5 flex-wrap">
                <h2 id="gst-eco-modal-title" className="text-lg font-bold m-0 text-white">
                  {platform.name}
                </h2>
                <Badge variant={platform.tableGroup === 'A' ? 'primary' : 'warning'} size="sm">
                  {platform.tableLabel}
                </Badge>
              </div>
              <p className="text-xs text-slate-300 mt-0.5 mb-0">
                Period: <strong className="text-white">{formatPeriod(period)}</strong>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Sub-navigation Tabs */}
        <div className="px-6 pt-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3 flex-wrap shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('import')}
              className={`px-4 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'import'
                  ? 'border-indigo-600 text-indigo-700 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <UploadCloud className="w-3.5 h-3.5" />
              <span>Import Excel</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('report')}
              className={`px-4 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'report'
                  ? 'border-indigo-600 text-indigo-700 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>Report &amp; File ({savedSummary.recordCount})</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => downloadGstEcoTemplate(platform.id, period, homeState)}
            className="mb-1.5 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 transition cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Template (.xlsx)</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-4 flex-1">
          {error && <ErrorMessage error={error} />}

          {successMsg && (
            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span className="font-medium">{successMsg}</span>
            </div>
          )}

          {activeTab === 'import' && (
            <div className="space-y-4">
              {/* Operator GSTIN + Upload Dropzone */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="md:col-span-1 p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                  <label className="block text-xs font-bold text-slate-700">
                    {platform.name} Operator GSTIN
                  </label>
                  <input
                    type="text"
                    maxLength={15}
                    value={operatorGstin}
                    onChange={(e) => setOperatorGstin(e.target.value.toUpperCase())}
                    placeholder={`e.g. ${homeState}AACCA0000A1Z5`}
                    className="w-full px-3 py-2 text-xs font-mono uppercase rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                  <p className="text-[11px] text-slate-500 mb-0">
                    Auto-detected if present in Excel.
                  </p>
                  <label className="flex items-center gap-2 pt-1 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={skipDuplicates}
                      onChange={(e) => setSkipDuplicates(e.target.checked)}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    <span>Skip duplicate invoices</span>
                  </label>
                </div>

                <div
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (e.dataTransfer.files?.[0]) handleFilePick(e.dataTransfer.files[0]);
                  }}
                  className="md:col-span-2 border-2 border-dashed border-slate-300 hover:border-indigo-400 hover:bg-indigo-50/30 rounded-xl p-6 flex flex-col items-center justify-center text-center cursor-pointer transition"
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx,.xls,.csv"
                    className="hidden"
                    onChange={(e) => e.target.files?.[0] && handleFilePick(e.target.files[0])}
                  />
                  <div className="w-11 h-11 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 mb-2.5">
                    <FileSpreadsheet className="w-6 h-6" />
                  </div>
                  <p className="text-sm font-bold text-slate-800 mb-1">
                    {parsing
                      ? `Reading ${platform.name} file...`
                      : selectedFile
                        ? selectedFile.name
                        : `Upload ${platform.name} Excel / CSV`}
                  </p>
                  <p className="text-xs text-slate-500 mb-0">
                    {platform.sampleHeaderHints}
                  </p>
                </div>
              </div>

              {/* Parsed Preview */}
              {parsedPreview && (
                <div className="rounded-xl border border-slate-200 overflow-hidden">
                  <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between flex-wrap gap-3">
                    <div>
                      <div className="text-xs font-bold text-slate-900">
                        Preview — {previewSummary.recordCount} entries
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Net Supply: <strong>{formatCurrency(previewSummary.netTaxable)}</strong> • Tax:{' '}
                        <strong>{formatCurrency(previewSummary.totalTax)}</strong>
                      </div>
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleSaveImport}
                      loading={saving}
                      disabled={saving || previewRowsWithEtin.length === 0}
                    >
                      Save &amp; Import
                    </Button>
                  </div>

                  {(parsedPreview.warnings?.length > 0 || hasEtinError) && (
                    <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <div>
                        {hasEtinError && (
                          <div>Valid 15-character Operator GSTIN is required above.</div>
                        )}
                        {parsedPreview.warnings.map((w, i) => (
                          <div key={i}>{w}</div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="overflow-x-auto max-h-64">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-100 text-slate-600 font-semibold sticky top-0">
                        <tr>
                          <th className="px-3 py-2">Doc No</th>
                          <th className="px-3 py-2">Type</th>
                          <th className="px-3 py-2">Date</th>
                          <th className="px-3 py-2">POS</th>
                          <th className="px-3 py-2">Operator GSTIN</th>
                          <th className="px-3 py-2 text-right">Taxable</th>
                          <th className="px-3 py-2 text-right">IGST</th>
                          <th className="px-3 py-2 text-right">CGST</th>
                          <th className="px-3 py-2 text-right">SGST</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {previewRowsWithEtin.slice(0, 100).map((row, idx) => (
                          <tr key={`${row.invoiceNumber}-${idx}`} className="hover:bg-slate-50">
                            <td className="px-3 py-2 font-mono font-medium text-slate-900">{row.invoiceNumber}</td>
                            <td className="px-3 py-2">{row.documentType}</td>
                            <td className="px-3 py-2">{formatDate(row.invoiceDate)}</td>
                            <td className="px-3 py-2 font-mono">{row.placeOfSupply}</td>
                            <td className="px-3 py-2 font-mono text-slate-700">{row.ecomOperatorGstin || '—'}</td>
                            <td className="px-3 py-2 text-right font-mono">{formatCurrency(row.taxableAmount)}</td>
                            <td className="px-3 py-2 text-right font-mono">{formatCurrency(row.igstAmount)}</td>
                            <td className="px-3 py-2 text-right font-mono">{formatCurrency(row.cgstAmount)}</td>
                            <td className="px-3 py-2 text-right font-mono">{formatCurrency(row.sgstAmount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {previewRowsWithEtin.length > 100 && (
                      <div className="px-3 py-2 text-[11px] text-slate-50 border-t border-slate-100 text-slate-500">
                        Showing first 100 of {previewRowsWithEtin.length} rows.
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'report' && (
            <div className="space-y-4">
              {savedRows.length === 0 ? (
                <div className="p-10 rounded-xl bg-slate-50 border border-slate-200 text-center space-y-3">
                  <div className="flex justify-center">
                    <PlatformLogo platformId={platform.id} size="lg" />
                  </div>
                  <p className="text-sm font-bold text-slate-800 mb-0">
                    No {platform.name} entries for {formatPeriod(period)}
                  </p>
                  <Button variant="primary" size="sm" onClick={() => setActiveTab('import')}>
                    Import {platform.name} Excel
                  </Button>
                </div>
              ) : (
                <>
                  {/* Summary Strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                    <div className="p-2.5 rounded-md bg-slate-50 border border-slate-200">
                      <div className="text-[11px] text-slate-500 font-medium">Entries</div>
                      <div className="text-base font-bold text-slate-900 mt-0.5">{savedSummary.recordCount}</div>
                    </div>
                    <div className="p-2.5 rounded-md bg-slate-50 border border-slate-200">
                      <div className="text-[11px] text-slate-500 font-medium">Net Supply</div>
                      <div className="text-base font-bold text-slate-900 font-mono mt-0.5">
                        {formatCurrency(savedSummary.netTaxable)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-md bg-slate-50 border border-slate-200">
                      <div className="text-[11px] text-slate-500 font-medium">IGST</div>
                      <div className="text-base font-bold text-indigo-700 font-mono mt-0.5">
                        {formatCurrency(savedSummary.totalIgst)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-md bg-slate-50 border border-slate-200">
                      <div className="text-[11px] text-slate-500 font-medium">CGST + SGST</div>
                      <div className="text-base font-bold text-indigo-700 font-mono mt-0.5">
                        {formatCurrency(savedSummary.totalCgst + savedSummary.totalSgst)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-md bg-slate-50 border border-slate-200">
                      <div className="text-[11px] text-slate-500 font-medium">Total Tax</div>
                      <div className="text-base font-bold text-emerald-700 font-mono mt-0.5">
                        {formatCurrency(savedSummary.totalTax)}
                      </div>
                    </div>
                  </div>

                  {/* Action Bar (only shown when entries exist, scoped strictly to this card's platform) */}
                  <div className="flex items-center justify-between flex-wrap gap-2.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => exportGstEcoReport(platform.id, period, savedRows)}
                        leftIcon={<Download className="w-3.5 h-3.5" />}
                      >
                        Export (.xlsx)
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setActiveTab('import')}
                        leftIcon={<UploadCloud className="w-3.5 h-3.5" />}
                      >
                        Import More
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setShowClearConfirm(true)}
                        loading={clearing}
                        className="text-rose-700 border-rose-200 hover:bg-rose-50"
                        leftIcon={<Trash2 className="w-3.5 h-3.5" />}
                      >
                        Clear Batch
                      </Button>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const selected = platform;
                          onClose?.();
                          onOpenPrepareGstr1?.(selected);
                        }}
                        leftIcon={<FileCheck className="w-3.5 h-3.5" />}
                      >
                        Save {platform.name} Return
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          const selected = platform;
                          onClose?.();
                          onOpenFileGstr1?.(selected);
                        }}
                        leftIcon={<ShieldCheck className="w-3.5 h-3.5" />}
                      >
                        File {platform.name} Return (EVC)
                      </Button>
                    </div>
                  </div>

                  {/* Table 14 Operator Summary */}
                  {savedSummary.operators.length > 0 && (
                    <div className="rounded-xl border border-slate-200 overflow-hidden">
                      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-800">
                        Table 14 Summary
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-100 text-slate-600 font-semibold">
                            <tr>
                              <th className="px-3 py-2">Operator GSTIN</th>
                              <th className="px-3 py-2 text-right">Records</th>
                              <th className="px-3 py-2 text-right">Net Supply</th>
                              <th className="px-3 py-2 text-right">IGST</th>
                              <th className="px-3 py-2 text-right">CGST</th>
                              <th className="px-3 py-2 text-right">SGST</th>
                              <th className="px-3 py-2 text-right">Cess</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {savedSummary.operators.map((op) => (
                              <tr key={op.etin}>
                                <td className="px-3 py-2 font-mono font-semibold text-slate-900">{op.etin}</td>
                                <td className="px-3 py-2 text-right">{op.count}</td>
                                <td className="px-3 py-2 text-right font-mono">{formatCurrency(op.suppval)}</td>
                                <td className="px-3 py-2 text-right font-mono">{formatCurrency(op.igst)}</td>
                                <td className="px-3 py-2 text-right font-mono">{formatCurrency(op.cgst)}</td>
                                <td className="px-3 py-2 text-right font-mono">{formatCurrency(op.sgst)}</td>
                                <td className="px-3 py-2 text-right font-mono">{formatCurrency(op.cess)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Saved Transactions Table */}
                  <div className="rounded-xl border border-slate-200 overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-800">
                      Transactions ({savedRows.length})
                    </div>
                    <div className="overflow-x-auto max-h-64">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-100 text-slate-600 font-semibold sticky top-0">
                          <tr>
                            <th className="px-3 py-2">Doc No</th>
                            <th className="px-3 py-2">Type</th>
                            <th className="px-3 py-2">Date</th>
                            <th className="px-3 py-2">POS</th>
                            <th className="px-3 py-2">Operator GSTIN</th>
                            <th className="px-3 py-2 text-right">Taxable</th>
                            <th className="px-3 py-2 text-right">Tax</th>
                            <th className="px-3 py-2 text-right">Total</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {savedRows.slice(0, 100).map((r) => {
                            const isCn = String(r.documentType || '').toUpperCase() === 'CREDIT_NOTE';
                            const signPrefix = isCn ? '-' : '';
                            return (
                              <tr key={r._id || r.invoiceNumber} className="hover:bg-slate-50">
                                <td className="px-3 py-2 font-mono font-medium text-slate-900">{r.invoiceNumber}</td>
                                <td className="px-3 py-2">
                                  <span className={isCn ? 'text-rose-700 font-semibold' : ''}>
                                    {isCn ? 'CREDIT NOTE (-)' : (r.documentType || 'INVOICE')}
                                  </span>
                                </td>
                                <td className="px-3 py-2">{formatDate(r.invoiceDate)}</td>
                                <td className="px-3 py-2 font-mono">{r.placeOfSupply || '—'}</td>
                                <td className="px-3 py-2 font-mono">{r.ecomOperatorGstin || '—'}</td>
                                <td className={`px-3 py-2 text-right font-mono ${isCn ? 'text-rose-700' : ''}`}>
                                  {signPrefix}{formatCurrency(r.subTotal ?? r.taxableAmount)}
                                </td>
                                <td className={`px-3 py-2 text-right font-mono ${isCn ? 'text-rose-700' : ''}`}>
                                  {signPrefix}{formatCurrency(r.totalTax)}
                                </td>
                                <td className={`px-3 py-2 text-right font-mono font-semibold ${isCn ? 'text-rose-700' : ''}`}>
                                  {signPrefix}{formatCurrency(r.grandTotal)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={showClearConfirm}
        onClose={() => setShowClearConfirm(false)}
        onConfirm={handleClearPlatformPeriod}
        title={`Clear ${platform.name} (${formatPeriod(period)})?`}
        message={`Remove ${savedRows.length} saved ${platform.name} entries for ${formatPeriod(period)}?`}
        confirmLabel="Clear Batch"
        variant="danger"
      />
    </div>,
    document.body
  );
}
