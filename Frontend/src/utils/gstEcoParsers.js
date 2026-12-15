import {
  parseFlipkartGstrReport,
  buildFlipkartImportPayload,
  resolveIndianStateCode
} from './flipkartImportParser.js';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[A-Z0-9]{1}Z[A-Z0-9]{1}$/;
const ETIN_REGEX = /^[A-Z0-9._\s]{15}$/;

export const GST_ECO_PLATFORMS = [
  {
    id: 'AMAZON',
    name: 'Amazon',
    shortCode: 'AMZ',
    tableGroup: 'A',
    tableLabel: 'Table 14(a) — TCS u/s 52',
    ecomReportingTable: 'SUPECOM_52',
    supecoBucket: 'clttx',
    subtitle: 'Supplies made through Amazon liable to TCS u/s 52',
    accent: 'amber',
    sampleHeaderHints: 'Amazon MTR / B2C / Tax Report or GST(eco) template'
  },
  {
    id: 'FLIPKART',
    name: 'Flipkart',
    shortCode: 'FLK',
    tableGroup: 'A',
    tableLabel: 'Table 14(a) — TCS u/s 52',
    ecomReportingTable: 'SUPECOM_52',
    supecoBucket: 'clttx',
    subtitle: 'Flipkart GSTR-1 / GSTR-8 report & TCS supplies u/s 52',
    accent: 'blue',
    sampleHeaderHints: 'Flipkart GSTR-1 & GSTR-8 multi-sheet report or GST(eco) template'
  },
  {
    id: 'MEESHO',
    name: 'Meesho',
    shortCode: 'MSH',
    tableGroup: 'A',
    tableLabel: 'Table 14(a) — TCS u/s 52',
    ecomReportingTable: 'SUPECOM_52',
    supecoBucket: 'clttx',
    subtitle: 'Supplies made through Meesho liable to TCS u/s 52',
    accent: 'pink',
    sampleHeaderHints: 'Meesho GST / TCS Sales report or GST(eco) template'
  },
  {
    id: 'ZOMATO',
    name: 'Zomato',
    shortCode: 'ZMT',
    tableGroup: 'B',
    tableLabel: 'Table 14(b) — Liable u/s 9(5)',
    ecomReportingTable: 'SUPECOM_95',
    supecoBucket: 'paytx',
    subtitle: 'Supplies through Zomato where tax is paid by operator u/s 9(5)',
    accent: 'rose',
    sampleHeaderHints: 'Zomato Merchant Payout / 9(5) GST sheet or GST(eco) template'
  },
  {
    id: 'SWIGGY',
    name: 'Swiggy',
    shortCode: 'SWG',
    tableGroup: 'B',
    tableLabel: 'Table 14(b) — Liable u/s 9(5)',
    ecomReportingTable: 'SUPECOM_95',
    supecoBucket: 'paytx',
    subtitle: 'Supplies through Swiggy where tax is paid by operator u/s 9(5)',
    accent: 'orange',
    sampleHeaderHints: 'Swiggy Restaurant / 9(5) GST sheet or GST(eco) template'
  }
];

export const GST_ECO_PLATFORM_MAP = Object.fromEntries(
  GST_ECO_PLATFORMS.map((p) => [p.id, p])
);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function toNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const cleaned = String(val ?? '').replace(/[₹,\s%]/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function normKey(key) {
  return String(key || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function pickField(row, aliases = []) {
  if (!row || typeof row !== 'object') return undefined;
  const keyMap = new Map();
  for (const k of Object.keys(row)) {
    keyMap.set(normKey(k), row[k]);
  }
  for (const alias of aliases) {
    const val = keyMap.get(normKey(alias));
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return val;
    }
  }
  return undefined;
}

function parseFlexibleDate(val, fallbackIso) {
  if (val === undefined || val === null || String(val).trim() === '') return fallbackIso;
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  if (typeof val === 'number' && val > 20000 && val < 90000) {
    const epoch = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
    if (!Number.isNaN(epoch.getTime())) return epoch.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  const ddmmyyyy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (ddmmyyyy) {
    const [, d, m, y] = ddmmyyyy;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const yyyymmdd = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (yyyymmdd) {
    const [, y, m, d] = yyyymmdd;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return fallbackIso;
}

function getLastDayOfPeriodIso(period) {
  const clean = String(period || '').trim();
  if (!/^(0[1-9]|1[0-2])\d{4}$/.test(clean)) {
    return new Date().toISOString().slice(0, 10);
  }
  const month = Number(clean.slice(0, 2));
  const year = Number(clean.slice(2));
  const lastDay = new Date(Date.UTC(year, month, 0));
  return lastDay.toISOString().slice(0, 10);
}

function inferSlabRate(taxable, totalTax) {
  if (!taxable || taxable <= 0 || totalTax <= 0) return 0;
  const rawPct = (totalTax / taxable) * 100;
  const slabs = [0, 0.25, 3, 5, 12, 18, 28];
  let best = round2(rawPct);
  let minDiff = Infinity;
  for (const s of slabs) {
    const diff = Math.abs(rawPct - s);
    if (diff < minDiff && diff <= 0.35) {
      minDiff = diff;
      best = s;
    }
  }
  return best;
}

export function isValidOperatorGstin(value) {
  const clean = String(value || '').trim().toUpperCase();
  return GSTIN_REGEX.test(clean) || ETIN_REGEX.test(clean);
}

/**
 * Parse an uploaded Excel/CSV workbook for a specific GST(eco) platform.
 */
export function parseGstEcoWorkbook(workbook, xlsxLib, platformId, options = {}) {
  const platform = GST_ECO_PLATFORM_MAP[String(platformId || '').toUpperCase()];
  if (!platform) {
    throw new Error('Unsupported GST(eco) platform selected.');
  }

  const period = String(options.period || '').trim();
  const sellerGstin = String(options.sellerGstin || '').trim().toUpperCase();
  const homeState = resolveIndianStateCode(sellerGstin.slice(0, 2), '06') || '06';
  const defaultOperatorGstin = String(options.operatorGstin || '').trim().toUpperCase();
  const defaultDateIso = getLastDayOfPeriodIso(period);

  // Use native multi-sheet Flipkart parser when a Flipkart GSTR-1/GSTR-8 report is uploaded
  if (platform.id === 'FLIPKART') {
    const fkReport = parseFlipkartGstrReport(workbook, xlsxLib);
    if (fkReport) {
      const built = buildFlipkartImportPayload(fkReport, {
        period,
        sellerGstinFallback: sellerGstin
      });
      const resolvedEtin = defaultOperatorGstin || fkReport.operatorGstin || '';
      const rows = built.rows.map((row) => ({
        ...row,
        isEcommerce: true,
        ecomPlatform: 'FLIPKART',
        ecomReportingTable: 'SUPECOM_52',
        ecomOperatorGstin: resolvedEtin || row.ecomOperatorGstin || ''
      }));
      return {
        platform,
        parserType: 'FLIPKART_MULTI_SHEET',
        detectedOperatorGstin: resolvedEtin,
        sellerGstin: fkReport.sellerGstin || sellerGstin,
        docSeries: built.docSeries || [],
        rows,
        warnings: fkReport.isEmpty ? ['Workbook contains 0 taxable supplies across Flipkart sheets.'] : []
      };
    }
  }

  // Generic tabular Excel/CSV parser across Amazon, Flipkart, Meesho, Zomato, Swiggy
  const sheetName = workbook?.SheetNames?.[0];
  if (!sheetName) {
    throw new Error('Uploaded workbook does not contain any readable sheets.');
  }

  const rawRows = xlsxLib.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    throw new Error('Uploaded sheet is empty or has no data rows.');
  }

  let detectedOperatorGstin = defaultOperatorGstin;
  const parsedRows = [];
  const warnings = [];
  const usedInums = new Set();

  rawRows.forEach((raw, idx) => {
    const rowEtinRaw = pickField(raw, [
      'E-Com Operator GSTIN', 'Operator GSTIN', 'Marketplace TCS GSTIN', 'TCS GSTIN',
      'GSTIN of Flipkart.Com', 'Amazon GSTIN', 'Meesho GSTIN', 'Zomato GSTIN', 'Swiggy GSTIN',
      'ETIN', 'ecomOperatorGstin'
    ]);
    const rowEtin = String(rowEtinRaw || '').trim().toUpperCase().slice(0, 15);
    if (!detectedOperatorGstin && rowEtin) {
      detectedOperatorGstin = rowEtin;
    }
    const effectiveEtin = defaultOperatorGstin || rowEtin;

    const rawTxType = String(pickField(raw, [
      'Document Type', 'Transaction Type', 'Order Status', 'Type', 'Doc Type', 'documentType'
    ]) || '').trim().toUpperCase();

    if (rawTxType === 'CANCEL' || rawTxType === 'CANCELLED') {
      return;
    }

    let taxable = toNum(pickField(raw, [
      'Taxable Amount', 'Taxable Value', 'Net Taxable Value', 'Taxable Sale Value',
      'Total Taxable Sale Value', 'Principal Amount', 'Tax Exclusive Gross',
      'Net Order Value', 'Item Total', 'Subtotal', 'taxableAmount'
    ]));
    let igst = toNum(pickField(raw, ['IGST Amount', 'IGST Tax', 'IGST', 'igstAmount']));
    let cgst = toNum(pickField(raw, ['CGST Amount', 'CGST Tax', 'CGST', 'cgstAmount']));
    let sgst = toNum(pickField(raw, ['SGST Amount', 'SGST Tax', 'SGST', 'UTGST', 'sgstAmount']));
    let cess = toNum(pickField(raw, ['Cess Amount', 'Cess', 'cessAmount']));

    const isNegativeRow = taxable < 0 || igst < 0 || cgst < 0 || sgst < 0;
    const isReturnTx =
      isNegativeRow ||
      rawTxType.includes('CREDIT') ||
      rawTxType.includes('REFUND') ||
      rawTxType.includes('RETURN') ||
      rawTxType === 'RTO' ||
      rawTxType === 'CN';

    taxable = round2(Math.abs(taxable));
    igst = round2(Math.abs(igst));
    cgst = round2(Math.abs(cgst));
    sgst = round2(Math.abs(sgst));
    cess = round2(Math.abs(cess));

    if (taxable === 0 && igst === 0 && cgst === 0 && sgst === 0) {
      return;
    }

    const posRaw = pickField(raw, [
      'Place of Supply', 'Ship To State', 'Delivered State Code', 'Delivered State (PoS)',
      'End Customer State New', 'Customer State', 'State', 'POS', 'placeOfSupply'
    ]);
    const pos = resolveIndianStateCode(posRaw, homeState) || homeState;
    const isInterState = pos !== homeState;

    const explicitRate = toNum(pickField(raw, [
      'GST Rate (%)', 'GST Rate', 'GST %', 'Tax Rate', 'Rate %', 'gstRate'
    ]));
    const sumTax = round2(igst + cgst + sgst);
    const gstRate = explicitRate > 0 ? round2(explicitRate) : inferSlabRate(taxable, sumTax);

    // If tax amounts were omitted in sheet, compute them from taxable * gstRate;
    // otherwise normalize tax heads to match Intra vs Inter-state POS cleanly.
    if (sumTax === 0 && gstRate > 0 && taxable > 0) {
      const calcTax = round2((taxable * gstRate) / 100);
      if (isInterState) {
        igst = calcTax;
      } else {
        cgst = round2(calcTax / 2);
        sgst = round2(calcTax - cgst);
      }
    } else if (isInterState && igst === 0 && (cgst > 0 || sgst > 0)) {
      igst = round2(cgst + sgst);
      cgst = 0;
      sgst = 0;
    } else if (!isInterState && cgst === 0 && sgst === 0 && igst > 0) {
      cgst = round2(igst / 2);
      sgst = round2(igst - cgst);
      igst = 0;
    }

    const cleanedInum = String(pickField(raw, [
      'Invoice Number', 'Invoice No', 'Order ID', 'Order Number', 'Sub Order No',
      'Document Number', 'invoiceNumber'
    ]) || '').trim().toUpperCase().replace(/[^A-Z0-9/-]/g, '');
    const rawInum = cleanedInum.length > 16 ? cleanedInum.slice(-16) : cleanedInum;

    const docType = isReturnTx ? 'CREDIT_NOTE' : 'INVOICE';
    let invoiceNumber = rawInum || `${platform.shortCode}${period.slice(0, 4)}${String(idx + 1).padStart(4, '0')}`.slice(0, 16);
    if (usedInums.has(`${docType}:${invoiceNumber}`)) {
      invoiceNumber = `${platform.shortCode}${String(idx + 1).padStart(5, '0')}`.slice(0, 16);
    }
    usedInums.add(`${docType}:${invoiceNumber}`);

    const rawDate = pickField(raw, [
      'Invoice Date', 'Order Date', 'Transaction Date', 'Date', 'invoiceDate'
    ]);
    const invoiceDate = parseFlexibleDate(rawDate, defaultDateIso);

    const customerName = String(pickField(raw, [
      'Customer Name', 'Buyer Name', 'Recipient Name', 'customerName'
    ]) || `${platform.name} Customer (${pos})`).trim();
    const customerGstin = String(pickField(raw, [
      'Customer GSTIN', 'Buyer GSTIN', 'Customer Bill To Gstid', 'customerGstin'
    ]) || '').trim().toUpperCase();
    const cleanCustomerGstin = GSTIN_REGEX.test(customerGstin) ? customerGstin : '';

    const hsnSac = String(pickField(raw, ['HSN/SAC', 'HSN', 'SAC', 'hsnSac']) || (platform.tableGroup === 'B' ? '996331' : '9999')).trim();
    const itemName = String(pickField(raw, [
      'Item Name', 'Product Name', 'SKU', 'Description', 'itemName'
    ]) || `${platform.name} ${platform.tableGroup === 'B' ? '9(5) Supply' : 'TCS Supply'}`).trim();
    const quantity = Math.max(0.01, toNum(pickField(raw, ['Quantity', 'Qty', 'quantity'])) || 1);
    const totalTax = round2(igst + cgst + sgst + cess);
    const totalAmount = round2(taxable + totalTax);

    parsedRows.push({
      invoiceNumber,
      invoiceDate,
      documentType: docType,
      customerName,
      customerGstin: cleanCustomerGstin,
      placeOfSupply: pos,
      itemName,
      hsnSac,
      unit: platform.tableGroup === 'B' ? 'OTH' : 'NOS',
      quantity,
      rate: taxable > 0 ? 0 : round2(taxable / quantity),
      discount: 0,
      taxableAmount: taxable,
      gstRate,
      igstAmount: igst,
      cgstAmount: cgst,
      sgstAmount: sgst,
      cessRate: 0,
      cessAmount: cess,
      totalAmount,
      status: 'Sent',
      isEcommerce: true,
      ecomPlatform: platform.id,
      ecomReportingTable: platform.ecomReportingTable,
      ecomOperatorGstin: effectiveEtin,
      notes: `Imported via GST(eco) ${platform.name} (${platform.tableLabel})`
    });
  });

  if (parsedRows.length === 0) {
    throw new Error(`No valid non-zero ${platform.name} transactions were found in the uploaded sheet.`);
  }

  if (!detectedOperatorGstin) {
    warnings.push(`Operator GSTIN (etin) not found in the Excel sheet. Please enter the 15-character ${platform.name} GSTIN before saving so Table 14 validates cleanly.`);
  }

  return {
    platform,
    parserType: 'TABULAR',
    detectedOperatorGstin,
    sellerGstin,
    docSeries: [],
    rows: parsedRows,
    warnings
  };
}

/**
 * Compute GSTN Table 14 (supeco.clttx / supeco.paytx) operator breakdown from invoice records.
 */
export function computePlatformTable14Summary(rows = [], platformId = '') {
  const byOperator = new Map();
  let invoiceCount = 0;
  let creditNoteCount = 0;
  let netTaxable = 0;
  let totalIgst = 0;
  let totalCgst = 0;
  let totalSgst = 0;
  let totalCess = 0;

  for (const row of rows) {
    if (!row || row.status === 'Cancelled') continue;
    const isCn = String(row.documentType || '').toUpperCase() === 'CREDIT_NOTE';
    const sign = isCn ? -1 : 1;
    if (isCn) creditNoteCount += 1;
    else invoiceCount += 1;

    const taxable = Number(row.taxableAmount ?? row.subTotal ?? 0) * sign;
    const igst = Number(row.igstAmount ?? row.totalIgst ?? 0) * sign;
    const cgst = Number(row.cgstAmount ?? row.totalCgst ?? 0) * sign;
    const sgst = Number(row.sgstAmount ?? row.totalSgst ?? 0) * sign;
    const cess = Number(row.cessAmount ?? row.totalCess ?? 0) * sign;

    netTaxable += taxable;
    totalIgst += igst;
    totalCgst += cgst;
    totalSgst += sgst;
    totalCess += cess;

    const etin = String(row.ecomOperatorGstin || 'UNASSIGNED').trim().toUpperCase() || 'UNASSIGNED';
    if (!byOperator.has(etin)) {
      byOperator.set(etin, {
        etin,
        platformId,
        count: 0,
        suppval: 0,
        igst: 0,
        cgst: 0,
        sgst: 0,
        cess: 0
      });
    }
    const bucket = byOperator.get(etin);
    bucket.count += 1;
    bucket.suppval += taxable;
    bucket.igst += igst;
    bucket.cgst += cgst;
    bucket.sgst += sgst;
    bucket.cess += cess;
  }

  return {
    recordCount: rows.length,
    invoiceCount,
    creditNoteCount,
    netTaxable: round2(netTaxable),
    totalIgst: round2(totalIgst),
    totalCgst: round2(totalCgst),
    totalSgst: round2(totalSgst),
    totalCess: round2(totalCess),
    totalTax: round2(totalIgst + totalCgst + totalSgst + totalCess),
    operators: Array.from(byOperator.values()).map((b) => ({
      ...b,
      suppval: round2(b.suppval),
      igst: round2(b.igst),
      cgst: round2(b.cgst),
      sgst: round2(b.sgst),
      cess: round2(b.cess)
    }))
  };
}

export async function downloadGstEcoTemplate(platformId, period = '112026', homeState = '06') {
  const platform = GST_ECO_PLATFORM_MAP[String(platformId || '').toUpperCase()];
  if (!platform) return;
  const XLSX = await import('xlsx');
  const dateStr = `15-${period.slice(0, 2) || '11'}-${period.slice(2) || '2026'}`;
  const sampleRow = {
    'Invoice Number': `${platform.shortCode}-1001`,
    'Invoice Date': dateStr,
    'Document Type': 'INVOICE',
    'Customer Name': `${platform.name} Buyer`,
    'Customer GSTIN': '',
    'Place of Supply': homeState || '06',
    'Item Name': platform.tableGroup === 'B' ? 'Restaurant Supply u/s 9(5)' : `${platform.name} Marketplace Supply`,
    'HSN/SAC': platform.tableGroup === 'B' ? '996331' : '6109',
    'Quantity': 1,
    'Taxable Amount': 1000,
    'GST Rate (%)': platform.tableGroup === 'B' ? 5 : 18,
    'IGST Amount': 0,
    'CGST Amount': platform.tableGroup === 'B' ? 25 : 90,
    'SGST Amount': platform.tableGroup === 'B' ? 25 : 90,
    'Cess Amount': 0,
    'E-Com Operator GSTIN': `${homeState || '06'}AACCA0000A1Z5`
  };
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet([sampleRow]);
  XLSX.utils.book_append_sheet(wb, ws, `${platform.name}_Table14`);
  XLSX.writeFile(wb, `GST_eco_${platform.id}_Table14_Template.xlsx`);
}

export async function exportGstEcoReport(platformId, period, rows = []) {
  const platform = GST_ECO_PLATFORM_MAP[String(platformId || '').toUpperCase()];
  if (!platform) return;
  const XLSX = await import('xlsx');
  const summary = computePlatformTable14Summary(rows, platform.id);
  const wb = XLSX.utils.book_new();

  const detailSheet = XLSX.utils.json_to_sheet(
    rows.map((r) => {
      const sign = String(r.documentType || '').toUpperCase() === 'CREDIT_NOTE' ? -1 : 1;
      return {
        'Invoice Number': r.invoiceNumber,
        'Invoice Date': r.invoiceDate ? String(r.invoiceDate).slice(0, 10) : '',
        'Document Type': r.documentType || 'INVOICE',
        'Place of Supply': r.placeOfSupply || '',
        'Operator GSTIN (etin)': r.ecomOperatorGstin || '',
        'Table 14 Section': platform.tableLabel,
        'Taxable Amount': round2(Number(r.taxableAmount ?? r.subTotal ?? 0) * sign),
        'IGST': round2(Number(r.igstAmount ?? r.totalIgst ?? 0) * sign),
        'CGST': round2(Number(r.cgstAmount ?? r.totalCgst ?? 0) * sign),
        'SGST': round2(Number(r.sgstAmount ?? r.totalSgst ?? 0) * sign),
        'Cess': round2(Number(r.cessAmount ?? r.totalCess ?? 0) * sign),
        'Grand Total': round2(Number(r.grandTotal ?? r.totalAmount ?? 0) * sign)
      };
    })
  );
  XLSX.utils.book_append_sheet(wb, detailSheet, 'Transactions');

  const table14Sheet = XLSX.utils.json_to_sheet(
    summary.operators.map((op) => ({
      'Operator GSTIN (etin)': op.etin,
      'Table 14 Bucket': platform.supecoBucket,
      'Record Count': op.count,
      'Net Supply Value (suppval)': op.suppval,
      'IGST': op.igst,
      'CGST': op.cgst,
      'SGST': op.sgst,
      'Cess': op.cess
    }))
  );
  XLSX.utils.book_append_sheet(wb, table14Sheet, 'Table14_Summary');
  XLSX.writeFile(wb, `GST_eco_${platform.id}_${period}_Report.xlsx`);
}

