const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Item = require('../models/Item');
const Invoice = require('../models/Invoice');
const Bill = require('../models/Bill');
const Gstr1DocSeries = require('../models/Gstr1DocSeries');
const { calculateInvoiceTotals, extractStateCode } = require('../utils/taxCalculator');
const { isValidGstin } = require('../utils/gstin'); // Added for validation

const VALID_ECOM_TABLES = new Set(['', 'SUPECOM_52', 'SUPECOM_95', 'ECOM_95']);
const VALID_TAX_PREFERENCES = new Set(['TAXABLE', 'NIL', 'EXEMPT', 'NON_GST']);

function normalizeEcomTable(raw) {
  const s = String(raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!s) return '';
  if (VALID_ECOM_TABLES.has(s)) return s;
  if (s.includes('52') || s.includes('TCS') || s.includes('14(A)') || s.includes('14A')) return 'SUPECOM_52';
  if (s.includes('SUPECOM') && s.includes('95')) return 'SUPECOM_95';
  if (s.includes('14(B)') || s.includes('14B')) return 'SUPECOM_95';
  if (s.includes('ECOM_95') || s.includes('TABLE_15') || s.includes('15')) return 'ECOM_95';
  return '';
}

function normalizeTaxPreference(raw) {
  const s = String(raw ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!s) return 'TAXABLE';
  if (VALID_TAX_PREFERENCES.has(s)) return s;
  if (s.includes('EXEMPT')) return 'EXEMPT';
  if (s.includes('NON_GST') || s.includes('NONGST')) return 'NON_GST';
  if (s.includes('NIL')) return 'NIL';
  return 'TAXABLE';
}

const VALID_STATE_CODES = new Set([
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10',
  '11', '12', '13', '14', '15', '16', '17', '18', '19', '20',
  '21', '22', '23', '24', '25', '26', '27', '28', '29', '30',
  '31', '32', '33', '34', '35', '36', '37', '38', '96', '97'
]);

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeInvoiceStatus(status) {
  if (!status) return 'Sent';
  const s = String(status).trim().toLowerCase();
  if (s === 'draft') return 'Draft';
  if (s === 'paid') return 'Paid';
  if (s === 'overdue') return 'Overdue';
  if (s === 'cancelled') return 'Cancelled';
  return 'Sent';
}

function normalizeBillStatus(status) {
  if (!status) return 'Pending'; // Changed default to Pending for bills
  const s = String(status).trim().toLowerCase();
  if (s === 'draft') return 'Draft';
  if (s === 'paid') return 'Paid';
  if (s === 'overdue') return 'Overdue';
  if (s === 'cancelled') return 'Cancelled';
  return 'Pending';
}

/**
 * ✅ FIX 2: Safely parse dates from Excel, including Excel Serial Numbers (e.g., 45595)
 */
function parseExcelDate(dateVal) {
  if (!dateVal) return new Date();

  // Handle JS Date objects
  if (dateVal instanceof Date && !isNaN(dateVal.getTime())) return dateVal;

  // Convert Excel serial date numbers to JavaScript Date objects
  if (typeof dateVal === 'number' && dateVal > 30000 && dateVal < 100000) {
    // Excel's epoch is Dec 30, 1899 (accounting for the 1900 leap year bug)
    const excelEpoch = new Date(Date.UTC(1899, 11, 30));
    const jsDate = new Date(excelEpoch.getTime() + dateVal * 86400000);
    if (!isNaN(jsDate.getTime())) return jsDate;
  }

  const str = String(dateVal).trim();

  // If it's already in YYYY-MM-DD format
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const [y, m, d] = str.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 6, 30, 0, 0));
  }

  // Handle DD-MM-YYYY / DD/MM/YYYY explicitly before native US-order Date parsing
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmyMatch) {
    let first = parseInt(dmyMatch[1], 10);
    let second = parseInt(dmyMatch[2], 10);
    let year = parseInt(dmyMatch[3], 10);
    if (dmyMatch[3].length === 2) {
      year = year > 50 ? 1900 + year : 2000 + year;
    }
    let day = first;
    let month = second;
    if (second > 12 && first <= 12) {
      month = first;
      day = second;
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, month - 1, day, 6, 30, 0, 0));
    }
  }

  // Try native parsing for ISO timestamps or named months (e.g. "30 Oct 2026")
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed;
  }

  return new Date();
}

class ImportService {
  /**
   * Import multiple sales invoices into the workspace
   */
  static async importInvoices(workspaceId, supplierGstin, rows = [], options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required');
    if (!Array.isArray(rows) || rows.length === 0) {
      return { importedCount: 0, skippedCount: 0, errors: [{ error: 'No rows provided' }] };
    }

    const errors = [];
    const invoiceMap = new Map();

    // 1. Group rows by invoiceNumber & Extract metadata
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 1;
      const invoiceNumber = String(row.invoiceNumber || row['Invoice Number'] || row['Invoice #'] || '').trim();

      if (!invoiceNumber) {
        errors.push({ row: rowNum, error: 'Row missing required invoiceNumber' });
        continue;
      }

      const customerName = String(row.customerName || row['Customer Name'] || row['Customer'] || '').trim();
      if (!customerName && !invoiceMap.has(invoiceNumber)) {
        errors.push({ row: rowNum, invoiceNumber, error: 'Missing customerName' });
        continue;
      }

      if (!invoiceMap.has(invoiceNumber)) {
        const customerGstin = String(row.customerGstin || row['Customer GSTIN'] || row['GSTIN'] || '').trim().toUpperCase();
        const hasValidCtin = isValidGstin(customerGstin);
        const supplierState = extractStateCode(supplierGstin) || '27';

        // Raw Document Type string (e.g. 'B2B INVOICE', 'B2C INVOICE', 'B2CL', 'B2CS', 'CREDIT NOTE', 'EXPORT')
        const rawDocType = String(row.documentType || row['Document Type'] || row['Doc Type'] || row['DocumentType'] || '').trim().toUpperCase();

        // 1. Determine Statutory Document Type (INVOICE, CREDIT_NOTE, DEBIT_NOTE)
        let docType = 'INVOICE';
        if (rawDocType.includes('CREDIT') || rawDocType === 'CN') {
          docType = 'CREDIT_NOTE';
        } else if (rawDocType.includes('DEBIT') || rawDocType === 'DN') {
          docType = 'DEBIT_NOTE';
        }

        // 2. Export Detection (Priority 1: isExport flag, Priority 2: rawDocType hint)
        let isExport = String(row.isExport || row['Is Export'] || '').trim().toLowerCase() === 'true';
        if (!isExport && (rawDocType.includes('EXPORT') || rawDocType.startsWith('EXP'))) {
          isExport = true;
        }
        const rawExportType = String(row.exportType || row['Export Type'] || '').trim().toUpperCase();
        const exportType = isExport ? (rawExportType || (rawDocType.includes('WOPAY') ? 'WOPAY' : 'WPAY')) : '';

        // 3. Priority 1 (Primary): Explicit Place of Supply (supports numeric codes, IN-XX, and state names)
        const rawPosCandidates = [
          row.placeOfSupply,
          row['Place of Supply'],
          row['Delivered State Code'],
          row['Delivered State (PoS)'],
          row['POS']
        ];
        let pos = '';
        for (const cand of rawPosCandidates) {
          const code = extractStateCode(cand);
          if (code && VALID_STATE_CODES.has(code)) {
            pos = code;
            break;
          }
        }

        // 4. Priority 2 (Secondary Fallback): When POS is missing / invalid ('00', '0', empty)
        if (!pos) {
          if (hasValidCtin) {
            // Priority 1 Statutory: Customer has GSTIN -> POS matches customer's registered state
            pos = customerGstin.slice(0, 2);
          } else if (isExport) {
            // Priority 2 Document Type: Export transaction
            pos = '96';
          } else if (
            rawDocType.includes('B2C') ||
            rawDocType.includes('B2CS') ||
            rawDocType.includes('CONSUMER') ||
            rawDocType.includes('RETAIL')
          ) {
            // Priority 2 Document Type: Unregistered B2C / Retail -> safely default to Supplier's home state (Intra-state B2CS)
            pos = supplierState;
          } else {
            // Fallback to supplier's state
            pos = supplierState;
          }
        }

        const rawAddress = String(row.billingAddress || row['Billing Address'] || row['Customer Address'] || row['Address'] || '').trim();

        const rawEcomOp = String(
          row.ecomOperatorGstin ||
          row['E-Com Operator GSTIN'] ||
          row['Operator GSTIN'] ||
          row['GSTIN of Flipkart.Com'] ||
          row['ETIN'] ||
          ''
        ).trim().toUpperCase().slice(0, 15);

        const rawEcomSup = String(
          row.ecomSupplierGstin ||
          row['Actual Supplier GSTIN'] ||
          row['E-Com Supplier GSTIN'] ||
          row['STIN'] ||
          ''
        ).trim().toUpperCase().slice(0, 15);

        const rawEcomTableVal =
          row.ecomReportingTable ||
          row['E-Commerce Table'] ||
          row['E-Com Table'] ||
          row['E-Commerce Reporting Table'] ||
          '';
        let ecomReportingTable = normalizeEcomTable(rawEcomTableVal);
        const isEcomFlag =
          row.isEcommerce === true ||
          String(row.isEcommerce || row['Is Ecommerce'] || row['Is E-Commerce'] || '').trim().toLowerCase() === 'true' ||
          Boolean(ecomReportingTable) ||
          Boolean(rawEcomOp);
        if (isEcomFlag && !ecomReportingTable && rawEcomOp) {
          ecomReportingTable = 'SUPECOM_52';
        }

        invoiceMap.set(`${docType}:${invoiceNumber}`, {
          firstRow: rowNum,
          invoiceNumber,
          customerName,
          customerGstin: hasValidCtin ? customerGstin : '',
          placeOfSupply: pos,
          billingAddress: rawAddress ? { street: rawAddress, stateCode: pos, country: 'India' } : null,
          invoiceDate: parseExcelDate(row.invoiceDate || row['Invoice Date'] || row['Date']),
          dueDate: row.dueDate || row['Due Date'] ? parseExcelDate(row.dueDate || row['Due Date']) : null,
          documentType: docType,
          status: normalizeInvoiceStatus(row.status || row['Status']),
          isExport,
          exportType,
          isReverseCharge: String(row.isReverseCharge || row['RCM'] || '').trim().toLowerCase() === 'true' || rawDocType.includes('RCM'),
          isEcommerce: Boolean(isEcomFlag),
          ecomReportingTable,
          ecomOperatorGstin: (ecomReportingTable === 'SUPECOM_52' || ecomReportingTable === 'SUPECOM_95') ? rawEcomOp : '',
          ecomSupplierGstin: ecomReportingTable === 'ECOM_95' ? rawEcomSup : '',
          isSummaryEntry: Boolean(row.isSummaryEntry),
          summarySource: String(row.summarySource || '').trim().toUpperCase(),
          notes: String(row.notes || row['Notes'] || '').trim() || undefined,
          rawItems: []
        });
      }

      const rawDocTypeLine = String(row.documentType || row['Document Type'] || row['Doc Type'] || row['DocumentType'] || '').trim().toUpperCase();
      const lineDocType = (rawDocTypeLine.includes('CREDIT') || rawDocTypeLine === 'CN')
        ? 'CREDIT_NOTE'
        : ((rawDocTypeLine.includes('DEBIT') || rawDocTypeLine === 'DN') ? 'DEBIT_NOTE' : 'INVOICE');
      const invEntry = invoiceMap.get(`${lineDocType}:${invoiceNumber}`) || Array.from(invoiceMap.values()).find((x) => x.invoiceNumber === invoiceNumber);
      if (!invEntry.customerName && customerName) invEntry.customerName = customerName;
      if (!invEntry.billingAddress) {
        const rawAddress = String(row.billingAddress || row['Billing Address'] || row['Customer Address'] || row['Address'] || '').trim();
        if (rawAddress) invEntry.billingAddress = { street: rawAddress, stateCode: invEntry.placeOfSupply, country: 'India' };
      }

      const itemName = String(row.itemName || row['Item Name'] || row['Description'] || 'General Item').trim();
      const quantity = Math.max(0, Number(row.quantity ?? row['Quantity'] ?? row['Qty'] ?? 1) || 1);
      let rate = Math.max(0, Number(row.rate ?? row['Rate'] ?? row['Price'] ?? 0));
      const discount = Math.max(0, Number(row['Discount Amount'] ?? row.discount ?? row['Discount'] ?? 0));

      // Resolve GST Rate robustly from various column headers
      let rawGstRate = row.gstRate ??
        row['GST Rate (%)'] ??
        row['GST Rate'] ??
        row['GST %'] ??
        row['GST(%)'] ??
        row['Gst Rate (%)'] ??
        row['Gst Rate'] ??
        row['Tax Rate (%)'] ??
        row['Tax Rate'] ??
        row['Rate (%)'];

      if (rawGstRate === undefined || rawGstRate === null || String(rawGstRate).trim() === '') {
        const matchingKey = Object.keys(row).find((k) => /gst\s*rate|tax\s*rate|gst\s*%/i.test(k));
        if (matchingKey) rawGstRate = row[matchingKey];
      }

      let gstRate = 18;
      if (rawGstRate !== undefined && rawGstRate !== null && String(rawGstRate).trim() !== '') {
        const parsed = Number(String(rawGstRate).replace(/[^0-9.]/g, ''));
        if (!isNaN(parsed)) {
          // In Excel, 5% is stored as 0.05, 12% as 0.12, 18% as 0.18, 28% as 0.28
          gstRate = (parsed > 0 && parsed <= 1) ? Math.round(parsed * 100 * 100) / 100 : parsed;
        }
      } else {
        // Fallback: If taxableAmount and tax amounts are given, derive rate:
        const taxable = Number(row['Taxable Amount'] || row.taxableAmount || 0);
        const totalTax = Number(row['IGST Amount'] || 0) + Number(row['CGST Amount'] || 0) + Number(row['SGST Amount'] || 0);
        if (taxable > 0 && totalTax > 0) {
          gstRate = Math.round((totalTax / taxable) * 100);
        }
      }

      // Robust extraction of Taxable Amount & Total Amount from Excel/CSV
      const rawTaxableVal = row['Taxable Amount'] ?? row.taxableAmount ?? row['Taxable Value'] ?? row['Taxable'] ?? row['taxable_value'];
      const rawTaxable = (rawTaxableVal !== '' && rawTaxableVal !== null && rawTaxableVal !== undefined) ? Number(rawTaxableVal) : 0;

      const rawTotalVal = row['Total Amount'] ?? row.totalAmount ?? row['Total Value'] ?? row['Invoice Value'] ?? row['Total'];
      const rawTotal = (rawTotalVal !== '' && rawTotalVal !== null && rawTotalVal !== undefined) ? Number(rawTotalVal) : 0;

      // Extract explicit tax amounts from Excel/CSV if provided
      const rawCgstVal = row['CGST Amount'] ?? row.cgstAmount ?? row['CGST'] ?? row['Cgst Amount'];
      const cgstAmt = (rawCgstVal !== '' && rawCgstVal !== null && rawCgstVal !== undefined && !isNaN(Number(rawCgstVal))) ? Number(rawCgstVal) : undefined;

      const rawSgstVal = row['SGST Amount'] ?? row.sgstAmount ?? row['SGST'] ?? row['Sgst Amount'];
      const sgstAmt = (rawSgstVal !== '' && rawSgstVal !== null && rawSgstVal !== undefined && !isNaN(Number(rawSgstVal))) ? Number(rawSgstVal) : undefined;

      const rawIgstVal = row['IGST Amount'] ?? row.igstAmount ?? row['IGST'] ?? row['Igst Amount'];
      const igstAmt = (rawIgstVal !== '' && rawIgstVal !== null && rawIgstVal !== undefined && !isNaN(Number(rawIgstVal))) ? Number(rawIgstVal) : undefined;

      // Derive Rate if Rate column is missing/blank in Excel but Taxable/Total Amount is present
      if (rate === 0) {
        if (!isNaN(rawTaxable) && rawTaxable > 0) {
          rate = Math.round(((rawTaxable + discount) / quantity) * 10000) / 10000;
        } else if (!isNaN(rawTotal) && rawTotal > 0) {
          const derivedTaxable = gstRate > 0 ? (rawTotal / (1 + (gstRate / 100))) : rawTotal;
          rate = Math.round(((derivedTaxable + discount) / quantity) * 10000) / 10000;
        }
      }

      const taxPreference = normalizeTaxPreference(
        row.taxPreference || row['Tax Preference'] || row['Tax Pref'] || row['Supply Type']
      );
      if (taxPreference !== 'TAXABLE') {
        gstRate = 0;
      }

      const rawCessRate = row.cessRate ?? row['Cess %'] ?? row['CESS %'];
      const cessRate = (rawCessRate !== '' && rawCessRate !== null && rawCessRate !== undefined && !isNaN(Number(rawCessRate)))
        ? Number(rawCessRate)
        : 0;
      const rawCessAmt = row.cessAmount ?? row['Cess Amount'] ?? row['CESS Amount'] ?? row['CESS Amount Rs.'];
      const cessAmount = (rawCessAmt !== '' && rawCessAmt !== null && rawCessAmt !== undefined && !isNaN(Number(rawCessAmt)))
        ? Number(rawCessAmt)
        : undefined;

      const hsnSac = String(row.hsnSac || row['HSN/SAC'] || row['HSN'] || row['HSN Number'] || '').trim();

      invEntry.rawItems.push({
        name: itemName,
        description: String(row.description || '').trim(),
        hsnSac,
        unit: String(row.unit || row['Unit (UQC)'] || row['Unit'] || 'PCS').trim().toUpperCase(),
        quantity,
        rate,
        discount,
        taxPreference,
        gstRate,
        cessRate,
        cessAmount,
        taxableAmount: !isNaN(rawTaxable) && rawTaxable > 0 ? rawTaxable : undefined,
        cgstAmount: cgstAmt,
        sgstAmount: sgstAmt,
        igstAmount: igstAmt,
        totalAmount: !isNaN(rawTotal) && rawTotal > 0 ? rawTotal : undefined
      });
    }

    let importedCount = 0;
    let skippedCount = 0;

    // Bulk fetch existing invoices to optimize database performance
    const invoiceNumbers = Array.from(new Set(Array.from(invoiceMap.values()).map((inv) => inv.invoiceNumber)));
    const existingInvoices = await Invoice.find({
      workspaceId,
      invoiceNumber: { $in: invoiceNumbers }
    }).select('invoiceNumber documentType').lean();
    const existingInvoiceSet = new Set(
      existingInvoices.map((inv) => `${inv.documentType || 'INVOICE'}:${inv.invoiceNumber}`)
    );

    // Bulk resolve customer profiles to avoid redundant queries
    const customerNames = Array.from(new Set(Array.from(invoiceMap.values()).map(inv => inv.customerName).filter(Boolean)));
    const customerGstins = Array.from(new Set(Array.from(invoiceMap.values()).map(inv => inv.customerGstin).filter(Boolean)));

    const existingCustomers = await Customer.find({
      workspaceId,
      $or: [
        { name: { $in: customerNames.map(n => new RegExp(`^${escapeRegex(n)}$`, 'i')) } },
        ...(customerGstins.length > 0 ? [{ gstin: { $in: customerGstins } }] : [])
      ]
    }).lean();

    const customerByName = new Map();
    const customerByGstin = new Map();
    existingCustomers.forEach(c => {
      if (c.name) customerByName.set(c.name.toLowerCase(), c);
      if (c.gstin) customerByGstin.set(c.gstin, c);
    });

    // 2. Process each invoice group
    for (const [, inv] of invoiceMap.entries()) {
      try {
        const dupKey = `${inv.documentType || 'INVOICE'}:${inv.invoiceNumber}`;
        if (existingInvoiceSet.has(dupKey)) {
          if (options.skipDuplicates !== false) {
            skippedCount++;
            continue;
          } else {
            errors.push({ invoiceNumber: inv.invoiceNumber, error: 'Already exists' });
            continue;
          }
        }

        // Resolve Customer from bulk-fetched maps
        let customer = customerByGstin.get(inv.customerGstin) || customerByName.get(inv.customerName.toLowerCase());

        if (!customer) {
          customer = await Customer.create({
            workspaceId,
            name: inv.customerName,
            gstin: inv.customerGstin || '',
            placeOfSupply: inv.placeOfSupply,
            billingAddress: inv.billingAddress || undefined,
            gstType: inv.customerGstin ? 'Regular' : 'Consumer'
          });
          // Update maps for subsequent invoices with same customer
          customerByName.set(inv.customerName.toLowerCase(), customer);
          if (inv.customerGstin) customerByGstin.set(inv.customerGstin, customer);
        }

        // Calculate tax totals
        const calc = calculateInvoiceTotals(
          inv.rawItems.length > 0 ? inv.rawItems : [{ name: 'Item', quantity: 1, rate: 0, gstRate: 18 }],
          supplierGstin,
          inv.placeOfSupply
        );

        await Invoice.create({
          workspaceId,
          invoiceNumber: inv.invoiceNumber,
          invoiceDate: inv.invoiceDate,
          dueDate: inv.dueDate || undefined,
          customerId: customer._id,
          customerName: inv.customerName,
          customerGstin: inv.customerGstin,
          placeOfSupply: inv.placeOfSupply,
          billingAddress: inv.billingAddress || customer?.billingAddress || undefined,
          lineItems: calc.calculatedItems,
          subTotal: calc.subTotal,
          totalCgst: calc.totalCgst,
          totalSgst: calc.totalSgst,
          totalIgst: calc.totalIgst,
          totalCess: calc.totalCess || 0,
          totalTax: calc.totalTax,
          grandTotal: calc.grandTotal,
          status: inv.status,
          documentType: inv.documentType || 'INVOICE',
          isExport: inv.isExport,
          exportType: inv.exportType,
          isReverseCharge: inv.isReverseCharge,
          isEcommerce: inv.isEcommerce,
          ecomReportingTable: inv.ecomReportingTable,
          ecomOperatorGstin: inv.ecomOperatorGstin,
          ecomSupplierGstin: inv.ecomSupplierGstin,
          isSummaryEntry: inv.isSummaryEntry,
          summarySource: inv.summarySource,
          ...(inv.notes ? { notes: inv.notes } : {})
        });

        importedCount++;
      } catch (err) {
        errors.push({ invoiceNumber: inv.invoiceNumber, error: err.message || 'Failed to save' });
      }
    }

    let docSeriesImportedCount = 0;
    if (Array.isArray(options.docSeries) && options.docSeries.length > 0 && mongoose.connection?.readyState === 1) {
      const candidateGstin = String(supplierGstin || '').trim().toUpperCase();
      const fallbackSeriesGstin = String(options?.sellerGstin || '').trim().toUpperCase();
      const cleanGstin = isValidGstin(candidateGstin)
        ? candidateGstin
        : (isValidGstin(fallbackSeriesGstin) ? fallbackSeriesGstin : '');
      for (const s of options.docSeries) {
        try {
          const period = String(s?.period || '').trim();
          const from = String(s?.from || '').trim();
          const to = String(s?.to || '').trim();
          const totnum = Math.max(0, Math.round(Number(s?.totnum || 0)));
          const cancel = Math.max(0, Math.round(Number(s?.cancel || 0)));
          const net_issue = Math.max(0, Math.round(Number(s?.net_issue ?? (totnum - cancel))));
          const docNum = Number(s?.docNum || 1);
          const source = String(s?.source || 'FLIPKART_SUMMARY').trim().toUpperCase();
          if (!cleanGstin || !period || !from || !to || totnum <= 0 || totnum - cancel !== net_issue) continue;

          await Gstr1DocSeries.findOneAndUpdate(
            { workspaceId, gstin: cleanGstin, period, source, docNum, from, to },
            {
              $set: {
                workspaceId,
                gstin: cleanGstin,
                period,
                source,
                docNum,
                from,
                to,
                totnum,
                cancel,
                net_issue
              }
            },
            { upsert: true, new: true }
          );
          docSeriesImportedCount++;
        } catch (err) {
          errors.push({ error: `Document series (${s?.from}-${s?.to}) save failed: ${err.message}` });
        }
      }
    }

    return {
      success: errors.length === 0,
      importedCount,
      skippedCount,
      docSeriesImportedCount,
      totalProcessed: invoiceMap.size,
      errors
    };
  }

  /**
   * Import multiple purchase bills into the workspace
   */
  static async importBills(workspaceId, buyerGstin, rows = [], options = {}) {
    if (!workspaceId) throw new Error('workspaceId is required');
    if (!Array.isArray(rows) || rows.length === 0) {
      return { importedCount: 0, skippedCount: 0, errors: [{ error: 'No rows provided' }] };
    }

    const errors = [];
    const billMap = new Map();

    // 1. Group rows by billNumber
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 1;
      const billNumber = String(row.billNumber || row['Bill Number'] || row['Bill #'] || '').trim();

      if (!billNumber) {
        errors.push({ row: rowNum, error: 'Row missing required billNumber' });
        continue;
      }

      const vendorName = String(row.vendorName || row['Vendor Name'] || row['Vendor'] || '').trim();
      if (!vendorName && !billMap.has(billNumber)) {
        errors.push({ row: rowNum, billNumber, error: 'Missing vendorName' });
        continue;
      }

      if (!billMap.has(billNumber)) {
        const vendorGstin = String(row.vendorGstin || row['Vendor GSTIN'] || row['GSTIN'] || '').trim().toUpperCase();
        const category = String(row.category || row['Category'] || 'Expense').trim();
        const validCategory = ['Inventory', 'Expense', 'Asset', 'Service'].includes(category) ? category : 'Expense';

        billMap.set(billNumber, {
          firstRow: rowNum,
          billNumber,
          vendorName,
          vendorGstin: isValidGstin(vendorGstin) ? vendorGstin : '',
          billDate: parseExcelDate(row.billDate || row['Bill Date'] || row['Date']),
          dueDate: row.dueDate || row['Due Date'] ? parseExcelDate(row.dueDate || row['Due Date']) : null,
          category: validCategory,
          status: normalizeBillStatus(row.status),
          isReverseCharge: String(row.isReverseCharge || row['RCM'] || '').trim().toLowerCase() === 'true',
          itcEligible: String(row.itcEligible || row['ITC Eligible'] || 'true').trim().toLowerCase() !== 'false',
          rawItems: []
        });
      }

      const billEntry = billMap.get(billNumber);
      if (!billEntry.vendorName && vendorName) billEntry.vendorName = vendorName;

      const description = String(row.description || row['Description'] || row['Item Name'] || 'General Expense').trim();
      const quantity = Math.max(0, Number(row.quantity ?? row['Quantity'] ?? row['Qty'] ?? 1) || 1);
      let rate = Math.max(0, Number(row.rate ?? row['Rate'] ?? row['Price'] ?? 0));
      const rawGstRate = Number(row.gstRate ?? row['GST Rate (%)'] ?? row['GST Rate'] ?? row['GST %'] ?? 18);
      const gstRate = Math.max(0, isNaN(rawGstRate) ? 18 : (rawGstRate > 0 && rawGstRate <= 1 ? rawGstRate * 100 : rawGstRate));
      const hsnSac = String(row.hsnSac || row['HSN/SAC'] || row['HSN'] || '').trim();

      const rawTaxable = Number(
        row.taxableAmount ?? row['Taxable Amount'] ?? row['Taxable Value'] ?? row['Taxable'] ?? 0
      );
      const rawTotal = Number(
        row.totalAmount ?? row['Total Amount'] ?? row['Total Value'] ?? row['Bill Value'] ?? row['Invoice Value'] ?? row['Total'] ?? 0
      );

      if (rate === 0) {
        if (!isNaN(rawTaxable) && rawTaxable > 0) {
          rate = rawTaxable / quantity;
        } else if (!isNaN(rawTotal) && rawTotal > 0) {
          const derivedTaxable = gstRate > 0 ? (rawTotal / (1 + (gstRate / 100))) : rawTotal;
          rate = derivedTaxable / quantity;
        }
      }

      billEntry.rawItems.push({
        name: description, // Map description to name for tax calculator
        description,
        hsnSac,
        quantity,
        rate,
        gstRate,
        taxableAmount: !isNaN(rawTaxable) && rawTaxable > 0 ? rawTaxable : undefined,
        totalAmount: !isNaN(rawTotal) && rawTotal > 0 ? rawTotal : undefined
      });
    }

    let importedCount = 0;
    let skippedCount = 0;

    // ✅ FIX 1: Bulk fetch existing bills
    const billNumbers = Array.from(billMap.keys());
    const existingBills = await Bill.find({
      workspaceId,
      billNumber: { $in: billNumbers }
    }).select('billNumber').lean();
    const existingBillSet = new Set(existingBills.map(b => b.billNumber));

    // 2. Process each bill group
    for (const [, bill] of billMap.entries()) {
      try {
        if (existingBillSet.has(bill.billNumber)) {
          if (options.skipDuplicates !== false) {
            skippedCount++;
            continue;
          } else {
            errors.push({ billNumber: bill.billNumber, error: 'Already exists' });
            continue;
          }
        }

        // ✅ FIX 3: Use shared tax calculator instead of manual math
        // For bills, supplier is vendor, and place of supply is buyer (us)
        const buyerPos = extractStateCode(buyerGstin);
        const calc = calculateInvoiceTotals(bill.rawItems, bill.vendorGstin, buyerPos);

        await Bill.create({
          workspaceId,
          billNumber: bill.billNumber,
          vendorName: bill.vendorName,
          vendorGstin: bill.vendorGstin,
          billDate: bill.billDate,
          dueDate: bill.dueDate || undefined,
          category: bill.category,
          lineItems: calc.calculatedItems,
          subTotal: calc.subTotal,
          totalCgst: calc.totalCgst,
          totalSgst: calc.totalSgst,
          totalIgst: calc.totalIgst,
          totalTax: calc.totalTax,
          grandTotal: calc.grandTotal,
          status: bill.status,
          isReverseCharge: bill.isReverseCharge,
          itcEligible: bill.itcEligible,
          placeOfSupply: buyerPos
        });

        importedCount++;
      } catch (err) {
        errors.push({ billNumber: bill.billNumber, error: err.message || 'Failed to save' });
      }
    }

    return {
      success: errors.length === 0,
      importedCount,
      skippedCount,
      totalProcessed: billMap.size,
      errors
    };
  }
}

module.exports = ImportService;