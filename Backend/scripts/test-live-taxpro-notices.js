'use strict';

require('dotenv').config();

process.env.NODE_ENV = process.env.NODE_ENV || 'development';

const mongoose = require('mongoose');
const NoticeService = require('../src/services/notice.service');
const Workspace = require('../src/models/Workspace');
const Session = require('../src/models/Session');
const FinaggService = require('../src/services/finagg.service');
const { decrypt } = require('../src/utils/crypto');

function parseCliArgs(argv) {
  const out = {};
  for (const arg of argv.slice(2)) {
    const clean = arg.replace(/^--/, '');
    const idx = clean.indexOf('=');
    if (idx !== -1) {
      out[clean.slice(0, idx)] = clean.slice(idx + 1);
    } else if (!out.gstin) {
      out.gstin = clean;
    }
  }
  return out;
}

async function main() {
  const args = parseCliArgs(process.argv);
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;

  let connectedDb = false;
  if (mongoUri && (!args.token || !args.gstin)) {
    await mongoose.connect(mongoUri);
    connectedDb = true;
  }

  try {
    let gstin = String(args.gstin || '').trim().toUpperCase();
    let username = args.username ? String(args.username).trim() : '';
    let token = args.token ? String(args.token).trim() : '';

    if (connectedDb) {
      const ws = gstin
        ? await Workspace.findOne({ gstin }).lean()
        : await Workspace.findOne({ gstin: { $exists: true, $ne: '' } }).sort({ updatedAt: -1 }).lean();

      if (!gstin && ws?.gstin) {
        gstin = String(ws.gstin).trim().toUpperCase();
      }

      if (ws?.gstPortalSession?.gstTokenEnc && !token) {
        const exp = ws.gstPortalSession.expiresAt ? new Date(ws.gstPortalSession.expiresAt) : null;
        if (!exp || exp > new Date()) {
          try {
            token = decrypt(ws.gstPortalSession.gstTokenEnc);
            username = username || ws.gstPortalSession.username || '';
          } catch {
            token = '';
          }
        }
      }

      if (gstin && !token) {
        const session = await Session.findOne({
          gstin,
          gstTokenEnc: { $ne: null },
          expiresAt: { $gt: new Date() }
        })
          .sort({ updatedAt: -1 })
          .lean()
          .catch(() => null);
        if (session?.gstTokenEnc) {
          try {
            token = decrypt(session.gstTokenEnc);
            username = username || session.username || '';
          } catch {
            token = '';
          }
        }
      }
    }

    if (!gstin) {
      throw new Error('GSTIN is required. Pass --gstin=27AAAAA0000A1Z5 or configure a Workspace in MongoDB.');
    }

    console.log(`Provider: ${FinaggService.getProviderNameSafe()} | GSTIN: ${gstin}`);
    const listRes = await NoticeService.getNoticeList(gstin, {
      username,
      token,
      date: args.date,
      forceSync: true
    });

    console.log('\n[NOTCELIST Result Summary]');
    console.log(JSON.stringify({
      gstin: listRes.gstin,
      date: listRes.date,
      portalConnected: listRes.portalConnected,
      total: listRes.total,
      emptyMessage: listRes.emptyMessage || null,
      notices: listRes.notices.map(({ raw: _raw, ...rest }) => rest)
    }, null, 2));

    const targetRefId = args.refid || listRes.notices[0]?.refid;
    if (targetRefId && (listRes.portalConnected || token)) {
      console.log(`\nFetching NOTCEDETAILS for refid: ${targetRefId}...`);
      const detailRes = await NoticeService.getNoticeDetails(gstin, targetRefId, {
        username,
        token,
        forceSync: true
      });
      console.log('\n[NOTCEDETAILS Result Summary]');
      console.log(JSON.stringify({
        gstin: detailRes.gstin,
        refid: detailRes.refid,
        notice: {
          ...detailRes.notice,
          documents: (detailRes.notice.documents || []).map(({ data, ...docMeta }) => ({
            ...docMeta,
            hasBase64Data: Boolean(data)
          })),
          raw: undefined
        }
      }, null, 2));
    }
  } finally {
    if (connectedDb) {
      await mongoose.disconnect();
    }
  }
}

main().catch((err) => {
  console.error('Live Notice probe failed:', err.message);
  process.exit(1);
});
