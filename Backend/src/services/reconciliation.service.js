const Bill = require('../models/Bill');
const Invoice = require('../models/Invoice');
const FinaggService = require('./finagg.service');
const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');
const { isValidPeriod } = require('../utils/gstin');

/**
 * Normalization utilities for GST matching
 */
function normalizeGstin(gstin) {
  return String(gstin || '').trim().toUpperCase();
}

function normalizeInvoiceNumber(invNum) {
  // Strip special characters like slashes, dashes, spaces and uppercase
  return String(invNum || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function roundToTwo(num) {
  return Math.round((Number(num) || 0) * 100) / 100;
}

function getPeriodDateRange(period) {
  if (!isValidPeriod(period)) {
    throw ApiError.validationError('Period must be MMYYYY format (e.g. 092026).');
  }
  const month = parseInt(period.slice(0, 2), 10);
  const year = parseInt(period.slice(2), 10);

  const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const endDate = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  return { startDate, endDate };
}

class ReconciliationService {
  /**
   * Reconcile Purchase Bills against GSTR-2B Inward Supplies
   */
  static async reconcileItc(workspaceId, period, options = {}) {
    if (!workspaceId) throw ApiError.validationError('Workspace ID is required.');

    const { startDate, endDate } = getPeriodDateRange(period);

    // ✅ FIX 1: Exclude 'Cancelled' AND 'Draft' statuses
    const bills = await Bill.find({
      workspaceId,
      billDate: { $gte: startDate, $lt: endDate },
      status: { $nin: ['Cancelled', 'Draft', 'cancelled', 'draft'] }
    }).lean();

    // 2. Fetch GSTR-2B Inward Supplies from provider/cache
    let rawGstr2b = null;
    let gstr2bAvailable = true;

    try {
      if (options.gstin) {
        rawGstr2b = await FinaggService.getReturn(
          'GSTR2B', options.gstin, period, options.token, options.username, options
        );
      }
    } catch (err) {
      if (err.code === 'DATA_NOT_AVAILABLE' || err.statusCode === 404) {
        gstr2bAvailable = false;
      } else {
        logger.warn('Failed to fetch GSTR-2B for reconciliation', { code: err.code || err.statusCode });
        gstr2bAvailable = false;
      }
    }

    // 3. Extract GSTR-2B B2B invoices
    const gstr2bInvoices = ReconciliationService._extract2bInvoices(rawGstr2b);

    // 4. Index GSTR-2B invoices by Document Type (INV/CN) + Normalized Supplier GSTIN + Normalized Document Number
    const gstr2bMap = new Map();
    for (const inv of gstr2bInvoices) {
      const docKind = inv.docSign < 0 ? 'CN' : 'INV';
      const key = `${docKind}:${normalizeGstin(inv.supplierGstin)}_${normalizeInvoiceNumber(inv.invoiceNumber)}`;
      if (gstr2bMap.has(key)) {
        const existing = gstr2bMap.get(key);
        existing.taxableAmount = roundToTwo(existing.taxableAmount + inv.taxableAmount);
        existing.cgst = roundToTwo(existing.cgst + inv.cgst);
        existing.sgst = roundToTwo(existing.sgst + inv.sgst);
        existing.igst = roundToTwo(existing.igst + inv.igst);
        existing.cess = roundToTwo((existing.cess || 0) + (inv.cess || 0));
        existing.totalTax = roundToTwo(existing.totalTax + inv.totalTax);
        existing.grandTotal = roundToTwo(existing.grandTotal + inv.grandTotal);
      } else {
        gstr2bMap.set(key, { ...inv, matched: false });
      }
    }

    // 5. Run Matching Engine
    const matched = [];
    const mismatched = [];
    const missingIn2b = [];

    let totalBooksTaxable = 0;
    let totalBooksTax = 0;
    let eligibleItcCgst = 0;
    let eligibleItcSgst = 0;
    let eligibleItcIgst = 0;
    let eligibleItcCess = 0;
    let atRiskTax = 0;

    for (const bill of bills) {
      const docType = String(bill.documentType || 'INVOICE').trim().toUpperCase();
      const billSign = docType === 'CREDIT_NOTE' ? -1 : 1;
      const docKind = billSign < 0 ? 'CN' : 'INV';

      const billTaxable = roundToTwo(billSign * Math.abs(Number(bill.subTotal || 0)));
      const billCgst = roundToTwo(billSign * Math.abs(Number(bill.totalCgst || 0)));
      const billSgst = roundToTwo(billSign * Math.abs(Number(bill.totalSgst || 0)));
      const billIgst = roundToTwo(billSign * Math.abs(Number(bill.totalIgst || 0)));
      const billCess = roundToTwo(billSign * Math.abs(Number(bill.totalCess || 0)));
      const billTax = roundToTwo(
        bill.totalTax !== undefined && bill.totalTax !== null
          ? billSign * Math.abs(Number(bill.totalTax))
          : (billCgst + billSgst + billIgst + billCess)
      );

      totalBooksTaxable = roundToTwo(totalBooksTaxable + billTaxable);
      totalBooksTax = roundToTwo(totalBooksTax + billTax);

      // ✅ FIX 2: Check if CA explicitly blocked ITC in books (Section 17(5))
      const isBookIneligible = bill.itcEligible === false;

      const billKey = `${docKind}:${normalizeGstin(bill.vendorGstin)}_${normalizeInvoiceNumber(bill.billNumber)}`;
      const g2bMatch = gstr2bMap.get(billKey);

      if (g2bMatch) {
        g2bMatch.matched = true;

        const diffTaxable = roundToTwo(Math.abs(billTaxable - g2bMatch.taxableAmount));
        const diffTax = roundToTwo(Math.abs(billTax - g2bMatch.totalTax));
        const headMismatch =
          Math.abs(billCgst - g2bMatch.cgst) > 1.0 ||
          Math.abs(billSgst - g2bMatch.sgst) > 1.0 ||
          Math.abs(billIgst - g2bMatch.igst) > 1.0;

        // Matching tolerance: <= ₹1.00 difference across total & tax heads
        if (diffTaxable <= 1.0 && diffTax <= 1.0 && !headMismatch) {
          // ITC is eligible ONLY IF GSTR-2B says yes AND Books don't block it
          const itcEligible = g2bMatch.itcEligible !== false && !isBookIneligible;

          matched.push({
            billId: bill._id, billNumber: bill.billNumber, vendorName: bill.vendorName,
            vendorGstin: bill.vendorGstin, billDate: bill.billDate, documentType: docType,
            taxableAmount: billTaxable, cgst: billCgst, sgst: billSgst, igst: billIgst, cess: billCess, totalTax: billTax,
            gstr2b: {
              taxableAmount: g2bMatch.taxableAmount, cgst: g2bMatch.cgst, sgst: g2bMatch.sgst,
              igst: g2bMatch.igst, cess: g2bMatch.cess || 0, totalTax: g2bMatch.totalTax
            },
            status: 'MATCHED',
            itcEligible,
            ...(!itcEligible && {
              itcReason: isBookIneligible
                ? 'ITC blocked under Section 17(5) in books.'
                : 'GSTR-2B marks this invoice ITC as ineligible.'
            })
          });

          if (itcEligible) {
            eligibleItcCgst = roundToTwo(eligibleItcCgst + g2bMatch.cgst);
            eligibleItcSgst = roundToTwo(eligibleItcSgst + g2bMatch.sgst);
            eligibleItcIgst = roundToTwo(eligibleItcIgst + g2bMatch.igst);
            eligibleItcCess = roundToTwo(eligibleItcCess + (g2bMatch.cess || 0));
          } else {
            atRiskTax = roundToTwo(atRiskTax + Math.abs(g2bMatch.totalTax));
          }
        } else {
          // 🔥 CHECK FOR GSTR-1A DOWNWARD MODIFICATION (for positive invoices/debits)
          const isDownwardModification =
            billSign > 0 &&
            !headMismatch &&
            g2bMatch.taxableAmount < billTaxable &&
            g2bMatch.taxableAmount > 0;

          if (isDownwardModification && !isBookIneligible) {
            const confirmedTax = g2bMatch.totalTax;
            const downwardDiffTax = roundToTwo(billTax - g2bMatch.totalTax);
            const downwardDiffTaxable = roundToTwo(billTaxable - g2bMatch.taxableAmount);

            matched.push({
              billId: bill._id, billNumber: bill.billNumber, vendorName: bill.vendorName,
              vendorGstin: bill.vendorGstin, billDate: bill.billDate, documentType: docType,
              taxableAmount: billTaxable, cgst: billCgst, sgst: billSgst, igst: billIgst, cess: billCess, totalTax: billTax,
              gstr2b: {
                taxableAmount: g2bMatch.taxableAmount, cgst: g2bMatch.cgst, sgst: g2bMatch.sgst,
                igst: g2bMatch.igst, cess: g2bMatch.cess || 0, totalTax: g2bMatch.totalTax
              },
              status: 'GSTR1A_DOWNWARD_AMENDMENT',
              itcEligible: true,
              confirmedItc: {
                cgst: g2bMatch.cgst, sgst: g2bMatch.sgst, igst: g2bMatch.igst,
                cess: g2bMatch.cess || 0, totalTax: confirmedTax
              },
              watchlist: {
                isWatchlisted: true,
                reason: 'GSTR-1A Downward Amendment detected. Monitored for subsequent period Table 5 / DRC-01C.',
                excessClaimedTaxable: downwardDiffTaxable,
                excessClaimedTax: downwardDiffTax,
                targetPeriod: 'SUBSEQUENT_TABLE_5'
              }
            });

            eligibleItcCgst = roundToTwo(eligibleItcCgst + g2bMatch.cgst);
            eligibleItcSgst = roundToTwo(eligibleItcSgst + g2bMatch.sgst);
            eligibleItcIgst = roundToTwo(eligibleItcIgst + g2bMatch.igst);
            eligibleItcCess = roundToTwo(eligibleItcCess + (g2bMatch.cess || 0));
            atRiskTax = roundToTwo(atRiskTax + Math.abs(downwardDiffTax));
          } else {
            mismatched.push({
              billId: bill._id, billNumber: bill.billNumber, vendorName: bill.vendorName,
              vendorGstin: bill.vendorGstin, billDate: bill.billDate, documentType: docType,
              taxableAmount: billTaxable, cgst: billCgst, sgst: billSgst, igst: billIgst, cess: billCess, totalTax: billTax,
              gstr2b: {
                taxableAmount: g2bMatch.taxableAmount, cgst: g2bMatch.cgst, sgst: g2bMatch.sgst,
                igst: g2bMatch.igst, cess: g2bMatch.cess || 0, totalTax: g2bMatch.totalTax
              },
              discrepancy: {
                diffTaxable,
                diffTax,
                reason: headMismatch
                  ? 'Tax head mismatch (CGST/SGST vs IGST) between purchase books and GSTR-2B'
                  : 'Taxable value or tax amount does not match GSTR-2B'
              },
              status: 'MISMATCHED_VALUE',
              itcEligible: false
            });
            atRiskTax = roundToTwo(atRiskTax + Math.abs(billTax));
          }
        }
      } else {
        // Missing in GSTR-2B
        missingIn2b.push({
          billId: bill._id, billNumber: bill.billNumber, vendorName: bill.vendorName,
          vendorGstin: bill.vendorGstin, billDate: bill.billDate, documentType: docType,
          taxableAmount: billTaxable, cgst: billCgst, sgst: billSgst, igst: billIgst, cess: billCess, totalTax: billTax,
          status: 'MISSING_IN_2B',
          reason: gstr2bAvailable
            ? 'Vendor has not filed GSTR-1 yet. ITC is blocked until reported.'
            : 'GSTR-2B data for this period is not available yet.',
          itcEligible: false
        });

        // Only add to atRisk if it was supposed to be eligible in books
        if (!isBookIneligible) {
          atRiskTax = roundToTwo(atRiskTax + Math.abs(billTax));
        }
      }
    }

    // 6. Extra in 2B
    const extraIn2b = [];
    for (const [_, inv] of gstr2bMap) {
      if (!inv.matched) {
        extraIn2b.push({
          invoiceNumber: inv.invoiceNumber, supplierGstin: inv.supplierGstin, invoiceDate: inv.invoiceDate,
          taxableAmount: inv.taxableAmount, cgst: inv.cgst, sgst: inv.sgst, igst: inv.igst, cess: inv.cess || 0,
          totalTax: inv.totalTax, grandTotal: inv.grandTotal,
          status: 'EXTRA_IN_2B',
          reason: 'Present in GSTR-2B from supplier, but missing from your purchase bills.'
        });
      }
    }

    const eligibleTotal = roundToTwo(eligibleItcCgst + eligibleItcSgst + eligibleItcIgst + eligibleItcCess);

    return {
      period,
      gstr2bAvailable,
      summary: {
        totalBooksBillsCount: bills.length,
        totalBooksTaxable,
        totalBooksTax,
        matchedCount: matched.length,
        mismatchedCount: mismatched.length,
        missingIn2bCount: missingIn2b.length,
        extraIn2bCount: extraIn2b.length,
        eligibleItc: {
          cgst: eligibleItcCgst,
          sgst: eligibleItcSgst,
          igst: eligibleItcIgst,
          cess: eligibleItcCess,
          total: eligibleTotal
        },
        atRiskItc: { total: atRiskTax }
      },
      matched, mismatched, missingIn2b, extraIn2b,
      reconciledAt: new Date().toISOString()
    };
  }

  /**
   * Calculate Estimated GST Refund or Net Tax Payable using statutory Rule 88A setoff order.
   */
  static async calculateRefundEstimate(workspaceId, period, options = {}) {
    if (!workspaceId) throw ApiError.validationError('Workspace ID is required.');

    const { startDate, endDate } = getPeriodDateRange(period);

    // ✅ FIX 1: Exclude 'Cancelled' AND 'Draft' statuses for Output Liability
    const invoices = await Invoice.find({
      workspaceId,
      invoiceDate: { $gte: startDate, $lt: endDate },
      status: { $nin: ['Cancelled', 'Draft', 'cancelled', 'draft'] }
    }).lean();

    let outputTaxable = 0;
    let outputCgst = 0;
    let outputSgst = 0;
    let outputIgst = 0;
    let outputCess = 0;

    for (const inv of invoices) {
      const sign = String(inv.documentType || 'INVOICE').trim().toUpperCase() === 'CREDIT_NOTE' ? -1 : 1;
      outputTaxable = roundToTwo(outputTaxable + sign * Math.abs(Number(inv.subTotal || 0)));
      outputCgst = roundToTwo(outputCgst + sign * Math.abs(Number(inv.totalCgst || 0)));
      outputSgst = roundToTwo(outputSgst + sign * Math.abs(Number(inv.totalSgst || 0)));
      outputIgst = roundToTwo(outputIgst + sign * Math.abs(Number(inv.totalIgst || 0)));
      outputCess = roundToTwo(outputCess + sign * Math.abs(Number(inv.totalCess || 0)));
    }
    outputTaxable = Math.max(0, outputTaxable);
    outputCgst = Math.max(0, outputCgst);
    outputSgst = Math.max(0, outputSgst);
    outputIgst = Math.max(0, outputIgst);
    outputCess = Math.max(0, outputCess);
    const outputTotalTax = roundToTwo(outputCgst + outputSgst + outputIgst + outputCess);

    // 2. Run ITC Reconciliation to get Eligible ITC
    const reconciliation = await ReconciliationService.reconcileItc(workspaceId, period, options);
    const itc = reconciliation.summary.eligibleItc;

    // 3. Statutory Rule 88A Cross-Utilization Setoff
    // Note: IGST ITC -> IGST -> CGST -> SGST; CGST ITC -> CGST -> IGST; SGST ITC -> SGST -> IGST (never CGST <-> SGST).
    let remOutIgst = outputIgst;
    let remOutCgst = outputCgst;
    let remOutSgst = outputSgst;
    let remOutCess = outputCess;

    let remItcIgst = Math.max(0, Number(itc.igst || 0));
    let remItcCgst = Math.max(0, Number(itc.cgst || 0));
    let remItcSgst = Math.max(0, Number(itc.sgst || 0));
    let remItcCess = Math.max(0, Number(itc.cess || 0));

    // Step A: Exhaust IGST ITC first (IGST -> CGST -> SGST)
    const iOnI = Math.min(remOutIgst, remItcIgst);
    remOutIgst = roundToTwo(remOutIgst - iOnI);
    remItcIgst = roundToTwo(remItcIgst - iOnI);

    const iOnC = Math.min(remOutCgst, remItcIgst);
    remOutCgst = roundToTwo(remOutCgst - iOnC);
    remItcIgst = roundToTwo(remItcIgst - iOnC);

    const iOnS = Math.min(remOutSgst, remItcIgst);
    remOutSgst = roundToTwo(remOutSgst - iOnS);
    remItcIgst = roundToTwo(remItcIgst - iOnS);

    // Step B: CGST ITC -> CGST, then remaining IGST (never SGST)
    const cOnC = Math.min(remOutCgst, remItcCgst);
    remOutCgst = roundToTwo(remOutCgst - cOnC);
    remItcCgst = roundToTwo(remItcCgst - cOnC);

    const cOnI = Math.min(remOutIgst, remItcCgst);
    remOutIgst = roundToTwo(remOutIgst - cOnI);
    remItcCgst = roundToTwo(remItcCgst - cOnI);

    // Step C: SGST ITC -> SGST, then remaining IGST (never CGST)
    const sOnS = Math.min(remOutSgst, remItcSgst);
    remOutSgst = roundToTwo(remOutSgst - sOnS);
    remItcSgst = roundToTwo(remItcSgst - sOnS);

    const sOnI = Math.min(remOutIgst, remItcSgst);
    remOutIgst = roundToTwo(remOutIgst - sOnI);
    remItcSgst = roundToTwo(remItcSgst - sOnI);

    // Step D: Cess ITC -> Cess only
    const csOnCs = Math.min(remOutCess, remItcCess);
    remOutCess = roundToTwo(remOutCess - csOnCs);
    remItcCess = roundToTwo(remItcCess - csOnCs);

    const netCgst = remOutCgst > 0 ? remOutCgst : roundToTwo(-remItcCgst);
    const netSgst = remOutSgst > 0 ? remOutSgst : roundToTwo(-remItcSgst);
    const netIgst = remOutIgst > 0 ? remOutIgst : roundToTwo(-remItcIgst);
    const netCess = remOutCess > 0 ? remOutCess : roundToTwo(-remItcCess);

    const netPayable = roundToTwo(remOutCgst + remOutSgst + remOutIgst + remOutCess);
    const surplusItc = roundToTwo(remItcCgst + remItcSgst + remItcIgst + remItcCess);
    const isRefundEligible = netPayable === 0 && surplusItc > 0;
    const netTotal = netPayable > 0 ? netPayable : roundToTwo(-surplusItc);

    return {
      period,
      outputLiability: {
        totalInvoices: invoices.length, taxable: outputTaxable,
        cgst: outputCgst, sgst: outputSgst, igst: outputIgst, cess: outputCess, total: outputTotalTax
      },
      inputTaxCredit: {
        matchedBills: reconciliation.summary.matchedCount,
        cgst: itc.cgst, sgst: itc.sgst, igst: itc.igst, cess: itc.cess || 0, total: itc.total
      },
      netPosition: {
        cgst: netCgst, sgst: netSgst, igst: netIgst, cess: netCess, total: netTotal,
        status: isRefundEligible ? 'REFUND_OR_CARRY_FORWARD' : 'TAX_PAYABLE',
        estimatedRefundAmount: surplusItc,
        estimatedTaxPayable: netPayable,
        explanation: isRefundEligible
          ? 'Eligible Input Tax Credit exceeds Output Tax Liability. You have surplus ITC eligible for refund (RFD-01) or carry forward to next month.'
          : surplusItc > 0
            ? 'Tax is payable in cash for un-offset heads (CGST & SGST ITC cannot cross-utilize each other under Rule 88A), alongside surplus carry-forward ITC.'
            : 'Output Tax Liability exceeds Input Tax Credit. Net tax is payable in cash via GSTR-3B Table 6.1.'
      },
      reconciliationSummary: reconciliation.summary,
      calculatedAt: new Date().toISOString()
    };
  }

  /**
   * Helper to parse and flatten GSTR-2B inward invoice/note records across B2B, B2BA, CDNR, CDNRA, ECOM, ECOMA.
   */
  static _extract2bInvoices(raw) {
    if (!raw || typeof raw !== 'object') return [];

    const result = [];
    const docData = raw.data?.docdata || raw.docdata || raw.data || raw;

    const extractItems = (doc) => {
      let itmTaxable = 0;
      let itmCgst = 0;
      let itmSgst = 0;
      let itmIgst = 0;
      let itmCess = 0;

      const items = doc.itms || doc.items || [];
      for (const itm of items) {
        const det = itm.itm_det || itm;
        itmTaxable += Number(det.txval || 0);
        itmCgst += Number(det.camt ?? det.cgst ?? 0);
        itmSgst += Number(det.samt ?? det.sgst ?? 0);
        itmIgst += Number(det.iamt ?? det.igst ?? 0);
        itmCess += Number(det.csamt ?? det.cess ?? 0);
      }

      if (items.length === 0) {
        itmTaxable = Number(doc.txval || 0);
        itmCgst = Number(doc.camt ?? doc.cgst ?? 0);
        itmSgst = Number(doc.samt ?? doc.sgst ?? 0);
        itmIgst = Number(doc.iamt ?? doc.igst ?? 0);
        itmCess = Number(doc.csamt ?? doc.cess ?? 0);
      }

      return { itmTaxable, itmCgst, itmSgst, itmIgst, itmCess };
    };

    const pushSupplyList = (list, childKey, isNoteGroup = false) => {
      if (!Array.isArray(list)) return;
      for (const sup of list) {
        const supplierGstin = sup.ctin || sup.stin || '';
        const children = Array.isArray(sup[childKey])
          ? sup[childKey]
          : (isNoteGroup && sup.ntty ? [sup] : []);

        for (const doc of children) {
          const ntty = String(doc.ntty || '').trim().toUpperCase();
          const docSign = isNoteGroup && ntty === 'C' ? -1 : 1;
          const { itmTaxable, itmCgst, itmSgst, itmIgst, itmCess } = extractItems(doc);

          const taxableAmount = roundToTwo(docSign * Math.abs(itmTaxable));
          const cgst = roundToTwo(docSign * Math.abs(itmCgst));
          const sgst = roundToTwo(docSign * Math.abs(itmSgst));
          const igst = roundToTwo(docSign * Math.abs(itmIgst));
          const cess = roundToTwo(docSign * Math.abs(itmCess));
          const totalTax = roundToTwo(cgst + sgst + igst + cess);
          const rawVal = doc.val !== undefined && doc.val !== null ? Math.abs(Number(doc.val) || 0) : null;
          const grandTotal = rawVal !== null
            ? roundToTwo(docSign * rawVal)
            : roundToTwo(taxableAmount + totalTax);

          const eligRaw = doc.itc_elg ?? doc.itcavl ?? 'Y';
          const itcEligible = !['N', 'NO', 'FALSE'].includes(String(eligRaw).trim().toUpperCase());

          result.push({
            supplierGstin,
            invoiceNumber: doc.inum || doc.ntnum || doc.nt_num || '',
            invoiceDate: doc.dt || doc.idt || doc.nt_dt || '',
            docSign,
            taxableAmount,
            cgst,
            sgst,
            igst,
            cess,
            totalTax,
            grandTotal,
            itcEligible
          });
        }
      }
    };

    pushSupplyList(docData?.b2b, 'inv', false);
    pushSupplyList(docData?.b2ba, 'inv', false);
    pushSupplyList(docData?.ecom, 'inv', false);
    pushSupplyList(docData?.ecoma, 'inv', false);
    pushSupplyList(docData?.cdnr, 'nt', true);
    pushSupplyList(docData?.cdnra, 'nt', true);

    return result;
  }
}

module.exports = ReconciliationService;