const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Item = require('../models/Item');
const Invoice = require('../models/Invoice');
const Bill = require('../models/Bill');
const Gstr1DocSeries = require('../models/Gstr1DocSeries');
const {
  calculateInvoiceTotals,
  extractStateCode,
  isValidGstSlab,
  isValidIndianStateCode
} = require('../utils/taxCalculator');
const { isValidGstin } = require('../utils/gstin'); // Added for validation
const { validateImportSheetRows } = require('../utils/importSheetValidator');

const VALID_ECOM_TABLES = new Set(['', 'SUPECOM_52', 'SUPECOM_95', 'ECOM_95']);
const VALID_TAX_PREFERENCES = new Set(['TAXABLE', 'NIL', 'EXEMPT', 'NON_GST']);
const PURCHASE_AMOUNT_TOLERANCE = 0.02;
const PURCHASE_INFERRED_TOLERANCE = 1.05;
const VALID_GST_SLABS_LIST = [0, 0.25, 3, 5, 12, 18, 28];
const MONTH_ABBR = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11
};

function inferGstSlabFromTaxAmount(taxableAmount, taxAmount, maxDiff = PURCHASE_INFERRED_TOLERANCE) {
  const taxable = Number(taxableAmount);
  const tax = Number(taxAmount);
  if (!Number.isFinite(taxable) || !Number.isFinite(tax) || taxable < 0 || tax < 0) return null;
  if (taxable === 0) return tax === 0 ? 0 : null;

  let bestSlab = null;
  let bestDiff = Infinity;
  for (const slab of VALID_GST_SLABS_LIST) {
    const expected = Math.round(((taxable * slab) / 100) * 100) / 100;
    const diff = Math.abs(tax - expected);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestSlab = slab;
    }
  }
  return bestDiff <= maxDiff ? bestSlab : null;
}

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

function parseImportNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = typeof value === 'number'
    ? value
    : Number(String(value).replace(/[₹,\s%]/g, ''));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function parsePurchaseDate(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    if (value <= 30000 || value >= 100000) return null;
    return parseExcelDate(value);
  }

  const raw = String(value).trim();
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const date = new Date(Date.UTC(year, month - 1, day, 6, 30, 0, 0));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date;
  }

  const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmy) {
    let first = Number(dmy[1]);
    let second = Number(dmy[2]);
    let year = Number(dmy[3]);
    if (dmy[3].length === 2) year = year > 50 ? 1900 + year : 2000 + year;
    let day = first;
    let month = second;
    if (second > 12 && first <= 12) {
      month = first;
      day = second;
    }
    const date = new Date(Date.UTC(year, month - 1, day, 6, 30, 0, 0));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date;
  }

  const named = raw.match(/^(\d{1,2})[\s/-]+([A-Za-z]{3,9})[\s/-]+(\d{2,4})$/);
  if (named) {
    const day = Number(named[1]);
    const monthIdx = MONTH_ABBR[named[2].toLowerCase()];
    let year = Number(named[3]);
    if (named[3].length === 2) year = year > 50 ? 1900 + year : 2000 + year;
    if (monthIdx !== undefined && day >= 1 && day <= 31) {
      const date = new Date(Date.UTC(year, monthIdx, day, 6, 30, 0, 0));
      if (date.getUTCFullYear() === year && date.getUTCMonth() === monthIdx && date.getUTCDate() === day) return date;
    }
  }

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseImportBoolean(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const normalized = String(value).trim().toLowerCase();
  if (['true', 'yes', 'y', '1'].includes(normalized)) return true;
  if (['false', 'no', 'n', '0'].includes(normalized)) return false;
  return null;
}

function normalizeBillCategory(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!normalized) return null;
  const categories = {
    inventory: 'Inventory',
    rawmaterial: 'Inventory',
    'rawmaterial/inventory': 'Inventory',
    expense: 'Expense',
    asset: 'Asset',
    'capitalgoods/assets': 'Asset',
    service: 'Service'
  };
  return categories[normalized] || null;
}

function normalizeBillDocumentType(value) {
  const normalized = String(value || 'INVOICE').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (['INVOICE', 'INV', 'TAX_INVOICE'].includes(normalized)) return 'INVOICE';
  if (['CREDIT_NOTE', 'CREDITNOTE', 'CN'].includes(normalized)) return 'CREDIT_NOTE';
  if (['DEBIT_NOTE', 'DEBITNOTE', 'DN'].includes(normalized)) return 'DEBIT_NOTE';
  return null;
}

function normalizeBillIdentityPart(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function makeBillIdentityKey(billNumber, vendorGstin, vendorName, documentType = 'INVOICE') {
  const supplierKey = vendorGstin
    ? `GSTIN:${normalizeBillIdentityPart(vendorGstin)}`
    : `NAME:${normalizeBillIdentityPart(vendorName)}`;
  return `${normalizeBillIdentityPart(documentType)}:${normalizeBillIdentityPart(billNumber)}:${supplierKey}`;
}

function sameBillSupplier(left, right) {
  const leftGstin = normalizeBillIdentityPart(left.vendorGstin);
  const rightGstin = normalizeBillIdentityPart(right.vendorGstin);
  if (leftGstin && rightGstin) return leftGstin === rightGstin;
  return normalizeBillIdentityPart(left.vendorName) === normalizeBillIdentityPart(right.vendorName);
}

/**
 * ✅ FIX 2: Safely parse dates from Excel, including Excel Serial Numbers (e.g., 45595)
 */
function parseExcelDate(dateVal) {
  if (!dateVal) return new Date();

  // Handle JS Date objects
  if (dateVal instanceof Date && !isNaN(dateVal.getTime())) return dateVal;

  // Convert Excel serial date numbers to JavaScript Date objects (06:30 UTC keeps IST & UTC on identical date)
  if (typeof dateVal === 'number' && dateVal > 30000 && dateVal < 100000) {
    const excelEpoch = new Date(Date.UTC(1899, 11, 30, 6, 30, 0, 0));
    const jsDate = new Date(excelEpoch.getTime() + Math.floor(dateVal) * 86400000);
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

    const sheetCheck = validateImportSheetRows(rows, 'sales');
    if (!sheetCheck.valid && sheetCheck.detectedType) {
      return { importedCount: 0, skippedCount: 0, errors: [{ error: sheetCheck.message }] };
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
        const rawEcomPlatform =
          row.ecomPlatform ||
          row['E-Com Platform'] ||
          row['E-Commerce Platform'] ||
          row['Platform'] ||
          '';
        const ecomPlatform = Invoice.normalizeEcomPlatform
          ? Invoice.normalizeEcomPlatform(rawEcomPlatform || (String(row.summarySource || '').includes('FLIPKART') ? 'FLIPKART' : ''))
          : '';
        const isEcomFlag =
          row.isEcommerce === true ||
          String(row.isEcommerce || row['Is Ecommerce'] || row['Is E-Commerce'] || '').trim().toLowerCase() === 'true' ||
          Boolean(ecomReportingTable) ||
          Boolean(ecomPlatform) ||
          Boolean(rawEcomOp);
        if (isEcomFlag && !ecomReportingTable && rawEcomOp) {
          ecomReportingTable = (ecomPlatform === 'ZOMATO' || ecomPlatform === 'SWIGGY') ? 'SUPECOM_95' : 'SUPECOM_52';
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
          ecomPlatform,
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
          ecomPlatform: inv.ecomPlatform || '',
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

    const sheetCheck = validateImportSheetRows(rows, 'bills');
    if (!sheetCheck.valid && sheetCheck.detectedType) {
      return { importedCount: 0, skippedCount: 0, errors: [{ error: sheetCheck.message }] };
    }

    const errors = [];
    const billMap = new Map();

    // Group line items by supplier, document number, and document type.
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 1;
      if (!row || typeof row !== 'object') {
        errors.push({ row: rowNum, error: 'Row must contain a purchase bill object.' });
        continue;
      }
      const billNumber = String(row.billNumber || row['Bill Number'] || row['Bill #'] || '').trim();

      if (!billNumber) {
        errors.push({ row: rowNum, error: 'Row missing required billNumber' });
        continue;
      }

      const vendorName = String(row.vendorName || row['Vendor Name'] || row['Vendor'] || '').trim();
      const rawVendorGstin = String(row.vendorGstin || row['Vendor GSTIN'] || row['GSTIN'] || '').trim().toUpperCase();
      const vendorGstin = ['UNREGISTERED', 'URP', 'NA', 'N/A'].includes(rawVendorGstin) ? '' : rawVendorGstin;
      const rawBillDate = row.billDate ?? row['Bill Date'] ?? row['Date'];
      const billDate = parsePurchaseDate(rawBillDate);
      const rawDueDate = row.dueDate ?? row['Due Date'];
      const dueDate = parsePurchaseDate(rawDueDate);
      const rawVendorState = row.vendorStateCode ?? row['Vendor State'] ?? row['Vendor State Code'];
      const explicitVendorState = rawVendorState === undefined || rawVendorState === null || String(rawVendorState).trim() === ''
        ? ''
        : extractStateCode(rawVendorState);
      const vendorStateCode = explicitVendorState || (vendorGstin ? extractStateCode(vendorGstin) : '');
      const documentType = normalizeBillDocumentType(row.documentType ?? row['Document Type'] ?? row['Doc Type']);
      if (!documentType) {
        errors.push({ row: rowNum, billNumber, error: 'Document Type must be Invoice, Credit Note, or Debit Note.' });
        continue;
      }

      const matchingEntries = Array.from(billMap.entries()).filter(([, entry]) =>
        normalizeBillIdentityPart(entry.billNumber) === normalizeBillIdentityPart(billNumber) &&
        entry.documentType === documentType &&
        sameBillSupplier(
          { vendorGstin, vendorName },
          { vendorGstin: entry.vendorGstin, vendorName: entry.vendorName }
        )
      );
      let billEntry;
      let mapKey;

      if (matchingEntries.length > 1) {
        errors.push({ row: rowNum, billNumber, error: 'Supplier details are ambiguous for this bill number.' });
        continue;
      }

      if (matchingEntries.length === 1) {
        [mapKey, billEntry] = matchingEntries[0];
      } else {
        if (!vendorName) {
          errors.push({ row: rowNum, billNumber, error: 'Vendor Name is required for a new bill.' });
          continue;
        }
        mapKey = makeBillIdentityKey(billNumber, vendorGstin, vendorName, documentType);
        billEntry = {
          firstRow: rowNum,
          billNumber,
          documentType,
          vendorName,
          vendorGstin: '',
          vendorStateCode: '',
          placeOfSupply: '',
          billDate,
          dueDate,
          category: normalizeBillCategory(row.category || row['Category']) || 'Expense',
          categoryExplicit: Boolean(row.category || row['Category']),
          status: normalizeBillStatus(row.status || row['Status']),
          isReverseCharge: false,
          itcEligible: true,
          rawItems: [],
          declaredTotals: [],
          invalid: false
        };
        billMap.set(mapKey, billEntry);
      }

      const addRowError = (message) => {
        errors.push({ row: rowNum, billNumber, error: message });
        billEntry.invalid = true;
      };

      if (vendorGstin && !isValidGstin(vendorGstin)) {
        addRowError('Vendor GSTIN is invalid. Correct it or leave it blank for an unregistered supplier.');
      }
      if ((!rawBillDate && billEntry.rawItems.length === 0) || (rawBillDate && !billDate)) {
        addRowError('Bill Date is required and must be a valid date.');
      } else if (billDate && billEntry.billDate && billDate.toISOString().slice(0, 10) !== billEntry.billDate.toISOString().slice(0, 10)) {
        addRowError('Bill Date differs between rows for the same bill.');
      } else if (billDate && !billEntry.billDate) {
        billEntry.billDate = billDate;
      }
      if (rawDueDate && !dueDate) {
        addRowError('Due Date must be a valid date.');
      }
      if (rawVendorState && !isValidIndianStateCode(explicitVendorState)) {
        addRowError('Vendor State must be a valid state code or state name.');
      }
      if (vendorGstin && explicitVendorState && vendorGstin.slice(0, 2) !== explicitVendorState) {
        addRowError('Vendor State does not match the state code in Vendor GSTIN.');
      }

      if (vendorName && !billEntry.vendorName) billEntry.vendorName = vendorName;
      if (vendorGstin && !billEntry.vendorGstin) billEntry.vendorGstin = vendorGstin;
      if (vendorStateCode && !billEntry.vendorStateCode) billEntry.vendorStateCode = vendorStateCode;
      if (vendorStateCode && billEntry.vendorStateCode && billEntry.vendorStateCode !== vendorStateCode) {
        addRowError('Vendor State differs between rows for the same bill.');
      }

      const category = normalizeBillCategory(row.category || row['Category']);
      const rawCategory = row.category ?? row['Category'];
      if (rawCategory !== undefined && String(rawCategory).trim()) {
        if (!category) {
          addRowError('Category must be Inventory, Expense, Asset, or Service.');
        } else if (billEntry.category && billEntry.rawItems.length > 0 && billEntry.category !== category) {
          if (billEntry.categoryExplicit) {
            addRowError('Category differs between rows for the same bill.');
          } else {
            billEntry.category = category;
            billEntry.categoryExplicit = true;
          }
        } else {
          billEntry.category = category;
          billEntry.categoryExplicit = true;
        }
      }

      const rawPos = row.placeOfSupply ?? row['Place of Supply'] ?? row['POS'];
      const placeOfSupply = rawPos === undefined || rawPos === null || String(rawPos).trim() === ''
        ? ''
        : extractStateCode(rawPos);
      const hasRawPos = rawPos !== undefined && rawPos !== null && String(rawPos).trim() !== '';
      if (hasRawPos && (!placeOfSupply || !VALID_STATE_CODES.has(placeOfSupply))) {
        addRowError('Place of Supply must be a valid state code or state name.');
      } else if (placeOfSupply && billEntry.placeOfSupply && billEntry.placeOfSupply !== placeOfSupply) {
        addRowError('Place of Supply differs between rows for the same bill.');
      } else if (placeOfSupply) {
        billEntry.placeOfSupply = placeOfSupply;
      }

      const rcmValue = parseImportBoolean(row.isReverseCharge ?? row['RCM'], false);
      const itcValue = parseImportBoolean(row.itcEligible ?? row['ITC Eligible'], true);
      if (rcmValue === null) addRowError('RCM must be Yes/No or True/False.');
      else if (billEntry.rawItems.length > 0 && billEntry.isReverseCharge !== rcmValue) {
        addRowError('RCM setting differs between rows for the same bill.');
      } else billEntry.isReverseCharge = rcmValue;
      if (itcValue === null) addRowError('ITC Eligible must be Yes/No or True/False.');
      else if (billEntry.rawItems.length > 0 && billEntry.itcEligible !== itcValue) {
        addRowError('ITC Eligible setting differs between rows for the same bill.');
      } else billEntry.itcEligible = itcValue;

      const getNumber = (values, label, { required = false, fallback = null } = {}) => {
        const raw = values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
        if (raw === undefined) {
          if (required) addRowError(`${label} is required and must be numeric.`);
          return fallback;
        }
        const parsed = parseImportNumber(raw);
        if (parsed === null || Number.isNaN(parsed)) {
          addRowError(`${label} must be a valid number.`);
          return fallback;
        }
        if (parsed < 0) {
          addRowError(`${label} cannot be negative.`);
          return fallback;
        }
        return parsed;
      };

      const quantity = getNumber([row.quantity, row['Quantity'], row['Qty']], 'Quantity', { fallback: 1 });
      if (quantity <= 0) addRowError('Quantity must be greater than zero.');

      const rate = getNumber([row.rate, row['Rate'], row['Price']], 'Rate', { fallback: 0 });
      const discount = getNumber([row.discount, row['Discount'], row['Discount Amount']], 'Discount', { fallback: 0 });
      const rawTaxable = getNumber(
        [row.taxableAmount, row['Taxable Amount'], row['Taxable Value'], row['Taxable']],
        'Taxable Amount'
      );
      const rawTotal = getNumber(
        [row.totalAmount, row['Total Amount'], row['Total Value'], row['Bill Value'], row['Invoice Value'], row['Total']],
        'Total Amount'
      );
      const rawGstRate = getNumber([row.gstRate, row['GST Rate (%)'], row['GST Rate'], row['GST %']], 'GST Rate', { fallback: null });
      const taxPreference = normalizeTaxPreference(row.taxPreference || row['Tax Preference']);
      const cessRate = getNumber([row.cessRate, row['Cess Rate (%)']], 'Cess Rate', { fallback: 0 });
      const cessAmount = getNumber([row.cessAmount, row['Cess Amount']], 'Cess Amount');
      const cgstAmount = getNumber([row.cgstAmount, row['CGST Amount'], row['CGST']], 'CGST');
      const sgstAmount = getNumber([row.sgstAmount, row['SGST Amount'], row['SGST']], 'SGST');
      const igstAmount = getNumber([row.igstAmount, row['IGST Amount'], row['IGST']], 'IGST');
      const hsnSac = String(row.hsnSac || row['HSN/SAC'] || row['HSN'] || '').trim();
      const description = String(row.description || row['Description'] || row['Item Name'] || 'General Expense').trim();

      let inferredGstRate = false;
      let resolvedGstRate = rawGstRate === null ? 0 : rawGstRate;
      if (taxPreference === 'TAXABLE' && rawGstRate === null) {
        const taxableBase = rawTaxable !== null
          ? rawTaxable
          : (rate > 0 ? Math.max(0, quantity * rate - discount) : 0);
        const hasExplicitGst = cgstAmount !== null || sgstAmount !== null || igstAmount !== null;
        const explicitTaxSum = (cgstAmount ?? 0) + (sgstAmount ?? 0) + (igstAmount ?? 0);
        let inferredSlab = hasExplicitGst
          ? inferGstSlabFromTaxAmount(taxableBase, explicitTaxSum)
          : null;
        if (inferredSlab === null && !hasExplicitGst && rawTotal !== null && taxableBase > 0) {
          const inferredTaxFromTotal = Math.round((rawTotal - taxableBase - (cessAmount || 0)) * 100) / 100;
          if (inferredTaxFromTotal >= 0) {
            inferredSlab = inferGstSlabFromTaxAmount(taxableBase, inferredTaxFromTotal);
          }
        }
        if (inferredSlab !== null) {
          resolvedGstRate = inferredSlab;
          inferredGstRate = true;
        } else {
          addRowError('GST Rate is required for a taxable purchase line.');
        }
      }
      const gstRate = resolvedGstRate > 0 && resolvedGstRate <= 1 ? resolvedGstRate * 100 : resolvedGstRate;

      if (!isValidGstSlab(gstRate)) {
        addRowError(`GST Rate ${gstRate}% is not a supported slab.`);
      }
      if (taxPreference !== 'TAXABLE' && (
        Number(cgstAmount) > 0 || Number(sgstAmount) > 0 || Number(igstAmount) > 0 ||
        Number(cessRate) > 0 || Number(cessAmount) > 0
      )) {
        addRowError('Nil, exempt, and non-GST lines cannot include GST or cess amounts.');
      }
      if (rate === 0 && rawTaxable === null && rawTotal === null) {
        addRowError('Provide Rate, Taxable Amount, or Total Amount for each line.');
      }
      if (!vendorGstin && !vendorStateCode && gstRate > 0 && taxPreference === 'TAXABLE' &&
          !(Number(igstAmount) > 0 || Number(cgstAmount) > 0 || Number(sgstAmount) > 0)) {
        addRowError('Vendor GSTIN, Vendor State, or explicit GST amounts are required to determine the tax split.');
      }
      if (documentType !== 'INVOICE' && !['CREDIT_NOTE', 'DEBIT_NOTE'].includes(documentType)) {
        addRowError('Unsupported purchase document type.');
      }

      const calculatedRate = rate > 0
        ? rate
        : (rawTaxable !== null
          ? (rawTaxable + discount) / quantity
          : (rawTotal !== null
            ? ((rawTotal / (1 + ((gstRate + cessRate) / 100)) + discount) / quantity)
            : 0));
      if (discount > quantity * calculatedRate) {
        addRowError('Discount cannot exceed the line item value.');
      }

      billEntry.rawItems.push({
        name: description,
        description,
        hsnSac,
        unit: row.unit || row['Unit (UQC)'] || 'PCS',
        quantity,
        rate: calculatedRate,
        discount,
        gstRate,
        taxPreference,
        placeOfSupply,
        taxableAmount: rawTaxable === null ? undefined : rawTaxable,
        cgstAmount: cgstAmount === null ? undefined : cgstAmount,
        sgstAmount: sgstAmount === null ? undefined : sgstAmount,
        igstAmount: igstAmount === null ? undefined : igstAmount,
        cessRate,
        cessAmount: cessAmount === null ? undefined : cessAmount,
        inferredGstRate
      });
      billEntry.declaredTotals.push({ row: rowNum, taxable: rawTaxable, total: rawTotal });
    }

    let importedCount = 0;
    let skippedCount = 0;

    const billNumbers = Array.from(new Set(Array.from(billMap.values()).map((bill) => bill.billNumber)));
    const existingBills = await Bill.find({
      workspaceId,
      billNumber: { $in: billNumbers }
    }).select('billNumber vendorGstin vendorName documentType').lean();
    for (const bill of billMap.values()) {
      try {
        const alreadyExists = existingBills.some((existing) =>
          normalizeBillIdentityPart(existing.billNumber) === normalizeBillIdentityPart(bill.billNumber) &&
          String(existing.documentType || 'INVOICE').toUpperCase() === bill.documentType &&
          sameBillSupplier(existing, bill)
        );
        if (alreadyExists) {
          if (options.skipDuplicates !== false) {
            skippedCount++;
            continue;
          } else {
            errors.push({ billNumber: bill.billNumber, error: 'Already exists' });
            continue;
          }
        }

        if (bill.invalid) continue;

        const buyerPos = extractStateCode(buyerGstin);
        const supplierStateForCalc = extractStateCode(bill.vendorGstin) || bill.vendorStateCode;
        let placeOfSupply = bill.placeOfSupply || buyerPos;
        const explicitIgstOnly =
          bill.rawItems.length > 0 &&
          bill.rawItems.every(
            (item) =>
              Number(item.igstAmount) > 0 &&
              !(Number(item.cgstAmount) > 0) &&
              !(Number(item.sgstAmount) > 0)
          );
        let forceSupplyType = null;
        if (explicitIgstOnly && supplierStateForCalc && extractStateCode(placeOfSupply) === supplierStateForCalc) {
          if (buyerPos && buyerPos !== supplierStateForCalc) {
            placeOfSupply = buyerPos;
          } else if (!buyerPos && bill.rawItems.every((item) => item.inferredGstRate)) {
            forceSupplyType = 'INTER';
          }
        }
        if (!placeOfSupply && bill.rawItems.some((item) => item.gstRate > 0 && item.taxPreference === 'TAXABLE')) {
          throw new Error('Place of Supply or buyer GSTIN is required to calculate purchase GST correctly.');
        }
        const calc = calculateInvoiceTotals(
          bill.rawItems,
          bill.vendorGstin || bill.vendorStateCode,
          placeOfSupply,
          { isReverseCharge: bill.isReverseCharge, forceSupplyType }
        );

        const validationErrors = [];
        let roundOffAmount = 0;
        calc.calculatedItems.forEach((item, index) => {
          const source = bill.rawItems[index];
          const declared = bill.declaredTotals[index];
          const amountTolerance = source.inferredGstRate
            ? PURCHASE_INFERRED_TOLERANCE
            : PURCHASE_AMOUNT_TOLERANCE;
          if (declared.taxable !== null && Math.abs(declared.taxable - item.taxableAmount) > 0.01) {
            validationErrors.push(`Row ${declared.row}: Taxable Amount differs from Quantity × Rate − Discount.`);
          }
          const expectedTax = item.totalTax;
          if (source.taxPreference === 'TAXABLE') {
            const rateTax = Math.round((item.taxableAmount * item.gstRate / 100) * 100) / 100;
            if (Math.abs((item.cgstAmount + item.sgstAmount + item.igstAmount) - rateTax) > amountTolerance) {
              validationErrors.push(`Row ${declared.row}: GST amounts differ from Taxable Amount × GST Rate by more than ₹0.02.`);
            }
            const supplierState = extractStateCode(bill.vendorGstin) || bill.vendorStateCode;
            const posState = extractStateCode(placeOfSupply);
            if (supplierState && posState) {
              const isIntraState = forceSupplyType === 'INTER' ? false : supplierState === posState;
              const halfTax = Math.round((item.taxableAmount * item.gstRate / 200) * 100) / 100;
              const expected = isIntraState
                ? { cgst: halfTax, sgst: halfTax, igst: 0 }
                : { cgst: 0, sgst: 0, igst: rateTax };
              if (
                Math.abs(item.cgstAmount - expected.cgst) > amountTolerance ||
                Math.abs(item.sgstAmount - expected.sgst) > amountTolerance ||
                Math.abs(item.igstAmount - expected.igst) > amountTolerance
              ) {
                validationErrors.push(`Row ${declared.row}: CGST/SGST/IGST split does not match the Place of Supply.`);
              }
            }
            if (source.cessRate > 0 && source.cessAmount !== undefined) {
              const expectedCess = Math.round((item.taxableAmount * source.cessRate / 100) * 100) / 100;
              if (Math.abs(source.cessAmount - expectedCess) > amountTolerance) {
                validationErrors.push(`Row ${declared.row}: Cess Amount differs from Taxable Amount × Cess Rate by more than ₹0.02.`);
              }
            }
          }
          if (declared.total !== null) {
            const expectedBillTotal = item.taxableAmount + (bill.isReverseCharge ? 0 : expectedTax);
            const lineDifference = declared.total - expectedBillTotal;
            if (Math.abs(lineDifference) > amountTolerance) {
              validationErrors.push(`Row ${declared.row}: Total Amount differs from calculated line total by more than ₹0.02.`);
            } else {
              roundOffAmount += lineDifference;
            }
          }

        });
        if (validationErrors.length > 0) {
          errors.push(...validationErrors.map((error) => ({ billNumber: bill.billNumber, error })));
          continue;
        }

        const calculatedItems = calc.calculatedItems.map((item) => ({
          ...item,
          totalAmount: bill.isReverseCharge ? item.taxableAmount : item.totalAmount
        }));
        await Bill.create({
          workspaceId,
          billNumber: bill.billNumber,
          documentType: bill.documentType,
          vendorName: bill.vendorName,
          vendorGstin: bill.vendorGstin,
          vendorStateCode: bill.vendorStateCode,
          placeOfSupply,
          billDate: bill.billDate,
          dueDate: bill.dueDate || undefined,
          category: bill.category,
          lineItems: calculatedItems,
          subTotal: calc.subTotal,
          totalCgst: calc.totalCgst,
          totalSgst: calc.totalSgst,
          totalIgst: calc.totalIgst,
          totalCess: calc.totalCess,
          totalTax: calc.totalTax,
          roundOffAmount: Math.round(roundOffAmount * 100) / 100,
          grandTotal: Math.round(((bill.isReverseCharge ? calc.subTotal : calc.grandTotal) + roundOffAmount) * 100) / 100,
          status: bill.status,
          isReverseCharge: bill.isReverseCharge,
          itcEligible: bill.itcEligible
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