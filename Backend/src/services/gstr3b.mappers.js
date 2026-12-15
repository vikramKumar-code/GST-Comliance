'use strict';

/**
 * GSTR-3B Response Mappers & DTOs
 * Standardizes raw GSTN & TaxPro responses into clean, predictable contracts.
 * Never leaks sensitive taxpayer PII, credentials, or session tokens.
 */

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function sumItcBucketList(rawList) {
  const totals = { taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
  if (!rawList) return totals;
  const rows = Array.isArray(rawList) ? rawList : [rawList];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    totals.taxable = toNum(totals.taxable + Number(row.txval || 0));
    totals.igst = toNum(totals.igst + Number(row.iamt || 0));
    totals.cgst = toNum(totals.cgst + Number(row.camt || 0));
    totals.sgst = toNum(totals.sgst + Number(row.samt || 0));
    totals.cess = toNum(totals.cess + Number(row.csamt || 0));
  }
  return totals;
}

/**
 * Summarize GSTN Table 4 ITC using official `itc_net` (4C) when available,
 * or `max(0, 4A itc_avl - 4B itc_rev)`.
 */
function summarizeGstr3bItc(itc) {
  const zero = { taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
  if (!itc || typeof itc !== 'object') {
    return { gross: { ...zero }, reversed: { ...zero }, net: { ...zero } };
  }

  const avlSource = itc.itc_avl ?? (
    itc.iamt !== undefined || itc.camt !== undefined || itc.samt !== undefined || itc.csamt !== undefined
      ? itc
      : null
  );
  const gross = sumItcBucketList(avlSource);
  const reversed = sumItcBucketList(itc.itc_rev);

  const hasItcNet =
    itc.itc_net &&
    typeof itc.itc_net === 'object' &&
    ['iamt', 'camt', 'samt', 'csamt'].some((k) => Number.isFinite(Number(itc.itc_net[k])));

  const net = hasItcNet
    ? {
      taxable: gross.taxable,
      igst: Math.max(0, toNum(itc.itc_net.iamt)),
      cgst: Math.max(0, toNum(itc.itc_net.camt)),
      sgst: Math.max(0, toNum(itc.itc_net.samt)),
      cess: Math.max(0, toNum(itc.itc_net.csamt))
    }
    : {
      taxable: gross.taxable,
      igst: Math.max(0, toNum(gross.igst - reversed.igst)),
      cgst: Math.max(0, toNum(gross.cgst - reversed.cgst)),
      sgst: Math.max(0, toNum(gross.sgst - reversed.sgst)),
      cess: Math.max(0, toNum(gross.cess - reversed.cess))
    };

  return { gross, reversed, net };
}

/**
 * Extract head-wise Interest and Late Fee payable from GSTN RETSUM
 * (`tx_pmt.net_tax_pay` post-3BGC or `intr_ltfee`).
 */
function extractGstr3bInterestAndLateFee(doc) {
  const fromTxPmt = {
    igstIntr: 0,
    cgstIntr: 0,
    sgstIntr: 0,
    cessIntr: 0,
    cgstFee: 0,
    sgstFee: 0
  };

  const netPayRows = Array.isArray(doc?.tx_pmt)
    ? doc.tx_pmt
    : Array.isArray(doc?.tx_pmt?.net_tax_pay)
      ? doc.tx_pmt.net_tax_pay
      : Array.isArray(doc?.tx_pmt?.nettaxpay)
        ? doc.tx_pmt.nettaxpay
        : [];

  for (const row of netPayRows) {
    if (!row || typeof row !== 'object') continue;
    fromTxPmt.igstIntr = toNum(fromTxPmt.igstIntr + Number(row?.igst?.intr || 0));
    fromTxPmt.cgstIntr = toNum(fromTxPmt.cgstIntr + Number(row?.cgst?.intr || 0));
    fromTxPmt.sgstIntr = toNum(fromTxPmt.sgstIntr + Number(row?.sgst?.intr || 0));
    fromTxPmt.cessIntr = toNum(fromTxPmt.cessIntr + Number(row?.cess?.intr || 0));
    fromTxPmt.cgstFee = toNum(fromTxPmt.cgstFee + Number(row?.cgst?.fee || 0));
    fromTxPmt.sgstFee = toNum(fromTxPmt.sgstFee + Number(row?.sgst?.fee || 0));
  }

  const txPmtTotal = toNum(
    fromTxPmt.igstIntr +
    fromTxPmt.cgstIntr +
    fromTxPmt.sgstIntr +
    fromTxPmt.cessIntr +
    fromTxPmt.cgstFee +
    fromTxPmt.sgstFee
  );

  const intrDet = doc?.intr_ltfee?.intr_details || {};
  const ltfeeDet = doc?.intr_ltfee?.ltfee_details || {};
  const fromIntrLtfee = {
    igstIntr: Math.max(0, toNum(intrDet.iamt)),
    cgstIntr: Math.max(0, toNum(intrDet.camt)),
    sgstIntr: Math.max(0, toNum(intrDet.samt)),
    cessIntr: Math.max(0, toNum(intrDet.csamt)),
    cgstFee: Math.max(0, toNum(ltfeeDet.camt)),
    sgstFee: Math.max(0, toNum(ltfeeDet.samt))
  };

  const chosen = txPmtTotal > 0 ? fromTxPmt : fromIntrLtfee;
  const totalInterest = toNum(chosen.igstIntr + chosen.cgstIntr + chosen.sgstIntr + chosen.cessIntr);
  const totalLateFee = toNum(chosen.cgstFee + chosen.sgstFee);

  return {
    igst: { intr: chosen.igstIntr },
    cgst: { intr: chosen.cgstIntr, fee: chosen.cgstFee },
    sgst: { intr: chosen.sgstIntr, fee: chosen.sgstFee },
    cess: { intr: chosen.cessIntr },
    totalInterest,
    totalLateFee,
    total: toNum(totalInterest + totalLateFee)
  };
}

/**
 * Unwraps nested Axios/TaxPro envelope ({ success, data: { status_cd, data: { ... } } })
 */
function extractInnerData(response) {
  if (!response || typeof response !== 'object') return {};
  if (response.data && typeof response.data === 'object' && !Array.isArray(response.data)) {
    if (response.data.data && typeof response.data.data === 'object' && !Array.isArray(response.data.data)) {
      return response.data.data;
    }
    return response.data;
  }
  return response;
}

/**
 * 1. Maps raw RETSUM (Get GSTR-3B Details) response
 */
function mapGstr3bRetSumResponse(response) {
  const inner = extractInnerData(response);

  const sup = inner.sup_details?.osup_det || {};
  const outwardTaxable = toNum(sup.txval);
  const outwardIgst = toNum(sup.iamt);
  const outwardCgst = toNum(sup.camt);
  const outwardSgst = toNum(sup.samt);
  const outwardCess = toNum(sup.csamt);
  const outwardTax = outwardIgst + outwardCgst + outwardSgst + outwardCess;

  const itcAvl = inner.itc_elg?.itc_avl;
  const itcSummary = summarizeGstr3bItc(inner.itc_elg);
  const eligibleItc = toNum(
    itcSummary.net.igst + itcSummary.net.cgst + itcSummary.net.sgst + itcSummary.net.cess
  );
  const interestAndLateFee = extractGstr3bInterestAndLateFee(inner);

  const retStatus = String(inner.ret_status || inner.filing_status || response?.ret_status || response?.filing_status || '').toUpperCase();

  return {
    success: true,
    gstin: inner.gstin || '',
    period: inner.ret_period || '',
    status: retStatus || 'SAVED',
    filingStatus: retStatus || 'NOT_FILED',
    isNil: inner.isnil === 'Y',
    totalTaxableAmount: outwardTaxable,
    totalTax: outwardTax,
    totalItc: eligibleItc,
    summary: {
      outwardTaxable,
      outwardTax,
      outwardIgst,
      outwardCgst,
      outwardSgst,
      outwardCess,
      eligibleItc,
      totalInterest: interestAndLateFee.totalInterest,
      totalLateFee: interestAndLateFee.totalLateFee
    },
    interestAndLateFee,
    sections: {
      table31_outwardSupplies: sup,
      table32_interStateSupplies: inner.inter_sup || {},
      table4_itcEligible: Array.isArray(itcAvl) ? itcAvl : [],
      table4_itcSummary: itcSummary,
      table5_exemptInward: inner.inward_sup || {},
      table51_interestLateFee: inner.intr_ltfee || {}
    },
    tables: {
      sup_details: inner.sup_details || {},
      inter_sup: inner.inter_sup || {},
      itc_elg: inner.itc_elg || {},
      inward_sup: inner.inward_sup || {},
      intr_ltfee: inner.intr_ltfee || {},
      tx_pmt: inner.tx_pmt || {}
    },
    raw: response?.raw || (typeof response === 'string' ? response : null)
  };
}

/**
 * 2. Maps OPENINGBAL (Get Opening Balance for Credit Reversal) response
 */
function mapGstr3bOpeningBalanceResponse(response) {
  const inner = extractInnerData(response);

  let openBal = inner.open_bal || inner.opnbal || inner.tr;
  if (Array.isArray(openBal) && openBal.length > 0) {
    const last = openBal[openBal.length - 1];
    openBal = last.opnbal || last;
  }
  if (!openBal || typeof openBal !== 'object') {
    openBal = inner;
  }

  const igst = toNum(openBal.igst ?? openBal.i_amt ?? openBal.iamt);
  const cgst = toNum(openBal.cgst ?? openBal.c_amt ?? openBal.camt);
  const sgst = toNum(openBal.sgst ?? openBal.s_amt ?? openBal.samt);
  const cess = toNum(openBal.cess ?? openBal.cs_amt ?? openBal.csamt);

  return {
    success: true,
    applicable: true,
    gstin: inner.gstin || '',
    period: inner.ret_period || '',
    openingBalance: {
      igst,
      cgst,
      sgst,
      cess,
      totalOpeningBalance: Math.round((igst + cgst + sgst + cess) * 100) / 100
    },
    details: openBal
  };
}

/**
 * 3. Maps CLOSINGBAL (Get ITC Reversal Balance) response
 */
function mapGstr3bClosingBalanceResponse(response) {
  const inner = extractInnerData(response);

  let itcBal = inner.itc_bal || inner.clsbal || inner.closing_bal;
  if (!itcBal || typeof itcBal !== 'object') {
    itcBal = inner;
  }

  const igst = toNum(itcBal.igst ?? itcBal.i_amt ?? itcBal.iamt);
  const cgst = toNum(itcBal.cgst ?? itcBal.c_amt ?? itcBal.camt);
  const sgst = toNum(itcBal.sgst ?? itcBal.s_amt ?? itcBal.samt);
  const cess = toNum(itcBal.cess ?? itcBal.cs_amt ?? itcBal.csamt);

  return {
    success: true,
    applicable: true,
    gstin: inner.gstin || '',
    period: inner.ret_period || '',
    closingBalance: {
      igst,
      cgst,
      sgst,
      cess,
      totalClosingBalance: Math.round((igst + cgst + sgst + cess) * 100) / 100
    },
    details: itcBal
  };
}

/**
 * 4. Maps AUTOLIAB (Get GSTR-1 Liability and ITC Auto-calc Details) response
 * Supports both official GSTN `r3bautopop.liabitc` structure and legacy `sec_sum` summaries.
 */
function mapGstr3bAutoLiabResponse(response) {
  const inner = extractInnerData(response);
  const autopop = inner.r3bautopop && typeof inner.r3bautopop === 'object' ? inner.r3bautopop : null;
  const liabitc = autopop?.liabitc && typeof autopop.liabitc === 'object'
    ? autopop.liabitc
    : (inner.liabitc && typeof inner.liabitc === 'object' ? inner.liabitc : null);

  let totalTaxableAmount = 0;
  let totalTax = 0;
  let totalItc = 0;
  const sections = [];

  if (liabitc) {
    const sup = liabitc.sup_details || {};
    const supplySections = [
      { key: 'osup_3_1a', label: '3.1(a) Outward taxable supplies', node: sup.osup_3_1a?.subtotal || sup.osup_3_1a },
      { key: 'osup_3_1b', label: '3.1(b) Zero-rated outward supplies', node: sup.osup_3_1b?.subtotal || sup.osup_3_1b },
      { key: 'isup_rev', label: '3.1(d) Inward supplies liable to reverse charge', node: sup.isup_rev?.subtotal || sup.isup_rev },
      { key: 'osup_3_1_1a', label: '3.1.1(a) ECO supplies u/s 9(5)', node: sup.osup_3_1_1a?.subtotal || sup.osup_3_1_1a },
      { key: 'osup_3_1c', label: '3.1(c) Nil rated / Exempt', node: sup.osup_3_1c?.subtotal || sup.osup_3_1c },
      { key: 'osup_3_1e', label: '3.1(e) Non-GST outward supplies', node: sup.osup_3_1e?.subtotal || sup.osup_3_1e }
    ];

    for (const s of supplySections) {
      if (!s.node || typeof s.node !== 'object') continue;
      const txval = toNum(s.node.txval);
      const iamt = toNum(s.node.iamt);
      const camt = toNum(s.node.camt);
      const samt = toNum(s.node.samt);
      const csamt = toNum(s.node.csamt);
      totalTaxableAmount += txval;
      totalTax += iamt + camt + samt + csamt;
      sections.push({
        sec_nm: s.key,
        label: s.label,
        txval,
        iamt,
        camt,
        samt,
        csamt
      });
    }

    const itcAvl = liabitc.itc_elg?.itc_avl;
    if (Array.isArray(itcAvl)) {
      for (const row of itcAvl) {
        const sub = row?.subtotal && typeof row.subtotal === 'object' ? row.subtotal : row;
        totalItc += toNum(sub?.iamt) + toNum(sub?.camt) + toNum(sub?.samt) + toNum(sub?.csamt);
      }
    }
  } else {
    const secSum = inner.sec_sum || autopop?.sec_sum || inner.sections || [];
    if (Array.isArray(secSum)) {
      for (const sec of secSum) {
        totalTaxableAmount += toNum(sec.txval);
        totalTax += toNum(sec.iamt) + toNum(sec.camt) + toNum(sec.samt) + toNum(sec.csamt);
        sections.push(sec);
      }
    }
  }

  return {
    success: true,
    applicable: true,
    gstin: liabitc?.gstin || inner.gstin || '',
    period: liabitc?.ret_period || inner.ret_period || '',
    totalTaxableAmount: Math.round(totalTaxableAmount * 100) / 100,
    totalTax: Math.round(totalTax * 100) / 100,
    totalItc: Math.round(totalItc * 100) / 100,
    sections,
    dates: autopop
      ? {
          gstr1FiledDate: autopop.r1fildt || null,
          gstr2bGeneratedDate: autopop.r2bgendt || null,
          gstr3bGeneratedDate: autopop.r3bgendt || null,
          gstr1aFiledDate: autopop.r1afildt || null
        }
      : null,
    data: inner
  };
}

/**
 * 5. Maps RETINT (Get System Calculated Interest) response
 */
function mapGstr3bRetIntResponse(response) {
  const inner = extractInnerData(response);

  let intr = inner.intr_details || inner.interest || inner.int_details || inner.liab_intrchrg;
  if (!intr || typeof intr !== 'object') {
    intr = inner;
  }

  const igst = toNum(intr.igst ?? intr.i_amt ?? intr.iamt);
  const cgst = toNum(intr.cgst ?? intr.c_amt ?? intr.camt);
  const sgst = toNum(intr.sgst ?? intr.s_amt ?? intr.samt);
  const cess = toNum(intr.cess ?? intr.cs_amt ?? intr.csamt);

  return {
    success: true,
    gstin: inner.gstin || '',
    period: inner.ret_period || '',
    applicable: inner.applicable !== false,
    interest: {
      igst,
      cgst,
      sgst,
      cess,
      totalInterest: Math.round((igst + cgst + sgst + cess) * 100) / 100
    },
    breakup: inner.interestbreakup || inner.breakup || {},
    data: inner
  };
}

/**
 * 6. Maps RETSAVE (Save GSTR-3B Return to GSTN) response
 */
function mapGstr3bSaveResponse(response) {
  const inner = extractInnerData(response);
  const refId = response?.reference_id || response?.ref_id || inner?.reference_id || inner?.ref_id || '';

  return {
    success: true,
    action: 'RETSAVE',
    reference_id: refId,
    ref_id: refId,
    status: inner?.status_cd === '1' || refId ? 'UNDER_PROCESSING' : (inner?.status || 'SAVED'),
    message: inner?.message || response?.message || 'GSTR-3B return saved successfully on GST portal.',
    timestamp: new Date().toISOString(),
    data: inner
  };
}

/**
 * 7. Maps SAVEOB (Save Opening Balance for Credit Reversal) response
 */
function mapGstr3bSaveOpeningBalanceResponse(response) {
  const inner = extractInnerData(response);
  const ackNum = response?.acknum || response?.ack_num || inner?.acknum || inner?.ack_num || response?.reference_id || inner?.reference_id || '';

  return {
    success: true,
    action: 'SAVEOB',
    acknum: ackNum,
    reference_id: ackNum,
    ref_id: ackNum,
    status: ackNum ? 'SUCCESS' : (inner?.status || 'SAVED'),
    message: inner?.message || response?.message || 'Opening balance saved successfully on GST portal.',
    timestamp: new Date().toISOString(),
    data: inner
  };
}

module.exports = {
  summarizeGstr3bItc,
  extractGstr3bInterestAndLateFee,
  mapGstr3bRetSumResponse,
  mapGstr3bOpeningBalanceResponse,
  mapGstr3bClosingBalanceResponse,
  mapGstr3bAutoLiabResponse,
  mapGstr3bRetIntResponse,
  mapGstr3bSaveResponse,
  mapGstr3bSaveOpeningBalanceResponse
};
