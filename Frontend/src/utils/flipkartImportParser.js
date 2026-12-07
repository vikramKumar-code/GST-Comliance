const STATE_NAME_OR_ISO_TO_CODE = {
  'IN-JK': '01', 'JAMMU AND KASHMIR': '01', 'JAMMU KASHMIR': '01',
  'IN-HP': '02', 'HIMACHAL PRADESH': '02',
  'IN-PB': '03', 'PUNJAB': '03',
  'IN-CH': '04', 'CHANDIGARH': '04',
  'IN-UT': '05', 'IN-UK': '05', 'UTTARAKHAND': '05', 'UTTARANCHAL': '05',
  'IN-HR': '06', 'HARYANA': '06',
  'IN-DL': '07', 'DELHI': '07', 'NEW DELHI': '07', 'NCT OF DELHI': '07',
  'IN-RJ': '08', 'RAJASTHAN': '08',
  'IN-UP': '09', 'UTTAR PRADESH': '09',
  'IN-BR': '10', 'BIHAR': '10',
  'IN-SK': '11', 'SIKKIM': '11',
  'IN-AR': '12', 'ARUNACHAL PRADESH': '12',
  'IN-NL': '13', 'NAGALAND': '13',
  'IN-MN': '14', 'MANIPUR': '14',
  'IN-MZ': '15', 'MIZORAM': '15',
  'IN-TR': '16', 'TRIPURA': '16',
  'IN-ML': '17', 'MEGHALAYA': '17',
  'IN-AS': '18', 'ASSAM': '18',
  'IN-WB': '19', 'WEST BENGAL': '19',
  'IN-JH': '20', 'JHARKHAND': '20',
  'IN-OR': '21', 'IN-OD': '21', 'ODISHA': '21', 'ORISSA': '21',
  'IN-CT': '22', 'IN-CG': '22', 'CHHATTISGARH': '22', 'CHATTISGARH': '22',
  'IN-MP': '23', 'MADHYA PRADESH': '23',
  'IN-GJ': '24', 'GUJARAT': '24',
  'IN-DD': '25', 'DAMAN AND DIU': '25',
  'IN-DN': '26', 'IN-DH': '26', 'DADRA AND NAGAR HAVELI': '26',
  'DADRA AND NAGAR HAVELI AND DAMAN AND DIU': '26',
  'IN-MH': '27', 'MAHARASHTRA': '27',
  'IN-KA': '29', 'KARNATAKA': '29',
  'IN-GA': '30', 'GOA': '30',
  'IN-LD': '31', 'LAKSHADWEEP': '31',
  'IN-KL': '32', 'KERALA': '32',
  'IN-TN': '33', 'TAMIL NADU': '33',
  'IN-PY': '34', 'PUDUCHERRY': '34', 'PONDICHERRY': '34',
  'IN-AN': '35', 'ANDAMAN AND NICOBAR ISLANDS': '35', 'ANDAMAN AND NICOBAR': '35',
  'IN-TG': '36', 'IN-TS': '36', 'TELANGANA': '36',
  'IN-AP': '37', 'ANDHRA PRADESH': '37',
  'IN-LA': '38', 'LADAKH': '38'
};

const CODE_TO_STATE_NAME = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
  '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh',
  '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura',
  '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
  '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '25': 'Daman & Diu', '26': 'Dadra & Nagar Haveli', '27': 'Maharashtra', '29': 'Karnataka',
  '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman & Nicobar', '36': 'Telangana', '37': 'Andhra Pradesh',
  '38': 'Ladakh'
};

export function resolveIndianStateCode(raw, fallback = '') {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const clean = String(raw).replace(/\s+/g, ' ').trim().toUpperCase();
  const numMatch = clean.match(/^(\d{1,2})\b/);
  if (numMatch) return numMatch[1].padStart(2, '0');
  if (STATE_NAME_OR_ISO_TO_CODE[clean]) return STATE_NAME_OR_ISO_TO_CODE[clean];
  const normalized = clean.replace(/&/g, ' AND ').replace(/[^A-Z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (STATE_NAME_OR_ISO_TO_CODE[normalized]) return STATE_NAME_OR_ISO_TO_CODE[normalized];
  return fallback;
}

const normHeader = (cell) => String(cell ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const toNum = (val) => {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const n = Number(String(val ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
};
const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

function detectSectionFromHeaders(headers) {
  const norm = headers.map(normHeader);
  const joined = norm.join(' | ');

  if (joined.includes('return name') && joined.includes('sheet name') && joined.includes('reporting purpose')) {
    return 'INDEX';
  }
  if (joined.includes('amended period')) {
    return 'AMENDMENT';
  }
  if (joined.includes('gstin of flipkart') || joined.includes('seller id issued by flipkart')) {
    return 'GSTR8';
  }
  if (joined.includes('invoice series from') && joined.includes('invoice series to')) {
    return 'DOC_13';
  }
  if (joined.includes('hsn number') && (joined.includes('total taxable value') || joined.includes('total quantity'))) {
    return 'HSN_12';
  }
  if (joined.includes('invoice number') && joined.includes('invoice date') && joined.includes('taxable value')) {
    return 'B2CL_5B';
  }
  if (
    joined.includes('gross taxable value') &&
    joined.includes('aggregate taxable value') &&
    (joined.includes('delivered state (pos)') || joined.includes('delivered state code') || joined.includes('delivered state'))
  ) {
    return 'B2CS_7B2';
  }
  if (
    joined.includes('gross taxable value') &&
    joined.includes('aggregate taxable value') &&
    joined.includes('cgst %')
  ) {
    return 'B2CS_7A2';
  }
  return null;
}

function rowArrayToObj(headers, rowArr) {
  const obj = {};
  headers.forEach((h, idx) => {
    const key = normHeader(h);
    if (key) obj[key] = rowArr[idx];
  });
  return obj;
}

function findHeaderVal(obj, candidates) {
  for (const cand of candidates) {
    if (obj[cand] !== undefined && obj[cand] !== null && String(obj[cand]).trim() !== '') {
      return obj[cand];
    }
  }
  const keys = Object.keys(obj);
  for (const cand of candidates) {
    const matched = keys.find((k) => k.includes(cand));
    if (matched && obj[matched] !== undefined && obj[matched] !== null && String(obj[matched]).trim() !== '') {
      return obj[matched];
    }
  }
  return '';
}

function isBlankRow(arr) {
  return !Array.isArray(arr) || arr.every((c) => c === null || c === undefined || String(c).trim() === '');
}

function isTotalOrLabelRow(obj) {
  const firstVal = String(Object.values(obj)[0] ?? '').trim().toUpperCase();
  return firstVal === 'TOTAL' || firstVal === 'GRAND TOTAL' || firstVal.startsWith('NOTE:');
}

function getFullSheetMatrix(sheet, xlsxLib) {
  if (!sheet || typeof sheet !== 'object' || !xlsxLib?.utils) return [];
  let minR = Infinity;
  let minC = Infinity;
  let maxR = -1;
  let maxC = -1;

  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    if (!/^[A-Z]+\d+$/.test(key)) continue;
    const pos = xlsxLib.utils.decode_cell(key);
    if (pos.r < minR) minR = pos.r;
    if (pos.c < minC) minC = pos.c;
    if (pos.r > maxR) maxR = pos.r;
    if (pos.c > maxC) maxC = pos.c;
  }

  if (maxR < 0 || maxC < 0) {
    return xlsxLib.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  }

  const range = xlsxLib.utils.encode_range({
    s: { r: minR, c: minC },
    e: { r: maxR, c: maxC }
  });
  return xlsxLib.utils.sheet_to_json(sheet, { header: 1, defval: '', range });
}

/**
 * Inspects an XLSX workbook (multi-sheet or single-sheet CSV) and parses Flipkart GSTR-1/GSTR-8 reports.
 * Returns null if workbook is a normal flat invoice/bill spreadsheet.
 */
export function parseFlipkartGstrReport(workbook, xlsxLib) {
  if (!workbook || !Array.isArray(workbook.SheetNames) || workbook.SheetNames.length === 0) {
    return null;
  }

  let hasFlipkartMarkers = false;
  const sellerGstins = new Set();
  const b2clRows = [];
  const intraB2csRows = [];
  const interB2csRows = [];
  const docSeriesRows = [];
  const hsnRows = [];
  const gstr8Rows = [];

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const matrix = getFullSheetMatrix(sheet, xlsxLib);
    if (!Array.isArray(matrix) || matrix.length === 0) continue;

    let currentSection = null;
    let currentHeaders = [];

    for (const rawRow of matrix) {
      if (isBlankRow(rawRow)) continue;

      const textJoined = rawRow.map(normHeader).join(' ');
      if (
        textJoined.includes('report for gstr-1 and gstr-8') ||
        textJoined.includes('what is the use of this report') ||
        textJoined.includes('flipkart.com') ||
        textJoined.includes('gstin of flipkart')
      ) {
        hasFlipkartMarkers = true;
      }

      const detected = detectSectionFromHeaders(rawRow);
      if (detected) {
        hasFlipkartMarkers = true;
        currentSection = detected;
        currentHeaders = rawRow;
        continue;
      }

      if (!currentSection || currentSection === 'INDEX' || currentSection === 'AMENDMENT') {
        continue;
      }

      const obj = rowArrayToObj(currentHeaders, rawRow);
      if (isTotalOrLabelRow(obj)) continue;

      const gstin = String(findHeaderVal(obj, ['gstin']) || '').trim().toUpperCase();
      if (gstin && /^[0-9]{2}[A-Z0-9]{13}$/.test(gstin)) {
        sellerGstins.add(gstin);
      }

      if (currentSection === 'B2CL_5B') {
        const invNum = String(findHeaderVal(obj, ['invoice number']) || '').trim();
        if (!invNum) continue;
        b2clRows.push({
          gstin,
          posRaw: String(findHeaderVal(obj, ['delivered state (pos)', 'delivered state']) || '').trim(),
          invoiceNumber: invNum,
          invoiceDate: findHeaderVal(obj, ['invoice date']),
          invoiceAmount: toNum(findHeaderVal(obj, ['invoice amount rs.', 'invoice amount'])),
          igstRate: toNum(findHeaderVal(obj, ['igst %'])),
          taxableValue: toNum(findHeaderVal(obj, ['taxable value rs.', 'taxable value'])),
          igstAmount: toNum(findHeaderVal(obj, ['igst amount rs.', 'igst amount'])),
          cessRate: toNum(findHeaderVal(obj, ['cess %'])),
          cessAmount: toNum(findHeaderVal(obj, ['cess amount rs.', 'cess amount']))
        });
      } else if (currentSection === 'B2CS_7A2') {
        const grossTaxable = toNum(findHeaderVal(obj, ['gross taxable value rs.', 'gross taxable value']));
        const returnTaxable = toNum(findHeaderVal(obj, ['taxable sales return value rs.', 'taxable sales return value']));
        const netTaxable = toNum(findHeaderVal(obj, ['aggregate taxable value rs.', 'aggregate taxable value']));
        const cgstRate = toNum(findHeaderVal(obj, ['cgst %']));
        const sgstRate = toNum(findHeaderVal(obj, ['sgst/ut %', 'sgst %']));
        const cgstAmount = toNum(findHeaderVal(obj, ['cgst amount rs.', 'cgst amount']));
        const sgstAmount = toNum(findHeaderVal(obj, ['sgst /ut amount rs.', 'sgst/ut amount rs.', 'sgst amount']));
        const cessRate = toNum(findHeaderVal(obj, ['cess %']));
        const cessAmount = toNum(findHeaderVal(obj, ['cess amount rs.', 'cess amount']));
        if (grossTaxable === 0 && returnTaxable === 0 && netTaxable === 0) continue;
        intraB2csRows.push({
          gstin,
          grossTaxable: round2(grossTaxable),
          returnTaxable: round2(returnTaxable),
          netTaxable: round2(netTaxable),
          gstRate: round2(cgstRate + sgstRate),
          cgstRate,
          sgstRate,
          cgstAmount: round2(cgstAmount),
          sgstAmount: round2(sgstAmount),
          cessRate,
          cessAmount: round2(cessAmount)
        });
      } else if (currentSection === 'B2CS_7B2') {
        const grossTaxable = toNum(findHeaderVal(obj, ['gross taxable value rs.', 'gross taxable value']));
        const returnTaxable = toNum(findHeaderVal(obj, ['taxable sales return value rs.', 'taxable sales return value']));
        const netTaxable = toNum(findHeaderVal(obj, ['aggregate taxable value rs.', 'aggregate taxable value']));
        const igstRate = toNum(findHeaderVal(obj, ['igst %']));
        const igstAmount = toNum(findHeaderVal(obj, ['igst amount rs.', 'igst amount']));
        const cessRate = toNum(findHeaderVal(obj, ['cess %']));
        const cessAmount = toNum(findHeaderVal(obj, ['cess amount rs.', 'cess amount']));
        const stateName = String(findHeaderVal(obj, ['delivered state (pos)']) || '').trim();
        const stateIso = String(findHeaderVal(obj, ['delivered state code']) || '').trim();
        const posCode = resolveIndianStateCode(stateIso) || resolveIndianStateCode(stateName);
        if (!stateName && !stateIso && grossTaxable === 0 && netTaxable === 0) continue;
        interB2csRows.push({
          gstin,
          stateName: stateName || CODE_TO_STATE_NAME[posCode] || stateIso,
          stateCodeIso: stateIso,
          posCode,
          grossTaxable: round2(grossTaxable),
          returnTaxable: round2(returnTaxable),
          netTaxable: round2(netTaxable),
          gstRate: round2(igstRate),
          igstAmount: round2(igstAmount),
          cessRate,
          cessAmount: round2(cessAmount)
        });
      } else if (currentSection === 'DOC_13') {
        const from = String(findHeaderVal(obj, ['invoice series from']) || '').trim();
        const to = String(findHeaderVal(obj, ['invoice series to']) || '').trim();
        const totnum = Math.max(0, Math.round(toNum(findHeaderVal(obj, ['total number of invoices']))));
        const cancel = Math.max(0, Math.round(toNum(findHeaderVal(obj, ['cancelled if any']))));
        const net_issue = Math.max(0, Math.round(toNum(findHeaderVal(obj, ['net invoices issued'])) || (totnum - cancel)));
        if (!from || !to || totnum === 0) continue;
        docSeriesRows.push({ gstin, from, to, totnum, cancel, net_issue });
      } else if (currentSection === 'HSN_12') {
        const hsn = String(findHeaderVal(obj, ['hsn number']) || '').replace(/[^0-9]/g, '').trim();
        const qty = toNum(findHeaderVal(obj, ['total quantity in nos.', 'total quantity']));
        const totalValue = toNum(findHeaderVal(obj, ['total value rs.', 'total value']));
        const taxableValue = toNum(findHeaderVal(obj, ['total taxable value rs.', 'total taxable value']));
        const igstAmount = toNum(findHeaderVal(obj, ['igst amount rs.', 'igst amount']));
        const cgstAmount = toNum(findHeaderVal(obj, ['cgst amount rs.', 'cgst amount']));
        const sgstAmount = toNum(findHeaderVal(obj, ['sgst amount rs.', 'sgst amount']));
        const cessAmount = toNum(findHeaderVal(obj, ['cess rs.', 'cess amount']));
        if (!hsn && taxableValue === 0) continue;
        hsnRows.push({
          gstin,
          hsn,
          qty: round2(qty),
          totalValue: round2(totalValue),
          taxableValue: round2(taxableValue),
          igstAmount: round2(igstAmount),
          cgstAmount: round2(cgstAmount),
          sgstAmount: round2(sgstAmount),
          cessAmount: round2(cessAmount)
        });
      } else if (currentSection === 'GSTR8') {
        const operatorGstin = String(findHeaderVal(obj, ['gstin of flipkart.com', 'gstin of flipkart']) || '').trim().toUpperCase();
        const sellerId = String(findHeaderVal(obj, ['seller id issued by flipkart.com', 'seller id']) || '').trim();
        const netTaxable = toNum(findHeaderVal(obj, ['net taxable value']));
        const grossTaxable = toNum(findHeaderVal(obj, ['gross taxable value rs.', 'gross taxable value']));
        const returnTaxable = toNum(findHeaderVal(obj, ['taxable sales return value rs.', 'taxable sales return value']));
        const tcsRate = toNum(findHeaderVal(obj, ['tcs %']));
        const tcsIgst = toNum(findHeaderVal(obj, ['tcs igst amount rs.']));
        const tcsCgst = toNum(findHeaderVal(obj, ['tcs cgst amount rs.']));
        const tcsSgst = toNum(findHeaderVal(obj, ['tcs sgst amount rs.']));
        const igstAmount = toNum(findHeaderVal(obj, ['igst amount rs.']));
        const cgstAmount = toNum(findHeaderVal(obj, ['cgst amount rs.']));
        const sgstAmount = toNum(findHeaderVal(obj, ['sgst amount rs.']));
        const netQty = toNum(findHeaderVal(obj, ['invoice qty (net)', 'invoice qty']));
        if (!operatorGstin && netTaxable === 0) continue;
        gstr8Rows.push({
          gstin,
          sellerId,
          operatorGstin,
          grossTaxable: round2(grossTaxable),
          returnTaxable: round2(returnTaxable),
          netTaxable: round2(netTaxable),
          tcsRate,
          tcsIgst: round2(tcsIgst),
          tcsCgst: round2(tcsCgst),
          tcsSgst: round2(tcsSgst),
          igstAmount: round2(igstAmount),
          cgstAmount: round2(cgstAmount),
          sgstAmount: round2(sgstAmount),
          netQty
        });
      }
    }
  }

  const hasSectionData =
    b2clRows.length > 0 ||
    intraB2csRows.length > 0 ||
    interB2csRows.length > 0 ||
    docSeriesRows.length > 0 ||
    hsnRows.length > 0 ||
    gstr8Rows.length > 0;

  if (!hasFlipkartMarkers) {
    return null;
  }

  const sellerGstin = Array.from(sellerGstins)[0] || '';
  const gstr8 = gstr8Rows[0] || null;
  const totalNetTaxable = round2(
    b2clRows.reduce((s, r) => s + r.taxableValue, 0) +
    intraB2csRows.reduce((s, r) => s + r.netTaxable, 0) +
    interB2csRows.reduce((s, r) => s + r.netTaxable, 0)
  );
  const totalNetTax = round2(
    b2clRows.reduce((s, r) => s + r.igstAmount + r.cessAmount, 0) +
    intraB2csRows.reduce((s, r) => s + r.cgstAmount + r.sgstAmount + r.cessAmount, 0) +
    interB2csRows.reduce((s, r) => s + r.igstAmount + r.cessAmount, 0)
  );

  return {
    type: 'FLIPKART_GSTR1_SUMMARY',
    isEmpty: !hasSectionData,
    sheetNames: workbook.SheetNames,
    sellerGstin,
    operatorGstin: gstr8?.operatorGstin || '',
    sellerId: gstr8?.sellerId || '',
    b2clRows,
    intraB2csRows,
    interB2csRows,
    docSeriesRows,
    hsnRows,
    gstr8Rows,
    totals: {
      netTaxable: totalNetTaxable,
      netTax: totalNetTax,
      tcsTotal: round2((gstr8?.tcsIgst || 0) + (gstr8?.tcsCgst || 0) + (gstr8?.tcsSgst || 0))
    }
  };
}

function getLastDayOfPeriodIso(period) {
  if (!period || !/^\d{6}$/.test(period)) {
    return new Date().toISOString().slice(0, 10);
  }
  const mm = parseInt(period.slice(0, 2), 10);
  const yy = parseInt(period.slice(2), 10);
  const lastDay = new Date(Date.UTC(yy, mm, 0));
  return lastDay.toISOString().slice(0, 10);
}

function formatSummaryInum(period, tag, posCode, rate, idx, usedInums) {
  const rateTag = String(Math.round(Number(rate || 0) * 10)).replace(/[^0-9]/g, '');
  let candidate = `FK${period}${tag}${posCode}R${rateTag}`;
  if (candidate.length > 16 || usedInums.has(candidate)) {
    candidate = `FK${period}${tag}${posCode}${idx + 1}`.slice(0, 16);
  }
  usedInums.add(candidate);
  return candidate;
}

/**
 * Converts parsed Flipkart GSTR-1/GSTR-8 summary report into normalized backend import payload + Table 13 docSeries.
 */
export function buildFlipkartImportPayload(report, { period, sellerGstinFallback = '' } = {}) {
  if (!report) return { rows: [], docSeries: [] };

  const cleanPeriod = String(period || '').trim();
  const summaryDateIso = getLastDayOfPeriodIso(cleanPeriod);
  const sellerGstin = report.sellerGstin || sellerGstinFallback || '';
  const homeState = resolveIndianStateCode(sellerGstin.slice(0, 2), '06') || '06';
  const operatorGstin = report.operatorGstin || '';

  const primaryHsn = report.hsnRows.find((h) => /^[0-9]{2,8}$/.test(h.hsn)) || null;
  const defaultHsn = primaryHsn?.hsn || '9999';
  const totalHsnQty = Number(primaryHsn?.qty || 0);
  const totalNetTaxable = report.totals?.netTaxable || 0;

  const rows = [];

  report.b2clRows.forEach((r) => {
    const posCode = resolveIndianStateCode(r.posRaw, '');
    rows.push({
      invoiceNumber: r.invoiceNumber,
      invoiceDate: r.invoiceDate || summaryDateIso,
      documentType: 'INVOICE',
      customerName: `Flipkart B2CL Consumer (${CODE_TO_STATE_NAME[posCode] || r.posRaw || 'Inter-State'})`,
      customerGstin: '',
      placeOfSupply: posCode || r.posRaw,
      itemName: 'Flipkart E-Commerce Supply',
      hsnSac: defaultHsn,
      unit: 'NOS',
      quantity: 1,
      rate: round2(r.taxableValue),
      discount: 0,
      taxableAmount: round2(r.taxableValue),
      gstRate: round2(r.igstRate),
      igstAmount: round2(r.igstAmount),
      cgstAmount: 0,
      sgstAmount: 0,
      cessRate: r.cessRate || 0,
      cessAmount: round2(r.cessAmount),
      totalAmount: round2(r.invoiceAmount || (r.taxableValue + r.igstAmount + r.cessAmount)),
      status: 'Sent',
      isEcommerce: Boolean(operatorGstin),
      ecomReportingTable: operatorGstin ? 'SUPECOM_52' : '',
      ecomOperatorGstin: operatorGstin,
      isSummaryEntry: false,
      summarySource: '',
      notes: `Imported from Flipkart GSTR-1 Section 5B${report.sellerId ? ` (Seller ID: ${report.sellerId})` : ''}`
    });
  });

  const activeB2csEntries = [
    ...report.intraB2csRows
      .filter((r) => r.netTaxable > 0)
      .map((r, idx) => ({
        tag: 'A',
        idx,
        posCode: homeState,
        stateLabel: CODE_TO_STATE_NAME[homeState] || `State ${homeState}`,
        netTaxable: r.netTaxable,
        gstRate: r.gstRate,
        igstAmount: 0,
        cgstAmount: r.cgstAmount,
        sgstAmount: r.sgstAmount,
        cessRate: r.cessRate,
        cessAmount: r.cessAmount
      })),
    ...report.interB2csRows
      .filter((r) => r.netTaxable > 0)
      .map((r, idx) => ({
        tag: 'B',
        idx,
        posCode: r.posCode || '00',
        stateLabel: r.stateName || CODE_TO_STATE_NAME[r.posCode] || r.stateCodeIso || r.posCode,
        netTaxable: r.netTaxable,
        gstRate: r.gstRate,
        igstAmount: r.igstAmount,
        cgstAmount: 0,
        sgstAmount: 0,
        cessRate: r.cessRate,
        cessAmount: r.cessAmount
      }))
  ];

  // Allocate Section 12 HSN quantity proportionally so HSN total qty matches Section 12
  let allocatedQty = 0;
  const usedInums = new Set();
  activeB2csEntries.forEach((entry, index) => {
    let qty = 1;
    if (totalHsnQty > 0 && totalNetTaxable > 0) {
      if (index === activeB2csEntries.length - 1) {
        qty = Math.max(0.01, round2(totalHsnQty - allocatedQty));
      } else {
        qty = Math.max(0.01, round2((entry.netTaxable / totalNetTaxable) * totalHsnQty));
        allocatedQty = round2(allocatedQty + qty);
      }
    }
    const unitRate = qty > 0 ? Math.round((entry.netTaxable / qty) * 10000) / 10000 : entry.netTaxable;
    const totalTax = round2(entry.igstAmount + entry.cgstAmount + entry.sgstAmount + entry.cessAmount);
    const totalAmount = round2(entry.netTaxable + totalTax);

    rows.push({
      invoiceNumber: formatSummaryInum(cleanPeriod, entry.tag, entry.posCode, entry.gstRate, entry.idx, usedInums),
      invoiceDate: summaryDateIso,
      documentType: 'INVOICE',
      customerName: `Flipkart B2C - ${entry.stateLabel} (${entry.posCode})`,
      customerGstin: '',
      placeOfSupply: entry.posCode,
      itemName: 'Flipkart E-Commerce Supply',
      hsnSac: defaultHsn,
      unit: 'NOS',
      quantity: qty,
      rate: unitRate,
      discount: 0,
      taxableAmount: round2(entry.netTaxable),
      gstRate: round2(entry.gstRate),
      igstAmount: round2(entry.igstAmount),
      cgstAmount: round2(entry.cgstAmount),
      sgstAmount: round2(entry.sgstAmount),
      cessRate: entry.cessRate || 0,
      cessAmount: round2(entry.cessAmount),
      totalAmount,
      status: 'Sent',
      isEcommerce: Boolean(operatorGstin),
      ecomReportingTable: operatorGstin ? 'SUPECOM_52' : '',
      ecomOperatorGstin: operatorGstin,
      isSummaryEntry: true,
      summarySource: 'FLIPKART_SUMMARY',
      notes: `Flipkart GSTR-1 Sec 7${entry.tag === 'A' ? '(A)(2)' : '(B)(2)'} Net Summary (${cleanPeriod})${report.sellerId ? ` | Seller ID: ${report.sellerId}` : ''}`
    });
  });

  const docSeries = report.docSeriesRows.map((d) => ({
    period: cleanPeriod,
    source: 'FLIPKART_SUMMARY',
    docNum: 1,
    from: d.from,
    to: d.to,
    totnum: d.totnum,
    cancel: d.cancel,
    net_issue: d.net_issue
  }));

  return { rows, docSeries };
}
