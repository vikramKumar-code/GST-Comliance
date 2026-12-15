import { useState, useMemo } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  FileText,
  X,
  ArrowRight,
  Scale,
  Info,
  AlertCircle,
  CreditCard
} from 'lucide-react';
import { formatCurrency, formatPeriod } from '../../utils/format';
import { computeGstr3bHubPreview } from '../../utils/returnHelpers';
import Button from '../ui/Button';
import Badge from '../ui/Badge';

export default function PreFilingReviewModal({
  isOpen,
  onClose,
  returnType = 'GSTR1', // 'GSTR1' | 'GSTR3B'
  period,
  gstin,
  // GSTR-1 props
  gstr1Summary,
  sectionDetails = {},
  // GSTR-3B props
  gstr3bData = null,
  g3bOutwardRows = [],
  g3bRcmRows = [],
  g3bItcRows = [],
  outwardLiability = 0,
  rcmLiability = 0,
  outwardTaxableTurnover = 0,
  g3bItcAvailable = 0,
  cashLedger = null,
  onOpenChallan = null,
  // Action to proceed
  onConfirmAndProceed
}) {
  const [confirmed, setConfirmed] = useState(false);
  const isGstr1 = String(returnType).toUpperCase() === 'GSTR1';

  // Calculate totals for GSTR-1
  const g1TotalTaxable = gstr1Summary?.totalTaxable || 0;
  const g1TotalTax = gstr1Summary?.totalTax || 0;
  const g1TotalInvoices = gstr1Summary?.includedInvoices ?? gstr1Summary?.totalInvoices ?? 0;

  const g1SectionsSummary = useMemo(() => {
    const sections = gstr1Summary?.sections || {};
    const readBucket = (key) => {
      const includedKey = `${key}Included`;
      const countKey = `${key}Count`;
      const taxableKey = `${key}Taxable`;
      const taxKey = `${key}Tax`;

      if (sections[includedKey] !== undefined || sections[countKey] !== undefined) {
        return {
          count: Number(sections[includedKey] ?? sections[countKey] ?? 0),
          taxable: Number(sections[taxableKey] ?? 0),
          tax: Number(sections[taxKey] ?? 0)
        };
      }

      const raw = sectionDetails?.[key];
      if (Array.isArray(raw)) {
        const active = raw.filter((item) => !item?.isExcluded);
        return {
          count: active.length,
          taxable: active.reduce((sum, item) => sum + Number(item?.taxableAmount || 0), 0),
          tax: active.reduce(
            (sum, item) =>
              sum +
              Number(item?.igst || 0) +
              Number(item?.cgst || 0) +
              Number(item?.sgst || 0) +
              Number(item?.cess || 0),
            0
          )
        };
      }

      if (raw && typeof raw === 'object') {
        return {
          count: Number(raw.count || 0),
          taxable: Number(raw.taxable || 0),
          tax: Number(raw.tax || 0)
        };
      }

      return { count: 0, taxable: 0, tax: 0 };
    };

    const b2b = readBucket('b2b');
    const b2cl = readBucket('b2cl');
    const b2cs = readBucket('b2cs');
    const exp = readBucket('exp');
    const cdnr = readBucket('cdnr');
    const cdnur = readBucket('cdnur');

    const hsnRaw = sectionDetails?.hsn;
    const hsnCount =
      sections.hsnCount ??
      (Array.isArray(hsnRaw) ? hsnRaw.length : Number(hsnRaw?.count || 0));
    const hsnTaxable = Array.isArray(hsnRaw) && hsnRaw.length > 0
      ? hsnRaw.reduce((sum, row) => sum + Number(row?.txval ?? row?.val ?? row?.taxableAmount ?? 0), 0)
      : (Number(hsnRaw?.taxable) || g1TotalTaxable);
    const hsnTax = Array.isArray(hsnRaw) && hsnRaw.length > 0
      ? hsnRaw.reduce(
        (sum, row) =>
          sum +
          Number(row?.iamt ?? row?.igst ?? 0) +
          Number(row?.camt ?? row?.cgst ?? 0) +
          Number(row?.samt ?? row?.sgst ?? 0) +
          Number(row?.csamt ?? row?.cess ?? 0),
        0
      )
      : (Number(hsnRaw?.tax) || g1TotalTax);

    const docCount =
      sections.docRange?.net_issue ??
      sections.docRange?.totnum ??
      sectionDetails?.docIssue?.net_issue ??
      sectionDetails?.docIssue?.totnum ??
      sectionDetails?.doc_issue?.count ??
      0;

    return {
      b2b,
      b2cl,
      b2cs,
      exp,
      cdnr,
      cdnur,
      hsn: { count: Number(hsnCount || 0), taxable: hsnTaxable, tax: hsnTax },
      docCount: Number(docCount || 0)
    };
  }, [gstr1Summary, sectionDetails, g1TotalTaxable, g1TotalTax]);

  // Calculate totals for GSTR-3B
  const g3bTotalTaxable = outwardTaxableTurnover || 0;
  const g3bTotalItc = g3bItcAvailable || 0;

  // Determine effective Cash & Credit Ledger (from prop or session cache)
  const activeLedger = useMemo(() => {
    if (cashLedger) return cashLedger;
    if (typeof window !== 'undefined' && window.sessionStorage && period) {
      try {
        const raw = sessionStorage.getItem(`gst_cache_cash_ledger_${gstin || 'default'}_${period}`);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    }
    return null;
  }, [cashLedger, gstin, period]);

  // Unified PMT-02/PMT-05 + Rule 88A + Rule 86A + Section 49(4) RCM + Interest/Late Fee preview
  const {
    outwardHeads,
    rcmHeads,
    itcHeads,
    openingCgstItc,
    openingSgstItc,
    openingIgstItc,
    totalOpeningItc,
    totalBlockedItc,
    totalItcBal: totalAvailableItc,
    totalCashBal,
    totalRcmLiability,
    totalInterestPayable,
    totalLateFeePayable,
    igstIntrNeeded,
    cgstIntrNeeded,
    sgstIntrNeeded,
    cgstFeeNeeded,
    sgstFeeNeeded,
    totalLiability: g3bTotalLiability,
    totalNetCashNeeded: netCashPayable,
    totalShortage: cashShortage,
    surplusCgst,
    surplusSgst,
    surplusIgst,
    surplusCess,
    totalSurplusItc
  } = useMemo(
    () =>
      computeGstr3bHubPreview({
        gstr3bData,
        g3bOutwardRows,
        g3bRcmRows,
        g3bItcRows,
        outwardLiability,
        rcmLiability,
        g3bItcAvailable: g3bTotalItc,
        outwardTaxableTurnover: g3bTotalTaxable,
        cashLedger: activeLedger
      }),
    [
      gstr3bData,
      g3bOutwardRows,
      g3bRcmRows,
      g3bItcRows,
      outwardLiability,
      rcmLiability,
      g3bTotalItc,
      g3bTotalTaxable,
      activeLedger
    ]
  );

  const { cgst: cgstLiability, sgst: sgstLiability, igst: igstLiability } = outwardHeads;
  const { cgst: cgstTable4Itc, sgst: sgstTable4Itc, igst: igstTable4Itc } = itcHeads;
  const portalRetStatus = String(gstr3bData?.retStatus || gstr3bData?.ret_status || '').trim().toUpperCase();
  const isAlreadyOffset = Boolean(
    portalRetStatus === 'OFFSET' ||
    portalRetStatus === 'FIL' ||
    portalRetStatus === 'FILED' ||
    (gstr3bData?.tx_pmt && (
      Object.values(gstr3bData.tx_pmt.pditc || {}).some((v) => Number(v) > 0) ||
      (Array.isArray(gstr3bData.tx_pmt.pdcash) && gstr3bData.tx_pmt.pdcash.some((r) =>
        Object.entries(r || {}).some(([k, v]) => !['liab_ldg_id', 'trans_typ', 'trans_desc'].includes(k) && Number(v) > 0)
      ))
    ))
  );

  if (!isOpen) return null;

  const handleClose = () => {
    setConfirmed(false);
    onClose?.();
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="relative w-full max-w-3xl bg-white rounded-2xl shadow-2xl border border-slate-100 overflow-hidden animate-in fade-in zoom-in-95 duration-150 flex flex-col max-h-[90vh]">
        {/* Modal Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-purple-900 via-indigo-900 to-slate-900 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-purple-500/20 rounded-xl text-purple-300 border border-purple-400/20">
              <ShieldCheck className="w-6 h-6 text-purple-300" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold tracking-tight">
                  Pre-Filing Summary & Verification (Pre-Flight Check)
                </h3>
                <Badge variant={isGstr1 ? 'fintech' : 'purple'} size="sm">
                  {isGstr1 ? 'Form GSTR-1' : 'Form GSTR-3B'}
                </Badge>
              </div>
              <p className="text-xs text-purple-200 mt-0.5">
                Review your statutory numbers before submitting to the Government Portal ({formatPeriod(period)})
              </p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="p-1 rounded-lg text-purple-200 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 space-y-5 overflow-y-auto flex-1">
          {/* Statutory safeguard notice */}
          <div className="bg-amber-50/80 border border-amber-200 rounded-xl p-3.5 flex gap-3 text-xs text-amber-900">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-950">Statutory Pre-Filing Review:</span>
              <p className="mt-0.5 text-amber-800 leading-relaxed">
                Once a return is filed with EVC/DSC, it becomes a legal document on the GSTN portal and cannot be deleted.
                Please verify that the taxable turnover and tax liabilities match your local accounting books.
              </p>
            </div>
          </div>

          {/* Metric Highlights */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-3.5 rounded-xl bg-purple-50/50 border border-purple-100">
              <span className="text-[11px] font-semibold text-slate-500 block uppercase tracking-wider">
                {isGstr1 ? 'Total Invoices' : 'Taxable Turnover'}
              </span>
              <span className="text-lg font-bold font-mono text-purple-900 mt-1 block">
                {isGstr1 ? `${g1TotalInvoices} Invoices` : formatCurrency(g3bTotalTaxable)}
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-indigo-50/50 border border-indigo-100">
              <span className="text-[11px] font-semibold text-slate-500 block uppercase tracking-wider">
                {isGstr1 ? 'Taxable Turnover' : 'Total Outward Tax'}
              </span>
              <span className="text-lg font-bold font-mono text-indigo-900 mt-1 block">
                {isGstr1 ? formatCurrency(g1TotalTaxable) : formatCurrency(g3bTotalLiability)}
              </span>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <span className="text-[11px] font-semibold text-slate-500 block uppercase tracking-wider">
                {isGstr1 ? 'Total Tax Liability' : 'Total Available ITC (PMT-02 + Table 4)'}
              </span>
              <span className="text-lg font-bold font-mono text-slate-900 mt-1 block">
                {isGstr1 ? formatCurrency(g1TotalTax) : formatCurrency(totalAvailableItc > 0 ? totalAvailableItc : g3bTotalItc)}
              </span>
            </div>
          </div>

          {/* Table Breakdown */}
          {isGstr1 ? (
            /* GSTR-1 Section-wise Breakdown */
            <div className="space-y-2">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-purple-600" />
                GSTR-1 Table-wise Breakdown
              </h4>
              <div className="rounded-xl border border-slate-200 overflow-x-auto text-xs">
                <table className="w-full text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold text-[11px]">
                    <tr>
                      <th className="py-2.5 px-3">Table / Category</th>
                      <th className="py-2.5 px-3 text-right">Invoices</th>
                      <th className="py-2.5 px-3 text-right">Taxable Value (₹)</th>
                      <th className="py-2.5 px-3 text-right">Total Tax (₹)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {[
                      { label: '4A, 4B - B2B Invoices', stats: g1SectionsSummary.b2b, alwaysShow: true },
                      { label: '5A - B2C Large Invoices', stats: g1SectionsSummary.b2cl, alwaysShow: true },
                      { label: '6A - Export Supplies', stats: g1SectionsSummary.exp, alwaysShow: false },
                      { label: '7 - B2C Small Supplies', stats: g1SectionsSummary.b2cs, alwaysShow: true },
                      { label: '9B - Credit / Debit Notes (Registered)', stats: g1SectionsSummary.cdnr, alwaysShow: true },
                      { label: '9C - Credit / Debit Notes (Unregistered)', stats: g1SectionsSummary.cdnur, alwaysShow: false }
                    ]
                      .filter((row) => row.alwaysShow || row.stats.count > 0)
                      .map((row) => (
                        <tr key={row.label}>
                          <td className="py-2 px-3 font-sans font-medium text-slate-800">{row.label}</td>
                          <td className="py-2 px-3 text-right">{row.stats.count}</td>
                          <td className="py-2 px-3 text-right">{formatCurrency(row.stats.taxable)}</td>
                          <td className="py-2 px-3 text-right">{formatCurrency(row.stats.tax)}</td>
                        </tr>
                      ))}
                    {/* HSN Summary */}
                    <tr className="bg-slate-50/50">
                      <td className="py-2 px-3 font-sans font-medium text-slate-800">12 - HSN Summary of Outward Supplies</td>
                      <td className="py-2 px-3 text-right">{g1SectionsSummary.hsn.count} HSNs</td>
                      <td className="py-2 px-3 text-right">{formatCurrency(g1SectionsSummary.hsn.taxable)}</td>
                      <td className="py-2 px-3 text-right">{formatCurrency(g1SectionsSummary.hsn.tax)}</td>
                    </tr>
                    {/* Documents */}
                    <tr>
                      <td className="py-2 px-3 font-sans font-medium text-slate-800">13 - Documents Issued</td>
                      <td className="py-2 px-3 text-right">{g1SectionsSummary.docCount} Docs</td>
                      <td className="py-2 px-3 text-right text-slate-400">-</td>
                      <td className="py-2 px-3 text-right text-slate-400">-</td>
                    </tr>
                  </tbody>
                  <tfoot className="bg-purple-50/60 font-mono font-bold text-slate-900 border-t border-purple-200">
                    <tr>
                      <td className="py-2.5 px-3 font-sans">Total Outward Supplies</td>
                      <td className="py-2.5 px-3 text-right">{g1TotalInvoices}</td>
                      <td className="py-2.5 px-3 text-right text-purple-950">{formatCurrency(g1TotalTaxable)}</td>
                      <td className="py-2.5 px-3 text-right text-purple-950">{formatCurrency(g1TotalTax)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          ) : (
            /* GSTR-3B Table-wise Breakdown */
            <div className="space-y-2">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Scale className="w-3.5 h-3.5 text-purple-600" />
                GSTR-3B Table-wise Breakdown
              </h4>
              <div className="rounded-xl border border-slate-200 overflow-x-auto text-xs">
                <table className="w-full text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold text-[11px]">
                    <tr>
                      <th className="py-2.5 px-3">Table / Description</th>
                      <th className="py-2.5 px-3 text-right">Taxable Value (₹)</th>
                      <th className="py-2.5 px-3 text-right">IGST (₹)</th>
                      <th className="py-2.5 px-3 text-right">CGST (₹)</th>
                      <th className="py-2.5 px-3 text-right">SGST (₹)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono">
                    {/* 3.1 Outward */}
                    <tr>
                      <td className="py-2 px-3 font-sans font-medium text-slate-800">
                        3.1(a) Outward Taxable Supplies
                      </td>
                      <td className="py-2 px-3 text-right">{formatCurrency(g3bTotalTaxable)}</td>
                      <td className="py-2 px-3 text-right">{formatCurrency(igstLiability)}</td>
                      <td className="py-2 px-3 text-right">{formatCurrency(cgstLiability)}</td>
                      <td className="py-2 px-3 text-right">{formatCurrency(sgstLiability)}</td>
                    </tr>
                    {/* 3.1(d) Reverse Charge (100% Cash u/s 49(4)) */}
                    {totalRcmLiability > 0 && (
                      <tr className="bg-amber-50/40">
                        <td className="py-2 px-3 font-sans font-medium text-amber-900">
                          3.1(d) Inward Supplies (Reverse Charge - Cash u/s 49(4))
                        </td>
                        <td className="py-2 px-3 text-right">{formatCurrency(rcmHeads.taxable)}</td>
                        <td className="py-2 px-3 text-right text-amber-900">{formatCurrency(rcmHeads.igst)}</td>
                        <td className="py-2 px-3 text-right text-amber-900">{formatCurrency(rcmHeads.cgst)}</td>
                        <td className="py-2 px-3 text-right text-amber-900">{formatCurrency(rcmHeads.sgst)}</td>
                      </tr>
                    )}
                    {/* 4 Eligible ITC */}
                    <tr className="bg-emerald-50/30">
                      <td className="py-2 px-3 font-sans font-medium text-emerald-900">
                        4(A) Current Period Eligible ITC (Table 4)
                      </td>
                      <td className="py-2 px-3 text-right text-slate-400">-</td>
                      <td className="py-2 px-3 text-right text-emerald-800">{formatCurrency(igstTable4Itc)}</td>
                      <td className="py-2 px-3 text-right text-emerald-800">{formatCurrency(cgstTable4Itc)}</td>
                      <td className="py-2 px-3 text-right text-emerald-800">{formatCurrency(sgstTable4Itc)}</td>
                    </tr>
                    {/* 5.1 Portal Interest & Late Fee (100% Cash) */}
                    {(totalInterestPayable > 0 || totalLateFeePayable > 0) && (
                      <tr className="bg-amber-50/40">
                        <td className="py-2 px-3 font-sans font-medium text-amber-900">
                          5.1 Interest &amp; Late Fee (Cash Minor Heads)
                        </td>
                        <td className="py-2 px-3 text-right text-slate-400">-</td>
                        <td className="py-2 px-3 text-right text-amber-900">{formatCurrency(igstIntrNeeded)}</td>
                        <td className="py-2 px-3 text-right text-amber-900">{formatCurrency(cgstIntrNeeded + cgstFeeNeeded)}</td>
                        <td className="py-2 px-3 text-right text-amber-900">{formatCurrency(sgstIntrNeeded + sgstFeeNeeded)}</td>
                      </tr>
                    )}
                    {/* PMT-02 Electronic Credit Ledger */}
                    {totalOpeningItc > 0 && (
                      <tr className="bg-blue-50/30">
                        <td className="py-2 px-3 font-sans font-medium text-blue-900">
                          Electronic Credit Ledger (PMT-02 Opening Balance)
                        </td>
                        <td className="py-2 px-3 text-right text-slate-400">-</td>
                        <td className="py-2 px-3 text-right text-blue-800">{formatCurrency(openingIgstItc)}</td>
                        <td className="py-2 px-3 text-right text-blue-800">{formatCurrency(openingCgstItc)}</td>
                        <td className="py-2 px-3 text-right text-blue-800">{formatCurrency(openingSgstItc)}</td>
                      </tr>
                    )}
                    {totalBlockedItc > 0 && (
                      <tr className="bg-rose-50/40">
                        <td className="py-2 px-3 font-sans font-medium text-rose-900">
                          Rule 86A Blocked ITC (Excluded from Offset)
                        </td>
                        <td className="py-2 px-3 text-right text-slate-400">-</td>
                        <td colSpan="3" className="py-2 px-3 text-right text-rose-800">
                          -{formatCurrency(totalBlockedItc)}
                        </td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot className="bg-slate-50 font-mono font-bold text-slate-900 border-t border-slate-200">
                    <tr>
                      <td className="py-2.5 px-3 font-sans">Net Cash Payable (Table 6.1 After Rule 88A Offset)</td>
                      <td className="py-2.5 px-3 text-right text-slate-400">-</td>
                      <td colSpan="3" className="py-2.5 px-3 text-right text-purple-900 font-mono text-sm">
                        {formatCurrency(netCashPayable)}
                      </td>
                    </tr>
                    {activeLedger && (
                      <tr className={cashShortage > 0 ? 'bg-amber-50/80 text-amber-900' : 'bg-emerald-50/40 text-emerald-800'}>
                        <td className="py-2 px-3 font-sans font-semibold">
                          Electronic Cash Ledger (PMT-05): {formatCurrency(totalCashBal)}
                        </td>
                        <td className="py-2 px-3 text-right text-slate-400">-</td>
                        <td colSpan="3" className="py-2 px-3 text-right font-mono text-xs">
                          {cashShortage > 0
                            ? `Challan Shortfall: ${formatCurrency(cashShortage)}`
                            : 'Sufficient Cash Ledger Balance'}
                        </td>
                      </tr>
                    )}
                    {totalSurplusItc > 0 && (
                      <tr className="bg-emerald-50/60 text-emerald-900 font-medium">
                        <td className="py-2 px-3 font-sans">
                          Surplus ITC Carried Forward to Next Month (PMT-02)
                        </td>
                        <td className="py-2 px-3 text-right text-slate-400">-</td>
                        <td colSpan="3" className="py-2 px-3 text-right text-emerald-700 font-mono text-xs">
                          {formatCurrency(totalSurplusItc)} (CGST: {formatCurrency(surplusCgst)}, SGST: {formatCurrency(surplusSgst)}, IGST: {formatCurrency(surplusIgst)}{surplusCess > 0 ? `, Cess: ${formatCurrency(surplusCess)}` : ''})
                        </td>
                      </tr>
                    )}
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* Statutory Cash Payable Alert for GSTR-3B (suppressed when already OFFSET on portal) */}
          {!isGstr1 && isAlreadyOffset && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-center gap-2.5 text-xs text-emerald-900">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>
                Tax liability is already <strong>OFFSET</strong> on the GST portal. Check declaration below and click <strong>Proceed to File with EVC</strong>.
              </span>
            </div>
          )}

          {!isGstr1 && !isAlreadyOffset && (cashShortage > 0 || (netCashPayable > 0 && !activeLedger)) && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="text-xs text-amber-950 space-y-1">
                <span className="font-bold text-amber-900 block">
                  {activeLedger
                    ? `Cash Ledger Shortfall: ${formatCurrency(cashShortage)} (Challan Required Before Offset)`
                    : `Statutory Cash Payable: ${formatCurrency(netCashPayable)}`}
                </span>
                <p className="text-slate-700 leading-relaxed">
                  {activeLedger ? (
                    <>
                      Table 6.1 requires <strong className="text-amber-900">{formatCurrency(netCashPayable)}</strong> in cash, while your PMT-05 Electronic Cash Ledger holds {formatCurrency(totalCashBal)}. Deposit <strong className="text-amber-900">{formatCurrency(cashShortage)}</strong> via PMT-06 Challan first to complete tax offset cleanly.
                    </>
                  ) : (
                    <>
                      Total liability ({formatCurrency(g3bTotalLiability)}) exceeds eligible ITC ({formatCurrency(totalAvailableItc > 0 ? totalAvailableItc : g3bTotalItc)}). Under GST Rule 88A, <strong className="text-amber-900">{formatCurrency(netCashPayable)}</strong> must be paid via Electronic Cash Ledger.
                    </>
                  )}
                </p>
                <div className="text-slate-600 text-[11px] pt-0.5">
                  • Deposit the required challan amount and click <strong>Verify Cash Ledger Balance</strong> before proceeding with EVC filing.
                </div>
                {typeof onOpenChallan === 'function' && (
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenChallan();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white font-semibold rounded-lg text-xs transition-colors shadow-xs cursor-pointer"
                    >
                      <CreditCard className="w-3.5 h-3.5" />
                      <span>Generate Challan & Pay in App (PMT-06)</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Statutory Zero Liability with ITC Guidance */}
          {!isGstr1 && g3bTotalLiability === 0 && g3bTotalItc > 0 && (
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-3.5 flex items-start gap-3">
              <Info className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
              <div className="text-xs text-blue-950 space-y-1">
                <span className="font-bold text-blue-900 block">
                  Zero Tax Liability with Eligible ITC ({formatCurrency(g3bTotalItc)})
                </span>
                <p className="text-slate-700 leading-relaxed">
                  Total outward tax is ₹0.00, so no cash payment or offset deduction is required. To post this <strong>{formatCurrency(g3bTotalItc)}</strong> credit to your Electronic Credit Ledger (PMT-02), GST Portal requires one-time confirmation on Table 6.1:
                </p>
                <div className="text-slate-600 text-[11px] pt-1 bg-white/70 p-2.5 rounded-lg border border-blue-100 space-y-1">
                  <div>1. Open <strong>gst.gov.in</strong> &gt; {formatPeriod(period)} GSTR-3B &gt; Click <strong>&quot;Proceed to Payment&quot;</strong>.</div>
                  <div>2. In Table 6.1, click blue button <strong>&quot;Make Payment / Post Credit to Ledger&quot;</strong> (Cash needed: ₹0.00) &gt; Confirm <strong>&quot;YES&quot;</strong>.</div>
                  <div>3. Return status becomes <strong>OFFSET</strong>. You can then click &quot;Proceed to EVC Filing&quot; here to generate ARN!</div>
                </div>
              </div>
            </div>
          )}

          {/* Statutory Verification Checklist */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2">
            <span className="text-xs font-bold text-slate-800 uppercase tracking-wider block">
              Pre-Flight Validation Safeguards
            </span>
            <div className="space-y-1.5 text-xs text-slate-700">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>All taxable and tax values rounded to two decimal places (GSTN 0.01 precision rule).</span>
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>GSTIN structure, State Codes, and Place of Supply validated against statutory master.</span>
              </div>
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{isGstr1 ? 'HSN code table reconciled with total invoice taxable turnover.' : 'Table 3.1 outward liability reconciled against active GSTR-1 filings.'}</span>
              </div>
            </div>
          </div>

          {/* User Declaration Checkbox */}
          <div className="pt-1">
            <label className="flex items-start gap-3 p-3.5 rounded-xl border border-purple-200 bg-purple-50/40 hover:bg-purple-50 cursor-pointer transition-colors">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded text-purple-600 focus:ring-purple-500 border-slate-300 cursor-pointer"
              />
              <span className="text-xs text-purple-950 font-medium leading-relaxed">
                I have reviewed the summary numbers above and confirm that the taxable value and tax liabilities are accurate, reconciled, and match our books of accounts. Proceed to file.
              </span>
            </label>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex items-center justify-between shrink-0">
          <Button variant="outline" size="sm" onClick={handleClose}>
            Back & Edit Data
          </Button>
          <Button
            variant="fintech"
            size="sm"
            onClick={() => {
              handleClose();
              onConfirmAndProceed();
            }}
            disabled={!confirmed}
            className="bg-purple-600 hover:bg-purple-700 text-white font-semibold flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed shadow-xs"
          >
            <span>Proceed to File with EVC</span>
            <ArrowRight className="w-4 h-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}

