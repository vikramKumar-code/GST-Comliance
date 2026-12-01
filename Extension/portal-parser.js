/* global globalThis, module */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.CandidTaxPortalParser = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VALID_FORM_TYPES = [
    'ASMT-10',
    'DRC-01',
    'DRC-01A',
    'DRC-01B',
    'DRC-01C',
    'SCN',
    'REG-03',
    'ADT-01',
    'ORDER',
    'OTHERS'
  ];

  const GSTIN_RE = /\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/;
  const ARN_RFN_RE = /\b([A-Z]{2}[0-9]{2}[0-9A-Z]{9,13})\b/;

  const MONTHS = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    sept: 9,
    oct: 10,
    nov: 11,
    dec: 12
  };

  function cleanText(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeFormType(rawText) {
    const upper = cleanText(rawText).toUpperCase();
    if (!upper) return 'ASMT-10';
    if (/DRC[-\s]*0?1\s*C/.test(upper) || /RULE\s*88\s*D/.test(upper)) return 'DRC-01C';
    if (/DRC[-\s]*0?1\s*B/.test(upper) || /RULE\s*88\s*C/.test(upper)) return 'DRC-01B';
    if (/DRC[-\s]*0?1\s*A/.test(upper) || /142\s*\(\s*1A\s*\)/.test(upper)) return 'DRC-01A';
    if (/DRC[-\s]*0?1\b/.test(upper)) return 'DRC-01';
    if (/ASMT[-\s]*10\b/.test(upper) || /SCRUTINY/.test(upper)) return 'ASMT-10';
    if (/ADT[-\s]*0?1\b/.test(upper) || /\bAUDIT\b/.test(upper)) return 'ADT-01';
    if (/REG[-\s]*(?:0?3|17|31)/.test(upper)) return 'REG-03';
    if (/\bSCN\b|SHOW\s*CAUSE/.test(upper)) return 'SCN';
    if (/\bORDER\b|DRC[-\s]*0?7|ASMT[-\s]*12|ADJUDICAT/.test(upper)) return 'ORDER';
    if (VALID_FORM_TYPES.includes(upper)) return upper;
    return 'OTHERS';
  }

  function buildUtcIsoDate(year, month, day) {
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const dt = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
    if (
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day
    ) {
      return null;
    }
    return dt.toISOString();
  }

  function parsePortalDate(rawValue) {
    const text = cleanText(rawValue);
    if (!text || /^(-+|na|n\/a|nil)$/i.test(text)) return null;

    // DD/MM/YYYY or DD-MM-YYYY
    let m = text.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-]((?:19|20)\d{2})/);
    if (m) {
      return buildUtcIsoDate(Number(m[3]), Number(m[2]), Number(m[1]));
    }

    // YYYY-MM-DD
    m = text.match(/((?:19|20)\d{2})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (m) {
      return buildUtcIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    }

    // DD Mon YYYY / DD-Mon-YYYY
    m = text.match(/(\d{1,2})[\s\-]([A-Za-z]{3,4})[\s\-,]+((?:19|20)\d{2})/);
    if (m) {
      const monthNum = MONTHS[m[2].toLowerCase()];
      if (monthNum) {
        return buildUtcIsoDate(Number(m[3]), monthNum, Number(m[1]));
      }
    }

    return null;
  }

  function extractGstinFromText(text) {
    const upper = String(text || '').toUpperCase();
    const m = upper.match(GSTIN_RE);
    return m ? m[1] : null;
  }

  function extractArnOrRef(text) {
    const upper = String(text || '').toUpperCase();
    const m = upper.match(ARN_RFN_RE);
    if (!m) return null;
    // Ignore 15-char GSTINs (start with 2 digits)
    if (GSTIN_RE.test(m[1])) return null;
    return m[1];
  }

  function extractPeriodAndFy(text) {
    const str = cleanText(text);
    const fyMatch = str.match(/((?:20)\d{2}\s*[-/]\s*\d{2,4})/);
    const fy = fyMatch ? fyMatch[1].replace(/\s+/g, '').slice(0, 12) : '';

    const prdMatch = str.match(/\b(0[1-9]|1[0-2])[\/\-]?((?:19|20)\d{2})\b/);
    const period = prdMatch ? `${prdMatch[1]}${prdMatch[2]}` : '';

    return { period, fy };
  }

  function parseAmount(rawValue) {
    const cleaned = String(rawValue || '').replace(/[^\d.]/g, '');
    if (!cleaned) return 0;
    const n = Number(cleaned);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.round(n * 100) / 100;
  }

  function findHeaderColumns(headerTexts) {
    const map = {
      noticeCol: -1,
      arnCol: -1,
      typeCol: -1,
      subjectCol: -1,
      issueCol: -1,
      dueCol: -1,
      periodCol: -1,
      sectionCol: -1,
      demandCol: -1
    };

    headerTexts.forEach((raw, idx) => {
      const h = cleanText(raw).toLowerCase();
      if (!h) return;

      if (
        map.noticeCol === -1 &&
        /(notice|reference|ref\.?|case|rfn|din)\s*(?:no|number|id)?/i.test(h) &&
        !/date|due|type|status/i.test(h)
      ) {
        map.noticeCol = idx;
      }
      if (map.arnCol === -1 && /\barn\b|acknowledg/i.test(h) && !/date/i.test(h)) {
        map.arnCol = idx;
      }
      if (
        map.typeCol === -1 &&
        /(type|form|category|notice\s*type|order\s*type)/i.test(h)
      ) {
        map.typeCol = idx;
      }
      if (
        map.subjectCol === -1 &&
        /(subject|desc|description|particulars|summary|reason|title)/i.test(h)
      ) {
        map.subjectCol = idx;
      }
      if (
        map.issueCol === -1 &&
        /(issue\s*date|date\s*of\s*issue|notice\s*date|issued\s*on)/i.test(h)
      ) {
        map.issueCol = idx;
      }
      if (
        map.dueCol === -1 &&
        /(due\s*date|last\s*date|reply\s*(?:by|date)|respond\s*by|deadline)/i.test(h)
      ) {
        map.dueCol = idx;
      }
      if (map.periodCol === -1 && /(period|fy|financial\s*year)/i.test(h)) {
        map.periodCol = idx;
      }
      if (map.sectionCol === -1 && /(section|rule)/i.test(h)) {
        map.sectionCol = idx;
      }
      if (map.demandCol === -1 && /(demand|amount|total\s*tax)/i.test(h)) {
        map.demandCol = idx;
      }
    });

    return map;
  }

  function scrapeNoticeRowsFromDocument(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const tables = Array.from(doc.querySelectorAll('table'));
    const results = [];
    const seen = new Set();

    for (const table of tables) {
      const theadCells = Array.from(table.querySelectorAll('thead tr:first-child th, thead tr:first-child td'));
      let headerCells = theadCells;
      let dataRows = headerCells.length > 0 ? Array.from(table.querySelectorAll('tbody tr')) : [];
      if (headerCells.length === 0 || dataRows.length === 0) {
        const allRows = Array.from(table.querySelectorAll('tr'));
        if (allRows.length === 0) continue;
        if (headerCells.length === 0) {
          headerCells = Array.from(allRows[0].querySelectorAll('th, td'));
          dataRows = allRows.slice(1);
        } else {
          dataRows = allRows.slice(1);
        }
      }

      const cols = findHeaderColumns(headerCells.map((c) => c.textContent));
      const looksLikeNoticeTable =
        cols.noticeCol !== -1 ||
        (cols.arnCol !== -1 && (cols.typeCol !== -1 || cols.issueCol !== -1 || cols.dueCol !== -1));

      if (!looksLikeNoticeTable) continue;

      for (const row of dataRows) {
        const cells = Array.from(row.querySelectorAll('td'));
        if (cells.length < 2) continue;

        const cellAt = (idx) => (idx >= 0 && idx < cells.length ? cleanText(cells[idx].textContent) : '');
        const fullRowText = cleanText(row.textContent);

        let noticeNumber = cellAt(cols.noticeCol);
        let arn = cellAt(cols.arnCol);
        if (!noticeNumber && arn) {
          noticeNumber = arn;
        }
        if (!noticeNumber) {
          const fallbackRef = extractArnOrRef(fullRowText);
          if (fallbackRef) noticeNumber = fallbackRef;
        }

        if (!noticeNumber || noticeNumber.length < 3 || /^(action|view|download|no data|none)$/i.test(noticeNumber)) {
          continue;
        }

        const dedupeKey = noticeNumber.toUpperCase();
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const rawType = cellAt(cols.typeCol);
        const rawSubject = cellAt(cols.subjectCol);
        const formType = normalizeFormType(`${rawType} ${rawSubject} ${fullRowText}`);
        const issueDate = parsePortalDate(cellAt(cols.issueCol));
        const dueDate = parsePortalDate(cellAt(cols.dueCol));
        const { period, fy } = extractPeriodAndFy(cellAt(cols.periodCol) || fullRowText);
        const section = cellAt(cols.sectionCol).slice(0, 64);
        const demandTax = cols.demandCol !== -1 ? parseAmount(cellAt(cols.demandCol)) : 0;

        let subject = rawSubject || rawType || `${formType} Portal Notice (${noticeNumber})`;
        if (subject.length < 2) {
          subject = `${formType} Portal Notice (${noticeNumber})`;
        }

        const item = {
          noticeNumber: noticeNumber.slice(0, 64),
          arn: (arn || extractArnOrRef(fullRowText) || '').slice(0, 64),
          formType,
          section,
          period,
          fy,
          dueDate,
          subject: subject.slice(0, 200),
          description: `Imported from GST Portal: ${fullRowText}`.slice(0, 4000),
          source: 'PORTAL_EXTENSION'
        };

        if (issueDate) {
          item.issueDate = issueDate;
        }
        if (demandTax > 0) {
          item.demandBreakdown = { tax: demandTax, interest: 0, penalty: 0, fee: 0, total: demandTax };
        }

        results.push(item);
      }
    }

    return results;
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.disabled || el.readOnly) return false;
    const type = String(el.type || '').toLowerCase();
    if (type === 'hidden') return false;
    return true;
  }

  function findLoginUsernameInput(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const directSelectors = [
      '#username',
      'input[name="user_name"]',
      'input[name="username"]',
      'input[id*="user" i]',
      'input[placeholder*="Username" i]'
    ];
    for (const sel of directSelectors) {
      const el = doc.querySelector(sel);
      if (isElementVisible(el) && String(el.type || 'text').toLowerCase() !== 'password') {
        return el;
      }
    }
    return null;
  }

  function findReplyTargetInputs(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const textareas = Array.from(doc.querySelectorAll('textarea')).filter((el) => {
      if (!isElementVisible(el)) return false;
      if (el.closest && el.closest('#candidtax-gst-assistant')) return false;
      return true;
    });

    const scored = textareas.map((el) => {
      const attrs = `${el.id || ''} ${el.name || ''} ${el.placeholder || ''} ${el.getAttribute?.('aria-label') || ''}`.toLowerCase();
      let score = 1;
      if (/reply|remark|explanation|reason|submission|comment|description|justify|clarification/.test(attrs)) {
        score += 10;
      }
      if (/captcha|search/.test(attrs)) {
        score -= 100;
      }
      return { el, score };
    });

    return scored
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.el);
  }

  function extractSubmittedArnFromPage(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const nodes = Array.from(
      doc.querySelectorAll('.alert-success, [class*="success"], .modal-body, .toast, [role="alert"]')
    );
    for (const node of nodes) {
      const txt = cleanText(node.textContent);
      if (!txt) continue;
      if (/arn|reference|ack|submitted|reply/i.test(txt)) {
        const arn = extractArnOrRef(txt);
        if (arn) return arn;
      }
    }
    return null;
  }

  return {
    VALID_FORM_TYPES,
    normalizeFormType,
    parsePortalDate,
    extractGstinFromText,
    extractArnOrRef,
    extractPeriodAndFy,
    parseAmount,
    findHeaderColumns,
    scrapeNoticeRowsFromDocument,
    findLoginUsernameInput,
    findReplyTargetInputs,
    extractSubmittedArnFromPage
  };
});
