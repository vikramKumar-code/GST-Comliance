'use strict';

const Bill = require('../models/Bill');
const Invoice = require('../models/Invoice');
const Return = require('../models/Return');
const DepartmentNotice = require('../models/DepartmentNotice');
const ReconciliationService = require('./reconciliation.service');
const FinaggService = require('./finagg.service');
const ApiError = require('../utils/apiError');
const { decrypt } = require('../utils/crypto');
const { isValidPeriod } = require('../utils/gstin');

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function getCurrentIstPeriod() {
  const d = new Date(Date.now() + 330 * 60 * 1000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${mm}${yyyy}`;
}

function getPeriodUtcBounds(period) {
  const mm = parseInt(period.slice(0, 2), 10);
  const yyyy = parseInt(period.slice(2), 10);
  return {
    startDate: new Date(Date.UTC(yyyy, mm - 1, 1, 0, 0, 0, 0)),
    endDate: new Date(Date.UTC(yyyy, mm, 1, 0, 0, 0, 0))
  };
}

function sumGstr1Tax(rawGstr1) {
  if (!rawGstr1 || typeof rawGstr1 !== 'object') return null;
  const payload = rawGstr1.data && typeof rawGstr1.data === 'object' ? rawGstr1.data : rawGstr1;
  if (Array.isArray(payload.sec_sum)) {
    return ROUND2(
      payload.sec_sum.reduce(
        (acc, sec) =>
          acc +
          Number(sec.ttl_igst || 0) +
          Number(sec.ttl_cgst || 0) +
          Number(sec.ttl_sgst || 0) +
          Number(sec.ttl_cess || 0),
        0
      )
    );
  }
  return null;
}

function sumGstr3bStats(rawGstr3b) {
  if (!rawGstr3b || typeof rawGstr3b !== 'object') return { outwardTax: null, eligibleItc: null };
  const payload = rawGstr3b.data && typeof rawGstr3b.data === 'object' ? rawGstr3b.data : rawGstr3b;
  let outwardTax = null;
  if (payload.sup_details) {
    const sd = payload.sup_details;
    const buckets = [sd.osup_det, sd.osup_zero, sd.isup_rev, sd.osup_nil_exmp, sd.osup_nongst].filter(Boolean);
    outwardTax = ROUND2(
      buckets.reduce(
        (acc, b) => acc + Number(b.iamt || 0) + Number(b.camt || 0) + Number(b.samt || 0) + Number(b.csamt || 0),
        0
      )
    );
  }
  let eligibleItc = null;
  if (payload.itc_elg?.itc_net) {
    const net = payload.itc_elg.itc_net;
    eligibleItc = ROUND2(Number(net.iamt || 0) + Number(net.camt || 0) + Number(net.samt || 0) + Number(net.csamt || 0));
  }
  return { outwardTax, eligibleItc };
}

function sumGstr2bItc(rawGstr2b) {
  if (!rawGstr2b || typeof rawGstr2b !== 'object') return null;
  const data = rawGstr2b.data?.docdata || rawGstr2b.docdata || rawGstr2b.data || rawGstr2b;
  if (data?.itcsumm?.itcavl?.nonrevsup) {
    const nr = data.itcsumm.itcavl.nonrevsup;
    return ROUND2(Number(nr.igst || 0) + Number(nr.cgst || 0) + Number(nr.sgst || 0) + Number(nr.cess || 0));
  }
  const rows = ReconciliationService._extract2bInvoices(rawGstr2b);
  if (rows.length > 0) {
    return ROUND2(rows.reduce((acc, r) => acc + Number(r.totalTax || 0), 0));
  }
  return null;
}

async function readCachedReturn(workspaceId, gstin, type, period) {
  try {
    const rec = await Return.findOne({ workspaceId, gstin, type, period }).lean();
    if (!rec?.dataEnc) return null;
    return JSON.parse(decrypt(rec.dataEnc));
  } catch {
    return null;
  }
}

/**
 * CA Notice Risk & Compliance Service:
 * - Statutory Risk Shield: DRC-01B (Rule 88C) & DRC-01C (Rule 88D), GSTR-2B Mismatch Exposure
 * - Live Portal Checks: Rule 86A ITC Block (GETITCBLOCKTRANDETLS), Cash/ITC/Liability Ledgers
 * - Officer Notices Register: ASMT-10 / DRC-01 / SCN / Orders tracking with PDF attachments
 */
class NoticeService {
  static async getOverview(workspaceId, gstin, periodInput, options = {}) {
    if (!workspaceId) throw ApiError.validationError('Workspace ID is required.');
    const period = periodInput && isValidPeriod(periodInput) ? periodInput : getCurrentIstPeriod();
    const { startDate, endDate } = getPeriodUtcBounds(period);
    const providerName = FinaggService.getProviderNameSafe();
    const portalConnected = Boolean(options.token) || providerName === 'mock';

    const [
      invoices,
      bills,
      cachedG1,
      cachedG3b,
      cachedG2b,
      reconResult,
      deptNotices,
      blockResult,
      balanceResult
    ] = await Promise.all([
      Invoice.find({
        workspaceId,
        invoiceDate: { $gte: startDate, $lt: endDate },
        status: { $nin: ['Cancelled', 'Draft', 'cancelled', 'draft'] }
      }).lean(),
      Bill.find({
        workspaceId,
        billDate: { $gte: startDate, $lt: endDate },
        status: { $nin: ['Cancelled', 'Draft', 'cancelled', 'draft'] }
      }).lean(),
      readCachedReturn(workspaceId, gstin, 'GSTR1', period),
      readCachedReturn(workspaceId, gstin, 'GSTR3B', period),
      readCachedReturn(workspaceId, gstin, 'GSTR2B', period),
      ReconciliationService.reconcileItc(workspaceId, period, { ...options, gstin }).catch(() => null),
      DepartmentNotice.find({ workspaceId }).lean(),
      portalConnected
        ? FinaggService.getItcBlockTransactions(gstin, options).catch((err) => ({ error: err.message, code: err.code }))
        : Promise.resolve(null),
      portalConnected
        ? FinaggService.getCashItcBalance(gstin, period, options).catch((err) => ({ error: err.message, code: err.code }))
        : Promise.resolve(null)
    ]);

    const booksOutwardTax = ROUND2(invoices.reduce((acc, inv) => acc + Number(inv.totalTax || 0), 0));
    const booksInputTax = ROUND2(bills.reduce((acc, b) => acc + Number(b.totalTax || 0), 0));

    const portalG1Tax = sumGstr1Tax(cachedG1);
    const { outwardTax: portal3bTax, eligibleItc: portal3bItc } = sumGstr3bStats(cachedG3b);
    const reconItc = reconResult?.summary?.eligibleItc?.total;
    const portal2bItc = sumGstr2bItc(cachedG2b);

    const gstr1Tax = portalG1Tax ?? booksOutwardTax;
    const gstr3bTax = portal3bTax ?? booksOutwardTax;
    const gstr2bItc = portal2bItc ?? reconItc ?? 0;
    const gstr3bItc = portal3bItc ?? booksInputTax;

    const nowMs = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const openStatuses = new Set(['OPEN', 'IN_PROGRESS']);
    const deptSummary = {
      total: deptNotices.length,
      open: deptNotices.filter((n) => openStatuses.has(n.status)).length,
      replied: deptNotices.filter((n) => n.status === 'REPLIED' || n.status === 'PAID_DRC03').length,
      closed: deptNotices.filter((n) => n.status === 'CLOSED').length,
      overdue: deptNotices.filter(
        (n) => openStatuses.has(n.status) && n.dueDate && new Date(n.dueDate).getTime() < nowMs
      ).length,
      dueSoon: deptNotices.filter((n) => {
        if (!openStatuses.has(n.status) || !n.dueDate) return false;
        const t = new Date(n.dueDate).getTime();
        return t >= nowMs && t <= nowMs + sevenDaysMs;
      }).length,
      totalDemand: ROUND2(
        deptNotices
          .filter((n) => openStatuses.has(n.status))
          .reduce((acc, n) => acc + Number(n.demandBreakdown?.total || 0), 0)
      )
    };

    const blockList = NoticeService._normalizeItcBlockList(blockResult?.data || blockResult);
    const ledgerBal = balanceResult?.data || balanceResult || null;

    return {
      period,
      gstin,
      providerName,
      portalConnected,
      riskSimulation: {
        gstr1Tax,
        gstr3bTax,
        gstr2bItc,
        gstr3bItc,
        dataSource: {
          gstr1: portalG1Tax !== null ? 'PORTAL_CACHE' : 'BOOKS',
          gstr3b: portal3bTax !== null ? 'PORTAL_CACHE' : 'BOOKS',
          gstr2b: portal2bItc !== null ? 'PORTAL_CACHE' : reconResult?.gstr2bAvailable ? 'RECONCILIATION' : 'NONE'
        },
        reconciliation: reconResult
          ? {
            gstr2bAvailable: reconResult.gstr2bAvailable,
            missingIn2bCount: reconResult.summary?.missingIn2bCount || 0,
            mismatchedCount: reconResult.summary?.mismatchedCount || 0,
            atRiskItc: reconResult.summary?.atRiskItc?.total || 0,
            missingIn2b: (reconResult.missingIn2b || []).slice(0, 20),
            mismatched: (reconResult.mismatched || []).slice(0, 20)
          }
          : null
      },
      itcBlockStatus: {
        checked: portalConnected && !blockResult?.error,
        error: blockResult?.error || null,
        transactions: blockList
      },
      ledgerBalance: ledgerBal?.error ? null : ledgerBal,
      deptSummary
    };
  }

  static _normalizeItcBlockList(raw) {
    if (!raw || typeof raw !== 'object') return [];
    const candidates = raw.itcBlockDtls || raw.itc_blk_dtls || raw.blockDtls || raw.tr || [];
    return Array.isArray(candidates) ? candidates : [];
  }

  static async getItcBlockTransactions(gstin, options = {}) {
    const res = await FinaggService.getItcBlockTransactions(gstin, options);
    const raw = res?.data || res;
    return {
      gstin,
      transactions: NoticeService._normalizeItcBlockList(raw),
      raw
    };
  }

  static async getLedgerDetails(type, gstin, options = {}) {
    const normalizedType = String(type || 'BAL').trim().toUpperCase();
    if (normalizedType === 'ITC') {
      return FinaggService.getItcLedgerDetails(gstin, options);
    }
    if (normalizedType === 'CASH') {
      return FinaggService.getCashLedgerDetails(gstin, options);
    }
    if (normalizedType === 'TAX') {
      const period = options.period && isValidPeriod(options.period) ? options.period : getCurrentIstPeriod();
      return FinaggService.getLiabilityLedgerDetails(gstin, period, options);
    }
    return FinaggService.getCashItcBalance(gstin, options.period || '', options);
  }

  /**
   * Syncs live GST Portal notice risk (DRC-01B, DRC-01C, Rule 86A ITC Block & Ledgers).
   */
  static async runLiveRiskCheck(workspaceId, gstin, periodInput, options = {}) {
    const period = periodInput && isValidPeriod(periodInput) ? periodInput : getCurrentIstPeriod();
    const providerName = FinaggService.getProviderNameSafe();
    if (!options.token && providerName !== 'mock') {
      throw ApiError.sessionExpired('Active GST Portal OTP session is required to sync live portal data.');
    }

    const wrapProbe = async (name, fn) => {
      try {
        const res = await fn();
        return { name, ok: true, data: res?.data || res, error: null };
      } catch (err) {
        return {
          name,
          ok: false,
          data: null,
          error: err?.message || 'Unavailable on portal',
          code: err?.code || null
        };
      }
    };

    const [
      itcBlock,
      bal,
      itcLedger,
      cashLedger,
      g1Summary,
      g3bSummary,
      g3bAutoLiab,
      g2b
    ] = await Promise.all([
      wrapProbe('Rule 86A ITC Block', () => FinaggService.getItcBlockTransactions(gstin, options)),
      wrapProbe('Cash & ITC Balance', () => FinaggService.getCashItcBalance(gstin, period, options)),
      wrapProbe('ITC Ledger', () => FinaggService.getItcLedgerDetails(gstin, options)),
      wrapProbe('Cash Ledger', () => FinaggService.getCashLedgerDetails(gstin, options)),
      wrapProbe('GSTR-1 Summary', () =>
        FinaggService.getGstr1RetSum(gstin, period, options.username || '', options.token || options.gstToken, false)
      ),
      wrapProbe('GSTR-3B Summary', () => FinaggService.getGstr3bRetSum(gstin, period, options)),
      wrapProbe('GSTR-3B Auto-Calculated Liability', () => FinaggService.getGstr3bAutoLiab(gstin, period, options)),
      wrapProbe('GSTR-2B', () =>
        FinaggService.getReturn('GSTR2B', gstin, period, options.token, options.username, options)
      )
    ]);

    const liveG1Tax = sumGstr1Tax(g1Summary.data);
    const { outwardTax: live3bTax, eligibleItc: live3bItc } = sumGstr3bStats(g3bSummary.data);
    const live2bItc = sumGstr2bItc(g2b.data);

    const probes = [itcBlock, bal, itcLedger, cashLedger, g1Summary, g3bSummary, g3bAutoLiab, g2b];
    return {
      period,
      gstin,
      providerName,
      checkedAt: new Date().toISOString(),
      itcBlockTransactions: NoticeService._normalizeItcBlockList(itcBlock.data),
      ledgerBalance: bal.data,
      liveSimulation: {
        gstr1Tax: liveG1Tax ?? 0,
        gstr3bTax: live3bTax ?? 0,
        gstr2bItc: live2bItc ?? 0,
        gstr3bItc: live3bItc ?? 0
      },
      probes: probes.map(({ name, ok, error, code }) => ({ name, ok, error, code }))
    };
  }

  /* ---------------------------------------------------------------------- */
  /* GST Officer / Department Notices Register (ASMT-10 / DRC-01 / SCN)     */
  /* ---------------------------------------------------------------------- */

  static async listDepartmentNotices(workspaceId, gstin, filters = {}) {
    const query = { workspaceId };
    if (gstin) query.gstin = String(gstin).toUpperCase();
    if (filters.status) query.status = String(filters.status).toUpperCase();
    if (filters.formType) query.formType = String(filters.formType).toUpperCase();
    if (filters.search) {
      const escaped = String(filters.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(escaped, 'i');
      query.$or = [
        { noticeNumber: re },
        { arn: re },
        { subject: re },
        { section: re }
      ];
    }

    return DepartmentNotice.find(query)
      .select('-attachments.data')
      .sort({ dueDate: 1, issueDate: -1, createdAt: -1 })
      .lean();
  }

  static _computeDemandBreakdown(raw = {}) {
    const tax = ROUND2(raw.tax || 0);
    const interest = ROUND2(raw.interest || 0);
    const penalty = ROUND2(raw.penalty || 0);
    const fee = ROUND2(raw.fee || 0);
    const computedTotal = ROUND2(tax + interest + penalty + fee);
    const total = raw.total !== undefined ? ROUND2(raw.total) : computedTotal;
    return { tax, interest, penalty, fee, total };
  }

  static async createDepartmentNotice(workspaceId, gstin, userId, input) {
    const demandBreakdown = NoticeService._computeDemandBreakdown(input.demandBreakdown || {});
    const created = await DepartmentNotice.create({
      workspaceId,
      gstin: String(gstin).toUpperCase(),
      noticeNumber: input.noticeNumber,
      arn: input.arn || '',
      formType: input.formType,
      section: input.section || '',
      period: input.period || '',
      fy: input.fy || '',
      issueDate: input.issueDate ? new Date(input.issueDate) : new Date(),
      dueDate: input.dueDate ? new Date(input.dueDate) : null,
      subject: input.subject,
      description: input.description || '',
      status: input.status || 'OPEN',
      demandBreakdown,
      replyFormType: input.replyFormType || '',
      replyDraft: input.replyDraft || '',
      attachments: Array.isArray(input.attachments) ? input.attachments : [],
      source: input.source || 'MANUAL',
      createdBy: userId || null
    });

    const obj = created.toObject();
    if (Array.isArray(obj.attachments)) {
      obj.attachments = obj.attachments.map(({ data, ...rest }) => ({
        ...rest,
        hasData: Boolean(data)
      }));
    }
    return obj;
  }

  /**
   * Idempotent bulk upsert of officer notices scraped by the Chrome Extension
   * from gst.gov.in View Notices & Orders. Never overwrites CA replyDraft/ARNs.
   */
  static async importPortalNotices(workspaceId, gstin, userId, items = []) {
    const cleanGstin = String(gstin).toUpperCase();
    const seen = new Set();
    let created = 0;
    let updated = 0;
    let skipped = 0;

    for (const rawItem of items) {
      const noticeNumber = String(rawItem?.noticeNumber || '').trim();
      if (!noticeNumber) {
        skipped += 1;
        continue;
      }
      const dedupeKey = noticeNumber.toUpperCase();
      if (seen.has(dedupeKey)) {
        skipped += 1;
        continue;
      }
      seen.add(dedupeKey);

      const escapedNoticeNo = noticeNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const existing = await DepartmentNotice.findOne({
        workspaceId,
        noticeNumber: { $regex: new RegExp(`^${escapedNoticeNo}$`, 'i') }
      });
      if (!existing) {
        await NoticeService.createDepartmentNotice(workspaceId, cleanGstin, userId, {
          ...rawItem,
          noticeNumber,
          source: 'PORTAL_EXTENSION'
        });
        created += 1;
        continue;
      }

      if (rawItem.arn && !existing.arn) existing.arn = rawItem.arn;
      if (rawItem.formType && existing.formType === 'OTHERS') existing.formType = rawItem.formType;
      if (rawItem.section && !existing.section) existing.section = rawItem.section;
      if (rawItem.period && !existing.period) existing.period = rawItem.period;
      if (rawItem.fy && !existing.fy) existing.fy = rawItem.fy;
      if (rawItem.dueDate && !existing.dueDate) existing.dueDate = new Date(rawItem.dueDate);
      if (rawItem.description && !existing.description) existing.description = rawItem.description;
      if (rawItem.demandBreakdown) {
        const nextDemand = NoticeService._computeDemandBreakdown(rawItem.demandBreakdown);
        if (nextDemand.total > 0 && Number(existing.demandBreakdown?.total || 0) === 0) {
          existing.demandBreakdown = nextDemand;
        }
      }
      await existing.save();
      updated += 1;
    }

    const notices = await NoticeService.listDepartmentNotices(workspaceId, cleanGstin, {});
    return {
      created,
      updated,
      skipped,
      totalProcessed: created + updated,
      notices
    };
  }

  static async updateDepartmentNotice(workspaceId, id, input) {
    const doc = await DepartmentNotice.findOne({ _id: id, workspaceId });
    if (!doc) {
      throw ApiError.notFound('Department notice record not found in workspace.');
    }

    const updatableFields = [
      'arn',
      'formType',
      'section',
      'period',
      'fy',
      'subject',
      'description',
      'status',
      'replyFormType',
      'replyDraft',
      'replyArn',
      'drc03Arn'
    ];
    for (const key of updatableFields) {
      if (input[key] !== undefined) {
        doc[key] = input[key];
      }
    }
    if (input.issueDate !== undefined) {
      doc.issueDate = new Date(input.issueDate);
    }
    if (input.dueDate !== undefined) {
      doc.dueDate = input.dueDate ? new Date(input.dueDate) : null;
    }
    if (input.replyDate !== undefined) {
      doc.replyDate = input.replyDate ? new Date(input.replyDate) : null;
    } else if (input.status === 'REPLIED' && !doc.replyDate) {
      doc.replyDate = new Date();
    }
    if (input.demandBreakdown) {
      doc.demandBreakdown = NoticeService._computeDemandBreakdown(input.demandBreakdown);
    }
    if (input.appendAttachment) {
      doc.attachments = [...(doc.attachments || []).slice(-4), input.appendAttachment];
    }

    await doc.save();
    const obj = doc.toObject();
    if (Array.isArray(obj.attachments)) {
      obj.attachments = obj.attachments.map(({ data, ...rest }) => ({
        ...rest,
        hasData: Boolean(data)
      }));
    }
    return obj;
  }

  static async deleteDepartmentNotice(workspaceId, id) {
    const deleted = await DepartmentNotice.findOneAndDelete({ _id: id, workspaceId }).lean();
    if (!deleted) {
      throw ApiError.notFound('Department notice record not found in workspace.');
    }
    return { deleted: true, id: String(id) };
  }

  static async getDepartmentAttachment(workspaceId, id, attIndex) {
    const doc = await DepartmentNotice.findOne({ _id: id, workspaceId }).lean();
    if (!doc) {
      throw ApiError.notFound('Department notice record not found.');
    }
    const idx = Number(attIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (doc.attachments || []).length) {
      throw ApiError.notFound('Requested notice attachment not found.');
    }
    const att = doc.attachments[idx];
    return {
      ct: att.ct || 'application/pdf',
      data: att.data || '',
      doc_nam: att.doc_nam || 'notice-document.pdf'
    };
  }
}

module.exports = NoticeService;
