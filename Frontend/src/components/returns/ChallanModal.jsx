import { useState, useRef, useEffect } from 'react';
import {
  CreditCard,
  Copy,
  Check,
  ExternalLink,
  ShieldCheck,
  RefreshCw,
  AlertCircle,
  X,
  CheckCircle2,
  QrCode
} from 'lucide-react';
import { generateChallan, getCashLedgerBalance } from '../../api/returns.api';
import { formatCurrency } from '../../utils/format';
import Button from '../ui/Button';

export default function ChallanModal({
  isOpen,
  onClose,
  gstin,
  period,
  outwardLiability = 0,
  taxBreakdown = null,
  onBalanceUpdated,
  onProceedToFile
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);
  const [cpinData, setCpinData] = useState(null);
  const [verifyingBalance, setVerifyingBalance] = useState(false);
  const [balanceStatus, setBalanceStatus] = useState(null);
  const [forceChallan, setForceChallan] = useState(false);
  const [prevModalKey, setPrevModalKey] = useState(`${Boolean(isOpen)}:${period || ''}`);

  const modalKey = `${Boolean(isOpen)}:${period || ''}`;
  if (modalKey !== prevModalKey) {
    setPrevModalKey(modalKey);
    if (!isOpen) {
      setError(null);
      setCopied(false);
      setCpinData(null);
      setBalanceStatus(null);
      setForceChallan(false);
    }
  }

  if (!isOpen) return null;

  const effectiveOutward = Math.max(0, Math.round(Number(outwardLiability || 0)));
  const ceilInt = (v) => Math.max(0, Math.ceil(Number(v || 0)));
  const minorHeads = taxBreakdown?.shortfallHeads || null;

  const defaultCgstTax = forceChallan && effectiveOutward > 0
    ? Math.round(effectiveOutward / 2)
    : ceilInt(minorHeads?.cgst?.tx ?? (taxBreakdown?.cgst != null ? taxBreakdown.cgst : (effectiveOutward > 0 ? effectiveOutward / 2 : 0)));
  const defaultSgstTax = forceChallan && effectiveOutward > 0
    ? Math.max(0, effectiveOutward - defaultCgstTax)
    : ceilInt(minorHeads?.sgst?.tx ?? (taxBreakdown?.sgst != null ? taxBreakdown.sgst : (effectiveOutward > 0 ? effectiveOutward - defaultCgstTax : 0)));

  const cgstIntrAmt = forceChallan ? 0 : ceilInt(minorHeads?.cgst?.intr);
  const cgstFeeAmt = forceChallan ? 0 : ceilInt(minorHeads?.cgst?.fee);
  const sgstIntrAmt = forceChallan ? 0 : ceilInt(minorHeads?.sgst?.intr);
  const sgstFeeAmt = forceChallan ? 0 : ceilInt(minorHeads?.sgst?.fee);
  const igstIntrAmt = forceChallan ? 0 : ceilInt(minorHeads?.igst?.intr);
  const cessIntrAmt = forceChallan ? 0 : ceilInt(minorHeads?.cess?.intr);

  const cgstTaxAmt = defaultCgstTax;
  const sgstTaxAmt = defaultSgstTax;
  const igstTaxAmt = forceChallan ? 0 : ceilInt(minorHeads?.igst?.tx ?? taxBreakdown?.igst);
  const cessTaxAmt = forceChallan ? 0 : ceilInt(minorHeads?.cess?.tx ?? taxBreakdown?.cess);

  const cgstAmt = cgstTaxAmt + cgstIntrAmt + cgstFeeAmt;
  const sgstAmt = sgstTaxAmt + sgstIntrAmt + sgstFeeAmt;
  const igstAmt = igstTaxAmt + igstIntrAmt;
  const cessAmt = cessTaxAmt + cessIntrAmt;
  // Always keep head-wise total exact to pass GSTN PMT-06 validation
  const totalAmt = cgstAmt + sgstAmt + igstAmt + cessAmt;

  const handleGenerate = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await generateChallan({
        gstin,
        chln_rsn: 'AOP',
        payment_mod: 'NER',
        cgst_tax_amt: cgstTaxAmt,
        ...(cgstIntrAmt > 0 ? { cgst_intr_amt: cgstIntrAmt } : {}),
        ...(cgstFeeAmt > 0 ? { cgst_fee_amt: cgstFeeAmt } : {}),
        cgst_tot_amt: cgstAmt,
        sgst_tax_amt: sgstTaxAmt,
        ...(sgstIntrAmt > 0 ? { sgst_intr_amt: sgstIntrAmt } : {}),
        ...(sgstFeeAmt > 0 ? { sgst_fee_amt: sgstFeeAmt } : {}),
        sgst_tot_amt: sgstAmt,
        igst_tax_amt: igstTaxAmt,
        ...(igstIntrAmt > 0 ? { igst_intr_amt: igstIntrAmt } : {}),
        igst_tot_amt: igstAmt,
        cess_tax_amt: cessTaxAmt,
        ...(cessIntrAmt > 0 ? { cess_intr_amt: cessIntrAmt } : {}),
        cess_tot_amt: cessAmt,
        total_amt: totalAmt
      });

      const merged = { ...(res && typeof res === 'object' ? res : {}), ...(res?.data && typeof res.data === 'object' ? res.data : {}) };
      setCpinData(merged);
    } catch (err) {
      setError(err?.message || 'Could not generate Challan. Please verify your portal session.');
    } finally {
      setLoading(false);
    }
  };

  const handleCopyCpin = () => {
    const cpin = cpinData?.cpin || cpinData?.CPIN;
    if (cpin) {
      navigator.clipboard?.writeText(String(cpin));
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 2000);
    }
  };

  const handleVerifyBalance = async () => {
    setVerifyingBalance(true);
    setBalanceStatus(null);
    try {
      const res = await getCashLedgerBalance(period, { forceSync: true });
      const cash = res?.cash_bal || res?.cur_bal?.cash_bal || res?.data?.cash_bal || res?.data?.cur_bal?.cash_bal || {};
      const cgstBal = Number(cash?.cgst?.tx || 0);
      const sgstBal = Number(cash?.sgst?.tx || 0);
      const igstBal = Number(cash?.igst?.tx || 0);
      const cessBal = Number(cash?.cess?.tx || 0);
      const cgstFeeBal = Number(cash?.cgst?.fee || 0);
      const sgstFeeBal = Number(cash?.sgst?.fee || 0);
      const cgstIntrBal = Number(cash?.cgst?.intr ?? cash?.cgst?.int ?? 0);
      const sgstIntrBal = Number(cash?.sgst?.intr ?? cash?.sgst?.int ?? 0);
      const igstIntrBal = Number(cash?.igst?.intr ?? cash?.igst?.int ?? 0);
      const cessIntrBal = Number(cash?.cess?.intr ?? cash?.cess?.int ?? 0);

      const okMinor =
        cgstBal >= cgstTaxAmt &&
        sgstBal >= sgstTaxAmt &&
        igstBal >= igstTaxAmt &&
        cessBal >= cessTaxAmt &&
        cgstFeeBal >= cgstFeeAmt &&
        sgstFeeBal >= sgstFeeAmt &&
        cgstIntrBal >= cgstIntrAmt &&
        sgstIntrBal >= sgstIntrAmt &&
        igstIntrBal >= igstIntrAmt &&
        cessIntrBal >= cessIntrAmt;

      if (okMinor) {
        setBalanceStatus({
          verified: true,
          message: `Cash Ledger Verified! CGST: ₹${cgstBal}, SGST: ₹${sgstBal}, IGST: ₹${igstBal}${cgstFeeBal + sgstFeeBal > 0 ? `, Late Fee: ₹${cgstFeeBal + sgstFeeBal}` : ''}. Sufficient balance available.`
        });
        if (typeof onBalanceUpdated === 'function') {
          onBalanceUpdated(res);
        }
      } else {
        setBalanceStatus({
          verified: false,
          message: `Current Cash Balance: CGST ₹${cgstBal}, SGST ₹${sgstBal}, IGST ₹${igstBal}, Cess ₹${cessBal}${cgstFeeAmt + sgstFeeAmt > 0 ? `, Fee ₹${cgstFeeBal}/${sgstFeeBal}` : ''}. Payment may take 1-2 minutes to reflect on GST portal.`
        });
      }
    } catch (err) {
      setBalanceStatus({
        verified: false,
        message: err?.message || 'Could not fetch cash ledger balance.'
      });
    } finally {
      setVerifyingBalance(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150">
      <div className="relative w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-purple-700 via-indigo-700 to-purple-800 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center">
              <CreditCard className="w-5 h-5 text-white" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Generate GST Challan (PMT-06)</h3>
              <p className="text-xs text-purple-200">Official GSTN In-App Challan & E-Payment Flow</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-4 overflow-y-auto">
          {error && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Tax Breakdown Table */}
          <div className="rounded-xl border border-slate-200 bg-slate-50 overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 flex items-center justify-between">
              <span className="text-xs font-bold text-slate-700">Tax Breakdown for Return Period {period}</span>
              <span className="text-xs font-mono text-purple-700 font-semibold">{gstin}</span>
            </div>
            <div className="p-3.5 space-y-2 text-xs">
              <div className="flex justify-between items-center text-slate-600">
                <span>Central Tax (CGST):</span>
                <span className="font-semibold text-slate-900">{formatCurrency(cgstAmt)}</span>
              </div>
              <div className="flex justify-between items-center text-slate-600">
                <span>State Tax (SGST):</span>
                <span className="font-semibold text-slate-900">{formatCurrency(sgstAmt)}</span>
              </div>
              {igstAmt > 0 && (
                <div className="flex justify-between items-center text-slate-600">
                  <span>Integrated Tax (IGST):</span>
                  <span className="font-semibold text-slate-900">{formatCurrency(igstAmt)}</span>
                </div>
              )}
              {cessAmt > 0 && (
                <div className="flex justify-between items-center text-slate-600">
                  <span>Cess:</span>
                  <span className="font-semibold text-slate-900">{formatCurrency(cessAmt)}</span>
                </div>
              )}
              <div className="pt-2 border-t border-slate-200 flex justify-between items-center text-sm font-bold text-purple-900">
                <span>Total Challan Amount:</span>
                <span>{formatCurrency(totalAmt)}</span>
              </div>
            </div>
          </div>

          {/* Zero Due State */}
          {totalAmt === 0 ? (
            <div className="space-y-3 pt-2 text-center">
              <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center justify-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>No Tax Challan Required! Net cash payable is ₹0. You can proceed directly to file.</span>
              </div>
              <Button
                variant="fintech"
                className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 shadow-md shadow-emerald-600/20"
                onClick={() => {
                  onClose();
                  if (typeof onProceedToFile === 'function') onProceedToFile();
                }}
              >
                <span>Proceed to File GSTR-3B (₹0 Due)</span>
              </Button>
              {effectiveOutward > 0 && (
                <div className="pt-2 border-t border-slate-200 text-left">
                  <p className="text-xs text-slate-500 mb-2">
                    💡 <strong>Want to pay ₹{effectiveOutward} in cash via Challan instead?</strong> If government portal credit offset gives an error, click below to generate a cash challan directly:
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full border-purple-400 text-purple-700 bg-purple-50 hover:bg-purple-100 font-semibold"
                    onClick={() => setForceChallan(true)}
                  >
                    <CreditCard className="w-3.5 h-3.5 mr-1.5" />
                    <span>Generate ₹{effectiveOutward} Cash Challan (PMT-06)</span>
                  </Button>
                </div>
              )}
            </div>
          ) : !cpinData ? (
            <div className="space-y-3 pt-2 text-center">
              <p className="text-xs text-slate-500">
                Click below to invoke the official GSTN PMT-06 API and generate your 14-digit CPIN (Challan Identification Number).
              </p>
              <Button
                variant="fintech"
                className="w-full bg-purple-600 hover:bg-purple-700 text-white font-bold py-2.5 shadow-md shadow-purple-600/20"
                onClick={handleGenerate}
                disabled={loading}
              >
                {loading ? (
                  <>
                    <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                    <span>Generating Official CPIN...</span>
                  </>
                ) : (
                  <>
                    <CreditCard className="w-4 h-4 mr-2" />
                    <span>Generate 14-Digit CPIN (₹{totalAmt})</span>
                  </>
                )}
              </Button>
            </div>
          ) : (
            /* After Generation State */
            <div className="space-y-4 pt-1">
              <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 space-y-2">
                <div className="flex items-center gap-2 text-xs font-bold text-emerald-800">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>Challan Generated Successfully on Government Portal!</span>
                </div>
                <div className="flex items-center justify-between bg-white p-3 rounded-lg border border-emerald-300">
                  <div>
                    <span className="text-[10px] text-slate-400 uppercase tracking-wider block font-semibold">14-Digit CPIN Number</span>
                    <span className="text-base font-extrabold text-slate-900 font-mono tracking-wide">
                      {cpinData?.cpin || cpinData?.CPIN || 'Generated'}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-emerald-300 text-emerald-700 bg-emerald-50 hover:bg-emerald-100"
                    onClick={handleCopyCpin}
                  >
                    {copied ? <Check className="w-3.5 h-3.5 mr-1" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
                    <span>{copied ? 'Copied' : 'Copy CPIN'}</span>
                  </Button>
                </div>
                <div className="flex justify-between text-[11px] text-emerald-700 pt-1">
                  <span>Status: <strong>{cpinData?.status || 'CREATED'}</strong></span>
                  <span>Valid Until: <strong>{cpinData?.chln_exp_dt || '15 Days'}</strong></span>
                </div>
              </div>

              {/* Direct UPI / NetBanking Payment Button */}
              <div className="p-4 rounded-xl bg-purple-50 border border-purple-200 space-y-3">
                <div className="flex items-center gap-2 text-xs font-bold text-purple-900">
                  <QrCode className="w-4 h-4 text-purple-600" />
                  <span>Complete Payment via UPI / NetBanking</span>
                </div>
                <p className="text-xs text-purple-700/80">
                  CPIN <strong>{cpinData?.cpin || cpinData?.CPIN}</strong> is registered on GST portal. Click below to open the official GST Payment window to scan UPI QR code or pay via NetBanking.
                </p>
                <a
                  href={`https://services.gst.gov.in/services/quicklinks/payments`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center w-full px-4 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs shadow-md shadow-purple-900/20 gap-2 transition-all"
                >
                  <span>Pay ₹{totalAmt} on Official GST Gateway</span>
                  <ExternalLink className="w-4 h-4" />
                </a>
              </div>

              {/* Balance Verification */}
              <div className="pt-1 space-y-2">
                <Button
                  variant="outline"
                  className="w-full border-slate-300 text-slate-700 hover:bg-slate-50 text-xs py-2"
                  onClick={handleVerifyBalance}
                  disabled={verifyingBalance}
                >
                  <RefreshCw className={`w-3.5 h-3.5 mr-2 ${verifyingBalance ? 'animate-spin' : ''}`} />
                  <span>{verifyingBalance ? 'Checking GST Cash Ledger...' : 'Verify Cash Ledger Balance'}</span>
                </Button>

                {balanceStatus && (
                  <div
                    className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
                      balanceStatus.verified
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                        : 'bg-amber-50 border-amber-300 text-amber-900'
                    }`}
                  >
                    {balanceStatus.verified ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                    )}
                    <span>{balanceStatus.message}</span>
                  </div>
                )}
              </div>

              {/* Proceed to File GSTR-3B */}
              <div className="pt-2">
                <Button
                  variant="fintech"
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 shadow-md shadow-emerald-700/20"
                  onClick={() => {
                    onClose();
                    if (typeof onProceedToFile === 'function') {
                      onProceedToFile();
                    }
                  }}
                >
                  <ShieldCheck className="w-4 h-4 mr-2" />
                  <span>Proceed to File GSTR-3B with EVC</span>
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

