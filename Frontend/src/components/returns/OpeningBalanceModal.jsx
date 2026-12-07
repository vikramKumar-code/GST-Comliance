import { useState, useEffect, useRef } from 'react';
import {
  BookOpen,
  RefreshCw,
  AlertCircle,
  X,
  CheckCircle2,
  HelpCircle,
  ShieldCheck
} from 'lucide-react';
import { getGstr3bOpeningBalance, saveGstr3bOpeningBalance } from '../../api/returns.api';
import { formatCurrency } from '../../utils/format';
import Button from '../ui/Button';

export default function OpeningBalanceModal({
  isOpen,
  onClose,
  gstin,
  period
}) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const saveLockRef = useRef(false);

  const [balances, setBalances] = useState({
    igst: '0',
    cgst: '0',
    sgst: '0',
    cess: '0'
  });

  const [prevOpen, setPrevOpen] = useState(isOpen);
  if (isOpen !== prevOpen) {
    setPrevOpen(isOpen);
    if (!isOpen) {
      setError(null);
      setSuccess(null);
    }
  }

  // Fetch live opening balance from GSTN when modal opens
  useEffect(() => {
    if (!isOpen) return;

    let isMounted = true;
    const fetchBalance = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await getGstr3bOpeningBalance(period);
        if (isMounted && res) {
          // Backend mapper returns { openingBalance: {...}, success: true } at top level (no .data wrapper)
          const ob = res?.openingBalance || res?.data?.openingBalance;
          const opn = ob || res?.data?.opnbal || res?.data?.tr?.[0] || res?.data || res;
          if (opn && typeof opn === 'object') {
            setBalances({
              igst: String(opn.iamt || opn.igst || 0),
              cgst: String(opn.camt || opn.cgst || 0),
              sgst: String(opn.samt || opn.sgst || 0),
              cess: String(opn.csamt || opn.cess || 0)
            });
          }
        }
      } catch (err) {
        if (isMounted) {
          if (err?.status !== 404 && err?.code !== 'DATA_NOT_AVAILABLE') {
            setError(err?.message || 'Could not fetch current opening balance from GST portal.');
          }
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    fetchBalance();

    return () => {
      isMounted = false;
    };
  }, [isOpen, period]);

  if (!isOpen) return null;

  const handleChange = (field, val) => {
    // Only allow positive numbers or decimal
    if (val === '' || /^\d*\.?\d*$/.test(val)) {
      setBalances(prev => ({ ...prev, [field]: val }));
    }
  };

  const handleSave = async () => {
    if (saveLockRef.current) return;
    saveLockRef.current = true;
    setSaving(true);
    setError(null);
    setSuccess(null);

    try {
      const igstVal = Math.round((parseFloat(balances.igst) || 0) * 100) / 100;
      const cgstVal = Math.round((parseFloat(balances.cgst) || 0) * 100) / 100;
      const sgstVal = Math.round((parseFloat(balances.sgst) || 0) * 100) / 100;
      const cessVal = Math.round((parseFloat(balances.cess) || 0) * 100) / 100;

      const payload = {
        gstin,
        opnbal: {
          igst: igstVal,
          cgst: cgstVal,
          sgst: sgstVal,
          cess: cessVal,
          iamt: igstVal,
          camt: cgstVal,
          samt: sgstVal,
          csamt: cessVal
        },
        action: 'S'
      };

      const res = await saveGstr3bOpeningBalance(period, payload, {
        signType: 'EVC'
      });

      setSuccess({
        message: 'Opening Balance for Electronic Credit Reversal Statement saved successfully on GST Portal!',
        refId: res?.data?.acknum || res?.data?.reference_id || res?.reference_id || 'SAVED'
      });
    } catch (err) {
      setError(err?.message || 'Failed to save opening balance on GST Portal.');
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const totalBal =
    (parseFloat(balances.igst) || 0) +
    (parseFloat(balances.cgst) || 0) +
    (parseFloat(balances.sgst) || 0) +
    (parseFloat(balances.cess) || 0);

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="relative w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-100 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-purple-900 via-indigo-900 to-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-purple-500/20 rounded-lg text-purple-300 border border-purple-400/20">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold tracking-tight">ITC Reversal Opening Balance (SAVEOB)</h3>
              <p className="text-xs text-purple-200">Electronic Credit Reversal & Re-claimed Statement</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-purple-200 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-5">
          {/* Statutory info tip */}
          <div className="bg-purple-50/70 border border-purple-200/80 rounded-xl p-3.5 flex gap-3 text-xs text-purple-900">
            <HelpCircle className="w-4 h-4 text-purple-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <span className="font-semibold text-purple-950">Statutory Purpose (Rule 37A & Table 4B):</span>
              <p className="text-purple-800 leading-relaxed">
                This opening balance reports any previously reversed ITC (e.g. temporary reversal under Table 4B(2))
                which you plan to reclaim in the future (Table 4D(1)). GSTN tracks this balance to prevent mismatch notices.
              </p>
            </div>
          </div>

          {loading && (
            <div className="flex items-center justify-center py-6 text-sm text-slate-500 gap-2">
              <RefreshCw className="w-4 h-4 animate-spin text-purple-600" />
              <span>Fetching current balance from GST portal...</span>
            </div>
          )}

          {error && (
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-3.5 flex items-start gap-2.5 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {success && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3.5 flex items-start gap-2.5 text-xs text-emerald-800">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">{success.message}</p>
                {success.refId && (
                  <p className="mt-1 font-mono text-[11px] text-emerald-700">Ref / Ack: {success.refId}</p>
                )}
              </div>
            </div>
          )}

          {!loading && (
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  Opening Balance by Tax Head
                </span>
                <span className="text-xs text-slate-500">Period: {period}</span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                {/* IGST */}
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 focus-within:border-purple-500 focus-within:ring-1 focus-within:ring-purple-500 transition-all">
                  <label className="block text-[11px] font-semibold text-slate-500 mb-1">IGST (Integrated Tax)</label>
                  <div className="flex items-center">
                    <span className="text-xs text-slate-400 mr-1.5 font-sans">₹</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={balances.igst}
                      onChange={(e) => handleChange('igst', e.target.value)}
                      className="w-full bg-transparent font-mono text-sm font-semibold text-slate-800 outline-none"
                      placeholder="0.00"
                    />
                  </div>
                </div>

                {/* CGST */}
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 focus-within:border-purple-500 focus-within:ring-1 focus-within:ring-purple-500 transition-all">
                  <label className="block text-[11px] font-semibold text-slate-500 mb-1">CGST (Central Tax)</label>
                  <div className="flex items-center">
                    <span className="text-xs text-slate-400 mr-1.5 font-sans">₹</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={balances.cgst}
                      onChange={(e) => handleChange('cgst', e.target.value)}
                      className="w-full bg-transparent font-mono text-sm font-semibold text-slate-800 outline-none"
                      placeholder="0.00"
                    />
                  </div>
                </div>

                {/* SGST */}
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 focus-within:border-purple-500 focus-within:ring-1 focus-within:ring-purple-500 transition-all">
                  <label className="block text-[11px] font-semibold text-slate-500 mb-1">SGST (State Tax)</label>
                  <div className="flex items-center">
                    <span className="text-xs text-slate-400 mr-1.5 font-sans">₹</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={balances.sgst}
                      onChange={(e) => handleChange('sgst', e.target.value)}
                      className="w-full bg-transparent font-mono text-sm font-semibold text-slate-800 outline-none"
                      placeholder="0.00"
                    />
                  </div>
                </div>

                {/* Cess */}
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 focus-within:border-purple-500 focus-within:ring-1 focus-within:ring-purple-500 transition-all">
                  <label className="block text-[11px] font-semibold text-slate-500 mb-1">Cess</label>
                  <div className="flex items-center">
                    <span className="text-xs text-slate-400 mr-1.5 font-sans">₹</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={balances.cess}
                      onChange={(e) => handleChange('cess', e.target.value)}
                      className="w-full bg-transparent font-mono text-sm font-semibold text-slate-800 outline-none"
                      placeholder="0.00"
                    />
                  </div>
                </div>
              </div>

              {/* Total summary bar */}
              <div className="bg-purple-50/50 p-3 rounded-xl border border-purple-200 flex items-center justify-between text-xs">
                <span className="font-semibold text-purple-900">Total Opening Reversal Balance:</span>
                <span className="font-bold font-mono text-purple-950 text-sm">
                  {formatCurrency(totalBal)}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-3">
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            Close
          </Button>
          <Button
            variant="fintech"
            size="sm"
            onClick={handleSave}
            disabled={saving || loading}
            className="bg-purple-600 hover:bg-purple-700 text-white font-semibold flex items-center gap-1.5"
          >
            {saving ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Saving to GST Portal...</span>
              </>
            ) : (
              <>
                <ShieldCheck className="w-4 h-4" />
                <span>Save Opening Balance (SAVEOB)</span>
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

