/**
 * GST Tax Calculation Utility for CandidTax Billing
 * Accurately calculates Taxable Value, CGST, SGST, IGST based on:
 * - Supplier GSTIN state code (first 2 digits)
 * - Recipient Place of Supply (POS) state code
 * 
 * Complies with CGST Act 2017 Section 15 (Valuation) and Section 7 (Supply)
 */

// Standard GST tax slabs as per GST Council
const VALID_GST_SLABS = [0, 0.25, 3, 5, 12, 18, 28];

const STATE_LOOKUP = {
  'IN-JK': '01', 'JAMMU AND KASHMIR': '01', 'JAMMU KASHMIR': '01', 'JK': '01',
  'IN-HP': '02', 'HIMACHAL PRADESH': '02', 'HP': '02',
  'IN-PB': '03', 'PUNJAB': '03', 'PB': '03',
  'IN-CH': '04', 'CHANDIGARH': '04',
  'IN-UT': '05', 'IN-UK': '05', 'UTTARAKHAND': '05', 'UTTARANCHAL': '05', 'UK': '05',
  'IN-HR': '06', 'HARYANA': '06', 'HR': '06',
  'IN-DL': '07', 'DELHI': '07', 'NEW DELHI': '07', 'NCT OF DELHI': '07', 'DL': '07',
  'IN-RJ': '08', 'RAJASTHAN': '08', 'RJ': '08',
  'IN-UP': '09', 'UTTAR PRADESH': '09', 'UP': '09',
  'IN-BR': '10', 'BIHAR': '10', 'BR': '10',
  'IN-SK': '11', 'SIKKIM': '11', 'SK': '11',
  'IN-AR': '12', 'ARUNACHAL PRADESH': '12',
  'IN-NL': '13', 'NAGALAND': '13', 'NL': '13',
  'IN-MN': '14', 'MANIPUR': '14', 'MN': '14',
  'IN-MZ': '15', 'MIZORAM': '15', 'MZ': '15',
  'IN-TR': '16', 'TRIPURA': '16', 'TR': '16',
  'IN-ML': '17', 'MEGHALAYA': '17', 'ML': '17',
  'IN-AS': '18', 'ASSAM': '18', 'AS': '18',
  'IN-WB': '19', 'WEST BENGAL': '19', 'WB': '19',
  'IN-JH': '20', 'JHARKHAND': '20', 'JH': '20',
  'IN-OR': '21', 'IN-OD': '21', 'ODISHA': '21', 'ORISSA': '21', 'OD': '21',
  'IN-CT': '22', 'IN-CG': '22', 'CHHATTISGARH': '22', 'CHATTISGARH': '22', 'CG': '22',
  'IN-MP': '23', 'MADHYA PRADESH': '23', 'MP': '23',
  'IN-GJ': '24', 'GUJARAT': '24', 'GJ': '24',
  'IN-DD': '25', 'DAMAN AND DIU': '25',
  'IN-DN': '26', 'IN-DH': '26', 'DADRA AND NAGAR HAVELI': '26',
  'DADRA AND NAGAR HAVELI AND DAMAN AND DIU': '26', 'DNHDD': '26', 'DN': '26',
  'IN-MH': '27', 'MAHARASHTRA': '27', 'MH': '27',
  'IN-KA': '29', 'KARNATAKA': '29', 'KA': '29',
  'IN-GA': '30', 'GOA': '30', 'GA': '30',
  'IN-LD': '31', 'LAKSHADWEEP': '31', 'LD': '31',
  'IN-KL': '32', 'KERALA': '32', 'KL': '32',
  'IN-TN': '33', 'TAMIL NADU': '33', 'TN': '33',
  'IN-PY': '34', 'PUDUCHERRY': '34', 'PONDICHERRY': '34', 'PY': '34',
  'IN-AN': '35', 'ANDAMAN AND NICOBAR ISLANDS': '35', 'ANDAMAN AND NICOBAR': '35', 'AN': '35',
  'IN-TG': '36', 'IN-TS': '36', 'TELANGANA': '36', 'TS': '36', 'TG': '36',
  'IN-AP': '37', 'ANDHRA PRADESH': '37', 'AP': '37',
  'IN-LA': '38', 'LADAKH': '38', 'LA': '38',
  'FOREIGN COUNTRY': '96', 'EXPORT': '96',
  'OTHER TERRITORY': '97'
};

/**
 * Derives 2-digit state code from GSTIN, ISO state code (IN-GJ), state name, or numeric prefix.
 * @param {string} val - GSTIN (e.g., "06AABCU9603R1ZM") or POS (e.g., "06-HARYANA", "IN-GJ", "Gujarat", or "06")
 * @returns {string} 2-digit state code (e.g., "06") or empty string
 */
function extractStateCode(val) {
  if (val === null || val === undefined || val === '') return '';
  const clean = String(val).trim().toUpperCase();

  // If it starts with 1 or 2 digits (like "06-HARYANA", "06AABCU9603R1ZM", "06", or "6"), return 2-digit state code
  const match = clean.match(/^(\d{1,2})/);
  if (match) {
    return match[1].padStart(2, '0');
  }

  // Exact match for ISO codes like "IN-GJ" or state names
  if (STATE_LOOKUP[clean]) {
    return STATE_LOOKUP[clean];
  }

  // Normalize punctuation / '&' -> 'AND' and look up state name
  const normalized = clean
    .replace(/&/g, ' AND ')
    .replace(/[^A-Z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (STATE_LOOKUP[normalized]) {
    return STATE_LOOKUP[normalized];
  }

  // Handle "Gujarat (IN-GJ)" or trailing code inside parentheses
  const isoMatch = clean.match(/\b(IN-[A-Z]{2})\b/);
  if (isoMatch && STATE_LOOKUP[isoMatch[1]]) {
    return STATE_LOOKUP[isoMatch[1]];
  }

  return '';
}

function isValidIndianStateCode(code) {
  const normalized = String(code || '').trim().padStart(2, '0');
  return normalized !== '96' && normalized !== '97' &&
    (normalized === '28' || Object.values(STATE_LOOKUP).includes(normalized));
}

/**
 * Validates if a GST rate is a standard slab
 * @param {number} rate - GST rate percentage
 * @returns {boolean}
 */
function isValidGstSlab(rate) {
  return VALID_GST_SLABS.includes(rate);
}

/**
 * Calculates tax breakdown for an individual line item
 * @param {Object} item - Line item object
 * @param {string} supplierGstin - Supplier's GSTIN
 * @param {string} placeOfSupply - Place of Supply (state code or full string)
 * @param {Object} options - Additional options
 * @param {boolean} options.isReverseCharge - Is this a Reverse Charge supply?
 * @returns {Object} Calculated item with tax breakdown
 */
function calculateLineItem(item, supplierGstin, placeOfSupply, options = {}) {
  const { isReverseCharge = false, forceSupplyType = null } = options;

  const quantity = Math.max(0, Number(item.quantity) || 1);
  let rate = Math.max(0, Number(item.rate) || 0);
  const discount = Math.max(0, Number(item.discount) || 0);

  // If rate is missing/0 but taxableAmount is explicitly provided (e.g. from Excel import)
  if (rate === 0 && (Number(item.taxableAmount) > 0 || Number(item.taxableValue) > 0)) {
    const directTaxable = Number(item.taxableAmount || item.taxableValue);
    rate = Math.round(((directTaxable + discount) / quantity) * 10000) / 10000;
  }

  // Taxable value = (Quantity * Rate) - Discount
  // Note: As per Section 15(3), only pre-supply discounts recorded in invoice can be excluded
  const formulaTaxable = Math.max(0, (quantity * rate) - discount);
  const explicitTaxable = item.taxableAmount !== undefined ? Number(item.taxableAmount) : NaN;
  const useExplicitTaxable =
    Number.isFinite(explicitTaxable) &&
    explicitTaxable > 0 &&
    (Number(item.rate) === 0 || item.rate === undefined || Math.abs(explicitTaxable - formulaTaxable) <= 0.05);
  const rawTaxable = useExplicitTaxable ? explicitTaxable : formulaTaxable;
  const taxableAmount = Math.round(rawTaxable * 100) / 100;

  const rawTaxPref = String(item.taxPreference || item.taxType || 'TAXABLE')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  const taxPreference = ['NIL', 'EXEMPT', 'NON_GST'].includes(rawTaxPref)
    ? rawTaxPref
    : 'TAXABLE';

  const gstRate = taxPreference === 'TAXABLE'
    ? Math.max(0, Number(item.gstRate) || 0)
    : 0;

  // Optional: Validate GST slab (warn in dev, strict in prod)
  if (gstRate > 0 && !isValidGstSlab(gstRate)) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(`Invalid GST rate: ${gstRate}%. Must be one of: ${VALID_GST_SLABS.join(', ')}%`);
    } else {
      console.warn(`[TaxCalculator] Non-standard GST rate: ${gstRate}% for item: ${item.name}`);
    }
  }

  const supplierState = extractStateCode(supplierGstin);
  const posState = extractStateCode(placeOfSupply) || supplierState;

  // Determine Intra vs Inter-state from GSTIN state codes; if supplier state is missing, infer from explicit tax split if provided
  const hasExplicitIgst =
    Number(item.igstAmount) > 0 &&
    !(Number(item.cgstAmount) > 0) &&
    !(Number(item.sgstAmount) > 0);
  const hasExplicitCgstSgst =
    (Number(item.cgstAmount) > 0 || Number(item.sgstAmount) > 0) &&
    !(Number(item.igstAmount) > 0);

  const isIntraState =
    forceSupplyType === 'INTER'
      ? false
      : forceSupplyType === 'INTRA'
        ? true
        : supplierState
          ? (!posState || posState === supplierState)
          : (hasExplicitIgst ? false : (hasExplicitCgstSgst ? true : true));

  let cgstRate = 0;
  let sgstRate = 0;
  let igstRate = 0;
  let cgstAmount = 0;
  let sgstAmount = 0;
  let igstAmount = 0;

  // Calculate tax amounts based on supply type
  if (taxPreference !== 'TAXABLE') {
    cgstRate = 0;
    sgstRate = 0;
    igstRate = 0;
    cgstAmount = 0;
    sgstAmount = 0;
    igstAmount = 0;
  } else if (isIntraState) {
    // Intra-state: Split GST into CGST + SGST (equal halves)
    cgstRate = Math.round((gstRate / 2) * 100) / 100;
    sgstRate = Math.round((gstRate / 2) * 100) / 100;

    // Use explicit CGST/SGST if passed from Excel/source, otherwise calculate from rate
    if (item.cgstAmount !== undefined && item.cgstAmount !== null && item.cgstAmount !== '' && !isNaN(Number(item.cgstAmount))) {
      cgstAmount = Math.round(Number(item.cgstAmount) * 100) / 100;
    } else {
      cgstAmount = Math.round((taxableAmount * (cgstRate / 100)) * 100) / 100;
    }

    if (item.sgstAmount !== undefined && item.sgstAmount !== null && item.sgstAmount !== '' && !isNaN(Number(item.sgstAmount))) {
      sgstAmount = Math.round(Number(item.sgstAmount) * 100) / 100;
    } else {
      sgstAmount = Math.round((taxableAmount * (sgstRate / 100)) * 100) / 100;
    }
  } else {
    // Inter-state: Full IGST
    igstRate = gstRate;
    if (item.igstAmount !== undefined && item.igstAmount !== null && item.igstAmount !== '' && !isNaN(Number(item.igstAmount))) {
      igstAmount = Math.round(Number(item.igstAmount) * 100) / 100;
    } else {
      igstAmount = Math.round((taxableAmount * (igstRate / 100)) * 100) / 100;
    }
  }

  // ✅ NEW: Cess calculation (use explicit cessAmount if passed, else compute from cessRate)
  const cessRate = Math.max(0, Number(item.cessRate) || 0);
  let cessAmount = 0;
  if (
    taxPreference === 'TAXABLE' &&
    item.cessAmount !== undefined &&
    item.cessAmount !== null &&
    item.cessAmount !== '' &&
    !isNaN(Number(item.cessAmount))
  ) {
    cessAmount = Math.round(Math.max(0, Number(item.cessAmount)) * 100) / 100;
  } else if (taxPreference === 'TAXABLE' && cessRate > 0) {
    // Cess is calculated on taxable value (not on GST amount)
    cessAmount = Math.round((taxableAmount * (cessRate / 100)) * 100) / 100;
  }

  const totalTax = Math.round((cgstAmount + sgstAmount + igstAmount + cessAmount) * 100) / 100;
  let totalAmount = Math.round((taxableAmount + totalTax) * 100) / 100;
  if (item.totalAmount !== undefined && item.totalAmount !== null && item.totalAmount !== '' && !isNaN(Number(item.totalAmount))) {
    const passedTotal = Math.round(Number(item.totalAmount) * 100) / 100;
    if (Math.abs(passedTotal - totalAmount) <= 1.0) {
      totalAmount = passedTotal;
    }
  }

  return {
    itemId: item.itemId || null,
    name: item.name ? String(item.name).trim() : 'Item',
    description: item.description ? String(item.description).trim() : '',
    hsnSac: item.hsnSac ? String(item.hsnSac).trim() : '',
    unit: item.unit ? String(item.unit).trim().toUpperCase() : 'PCS',
    quantity,
    rate,
    discount,
    taxableAmount,
    taxPreference,
    gstRate,
    cgstRate,
    sgstRate,
    igstRate,
    cgstAmount,
    sgstAmount,
    igstAmount,
    cessRate,
    cessAmount,
    totalTax,
    totalAmount,
    isIntraState,
    isReverseCharge // Pass through for downstream use
  };
}

/**
 * Calculates complete invoice totals from line items
 * @param {Array} lineItems - Array of line item objects
 * @param {string} supplierGstin - Supplier's GSTIN
 * @param {string} placeOfSupply - Place of Supply (state code or full string)
 * @param {Object} options - Additional options
 * @param {boolean} options.isReverseCharge - Is this a Reverse Charge invoice?
 * @returns {Object} Invoice totals with tax breakdown
 */
function calculateInvoiceTotals(lineItems = [], supplierGstin = '', placeOfSupply = '', options = {}) {
  const calculatedItems = lineItems.map((item) => calculateLineItem(item, supplierGstin, placeOfSupply, options));

  // ✅ FIX 1: Sum already-rounded values (no double rounding)
  let subTotal = 0;
  let totalCgst = 0;
  let totalSgst = 0;
  let totalIgst = 0;
  let totalCess = 0;

  for (const item of calculatedItems) {
    subTotal += item.taxableAmount;
    totalCgst += item.cgstAmount;
    totalSgst += item.sgstAmount;
    totalIgst += item.igstAmount;
    totalCess += item.cessAmount;
  }

  // Round only once at the end (values are already rounded at item level)
  subTotal = Math.round(subTotal * 100) / 100;
  totalCgst = Math.round(totalCgst * 100) / 100;
  totalSgst = Math.round(totalSgst * 100) / 100;
  totalIgst = Math.round(totalIgst * 100) / 100;
  totalCess = Math.round(totalCess * 100) / 100;

  const totalTax = Math.round((totalCgst + totalSgst + totalIgst + totalCess) * 100) / 100;
  const grandTotal = Math.round((subTotal + totalTax) * 100) / 100;

  // Determine isIntraState based on state codes (handles 0% tax correctly)
  const supplierState = extractStateCode(supplierGstin);
  const posState = extractStateCode(placeOfSupply) || supplierState;
  const isIntraState =
    options.forceSupplyType === 'INTER'
      ? false
      : options.forceSupplyType === 'INTRA'
        ? true
        : !posState || !supplierState || (posState === supplierState);

  return {
    calculatedItems,
    subTotal,
    totalCgst,
    totalSgst,
    totalIgst,
    totalCess, // ✅ NEW
    totalTax,
    grandTotal,
    isIntraState,
    isReverseCharge: options.isReverseCharge || false // ✅ NEW
  };
}

/**
 * Validates tax calculation accuracy (useful for testing/debugging)
 * @param {Object} totals - Invoice totals object
 * @returns {Object} Validation result with any discrepancies
 */
function validateTaxCalculation(totals) {
  const issues = [];

  // Check if CGST + SGST + IGST + Cess = Total Tax
  const calculatedTotalTax = totals.totalCgst + totals.totalSgst + totals.totalIgst + totals.totalCess;
  const taxDiff = Math.abs(calculatedTotalTax - totals.totalTax);

  if (taxDiff > 0.01) {
    issues.push({
      type: 'TAX_SUM_MISMATCH',
      expected: calculatedTotalTax,
      actual: totals.totalTax,
      difference: taxDiff
    });
  }

  // Check if SubTotal + TotalTax = GrandTotal
  const calculatedGrandTotal = totals.subTotal + totals.totalTax;
  const grandTotalDiff = Math.abs(calculatedGrandTotal - totals.grandTotal);

  if (grandTotalDiff > 0.01) {
    issues.push({
      type: 'GRAND_TOTAL_MISMATCH',
      expected: calculatedGrandTotal,
      actual: totals.grandTotal,
      difference: grandTotalDiff
    });
  }

  // Check if intra-state has both CGST and SGST
  if (totals.isIntraState && totals.totalIgst > 0) {
    issues.push({
      type: 'IGST_IN_INTRASTATE',
      message: 'IGST should be 0 for intra-state supplies'
    });
  }

  // Check if inter-state has CGST or SGST
  if (!totals.isIntraState && (totals.totalCgst > 0 || totals.totalSgst > 0)) {
    issues.push({
      type: 'CGST_SGST_IN_INTERSTATE',
      message: 'CGST/SGST should be 0 for inter-state supplies'
    });
  }

  return {
    isValid: issues.length === 0,
    issues
  };
}

module.exports = {
  extractStateCode,
  isValidIndianStateCode,
  calculateLineItem,
  calculateInvoiceTotals,
  validateTaxCalculation, // ✅ NEW: Testing utility
  isValidGstSlab, // ✅ NEW: Validation utility
  VALID_GST_SLABS // ✅ NEW: Export for reference
};