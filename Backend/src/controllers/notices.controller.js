'use strict';

const mongoose = require('mongoose');
const NoticeService = require('../services/notice.service');
const FinaggService = require('../services/finagg.service');
const AuditLog = require('../models/AuditLog');
const Session = require('../models/Session');
const Workspace = require('../models/Workspace');
const { clearSessionCache } = require('../middleware/auth');
const { resolveWorkspaceId } = require('../utils/workspaceHelper');
const { shouldSimulateDown } = require('../utils/testHooks');
const ApiError = require('../utils/apiError');

async function clearStalePortalSession(req, workspaceId) {
  NoticeService.clearCache();
  if (req.session) {
    req.session.gstTokenEnc = null;
  }
  if (req.session?._id) {
    clearSessionCache(req.session._id);
  }
  if (mongoose.connection?.readyState !== 1) {
    return;
  }
  if (req.session?._id) {
    await Session.updateOne(
      { _id: req.session._id },
      { $set: { gstTokenEnc: null } }
    ).catch(() => {});
  }
  if (workspaceId) {
    await Workspace.updateOne(
      { _id: workspaceId },
      {
        $unset: { 'gstPortalSession.gstTokenEnc': 1 },
        $set: { 'gstPortalSession.expiresAt': new Date(0) }
      }
    ).catch(() => {});
  }
}

async function resolveContext(req) {
  const workspaceId = await resolveWorkspaceId(req);
  if (!workspaceId) {
    throw ApiError.validationError('Active workspace could not be identified.');
  }

  let gstin = String(req.gstin || req.workspace?.gstin || '').trim().toUpperCase();
  if (!gstin) {
    const ws = await Workspace.findById(workspaceId).lean().catch(() => null);
    gstin = String(ws?.gstin || '').trim().toUpperCase();
  }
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

async function logAudit(req, ctx, action, status, metadata = {}) {
  await AuditLog.create({
    workspaceId: ctx.workspaceId,
    userId: req.user?._id || req.userId || null,
    gstin: ctx.gstin || null,
    action,
    status,
    ipAddress: req.ip || null,
    metadata
  }).catch(() => {});
}

exports.getNoticeList = async (req, res, next) => {
  let ctx = null;
  const isForceSync = req.query?.forceSync === true ||
    String(req.query?.forceSync || '').toLowerCase() === 'true' ||
    req.query?.forceSync === '1';

  try {
    ctx = await resolveContext(req);
    const result = await NoticeService.getNoticeList(ctx.gstin, {
      ...ctx.providerOptions,
      date: req.query?.date,
      forceSync: req.query?.forceSync
    });

    await logAudit(req, ctx, 'NOTICE_LIST_FETCH', 'SUCCESS', {
      date: result.date,
      total: result.total,
      cached: result.cached
    });

    res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.code === 'SESSION_EXPIRED' || error?.statusCode === 401) {
      await clearStalePortalSession(req, ctx?.workspaceId || req.workspaceId);
      if (!isForceSync && ctx?.gstin) {
        const cleanDate = req.query?.date !== undefined && req.query?.date !== null
          ? String(req.query.date).trim()
          : '';
        return res.status(200).json({
          success: true,
          gstin: ctx.gstin,
          date: cleanDate || null,
          providerName: FinaggService.getProviderNameSafe(),
          portalConnected: false,
          cached: false,
          total: 0,
          notices: [],
          sessionExpiredMessage: error.message,
          raw: null
        });
      }
    }
    next(error);
  }
};

exports.getNoticeDetails = async (req, res, next) => {
  let ctx = null;
  try {
    ctx = await resolveContext(req);
    const refid = req.params?.refid || req.query?.refid;

    const result = await NoticeService.getNoticeDetails(ctx.gstin, refid, {
      ...ctx.providerOptions,
      forceSync: req.query?.forceSync
    });

    await logAudit(req, ctx, 'NOTICE_DETAILS_FETCH', 'SUCCESS', {
      refid: result.refid,
      cached: result.cached
    });

    res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error?.code === 'SESSION_EXPIRED' || error?.statusCode === 401) {
      await clearStalePortalSession(req, ctx?.workspaceId || req.workspaceId);
    }
    next(error);
  }
};
