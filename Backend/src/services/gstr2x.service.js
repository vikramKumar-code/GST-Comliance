'use strict';

const FinaggService = require('./finagg.service');
const ApiError = require('../utils/apiError');
const { isValidGstin, isValidPeriod } = require('../utils/gstin');

const GSTR2X_CACHE_TTL_MS = Number(process.env.GST_GSTR2X_CACHE_TTL_MS || 10 * 60 * 1000);
const GSTR2X_CACHE = new Map();
const IN_FLIGHT_GSTR2X = new Map();

const GSTIN_15_REGEX = /^[0-9]{2}[A-Z0-9]{13}$/;
const CHKSUM_REGEX = /^[A-Za-z0-9]{1,64}$/;
const PERIOD_REGEX = /^(0[1-9]|1[012])(19|20)\d{2}$/;
const POS_REGEX = /^[0-9]{2}$/;
const REMARKS_REGEX = /^[A-Z]{1,5}$/;

function round2(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function emptyBucket() {
  return {
    tot_count: 0,
    tot_amt: 0,
    tot_iamt: 0,
    tot_camt: 0,
    tot_samt: 0
  };
}

function normalizeSectionRows(rows, section) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row, idx) => {
    const ctin = String(row?.ctin || '').trim().toUpperCase();
    const month = String(row?.month || '').trim();
    const omonth = String(row?.omonth || '').trim();
    const chksum = String(row?.chksum || '').trim();
    const flag = ['N', 'A', 'R', 'D'].includes(String(row?.flag || '').toUpperCase())
      ? String(row.flag).toUpperCase()
      : 'N';

    const base = {
      rowKey: `${section}:${ctin}:${omonth || month}:${row?.inum || row?.pos || idx}:${chksum || idx}`,
      section,
      ctin,
      month,
      ...(omonth ? { omonth } : {}),
      flag,
      chksum,
      iamt: round2(row?.iamt),
      camt: round2(row?.camt),
      samt: round2(row?.samt)
    };

    if (section === 'tds' || section === 'tdsa') {
      return {
        ...base,
        inum: String(row?.inum || '').trim(),
        idt: String(row?.idt || '').trim(),
        ival: row?.ival !== undefined ? round2(row.ival) : undefined,
        amt_ded: round2(row?.amt_ded),
        taxableAmount: round2(row?.amt_ded)
      };
    }

    return {
      ...base,
      pos: String(row?.pos || '').trim(),
      supR: round2(row?.supR),
      retsupR: round2(row?.retsupR),
      supU: round2(row?.supU),
      retsupU: round2(row?.retsupU),
      amt: round2(row?.amt),
      taxableAmount: round2(row?.amt),
      ...(row?.remarks ? { remarks: String(row.remarks).trim().toUpperCase() } : {}),
      ...(row?.comment ? { comment: String(row.comment).trim() } : {})
    };
  });
}

function summarizeRows(rows, section) {
  const accepted = emptyBucket();
  const rejected = emptyBucket();
  const pending = emptyBucket();

  const amtField = section === 'tds' || section === 'tdsa' ? 'amt_ded' : 'amt';

  for (const row of rows) {
    const target = row.flag === 'A' ? accepted : row.flag === 'R' ? rejected : pending;
    target.tot_count += 1;
    target.tot_amt = round2(target.tot_amt + Number(row[amtField] || 0));
    target.tot_iamt = round2(target.tot_iamt + Number(row.iamt || 0));
    target.tot_camt = round2(target.tot_camt + Number(row.camt || 0));
    target.tot_samt = round2(target.tot_samt + Number(row.samt || 0));
  }

  return { accepted, rejected, pending, totalCount: rows.length };
}

function normalizeGstr2xData(payload, gstin, period) {
  const cleanGstin = String(gstin || '').trim().toUpperCase();
  const cleanPeriod = String(period || '').trim();
  const src = payload && typeof payload === 'object' ? payload : {};

  const tds = normalizeSectionRows(src.tds, 'tds');
  const tdsa = normalizeSectionRows(src.tdsa, 'tdsa');
  const tcs = normalizeSectionRows(src.tcs, 'tcs');
  const tcsa = normalizeSectionRows(src.tcsa, 'tcsa');

  const computed = {
    tds: summarizeRows(tds, 'tds'),
    tdsa: summarizeRows(tdsa, 'tdsa'),
    tcs: summarizeRows(tcs, 'tcs'),
    tcsa: summarizeRows(tcsa, 'tcsa')
  };

  const totalRecords = tds.length + tdsa.length + tcs.length + tcsa.length;
  const totalTcsTax = round2(
    computed.tcs.accepted.tot_iamt +
    computed.tcs.accepted.tot_camt +
    computed.tcs.accepted.tot_samt +
    computed.tcsa.accepted.tot_iamt +
    computed.tcsa.accepted.tot_camt +
    computed.tcsa.accepted.tot_samt
  );
  const totalTdsTax = round2(
    computed.tds.accepted.tot_iamt +
    computed.tds.accepted.tot_camt +
    computed.tds.accepted.tot_samt +
    computed.tdsa.accepted.tot_iamt +
    computed.tdsa.accepted.tot_camt +
    computed.tdsa.accepted.tot_samt
  );

  const portalSummary = src.summary && typeof src.summary === 'object'
    ? src.summary
    : {
      chksum: String(src.chksum || '').trim(),
      gstin: cleanGstin,
      ret_period: cleanPeriod,
      tds: { accepted: computed.tds.accepted, rejected: computed.tds.rejected },
      tdsa: { accepted: computed.tdsa.accepted, rejected: computed.tdsa.rejected },
      tcs: { totalRec: tcs.length, accepted: computed.tcs.accepted, rejected: computed.tcs.rejected },
      tcsa: { totalRec: tcsa.length, accepted: computed.tcsa.accepted, rejected: computed.tcsa.rejected }
    };

  return {
    gstin: cleanGstin,
    period: cleanPeriod,
    reqTime: String(src.req_time || '').trim(),
    chksum: String(portalSummary?.chksum || src.chksum || '').trim(),
    tds,
    tdsa,
    tcs,
    tcsa,
    summary: portalSummary,
    computedTotals: {
      totalRecords,
      totalTcsTax,
      totalTdsTax,
      totalAcceptedCredit: round2(totalTcsTax + totalTdsTax),
      acceptedCount:
        computed.tds.accepted.tot_count +
        computed.tdsa.accepted.tot_count +
        computed.tcs.accepted.tot_count +
        computed.tcsa.accepted.tot_count,
      rejectedCount:
        computed.tds.rejected.tot_count +
        computed.tdsa.rejected.tot_count +
        computed.tcs.rejected.tot_count +
        computed.tcsa.rejected.tot_count,
      pendingCount:
        computed.tds.pending.tot_count +
        computed.tdsa.pending.tot_count +
        computed.tcs.pending.tot_count +
        computed.tcsa.pending.tot_count
    },
    raw: payload
  };
}

/**
 * Validate and build a GSTR-2X RETSAVE payload conforming to GSTN TDS TCS Schema.
 * Rejects invalid rows locally before making any chargeable TaxPro API call.
 */
function buildSavePayload(gstin, period, input = {}) {
  const cleanGstin = String(gstin || input?.gstin || '').trim().toUpperCase();
  const cleanPeriod = String(period || input?.fp || input?.ret_period || '').trim();

  if (!isValidGstin(cleanGstin)) {
    throw ApiError.invalidGstin('Valid taxpayer GSTIN is required for GSTR-2X.');
  }
  if (!isValidPeriod(cleanPeriod)) {
    throw ApiError.validationError('Valid MMYYYY period is required for GSTR-2X.');
  }

  const out = {
    gstin: cleanGstin,
    fp: cleanPeriod
  };

  let decisionCount = 0;

  const sanitizeTdsRows = (rows, isAmended) => {
    if (!Array.isArray(rows)) return [];
    const cleaned = [];
    for (const row of rows) {
      const flag = String(row?.flag || '').trim().toUpperCase();
      if (flag !== 'A' && flag !== 'R') continue;

      const ctin = String(row?.ctin || '').trim().toUpperCase();
      const chksum = String(row?.chksum || '').trim();
      const month = String(row?.month || '').trim();
      const omonth = String(row?.omonth || '').trim();

      if (!GSTIN_15_REGEX.test(ctin)) {
        throw ApiError.validationError(`Invalid deductor GSTIN "${ctin}" in ${isAmended ? 'TDSA' : 'TDS'}.`);
      }
      if (!CHKSUM_REGEX.test(chksum)) {
        throw ApiError.validationError(`Missing/invalid checksum for deductor ${ctin}.`);
      }
      if (!isAmended && !PERIOD_REGEX.test(month)) {
        throw ApiError.validationError(`Invalid TDS month "${month}" for deductor ${ctin}.`);
      }
      if (isAmended && !PERIOD_REGEX.test(omonth)) {
        throw ApiError.validationError(`Invalid original TDS month "${omonth}" for deductor ${ctin}.`);
      }

      const item = {
        flag,
        ctin,
        month: PERIOD_REGEX.test(month) ? month : omonth,
        ...(isAmended ? { omonth } : {}),
        ...(row?.inum ? { inum: String(row.inum).trim().slice(0, 16) } : {}),
        ...(row?.idt ? { idt: String(row.idt).trim() } : {}),
        ...(row?.ival !== undefined && row?.ival !== null ? { ival: round2(row.ival) } : {}),
        amt_ded: round2(row?.amt_ded),
        iamt: round2(row?.iamt),
        camt: round2(row?.camt),
        samt: round2(row?.samt),
        chksum
      };
      cleaned.push(item);
      decisionCount += 1;
    }
    return cleaned;
  };

  const sanitizeTcsRows = (rows, isAmended) => {
    if (!Array.isArray(rows)) return [];
    const cleaned = [];
    for (const row of rows) {
      const flag = String(row?.flag || '').trim().toUpperCase();
      if (flag !== 'A' && flag !== 'R') continue;

      const ctin = String(row?.ctin || '').trim().toUpperCase();
      const chksum = String(row?.chksum || '').trim();
      const month = String(row?.month || '').trim();
      const omonth = String(row?.omonth || '').trim();
      const pos = row?.pos !== undefined && row?.pos !== null ? String(row.pos).trim() : '';

      if (!GSTIN_15_REGEX.test(ctin)) {
        throw ApiError.validationError(`Invalid collector GSTIN "${ctin}" in ${isAmended ? 'TCSA' : 'TCS'}.`);
      }
      if (!CHKSUM_REGEX.test(chksum)) {
        throw ApiError.validationError(`Missing/invalid checksum for collector ${ctin}.`);
      }
      if (!isAmended && !PERIOD_REGEX.test(month)) {
        throw ApiError.validationError(`Invalid TCS month "${month}" for collector ${ctin}.`);
      }
      if (isAmended && !PERIOD_REGEX.test(omonth)) {
        throw ApiError.validationError(`Invalid original TCS month "${omonth}" for collector ${ctin}.`);
      }
      if (pos && !POS_REGEX.test(pos)) {
        throw ApiError.validationError(`Invalid place of supply "${pos}" for collector ${ctin}.`);
      }

      const remarks = row?.remarks ? String(row.remarks).trim().toUpperCase() : '';
      const comment = row?.comment ? String(row.comment).trim() : '';
      if (remarks && !REMARKS_REGEX.test(remarks)) {
        throw ApiError.validationError(`GSTR-2X rejection remark code "${remarks}" must be 1-5 uppercase letters (e.g. GVAL, OTH).`);
      }
      if (comment.length > 100) {
        throw ApiError.validationError('GSTR-2X rejection comment cannot exceed 100 characters.');
      }

      const item = {
        ctin,
        ...(pos ? { pos } : {}),
        month: PERIOD_REGEX.test(month) ? month : omonth,
        ...(isAmended ? { omonth } : {}),
        ...(row?.supR !== undefined ? { supR: round2(row.supR) } : {}),
        ...(row?.retsupR !== undefined ? { retsupR: round2(row.retsupR) } : {}),
        ...(row?.supU !== undefined ? { supU: round2(row.supU) } : {}),
        ...(row?.retsupU !== undefined ? { retsupU: round2(row.retsupU) } : {}),
        ...(row?.amt !== undefined ? { amt: round2(row.amt) } : {}),
        iamt: round2(row?.iamt),
        camt: round2(row?.camt),
        samt: round2(row?.samt),
        flag,
        chksum,
        ...(remarks ? { remarks } : {}),
        ...(comment ? { comment } : {})
      };
      cleaned.push(item);
      decisionCount += 1;
    }
    return cleaned;
  };

  const tds = sanitizeTdsRows(input?.tds, false);
  const tdsa = sanitizeTdsRows(input?.tdsa, true);
  const tcs = sanitizeTcsRows(input?.tcs, false);
  const tcsa = sanitizeTcsRows(input?.tcsa, true);

  if (tds.length > 0) out.tds = tds;
  if (tdsa.length > 0) out.tdsa = tdsa;
  if (tcs.length > 0) out.tcs = tcs;
  if (tcsa.length > 0) out.tcsa = tcsa;

  if (decisionCount === 0) {
    throw ApiError.validationError('Select at least one TDS or TCS record to Accept (A) or Reject (R) before saving GSTR-2X.');
  }

  return out;
}

class Gstr2xService {
  static clearCache(gstin = '', period = '') {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const cleanPeriod = String(period || '').trim();
    if (!cleanGstin) {
      GSTR2X_CACHE.clear();
      return;
    }
    const prefix = cleanPeriod ? `${cleanGstin}:${cleanPeriod}:` : `${cleanGstin}:`;
    for (const key of GSTR2X_CACHE.keys()) {
      if (key.startsWith(prefix)) {
        GSTR2X_CACHE.delete(key);
      }
    }
  }

  static async getGstr2xData(gstin, period, options = {}) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const cleanPeriod = String(period || '').trim();
    if (!isValidGstin(cleanGstin)) {
      throw ApiError.invalidGstin('Valid taxpayer GSTIN is required.');
    }
    if (!isValidPeriod(cleanPeriod)) {
      throw ApiError.validationError('Valid MMYYYY period is required.');
    }

    const recType = options.recType ? String(options.recType).trim().toUpperCase() : '';
    const fromTime = options.fromTime ? String(options.fromTime).trim() : '';
    const forceSync = Boolean(options.forceSync);

    const providerName = FinaggService.getProviderNameSafe();
    const isMockProvider = providerName === 'mock';
    const hasToken = Boolean(options.token && String(options.token).trim());

    if (!isMockProvider && !hasToken) {
      if (forceSync) {
        throw ApiError.sessionExpired('Active GST Portal OTP session is required to fetch GSTR-2X TDS/TCS credit.');
      }
      return {
        ...normalizeGstr2xData(null, cleanGstin, cleanPeriod),
        providerName,
        portalConnected: false,
        cached: false,
        fetchedAt: null
      };
    }

    const isTestEnv = process.env.NODE_ENV === 'test';
    const cacheKey = `${cleanGstin}:${cleanPeriod}:${recType || 'ALL'}:${fromTime || 'NONE'}`;

    if (!forceSync && !isTestEnv) {
      const cached = GSTR2X_CACHE.get(cacheKey);
      if (cached && Date.now() - cached.ts < GSTR2X_CACHE_TTL_MS) {
        return { ...cached.data, cached: true };
      }
    }

    if (IN_FLIGHT_GSTR2X.has(cacheKey)) {
      return IN_FLIGHT_GSTR2X.get(cacheKey);
    }

    const task = (async () => {
      const res = await FinaggService.getGstr2xData(cleanGstin, cleanPeriod, {
        ...options,
        recType: recType || undefined,
        fromTime: fromTime || undefined
      });
      const payload = res?.data !== undefined ? res.data : res;
      const normalized = {
        ...normalizeGstr2xData(payload, cleanGstin, cleanPeriod),
        providerName,
        portalConnected: true,
        cached: false,
        fetchedAt: new Date().toISOString()
      };
      if (!isTestEnv) {
        GSTR2X_CACHE.set(cacheKey, { ts: Date.now(), data: normalized });
      }
      return normalized;
    })();

    IN_FLIGHT_GSTR2X.set(cacheKey, task);
    try {
      return await task;
    } finally {
      IN_FLIGHT_GSTR2X.delete(cacheKey);
    }
  }
}

Gstr2xService.buildSavePayload = buildSavePayload;
Gstr2xService.normalizeGstr2xData = normalizeGstr2xData;

module.exports = Gstr2xService;

