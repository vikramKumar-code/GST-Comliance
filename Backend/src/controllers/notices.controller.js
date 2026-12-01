'use strict';

const NoticeService = require('../services/notice.service');
const AuditLog = require('../models/AuditLog');
const { resolveWorkspaceId } = require('../utils/workspaceHelper');
const { shouldSimulateDown } = require('../utils/testHooks');
const ApiError = require('../utils/apiError');

const OBJECT_ID_RE = /^[a-fA-F0-9]{24}$/;

async function resolveContext(req) {
  const workspaceId = await resolveWorkspaceId(req);
  if (!workspaceId) {
    throw ApiError.validationError('Active workspace could not be identified.');
  }
  const gstin = String(req.gstin || req.workspace?.gstin || '').trim().toUpperCase();
  if (!gstin) {
    throw ApiError.validationError('Workspace GSTIN is required.');
  }
  return {
    workspaceId,
    gstin,
    providerOptions: {
      gstin,
      token: req.gstToken,
      gstToken: req.gstToken,
      username: req.username,
      workspaceId,
      sessionId: req.session?._id,
      simulateDown: shouldSimulateDown(req)
    }
  };
}

function assertObjectId(id, label = 'Notice ID') {
  if (!OBJECT_ID_RE.test(String(id || ''))) {
    throw ApiError.validationError(`Invalid ${label} format.`);
  }
}

async function logAudit(req, ctx, action, status, metadata = {}) {
  await AuditLog.create({
    workspaceId: ctx.workspaceId,
    userId: req.user?._id || req.userId || null,
    gstin: ctx.gstin || null,
    action,
    status,
    period: metadata.period || null,
    ipAddress: req.ip || null,
    metadata
  }).catch(() => {});
}

exports.getOverview = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const data = await NoticeService.getOverview(
      ctx.workspaceId,
      ctx.gstin,
      req.query.period,
      {
        ...ctx.providerOptions,
        fr_dt: req.query.fr_dt,
        to_dt: req.query.to_dt
      }
    );
    res.status(200).json({ success: true, ...data });
  } catch (error) {
    next(error);
  }
};

exports.runLiveRiskCheck = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const period = req.body?.period || req.query?.period;
    const result = await NoticeService.runLiveRiskCheck(ctx.workspaceId, ctx.gstin, period, {
      ...ctx.providerOptions,
      fr_dt: req.body?.fr_dt || req.query?.fr_dt,
      to_dt: req.body?.to_dt || req.query?.to_dt
    });
    await logAudit(req, ctx, 'NOTICE_LIVE_RISK_CHECK', 'SUCCESS', {
      period: result.period,
      okProbes: result.probes.filter((p) => p.ok).length
    });
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

exports.getItcBlockTransactions = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const data = await NoticeService.getItcBlockTransactions(ctx.gstin, {
      ...ctx.providerOptions,
      fr_dt: req.query.fr_dt,
      to_dt: req.query.to_dt
    });
    await logAudit(req, ctx, 'ITC_BLOCK_CHECK', 'SUCCESS', {
      count: data.transactions?.length || 0
    });
    res.status(200).json({ success: true, ...data });
  } catch (error) {
    next(error);
  }
};

exports.getLedgerDetails = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const data = await NoticeService.getLedgerDetails(req.query.type, ctx.gstin, {
      ...ctx.providerOptions,
      period: req.query.period,
      fr_dt: req.query.fr_dt,
      to_dt: req.query.to_dt
    });
    res.status(200).json({
      success: true,
      gstin: ctx.gstin,
      type: String(req.query.type || 'BAL').toUpperCase(),
      ...(data?.data || data)
    });
  } catch (error) {
    next(error);
  }
};

exports.listDepartmentNotices = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const notices = await NoticeService.listDepartmentNotices(ctx.workspaceId, ctx.gstin, req.query);
    res.status(200).json({ success: true, gstin: ctx.gstin, notices });
  } catch (error) {
    next(error);
  }
};

exports.createDepartmentNotice = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const notice = await NoticeService.createDepartmentNotice(
      ctx.workspaceId,
      ctx.gstin,
      req.userId,
      req.body
    );
    await logAudit(req, ctx, 'DEPT_NOTICE_CREATE', 'SUCCESS', {
      noticeNumber: notice.noticeNumber,
      formType: notice.formType
    });
    res.status(201).json({ success: true, notice });
  } catch (error) {
    next(error);
  }
};

exports.importPortalNotices = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    const result = await NoticeService.importPortalNotices(
      ctx.workspaceId,
      ctx.gstin,
      req.userId,
      req.body.notices || []
    );
    await logAudit(req, ctx, 'DEPT_NOTICE_PORTAL_IMPORT', 'SUCCESS', {
      created: result.created,
      updated: result.updated,
      skipped: result.skipped
    });
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

exports.updateDepartmentNotice = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    assertObjectId(req.params.id, 'department notice ID');
    const notice = await NoticeService.updateDepartmentNotice(ctx.workspaceId, req.params.id, req.body);
    await logAudit(req, ctx, 'DEPT_NOTICE_UPDATE', 'SUCCESS', {
      noticeNumber: notice.noticeNumber,
      status: notice.status
    });
    res.status(200).json({ success: true, notice });
  } catch (error) {
    next(error);
  }
};

exports.deleteDepartmentNotice = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    assertObjectId(req.params.id, 'department notice ID');
    const result = await NoticeService.deleteDepartmentNotice(ctx.workspaceId, req.params.id);
    await logAudit(req, ctx, 'DEPT_NOTICE_DELETE', 'SUCCESS', { id: req.params.id });
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

exports.getDepartmentAttachment = async (req, res, next) => {
  try {
    const ctx = await resolveContext(req);
    assertObjectId(req.params.id, 'department notice ID');
    const document = await NoticeService.getDepartmentAttachment(
      ctx.workspaceId,
      req.params.id,
      req.params.attIndex
    );
    res.status(200).json({ success: true, document });
  } catch (error) {
    next(error);
  }
};
