const Invoice = require('../models/Invoice');
const Bill = require('../models/Bill');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');
const { isValidGstin, isValidPeriod } = require('../utils/gstin');
const { isLiveFilingEnabled } = require('../utils/filingMode');
const { extractStateCode } = require('../utils/taxCalculator');
const { extractPortalErrorReportDetails } = require('../utils/portalErrorReport');

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

// IST-aware month boundaries (GST_TZ_OFFSET_MIN=330 for India, UTC+05:30)
const TZ_OFFSET_MIN = Number(process.env.GST_TZ_OFFSET_MIN || 330);
const TZ_OFFSET_MS = TZ_OFFSET_MIN * 60 * 1000;

// Allowlist-based finalized status. If env is not set, fallback to exclusion list.
const EXCLUDED_DOCUMENT_STATUSES = [
  'cancelled',
  'Cancelled',
  'canceled',
  'Canceled',
  'draft',
  'Draft',
  'deleted',
  'Deleted',
  'void',
  'Void',
  'rejected',
  'Rejected',
  'on_hold',
  'On Hold',
  'processed_with_errors',
  'Processed With Errors'
];

const ACTIVE_STATUS_LIST = String(process.env.GST_ACTIVE_DOCUMENT_STATUSES || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FINALIZED_STATUS_QUERY = ACTIVE_STATUS_LIST.length
  ? {
    $regex: new RegExp(
      `^(${ACTIVE_STATUS_LIST.map(escapeRegex).join('|')})$`,
      'i'
    )
  }
  : { $nin: EXCLUDED_DOCUMENT_STATUSES };

const ACTIVE_STATUS_SET = new Set(ACTIVE_STATUS_LIST.map((s) => s.toLowerCase()));
const EXCLUDED_STATUS_SET = new Set(EXCLUDED_DOCUMENT_STATUSES.map((s) => s.toLowerCase()));

// Some GSTN sandboxes allow negative summary values due to credit notes.
// Default is conservative: block negative statutory payload values.
const ALLOW_NEGATIVE_3B_VALUES =
  String(process.env.GST_3B_ALLOW_NEGATIVE_VALUES || 'false').toLowerCase() === 'true';

// Negative ITC buckets are usually data-quality issues. Default: clamp to 0 with warning.
const CLAMP_NEGATIVE_ITC =
  String(process.env.GST_3B_CLAMP_NEGATIVE_ITC || 'true').toLowerCase() === 'true';

const GSTIN_REGEX = /^[0-9]{2}[A-Za-z]{5}[0-9]{4}[A-Za-z]{1}[1-9A-Za-z]{1}[Zz1-9A-Ja-j]{1}[0-9A-Za-z]{1}$/;

const UIN_REGEX = new RegExp(
  '^(' +
  '[0-9]{4}[A-Za-z]{3}[0-9]{5}[UO]N[A-Za-z0-9]|' +
  '[0-9]{4}[A-Za-z]{3}[0-9]{5}NR[A-Za-z0-9]|' +
  '[0-9]{2}[A-Za-z]{4}[A-Za-z0-9]{1}[0-9]{4}[A-Za-z]{1}[1-9A-Za-z]{1}D[0-9A-Za-z]' +
  ')$'
);

const STATE_CD_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|9[67])$/;
const INTER_STATE_CD_REGEX = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;

/* -------------------------------------------------------------------------- */
/* GSTR-3B schema constants                                                   */
/* -------------------------------------------------------------------------- */

const GSTR3B_ROOT_KEYS = [
  'gstin',
  'ret_period',
  'sup_details',
  'inter_sup',
  'eco_dtls',
  'itc_elg',
  'inward_sup',
  'tx_pmt',
  'intr_ltfee'
];

const SUP_DETAILS_KEYS = [
  'osup_det',
  'osup_zero',
  'osup_nil_exmp',
  'isup_rev',
  'osup_nongst'
];

const OSUP_DET_KEYS = ['txval', 'iamt', 'camt', 'samt', 'csamt'];
const OSUP_ZERO_KEYS = ['txval', 'iamt', 'csamt'];
const OSUP_NIL_EXMP_KEYS = ['txval'];
const ISUP_REV_KEYS = ['txval', 'iamt', 'camt', 'samt', 'csamt'];
const OSUP_NONGST_KEYS = ['txval'];

const INTER_SUP_KEYS = ['comp_details', 'uin_details', 'unreg_details'];
const INTER_REQUIRED_KEYS = ['pos', 'txval', 'iamt'];
const INTER_ALLOWED_KEYS = ['pos', 'txval', 'iamt'];
const INTER_AMOUNT_KEYS = ['txval', 'iamt'];
const INTER_ROW_KEYS = INTER_ALLOWED_KEYS;

const ITC_ELG_KEYS = ['itc_avl', 'itc_rev', 'itc_inelg', 'itc_net'];
const ITC_AMOUNT_KEYS = ['iamt', 'camt', 'samt', 'csamt'];

const ITC_AVL_TYPES = ['IMPG', 'IMPS', 'ISRC', 'ISD', 'OTH'];
const ITC_REV_TYPES = ['RUL', 'OTH'];
const ITC_INELG_TYPES = ['RUL', 'OTH'];

const TX_PMT_OBJECT_KEYS = ['tx_py', 'adjnegliab', 'net_tax_pay', 'pdcash', 'pditc', 'pdnls'];
const TX_PMT_ROW_KEYS = ['trans_typ', 'tran_desc', 'liab_ldg_id', 'igst', 'cgst', 'sgst', 'cess'];
const TX_PMT_HEAD_KEYS = {
  igst: ['tx', 'intr'],
  cgst: ['tx', 'intr', 'fee'],
  sgst: ['tx', 'intr', 'fee'],
  cess: ['tx', 'intr']
};
const TX_PMT_TRAN_DESC_REGEX = /^(Other than Reverse Charge|Reverse Charge|Reverse charge and supplies made)/;
const TX_LEDGER_IDS = new Set([30002, 30003]);
const PDNLS_SCHEMA_KEYS = ['liab_ldg_id', 'trans_typ', 'tran_desc', 'ipd', 'cpd', 'spd', 'cspd'];

const INWARD_SUP_KEYS = ['isup_details'];
const INWARD_ROW_KEYS = ['inter', 'intra', 'ty'];
const INWARD_TYPES = new Set(['GST', 'NONGST']);

const ECO_DTLS_KEYS = ['eco_sup', 'eco_reg_sup'];
const ECO_SUP_KEYS = ['txval', 'iamt', 'camt', 'samt', 'csamt'];
const ECO_REG_SUP_KEYS = ['txval'];

const INTR_LTFEE_KEYS = ['intr_details', 'ltfee_details'];
const INTR_DETAIL_KEYS = ['iamt', 'camt', 'samt', 'csamt'];
const LTFEE_DETAIL_KEYS = ['camt', 'samt'];

const OFFSET_ROOT_KEYS = ['pdcash', 'pditc', 'pdnls', 'nettaxpay'];

const PDCASH_KEYS = [
  'liab_ldg_id',
  'trans_typ',
  'ipd',
  'cpd',
  'spd',
  'cspd',
  'i_intrpd',
  'c_intrpd',
  's_intrpd',
  'cs_intrpd',
  'c_lfeepd',
  's_lfeepd'
];

const PDITC_KEYS = [
  'liab_ldg_id',
  'trans_typ',
  'i_pdi',
  'i_pdc',
  'i_pds',
  'c_pdi',
  'c_pdc',
  's_pdi',
  's_pds',
  'cs_pdcs'
];

const PDNLS_KEYS = [
  'liab_ldg_id',
  'trans_typ',
  'ipd',
  'cpd',
  'spd',
  'cspd'
];

const MAX_3B_AMOUNT = 9999999999999.99;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function safeErrorMessage(error) {
  if (!error) return 'unknown';

  const msg = typeof error.message === 'string' ? error.message : String(error || '');

  return msg
    .replace(/https?:\/\/\S+/gi, '[URL_REDACTED]')
    .replace(
      /(password|token|secret|authtoken|auth-token|OTP|sid|sign|aspid|enc_key|sek|app_key|signed_content|asp-secret|session-id)\s*[:=]\s*\S+/gi,
      '$1=[REDACTED]'
    )
    .slice(0, 220) || 'unknown';
}

function fail(message) {
  throw ApiError.validationError(message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function round2(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return 0;

  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function fmt(v) {
  return round2(v);
}

function posNum(v) {
  return Math.abs(round2(v));
}

function isMultipleOf01(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return false;

  const s = String(val);

  if (s.includes('e') || s.includes('E')) {
    const scaled = Math.round(val * 100);
    return Math.abs(val * 100 - scaled) < 1e-6;
  }

  if (!s.includes('.')) return true;

  const parts = s.split('.');
  const decimals = parts[1] || '';

  if (decimals.length <= 2) return true;

  return /^0+$/.test(decimals.slice(2));
}

function normalizeAmount(
  value,
  label,
  {
    allowNegative = false,
    clampNegative = false,
    warnings = null,
    min = null,
    max = MAX_3B_AMOUNT,
    multipleOf01 = true
  } = {}
) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) {
    fail(`${label} must be a finite number. Received: ${value}`);
  }

  if (multipleOf01 && !isMultipleOf01(raw)) {
    if (warnings) {
      warnings.push(`${label} precision warning: received ${raw}, rounded to 2 decimal places (${round2(raw)}).`);
    }
  }

  let n = round2(raw);

  if (min !== null && n < min) {
    fail(`${label} must be >= ${min}. Received: ${n}`);
  }

  if (max !== null && n > max) {
    fail(`${label} exceeds maximum ${max}. Received: ${n}`);
  }

  if (n < 0) {
    if (allowNegative) return n;

    if (clampNegative) {
      if (warnings) {
        warnings.push(`${label} was negative (${n}); clamped to 0.`);
      }
      return 0;
    }

    fail(
      `${label} is negative (${n}). Negative GSTR-3B values are blocked by default. ` +
      'Adjust credit/debit notes or set GST_3B_ALLOW_NEGATIVE_VALUES=true only after confirming GSTN sandbox accepts negative values.'
    );
  }

  return n;
}

function money(value, label, opts = {}) {
  return normalizeAmount(value, label, {
    allowNegative: opts.allowNegative ?? ALLOW_NEGATIVE_3B_VALUES,
    ...opts
  });
}

function nonNegative(value) {
  return Math.max(0, round2(value));
}

function assertOnlyKeys(value, allowedKeys, location) {
  if (value === undefined || value === null) return;

  if (!isPlainObject(value)) {
    fail(`GSTR-3B Schema Error (${location}): must be a JSON object.`);
  }

  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(value).find((k) => !allowed.has(k));

  if (unexpected) {
    fail(
      `GSTR-3B Schema Error (${location}): '${unexpected}' is not an allowed field. ` +
      `Allowed: ${allowedKeys.join(', ')}`
    );
  }
}

function assertArrayIfPresent(list, location) {
  if (list === undefined) return false;

  if (!Array.isArray(list)) {
    fail(`GSTR-3B Schema Error (${location}): must be an array when present.`);
  }

  return true;
}

function assertObjectIfPresent(obj, location) {
  if (obj === undefined) return false;

  if (!isPlainObject(obj)) {
    fail(`GSTR-3B Schema Error (${location}): must be an object when present.`);
  }

  return true;
}

function assertPayloadNumber(
  val,
  field,
  location,
  {
    required = true,
    allowNegative = ALLOW_NEGATIVE_3B_VALUES,
    integer = false,
    max = MAX_3B_AMOUNT
  } = {}
) {
  if (val === undefined || val === null) {
    if (required) {
      fail(`GSTR-3B Schema Error (${location}): '${field}' is mandatory.`);
    }
    return;
  }

  if (typeof val !== 'number' || !Number.isFinite(val)) {
    fail(`GSTR-3B Schema Error (${location}): '${field}' must be a finite number. Received: ${val}`);
  }

  if (integer && !Number.isInteger(val)) {
    fail(`GSTR-3B Schema Error (${location}): '${field}' must be an integer. Received: ${val}`);
  }

  if (!integer && !isMultipleOf01(val)) {
    fail(`GSTR-3B Schema Error (${location}): '${field}' must be a multiple of 0.01. Received: ${val}`);
  }

  if (!allowNegative && val < 0) {
    fail(`GSTR-3B Schema Error (${location}): '${field}' must be >= 0. Received: ${val}`);
  }

  if (max !== null && val > max) {
    fail(`GSTR-3B Schema Error (${location}): '${field}' exceeds maximum ${max}. Received: ${val}`);
  }
}

function assertPos(val, location) {
  const s = typeof val === 'string' ? val : String(val ?? '');

  if (!INTER_STATE_CD_REGEX.test(s)) {
    fail(`GSTR-3B Schema Error (${location}): invalid Place of Supply '${val}'.`);
  }
}

function periodRangeIST(period) {
  const month = parseInt(period.slice(0, 2), 10);
  const year = parseInt(period.slice(2), 10);

  return {
    startDate: new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0) - TZ_OFFSET_MS),
    endDate: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0) - TZ_OFFSET_MS - 1)
  };
}

function isFinalizedStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return false;

  if (ACTIVE_STATUS_SET.size) {
    return ACTIVE_STATUS_SET.has(s);
  }

  return !EXCLUDED_STATUS_SET.has(s);
}

function isFinalizedDoc(doc) {
  return isFinalizedStatus(doc?.status);
}

const CREDIT_TYPES = new Set(['CREDIT', 'CREDIT_NOTE', 'CREDIT NOTE', 'CN', 'CRN']);
const DEBIT_TYPES = new Set(['DEBIT', 'DEBIT_NOTE', 'DEBIT NOTE', 'DN', 'DBN']);

// Sales: credit note reduces outward supply; debit note increases it.
function signOfInvoice(inv) {
  const type = String(inv?.documentType || inv?.invoiceType || inv?.type || '').toUpperCase().trim();
  if (CREDIT_TYPES.has(type) || type.includes('CREDIT')) return -1;
  return 1;
}

// Purchases: credit note reduces ITC/liability; debit note increases it.
function signOfBill(b) {
  const type = String(b?.documentType || b?.billType || b?.type || '').toUpperCase().trim();
  if (CREDIT_TYPES.has(type) || type.includes('CREDIT')) return -1;
  return 1;
}

function getModelPaths(model) {
  return model?.schema?.paths || {};
}

function buildInvoiceFilter(workspaceId, gstin, range) {
  const filter = {
    workspaceId,
    invoiceDate: { $gte: range.startDate, $lte: range.endDate },
    status: FINALIZED_STATUS_QUERY
  };

  const paths = getModelPaths(Invoice);

  if (paths.supplierGstin) {
    filter.supplierGstin = gstin;
  } else if (paths.gstin) {
    filter.gstin = gstin;
  }

  return filter;
}

function buildBillFilter(workspaceId, gstin, range) {
  const filter = {
    workspaceId,
    billDate: { $gte: range.startDate, $lte: range.endDate },
    status: FINALIZED_STATUS_QUERY
  };

  const paths = getModelPaths(Bill);

  // For purchase bills, workspace GSTIN is usually buyer/recipient GSTIN.
  // Do not filter by supplierGstin because that is vendor GSTIN.
  if (paths.gstin) {
    filter.gstin = gstin;
  } else if (paths.buyerGstin) {
    filter.buyerGstin = gstin;
  } else if (paths.recipientGstin) {
    filter.recipientGstin = gstin;
  }

  return filter;
}

function getInvoiceTaxable(inv) {
  return Number(inv?.subTotal ?? inv?.totalTaxable ?? inv?.taxableValue ?? 0);
}

function getInvoiceIgst(inv) {
  return Number(inv?.totalIgst ?? inv?.igstAmount ?? inv?.igst ?? 0);
}

function getInvoiceCgst(inv) {
  return Number(inv?.totalCgst ?? inv?.cgstAmount ?? inv?.cgst ?? 0);
}

function getInvoiceSgst(inv) {
  return Number(inv?.totalSgst ?? inv?.sgstAmount ?? inv?.sgst ?? 0);
}

function getInvoiceCess(inv) {
  return Number(inv?.totalCess ?? inv?.cessAmount ?? inv?.cess ?? 0);
}

function getBillTaxable(b) {
  return Number(b?.subTotal ?? b?.taxableAmount ?? b?.totalTaxable ?? 0);
}

function getBillIgst(b) {
  return Number(b?.totalIgst ?? b?.igstAmount ?? b?.igst ?? 0);
}

function getBillCgst(b) {
  return Number(b?.totalCgst ?? b?.cgstAmount ?? b?.cgst ?? 0);
}

function getBillSgst(b) {
  return Number(b?.totalSgst ?? b?.sgstAmount ?? b?.sgst ?? 0);
}

function getBillCess(b) {
  return Number(b?.totalCess ?? b?.cessAmount ?? b?.cess ?? 0);
}

function isZeroRatedSupply(inv) {
  const flags = [inv?.isExport, inv?.isSez, inv?.zeroRated].some(Boolean);
  const type = String(inv?.exportType || inv?.supplyType || inv?.category || '').toUpperCase();

  return flags || ['WPAY', 'WOPAY', 'EXPORT', 'SEZ', 'ZERO_RATED'].includes(type);
}

function getPos(inv, supplierState) {
  const rawPos = inv?.pos ?? inv?.placeOfSupply ?? '';
  let pos = extractStateCode(rawPos) || (rawPos ? String(rawPos).trim().padStart(2, '0') : '');

  if (!pos) {
    const ctin = String(inv?.customerGstin || inv?.buyerGstin || '').trim().toUpperCase();
    if (GSTIN_REGEX.test(ctin) || UIN_REGEX.test(ctin)) {
      pos = ctin.slice(0, 2);
    }
  }

  if (!pos || !STATE_CD_REGEX.test(pos) || pos === supplierState) return null;
  return pos;
}

function getCustomerClass(inv) {
  const ctin = String(inv?.customerGstin || inv?.buyerGstin || '').trim().toUpperCase();
  const type = String(inv?.customerType || inv?.partyType || inv?.buyerType || '').toUpperCase();

  if (!ctin || ctin === 'URP' || type.includes('UNREG')) return 'UNREG';
  if (UIN_REGEX.test(ctin) || type.includes('UIN') || type.includes('GOVT') || type.includes('GOVERN') || inv?.isUin) return 'UIN';
  if (type.includes('COMP') || inv?.isCompositionDealer) return 'COMP';
  if (isValidGstin(ctin)) return 'REG';

  return 'UNREG';
}

function emptyItcBucket() {
  return { iamt: 0, camt: 0, samt: 0, csamt: 0 };
}

function addItc(target, ty, vals) {
  if (!target[ty]) target[ty] = emptyItcBucket();

  target[ty].iamt += Number(vals.iamt || 0);
  target[ty].camt += Number(vals.camt || 0);
  target[ty].samt += Number(vals.samt || 0);
  target[ty].csamt += Number(vals.csamt || 0);
}

function getItcCategory(b) {
  if (b?.isReverseCharge) return 'ISRC';

  const cat = String(b?.itcCategory || b?.taxCategory || b?.billCategory || '').toUpperCase();

  if (['IMPG', 'IMPORT_GOODS', 'GOODS_IMPORT'].includes(cat) || b?.isImportGoods) return 'IMPG';
  if (['IMPS', 'IMPORT_SERVICE', 'SERVICE_IMPORT'].includes(cat) || b?.isImportServices || b?.isImportService) return 'IMPS';
  if (['ISD'].includes(cat) || b?.isIsd) return 'ISD';

  return 'OTH';
}

function isIneligibleBill(b) {
  return (
    b?.itcEligible === false ||
    b?.itcIneligible === true ||
    String(b?.blockedCredit || '').toUpperCase() === 'Y'
  );
}

function isReversalBill(b) {
  return (
    b?.itcReversal === true ||
    String(b?.reversalType || '').toUpperCase() === 'RUL'
  );
}

function isRuleBlockedBill(b) {
  return (
    String(b?.blockedReason || b?.ineligibleReason || '').toUpperCase().includes('RULE') ||
    b?.blockedByRule === true
  );
}

function getBillPos(b) {
  let pos = b?.pos ? String(b.pos).trim().padStart(2, '0') : '';
  if (!pos && b?.placeOfSupply) {
    const match = String(b.placeOfSupply).trim().match(/^([0-9]{2})/);
    if (match) pos = match[1];
  }
  if (!pos) {
    const vGstin = String(b?.vendorGstin || b?.supplierGstin || '').trim().toUpperCase();
    if (GSTIN_REGEX.test(vGstin) || UIN_REGEX.test(vGstin)) {
      pos = vGstin.slice(0, 2);
    }
  }
  return STATE_CD_REGEX.test(pos) ? pos : '';
}

function classifyBillTable5Type(b, item = null) {
  const pref = String(
    item?.taxPreference || item?.taxType || item?.supplyType || item?.itemType ||
    b?.taxPreference || b?.taxType || b?.supplyType || ''
  ).trim().toUpperCase();

  if (b?.isNonGst === true || ['NON_GST', 'NONGST', 'NON_GST_SUPPLY'].includes(pref)) {
    return 'NONGST';
  }

  const vendorType = String(b?.supplierType || b?.vendorType || '').trim().toUpperCase();
  if (
    b?.isExempt === true ||
    b?.isNilRated === true ||
    b?.isComposition === true ||
    b?.isCompositionSupplier === true ||
    vendorType.includes('COMP') ||
    ['EXEMPT', 'NIL', 'NIL_RATED', 'COMPOSITION', 'COMP'].includes(pref)
  ) {
    return 'GST';
  }

  return null;
}

function addToInterMap(map, pos, vals) {
  if (!pos) return;

  const current = map.get(pos) || { txval: 0, iamt: 0 };

  current.txval += Number(vals.txval || 0);
  current.iamt += Number(vals.iamt || 0);

  map.set(pos, current);
}

function interMapToArray(map, warnings) {
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([pos, data]) => ({
      pos,
      txval: money(data.txval, `Table 3.2 taxable value for POS ${pos}`, { warnings }),
      iamt: money(data.iamt, `Table 3.2 IGST for POS ${pos}`, { warnings })
    }));
}

function hasPositiveNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function objectHasPositiveAmount(obj, ignoreKeys = new Set(['liab_ldg_id', 'trans_typ', 'trans_desc', 'tran_desc'])) {
  if (!obj || typeof obj !== 'object') return false;

  return Object.entries(obj).some(([key, val]) => {
    if (ignoreKeys.has(key)) return false;
    if (val && typeof val === 'object') return objectHasPositiveAmount(val, ignoreKeys);
    return hasPositiveNumber(val);
  });
}

function hasRealOffsetAmounts(body) {
  if (!body || typeof body !== 'object') return false;

  const pdcashHasAmount =
    Array.isArray(body.pdcash) &&
    body.pdcash.some((entry) => objectHasPositiveAmount(entry));

  const pditcHasAmount =
    body.pditc &&
    typeof body.pditc === 'object' &&
    objectHasPositiveAmount(body.pditc, new Set(['liab_ldg_id', 'trans_typ']));

  const pdnlsHasAmount =
    Array.isArray(body.pdnls) &&
    body.pdnls.some((entry) => objectHasPositiveAmount(entry));

  const nettaxpayHasAmount =
    Array.isArray(body.nettaxpay) &&
    body.nettaxpay.some((entry) => objectHasPositiveAmount(entry));

  return pdcashHasAmount || pditcHasAmount || pdnlsHasAmount || nettaxpayHasAmount;
}

function hasOffsetPaymentDetails(body) {
  if (!body || typeof body !== 'object') return false;

  const pdcashHasAmount =
    Array.isArray(body.pdcash) &&
    body.pdcash.some((entry) => objectHasPositiveAmount(entry));

  const pditcHasDetails =
    body.pditc && typeof body.pditc === 'object' && body.pditc.liab_ldg_id !== undefined;

  const pdnlsHasAmount =
    Array.isArray(body.pdnls) &&
    body.pdnls.some((entry) => objectHasPositiveAmount(entry));

  const nettaxpayHasAmount =
    Array.isArray(body.nettaxpay) &&
    body.nettaxpay.some((entry) => objectHasPositiveAmount(entry));

  return pdcashHasAmount || pditcHasDetails || pdnlsHasAmount || nettaxpayHasAmount;
}

function normalizeItcBucket(bucket, label, warnings) {
  const out = emptyItcBucket();

  for (const key of ITC_AMOUNT_KEYS) {
    out[key] = normalizeAmount(bucket?.[key] || 0, `${label}.${key}`, {
      allowNegative: ALLOW_NEGATIVE_3B_VALUES,
      clampNegative: CLAMP_NEGATIVE_ITC && !ALLOW_NEGATIVE_3B_VALUES,
      warnings
    });
  }

  return out;
}

function sumItcBucket(bucket) {
  return {
    iamt: round2(bucket.iamt || 0),
    camt: round2(bucket.camt || 0),
    samt: round2(bucket.samt || 0),
    csamt: round2(bucket.csamt || 0)
  };
}

function subtractItcBuckets(a, b) {
  return {
    iamt: round2((a.iamt || 0) - (b.iamt || 0)),
    camt: round2((a.camt || 0) - (b.camt || 0)),
    samt: round2((a.samt || 0) - (b.samt || 0)),
    csamt: round2((a.csamt || 0) - (b.csamt || 0))
  };
}

function clampItcBucketNegative(bucket, label, warnings) {
  const out = emptyItcBucket();

  for (const key of ITC_AMOUNT_KEYS) {
    let v = round2(bucket[key]);

    if (v < 0) {
      if (ALLOW_NEGATIVE_3B_VALUES) {
        out[key] = v;
      } else {
        warnings.push(`${label}.${key} net ITC became negative (${v}); clamped to 0.`);
        out[key] = 0;
      }
    } else {
      out[key] = v;
    }
  }

  return out;
}

function totalItcHead(bucket, head) {
  return round2(bucket[head] || 0);
}

function totalItcAll(bucket) {
  return round2(
    (bucket.iamt || 0) +
    (bucket.camt || 0) +
    (bucket.samt || 0) +
    (bucket.csamt || 0)
  );
}

async function writeAudit(entry) {
  try {
    await AuditLog.create(entry);
  } catch (e) {
    logger.error('AuditLog write failed in GSTR-3B service', {
      action: entry?.action,
      reason: safeErrorMessage(e)
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Validators                                                                 */
/* -------------------------------------------------------------------------- */

function validateGstr3bSupDetails(supDetails, { required = true } = {}) {
  if (supDetails === undefined || supDetails === null) {
    if (required) {
      fail('GSTR-3B Schema Error: sup_details is mandatory.');
    }
    return;
  }

  assertObjectIfPresent(supDetails, 'sup_details');
  assertOnlyKeys(supDetails, SUP_DETAILS_KEYS, 'sup_details');

  const osupDet = supDetails.osup_det;
  if (!osupDet) {
    fail('GSTR-3B Schema Error (sup_details): osup_det is mandatory.');
  }
  assertObjectIfPresent(osupDet, 'sup_details.osup_det');
  assertOnlyKeys(osupDet, OSUP_DET_KEYS, 'sup_details.osup_det');

  for (const key of OSUP_DET_KEYS) {
    assertPayloadNumber(osupDet[key], key, 'sup_details.osup_det');
  }

  const osupZero = supDetails.osup_zero;
  if (osupZero !== undefined) {
    assertObjectIfPresent(osupZero, 'sup_details.osup_zero');
    assertOnlyKeys(osupZero, OSUP_ZERO_KEYS, 'sup_details.osup_zero');

    for (const key of OSUP_ZERO_KEYS) {
      assertPayloadNumber(osupZero[key], key, 'sup_details.osup_zero');
    }
  }

  const osupNil = supDetails.osup_nil_exmp;
  if (osupNil !== undefined) {
    assertObjectIfPresent(osupNil, 'sup_details.osup_nil_exmp');
    assertOnlyKeys(osupNil, OSUP_NIL_EXMP_KEYS, 'sup_details.osup_nil_exmp');
    assertPayloadNumber(osupNil.txval, 'txval', 'sup_details.osup_nil_exmp');
  }

  const isupRev = supDetails.isup_rev;
  if (isupRev !== undefined) {
    assertObjectIfPresent(isupRev, 'sup_details.isup_rev');
    assertOnlyKeys(isupRev, ISUP_REV_KEYS, 'sup_details.isup_rev');

    for (const key of ISUP_REV_KEYS) {
      assertPayloadNumber(isupRev[key], key, 'sup_details.isup_rev');
    }
  }

  const osupNonGst = supDetails.osup_nongst;
  if (osupNonGst !== undefined) {
    assertObjectIfPresent(osupNonGst, 'sup_details.osup_nongst');
    assertOnlyKeys(osupNonGst, OSUP_NONGST_KEYS, 'sup_details.osup_nongst');
    assertPayloadNumber(osupNonGst.txval, 'txval', 'sup_details.osup_nongst');
  }
}

function validateInterSup(interSup) {
  if (interSup === undefined || interSup === null) return;

  assertObjectIfPresent(interSup, 'inter_sup');
  assertOnlyKeys(interSup, INTER_SUP_KEYS, 'inter_sup');

  for (const key of INTER_SUP_KEYS) {
    const list = interSup[key];
    if (list === undefined) continue;

    if (!assertArrayIfPresent(list, `inter_sup.${key}`)) continue;

    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      const loc = `inter_sup.${key} row #${i + 1}`;

      if (!isPlainObject(row)) {
        fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
      }

      assertOnlyKeys(row, INTER_ALLOWED_KEYS, loc);
      assertPos(row.pos, loc);

      for (const field of INTER_AMOUNT_KEYS) {
        assertPayloadNumber(row[field], field, loc, { required: true });
      }
    }
  }
}

function validateItcElg(itcElg, { required = true } = {}) {
  if (itcElg === undefined || itcElg === null) {
    if (required) {
      fail('GSTR-3B Schema Error: itc_elg is mandatory.');
    }
    return;
  }

  assertObjectIfPresent(itcElg, 'itc_elg');
  assertOnlyKeys(itcElg, ITC_ELG_KEYS, 'itc_elg');

  const availList = itcElg.itc_avl;
  if (!Array.isArray(availList) || availList.length === 0) {
    fail('GSTR-3B Schema Error (itc_elg.itc_avl): must be a non-empty array.');
  }

  const availMap = new Map();

  for (let i = 0; i < availList.length; i++) {
    const row = availList[i];
    const loc = `itc_elg.itc_avl row #${i + 1}`;

    if (!isPlainObject(row)) {
      fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
    }

    assertOnlyKeys(row, ['ty', ...ITC_AMOUNT_KEYS], loc);

    if (!ITC_AVL_TYPES.includes(row.ty)) {
      fail(`GSTR-3B Schema Error (${loc}): invalid itc_avl ty '${row.ty}'.`);
    }

    if (availMap.has(row.ty)) {
      fail(`GSTR-3B Schema Error (${loc}): duplicate itc_avl ty '${row.ty}'.`);
    }

    availMap.set(row.ty, row);

    for (const key of ITC_AMOUNT_KEYS) {
      assertPayloadNumber(row[key], key, loc);
    }
  }

  for (const ty of ITC_AVL_TYPES) {
    if (!availMap.has(ty)) {
      fail(`GSTR-3B Schema Error (itc_elg.itc_avl): missing mandatory ty '${ty}'.`);
    }
  }

  const revList = itcElg.itc_rev;
  if (!Array.isArray(revList) || revList.length === 0) {
    fail('GSTR-3B Schema Error (itc_elg.itc_rev): must be a non-empty array.');
  }

  const revMap = new Map();

  for (let i = 0; i < revList.length; i++) {
    const row = revList[i];
    const loc = `itc_elg.itc_rev row #${i + 1}`;

    if (!isPlainObject(row)) {
      fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
    }

    assertOnlyKeys(row, ['ty', ...ITC_AMOUNT_KEYS], loc);

    if (!ITC_REV_TYPES.includes(row.ty)) {
      fail(`GSTR-3B Schema Error (${loc}): invalid itc_rev ty '${row.ty}'.`);
    }

    if (revMap.has(row.ty)) {
      fail(`GSTR-3B Schema Error (${loc}): duplicate itc_rev ty '${row.ty}'.`);
    }

    revMap.set(row.ty, row);

    for (const key of ITC_AMOUNT_KEYS) {
      assertPayloadNumber(row[key], key, loc, { allowNegative: false });
    }
  }

  for (const ty of ITC_REV_TYPES) {
    if (!revMap.has(ty)) {
      fail(`GSTR-3B Schema Error (itc_elg.itc_rev): missing mandatory ty '${ty}'.`);
    }
  }

  const inelgList = itcElg.itc_inelg;
  if (!Array.isArray(inelgList) || inelgList.length === 0) {
    fail('GSTR-3B Schema Error (itc_elg.itc_inelg): must be a non-empty array.');
  }

  const inelgMap = new Map();

  for (let i = 0; i < inelgList.length; i++) {
    const row = inelgList[i];
    const loc = `itc_elg.itc_inelg row #${i + 1}`;

    if (!isPlainObject(row)) {
      fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
    }

    assertOnlyKeys(row, ['ty', ...ITC_AMOUNT_KEYS], loc);

    if (!ITC_INELG_TYPES.includes(row.ty)) {
      fail(`GSTR-3B Schema Error (${loc}): invalid itc_inelg ty '${row.ty}'.`);
    }

    if (inelgMap.has(row.ty)) {
      fail(`GSTR-3B Schema Error (${loc}): duplicate itc_inelg ty '${row.ty}'.`);
    }

    inelgMap.set(row.ty, row);

    for (const key of ITC_AMOUNT_KEYS) {
      assertPayloadNumber(row[key], key, loc);
    }
  }

  for (const ty of ITC_INELG_TYPES) {
    if (!inelgMap.has(ty)) {
      fail(`GSTR-3B Schema Error (itc_elg.itc_inelg): missing mandatory ty '${ty}'.`);
    }
  }

  const net = itcElg.itc_net;
  if (!net) {
    fail('GSTR-3B Schema Error: itc_elg.itc_net is mandatory.');
  }
  assertObjectIfPresent(net, 'itc_elg.itc_net');
  assertOnlyKeys(net, ITC_AMOUNT_KEYS, 'itc_elg.itc_net');

  for (const key of ITC_AMOUNT_KEYS) {
    assertPayloadNumber(net[key], key, 'itc_elg.itc_net');
  }

  // Statutory consistency: net ITC = available - reversed, floored at 0.
  for (const head of ITC_AMOUNT_KEYS) {
    const gross = round2(
      Array.from(availMap.values()).reduce((sum, row) => sum + Number(row[head] || 0), 0)
    );

    const reversed = round2(
      Array.from(revMap.values()).reduce((sum, row) => sum + Number(row[head] || 0), 0)
    );

    const expected = ALLOW_NEGATIVE_3B_VALUES
      ? round2(gross - reversed)
      : Math.max(0, round2(gross - reversed));
    const actual = round2(net[head]);

    if (Math.abs(actual - expected) > 0.005) {
      fail(
        `GSTR-3B Schema Error (itc_elg.itc_net.${head}): expected ${expected} ` +
        `(available ${gross} - reversed ${reversed}), received ${actual}.`
      );
    }
  }
}

function validateTxPmtPayRows(rows, sectionName, { allowNegative = false } = {}) {
  if (rows === undefined) return;

  assertArrayIfPresent(rows, `tx_pmt.${sectionName}`);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const loc = `tx_pmt.${sectionName} row #${i + 1}`;

    if (!isPlainObject(row)) {
      fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
    }

    assertOnlyKeys(row, TX_PMT_ROW_KEYS, loc);

    if (row.trans_typ !== undefined) {
      assertPayloadNumber(row.trans_typ, 'trans_typ', loc, { integer: true, allowNegative: false });
      if (!TX_LEDGER_IDS.has(Number(row.trans_typ))) {
        fail(`GSTR-3B Schema Error (${loc}): trans_typ must be 30002 or 30003.`);
      }
    }

    if (row.liab_ldg_id !== undefined) {
      assertPayloadNumber(row.liab_ldg_id, 'liab_ldg_id', loc, { integer: true, allowNegative: false });
    }

    if (row.tran_desc !== undefined) {
      if (typeof row.tran_desc !== 'string' || !TX_PMT_TRAN_DESC_REGEX.test(row.tran_desc)) {
        fail(
          `GSTR-3B Schema Error (${loc}): tran_desc must match 'Other than Reverse Charge', 'Reverse Charge', or 'Reverse charge and supplies made'.`
        );
      }
    }

    for (const [head, allowedFields] of Object.entries(TX_PMT_HEAD_KEYS)) {
      const obj = row[head];
      if (obj === undefined) continue;

      const headLoc = `${loc}.${head}`;
      assertObjectIfPresent(obj, headLoc);
      assertOnlyKeys(obj, allowedFields, headLoc);

      for (const key of allowedFields) {
        if (obj[key] !== undefined) {
          assertPayloadNumber(obj[key], key, headLoc, { required: false, allowNegative });
        }
      }
    }
  }
}

function validateTxPmtPdnlsEntry(row, loc) {
  if (!isPlainObject(row)) {
    fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
  }

  assertOnlyKeys(row, PDNLS_SCHEMA_KEYS, loc);

  if (row.trans_typ !== undefined) {
    assertPayloadNumber(row.trans_typ, 'trans_typ', loc, { integer: true, allowNegative: false });
    if (!TX_LEDGER_IDS.has(Number(row.trans_typ))) {
      fail(`GSTR-3B Schema Error (${loc}): trans_typ must be 30002 or 30003.`);
    }
  }

  if (row.liab_ldg_id !== undefined) {
    assertPayloadNumber(row.liab_ldg_id, 'liab_ldg_id', loc, { integer: true, allowNegative: false });
  }

  if (row.tran_desc !== undefined) {
    if (typeof row.tran_desc !== 'string' || !TX_PMT_TRAN_DESC_REGEX.test(row.tran_desc)) {
      fail(
        `GSTR-3B Schema Error (${loc}): tran_desc must match 'Other than Reverse Charge', 'Reverse Charge', or 'Reverse charge and supplies made'.`
      );
    }
  }

  for (const key of ['ipd', 'cpd', 'spd', 'cspd']) {
    if (row[key] !== undefined) {
      assertPayloadNumber(row[key], key, loc, { required: false, allowNegative: false });
    }
  }
}

function validateTxPmt(txPmt) {
  if (txPmt === undefined) return;

  if (!isPlainObject(txPmt)) {
    fail('GSTR-3B Schema Error (tx_pmt): must be an object conforming to GSTN schema (not an array).');
  }

  assertOnlyKeys(txPmt, TX_PMT_OBJECT_KEYS, 'tx_pmt');

  validateTxPmtPayRows(txPmt.tx_py, 'tx_py');
  validateTxPmtPayRows(txPmt.adjnegliab, 'adjnegliab', { allowNegative: true });
  validateTxPmtPayRows(txPmt.net_tax_pay, 'net_tax_pay');

  if (txPmt.pdcash !== undefined) {
    assertArrayIfPresent(txPmt.pdcash, 'tx_pmt.pdcash');
    for (let i = 0; i < txPmt.pdcash.length; i++) {
      validateOffsetPdcashEntry(txPmt.pdcash[i], `tx_pmt.pdcash row #${i + 1}`);
    }
  }

  if (txPmt.pditc !== undefined) {
    validateOffsetPditc(txPmt.pditc);
  }

  if (txPmt.pdnls !== undefined) {
    assertArrayIfPresent(txPmt.pdnls, 'tx_pmt.pdnls');
    for (let i = 0; i < txPmt.pdnls.length; i++) {
      validateTxPmtPdnlsEntry(txPmt.pdnls[i], `tx_pmt.pdnls row #${i + 1}`);
    }
  }
}

function validateIntrLtfee(intrLtfee) {
  if (intrLtfee === undefined) return;

  assertObjectIfPresent(intrLtfee, 'intr_ltfee');
  assertOnlyKeys(intrLtfee, INTR_LTFEE_KEYS, 'intr_ltfee');

  if (intrLtfee.intr_details === undefined && intrLtfee.ltfee_details === undefined) {
    fail('GSTR-3B Schema Error (intr_ltfee): intr_details is mandatory when intr_ltfee is provided.');
  }

  if (intrLtfee.intr_details !== undefined) {
    const details = intrLtfee.intr_details;
    assertObjectIfPresent(details, 'intr_ltfee.intr_details');
    assertOnlyKeys(details, INTR_DETAIL_KEYS, 'intr_ltfee.intr_details');

    for (const key of INTR_DETAIL_KEYS) {
      assertPayloadNumber(details[key], key, 'intr_ltfee.intr_details', { allowNegative: false });
    }
  }

  if (intrLtfee.ltfee_details !== undefined) {
    const ltfee = intrLtfee.ltfee_details;
    assertObjectIfPresent(ltfee, 'intr_ltfee.ltfee_details');
    assertOnlyKeys(ltfee, LTFEE_DETAIL_KEYS, 'intr_ltfee.ltfee_details');

    for (const key of LTFEE_DETAIL_KEYS) {
      assertPayloadNumber(ltfee[key], key, 'intr_ltfee.ltfee_details', { allowNegative: false });
    }
  }
}

function validateEcoDtls(ecoDtls) {
  if (ecoDtls === undefined || ecoDtls === null) return;

  assertObjectIfPresent(ecoDtls, 'eco_dtls');
  assertOnlyKeys(ecoDtls, ECO_DTLS_KEYS, 'eco_dtls');

  if (ecoDtls.eco_sup !== undefined) {
    const sup = ecoDtls.eco_sup;
    assertObjectIfPresent(sup, 'eco_dtls.eco_sup');
    assertOnlyKeys(sup, ECO_SUP_KEYS, 'eco_dtls.eco_sup');
    for (const key of ECO_SUP_KEYS) {
      assertPayloadNumber(sup[key], key, 'eco_dtls.eco_sup');
    }
  }

  if (ecoDtls.eco_reg_sup !== undefined) {
    const reg = ecoDtls.eco_reg_sup;
    assertObjectIfPresent(reg, 'eco_dtls.eco_reg_sup');
    assertOnlyKeys(reg, ECO_REG_SUP_KEYS, 'eco_dtls.eco_reg_sup');
    assertPayloadNumber(reg.txval, 'txval', 'eco_dtls.eco_reg_sup');
  }
}

function validateInwardSup(inwardSup) {
  if (inwardSup === undefined || inwardSup === null) return;

  assertObjectIfPresent(inwardSup, 'inward_sup');
  assertOnlyKeys(inwardSup, INWARD_SUP_KEYS, 'inward_sup');

  if (inwardSup.isup_details !== undefined) {
    assertArrayIfPresent(inwardSup.isup_details, 'inward_sup.isup_details');
    for (let i = 0; i < inwardSup.isup_details.length; i++) {
      const row = inwardSup.isup_details[i];
      const loc = `inward_sup.isup_details row #${i + 1}`;
      if (!isPlainObject(row)) {
        fail(`GSTR-3B Schema Error (${loc}): must be an object.`);
      }
      assertOnlyKeys(row, INWARD_ROW_KEYS, loc);
      if (!INWARD_TYPES.has(String(row.ty || '').toUpperCase())) {
        fail(`GSTR-3B Schema Error (${loc}): 'ty' must be 'GST' or 'NONGST'. Received: ${row.ty}`);
      }
      assertPayloadNumber(row.inter, 'inter', loc, { allowNegative: false });
      assertPayloadNumber(row.intra, 'intra', loc, { allowNegative: false });
    }
  }
}

function validateGstr3bPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail('Invalid GSTR-3B payload: must be a valid JSON object.');
  }

  assertOnlyKeys(payload, GSTR3B_ROOT_KEYS, 'GSTR-3B root');

  if (!payload.gstin || !isValidGstin(payload.gstin)) {
    fail(`Invalid GSTR-3B payload: 'gstin' must be a valid 15-character GSTIN. Received: ${payload.gstin}`);
  }

  if (!payload.ret_period || !isValidPeriod(payload.ret_period)) {
    fail(`Invalid GSTR-3B payload: 'ret_period' must be MMYYYY. Received: ${payload.ret_period}`);
  }

  validateGstr3bSupDetails(payload.sup_details, { required: true });
  validateInterSup(payload.inter_sup);
  validateItcElg(payload.itc_elg, { required: true });
  validateInwardSup(payload.inward_sup);
  validateTxPmt(payload.tx_pmt);
  validateIntrLtfee(payload.intr_ltfee);
  validateEcoDtls(payload.eco_dtls);

  return true;
}

function validateOffsetPdcashEntry(row, loc) {
  if (!isPlainObject(row)) {
    fail(`GSTR-3B Offset Error (${loc}): must be an object.`);
  }

  assertOnlyKeys(row, PDCASH_KEYS, loc);

  const trans = Number(row.trans_typ);

  if (!TX_LEDGER_IDS.has(trans)) {
    fail(`GSTR-3B Offset Error (${loc}): trans_typ must be 30002 or 30003.`);
  }

  // GSTN allows 0, 30002/30003, or a portal-assigned liability ledger ID in liab_ldg_id.
  assertPayloadNumber(row.liab_ldg_id, 'liab_ldg_id', loc, {
    required: true,
    integer: true,
    allowNegative: false
  });

  for (const key of [
    'ipd',
    'cpd',
    'spd',
    'cspd',
    'i_intrpd',
    'c_intrpd',
    's_intrpd',
    'cs_intrpd',
    'c_lfeepd',
    's_lfeepd'
  ]) {
    assertPayloadNumber(row[key], key, loc, { required: true, allowNegative: false });
  }
}

function validateOffsetPditc(pditc) {
  if (pditc === undefined) return;

  assertObjectIfPresent(pditc, 'pditc');
  assertOnlyKeys(pditc, PDITC_KEYS, 'pditc');

  const trans = Number(pditc.trans_typ);

  if (trans !== 30002) {
    fail('GSTR-3B Offset Error (pditc): trans_typ must be 30002.');
  }

  // GSTN allows 0, 30002, or a portal-assigned liability ledger ID in liab_ldg_id.
  assertPayloadNumber(pditc.liab_ldg_id, 'liab_ldg_id', 'pditc', {
    required: true,
    integer: true,
    allowNegative: false
  });

  for (const key of [
    'i_pdi',
    'i_pdc',
    'i_pds',
    'c_pdi',
    'c_pdc',
    's_pdi',
    's_pds',
    'cs_pdcs'
  ]) {
    assertPayloadNumber(pditc[key], key, 'pditc', { required: true, allowNegative: false });
  }
}

function validateOffsetPdnlsEntry(row, loc) {
  if (!isPlainObject(row)) {
    fail(`GSTR-3B Offset Error (${loc}): must be an object.`);
  }

  assertOnlyKeys(row, PDNLS_KEYS, loc);

  const trans = Number(row.trans_typ);

  if (!TX_LEDGER_IDS.has(trans)) {
    fail(`GSTR-3B Offset Error (${loc}): trans_typ must be 30002 or 30003.`);
  }

  assertPayloadNumber(row.liab_ldg_id, 'liab_ldg_id', loc, {
    required: true,
    integer: true,
    allowNegative: false
  });

  for (const key of ['ipd', 'cpd', 'spd', 'cspd']) {
    assertPayloadNumber(row[key], key, loc, { required: true, allowNegative: false });
  }
}

const OFFSET_NETTAXPAY_KEYS = ['trans_typ', 'trans_desc', 'liab_ldg_id', 'igst', 'cgst', 'sgst', 'cess'];
const OFFSET_NETTAXPAY_HEAD_KEYS = {
  igst: ['tx', 'intr'],
  cgst: ['tx', 'intr', 'fee'],
  sgst: ['tx', 'intr', 'fee'],
  cess: ['tx', 'intr']
};

function validateOffsetNetTaxPayEntry(row, loc) {
  if (!isPlainObject(row)) {
    fail(`GSTR-3B Offset Error (${loc}): must be an object.`);
  }

  assertOnlyKeys(row, OFFSET_NETTAXPAY_KEYS, loc);

  const trans = Number(row.trans_typ);
  if (!TX_LEDGER_IDS.has(trans)) {
    fail(`GSTR-3B Offset Error (${loc}): trans_typ must be 30002 or 30003.`);
  }

  // GSTN RETSUM assigns dynamic liability ledger IDs (e.g. 11191) that must be preserved.
  assertPayloadNumber(row.liab_ldg_id, 'liab_ldg_id', loc, { required: true, integer: true });

  const description = String(row.trans_desc || '');
  const expectedDescription = trans === 30002 ? 'Other than reverse charge' : 'Reverse charge';
  if (!description.toLowerCase().startsWith(expectedDescription.toLowerCase())) {
    fail(`GSTR-3B Offset Error (${loc}): trans_desc must start with '${expectedDescription}'.`);
  }

  for (const [head, fields] of Object.entries(OFFSET_NETTAXPAY_HEAD_KEYS)) {
    const headLoc = `${loc}.${head}`;
    const values = row[head];
    if (!isPlainObject(values)) {
      fail(`GSTR-3B Offset Error (${headLoc}): must be an object.`);
    }

    assertOnlyKeys(values, fields, headLoc);
    for (const field of fields) {
      // GSTN's net-tax-pay schema allows signed values; the payment rows remain separately validated.
      assertPayloadNumber(values[field], field, headLoc, { allowNegative: true });
    }
  }
}

function validateGstr3bOffsetPayload(body, { requirePositiveAmounts = true } = {}) {
  if (body === undefined || body === null) return true;

  if (!isPlainObject(body)) {
    fail('Invalid GSTR-3B offset payload: must be a valid JSON object.');
  }

  assertOnlyKeys(body, OFFSET_ROOT_KEYS, 'GSTR-3B offset root');

  if (body.pdcash !== undefined) {
    if (!Array.isArray(body.pdcash) || body.pdcash.length === 0) {
      fail('GSTR-3B Offset Error (pdcash): must be a non-empty array when present.');
    }

    for (let i = 0; i < body.pdcash.length; i++) {
      validateOffsetPdcashEntry(body.pdcash[i], `pdcash row #${i + 1}`);
    }
  }

  if (body.pditc !== undefined) {
    validateOffsetPditc(body.pditc);
  }

  if (body.pdnls !== undefined) {
    if (!Array.isArray(body.pdnls)) {
      fail('GSTR-3B Offset Error (pdnls): must be an array when present.');
    }

    for (let i = 0; i < body.pdnls.length; i++) {
      validateOffsetPdnlsEntry(body.pdnls[i], `pdnls row #${i + 1}`);
    }
  }

  if (body.nettaxpay !== undefined) {
    if (!Array.isArray(body.nettaxpay) || body.nettaxpay.length === 0) {
      fail('GSTR-3B Offset Error (nettaxpay): must be a non-empty array when present.');
    }

    for (let i = 0; i < body.nettaxpay.length; i++) {
      validateOffsetNetTaxPayEntry(body.nettaxpay[i], `nettaxpay row #${i + 1}`);
    }
  }

  if (requirePositiveAmounts && !hasRealOffsetAmounts(body)) {
    fail('GSTR-3B Offset Error: offset payload must contain at least one payment/ITC utilization entry.');
  }

  return true;
}

function normalizePortalNetTaxPay(summary) {
  const doc = summary?.data && typeof summary.data === 'object' ? summary.data : summary;
  const txPmt = doc?.tx_pmt;
  const rawRows = txPmt?.net_tax_pay || txPmt?.nettaxpay;
  const rows = Array.isArray(rawRows)
    ? rawRows
    : (rawRows && typeof rawRows === 'object' ? [rawRows] : null);
  if (!rows || rows.length === 0) return null;

  const numberOrNull = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const mapped = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    let transTyp = numberOrNull(row?.trans_typ ?? row?.liab_ldg_id);
    if (![30002, 30003].includes(transTyp)) {
      const desc = String(row?.trans_desc || row?.tran_desc || '').toLowerCase();
      if (desc.includes('other than reverse')) transTyp = 30002;
      else if (desc.includes('reverse charge')) transTyp = 30003;
      else continue;
    }

    const rawLedgerId = numberOrNull(row?.liab_ldg_id);
    const liabLdgId =
      rawLedgerId !== null && Number.isInteger(rawLedgerId) && rawLedgerId >= 0
        ? rawLedgerId
        : 0;

    const head = (name, fields) => {
      const source = row?.[name];
      if (source === undefined || source === null) {
        return Object.fromEntries(fields.map((field) => [field, 0]));
      }
      if (typeof source !== 'object' || Array.isArray(source)) return null;
      const out = {};
      for (const field of fields) {
        if (source[field] === undefined || source[field] === null || source[field] === '') {
          out[field] = 0;
          continue;
        }
        const n = numberOrNull(source[field]);
        if (n === null) return null;
        out[field] = n;
      }
      return out;
    };

    const igst = head('igst', ['tx', 'intr']);
    const cgst = head('cgst', ['tx', 'intr', 'fee']);
    const sgst = head('sgst', ['tx', 'intr', 'fee']);
    const cess = head('cess', ['tx', 'intr']);
    if (!igst || !cgst || !sgst || !cess) return null;

    mapped.push({
      trans_typ: transTyp,
      trans_desc: transTyp === 30002 ? 'Other than reverse charge' : 'Reverse charge',
      liab_ldg_id: liabLdgId,
      igst,
      cgst,
      sgst,
      cess
    });
  }

  return mapped.length > 0 ? mapped : null;
}

function synthesizePortalNetTaxPayFromSummary(summary) {
  const doc = summary?.data && typeof summary.data === 'object' ? summary.data : summary;
  if (!doc || typeof doc !== 'object') return null;

  const sup = doc.sup_details || {};
  const eco = doc.eco_dtls || {};
  const intr = doc.intr_ltfee?.intr_details || {};
  const ltfee = doc.intr_ltfee?.ltfee_details || {};

  const outwardIgst = round2(
    nonNegative(sup.osup_det?.iamt) +
    nonNegative(sup.osup_zero?.iamt) +
    nonNegative(eco.eco_sup?.iamt)
  );
  const outwardCgst = round2(nonNegative(sup.osup_det?.camt) + nonNegative(eco.eco_sup?.camt));
  const outwardSgst = round2(nonNegative(sup.osup_det?.samt) + nonNegative(eco.eco_sup?.samt));
  const outwardCess = round2(
    nonNegative(sup.osup_det?.csamt) +
    nonNegative(sup.osup_zero?.csamt) +
    nonNegative(eco.eco_sup?.csamt)
  );

  const intrIgst = nonNegative(intr.iamt);
  const intrCgst = nonNegative(intr.camt);
  const intrSgst = nonNegative(intr.samt);
  const intrCess = nonNegative(intr.csamt);
  const feeCgst = nonNegative(ltfee.camt);
  const feeSgst = nonNegative(ltfee.samt);

  const rcmIgst = nonNegative(sup.isup_rev?.iamt);
  const rcmCgst = nonNegative(sup.isup_rev?.camt);
  const rcmSgst = nonNegative(sup.isup_rev?.samt);
  const rcmCess = nonNegative(sup.isup_rev?.csamt);

  const rows = [];
  if (
    outwardIgst > 0 || outwardCgst > 0 || outwardSgst > 0 || outwardCess > 0 ||
    intrIgst > 0 || intrCgst > 0 || intrSgst > 0 || intrCess > 0 ||
    feeCgst > 0 || feeSgst > 0
  ) {
    rows.push({
      trans_typ: 30002,
      trans_desc: 'Other than reverse charge',
      liab_ldg_id: 0,
      igst: { tx: outwardIgst, intr: intrIgst },
      cgst: { tx: outwardCgst, intr: intrCgst, fee: feeCgst },
      sgst: { tx: outwardSgst, intr: intrSgst, fee: feeSgst },
      cess: { tx: outwardCess, intr: intrCess }
    });
  }

  if (rcmIgst > 0 || rcmCgst > 0 || rcmSgst > 0 || rcmCess > 0) {
    rows.push({
      trans_typ: 30003,
      trans_desc: 'Reverse charge',
      liab_ldg_id: 0,
      igst: { tx: rcmIgst, intr: 0 },
      cgst: { tx: rcmCgst, intr: 0, fee: 0 },
      sgst: { tx: rcmSgst, intr: 0, fee: 0 },
      cess: { tx: rcmCess, intr: 0 }
    });
  }

  return rows.length > 0 ? rows : null;
}

function resolvePortalNetTaxPay(summary) {
  const normalizedNetTaxPay = normalizePortalNetTaxPay(summary);
  const hasPositiveNormalized =
    Array.isArray(normalizedNetTaxPay) &&
    normalizedNetTaxPay.some((row) => hasPositiveNetTaxPayRowAmounts(row));
  return hasPositiveNormalized
    ? normalizedNetTaxPay
    : (synthesizePortalNetTaxPayFromSummary(summary) || normalizedNetTaxPay);
}

function computePortalAvailableItcPool(
  cashLedger,
  summary,
  fallbackAvailableItc = null,
  fallbackBlockedItc = null
) {
  const portalLedgerBalances = extractCashLedgerBalances(cashLedger);
  const portalItcNet = summary?.data?.itc_elg?.itc_net || summary?.itc_elg?.itc_net || null;

  const availableItc =
    portalLedgerBalances.hasItcLedger
      ? {
          igst: round2(portalLedgerBalances.itc.igst + nonNegative(Number(portalItcNet?.iamt || 0))),
          cgst: round2(portalLedgerBalances.itc.cgst + nonNegative(Number(portalItcNet?.camt || 0))),
          sgst: round2(portalLedgerBalances.itc.sgst + nonNegative(Number(portalItcNet?.samt || 0))),
          cess: round2(portalLedgerBalances.itc.cess + nonNegative(Number(portalItcNet?.csamt || 0)))
        }
      : fallbackAvailableItc;

  const blockedItc =
    portalLedgerBalances.hasItcLedger || portalLedgerBalances.hasCashLedger || cashLedger
      ? portalLedgerBalances.blockedItc
      : fallbackBlockedItc;

  return { availableItc, blockedItc, portalLedgerBalances };
}

function hasPositiveRowFeeOrInterest(netRow) {
  return (
    Number(netRow?.igst?.intr || 0) > 0 ||
    Number(netRow?.cgst?.intr || 0) > 0 ||
    Number(netRow?.cgst?.fee || 0) > 0 ||
    Number(netRow?.sgst?.intr || 0) > 0 ||
    Number(netRow?.sgst?.fee || 0) > 0 ||
    Number(netRow?.cess?.intr || 0) > 0
  );
}

function hasPositiveNetTaxPayRowAmounts(netRow) {
  return (
    Number(netRow?.igst?.tx || 0) > 0 ||
    Number(netRow?.cgst?.tx || 0) > 0 ||
    Number(netRow?.sgst?.tx || 0) > 0 ||
    Number(netRow?.cess?.tx || 0) > 0 ||
    hasPositiveRowFeeOrInterest(netRow)
  );
}

function sumItcUsageFromPditc(pditc = {}) {
  return {
    igst: round2(Number(pditc?.i_pdi || 0) + Number(pditc?.c_pdi || 0) + Number(pditc?.s_pdi || 0)),
    cgst: round2(Number(pditc?.i_pdc || 0) + Number(pditc?.c_pdc || 0)),
    sgst: round2(Number(pditc?.i_pds || 0) + Number(pditc?.s_pds || 0)),
    cess: round2(Number(pditc?.cs_pdcs || 0))
  };
}

function sumItcAppliedPerLiabHead(pditc = {}) {
  return {
    igst: round2(Number(pditc?.i_pdi || 0) + Number(pditc?.i_pdc || 0) + Number(pditc?.i_pds || 0)),
    cgst: round2(Number(pditc?.c_pdi || 0) + Number(pditc?.c_pdc || 0)),
    sgst: round2(Number(pditc?.s_pdi || 0) + Number(pditc?.s_pds || 0)),
    cess: round2(Number(pditc?.cs_pdcs || 0))
  };
}

/**
 * Compute statutory CGST Rule 88A ITC cross-utilization + Section 49(4) 100%-cash RCM split.
 * Prevents odd-paisa over-allocation in CGST/SGST -> IGST equal split and enforces
 * zero unused IGST credit whenever CGST/SGST credit is utilized.
 */
function computeRule88aOffsetAllocation({
  outwardLiab = {},
  rcmLiab = {},
  availableItc = {}
}) {
  const outwardIgst = nonNegative(outwardLiab.igst);
  const outwardCgst = nonNegative(outwardLiab.cgst);
  const outwardSgst = nonNegative(outwardLiab.sgst);
  const outwardCess = nonNegative(outwardLiab.cess);

  const rcmIgst = nonNegative(rcmLiab.igst);
  const rcmCgst = nonNegative(rcmLiab.cgst);
  const rcmSgst = nonNegative(rcmLiab.sgst);
  const rcmCess = nonNegative(rcmLiab.cess);

  let remItcIgst = nonNegative(availableItc.igst);
  let remItcCgst = nonNegative(availableItc.cgst);
  let remItcSgst = nonNegative(availableItc.sgst);
  let remItcCess = nonNegative(availableItc.cess);

  let balLiabIgst = outwardIgst;
  let balLiabCgst = outwardCgst;
  let balLiabSgst = outwardSgst;
  let balLiabCess = outwardCess;

  // Step 1: IGST ITC -> IGST liability
  const igstForIgst = round2(Math.min(balLiabIgst, remItcIgst));
  balLiabIgst = round2(balLiabIgst - igstForIgst);
  remItcIgst = round2(remItcIgst - igstForIgst);

  // Step 2 & 3: Remaining IGST ITC -> CGST then SGST under Rule 88A (prioritize head shortfall)
  let igstForCgst = 0;
  let igstForSgst = 0;

  if (remItcIgst > 0) {
    const cgstShortfall = Math.max(0, round2(balLiabCgst - remItcCgst));
    const sgstShortfall = Math.max(0, round2(balLiabSgst - remItcSgst));

    if (cgstShortfall > 0 && remItcIgst > 0) {
      const alloc = round2(Math.min(remItcIgst, cgstShortfall));
      igstForCgst = round2(igstForCgst + alloc);
      balLiabCgst = round2(balLiabCgst - alloc);
      remItcIgst = round2(remItcIgst - alloc);
    }

    if (sgstShortfall > 0 && remItcIgst > 0) {
      const alloc = round2(Math.min(remItcIgst, sgstShortfall));
      igstForSgst = round2(igstForSgst + alloc);
      balLiabSgst = round2(balLiabSgst - alloc);
      remItcIgst = round2(remItcIgst - alloc);
    }

    if (remItcIgst > 0 && balLiabCgst > 0) {
      const alloc = round2(Math.min(remItcIgst, balLiabCgst));
      igstForCgst = round2(igstForCgst + alloc);
      balLiabCgst = round2(balLiabCgst - alloc);
      remItcIgst = round2(remItcIgst - alloc);
    }

    if (remItcIgst > 0 && balLiabSgst > 0) {
      const alloc = round2(Math.min(remItcIgst, balLiabSgst));
      igstForSgst = round2(igstForSgst + alloc);
      balLiabSgst = round2(balLiabSgst - alloc);
      remItcIgst = round2(remItcIgst - alloc);
    }
  }

  // Step 4: Own CGST / SGST ITC against own liabilities
  const cgstForCgst = round2(Math.min(balLiabCgst, remItcCgst));
  balLiabCgst = round2(balLiabCgst - cgstForCgst);
  remItcCgst = round2(remItcCgst - cgstForCgst);

  const sgstForSgst = round2(Math.min(balLiabSgst, remItcSgst));
  balLiabSgst = round2(balLiabSgst - sgstForSgst);
  remItcSgst = round2(remItcSgst - sgstForSgst);

  // Step 6 & 7: Remaining CGST / SGST ITC against remaining IGST liability
  // Per Section 49(5)(c)/(d) & GSTN LG9079: offset CGST credit completely before using SGST credit against IGST.
  let cgstForIgst = 0;
  let sgstForIgst = 0;

  if (balLiabIgst > 0) {
    if (remItcCgst > 0) {
      cgstForIgst = round2(Math.min(balLiabIgst, remItcCgst));
      balLiabIgst = round2(balLiabIgst - cgstForIgst);
      remItcCgst = round2(remItcCgst - cgstForIgst);
    }

    if (balLiabIgst > 0 && remItcSgst > 0 && remItcCgst <= 0) {
      sgstForIgst = round2(Math.min(balLiabIgst, remItcSgst));
      balLiabIgst = round2(balLiabIgst - sgstForIgst);
      remItcSgst = round2(remItcSgst - sgstForIgst);
    }
  }

  // Step 8: Cess ITC -> Cess liability only
  const cessForCess = round2(Math.min(balLiabCess, remItcCess));
  balLiabCess = round2(balLiabCess - cessForCess);
  remItcCess = round2(remItcCess - cessForCess);

  const netCashOutwardIgst = nonNegative(balLiabIgst);
  const netCashOutwardCgst = nonNegative(balLiabCgst);
  const netCashOutwardSgst = nonNegative(balLiabSgst);
  const netCashOutwardCess = nonNegative(balLiabCess);

  return {
    igstForIgst,
    igstForCgst,
    igstForSgst,
    cgstForCgst,
    sgstForSgst,
    cgstForIgst,
    sgstForIgst,
    cessForCess,
    remItcIgst,
    remItcCgst,
    remItcSgst,
    remItcCess,
    netCashOutwardIgst,
    netCashOutwardCgst,
    netCashOutwardSgst,
    netCashOutwardCess,
    rcmIgst,
    rcmCgst,
    rcmSgst,
    rcmCess
  };
}

/**
 * Unwraps live GSTN BAL API cash (including tx/intr/fee minor heads) and ITC opening balances.
 */
function extractCashLedgerBalances(cashLedger) {
  if (!cashLedger || typeof cashLedger !== 'object') {
    return {
      hasCashLedger: false,
      hasItcLedger: false,
      cash: {
        igst: { tx: 0, intr: 0, fee: 0 },
        cgst: { tx: 0, intr: 0, fee: 0 },
        sgst: { tx: 0, intr: 0, fee: 0 },
        cess: { tx: 0, intr: 0, fee: 0 }
      },
      itc: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
      blockedItc: { igst: 0, cgst: 0, sgst: 0, cess: 0 }
    };
  }

  const cashBal =
    cashLedger?.cur_bal?.cash_bal ||
    cashLedger?.cash_bal ||
    cashLedger?.data?.cur_bal?.cash_bal ||
    cashLedger?.data?.cash_bal ||
    null;

  const itcBal =
    cashLedger?.cur_bal?.itc_bal ||
    cashLedger?.itc_bal ||
    cashLedger?.data?.cur_bal?.itc_bal ||
    cashLedger?.data?.itc_bal ||
    null;

  const blkBal =
    cashLedger?.cur_bal?.blk_itc ||
    cashLedger?.blk_itc ||
    cashLedger?.blocked_itc ||
    cashLedger?.data?.cur_bal?.blk_itc ||
    cashLedger?.data?.blk_itc ||
    null;

  const readMinorHead = (headObj) => {
    if (typeof headObj === 'number') {
      return { tx: nonNegative(headObj), intr: 0, fee: 0 };
    }
    if (!headObj || typeof headObj !== 'object') {
      return { tx: 0, intr: 0, fee: 0 };
    }
    return {
      tx: nonNegative(Number(headObj.tx ?? 0)),
      intr: nonNegative(Number(headObj.intr ?? headObj.int ?? 0)),
      fee: nonNegative(Number(headObj.fee ?? 0))
    };
  };

  // Only read un-prefixed `igst/cgst/sgst/cess` from an explicit `itc_bal` node.
  // Root/data fallbacks require explicit `*_bal` keys so flat cash objects are never double-counted as ITC.
  const itcRootFallback = cashLedger?.data && typeof cashLedger.data === 'object' ? cashLedger.data : cashLedger;
  const hasExplicitItcBal = Boolean(
    itcBal && typeof itcBal === 'object'
  );
  const hasRootItcKeys = Boolean(
    itcRootFallback &&
    typeof itcRootFallback === 'object' &&
    ['igst_bal', 'cgst_bal', 'sgst_bal', 'cess_bal'].some(
      (k) => itcRootFallback[k] !== undefined && itcRootFallback[k] !== null
    )
  );
  const readItcVal = (balKey, rawKey) => {
    if (hasExplicitItcBal) {
      return nonNegative(Number(itcBal?.[balKey] ?? itcBal?.[rawKey] ?? 0));
    }
    if (hasRootItcKeys) {
      return nonNegative(Number(itcRootFallback?.[balKey] ?? 0));
    }
    return 0;
  };

  return {
    hasCashLedger: Boolean(cashBal && typeof cashBal === 'object'),
    hasItcLedger: hasExplicitItcBal || hasRootItcKeys,
    cash: {
      igst: readMinorHead(cashBal?.igst),
      cgst: readMinorHead(cashBal?.cgst),
      sgst: readMinorHead(cashBal?.sgst),
      cess: readMinorHead(cashBal?.cess)
    },
    itc: {
      igst: readItcVal('igst_bal', 'igst'),
      cgst: readItcVal('cgst_bal', 'cgst'),
      sgst: readItcVal('sgst_bal', 'sgst'),
      cess: readItcVal('cess_bal', 'cess')
    },
    blockedItc: {
      igst: nonNegative(Number(blkBal?.igst_bal ?? blkBal?.igst ?? 0)),
      cgst: nonNegative(Number(blkBal?.cgst_bal ?? blkBal?.cgst ?? 0)),
      sgst: nonNegative(Number(blkBal?.sgst_bal ?? blkBal?.sgst ?? 0)),
      cess: nonNegative(Number(blkBal?.cess_bal ?? blkBal?.cess ?? 0))
    }
  };
}

function summarizeOffsetAmounts(offsetPayload) {
  if (!offsetPayload || typeof offsetPayload !== 'object') {
    return { cashPaid: 0, itcUsed: 0 };
  }

  let cashPaid = 0;
  for (const row of Array.isArray(offsetPayload.pdcash) ? offsetPayload.pdcash : []) {
    if (!row || typeof row !== 'object') continue;
    cashPaid = round2(
      cashPaid +
      nonNegative(Number(row.ipd || 0)) +
      nonNegative(Number(row.cpd || 0)) +
      nonNegative(Number(row.spd || 0)) +
      nonNegative(Number(row.cspd || 0)) +
      nonNegative(Number(row.i_intrpd || 0)) +
      nonNegative(Number(row.c_intrpd || 0)) +
      nonNegative(Number(row.s_intrpd || 0)) +
      nonNegative(Number(row.cs_intrpd || 0)) +
      nonNegative(Number(row.c_lfeepd || 0)) +
      nonNegative(Number(row.s_lfeepd || 0))
    );
  }

  for (const row of Array.isArray(offsetPayload.pdnls) ? offsetPayload.pdnls : []) {
    if (!row || typeof row !== 'object') continue;
    cashPaid = round2(
      cashPaid +
      nonNegative(Number(row.ipd || 0)) +
      nonNegative(Number(row.cpd || 0)) +
      nonNegative(Number(row.spd || 0)) +
      nonNegative(Number(row.cspd || 0))
    );
  }

  let itcUsed = 0;
  const pditc = offsetPayload.pditc;
  if (pditc && typeof pditc === 'object') {
    itcUsed = round2(
      nonNegative(Number(pditc.i_pdi || 0)) +
      nonNegative(Number(pditc.i_pdc || 0)) +
      nonNegative(Number(pditc.i_pds || 0)) +
      nonNegative(Number(pditc.c_pdi || 0)) +
      nonNegative(Number(pditc.c_pdc || 0)) +
      nonNegative(Number(pditc.s_pdi || 0)) +
      nonNegative(Number(pditc.s_pds || 0)) +
      nonNegative(Number(pditc.cs_pdcs || 0))
    );
  }

  return { cashPaid, itcUsed };
}

function inspectPortalRetSumOffsetState(liveRetSum) {
  if (!liveRetSum || typeof liveRetSum !== 'object') {
    return { retStatus: '', isFiled: false, isOffset: false };
  }

  const retStatus = String(liveRetSum?.data?.ret_status || liveRetSum?.ret_status || '').trim().toUpperCase();
  const txPmt = liveRetSum?.data?.tx_pmt || liveRetSum?.tx_pmt;

  const hasPositivePayment = (rows) => {
    const arr = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? [rows] : []);
    return arr.some((row) =>
      Object.entries(row || {}).some(([k, v]) => {
        if (k === 'liab_ldg_id' || k === 'trans_typ' || k === 'trans_desc') return false;
        const n = Number(v);
        return Number.isFinite(n) && n > 0;
      })
    );
  };

  const isFiled = retStatus === 'FIL' || retStatus === 'FILED';
  const isOffset =
    retStatus === 'OFFSET' ||
    hasPositivePayment(txPmt?.pditc) ||
    hasPositivePayment(txPmt?.pdcash);

  return { retStatus, isFiled, isOffset };
}

/**
 * Validates that RETOFFSET payload has no cash shortfall (including interest/late fee minor heads),
 * no excess ITC utilization beyond available credit pool (RT-3BAS1069 / Rule 88A), and exact
 * payment-vs-liability parity against nettaxpay (RT-3BAS1070 / LG9017).
 */
function validatePreOffsetSufficiency({ offsetPayload, cashLedger = null, availableItc = null, blockedItc = null } = {}) {
  if (!offsetPayload || typeof offsetPayload !== 'object') return true;

  const pditc = offsetPayload.pditc && typeof offsetPayload.pditc === 'object' ? offsetPayload.pditc : {};
  const pdcashList = Array.isArray(offsetPayload.pdcash) ? offsetPayload.pdcash : [];
  const nettaxpayList = Array.isArray(offsetPayload.nettaxpay) ? offsetPayload.nettaxpay : [];

  // 1. Validate ITC pool & Rule 88A invariants (prevents RT-3BAS1069 & LG9017)
  if (availableItc && typeof availableItc === 'object') {
    const itcUsed = sumItcUsageFromPditc(pditc);
    const blocked = blockedItc || extractCashLedgerBalances(cashLedger).blockedItc;
    const heads = [
      ['igst', 'IGST'],
      ['cgst', 'CGST'],
      ['sgst', 'SGST'],
      ['cess', 'Cess']
    ];

    for (const [key, label] of heads) {
      const avail = nonNegative(Number(availableItc[key] || 0));
      const blockedAmt = nonNegative(Number(blocked[key] || 0));
      const usable = Math.max(0, round2(avail - blockedAmt));
      if (itcUsed[key] > usable + 0.01) {
        const err = ApiError.validationError(
          `ITC Credit Shortfall (${label}): Offset attempts to utilize ₹${itcUsed[key].toFixed(2)}, ` +
          `but usable ${label} Electronic Credit Ledger + Table 4 ITC is only ₹${usable.toFixed(2)}` +
          (blockedAmt > 0 ? ` (₹${blockedAmt.toFixed(2)} blocked under Rule 86A)` : '') +
          `. Verify Table 4 ITC / PMT-02 before offsetting (prevents RT-3BAS1069).`
        );
        err.errorCd = blockedAmt > 0 ? 'RULE_86A_BLOCKED_ITC' : 'ITC_LEDGER_SHORTFALL';
        throw err;
      }
    }

    // Rule 88A invariant: remaining usable IGST credit must be exhausted before CGST/SGST ITC is utilized
    const usableIgstItc = Math.max(0, round2(nonNegative(Number(availableItc.igst || 0)) - nonNegative(Number(blocked.igst || 0))));
    const remIgstItc = round2(usableIgstItc - itcUsed.igst);
    const outRow30002 = nettaxpayList.find((r) => Number(r?.trans_typ) === 30002);
    const totalNonIgstOutwardTax = outRow30002
      ? round2(Number(outRow30002?.cgst?.tx || 0) + Number(outRow30002?.sgst?.tx || 0))
      : null;
    if ((itcUsed.cgst > 0.01 || itcUsed.sgst > 0.01) && remIgstItc > 0.01) {
      const igstAppliedOnCgSg = round2(Number(pditc?.c_pdi || 0) + Number(pditc?.s_pdi || 0));
      if (totalNonIgstOutwardTax === null || igstAppliedOnCgSg + 0.01 < totalNonIgstOutwardTax) {
        const err = ApiError.validationError(
          `CGST Rule 88A ITC Violation: ₹${remIgstItc.toFixed(2)} IGST ITC remains unused while utilizing CGST/SGST ITC. ` +
          `IGST ITC must be exhausted first to prevent LG9017.`
        );
        err.errorCd = 'RULE_88A_VIOLATION';
        throw err;
      }
    }
  }

  // 2. Validate pdcash + pditc equals nettaxpay per trans_typ (prevents RT-3BAS1070 / LG9017)
  const liabPaidFromItc = sumItcAppliedPerLiabHead(pditc);
  for (const netRow of nettaxpayList) {
    const transTyp = Number(netRow?.trans_typ);
    const cashRow = pdcashList.find((r) => Number(r?.trans_typ) === transTyp) || {};
    const itcPart = transTyp === 30002 ? liabPaidFromItc : { igst: 0, cgst: 0, sgst: 0, cess: 0 };

    const checks = [
      ['IGST Tax', round2(Number(cashRow.ipd || 0) + itcPart.igst), round2(Number(netRow?.igst?.tx || 0))],
      ['CGST Tax', round2(Number(cashRow.cpd || 0) + itcPart.cgst), round2(Number(netRow?.cgst?.tx || 0))],
      ['SGST Tax', round2(Number(cashRow.spd || 0) + itcPart.sgst), round2(Number(netRow?.sgst?.tx || 0))],
      ['Cess Tax', round2(Number(cashRow.cspd || 0) + itcPart.cess), round2(Number(netRow?.cess?.tx || 0))],
      ['IGST Interest', round2(Number(cashRow.i_intrpd || 0)), round2(Number(netRow?.igst?.intr || 0))],
      ['CGST Interest', round2(Number(cashRow.c_intrpd || 0)), round2(Number(netRow?.cgst?.intr || 0))],
      ['SGST Interest', round2(Number(cashRow.s_intrpd || 0)), round2(Number(netRow?.sgst?.intr || 0))],
      ['Cess Interest', round2(Number(cashRow.cs_intrpd || 0)), round2(Number(netRow?.cess?.intr || 0))],
      ['CGST Late Fee', round2(Number(cashRow.c_lfeepd || 0)), round2(Number(netRow?.cgst?.fee || 0))],
      ['SGST Late Fee', round2(Number(cashRow.s_lfeepd || 0)), round2(Number(netRow?.sgst?.fee || 0))]
    ];

    for (const [label, settled, expected] of checks) {
      if (Math.abs(settled - expected) > 0.01) {
        const err = ApiError.validationError(
          `Offset Breakdown Mismatch (trans_typ ${transTyp} ${label}): Settled ₹${settled.toFixed(2)} ` +
          `!= Liability ₹${expected.toFixed(2)}. Run Save 3B (RETSAVE) or Prepare Filing again (prevents RT-3BAS1070 / LG9017).`
        );
        err.errorCd = 'OFFSET_LIABILITY_MISMATCH';
        throw err;
      }
    }
  }

  // 3. Validate live Electronic Cash Ledger across Tax, Interest & Late Fee minor heads (prevents RT-3BGC-9017)
  const requiredCash = {
    igst: { tx: 0, intr: 0, fee: 0 },
    cgst: { tx: 0, intr: 0, fee: 0 },
    sgst: { tx: 0, intr: 0, fee: 0 },
    cess: { tx: 0, intr: 0, fee: 0 }
  };

  for (const row of pdcashList) {
    requiredCash.igst.tx = round2(requiredCash.igst.tx + Number(row?.ipd || 0));
    requiredCash.cgst.tx = round2(requiredCash.cgst.tx + Number(row?.cpd || 0));
    requiredCash.sgst.tx = round2(requiredCash.sgst.tx + Number(row?.spd || 0));
    requiredCash.cess.tx = round2(requiredCash.cess.tx + Number(row?.cspd || 0));
    requiredCash.igst.intr = round2(requiredCash.igst.intr + Number(row?.i_intrpd || 0));
    requiredCash.cgst.intr = round2(requiredCash.cgst.intr + Number(row?.c_intrpd || 0));
    requiredCash.sgst.intr = round2(requiredCash.sgst.intr + Number(row?.s_intrpd || 0));
    requiredCash.cess.intr = round2(requiredCash.cess.intr + Number(row?.cs_intrpd || 0));
    requiredCash.cgst.fee = round2(requiredCash.cgst.fee + Number(row?.c_lfeepd || 0));
    requiredCash.sgst.fee = round2(requiredCash.sgst.fee + Number(row?.s_lfeepd || 0));
  }

  const ledgerBalances = extractCashLedgerBalances(cashLedger);
  if (ledgerBalances.hasCashLedger) {
    const shortfallItems = [];
    const shortfallHeads = {
      igst: { tx: 0, intr: 0 },
      cgst: { tx: 0, intr: 0, fee: 0 },
      sgst: { tx: 0, intr: 0, fee: 0 },
      cess: { tx: 0, intr: 0 }
    };
    let totalShortfall = 0;
    let hasMinorHeadFeeOrIntrShortfall = false;

    for (const [head, minorMap] of [
      ['igst', [['tx', 'IGST Tax'], ['intr', 'IGST Interest']]],
      ['cgst', [['tx', 'CGST Tax'], ['intr', 'CGST Interest'], ['fee', 'CGST Late Fee']]],
      ['sgst', [['tx', 'SGST Tax'], ['intr', 'SGST Interest'], ['fee', 'SGST Late Fee']]],
      ['cess', [['tx', 'Cess Tax'], ['intr', 'Cess Interest']]]
    ]) {
      for (const [minor, label] of minorMap) {
        const reqAmt = requiredCash[head][minor];
        const availAmt = ledgerBalances.cash[head][minor];
        if (reqAmt > availAmt + 0.01) {
          const diff = round2(reqAmt - availAmt);
          shortfallHeads[head][minor] = diff;
          totalShortfall = round2(totalShortfall + diff);
          shortfallItems.push(`${label}: ₹${diff.toFixed(2)}`);
          if (minor === 'intr' || minor === 'fee') {
            hasMinorHeadFeeOrIntrShortfall = true;
          }
        }
      }
    }

    if (totalShortfall > 0.01) {
      const feeNote = hasMinorHeadFeeOrIntrShortfall
        ? ' Note: Tax cash balance cannot auto-adjust Interest/Late Fee without a PMT-06 Challan under Interest/Fee heads or PMT-09 transfer.'
        : '';
      const err = ApiError.validationError(
        `Insufficient GST Cash Ledger balance to offset GSTR-3B. Shortfall: ₹${totalShortfall.toFixed(2)} ` +
        `(${shortfallItems.join(', ')}). Generate & pay PMT-06 Challan, then verify Cash Ledger before retrying.${feeNote}`
      );
      err.errorCd = 'CASH_LEDGER_SHORTFALL';
      err.details = {
        totalShortfall,
        requiredCash,
        availableCash: ledgerBalances.cash,
        shortfallHeads
      };
      throw err;
    }
  }

  return true;
}

/**
 * Merge live GSTN RETSUM net_tax_pay rows (tax + interest + late fee) into
 * an offset payload without mutating caller inputs. Under CGST Act s.49:
 *  - Interest and late fee must always be paid in cash via pdcash (never pditc).
 *  - RCM (30003) is 100% cash.
 *  - Reconciles pdcash / pditc tx parity against portal RETSUM (prevents RT-3BAS1070 / LG9017).
 */
function alignOffsetPayloadWithPortalNetTaxPay(offsetPayload, portalNetTaxPay, options = {}) {
  if (!offsetPayload || !Array.isArray(portalNetTaxPay) || portalNetTaxPay.length === 0) {
    return offsetPayload;
  }

  const hasPositiveCashRowAmounts = (row) =>
    [
      'ipd', 'cpd', 'spd', 'cspd',
      'i_intrpd', 'c_intrpd', 's_intrpd', 'cs_intrpd',
      'c_lfeepd', 's_lfeepd'
    ].some((k) => Number(row?.[k] || 0) > 0);

  const positivePdcashTypes = new Set(
    Array.isArray(offsetPayload.pdcash)
      ? offsetPayload.pdcash
        .filter((row) => hasPositiveCashRowAmounts(row))
        .map((row) => Number(row?.trans_typ))
        .filter((t) => Number.isFinite(t))
      : []
  );

  const has30002Row = portalNetTaxPay.some((r) => Number(r?.trans_typ) === 30002);

  // Drop empty zero RCM (30003) placeholder rows when 30002 is present and no RCM cash/tax exists
  const activePortalNetTaxPay = portalNetTaxPay.filter((row) => {
    const transTyp = Number(row?.trans_typ);
    if (
      transTyp === 30003 &&
      has30002Row &&
      !hasPositiveNetTaxPayRowAmounts(row) &&
      !positivePdcashTypes.has(30003)
    ) {
      return false;
    }
    return true;
  });

  const effectivePortalNetTaxPay = activePortalNetTaxPay.length > 0
    ? activePortalNetTaxPay
    : portalNetTaxPay;

  const portalTransTypes = new Set(
    effectivePortalNetTaxPay
      .map((r) => Number(r?.trans_typ))
      .filter((t) => Number.isFinite(t))
  );

  // Official TaxPro/GSTN RETOFFSET schema uses liab_ldg_id=0 in pdcash/pditc when portal RETSUM
  // carries either 0 or portal-assigned dynamic ledger IDs (instead of synthetic 30002/30003 placeholders).
  const usesZeroOffsetLedgerId = effectivePortalNetTaxPay.some((r) => {
    const id = Number(r?.liab_ldg_id);
    return Number.isInteger(id) && id >= 0 && id !== 30002 && id !== 30003;
  });

  // Exclude phantom 30003 RCM rows when live RETSUM has no active RCM liability ledger
  const nextPdcash = Array.isArray(offsetPayload.pdcash)
    ? offsetPayload.pdcash
      .filter((row) => portalTransTypes.has(Number(row?.trans_typ)) || hasPositiveCashRowAmounts(row))
      .map((row) => ({
        ...row,
        ...(usesZeroOffsetLedgerId ? { liab_ldg_id: 0 } : {})
      }))
    : [];

  let nextPditc = offsetPayload.pditc && typeof offsetPayload.pditc === 'object'
    ? {
      ...offsetPayload.pditc,
      ...(usesZeroOffsetLedgerId ? { liab_ldg_id: 0 } : {})
    }
    : undefined;

  const buildEmptyCashRow = (netRow, transTyp) => ({
    liab_ldg_id: usesZeroOffsetLedgerId
      ? 0
      : (Number.isInteger(netRow.liab_ldg_id) ? netRow.liab_ldg_id : 0),
    trans_typ: transTyp,
    ipd: 0,
    cpd: 0,
    spd: 0,
    cspd: 0,
    i_intrpd: 0,
    c_intrpd: 0,
    s_intrpd: 0,
    cs_intrpd: 0,
    c_lfeepd: 0,
    s_lfeepd: 0
  });

  for (const netRow of effectivePortalNetTaxPay) {
    if (!netRow || typeof netRow !== 'object') continue;
    const transTyp = Number(netRow.trans_typ);
    if (!Number.isFinite(transTyp)) continue;

    let cashRow = nextPdcash.find((row) => Number(row?.trans_typ) === transTyp);

    // Ensure 30002 / 30003 tax rows stay strictly reconciled with portal RETSUM net_tax_pay.
    const portalTx = {
      igst: nonNegative(Number(netRow.igst?.tx || 0)),
      cgst: nonNegative(Number(netRow.cgst?.tx || 0)),
      sgst: nonNegative(Number(netRow.sgst?.tx || 0)),
      cess: nonNegative(Number(netRow.cess?.tx || 0))
    };

    if (transTyp === 30003) {
      const localCashTx = {
        igst: round2(Number(cashRow?.ipd || 0)),
        cgst: round2(Number(cashRow?.cpd || 0)),
        sgst: round2(Number(cashRow?.spd || 0)),
        cess: round2(Number(cashRow?.cspd || 0))
      };
      const maxDiff = Math.max(
        Math.abs(portalTx.igst - localCashTx.igst),
        Math.abs(portalTx.cgst - localCashTx.cgst),
        Math.abs(portalTx.sgst - localCashTx.sgst),
        Math.abs(portalTx.cess - localCashTx.cess)
      );
      if (maxDiff > 5.0) {
        const err = ApiError.validationError(
          `Portal RCM liability (RETSUM: IGST ₹${portalTx.igst}, CGST ₹${portalTx.cgst}, SGST ₹${portalTx.sgst}) ` +
          `differs from prepared RCM cash offset (IGST ₹${localCashTx.igst}, CGST ₹${localCashTx.cgst}, SGST ₹${localCashTx.sgst}). ` +
          `Run Save 3B (RETSAVE) before retrying.`
        );
        err.errorCd = 'OFFSET_LIABILITY_MISMATCH';
        throw err;
      }
      if (maxDiff > 0.01) {
        if (!cashRow) {
          cashRow = buildEmptyCashRow(netRow, transTyp);
          nextPdcash.push(cashRow);
        }
        cashRow.ipd = portalTx.igst;
        cashRow.cpd = portalTx.cgst;
        cashRow.spd = portalTx.sgst;
        cashRow.cspd = portalTx.cess;
      }
    } else if (transTyp === 30002) {
      const itcPerHead = sumItcAppliedPerLiabHead(nextPditc);
      const settledTx = {
        igst: round2(Number(cashRow?.ipd || 0) + itcPerHead.igst),
        cgst: round2(Number(cashRow?.cpd || 0) + itcPerHead.cgst),
        sgst: round2(Number(cashRow?.spd || 0) + itcPerHead.sgst),
        cess: round2(Number(cashRow?.cspd || 0) + itcPerHead.cess)
      };
      const maxDiff = Math.max(
        Math.abs(portalTx.igst - settledTx.igst),
        Math.abs(portalTx.cgst - settledTx.cgst),
        Math.abs(portalTx.sgst - settledTx.sgst),
        Math.abs(portalTx.cess - settledTx.cess)
      );

      if (maxDiff > 5.0) {
        const err = ApiError.validationError(
          `Portal GSTR-3B tax liability (RETSUM: IGST ₹${portalTx.igst}, CGST ₹${portalTx.cgst}, SGST ₹${portalTx.sgst}) ` +
          `differs from prepared offset breakdown (IGST ₹${settledTx.igst}, CGST ₹${settledTx.cgst}, SGST ₹${settledTx.sgst}). ` +
          `Click 'Save 3B (RETSAVE)' or refresh your return data before offsetting (prevents RT-3BAS1070 / LG9017).`
        );
        err.errorCd = 'OFFSET_LIABILITY_MISMATCH';
        throw err;
      }

      if (maxDiff > 0.01) {
        const rawItcPool = options.availableItc || null;
        const canRecomputeRule88a = Boolean(rawItcPool && typeof rawItcPool === 'object');
        if (canRecomputeRule88a) {
          const blocked = options.blockedItc || {};
          const itcPool = {
            igst: Math.max(0, round2(nonNegative(Number(rawItcPool.igst || 0)) - nonNegative(Number(blocked.igst || 0)))),
            cgst: Math.max(0, round2(nonNegative(Number(rawItcPool.cgst || 0)) - nonNegative(Number(blocked.cgst || 0)))),
            sgst: Math.max(0, round2(nonNegative(Number(rawItcPool.sgst || 0)) - nonNegative(Number(blocked.sgst || 0)))),
            cess: Math.max(0, round2(nonNegative(Number(rawItcPool.cess || 0)) - nonNegative(Number(blocked.cess || 0))))
          };
          const alloc = computeRule88aOffsetAllocation({
            outwardLiab: portalTx,
            availableItc: itcPool
          });
          if (!nextPditc) {
            nextPditc = {
              liab_ldg_id: 0,
              trans_typ: 30002,
              i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0
            };
          }
          nextPditc.i_pdi = fmt(alloc.igstForIgst);
          nextPditc.i_pdc = fmt(alloc.cgstForIgst);
          nextPditc.i_pds = fmt(alloc.sgstForIgst);
          nextPditc.c_pdi = fmt(alloc.igstForCgst);
          nextPditc.c_pdc = fmt(alloc.cgstForCgst);
          nextPditc.s_pdi = fmt(alloc.igstForSgst);
          nextPditc.s_pds = fmt(alloc.sgstForSgst);
          nextPditc.cs_pdcs = fmt(alloc.cessForCess);

          if (!cashRow) {
            cashRow = buildEmptyCashRow(netRow, transTyp);
            nextPdcash.push(cashRow);
          }
          cashRow.ipd = fmt(alloc.netCashOutwardIgst);
          cashRow.cpd = fmt(alloc.netCashOutwardCgst);
          cashRow.spd = fmt(alloc.netCashOutwardSgst);
          cashRow.cspd = fmt(alloc.netCashOutwardCess);
        } else {
          // Without full ITC pool, adjust cash only if portal >= settled ITC per head
          if (
            portalTx.igst + 0.001 < itcPerHead.igst ||
            portalTx.cgst + 0.001 < itcPerHead.cgst ||
            portalTx.sgst + 0.001 < itcPerHead.sgst ||
            portalTx.cess + 0.001 < itcPerHead.cess
          ) {
            const err = ApiError.validationError(
              `Portal GSTR-3B tax liability (RETSUM) is lower than prepared ITC offset. Run Prepare Filing again (prevents RT-3BAS1070).`
            );
            err.errorCd = 'OFFSET_LIABILITY_MISMATCH';
            throw err;
          }
          if (!cashRow) {
            cashRow = buildEmptyCashRow(netRow, transTyp);
            nextPdcash.push(cashRow);
          }
          cashRow.ipd = fmt(portalTx.igst - itcPerHead.igst);
          cashRow.cpd = fmt(portalTx.cgst - itcPerHead.cgst);
          cashRow.spd = fmt(portalTx.sgst - itcPerHead.sgst);
          cashRow.cspd = fmt(portalTx.cess - itcPerHead.cess);
        }
      }
    }

    const needsCashRow =
      hasPositiveRowFeeOrInterest(netRow) ||
      nextPdcash.length === 0 ||
      (transTyp === 30003 && hasPositiveNetTaxPayRowAmounts(netRow));

    if (!cashRow && needsCashRow) {
      cashRow = buildEmptyCashRow(netRow, transTyp);
      nextPdcash.push(cashRow);
    }

    if (!cashRow) continue;

    cashRow.i_intrpd = round2(nonNegative(Number(netRow.igst?.intr || 0)));
    cashRow.c_intrpd = round2(nonNegative(Number(netRow.cgst?.intr || 0)));
    cashRow.s_intrpd = round2(nonNegative(Number(netRow.sgst?.intr || 0)));
    cashRow.cs_intrpd = round2(nonNegative(Number(netRow.cess?.intr || 0)));
    cashRow.c_lfeepd = round2(nonNegative(Number(netRow.cgst?.fee || 0)));
    cashRow.s_lfeepd = round2(nonNegative(Number(netRow.sgst?.fee || 0)));
  }

  // Omit orphaned all-zero 30002 pditc row on pure-RCM (30003-only) portal liabilities
  if (!portalTransTypes.has(30002) && portalTransTypes.has(30003) && nextPditc) {
    const used = sumItcUsageFromPditc(nextPditc);
    if (round2(used.igst + used.cgst + used.sgst + used.cess) <= 0) {
      nextPditc = undefined;
    }
  }

  const result = {
    ...offsetPayload,
    ...(Array.isArray(offsetPayload.pdcash) || nextPdcash.length > 0 ? { pdcash: nextPdcash } : {}),
    pdnls: Array.isArray(offsetPayload.pdnls) ? offsetPayload.pdnls : [],
    nettaxpay: effectivePortalNetTaxPay
  };

  if (nextPditc) {
    result.pditc = nextPditc;
  } else {
    delete result.pditc;
  }

  return result;
}

/**
 * Builds an authoritative RETOFFSET payload directly from live GSTN RETSUM `net_tax_pay`
 * and available PMT-02 + Table 4 ITC pool (Rule 88A + Section 49(4) RCM 100% cash).
 * Used when the taxpayer edited GSTR-3B tables on the portal / UI and ran RETSAVE before RETOFFSET.
 */
function buildOffsetPayloadFromPortalNetTaxPay(portalNetTaxPay, options = {}) {
  if (!Array.isArray(portalNetTaxPay) || portalNetTaxPay.length === 0) {
    return null;
  }

  const has30002Row = portalNetTaxPay.some((r) => Number(r?.trans_typ) === 30002);
  const activeRows = portalNetTaxPay.filter((row) => {
    const transTyp = Number(row?.trans_typ);
    if (transTyp === 30003 && has30002Row && !hasPositiveNetTaxPayRowAmounts(row)) {
      return false;
    }
    return true;
  });
  const effectiveRows = activeRows.length > 0 ? activeRows : portalNetTaxPay;

  const usesZeroOffsetLedgerId = effectiveRows.some((r) => {
    const id = Number(r?.liab_ldg_id);
    return Number.isInteger(id) && id >= 0 && id !== 30002 && id !== 30003;
  });

  const rawItcPool = options.availableItc || {};
  const blocked = options.blockedItc || {};
  const usableItcPool = {
    igst: Math.max(0, round2(nonNegative(Number(rawItcPool.igst || 0)) - nonNegative(Number(blocked.igst || 0)))),
    cgst: Math.max(0, round2(nonNegative(Number(rawItcPool.cgst || 0)) - nonNegative(Number(blocked.cgst || 0)))),
    sgst: Math.max(0, round2(nonNegative(Number(rawItcPool.sgst || 0)) - nonNegative(Number(blocked.sgst || 0)))),
    cess: Math.max(0, round2(nonNegative(Number(rawItcPool.cess || 0)) - nonNegative(Number(blocked.cess || 0))))
  };

  const pdcash = [];
  let pditc;

  for (const netRow of effectiveRows) {
    if (!netRow || typeof netRow !== 'object') continue;
    const transTyp = Number(netRow.trans_typ);
    if (!Number.isFinite(transTyp)) continue;

    const liabLdgId = usesZeroOffsetLedgerId
      ? 0
      : (Number.isInteger(Number(netRow.liab_ldg_id)) ? Number(netRow.liab_ldg_id) : 0);

    if (transTyp === 30003) {
      pdcash.push({
        liab_ldg_id: liabLdgId,
        trans_typ: 30003,
        ipd: fmt(netRow.igst?.tx),
        cpd: fmt(netRow.cgst?.tx),
        spd: fmt(netRow.sgst?.tx),
        cspd: fmt(netRow.cess?.tx),
        i_intrpd: fmt(netRow.igst?.intr),
        c_intrpd: fmt(netRow.cgst?.intr),
        s_intrpd: fmt(netRow.sgst?.intr),
        cs_intrpd: fmt(netRow.cess?.intr),
        c_lfeepd: 0,
        s_lfeepd: 0
      });
    } else if (transTyp === 30002) {
      const outwardLiab = {
        igst: nonNegative(Number(netRow.igst?.tx || 0)),
        cgst: nonNegative(Number(netRow.cgst?.tx || 0)),
        sgst: nonNegative(Number(netRow.sgst?.tx || 0)),
        cess: nonNegative(Number(netRow.cess?.tx || 0))
      };

      const alloc = computeRule88aOffsetAllocation({
        outwardLiab,
        availableItc: usableItcPool
      });

      const hasItcUsed =
        alloc.igstForIgst > 0 ||
        alloc.cgstForIgst > 0 ||
        alloc.sgstForIgst > 0 ||
        alloc.igstForCgst > 0 ||
        alloc.cgstForCgst > 0 ||
        alloc.igstForSgst > 0 ||
        alloc.sgstForSgst > 0 ||
        alloc.cessForCess > 0;

      if (hasItcUsed) {
        pditc = {
          liab_ldg_id: liabLdgId,
          trans_typ: 30002,
          i_pdi: fmt(alloc.igstForIgst),
          i_pdc: fmt(alloc.cgstForIgst),
          i_pds: fmt(alloc.sgstForIgst),
          c_pdi: fmt(alloc.igstForCgst),
          c_pdc: fmt(alloc.cgstForCgst),
          s_pdi: fmt(alloc.igstForSgst),
          s_pds: fmt(alloc.sgstForSgst),
          cs_pdcs: fmt(alloc.cessForCess)
        };
      }

      const cashOutRow = {
        liab_ldg_id: liabLdgId,
        trans_typ: 30002,
        ipd: fmt(alloc.netCashOutwardIgst),
        cpd: fmt(alloc.netCashOutwardCgst),
        spd: fmt(alloc.netCashOutwardSgst),
        cspd: fmt(alloc.netCashOutwardCess),
        i_intrpd: fmt(netRow.igst?.intr),
        c_intrpd: fmt(netRow.cgst?.intr),
        s_intrpd: fmt(netRow.sgst?.intr),
        cs_intrpd: fmt(netRow.cess?.intr),
        c_lfeepd: fmt(netRow.cgst?.fee),
        s_lfeepd: fmt(netRow.sgst?.fee)
      };

      const hasCash30002 =
        cashOutRow.ipd > 0 ||
        cashOutRow.cpd > 0 ||
        cashOutRow.spd > 0 ||
        cashOutRow.cspd > 0 ||
        cashOutRow.i_intrpd > 0 ||
        cashOutRow.c_intrpd > 0 ||
        cashOutRow.s_intrpd > 0 ||
        cashOutRow.cs_intrpd > 0 ||
        cashOutRow.c_lfeepd > 0 ||
        cashOutRow.s_lfeepd > 0 ||
        !pditc;

      if (hasCash30002) {
        pdcash.push(cashOutRow);
      }
    }
  }

  return {
    ...(pdcash.length > 0 ? { pdcash } : {}),
    ...(pditc ? { pditc } : {}),
    pdnls: [],
    nettaxpay: effectiveRows
  };
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

class Gstr3bService {
  /**
   * Prepares GSTR-3B return payload, RETOFFSET payload, and financial summary.
   * Enforces Section 49(4) of the CGST Act (RCM liability is strictly 100% payable in cash).
   */
  static async preparePayload(workspaceId, gstin, period, options = {}) {
    if (!workspaceId) throw ApiError.validationError('Active workspaceId is required to prepare GSTR-3B.');

    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const { startDate, endDate } = periodRangeIST(period);
    const supplierState = normGstin.slice(0, 2);

    const warnings = [];

    const invoicePaths = getModelPaths(Invoice);
    const billPaths = getModelPaths(Bill);

    if (!invoicePaths.gstin && !invoicePaths.supplierGstin) {
      warnings.push('Invoice model does not expose gstin/supplierGstin field. Workspace-level invoice filter may include multiple GSTINs if present.');
    }

    if (!billPaths.gstin && !billPaths.buyerGstin && !billPaths.recipientGstin) {
      warnings.push('Bill model does not expose buyer/recipient GSTIN field. Workspace-level bill filter may include multiple GSTINs if present.');
    }

    // 1. Fetch Outward Sales Invoices
    const invoices = await Invoice.find(
      buildInvoiceFilter(workspaceId, normGstin, { startDate, endDate })
    ).lean();

    const activeInvoices = invoices.filter(isFinalizedDoc);

    // Table 3.1 Outward Buckets
    let sup31a_txval = 0;
    let sup31a_iamt = 0;
    let sup31a_camt = 0;
    let sup31a_samt = 0;
    let sup31a_csamt = 0;

    let sup31b_txval = 0;
    let sup31b_iamt = 0;
    let sup31b_csamt = 0;

    let sup31c_txval = 0;
    let sup31e_txval = 0;

    // Table 3.1.1 E-Commerce Operator u/s 9(5) buckets
    let eco311a_txval = 0;
    let eco311a_iamt = 0;
    let eco311a_camt = 0;
    let eco311a_samt = 0;
    let eco311a_csamt = 0;
    let eco311b_txval = 0;
    let hasEcoDetails = false;

    // Table 3.2 buckets
    const interStateComp = new Map();
    const interStateUin = new Map();
    const interStateUnreg = new Map();

    activeInvoices.forEach((inv) => {
      const sign = signOfInvoice(inv);
      const zeroRated = isZeroRatedSupply(inv);
      const ecomTable = String(inv?.ecomReportingTable || '').trim().toUpperCase();
      const isEcoOperator95 = !zeroRated && ecomTable === 'ECOM_95';
      const isSupplierThruEco95 = !zeroRated && ecomTable === 'SUPECOM_95';

      let invoiceTaxableTxval = 0;
      let invoiceTaxableIamt = 0;

      if (zeroRated) {
        const txval = sign * posNum(getInvoiceTaxable(inv));
        const iamt = sign * posNum(getInvoiceIgst(inv));
        const csamt = sign * posNum(getInvoiceCess(inv));

        sup31b_txval += txval;
        sup31b_iamt += iamt;
        sup31b_csamt += csamt;

        // Zero-rated exports/SEZ are not reported in Table 3.2 unreg/comp/UIN buckets here.
        return;
      }

      if (isSupplierThruEco95) {
        if (Array.isArray(inv.lineItems) && inv.lineItems.length > 0) {
          inv.lineItems.forEach((item) => {
            eco311b_txval += sign * posNum(item.taxableAmount ?? item.amount ?? item.taxableValue ?? 0);
          });
        } else {
          eco311b_txval += sign * posNum(getInvoiceTaxable(inv));
        }
        hasEcoDetails = true;
        // Registered supplier's Section 9(5) supplies are reported in 3.1.1(b); ECO discharges tax.
        return;
      }

      if (Array.isArray(inv.lineItems) && inv.lineItems.length > 0) {
        inv.lineItems.forEach((item) => {
          const pref = String(item.taxPreference || item.taxType || item.itemType || '').toUpperCase();
          const itemTxval = sign * posNum(item.taxableAmount ?? item.amount ?? item.taxableValue ?? 0);

          if (!isEcoOperator95 && (pref === 'EXEMPT' || pref === 'NIL' || pref === 'NIL_RATED')) {
            sup31c_txval += itemTxval;
            return;
          }

          if (!isEcoOperator95 && (pref === 'NON_GST' || pref === 'NONGST' || pref === 'NON_GST_SUPPLY')) {
            sup31e_txval += itemTxval;
            return;
          }

          const itemIamt = sign * posNum(item.igstAmount ?? item.igst ?? 0);
          const itemCamt = sign * posNum(item.cgstAmount ?? item.cgst ?? 0);
          const itemSamt = sign * posNum(item.sgstAmount ?? item.sgst ?? 0);
          const itemCsamt = sign * posNum(item.cessAmount ?? item.cess ?? 0);

          if (isEcoOperator95) {
            eco311a_txval += itemTxval;
            eco311a_iamt += itemIamt;
            eco311a_camt += itemCamt;
            eco311a_samt += itemSamt;
            eco311a_csamt += itemCsamt;
            hasEcoDetails = true;
          } else {
            sup31a_txval += itemTxval;
            sup31a_iamt += itemIamt;
            sup31a_camt += itemCamt;
            sup31a_samt += itemSamt;
            sup31a_csamt += itemCsamt;
            invoiceTaxableTxval += itemTxval;
            invoiceTaxableIamt += itemIamt;
          }
        });
      } else {
        const txval = sign * posNum(getInvoiceTaxable(inv));
        const iamt = sign * posNum(getInvoiceIgst(inv));
        const camt = sign * posNum(getInvoiceCgst(inv));
        const samt = sign * posNum(getInvoiceSgst(inv));
        const csamt = sign * posNum(getInvoiceCess(inv));

        if (isEcoOperator95) {
          eco311a_txval += txval;
          eco311a_iamt += iamt;
          eco311a_camt += camt;
          eco311a_samt += samt;
          eco311a_csamt += csamt;
          hasEcoDetails = true;
        } else {
          sup31a_txval += txval;
          sup31a_iamt += iamt;
          sup31a_camt += camt;
          sup31a_samt += samt;
          sup31a_csamt += csamt;
          invoiceTaxableTxval = txval;
          invoiceTaxableIamt = iamt;
        }
      }

      // Table 3.2: Inter-state supplies to special categories (only valid domestic/97 POS)
      const pos = getPos(inv, supplierState);
      if (!pos || !INTER_STATE_CD_REGEX.test(pos)) return;

      if (invoiceTaxableTxval === 0 && invoiceTaxableIamt === 0) return;

      const customerClass = getCustomerClass(inv);
      const vals = {
        txval: invoiceTaxableTxval,
        iamt: invoiceTaxableIamt
      };

      if (customerClass === 'COMP') {
        addToInterMap(interStateComp, pos, vals);
      } else if (customerClass === 'UIN') {
        addToInterMap(interStateUin, pos, vals);
      } else if (customerClass === 'UNREG') {
        addToInterMap(interStateUnreg, pos, vals);
      }
      // Regular registered interstate B2B is reported in GSTR-1, not forced into 3.2 buckets.
    });

    // 2. Fetch Inward Purchase Bills (Eligible ITC & RCM)
    const bills = await Bill.find(
      buildBillFilter(workspaceId, normGstin, { startDate, endDate })
    ).lean();

    const activeBills = bills.filter(isFinalizedDoc);

    const itcAvail = {
      IMPG: emptyItcBucket(),
      IMPS: emptyItcBucket(),
      ISRC: emptyItcBucket(),
      ISD: emptyItcBucket(),
      OTH: emptyItcBucket()
    };

    const itcRev = {
      RUL: emptyItcBucket(),
      OTH: emptyItcBucket()
    };

    const itcInelg = {
      RUL: emptyItcBucket(),
      OTH: emptyItcBucket()
    };

    let sup31d_txval = 0;
    let sup31d_iamt = 0;
    let sup31d_camt = 0;
    let sup31d_samt = 0;
    let sup31d_csamt = 0;

    // Table 5 inward exempt / composition / nil / non-GST supplies
    const inward5 = {
      GST: { inter: 0, intra: 0 },
      NONGST: { inter: 0, intra: 0 }
    };

    activeBills.forEach((b) => {
      const sign = signOfBill(b);
      const vendorPos = getBillPos(b);
      const isInterVendor = Boolean(vendorPos && vendorPos !== supplierState);

      const txvalRaw = posNum(getBillTaxable(b));
      const iamtRaw = posNum(getBillIgst(b));
      const camtRaw = posNum(getBillCgst(b));
      const samtRaw = posNum(getBillSgst(b));
      const csamtRaw = posNum(getBillCess(b));

      const signedTxval = sign * txvalRaw;
      const signedIamt = sign * iamtRaw;
      const signedCamt = sign * camtRaw;
      const signedSamt = sign * samtRaw;
      const signedCsamt = sign * csamtRaw;

      const absVals = {
        iamt: iamtRaw,
        camt: camtRaw,
        samt: samtRaw,
        csamt: csamtRaw
      };

      // RCM liability is reported in Table 3.1(d). Credit notes reduce it.
      if (b.isReverseCharge) {
        sup31d_txval += signedTxval;
        sup31d_iamt += signedIamt;
        sup31d_camt += signedCamt;
        sup31d_samt += signedSamt;
        sup31d_csamt += signedCsamt;
      } else {
        const billTable5Ty = classifyBillTable5Type(b);
        if (billTable5Ty) {
          inward5[billTable5Ty][isInterVendor ? 'inter' : 'intra'] += signedTxval;
          return;
        }

        if (Array.isArray(b.lineItems) && b.lineItems.length > 0) {
          const itemTypes = b.lineItems.map((item) => classifyBillTable5Type(b, item));
          if (itemTypes.some(Boolean) && itemTypes.every(Boolean)) {
            b.lineItems.forEach((item, idx) => {
              const itemTy = itemTypes[idx];
              const itemTxval = sign * posNum(item.taxableAmount ?? item.taxableValue ?? 0);
              inward5[itemTy][isInterVendor ? 'inter' : 'intra'] += itemTxval;
            });
            return;
          }
        }
      }

      if (isReversalBill(b)) {
        const ty = isRuleBlockedBill(b) ? 'RUL' : 'OTH';
        addItc(itcRev, ty, absVals);
        return;
      }

      if (isIneligibleBill(b)) {
        const ty = isRuleBlockedBill(b) ? 'RUL' : 'OTH';

        if (sign < 0) {
          warnings.push(
            `Ineligible purchase credit note ignored for ITC ineligible bucket: ${b?.billNumber || b?._id || 'unknown'}.`
          );
          return;
        }

        addItc(itcInelg, ty, absVals);
        return;
      }

      // Eligible purchase credit note should reduce net ITC, but GSTN Table 4
      // generally expects positive ITC available and positive ITC reversed.
      if (sign < 0) {
        addItc(itcRev, 'OTH', absVals);
        warnings.push(
          `Purchase credit note ${b?.billNumber || b?._id || 'unknown'} was treated as ITC reversal instead of negative ITC available.`
        );
        return;
      }

      if (b.isReverseCharge) {
        addItc(itcAvail, 'ISRC', absVals);
        return;
      }

      addItc(itcAvail, getItcCategory(b), absVals);
    });

    // Table 5.1 Interest & Late fee containers (self-assessed or portal-sourced)
    const intrDetailsRaw = { iamt: 0, camt: 0, samt: 0, csamt: 0 };
    const ltfeeDetailsRaw = { camt: 0, samt: 0 };
    let hasLtfeeDetails = false;

    // Portal-direct filing: when local books are empty, fetch LIVE GST Portal RETSUM first
    // so filing always uses authoritative live portal figures rather than stale DB cache.
    if (activeInvoices.length === 0 && activeBills.length === 0) {
      let portalDoc = null;

      if (options.provider && options.gstToken) {
        try {
          const live = await options.provider.getGstr3bRetSum(normGstin, period, {
            username: options.username,
            token: options.gstToken,
            gstToken: options.gstToken
          });
          portalDoc = live?.data || live;
        } catch (liveErr) {
          // Non-fatal live fetch
        }
      }

      if (!portalDoc && !options.forceSync) {
        try {
          const ReturnModel = require('../models/Return');
          const { decrypt } = require('../utils/crypto');
          const cached = await ReturnModel.findOne({
            period,
            type: 'GSTR3B',
            $or: [
              ...(workspaceId ? [{ workspaceId }] : []),
              { gstin: normGstin }
            ]
          }).lean();

          if (cached?.dataEnc) {
            portalDoc = decrypt(cached.dataEnc, true);
          }
        } catch (cacheErr) {
          // Non-fatal cache lookup
        }
      }

      if (!portalDoc && options.body?.summary) {
        portalDoc = options.body;
      }

      if (portalDoc && !portalDoc.isNil && (portalDoc.sup_details || portalDoc.itc_elg || portalDoc.rows)) {
        const sup = portalDoc.sup_details;
        const itc = portalDoc.itc_elg;

        if (sup?.osup_det) {
          sup31a_txval = Number(sup.osup_det.txval || 0);
          sup31a_iamt = Number(sup.osup_det.iamt || 0);
          sup31a_camt = Number(sup.osup_det.camt || 0);
          sup31a_samt = Number(sup.osup_det.samt || 0);
          sup31a_csamt = Number(sup.osup_det.csamt || 0);
        }
        if (sup?.osup_zero) {
          sup31b_txval = Number(sup.osup_zero.txval || 0);
          sup31b_iamt = Number(sup.osup_zero.iamt || 0);
          sup31b_csamt = Number(sup.osup_zero.csamt || 0);
        }
        if (sup?.osup_nil_exmp) {
          sup31c_txval = Number(sup.osup_nil_exmp.txval || 0);
        }
        if (sup?.isup_rev) {
          sup31d_txval = Number(sup.isup_rev.txval || 0);
          sup31d_iamt = Number(sup.isup_rev.iamt || 0);
          sup31d_camt = Number(sup.isup_rev.camt || 0);
          sup31d_samt = Number(sup.isup_rev.samt || 0);
          sup31d_csamt = Number(sup.isup_rev.csamt || 0);
        }
        if (sup?.osup_nongst) {
          sup31e_txval = Number(sup.osup_nongst.txval || 0);
        }

        if (!sup && Array.isArray(portalDoc.rows)) {
          portalDoc.rows.forEach((r) => {
            const lbl = String(r?.label || '').toLowerCase();
            if (lbl.includes('3.1(a)') || lbl.includes('3.1 - outward')) {
              sup31a_txval += Number(r.taxable || 0);
              sup31a_iamt += Number(r.igst || 0);
              sup31a_camt += Number(r.cgst || 0);
              sup31a_samt += Number(r.sgst || 0);
              sup31a_csamt += Number(r.cess || 0);
            } else if (lbl.includes('3.1(b)')) {
              sup31b_txval += Number(r.taxable || 0);
              sup31b_iamt += Number(r.igst || 0);
              sup31b_csamt += Number(r.cess || 0);
            } else if (lbl.includes('3.1(c)')) {
              sup31c_txval += Number(r.nilValue || r.taxable || 0);
            } else if (lbl.includes('3.1(d)') || lbl.includes('reverse charge')) {
              sup31d_txval += Number(r.taxable || 0);
              sup31d_iamt += Number(r.igst || 0);
              sup31d_camt += Number(r.cgst || 0);
              sup31d_samt += Number(r.sgst || 0);
              sup31d_csamt += Number(r.cess || 0);
            } else if (lbl.includes('3.1(e)')) {
              sup31e_txval += Number(r.nilValue || r.taxable || 0);
            }
          });
        }

        if (itc?.itc_avl) {
          const avlList = Array.isArray(itc.itc_avl) ? itc.itc_avl : [itc.itc_avl];
          for (const item of avlList) {
            const ty = String(item?.ty || 'OTH').toUpperCase();
            if (itcAvail[ty]) {
              addItc(itcAvail, ty, {
                iamt: Number(item?.iamt || 0),
                camt: Number(item?.camt || 0),
                samt: Number(item?.samt || 0),
                csamt: Number(item?.csamt || 0)
              });
            }
          }
        } else if (portalDoc.grossItcTotals && typeof portalDoc.grossItcTotals === 'object') {
          addItc(itcAvail, 'OTH', {
            iamt: Number(portalDoc.grossItcTotals.igst || 0),
            camt: Number(portalDoc.grossItcTotals.cgst || 0),
            samt: Number(portalDoc.grossItcTotals.sgst || 0),
            csamt: Number(portalDoc.grossItcTotals.cess || 0)
          });
          if (portalDoc.reversedItcTotals && typeof portalDoc.reversedItcTotals === 'object') {
            addItc(itcRev, 'OTH', {
              iamt: Number(portalDoc.reversedItcTotals.igst || 0),
              camt: Number(portalDoc.reversedItcTotals.cgst || 0),
              samt: Number(portalDoc.reversedItcTotals.sgst || 0),
              csamt: Number(portalDoc.reversedItcTotals.cess || 0)
            });
          }
        } else if (Array.isArray(portalDoc.rows)) {
          portalDoc.rows.forEach((r) => {
            const lbl = String(r?.label || '').toLowerCase();
            if (lbl.startsWith('4') || lbl.includes('eligible itc')) {
              addItc(itcAvail, 'OTH', {
                iamt: Number(r.igst || 0),
                camt: Number(r.cgst || 0),
                samt: Number(r.sgst || 0),
                csamt: Number(r.cess || 0)
              });
            }
          });
        }

        if (itc?.itc_rev) {
          const revList = Array.isArray(itc.itc_rev) ? itc.itc_rev : [itc.itc_rev];
          for (const item of revList) {
            const ty = String(item?.ty || 'OTH').toUpperCase();
            const targetTy = ty === 'RUL' ? 'RUL' : 'OTH';
            addItc(itcRev, targetTy, {
              iamt: Number(item?.iamt || 0),
              camt: Number(item?.camt || 0),
              samt: Number(item?.samt || 0),
              csamt: Number(item?.csamt || 0)
            });
          }
        }

        if (itc?.itc_inelg) {
          const inelgList = Array.isArray(itc.itc_inelg) ? itc.itc_inelg : [itc.itc_inelg];
          for (const item of inelgList) {
            const ty = String(item?.ty || 'OTH').toUpperCase();
            const targetTy = ty === 'RUL' ? 'RUL' : 'OTH';
            addItc(itcInelg, targetTy, {
              iamt: Number(item?.iamt || 0),
              camt: Number(item?.camt || 0),
              samt: Number(item?.samt || 0),
              csamt: Number(item?.csamt || 0)
            });
          }
        }

        if (portalDoc.inter_sup) {
          if (Array.isArray(portalDoc.inter_sup.comp_details)) {
            portalDoc.inter_sup.comp_details.forEach((item) => interStateComp.set(item.pos, item));
          }
          if (Array.isArray(portalDoc.inter_sup.uin_details)) {
            portalDoc.inter_sup.uin_details.forEach((item) => interStateUin.set(item.pos, item));
          }
          if (Array.isArray(portalDoc.inter_sup.unreg_details)) {
            portalDoc.inter_sup.unreg_details.forEach((item) => interStateUnreg.set(item.pos, item));
          }
        }

        if (portalDoc.eco_dtls && typeof portalDoc.eco_dtls === 'object') {
          if (portalDoc.eco_dtls.eco_sup && typeof portalDoc.eco_dtls.eco_sup === 'object') {
            eco311a_txval += Number(portalDoc.eco_dtls.eco_sup.txval || 0);
            eco311a_iamt += Number(portalDoc.eco_dtls.eco_sup.iamt || 0);
            eco311a_camt += Number(portalDoc.eco_dtls.eco_sup.camt || 0);
            eco311a_samt += Number(portalDoc.eco_dtls.eco_sup.samt || 0);
            eco311a_csamt += Number(portalDoc.eco_dtls.eco_sup.csamt || 0);
            hasEcoDetails = true;
          }
          if (portalDoc.eco_dtls.eco_reg_sup && typeof portalDoc.eco_dtls.eco_reg_sup === 'object') {
            eco311b_txval += Number(portalDoc.eco_dtls.eco_reg_sup.txval || 0);
            hasEcoDetails = true;
          }
        }

        if (Array.isArray(portalDoc.inward_sup?.isup_details)) {
          for (const row of portalDoc.inward_sup.isup_details) {
            const ty = String(row?.ty || '').toUpperCase();
            if (ty === 'GST' || ty === 'NONGST') {
              inward5[ty].inter += Number(row?.inter || 0);
              inward5[ty].intra += Number(row?.intra || 0);
            }
          }
        }

        if (portalDoc.intr_ltfee && typeof portalDoc.intr_ltfee === 'object') {
          const pdIntr = portalDoc.intr_ltfee.intr_details;
          if (pdIntr && typeof pdIntr === 'object') {
            intrDetailsRaw.iamt = Number(pdIntr.iamt || 0);
            intrDetailsRaw.camt = Number(pdIntr.camt || 0);
            intrDetailsRaw.samt = Number(pdIntr.samt || 0);
            intrDetailsRaw.csamt = Number(pdIntr.csamt || 0);
          }
          const pdLtfee = portalDoc.intr_ltfee.ltfee_details;
          if (pdLtfee && typeof pdLtfee === 'object') {
            ltfeeDetailsRaw.camt = Number(pdLtfee.camt || 0);
            ltfeeDetailsRaw.samt = Number(pdLtfee.samt || 0);
            if (ltfeeDetailsRaw.camt > 0 || ltfeeDetailsRaw.samt > 0) {
              hasLtfeeDetails = true;
            }
          }
        }

        warnings.push('Prepared GSTR-3B payload using active portal return data because local invoice/bill records were empty.');
      }
    }

    // Apply explicit Table 3.1.1 / Table 5 / Table 5.1 inputs if caller provided them
    const explicitEco = options.ecoDtls || options.body?.eco_dtls;
    if (explicitEco && typeof explicitEco === 'object' && !Array.isArray(explicitEco)) {
      if (explicitEco.eco_sup && typeof explicitEco.eco_sup === 'object') {
        eco311a_txval = Number(explicitEco.eco_sup.txval ?? eco311a_txval);
        eco311a_iamt = Number(explicitEco.eco_sup.iamt ?? eco311a_iamt);
        eco311a_camt = Number(explicitEco.eco_sup.camt ?? eco311a_camt);
        eco311a_samt = Number(explicitEco.eco_sup.samt ?? eco311a_samt);
        eco311a_csamt = Number(explicitEco.eco_sup.csamt ?? eco311a_csamt);
        hasEcoDetails = true;
      }
      if (explicitEco.eco_reg_sup && typeof explicitEco.eco_reg_sup === 'object') {
        eco311b_txval = Number(explicitEco.eco_reg_sup.txval ?? eco311b_txval);
        hasEcoDetails = true;
      }
    }

    const explicitInwardSup = options.inwardSup || options.body?.inward_sup;
    if (Array.isArray(explicitInwardSup?.isup_details)) {
      inward5.GST = { inter: 0, intra: 0 };
      inward5.NONGST = { inter: 0, intra: 0 };
      for (const row of explicitInwardSup.isup_details) {
        const ty = String(row?.ty || '').toUpperCase();
        if (ty === 'GST' || ty === 'NONGST') {
          inward5[ty].inter += Number(row?.inter || 0);
          inward5[ty].intra += Number(row?.intra || 0);
        }
      }
    }

    const explicitIntrLtfee = options.intrLtfee || options.body?.intr_ltfee;
    const explicitIntr = options.interestDetails || explicitIntrLtfee?.intr_details;
    if (explicitIntr && typeof explicitIntr === 'object') {
      intrDetailsRaw.iamt = Number(explicitIntr.iamt ?? intrDetailsRaw.iamt);
      intrDetailsRaw.camt = Number(explicitIntr.camt ?? intrDetailsRaw.camt);
      intrDetailsRaw.samt = Number(explicitIntr.samt ?? intrDetailsRaw.samt);
      intrDetailsRaw.csamt = Number(explicitIntr.csamt ?? intrDetailsRaw.csamt);
    }
    const explicitLtfee = options.lateFeeDetails || explicitIntrLtfee?.ltfee_details;
    if (explicitLtfee && typeof explicitLtfee === 'object') {
      ltfeeDetailsRaw.camt = Number(explicitLtfee.camt ?? ltfeeDetailsRaw.camt);
      ltfeeDetailsRaw.samt = Number(explicitLtfee.samt ?? ltfeeDetailsRaw.samt);
      hasLtfeeDetails = true;
    }

    // Validate / normalize outward buckets
    sup31a_txval = money(sup31a_txval, 'Table 3.1(a) taxable value', { warnings });
    sup31a_iamt = money(sup31a_iamt, 'Table 3.1(a) IGST', { warnings });
    sup31a_camt = money(sup31a_camt, 'Table 3.1(a) CGST', { warnings });
    sup31a_samt = money(sup31a_samt, 'Table 3.1(a) SGST', { warnings });
    sup31a_csamt = money(sup31a_csamt, 'Table 3.1(a) Cess', { warnings });

    sup31b_txval = money(sup31b_txval, 'Table 3.1(b) taxable value', { warnings });
    sup31b_iamt = money(sup31b_iamt, 'Table 3.1(b) IGST', { warnings });
    sup31b_csamt = money(sup31b_csamt, 'Table 3.1(b) Cess', { warnings });

    sup31c_txval = money(sup31c_txval, 'Table 3.1(c) nil/exempt value', { warnings });
    sup31e_txval = money(sup31e_txval, 'Table 3.1(e) non-GST value', { warnings });

    sup31d_txval = money(sup31d_txval, 'Table 3.1(d) RCM taxable value', { warnings });
    sup31d_iamt = money(sup31d_iamt, 'Table 3.1(d) RCM IGST', { warnings });
    sup31d_camt = money(sup31d_camt, 'Table 3.1(d) RCM CGST', { warnings });
    sup31d_samt = money(sup31d_samt, 'Table 3.1(d) RCM SGST', { warnings });
    sup31d_csamt = money(sup31d_csamt, 'Table 3.1(d) RCM Cess', { warnings });

    eco311a_txval = money(eco311a_txval, 'Table 3.1.1(a) ECO u/s 9(5) taxable value', { warnings });
    eco311a_iamt = money(eco311a_iamt, 'Table 3.1.1(a) ECO u/s 9(5) IGST', { warnings });
    eco311a_camt = money(eco311a_camt, 'Table 3.1.1(a) ECO u/s 9(5) CGST', { warnings });
    eco311a_samt = money(eco311a_samt, 'Table 3.1.1(a) ECO u/s 9(5) SGST', { warnings });
    eco311a_csamt = money(eco311a_csamt, 'Table 3.1.1(a) ECO u/s 9(5) Cess', { warnings });
    eco311b_txval = money(eco311b_txval, 'Table 3.1.1(b) supplier through ECO taxable value', { warnings });

    const inward5Norm = {
      GST: {
        inter: money(inward5.GST.inter, 'Table 5 GST inward inter-state', { allowNegative: false, clampNegative: true, warnings }),
        intra: money(inward5.GST.intra, 'Table 5 GST inward intra-state', { allowNegative: false, clampNegative: true, warnings })
      },
      NONGST: {
        inter: money(inward5.NONGST.inter, 'Table 5 Non-GST inward inter-state', { allowNegative: false, clampNegative: true, warnings }),
        intra: money(inward5.NONGST.intra, 'Table 5 Non-GST inward intra-state', { allowNegative: false, clampNegative: true, warnings })
      }
    };
    const isupDetails = [];
    if (inward5Norm.GST.inter > 0 || inward5Norm.GST.intra > 0 || inward5Norm.NONGST.inter > 0 || inward5Norm.NONGST.intra > 0) {
      isupDetails.push({ ty: 'GST', inter: inward5Norm.GST.inter, intra: inward5Norm.GST.intra });
      isupDetails.push({ ty: 'NONGST', inter: inward5Norm.NONGST.inter, intra: inward5Norm.NONGST.intra });
    }

    const intrDetails = {
      iamt: money(intrDetailsRaw.iamt, 'Table 5.1 IGST interest', { allowNegative: false, warnings }),
      camt: money(intrDetailsRaw.camt, 'Table 5.1 CGST interest', { allowNegative: false, warnings }),
      samt: money(intrDetailsRaw.samt, 'Table 5.1 SGST interest', { allowNegative: false, warnings }),
      csamt: money(intrDetailsRaw.csamt, 'Table 5.1 Cess interest', { allowNegative: false, warnings })
    };
    const ltfeeDetails = {
      camt: money(ltfeeDetailsRaw.camt, 'Table 5.1 CGST late fee', { allowNegative: false, warnings }),
      samt: money(ltfeeDetailsRaw.samt, 'Table 5.1 SGST late fee', { allowNegative: false, warnings })
    };

    // Normalize ITC buckets. Negative buckets are clamped to 0 by default.
    const itcAvailNorm = {
      IMPG: normalizeItcBucket(itcAvail.IMPG, 'ITC available IMPG', warnings),
      IMPS: normalizeItcBucket(itcAvail.IMPS, 'ITC available IMPS', warnings),
      ISRC: normalizeItcBucket(itcAvail.ISRC, 'ITC available ISRC', warnings),
      ISD: normalizeItcBucket(itcAvail.ISD, 'ITC available ISD', warnings),
      OTH: normalizeItcBucket(itcAvail.OTH, 'ITC available OTH', warnings)
    };

    const itcRevNorm = {
      RUL: normalizeItcBucket(itcRev.RUL, 'ITC reversed RUL', warnings),
      OTH: normalizeItcBucket(itcRev.OTH, 'ITC reversed OTH', warnings)
    };

    const itcInelgNorm = {
      RUL: normalizeItcBucket(itcInelg.RUL, 'ITC ineligible RUL', warnings),
      OTH: normalizeItcBucket(itcInelg.OTH, 'ITC ineligible OTH', warnings)
    };

    // Gross available ITC
    const grossItcIgst = round2(
      itcAvailNorm.IMPG.iamt +
      itcAvailNorm.IMPS.iamt +
      itcAvailNorm.ISRC.iamt +
      itcAvailNorm.ISD.iamt +
      itcAvailNorm.OTH.iamt
    );

    const grossItcCgst = round2(
      itcAvailNorm.IMPG.camt +
      itcAvailNorm.IMPS.camt +
      itcAvailNorm.ISRC.camt +
      itcAvailNorm.ISD.camt +
      itcAvailNorm.OTH.camt
    );

    const grossItcSgst = round2(
      itcAvailNorm.IMPG.samt +
      itcAvailNorm.IMPS.samt +
      itcAvailNorm.ISRC.samt +
      itcAvailNorm.ISD.samt +
      itcAvailNorm.OTH.samt
    );

    const grossItcCess = round2(
      itcAvailNorm.IMPG.csamt +
      itcAvailNorm.IMPS.csamt +
      itcAvailNorm.ISRC.csamt +
      itcAvailNorm.ISD.csamt +
      itcAvailNorm.OTH.csamt
    );

    // Reversed ITC
    const reversedItcIgst = round2(itcRevNorm.RUL.iamt + itcRevNorm.OTH.iamt);
    const reversedItcCgst = round2(itcRevNorm.RUL.camt + itcRevNorm.OTH.camt);
    const reversedItcSgst = round2(itcRevNorm.RUL.samt + itcRevNorm.OTH.samt);
    const reversedItcCess = round2(itcRevNorm.RUL.csamt + itcRevNorm.OTH.csamt);

    // Net ITC available = gross available - reversed, floored at 0.
    const netItcRaw = {
      iamt: round2(grossItcIgst - reversedItcIgst),
      camt: round2(grossItcCgst - reversedItcCgst),
      samt: round2(grossItcSgst - reversedItcSgst),
      csamt: round2(grossItcCess - reversedItcCess)
    };

    const netItc = clampItcBucketNegative(netItcRaw, 'Net ITC', warnings);

    const totalItcIgst = netItc.iamt;
    const totalItcCgst = netItc.camt;
    const totalItcSgst = netItc.samt;
    const totalItcCess = netItc.csamt;

    // Outward Liability (Table 3.1a + Table 3.1b) — can be offset by ITC
    const outwardLiabIgst = nonNegative(sup31a_iamt + sup31b_iamt);
    const outwardLiabCgst = nonNegative(sup31a_camt);
    const outwardLiabSgst = nonNegative(sup31a_samt);
    const outwardLiabCess = nonNegative(sup31a_csamt + sup31b_csamt);

    // RCM Liability (Table 3.1d) & ECO 9(5) Operator Liability (Table 3.1.1a) — 100% Cash under Section 49(4)
    const rcmLiabIgst = nonNegative(sup31d_iamt);
    const rcmLiabCgst = nonNegative(sup31d_camt);
    const rcmLiabSgst = nonNegative(sup31d_samt);
    const rcmLiabCess = nonNegative(sup31d_csamt);

    const ecoLiabIgst = nonNegative(eco311a_iamt);
    const ecoLiabCgst = nonNegative(eco311a_camt);
    const ecoLiabSgst = nonNegative(eco311a_samt);
    const ecoLiabCess = nonNegative(eco311a_csamt);

    const cashOnlyLiabIgst = round2(rcmLiabIgst + ecoLiabIgst);
    const cashOnlyLiabCgst = round2(rcmLiabCgst + ecoLiabCgst);
    const cashOnlyLiabSgst = round2(rcmLiabSgst + ecoLiabSgst);
    const cashOnlyLiabCess = round2(rcmLiabCess + ecoLiabCess);

    // 3. Statutory Electronic Credit Ledger Opening Balance (PMT-02) & Table 4 ITC Pool
    const rawLedger = options.cashLedger || options.creditLedger || options.body?.cashLedger || options.body?.creditLedger;
    const parsedLedger = extractCashLedgerBalances(rawLedger);
    const openingItcIgst = parsedLedger.itc.igst;
    const openingItcCgst = parsedLedger.itc.cgst;
    const openingItcSgst = parsedLedger.itc.sgst;
    const openingItcCess = parsedLedger.itc.cess;

    // Total available ITC under Section 49(5) = PMT-02 opening balance + Current Period Table 4 Net ITC
    const totalAvailItcIgst = round2(openingItcIgst + totalItcIgst);
    const totalAvailItcCgst = round2(openingItcCgst + totalItcCgst);
    const totalAvailItcSgst = round2(openingItcSgst + totalItcSgst);
    const totalAvailItcCess = round2(openingItcCess + totalItcCess);

    const blockedItc = parsedLedger.blockedItc;
    const blockedItcTotal = round2(
      blockedItc.igst + blockedItc.cgst + blockedItc.sgst + blockedItc.cess
    );

    const availableItcPool = {
      igst: totalAvailItcIgst,
      cgst: totalAvailItcCgst,
      sgst: totalAvailItcSgst,
      cess: totalAvailItcCess
    };

    const usableItcPool = {
      igst: Math.max(0, round2(totalAvailItcIgst - blockedItc.igst)),
      cgst: Math.max(0, round2(totalAvailItcCgst - blockedItc.cgst)),
      sgst: Math.max(0, round2(totalAvailItcSgst - blockedItc.sgst)),
      cess: Math.max(0, round2(totalAvailItcCess - blockedItc.cess))
    };

    if (blockedItcTotal > 0) {
      warnings.push(
        `Rule 86A blocked ITC (₹${blockedItcTotal.toFixed(2)}) excluded from Rule 88A offset utilization.`
      );
    }

    // 4. Statutory ITC Cross-Utilization Order under CGST Rule 88A
    // Note: ITC only offsets Outward Liability (Ledger 30002). It NEVER touches RCM (Ledger 30003).
    const {
      igstForIgst,
      igstForCgst,
      igstForSgst,
      cgstForCgst,
      sgstForSgst,
      cgstForIgst,
      sgstForIgst,
      cessForCess,
      remItcIgst,
      remItcCgst,
      remItcSgst,
      remItcCess,
      netCashOutwardIgst,
      netCashOutwardCgst,
      netCashOutwardSgst,
      netCashOutwardCess
    } = computeRule88aOffsetAllocation({
      outwardLiab: {
        igst: outwardLiabIgst,
        cgst: outwardLiabCgst,
        sgst: outwardLiabSgst,
        cess: outwardLiabCess
      },
      rcmLiab: {
        igst: cashOnlyLiabIgst,
        cgst: cashOnlyLiabCgst,
        sgst: cashOnlyLiabSgst,
        cess: cashOnlyLiabCess
      },
      availableItc: usableItcPool
    });

    const hasExplicitIntrOrFee =
      intrDetails.iamt > 0 ||
      intrDetails.camt > 0 ||
      intrDetails.samt > 0 ||
      intrDetails.csamt > 0 ||
      ltfeeDetails.camt > 0 ||
      ltfeeDetails.samt > 0;

    const totalNetCashPayable = round2(
      netCashOutwardIgst +
      netCashOutwardCgst +
      netCashOutwardSgst +
      netCashOutwardCess +
      cashOnlyLiabIgst +
      cashOnlyLiabCgst +
      cashOnlyLiabSgst +
      cashOnlyLiabCess +
      intrDetails.iamt +
      intrDetails.camt +
      intrDetails.samt +
      intrDetails.csamt +
      ltfeeDetails.camt +
      ltfeeDetails.samt
    );

    const hasOutwardActivity =
      activeInvoices.length > 0 ||
      sup31a_txval > 0 ||
      sup31b_txval > 0 ||
      sup31c_txval > 0 ||
      sup31e_txval > 0 ||
      eco311a_txval > 0 ||
      eco311b_txval > 0 ||
      hasEcoDetails;
    const hasInwardActivity =
      activeBills.length > 0 ||
      sup31d_txval > 0 ||
      isupDetails.length > 0;

    const hasOutwardLiability =
      outwardLiabIgst > 0 ||
      outwardLiabCgst > 0 ||
      outwardLiabSgst > 0 ||
      outwardLiabCess > 0;

    const hasRcmLiability =
      rcmLiabIgst > 0 ||
      rcmLiabCgst > 0 ||
      rcmLiabSgst > 0 ||
      rcmLiabCess > 0;

    const hasCashOnly30003Liability =
      cashOnlyLiabIgst > 0 ||
      cashOnlyLiabCgst > 0 ||
      cashOnlyLiabSgst > 0 ||
      cashOnlyLiabCess > 0;

    const isNilReturn =
      !hasOutwardActivity &&
      !hasInwardActivity &&
      !hasOutwardLiability &&
      !hasCashOnly30003Liability &&
      !hasExplicitIntrOrFee &&
      grossItcIgst === 0 &&
      grossItcCgst === 0 &&
      grossItcSgst === 0 &&
      grossItcCess === 0 &&
      reversedItcIgst === 0 &&
      reversedItcCgst === 0 &&
      reversedItcSgst === 0 &&
      reversedItcCess === 0 &&
      itcInelgNorm.RUL.iamt === 0 &&
      itcInelgNorm.RUL.camt === 0 &&
      itcInelgNorm.RUL.samt === 0 &&
      itcInelgNorm.RUL.csamt === 0 &&
      itcInelgNorm.OTH.iamt === 0 &&
      itcInelgNorm.OTH.camt === 0 &&
      itcInelgNorm.OTH.samt === 0 &&
      itcInelgNorm.OTH.csamt === 0;

    const summary = {
      outwardTaxable: fmt(sup31a_txval + sup31b_txval),
      outwardTax: fmt(outwardLiabIgst + outwardLiabCgst + outwardLiabSgst + outwardLiabCess),
      salesIgst: fmt(outwardLiabIgst),
      salesCgst: fmt(outwardLiabCgst),
      salesSgst: fmt(outwardLiabSgst),
      salesCess: fmt(outwardLiabCess),

      rcmTaxable: fmt(sup31d_txval),
      rcmLiability: fmt(rcmLiabIgst + rcmLiabCgst + rcmLiabSgst + rcmLiabCess),
      rcmIgst: fmt(rcmLiabIgst),
      rcmCgst: fmt(rcmLiabCgst),
      rcmSgst: fmt(rcmLiabSgst),
      rcmCess: fmt(rcmLiabCess),

      ecoTaxable: fmt(eco311a_txval + eco311b_txval),
      ecoTax: fmt(ecoLiabIgst + ecoLiabCgst + ecoLiabSgst + ecoLiabCess),
      inwardExemptTaxable: fmt(
        inward5Norm.GST.inter + inward5Norm.GST.intra +
        inward5Norm.NONGST.inter + inward5Norm.NONGST.intra
      ),
      totalInterest: fmt(intrDetails.iamt + intrDetails.camt + intrDetails.samt + intrDetails.csamt),
      totalLateFee: fmt(ltfeeDetails.camt + ltfeeDetails.samt),

      grossItc: fmt(grossItcIgst + grossItcCgst + grossItcSgst + grossItcCess),
      itcReversal: fmt(reversedItcIgst + reversedItcCgst + reversedItcSgst + reversedItcCess),
      itcIneligible: fmt(
        itcInelgNorm.RUL.iamt + itcInelgNorm.RUL.camt + itcInelgNorm.RUL.samt + itcInelgNorm.RUL.csamt +
        itcInelgNorm.OTH.iamt + itcInelgNorm.OTH.camt + itcInelgNorm.OTH.samt + itcInelgNorm.OTH.csamt
      ),

      eligibleItc: fmt(totalItcIgst + totalItcCgst + totalItcSgst + totalItcCess),
      itcIgst: fmt(totalItcIgst),
      itcCgst: fmt(totalItcCgst),
      itcSgst: fmt(totalItcSgst),
      itcCess: fmt(totalItcCess),

      openingItc: fmt(openingItcIgst + openingItcCgst + openingItcSgst + openingItcCess),
      openingItcIgst: fmt(openingItcIgst),
      openingItcCgst: fmt(openingItcCgst),
      openingItcSgst: fmt(openingItcSgst),
      openingItcCess: fmt(openingItcCess),

      totalAvailableItc: fmt(totalAvailItcIgst + totalAvailItcCgst + totalAvailItcSgst + totalAvailItcCess),
      surplusItc: fmt(remItcIgst + remItcCgst + remItcSgst + remItcCess),

      netCashPayable: fmt(totalNetCashPayable),
      netCashOutward: fmt(netCashOutwardIgst + netCashOutwardCgst + netCashOutwardSgst + netCashOutwardCess),
      netCashRcm: fmt(rcmLiabIgst + rcmLiabCgst + rcmLiabSgst + rcmLiabCess),
      netCashEco: fmt(ecoLiabIgst + ecoLiabCgst + ecoLiabSgst + ecoLiabCess),

      invoicesCount: activeInvoices.length,
      billsCount: activeBills.length,
      isNil: isNilReturn
    };

    warnings.push('Interest, late fee, cash ledger balance, and past ITC reversals are not verified from external ledgers in this service.');
    warnings.push('RCM ITC is assumed claimable only after RCM cash liability is paid. Verify cash ledger before filing.');

    if (ALLOW_NEGATIVE_3B_VALUES) {
      warnings.push('GST_3B_ALLOW_NEGATIVE_VALUES=true is enabled. Negative GSTR-3B summary values will be sent if present.');
    }

    if (isNilReturn) {
      return {
        isNil: true,
        payload: null,
        offsetPayload: null,
        summary,
        warnings
      };
    }

    // 4. Official GSTN GSTR-3B JSON structure
    const payload = {
      gstin: normGstin,
      ret_period: period,
      sup_details: {
        osup_det: {
          txval: sup31a_txval,
          iamt: sup31a_iamt,
          camt: sup31a_camt,
          samt: sup31a_samt,
          csamt: sup31a_csamt
        },
        osup_zero: {
          txval: sup31b_txval,
          iamt: sup31b_iamt,
          csamt: sup31b_csamt
        },
        osup_nil_exmp: {
          txval: sup31c_txval
        },
        isup_rev: {
          txval: sup31d_txval,
          iamt: sup31d_iamt,
          camt: sup31d_camt,
          samt: sup31d_samt,
          csamt: sup31d_csamt
        },
        osup_nongst: {
          txval: sup31e_txval
        }
      },
      inter_sup: {
        comp_details: interMapToArray(interStateComp, warnings),
        uin_details: interMapToArray(interStateUin, warnings),
        unreg_details: interMapToArray(interStateUnreg, warnings)
      },
      ...(hasEcoDetails
        ? {
          eco_dtls: {
            eco_sup: {
              txval: eco311a_txval,
              iamt: eco311a_iamt,
              camt: eco311a_camt,
              samt: eco311a_samt,
              csamt: eco311a_csamt
            },
            eco_reg_sup: {
              txval: eco311b_txval
            }
          }
        }
        : {}),
      itc_elg: {
        itc_avl: [
          {
            ty: 'IMPG',
            iamt: itcAvailNorm.IMPG.iamt,
            camt: itcAvailNorm.IMPG.camt,
            samt: itcAvailNorm.IMPG.samt,
            csamt: itcAvailNorm.IMPG.csamt
          },
          {
            ty: 'IMPS',
            iamt: itcAvailNorm.IMPS.iamt,
            camt: itcAvailNorm.IMPS.camt,
            samt: itcAvailNorm.IMPS.samt,
            csamt: itcAvailNorm.IMPS.csamt
          },
          {
            ty: 'ISRC',
            iamt: itcAvailNorm.ISRC.iamt,
            camt: itcAvailNorm.ISRC.camt,
            samt: itcAvailNorm.ISRC.samt,
            csamt: itcAvailNorm.ISRC.csamt
          },
          {
            ty: 'ISD',
            iamt: itcAvailNorm.ISD.iamt,
            camt: itcAvailNorm.ISD.camt,
            samt: itcAvailNorm.ISD.samt,
            csamt: itcAvailNorm.ISD.csamt
          },
          {
            ty: 'OTH',
            iamt: itcAvailNorm.OTH.iamt,
            camt: itcAvailNorm.OTH.camt,
            samt: itcAvailNorm.OTH.samt,
            csamt: itcAvailNorm.OTH.csamt
          }
        ],
        itc_rev: [
          {
            ty: 'RUL',
            iamt: itcRevNorm.RUL.iamt,
            camt: itcRevNorm.RUL.camt,
            samt: itcRevNorm.RUL.samt,
            csamt: itcRevNorm.RUL.csamt
          },
          {
            ty: 'OTH',
            iamt: itcRevNorm.OTH.iamt,
            camt: itcRevNorm.OTH.camt,
            samt: itcRevNorm.OTH.samt,
            csamt: itcRevNorm.OTH.csamt
          }
        ],
        itc_net: {
          iamt: netItc.iamt,
          camt: netItc.camt,
          samt: netItc.samt,
          csamt: netItc.csamt
        },
        itc_inelg: [
          {
            ty: 'RUL',
            iamt: itcInelgNorm.RUL.iamt,
            camt: itcInelgNorm.RUL.camt,
            samt: itcInelgNorm.RUL.samt,
            csamt: itcInelgNorm.RUL.csamt
          },
          {
            ty: 'OTH',
            iamt: itcInelgNorm.OTH.iamt,
            camt: itcInelgNorm.OTH.camt,
            samt: itcInelgNorm.OTH.samt,
            csamt: itcInelgNorm.OTH.csamt
          }
        ]
      },
      inward_sup: {
        isup_details: isupDetails
      },
      intr_ltfee: {
        intr_details: intrDetails,
        ...(hasLtfeeDetails ? { ltfee_details: ltfeeDetails } : {})
      }
    };

    // Note: RETSAVE intentionally omits `tx_pmt`. In official GSTN GSTR-3B schema,
    // `tx_pmt` is an object computed/maintained by GSTN (with portal-assigned `liab_ldg_id`)
    // returned via RETSUM and settled separately via RETOFFSET (`offsetPayload`).
    // Sending a synthetic array/nettaxpay shape in RETSAVE violates schema and breaks VALID (GSTN-EXEC2003).

    // 5. Official GSTN GSTR-3B RETOFFSET structure
    const pdcash = [];

    const hasOutwardCash =
      netCashOutwardIgst > 0 ||
      netCashOutwardCgst > 0 ||
      netCashOutwardSgst > 0 ||
      netCashOutwardCess > 0 ||
      hasExplicitIntrOrFee;

    if (hasOutwardCash) {
      pdcash.push({
        liab_ldg_id: 0,
        trans_typ: 30002,
        ipd: fmt(netCashOutwardIgst),
        cpd: fmt(netCashOutwardCgst),
        spd: fmt(netCashOutwardSgst),
        cspd: fmt(netCashOutwardCess),
        i_intrpd: intrDetails.iamt,
        c_intrpd: intrDetails.camt,
        s_intrpd: intrDetails.samt,
        cs_intrpd: intrDetails.csamt,
        c_lfeepd: ltfeeDetails.camt,
        s_lfeepd: ltfeeDetails.samt
      });
    }

    const hasRcmOrEcoCash =
      cashOnlyLiabIgst > 0 ||
      cashOnlyLiabCgst > 0 ||
      cashOnlyLiabSgst > 0 ||
      cashOnlyLiabCess > 0;

    if (hasRcmOrEcoCash) {
      pdcash.push({
        liab_ldg_id: 0,
        trans_typ: 30003,
        ipd: fmt(cashOnlyLiabIgst),
        cpd: fmt(cashOnlyLiabCgst),
        spd: fmt(cashOnlyLiabSgst),
        cspd: fmt(cashOnlyLiabCess),
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      });
    }

    const hasItcUtilization =
      igstForIgst > 0 ||
      igstForCgst > 0 ||
      igstForSgst > 0 ||
      cgstForCgst > 0 ||
      cgstForIgst > 0 ||
      sgstForSgst > 0 ||
      sgstForIgst > 0 ||
      cessForCess > 0;

    const pditc = {
      liab_ldg_id: 0,
      trans_typ: 30002,
      i_pdi: fmt(igstForIgst),
      i_pdc: fmt(cgstForIgst),
      i_pds: fmt(sgstForIgst),
      c_pdi: fmt(igstForCgst),
      c_pdc: fmt(cgstForCgst),
      s_pdi: fmt(igstForSgst),
      s_pds: fmt(sgstForSgst),
      cs_pdcs: fmt(cessForCess)
    };

    const effectivePdcash = pdcash.length ? pdcash : [
      {
        liab_ldg_id: 0,
        trans_typ: 30002,
        ipd: 0,
        cpd: 0,
        spd: 0,
        cspd: 0,
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      }
    ];

    if (hasCashOnly30003Liability && !effectivePdcash.some(r => r.trans_typ === 30003)) {
      effectivePdcash.push({
        liab_ldg_id: 0,
        trans_typ: 30003,
        ipd: 0,
        cpd: 0,
        spd: 0,
        cspd: 0,
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      });
    }

    const nettaxpay = [];

    if (hasCashOnly30003Liability) {
      nettaxpay.push({
        trans_typ: 30003,
        trans_desc: 'Reverse charge',
        liab_ldg_id: 0,
        igst: { tx: fmt(cashOnlyLiabIgst), intr: 0 },
        cgst: { tx: fmt(cashOnlyLiabCgst), intr: 0, fee: 0 },
        sgst: { tx: fmt(cashOnlyLiabSgst), intr: 0, fee: 0 },
        cess: { tx: fmt(cashOnlyLiabCess), intr: 0 }
      });
    }

    const includeOutward30002 =
      hasOutwardActivity || hasOutwardLiability || hasItcUtilization || hasExplicitIntrOrFee;

    if (includeOutward30002) {
      nettaxpay.push({
        trans_typ: 30002,
        trans_desc: 'Other than reverse charge',
        liab_ldg_id: 0,
        igst: { tx: fmt(outwardLiabIgst), intr: intrDetails.iamt },
        cgst: { tx: fmt(outwardLiabCgst), intr: intrDetails.camt, fee: ltfeeDetails.camt },
        sgst: { tx: fmt(outwardLiabSgst), intr: intrDetails.samt, fee: ltfeeDetails.samt },
        cess: { tx: fmt(outwardLiabCess), intr: intrDetails.csamt }
      });
    }

    const isPureRcmOnly = hasCashOnly30003Liability && !includeOutward30002;
    const offsetPayload = {
      pdcash: effectivePdcash,
      ...(isPureRcmOnly ? {} : { pditc }),
      ...(nettaxpay.length > 0 ? { nettaxpay } : {}),
      pdnls: []
    };

    // Validate before returning. Controller hashes this payload, so it must be stable.
    validateGstr3bPayload(payload);

    if (offsetPayload) {
      validateGstr3bOffsetPayload(offsetPayload, { requirePositiveAmounts: false });
      validatePreOffsetSufficiency({ offsetPayload, availableItc: availableItcPool, blockedItc });
    }

    return {
      isNil: false,
      payload,
      offsetPayload,
      summary,
      warnings,
      availableItcPool,
      blockedItc
    };
  }

  static async savePayload(workspaceId, gstin, period, options = {}) {
    if (!workspaceId) throw ApiError.validationError('Active workspaceId is required to save GSTR-3B.');

    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const isLive = isLiveFilingEnabled();

    if (!isLive) {
      const prepared = await this.preparePayload(workspaceId, normGstin, period, options);

      if (prepared.isNil) {
        await writeAudit({
          workspaceId,
          memberId: options.memberId || null,
          action: 'GSTR3B_NIL_SAVE_SKIPPED',
          details: {
            gstin: normGstin,
            period,
            summary: prepared.summary
          },
          status: 'SUCCESS'
        });

        return {
          success: true,
          nil: true,
          saved: false,
          message: 'Nil GSTR-3B does not require regular RETSAVE through this service. Use NilReturnService for portal-confirmed nil filing.',
          summary: prepared.summary,
          warnings: prepared.warnings
        };
      }

      await writeAudit({
        workspaceId,
        memberId: options.memberId || null,
        action: 'GSTR3B_SAVE_DRY_RUN',
        details: {
          gstin: normGstin,
          period,
          ref_id: 'DRY-RUN',
          summary: prepared.summary
        },
        status: 'SUCCESS'
      });

      return {
        success: true,
        dryRun: true,
        message: 'GSTR-3B payload prepared in dry-run mode. Live portal upload is disabled outside production.',
        summary: prepared.summary,
        payload: prepared.payload,
        offsetPayload: prepared.offsetPayload,
        warnings: prepared.warnings
      };
    }

    const FinaggService = require('./finagg.service');
    const provider = options.provider || FinaggService.getProvider();

    if (!provider || typeof provider.saveGstr3b !== 'function') {
      throw ApiError.providerError('Active GST provider does not support GSTR-3B RETSAVE.', 502);
    }

    const providerOpts = {
      gstin: normGstin,
      period,
      username: options.username,
      token: options.gstToken || options.token,
      gstToken: options.gstToken || options.token
    };

    // Guard: do not overwrite an already-offset or filed return on GST portal via RETSAVE.
    if (typeof provider.getGstr3bRetSum === 'function') {
      let liveRetSum = null;
      try {
        liveRetSum = await provider.getGstr3bRetSum(normGstin, period, providerOpts);
      } catch {
        liveRetSum = null;
      }

      if (liveRetSum) {
        const portalState = inspectPortalRetSumOffsetState(liveRetSum);
        if (portalState.isFiled) {
          throw ApiError.validationError('GSTR-3B for this period is already filed on the GST portal.');
        }

        if (portalState.isOffset) {
          return {
            success: true,
            alreadyOffset: true,
            saved: false,
            ref_id: 'PORTAL-ALREADY-OFFSET',
            reference_id: 'PORTAL-ALREADY-OFFSET',
            message: 'GSTR-3B liability is already offset on the GST portal. Skipping RETSAVE to preserve existing portal offset.'
          };
        }
      }
    }

    let resolvedCashLedger = options.cashLedger || options.creditLedger || null;
    if (!resolvedCashLedger && typeof provider.getCashItcBalance === 'function') {
      try {
        const ledgerRes = await provider.getCashItcBalance(normGstin, period, providerOpts);
        resolvedCashLedger = ledgerRes?.data || ledgerRes || null;
      } catch {
        resolvedCashLedger = null;
      }
    }

    const prepared = await this.preparePayload(workspaceId, normGstin, period, {
      ...options,
      provider,
      cashLedger: resolvedCashLedger
    });

    if (prepared.isNil) {
      await writeAudit({
        workspaceId,
        memberId: options.memberId || null,
        action: 'GSTR3B_NIL_SAVE_SKIPPED',
        details: {
          gstin: normGstin,
          period,
          summary: prepared.summary
        },
        status: 'SUCCESS'
      });

      return {
        success: true,
        nil: true,
        saved: false,
        message: 'Nil GSTR-3B does not require regular RETSAVE through this service. Use NilReturnService for portal-confirmed nil filing.',
        summary: prepared.summary,
        warnings: prepared.warnings
      };
    }

    const saveResult = await provider.saveGstr3b(prepared.payload, providerOpts);

    const refId =
      saveResult?.reference_id ||
      saveResult?.ref_id ||
      saveResult?.acknum ||
      saveResult?.ack_num ||
      saveResult?.acknowledgement_number;

    if (!refId) {
      throw ApiError.providerError(
        'GSTR-3B RETSAVE did not return a recognised reference_id or acknowledgement number. Save was not confirmed.',
        502
      );
    }

    let portalStatus = null;
    if (typeof provider.trackStatus === 'function') {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        try {
          const statusRes = await provider.trackStatus(refId, {
            ...providerOpts,
            ret_period: period,
            returnType: 'GSTR3B'
          });
          portalStatus = String(statusRes?.status_cd || '').toUpperCase() || null;
          if (portalStatus === 'P') break;
          if (portalStatus === 'PE' || portalStatus === 'ER') {
            const report = statusRes?.error_report || statusRes?.data?.error_report || null;
            const parsedReport = extractPortalErrorReportDetails(report);
            const errMsg =
              report?.error_msg ||
              report?.message ||
              statusRes?.data?.error?.message ||
              statusRes?.data?.message ||
              parsedReport.summaryText ||
              (typeof report === 'string' ? report : null);
            const err = ApiError.providerError(
              `GSTR-3B RETSAVE rejected by GST portal (${portalStatus})${errMsg ? `: ${errMsg}` : '.'}`,
              400
            );
            err.errorCd = parsedReport.firstCode || portalStatus;
            err.errorReport = report;
            if (report) {
              err.details = {
                error_report: report,
                ...(parsedReport.items.length > 0 ? { items: parsedReport.items } : {})
              };
            }
            throw err;
          }
        } catch (trackErr) {
          if (trackErr?.code && trackErr.statusCode === 400) {
            throw trackErr;
          }
        }
        if (attempt < 5) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    }

    await writeAudit({
      workspaceId,
      memberId: options.memberId || null,
      action: 'GSTR3B_SAVE_LIVE',
      details: {
        gstin: normGstin,
        period,
        ref_id: refId,
        portalStatus,
        summary: prepared.summary
      },
      status: 'SUCCESS'
    });

    return {
      success: true,
      ref_id: refId,
      reference_id: refId,
      portalStatus,
      summary: prepared.summary,
      payload: prepared.payload,
      offsetPayload: prepared.offsetPayload,
      warnings: prepared.warnings
    };
  }

  static async offsetLiabilities(workspaceId, gstin, period, options = {}) {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError('Live GSTR-3B liability offset is disabled outside production.', 503);
    }

    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    const provider = options.provider || FinaggService.getProvider();

    if (!provider || typeof provider.offsetGstr3b !== 'function') {
      throw ApiError.providerError('Active GST provider does not support GSTR-3B liability offset.', 502);
    }

    const providerOpts = {
      gstin: normGstin,
      username: options.username,
      token: options.gstToken || options.token,
      gstToken: options.gstToken || options.token
    };

    let prepared = null;
    let body = options.body;
    let liveSummary = null;
    let builtFromPortalSummary = false;
    let resolvedCashLedger = options.cashLedger || options.creditLedger || null;

    if (!body && options.usePortalSummary === true) {
      if (typeof provider.getGstr3bRetSum === 'function') {
        try {
          liveSummary = await provider.getGstr3bRetSum(normGstin, period, providerOpts);
        } catch (sumErr) {
          throw ApiError.validationError(
            sumErr?.message || 'Unable to load saved GSTR-3B summary from GST portal. Save GSTR-3B (RETSAVE) first.'
          );
        }
      }

      if (!liveSummary) {
        throw ApiError.validationError(
          'No saved GSTR-3B summary found on GST portal. Save GSTR-3B (RETSAVE) before running Offset Liability.'
        );
      }

      const portalState = inspectPortalRetSumOffsetState(liveSummary);
      if (portalState.isFiled || portalState.isOffset) {
        return {
          success: true,
          alreadyOffset: true,
          skipped: true,
          portalStatus: portalState.retStatus || 'OFFSET',
          message: portalState.isFiled
            ? 'GSTR-3B for this period is already filed on the GST portal.'
            : 'GSTR-3B liability is already offset on the GST portal.'
        };
      }

      if (!resolvedCashLedger && typeof provider.getCashItcBalance === 'function') {
        try {
          const ledgerRes = await provider.getCashItcBalance(normGstin, period, providerOpts);
          resolvedCashLedger = ledgerRes?.data || ledgerRes || null;
        } catch {
          resolvedCashLedger = null;
        }
      }

      const liveNetTaxPay = resolvePortalNetTaxPay(liveSummary);

      const portalItcNet = liveSummary?.data?.itc_elg?.itc_net || liveSummary?.itc_elg?.itc_net || null;
      const portalItcTotal = round2(
        nonNegative(Number(portalItcNet?.iamt || 0)) +
        nonNegative(Number(portalItcNet?.camt || 0)) +
        nonNegative(Number(portalItcNet?.samt || 0)) +
        nonNegative(Number(portalItcNet?.csamt || 0))
      );

      if (!liveNetTaxPay) {
        console.info('[GSTR3B] Skipping portal RETOFFSET: RETSUM has no net_tax_pay or sup_details liability', {
          gstin: normGstin,
          period,
          retStatus: portalState.retStatus || null,
          hasTxPmt: Boolean(liveSummary?.data?.tx_pmt || liveSummary?.tx_pmt),
          hasSupDetails: Boolean(liveSummary?.data?.sup_details || liveSummary?.sup_details),
          portalItcTotal
        });
        return {
          success: true,
          skipped: true,
          portalStatus: portalState.retStatus || null,
          message: portalItcTotal > 0
            ? `GST portal RETSUM shows Tax ₹0, Interest ₹0, Late Fee ₹0 (Table 4 ITC: ₹${portalItcTotal.toFixed(2)}). No RETOFFSET is needed — use "Post Credit via Portal (Table 6.1)" or "File with EVC".`
            : 'GST portal RETSUM currently shows Tax ₹0, Interest ₹0, Late Fee ₹0. Save edited tables via RETSAVE first if liability exists, or proceed to Step 3 (File with EVC / File Nil Return).'
        };
      }

      const { availableItc: portalAvailableItc, blockedItc: portalBlockedItc } =
        computePortalAvailableItcPool(resolvedCashLedger, liveSummary);

      body = buildOffsetPayloadFromPortalNetTaxPay(liveNetTaxPay, {
        availableItc: portalAvailableItc,
        blockedItc: portalBlockedItc
      });
      builtFromPortalSummary = true;

      if (!body || !hasRealOffsetAmounts(body)) {
        console.info('[GSTR3B] Skipping portal RETOFFSET: all nettaxpay / payment amounts are zero', {
          gstin: normGstin,
          period,
          retStatus: portalState.retStatus || null,
          rowCount: liveNetTaxPay.length,
          portalItcTotal
        });
        return {
          success: true,
          skipped: true,
          portalStatus: portalState.retStatus || null,
          message: portalItcTotal > 0
            ? `GST portal RETSUM shows Tax ₹0, Interest ₹0, Late Fee ₹0 (Table 4 ITC: ₹${portalItcTotal.toFixed(2)}). If late fee challan is already deposited in Cash Ledger and portal shows ₹0 late fee, no RETOFFSET is required — proceed to "Post Credit via Portal (Table 6.1)" or "File with EVC".`
            : 'GST portal RETSUM shows Tax ₹0, Interest ₹0, and Late Fee ₹0. If your return/late fee challan is already settled or ₹0 is payable, no RETOFFSET is required — proceed directly to Step 3 (File with EVC / File Nil Return).'
        };
      }
    }

    if (!body && workspaceId) {
      prepared = await this.preparePayload(workspaceId, normGstin, period);

      if (prepared.isNil || !prepared.offsetPayload) {
        return {
          success: true,
          skipped: true,
          message: 'No GSTR-3B liability or ITC utilization requires offset.',
          summary: prepared.summary,
          warnings: prepared.warnings
        };
      }

      body = prepared.offsetPayload;
    }

    if (!body) {
      throw ApiError.validationError('Offset payload is required to offset GSTR-3B liabilities.');
    }

    validateGstr3bOffsetPayload(body, { requirePositiveAmounts: false });

    if (!hasRealOffsetAmounts(body)) {
      if (options.body) {
        throw ApiError.validationError('Offset payload must contain non-zero pdcash / pditc / pdnls amounts.');
      }

      return {
        success: true,
        skipped: true,
        message: 'No non-zero offset amounts detected. Offset skipped.',
        summary: prepared?.summary || null
      };
    }

    // Fetch live RETSUM before cash/ITC checks so an already-offset/filed return exits idempotently
    // without false cash/ITC shortfall errors on post-offset zero balances.
    if (!liveSummary && typeof provider.getGstr3bRetSum === 'function') {
      try {
        liveSummary = await provider.getGstr3bRetSum(normGstin, period, providerOpts);
      } catch (liveSummaryFetchError) {
        liveSummary = null;
        console.warn('[GSTR3B] Could not refresh RETSUM before RETOFFSET; continuing with prepared payload', {
          gstin: normGstin,
          period,
          message: liveSummaryFetchError?.message || String(liveSummaryFetchError)
        });
      }

      if (liveSummary) {
        const portalState = inspectPortalRetSumOffsetState(liveSummary);
        if (portalState.isFiled || portalState.isOffset) {
          return {
            success: true,
            alreadyOffset: true,
            skipped: true,
            portalStatus: portalState.retStatus || 'OFFSET',
            message: portalState.isFiled
              ? 'GSTR-3B for this period is already filed on the GST portal.'
              : 'GSTR-3B liability is already offset on the GST portal.'
          };
        }
      }
    }

    // Ensure RETOFFSET has live Cash & ITC Ledger snapshot when available so cash/fee/ITC shortfall
    // is caught before calling GSTN (prevents RT-3BGC-9017 / RT-3BAS1069).
    if (!resolvedCashLedger && typeof provider.getCashItcBalance === 'function') {
      try {
        const ledgerRes = await provider.getCashItcBalance(normGstin, period, providerOpts);
        resolvedCashLedger = ledgerRes?.data || ledgerRes || null;
      } catch {
        resolvedCashLedger = null;
      }
    }

    const liveItcNet = liveSummary?.data?.itc_elg?.itc_net || liveSummary?.itc_elg?.itc_net || null;
    const ledgerBalances = extractCashLedgerBalances(resolvedCashLedger);
    const effectiveAvailableItc = prepared?.availableItcPool || (
      (ledgerBalances.hasItcLedger || liveItcNet)
        ? {
            igst: round2(ledgerBalances.itc.igst + nonNegative(Number(liveItcNet?.iamt || 0))),
            cgst: round2(ledgerBalances.itc.cgst + nonNegative(Number(liveItcNet?.camt || 0))),
            sgst: round2(ledgerBalances.itc.sgst + nonNegative(Number(liveItcNet?.samt || 0))),
            cess: round2(ledgerBalances.itc.cess + nonNegative(Number(liveItcNet?.csamt || 0)))
          }
        : null
    );
    const effectiveBlockedItc = prepared?.blockedItc || null;

    // RETOFFSET's nettaxpay rows describe the liability from the latest RETSUM.
    // Reuse GSTN's live figures when available and reconcile tax/interest/fee parity before dispatch.
    if (!builtFromPortalSummary && liveSummary) {
      const liveNetTaxPay = resolvePortalNetTaxPay(liveSummary);
      if (liveNetTaxPay) {
        body = alignOffsetPayloadWithPortalNetTaxPay(body, liveNetTaxPay, {
          availableItc: effectiveAvailableItc,
          blockedItc: effectiveBlockedItc
        });
        validateGstr3bOffsetPayload(body, { requirePositiveAmounts: false });
        console.info('[GSTR3B] RETOFFSET nettaxpay aligned with live RETSUM', {
          gstin: normGstin,
          period,
          rowCount: liveNetTaxPay.length
        });
      }
    }

    validatePreOffsetSufficiency({
      offsetPayload: body,
      cashLedger: resolvedCashLedger,
      availableItc: effectiveAvailableItc,
      blockedItc: effectiveBlockedItc
    });

    let offsetResult;
    try {
      offsetResult = await provider.offsetGstr3b(period, {
        ...providerOpts,
        body
      });
    } catch (offsetErr) {
      const errCd = String(
        offsetErr?.errorCd || offsetErr?.error_cd || offsetErr?.details?.errorCd || ''
      ).toUpperCase();
      const errMsg = String(offsetErr?.message || '');

      if (errCd === 'LG9053') {
        if (typeof provider.getCashItcBalance === 'function') {
          try {
            const freshBalRes = await provider.getCashItcBalance(normGstin, period, providerOpts);
            const freshBal = freshBalRes?.data || freshBalRes || null;
            if (freshBal) {
              validatePreOffsetSufficiency({
                offsetPayload: body,
                cashLedger: freshBal,
                availableItc: effectiveAvailableItc,
                blockedItc: effectiveBlockedItc
              });
            }
          } catch (diagErr) {
            if (
              diagErr?.errorCd === 'CASH_LEDGER_SHORTFALL' ||
              diagErr?.errorCd === 'ITC_LEDGER_SHORTFALL' ||
              diagErr?.errorCd === 'RULE_86A_BLOCKED_ITC' ||
              diagErr?.errorCd === 'OFFSET_LIABILITY_MISMATCH'
            ) {
              throw diagErr;
            }
          }
        }

        const totalsNow = summarizeOffsetAmounts(body);
        if (totalsNow.cashPaid <= 0 && totalsNow.itcUsed > 0 && body.pditc && typeof body.pditc === 'object') {
          const pditcOnlyBody = {
            pditc: { ...body.pditc, liab_ldg_id: 0 },
            pdnls: Array.isArray(body.pdnls)
              ? body.pdnls.map((row) => ({ ...row, liab_ldg_id: 0 }))
              : []
          };
          validateGstr3bOffsetPayload(pditcOnlyBody, { requirePositiveAmounts: false });
          body = pditcOnlyBody;
          offsetResult = await provider.offsetGstr3b(period, {
            ...providerOpts,
            body
          });
        } else {
          throw offsetErr;
        }
      } else {
        const isTransientOffsetErr =
          errCd === 'RT-3BGC-9017' ||
          errCd === 'GSTN-EXEC1003' ||
          errCd === 'EXEC1003' ||
          /(?:RT-3BGC-9017|GSTN-EXEC1003|EXEC1003)/i.test(errMsg);

        if (!isTransientOffsetErr) {
          throw offsetErr;
        }

        if (typeof provider.getGstr3bRetSum === 'function') {
          try {
            const verifySummary = await provider.getGstr3bRetSum(normGstin, period, providerOpts);
            const verifyState = inspectPortalRetSumOffsetState(verifySummary);
            if (verifyState.isFiled || verifyState.isOffset) {
              offsetResult = {
                success: true,
                alreadyOffset: true,
                portalStatus: verifyState.retStatus || 'OFFSET',
                message: 'Payment of tax successfully done',
                data: verifySummary?.data || verifySummary
              };
            }
          } catch {
            // Proceed with normalized retry below
          }
        }

        if (!offsetResult) {
          const retryBody = {
            ...(Array.isArray(body.pdcash)
              ? { pdcash: body.pdcash.map((row) => ({ ...row, liab_ldg_id: 0 })) }
              : {}),
            ...(body.pditc && typeof body.pditc === 'object'
              ? { pditc: { ...body.pditc, liab_ldg_id: 0 } }
              : {}),
            pdnls: Array.isArray(body.pdnls)
              ? body.pdnls.map((row) => ({ ...row, liab_ldg_id: 0 }))
              : []
          };
          validateGstr3bOffsetPayload(retryBody, { requirePositiveAmounts: false });
          body = retryBody;
          offsetResult = await provider.offsetGstr3b(period, {
            ...providerOpts,
            body
          });
        }
      }
    }

    try {
      const ReturnService = require('./return.service');
      if (typeof ReturnService?.invalidateSummaryCache === 'function') {
        await ReturnService.invalidateSummaryCache(normGstin, period);
      }
    } catch {
      // Cache cleanup failure must never fail a confirmed offset.
    }

    const offsetTotals = summarizeOffsetAmounts(body);

    if (workspaceId) {
      await writeAudit({
        workspaceId,
        memberId: options.memberId || null,
        action: 'GSTR3B_OFFSET_LIABILITIES',
        details: {
          gstin: normGstin,
          period,
          cashPaid: offsetTotals.cashPaid,
          itcUsed: offsetTotals.itcUsed,
          netCashPayable: prepared?.summary?.netCashPayable ?? options.summary?.netCashPayable ?? offsetTotals.cashPaid,
          offsetResult: {
            success: offsetResult?.success,
            message: offsetResult?.message
          }
        },
        status: 'SUCCESS'
      });
    }

    return {
      ...offsetResult,
      offsetPayload: body,
      offsetTotals
    };
  }

  static validatePayload(payload) {
    return validateGstr3bPayload(payload);
  }

  static validateOffsetPayload(body, options = {}) {
    return validateGstr3bOffsetPayload(body, options);
  }

  static normalizePortalNetTaxPay(summary) {
    return normalizePortalNetTaxPay(summary);
  }

  static synthesizePortalNetTaxPayFromSummary(summary) {
    return synthesizePortalNetTaxPayFromSummary(summary);
  }

  static resolvePortalNetTaxPay(summary) {
    return resolvePortalNetTaxPay(summary);
  }

  static computePortalAvailableItcPool(cashLedger, summary, fallbackAvailableItc = null, fallbackBlockedItc = null) {
    return computePortalAvailableItcPool(cashLedger, summary, fallbackAvailableItc, fallbackBlockedItc);
  }

  static alignOffsetPayloadWithPortalNetTaxPay(offsetPayload, portalNetTaxPay, options = {}) {
    return alignOffsetPayloadWithPortalNetTaxPay(offsetPayload, portalNetTaxPay, options);
  }

  static buildOffsetPayloadFromPortalNetTaxPay(portalNetTaxPay, options = {}) {
    return buildOffsetPayloadFromPortalNetTaxPay(portalNetTaxPay, options);
  }

  static computeRule88aOffsetAllocation(params) {
    return computeRule88aOffsetAllocation(params);
  }

  static extractCashLedgerBalances(cashLedger) {
    return extractCashLedgerBalances(cashLedger);
  }

  static validatePreOffsetSufficiency(params) {
    return validatePreOffsetSufficiency(params);
  }

  static summarizeOffsetAmounts(offsetPayload) {
    return summarizeOffsetAmounts(offsetPayload);
  }

  static inspectPortalRetSumOffsetState(liveRetSum) {
    return inspectPortalRetSumOffsetState(liveRetSum);
  }

  static async saveOpeningBalance(workspaceId, gstin, period, payload, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    const res = await FinaggService.saveGstr3bOpeningBalance(normGstin, period, payload, {
      workspaceId,
      ...options
    });

    if (workspaceId) {
      await writeAudit({
        workspaceId,
        memberId: options.memberId || null,
        action: 'GSTR3B_SAVE_OPENING_BALANCE',
        details: { gstin: normGstin, period, res },
        status: 'SUCCESS'
      });
    }

    return res;
  }

  static async getOpeningBalance(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.getGstr3bOpeningBalance(normGstin, period, {
      workspaceId,
      ...options
    });
  }

  static async getItcReversalBalance(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.getGstr3bItcReversalBalance(normGstin, period, {
      workspaceId,
      ...options
    });
  }

  static async getLatestRcmBalance(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.getGstr3bLatestRcmBalance(normGstin, period, {
      workspaceId,
      ...options
    });
  }

  static async getRcmOpeningBalance(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.getGstr3bRcmOpeningBalance(normGstin, period, {
      workspaceId,
      ...options
    });
  }

  static async savePastLiabilityBreakup(workspaceId, gstin, period, payload, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    const res = await FinaggService.saveGstr3bPastLiabilityBreakup(normGstin, period, payload, {
      workspaceId,
      ...options
    });

    if (workspaceId) {
      await writeAudit({
        workspaceId,
        memberId: options.memberId || null,
        action: 'GSTR3B_SAVE_PAST_LIABILITY_BREAKUP',
        details: { gstin: normGstin, period, res },
        status: 'SUCCESS'
      });
    }

    return res;
  }

  static async getSystemCalculatedInterest(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.getGstr3bRetInt(normGstin, period, {
      workspaceId,
      ...options
    });
  }

  static async recomputeInterest(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    const res = await FinaggService.recomputeGstr3bInterest(normGstin, period, {
      workspaceId,
      ...options
    });

    if (workspaceId) {
      await writeAudit({
        workspaceId,
        memberId: options.memberId || null,
        action: 'GSTR3B_RECOMPUTE_INTEREST',
        details: { gstin: normGstin, period, res },
        status: 'SUCCESS'
      });
    }

    return res;
  }

  static async validateAgainstAutoCalc(workspaceId, gstin, period, payload, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.validateGstr3bAutoCalculated(normGstin, period, payload, {
      workspaceId,
      ...options
    });
  }

  static async getAutoLiability(workspaceId, gstin, period, options = {}) {
    const normGstin = (gstin || '').trim().toUpperCase();
    if (!isValidGstin(normGstin)) throw ApiError.invalidGstin('Invalid GSTIN format.');
    if (!isValidPeriod(period)) throw ApiError.validationError('Invalid return period format. Must be MMYYYY.');

    const FinaggService = require('./finagg.service');
    return FinaggService.getGstr3bAutoLiab(normGstin, period, {
      workspaceId,
      ...options
    });
  }
}

module.exports = Gstr3bService;
