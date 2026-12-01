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

  let eligibleItc = 0;
  const itcAvl = inner.itc_elg?.itc_avl;
  if (Array.isArray(itcAvl)) {
    for (const row of itcAvl) {
      eligibleItc += toNum(row.iamt) + toNum(row.camt) + toNum(row.samt) + toNum(row.csamt);
    }
  }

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
    totalItc: Math.round(eligibleItc * 100) / 100,
    summary: {
      outwardTaxable,
      outwardTax,
      outwardIgst,
      outwardCgst,
      outwardSgst,
      outwardCess,
      eligibleItc: Math.round(eligibleItc * 100) / 100
    },
    sections: {
      table31_outwardSupplies: sup,
      table32_interStateSupplies: inner.inter_sup || {},
      table4_itcEligible: Array.isArray(itcAvl) ? itcAvl : [],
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
 */
function mapGstr3bAutoLiabResponse(response) {
  const inner = extractInnerData(response);
  const secSum = inner.sec_sum || inner.r3bautopop?.sec_sum || inner.sections || [];

  let totalTaxableAmount = 0;
  let totalTax = 0;
  if (Array.isArray(secSum)) {
    for (const sec of secSum) {
      totalTaxableAmount += toNum(sec.txval);
      totalTax += toNum(sec.iamt) + toNum(sec.camt) + toNum(sec.samt) + toNum(sec.csamt);
    }
  }

  return {
    success: true,
    applicable: true,
    gstin: inner.gstin || '',
    period: inner.ret_period || '',
    totalTaxableAmount: Math.round(totalTaxableAmount * 100) / 100,
    totalTax: Math.round(totalTax * 100) / 100,
    sections: Array.isArray(secSum) ? secSum : [],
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
  mapGstr3bRetSumResponse,
  mapGstr3bOpeningBalanceResponse,
  mapGstr3bClosingBalanceResponse,
  mapGstr3bAutoLiabResponse,
  mapGstr3bRetIntResponse,
  mapGstr3bSaveResponse,
  mapGstr3bSaveOpeningBalanceResponse
};
