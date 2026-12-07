'use strict';

const FinaggService = require('./finagg.service');
const ApiError = require('../utils/apiError');
const { isValidGstin } = require('../utils/gstin');

const NOTICE_LIST_CACHE_TTL_MS = Number(process.env.GST_NOTICE_LIST_CACHE_TTL_MS || 10 * 60 * 1000);
const NOTICE_DETAILS_CACHE_TTL_MS = Number(process.env.GST_NOTICE_DETAILS_CACHE_TTL_MS || 30 * 60 * 1000);
const NOTICE_ERROR_COOLDOWN_MS = Number(process.env.GST_NOTICE_ERROR_COOLDOWN_MS || 60 * 1000);

const NOTICE_LIST_CACHE = new Map();
const NOTICE_DETAILS_CACHE = new Map();
const NOTICE_LIST_ERROR_CACHE = new Map();
const NOTICE_DETAILS_ERROR_CACHE = new Map();
const IN_FLIGHT_LIST = new Map();
const IN_FLIGHT_DETAILS = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickFirst(obj, keys) {
  if (!isPlainObject(obj)) return '';
  for (const key of keys) {
    const val = obj[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return typeof val === 'string' ? val.trim() : String(val);
    }
  }
  return '';
}

function extractNoticeArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!isPlainObject(payload)) return [];

  const candidateKeys = [
    'noticelist',
    'notice_list',
    'noticeList',
    'notices',
    'ntc_dtls',
    'ntcDtls',
    'noticeDtls',
    'list',
    'records',
    'items',
    'tr'
  ];

  for (const key of candidateKeys) {
    if (Array.isArray(payload[key])) {
      return payload[key];
    }
  }

  if (Array.isArray(payload.data)) {
    return payload.data;
  }

  if (isPlainObject(payload.data)) {
    const nested = extractNoticeArray(payload.data);
    if (nested.length > 0) return nested;
  }

  for (const val of Object.values(payload)) {
    if (Array.isArray(val) && val.some((entry) => isPlainObject(entry))) {
      return val;
    }
  }

  return [];
}

function normalizeNoticeListItem(item, index = 0) {
  if (!isPlainObject(item)) {
    return {
      refid: String(item || `NOTICE-${index + 1}`),
      noticeNumber: String(item || ''),
      arn: '',
      formType: '',
      section: '',
      period: '',
      issueDate: '',
      dueDate: '',
      status: '',
      subject: '',
      moduleCode: '',
      alertCode: '',
      gstin: '',
      raw: item
    };
  }

  const refid = pickFirst(item, [
    'refid',
    'ref_id',
    'refId',
    'reference_id',
    'ntc_ref_id',
    'arn',
    'ntcnum',
    'ntc_no',
    'notice_no',
    'noticeNumber'
  ]);

  const noticeNumber = pickFirst(item, [
    'ntcnum',
    'ntc_no',
    'noticeNumber',
    'notice_no',
    'doc_num',
    'doc_no',
    'refid',
    'ref_id',
    'refId'
  ]);

  const moduleCode = pickFirst(item, ['moduleCd', 'module_cd', 'moduleCode']);
  const alertCode = pickFirst(item, ['alertCd', 'alert_cd', 'alertCode']);

  return {
    refid: refid || `NOTICE-${index + 1}`,
    noticeNumber: noticeNumber || refid || '',
    arn: pickFirst(item, ['arn', 'ARN', 'arn_no']),
    formType: pickFirst(item, [
      'form_typ',
      'formType',
      'noticeType',
      'ntc_typ',
      'notice_type',
      'type',
      'doc_typ'
    ]) || moduleCode,
    section: pickFirst(item, ['section', 'sec', 'act_sec']),
    period: pickFirst(item, ['ret_period', 'period', 'tax_period', 'rtnprd', 'fy']),
    issueDate: pickFirst(item, [
      'ntc_dt',
      'issue_dt',
      'issued_dt',
      'issueDate',
      'dateOfIssue',
      'dt',
      'date',
      'created_dt'
    ]),
    dueDate: pickFirst(item, [
      'due_dt',
      'dueDate',
      'dateOfRespond',
      'due_date',
      'replyDueDate',
      'reply_due_dt',
      'resp_due_dt'
    ]),
    status: pickFirst(item, ['status', 'sts', 'ntc_sts', 'notice_status']),
    subject: pickFirst(item, [
      'subject',
      'desc',
      'ntc_desc',
      'description',
      'status_desc',
      'title'
    ]) || alertCode,
    moduleCode,
    alertCode,
    gstin: pickFirst(item, ['gstin', 'GSTIN']),
    raw: item
  };
}

function extractDocuments(payload) {
  if (!isPlainObject(payload)) return [];

  const docArrays = ['documents', 'attachments', 'doc_dtls', 'docDtls', 'docs', 'files'];
  for (const key of docArrays) {
    if (Array.isArray(payload[key])) {
      return payload[key].map((doc, idx) => ({
        doc_nam: pickFirst(doc, ['doc_nam', 'docName', 'file_name', 'fileName', 'name']) || `notice-document-${idx + 1}.pdf`,
        ct: pickFirst(doc, ['ct', 'contentType', 'mimeType', 'content_type']) || 'application/pdf',
        data: typeof doc?.data === 'string'
          ? doc.data
          : typeof doc?.content === 'string'
            ? doc.content
            : typeof doc?.base64 === 'string'
              ? doc.base64
              : '',
        doc_id: pickFirst(doc, ['doc_id', 'docId', 'atta_ref_no', 'id'])
      }));
    }
  }

  if (typeof payload.data === 'string' && payload.doc_nam) {
    return [
      {
        doc_nam: String(payload.doc_nam).trim() || 'notice-document.pdf',
        ct: String(payload.ct || 'application/pdf').trim(),
        data: payload.data,
        doc_id: pickFirst(payload, ['doc_id', 'atta_ref_no'])
      }
    ];
  }

  return [];
}

function normalizeNoticeDetails(payload, requestedRefId) {
  const source = isPlainObject(payload?.notice)
    ? payload.notice
    : isPlainObject(payload?.noticedetails)
      ? payload.noticedetails
      : isPlainObject(payload?.notice_details)
        ? payload.notice_details
        : payload;

  const summary = normalizeNoticeListItem(isPlainObject(source) ? source : {}, 0);
  if (!summary.refid || summary.refid === 'NOTICE-1') {
    summary.refid = requestedRefId;
  }

  const demandSource = isPlainObject(source?.demand)
    ? source.demand
    : isPlainObject(source?.demandBreakdown)
      ? source.demandBreakdown
      : isPlainObject(source?.dem_dtls)
        ? source.dem_dtls
        : (source?.dem_amt ?? source?.demandAmount ?? source?.demand ?? null);

  return {
    ...summary,
    refid: summary.refid || requestedRefId,
    gstin: summary.gstin || pickFirst(payload, ['gstin', 'GSTIN']),
    description: pickFirst(source, ['desc', 'description', 'ntc_desc', 'details', 'remarks', 'subject']),
    demand: demandSource,
    documents: extractDocuments(source).length > 0 ? extractDocuments(source) : extractDocuments(payload),
    raw: payload
  };
}

function isEmptyNoticeError(err) {
  if (!err) return false;
  if (err.code === 'DATA_NOT_AVAILABLE') return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('no notice') || msg.includes('no record');
}

/**
 * TaxPro Notice API Service (NOTCELIST & NOTCEDETAILS)
 * The TaxPro NOTCELIST contract makes date optional; omit it to fetch the available list in one call.
 */
class NoticeService {
  static clearCache() {
    NOTICE_LIST_CACHE.clear();
    NOTICE_DETAILS_CACHE.clear();
    NOTICE_LIST_ERROR_CACHE.clear();
    NOTICE_DETAILS_ERROR_CACHE.clear();
    IN_FLIGHT_LIST.clear();
    IN_FLIGHT_DETAILS.clear();
  }

  static async getNoticeList(gstin, options = {}) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    if (!isValidGstin(cleanGstin)) {
      throw ApiError.invalidGstin('A valid 15-character GSTIN is required.');
    }

    const cleanDate = options.date !== undefined && options.date !== null
      ? String(options.date).trim()
      : '';
    const providerName = FinaggService.getProviderNameSafe();
    const portalConnected = Boolean(options.token || options.gstToken) || providerName === 'mock';
    const forceSync = options.forceSync === true || String(options.forceSync || '').toLowerCase() === 'true' || options.forceSync === '1';

    if (!portalConnected) {
      if (forceSync) {
        throw ApiError.sessionExpired('Active GST Portal OTP session is required to fetch notices. Please verify OTP on GST Return Hub.');
      }
      return {
        gstin: cleanGstin,
        date: cleanDate || null,
        providerName,
        portalConnected: false,
        cached: false,
        total: 0,
        notices: [],
        raw: null
      };
    }

    const isTestEnv = process.env.NODE_ENV === 'test';
    const cacheKey = `${cleanGstin}:${cleanDate || 'ALL'}`;

    if (forceSync) {
      NOTICE_LIST_ERROR_CACHE.delete(cacheKey);
    }

    if (!isTestEnv) {
      if (IN_FLIGHT_LIST.has(cacheKey)) {
        return IN_FLIGHT_LIST.get(cacheKey);
      }

      if (!forceSync) {
        const cached = NOTICE_LIST_CACHE.get(cacheKey);
        if (cached && Date.now() - cached.ts < NOTICE_LIST_CACHE_TTL_MS) {
          return { ...cached.data, cached: true };
        }

        const cachedErr = NOTICE_LIST_ERROR_CACHE.get(cacheKey);
        if (cachedErr && Date.now() - cachedErr.ts < NOTICE_ERROR_COOLDOWN_MS) {
          throw cachedErr.error;
        }
        if (cachedErr) {
          NOTICE_LIST_ERROR_CACHE.delete(cacheKey);
        }
      }
    }

    const fetchPromise = (async () => {
      try {
        const providerOptions = { ...options };
        if (cleanDate) {
          providerOptions.date = cleanDate;
        } else {
          delete providerOptions.date;
        }

        let payload = null;
        let emptyMessage = '';
        try {
          const res = await FinaggService.getNoticeList(cleanGstin, providerOptions);
          payload = res?.data !== undefined ? res.data : res;
        } catch (err) {
          if (!isEmptyNoticeError(err)) throw err;
          emptyMessage = err.message;
        }

        const noticesById = new Map();
        extractNoticeArray(payload)
          .map((item, idx) => normalizeNoticeListItem(item, idx))
          .forEach((notice, index) => {
            const noticeGstin = String(notice.gstin || '').trim().toUpperCase();
            if (noticeGstin && noticeGstin !== cleanGstin) return;

            const identifier = [notice.refid, notice.noticeNumber, notice.arn]
              .filter((value) => !/^NOTICE-\d+$/i.test(String(value || '').trim()))
              .find((value) => String(value || '').trim());
            const key = identifier ? String(identifier).trim().toUpperCase() : `NOTICE-${index}`;
            if (!noticesById.has(key)) noticesById.set(key, notice);
          });
        const notices = Array.from(noticesById.values());

        const result = {
          gstin: cleanGstin,
          date: cleanDate || null,
          providerName,
          portalConnected: true,
          cached: false,
          fetchedAt: new Date().toISOString(),
          total: notices.length,
          notices,
          raw: cleanDate ? payload : null
        };
        if (notices.length === 0) {
          result.emptyMessage = emptyMessage || 'No orders or notices found for this taxpayer.';
        }

        if (!isTestEnv) {
          NOTICE_LIST_ERROR_CACHE.delete(cacheKey);
          NOTICE_LIST_CACHE.set(cacheKey, { ts: Date.now(), data: result });
        }

        return result;
      } catch (err) {
        if (!isTestEnv && err?.statusCode !== 401 && err?.code !== 'SESSION_EXPIRED') {
          NOTICE_LIST_ERROR_CACHE.set(cacheKey, { ts: Date.now(), error: err });
        }
        throw err;
      } finally {
        if (!isTestEnv) {
          IN_FLIGHT_LIST.delete(cacheKey);
        }
      }
    })();

    if (!isTestEnv) {
      IN_FLIGHT_LIST.set(cacheKey, fetchPromise);
    }

    return fetchPromise;
  }

  static async getNoticeDetails(gstin, refid, options = {}) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    if (!isValidGstin(cleanGstin)) {
      throw ApiError.invalidGstin('A valid 15-character GSTIN is required.');
    }

    const cleanRefId = String(refid || '').trim();
    if (!cleanRefId) {
      throw ApiError.validationError('Notice reference ID (refid) is required.');
    }

    const providerName = FinaggService.getProviderNameSafe();
    if (!options.token && !options.gstToken && providerName !== 'mock') {
      throw ApiError.sessionExpired('Active GST Portal OTP session is required to fetch notice details. Please verify OTP on GST Return Hub.');
    }

    const isTestEnv = process.env.NODE_ENV === 'test';
    const forceSync = options.forceSync === true || String(options.forceSync || '').toLowerCase() === 'true' || options.forceSync === '1';
    const cacheKey = `${cleanGstin}:${cleanRefId}`;

    if (forceSync) {
      NOTICE_DETAILS_ERROR_CACHE.delete(cacheKey);
    }

    if (!isTestEnv && !forceSync) {
      const cached = NOTICE_DETAILS_CACHE.get(cacheKey);
      if (cached && Date.now() - cached.ts < NOTICE_DETAILS_CACHE_TTL_MS) {
        return { ...cached.data, cached: true };
      }

      const cachedErr = NOTICE_DETAILS_ERROR_CACHE.get(cacheKey);
      if (cachedErr && Date.now() - cachedErr.ts < NOTICE_ERROR_COOLDOWN_MS) {
        throw cachedErr.error;
      }
      if (cachedErr) {
        NOTICE_DETAILS_ERROR_CACHE.delete(cacheKey);
      }

      if (IN_FLIGHT_DETAILS.has(cacheKey)) {
        return IN_FLIGHT_DETAILS.get(cacheKey);
      }
    }

    const fetchPromise = (async () => {
      try {
        const res = await FinaggService.getNoticeDetails(cleanGstin, cleanRefId, options);
        const payload = res?.data !== undefined ? res.data : res;
        const notice = normalizeNoticeDetails(payload, cleanRefId);

        const result = {
          gstin: cleanGstin,
          refid: cleanRefId,
          providerName,
          cached: false,
          fetchedAt: new Date().toISOString(),
          notice
        };

        if (!isTestEnv) {
          NOTICE_DETAILS_ERROR_CACHE.delete(cacheKey);
          NOTICE_DETAILS_CACHE.set(cacheKey, { ts: Date.now(), data: result });
        }

        return result;
      } catch (err) {
        if (!isTestEnv && err?.statusCode !== 401 && err?.code !== 'SESSION_EXPIRED') {
          NOTICE_DETAILS_ERROR_CACHE.set(cacheKey, { ts: Date.now(), error: err });
        }
        throw err;
      } finally {
        if (!isTestEnv) {
          IN_FLIGHT_DETAILS.delete(cacheKey);
        }
      }
    })();

    if (!isTestEnv && !forceSync) {
      IN_FLIGHT_DETAILS.set(cacheKey, fetchPromise);
    }

    return fetchPromise;
  }
}

module.exports = NoticeService;
