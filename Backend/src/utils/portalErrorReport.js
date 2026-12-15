/**
 * Extracts structured row/section errors from nested GSTN RETSTATUS `error_report`
 * objects (e.g. { b2b: [{ ctin, error_msg, error_cd, inv: [{ inum, ... }] }] }).
 */
function extractPortalErrorReportDetails(report, limit = 5) {
  if (!report) return { items: [], firstCode: null, summaryText: null };

  if (typeof report === 'string') {
    const text = report.trim();
    return {
      items: text ? [{ message: text, formatted: text }] : [],
      firstCode: null,
      summaryText: text || null
    };
  }

  if (typeof report !== 'object') {
    return { items: [], firstCode: null, summaryText: null };
  }

  const items = [];
  let firstCode = null;
  const seen = new Set();

  const pushItem = (entry) => {
    if (items.length >= limit) return;
    const msg = entry.message ? String(entry.message).trim() : '';
    const code = entry.code ? String(entry.code).trim() : null;
    if (!msg && !code) return;
    if (!firstCode && code) firstCode = code;

    const parts = [];
    if (entry.section) parts.push(`[${String(entry.section).toUpperCase()}]`);
    if (entry.inum) parts.push(`Invoice ${entry.inum}`);
    if (entry.nt_num) parts.push(`Note ${entry.nt_num}`);
    if (entry.ctin) parts.push(`GSTIN ${entry.ctin}`);
    if (code) parts.push(`(${code})`);
    if (msg) parts.push(msg);

    const formatted = parts.join(' ').trim();
    if (formatted && !seen.has(formatted)) {
      seen.add(formatted);
      items.push({ ...entry, formatted });
    }
  };

  const skipWalkKeys = new Set([
    'error_msg',
    'err_msg',
    'message',
    'error_cd',
    'err_cd',
    'ctin',
    'stin',
    'inum',
    'inv_num',
    'nt_num',
    'ntnum'
  ]);

  const walk = (node, section = null, parentMeta = {}) => {
    if (!node || typeof node !== 'object' || items.length >= limit) return;

    if (Array.isArray(node)) {
      for (const el of node) {
        walk(el, section, parentMeta);
        if (items.length >= limit) break;
      }
      return;
    }

    const meta = {
      ctin: node.ctin || node.stin || parentMeta.ctin || null,
      inum: node.inum || node.inv_num || parentMeta.inum || null,
      nt_num: node.nt_num || node.ntnum || parentMeta.nt_num || null
    };

    const msg =
      node.error_msg ||
      node.err_msg ||
      node.message ||
      node.error?.error_msg ||
      node.error?.message ||
      null;
    const code = node.error_cd || node.err_cd || node.error?.error_cd || null;
    if (msg || code) {
      pushItem({ section, ...meta, code, message: msg });
    }

    for (const [key, val] of Object.entries(node)) {
      if (skipWalkKeys.has(key)) continue;
      if (val && typeof val === 'object') {
        const nextSection = section || (Array.isArray(val) ? key : null);
        walk(val, nextSection, meta);
      }
    }
  };

  walk(report);

  const summaryText = items.length > 0 ? items.map((item) => item.formatted).join('; ') : null;
  return { items, firstCode, summaryText };
}

module.exports = {
  extractPortalErrorReportDetails
};

