const SALES_NUMBER_KEYS = new Set(['invoicenumber', 'invoiceno', 'invno']);
const SALES_PARTY_KEYS = new Set(['customername', 'customer', 'customergstin', 'customeraddress']);
const SALES_EXTRA_KEYS = new Set([
  'invoicedate',
  'ecommercetable',
  'ecomreportingtable',
  'ecomoperatorgstin',
  'ecomsuppliergstin'
]);

const BILL_NUMBER_KEYS = new Set(['billnumber', 'billno']);
const BILL_PARTY_KEYS = new Set([
  'vendorname',
  'vendor',
  'vendorgstin',
  'vendorstate',
  'vendorstatecode'
]);
const BILL_EXTRA_KEYS = new Set(['billdate', 'rcm', 'isreversecharge', 'reversecharge', 'itceligible']);

function normalizeHeaderKey(key) {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/#/g, 'number')
    .replace(/[^a-z0-9]/g, '');
}

function hasAnyKey(headerSet, candidates) {
  for (const candidate of candidates) {
    if (headerSet.has(candidate)) return true;
  }
  return false;
}

/**
 * Validates whether uploaded spreadsheet rows match the selected import module ('sales' or 'bills').
 * Returns { valid: true } or { valid: false, detectedType, message }.
 */
function validateImportSheetRows(rows, expectedType) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { valid: true };
  }

  const headerSet = new Set();
  for (const row of rows.slice(0, 20)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    for (const rawKey of Object.keys(row)) {
      const normalized = normalizeHeaderKey(rawKey);
      if (normalized) headerSet.add(normalized);
    }
  }

  if (headerSet.size === 0) {
    return {
      valid: false,
      detectedType: null,
      message:
        expectedType === 'sales'
          ? "No readable Sales Invoices columns were found. Expected headers like 'Invoice Number' and 'Customer Name'."
          : "No readable Purchase Bills columns were found. Expected headers like 'Bill Number' and 'Vendor Name'."
    };
  }

  const hasSalesPrimary = hasAnyKey(headerSet, SALES_NUMBER_KEYS) || hasAnyKey(headerSet, SALES_PARTY_KEYS);
  const hasSalesSignal = hasSalesPrimary || hasAnyKey(headerSet, SALES_EXTRA_KEYS);

  const hasBillsPrimary = hasAnyKey(headerSet, BILL_NUMBER_KEYS) || hasAnyKey(headerSet, BILL_PARTY_KEYS);
  const hasBillsSignal = hasBillsPrimary || hasAnyKey(headerSet, BILL_EXTRA_KEYS);

  if (expectedType === 'sales') {
    if (hasBillsSignal && !hasSalesPrimary) {
      return {
        valid: false,
        detectedType: 'bills',
        message:
          "Wrong module selected for this file: the spreadsheet contains Purchase Bills columns (such as 'Bill Number' or 'Vendor Name'), not Sales Invoices. Please switch 'Select Module to Import' to 'Purchase Bills' to import it."
      };
    }
    if (!hasSalesPrimary) {
      return {
        valid: false,
        detectedType: null,
        message:
          "This spreadsheet does not match the Sales Invoices format (missing required columns like 'Invoice Number' and 'Customer Name'). Download the Sales Invoices sample template or check your headers."
      };
    }
    return { valid: true };
  }

  if (expectedType === 'bills') {
    if (hasSalesSignal && !hasBillsPrimary) {
      return {
        valid: false,
        detectedType: 'sales',
        message:
          "Wrong module selected for this file: the spreadsheet contains Sales Invoices columns (such as 'Invoice Number' or 'Customer Name'), not Purchase Bills. Please switch 'Select Module to Import' to 'Sales Invoices' to import it."
      };
    }
    if (!hasBillsPrimary) {
      return {
        valid: false,
        detectedType: null,
        message:
          "This spreadsheet does not match the Purchase Bills format (missing required columns like 'Bill Number' and 'Vendor Name'). Download the Purchase Bills sample template or check your headers."
      };
    }
    return { valid: true };
  }

  return { valid: true };
}

module.exports = {
  normalizeHeaderKey,
  validateImportSheetRows
};

