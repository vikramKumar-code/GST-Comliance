import { useState, useEffect, useCallback } from 'react';
import {
  Sparkles,
  RefreshCw,
  AlertCircle,
  X,
  CheckCircle2,
  ShieldCheck,
  Calculator,
  Layers,
  FileCheck2
} from 'lucide-react';
import {
  getGstr3bAutoLiab,
  getGstr3bRetInt,
  validateGstr3bAutoCalculated,
  recomputeGstr3bInterest,
  getGstr3bClosingBalance,
  getGstr3bLatestRcmBalance,
  saveGstr3bLiabilityBreakup
} from '../../api/returns.api';
import { formatCurrency } from '../../utils/format';
import Button from '../ui/Button';

export default function Gstr3bPortalToolsModal({
  isOpen,
  onClose,
  gstin,
  period
}) {
  const [activeTab, setActiveTab] = useState('auto_calc'); // 'auto_calc' | 'ledgers' | 'breakup'
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);

  // Data states
  const [autoLiabData, setAutoLiabData] = useState(null);
  const [systemInterestData, setSystemInterestData] = useState(null);
  const [closingBalData, setClosingBalData] = useState(null);
  const [rcmBalData, setRcmBalData] = useState(null);
  const [validationResult, setValidationResult] = useState(null);

  // Past liability breakup form
  const [breakupList, setBreakupList] = useState([
    { liab_period: period || '', iamt: 0, camt: 0, samt: 0, csamt: 0 }
  ]);
  const syncKey = `${Boolean(isOpen)}:${period || ''}`;
  const [prevSyncKey, setPrevSyncKey] = useState(syncKey);
  if (syncKey !== prevSyncKey) {
    setPrevSyncKey(syncKey);
    setBreakupList([{ liab_period: period || '', iamt: 0, camt: 0, samt: 0, csamt: 0 }]);
    if (!isOpen) {
      setError(null);
      setSuccess(null);
      setValidationResult(null);
    }
  }

  const fetchAllData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [resAuto, resInt, resClose, resRcm] = await Promise.allSettled([
        getGstr3bAutoLiab(period),
        getGstr3bRetInt(period),
        getGstr3bClosingBalance(period),
        getGstr3bLatestRcmBalance(period)
      ]);

      if (resAuto.status === 'fulfilled') {
        const autoVal = resAuto.value;
        setAutoLiabData(
          typeof autoVal?.totalTax === 'number' || typeof autoVal?.totalItc === 'number'
            ? autoVal
            : (autoVal?.data || autoVal)
        );
      }
      if (resInt.status === 'fulfilled') setSystemInterestData(resInt.value);
      if (resClose.status === 'fulfilled') {
        const closeVal = resClose.value;
        setClosingBalData(closeVal?.closingBalance ? closeVal : (closeVal?.data || closeVal));
      }
      if (resRcm.status === 'fulfilled') setRcmBalData(resRcm.value?.data || resRcm.value);

      const failures = [resAuto, resInt, resClose, resRcm].filter((r) => r.status === 'rejected');
      if (failures.length === 4) {
        setError(failures[0].reason?.message || 'Unable to load GST portal calculation details right now.');
      }
    } catch (err) {
      setError(err?.message || 'Could not fetch portal auto-calc details.');
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    if (!isOpen) return undefined;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchAllData();
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, fetchAllData]);

  const handleValidate = async () => {
    setActionLoading(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await validateGstr3bAutoCalculated(period, {});
      const valData = res?.data || res;
      setValidationResult(valData);
      const passed = valData?.isValid === true || String(valData?.isValid || '').toUpperCase() === 'Y';
      setSuccess(
        passed
          ? 'GSTR-3B validated against GSTN auto-calculated data with no discrepancies.'
          : 'GSTN validation completed with discrepancies. Please review the warning below.'
      );
    } catch (err) {
      setError(err?.message || 'Validation against auto-calculated data failed.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleRecomputeInterest = async () => {
    setActionLoading(true);
    setError(null);
    setSuccess(null);
    try {
      const cmpRes = await recomputeGstr3bInterest(period);
      const refId = cmpRes?.reference_id || cmpRes?.ref_id || cmpRes?.data?.reference_id || cmpRes?.data?.ref_id;
      setSuccess(
        refId
          ? `Interest re-computation submitted (Ref: ${refId}). Refreshing calculated interest...`
          : 'Interest re-computation request submitted successfully!'
      );
      await new Promise((r) => setTimeout(r, 1500));
      const freshInt = await getGstr3bRetInt(period);
      setSystemInterestData(freshInt);
    } catch (err) {
      setError(err?.message || 'Failed to recompute interest.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleSaveBreakup = async () => {
    setActionLoading(true);
    setError(null);
    setSuccess(null);
    try {
      const formatted = breakupList.map(b => ({
        ret_period: b.liab_period || period,
        liability: {
          iamt: parseFloat(b.iamt) || 0,
          camt: parseFloat(b.camt) || 0,
          samt: parseFloat(b.samt) || 0,
          csamt: parseFloat(b.csamt) || 0
        }
      }));

      await saveGstr3bLiabilityBreakup(period, {
        gstin,
        ret_period: period,
        breakup: formatted
      });

      setSuccess('Past liability breakup saved to GST Portal successfully!');
    } catch (err) {
      setError(err?.message || 'Failed to save liability breakup.');
    } finally {
      setActionLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="relative w-full max-w-2xl bg-white rounded-2xl shadow-2xl border border-slate-100 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-purple-900 via-indigo-900 to-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-purple-500/20 rounded-lg text-purple-300 border border-purple-400/20">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold tracking-tight">GSTN Auto-Calculation & Portal Tools</h3>
              <p className="text-xs text-purple-200">
                Official APIs: AUTOLIAB, RETINT, VALID, CMPINT, CLOSINGBAL, RCM, RETBKP
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-purple-200 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div
          role="tablist"
          aria-label="GSTR-3B Portal Tools tabs"
          className="flex border-b border-slate-200 bg-slate-50 px-4 sm:px-6 pt-2 gap-4 text-xs font-semibold overflow-x-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'auto_calc'}
            onClick={() => setActiveTab('auto_calc')}
            className={`pb-2.5 px-2 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'auto_calc'
                ? 'border-purple-600 text-purple-700 font-bold'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            Auto-Calc &amp; Interest (AUTOLIAB / RETINT)
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ledgers'}
            onClick={() => setActiveTab('ledgers')}
            className={`pb-2.5 px-2 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'ledgers'
                ? 'border-purple-600 text-purple-700 font-bold'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            Portal Ledgers (CLOSINGBAL / RCM)
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'breakup'}
            onClick={() => setActiveTab('breakup')}
            className={`pb-2.5 px-2 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
              activeTab === 'breakup'
                ? 'border-purple-600 text-purple-700 font-bold'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            Past Liability Breakup (RETBKP)
          </button>
        </div>

        {/* Content */}
        <div className="p-6 space-y-4 max-h-[65vh] overflow-y-auto">
          {error && (
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 flex items-start gap-2 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {success && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-start gap-2 text-xs text-emerald-800">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span>{success}</span>
            </div>
          )}

          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
              <RefreshCw className="w-5 h-5 animate-spin text-purple-600" />
              <span>Fetching live GSTN auto-calc and ledger metrics...</span>
            </div>
          ) : (
            <>
              {/* TAB 1: Auto Calc & Interest */}
              {activeTab === 'auto_calc' && (
                <div className="space-y-4">
                  <div className="bg-purple-50/60 border border-purple-100 rounded-xl p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-purple-950 flex items-center gap-1.5">
                        <Layers className="w-3.5 h-3.5 text-purple-600" />
                        GSTR-1 & GSTR-2B Auto-Populated Liability (AUTOLIAB)
                      </span>
                      <span className="text-[11px] font-mono text-purple-700">Period: {period}</span>
                    </div>
                    <p className="text-[11px] text-purple-900">
                      GSTN auto-calculates your outward liability from filed GSTR-1/IFF and eligible ITC from generated GSTR-2B.
                    </p>
                    <div className="grid grid-cols-2 gap-2 pt-1 text-xs">
                      <div className="bg-white p-2.5 rounded-lg border border-purple-200/80">
                        <span className="text-[10px] text-slate-500 block uppercase font-semibold">Auto Outward Tax (GSTR-1)</span>
                        <span className="font-mono font-bold text-slate-800 text-sm">
                          {autoLiabData
                            ? formatCurrency(autoLiabData.totalTax || 0)
                            : 'Fetched from Portal'}
                        </span>
                      </div>
                      <div className="bg-white p-2.5 rounded-lg border border-purple-200/80">
                        <span className="text-[10px] text-slate-500 block uppercase font-semibold">Auto Eligible ITC (2B)</span>
                        <span className="font-mono font-bold text-emerald-700 text-sm">
                          {autoLiabData && typeof autoLiabData.totalItc === 'number'
                            ? formatCurrency(autoLiabData.totalItc)
                            : (autoLiabData ? 'Fetched from Portal' : 'Ready')}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* System Interest & Recompute */}
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                        <Calculator className="w-3.5 h-3.5 text-indigo-600" />
                        System Calculated Interest (RETINT)
                      </span>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={handleRecomputeInterest}
                        disabled={actionLoading}
                        className="text-[11px] text-indigo-700 border-indigo-300 hover:bg-indigo-50"
                      >
                        <RefreshCw className={`w-3 h-3 mr-1 ${actionLoading ? 'animate-spin' : ''}`} />
                        <span>Recompute (CMPINT)</span>
                      </Button>
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Calculated automatically by GSTN on delayed filing or late tax payment.
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-center font-mono text-xs">
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">IGST</span>
                        <span className="font-bold text-slate-700">{formatCurrency(systemInterestData?.interest?.igst || 0)}</span>
                      </div>
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">CGST</span>
                        <span className="font-bold text-slate-700">{formatCurrency(systemInterestData?.interest?.cgst || 0)}</span>
                      </div>
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">SGST</span>
                        <span className="font-bold text-slate-700">{formatCurrency(systemInterestData?.interest?.sgst || 0)}</span>
                      </div>
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">Cess</span>
                        <span className="font-bold text-slate-700">{formatCurrency(systemInterestData?.interest?.cess || 0)}</span>
                      </div>
                    </div>
                  </div>

                  {/* Validation Action */}
                  <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <div>
                        <h5 className="text-xs font-bold text-slate-800">Validate GSTR-3B vs Auto-Calc (VALID)</h5>
                        <p className="text-[11px] text-slate-500">Check for 10% upward variance or statutory warnings</p>
                      </div>
                      <Button
                        variant="fintech"
                        size="xs"
                        onClick={handleValidate}
                        disabled={actionLoading}
                        className="bg-purple-600 hover:bg-purple-700 text-white font-semibold"
                      >
                        <FileCheck2 className="w-3.5 h-3.5 mr-1" />
                        <span>Run VALID Check</span>
                      </Button>
                    </div>

                    {validationResult && (() => {
                      const isValidationPassed =
                        validationResult.isValid === true ||
                        String(validationResult.isValid || '').toUpperCase() === 'Y';
                      return (
                        <div
                          className={`mt-2 p-2.5 rounded-lg border text-xs ${
                            isValidationPassed
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                              : 'bg-amber-50 border-amber-200 text-amber-900'
                          }`}
                        >
                          <div className="flex items-center gap-1.5 font-bold">
                            <CheckCircle2
                              className={`w-4 h-4 ${
                                isValidationPassed ? 'text-emerald-600' : 'text-amber-600'
                              }`}
                            />
                            <span>
                              Validation Result:{' '}
                              {isValidationPassed
                                ? 'Valid (No Discrepancies)'
                                : 'Warning / Discrepancy Found'}
                            </span>
                          </div>
                          {validationResult.error_message && (
                            <p
                              className={`text-[11px] mt-1 mb-0 ${
                                isValidationPassed ? 'text-emerald-800' : 'text-amber-800'
                              }`}
                            >
                              {validationResult.error_message}
                            </p>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              )}

              {/* TAB 2: Portal Ledgers */}
              {activeTab === 'ledgers' && (
                <div className="space-y-4">
                  {/* Closing Balance of ITC Reversal */}
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2">
                    <span className="text-xs font-bold text-slate-800 block">
                      ITC Reversal Closing Balance (CLOSINGBAL)
                    </span>
                    <p className="text-[11px] text-slate-500">
                      Balance in Electronic Credit Reversal & Re-claimed Statement as reported on GSTN.
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono text-xs text-center">
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">IGST</span>
                        <span className="font-bold text-slate-800">
                          {formatCurrency(closingBalData?.closingBalance?.igst ?? closingBalData?.clsbal?.igst ?? closingBalData?.clsbal?.iamt ?? closingBalData?.itc_bal?.igst ?? closingBalData?.igst ?? 0)}
                        </span>
                      </div>
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">CGST</span>
                        <span className="font-bold text-slate-800">
                          {formatCurrency(closingBalData?.closingBalance?.cgst ?? closingBalData?.clsbal?.cgst ?? closingBalData?.clsbal?.camt ?? closingBalData?.itc_bal?.cgst ?? closingBalData?.cgst ?? 0)}
                        </span>
                      </div>
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">SGST</span>
                        <span className="font-bold text-slate-800">
                          {formatCurrency(closingBalData?.closingBalance?.sgst ?? closingBalData?.clsbal?.sgst ?? closingBalData?.clsbal?.samt ?? closingBalData?.itc_bal?.sgst ?? closingBalData?.sgst ?? 0)}
                        </span>
                      </div>
                      <div className="bg-white p-2 rounded-lg border border-slate-200">
                        <span className="text-[10px] text-slate-400 block font-sans">Cess</span>
                        <span className="font-bold text-slate-800">
                          {formatCurrency(closingBalData?.closingBalance?.cess ?? closingBalData?.clsbal?.cess ?? closingBalData?.clsbal?.csamt ?? closingBalData?.itc_bal?.cess ?? closingBalData?.cess ?? 0)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* RCM Liability Ledger */}
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2">
                    <span className="text-xs font-bold text-slate-800 block">
                      Electronic RCM Liability Ledger Balance (RCM)
                    </span>
                    <p className="text-[11px] text-slate-500">
                      Latest reverse charge liability closing balance from GST Portal.
                    </p>
                    {(() => {
                      const rcmNode =
                        rcmBalData?.clsbal ||
                        rcmBalData?.rcm ||
                        rcmBalData?.rcm_bal ||
                        rcmBalData ||
                        {};
                      return (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono text-xs text-center">
                          <div className="bg-white p-2 rounded-lg border border-slate-200">
                            <span className="text-[10px] text-slate-400 block font-sans">IGST</span>
                            <span className="font-bold text-slate-800">
                              {formatCurrency(rcmNode?.igst ?? rcmNode?.iamt ?? 0)}
                            </span>
                          </div>
                          <div className="bg-white p-2 rounded-lg border border-slate-200">
                            <span className="text-[10px] text-slate-400 block font-sans">CGST</span>
                            <span className="font-bold text-slate-800">
                              {formatCurrency(rcmNode?.cgst ?? rcmNode?.camt ?? 0)}
                            </span>
                          </div>
                          <div className="bg-white p-2 rounded-lg border border-slate-200">
                            <span className="text-[10px] text-slate-400 block font-sans">SGST</span>
                            <span className="font-bold text-slate-800">
                              {formatCurrency(rcmNode?.sgst ?? rcmNode?.samt ?? 0)}
                            </span>
                          </div>
                          <div className="bg-white p-2 rounded-lg border border-slate-200">
                            <span className="text-[10px] text-slate-400 block font-sans">Cess</span>
                            <span className="font-bold text-slate-800">
                              {formatCurrency(rcmNode?.cess ?? rcmNode?.csamt ?? 0)}
                            </span>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                </div>
              )}

              {/* TAB 3: Past Liability Breakup */}
              {activeTab === 'breakup' && (
                <div className="space-y-3">
                  <div className="bg-purple-50 border border-purple-200 rounded-xl p-3.5 text-xs text-purple-900 space-y-1">
                    <div className="flex items-center gap-1.5 font-bold text-purple-950">
                      <ShieldCheck className="w-4 h-4 text-purple-700" />
                      <span>TaxPro Workflow Rule (March 2026):</span>
                    </div>
                    <p className="text-slate-700 leading-relaxed text-[11px]">
                      Past liability breakup (<strong>RETBKP</strong>) must be submitted <strong>AFTER tax liability offset (RETOFFSET)</strong> and <strong>BEFORE final filing (RETFILE)</strong>. If current GSTR-3B tax payment includes outward tax liabilities belonging to past tax periods, declare the month-wise breakup below.
                    </p>
                  </div>

                  {breakupList.map((row, idx) => (
                    <div key={idx} className="p-3 bg-slate-50 rounded-xl border border-slate-200 grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
                      <div>
                        <label className="block text-[10px] font-semibold text-slate-500 mb-1">Period (MMYYYY)</label>
                        <input
                          type="text"
                          value={row.liab_period}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBreakupList(prev => prev.map((r, i) => i === idx ? { ...r, liab_period: val } : r));
                          }}
                          className="w-full bg-white px-2 py-1 rounded border border-slate-200 font-mono text-xs outline-none"
                          placeholder="102026"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-semibold text-slate-500 mb-1">IGST (₹)</label>
                        <input
                          type="number"
                          value={row.iamt}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBreakupList(prev => prev.map((r, i) => i === idx ? { ...r, iamt: val } : r));
                          }}
                          className="w-full bg-white px-2 py-1 rounded border border-slate-200 font-mono text-xs outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-semibold text-slate-500 mb-1">CGST (₹)</label>
                        <input
                          type="number"
                          value={row.camt}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBreakupList(prev => prev.map((r, i) => i === idx ? { ...r, camt: val } : r));
                          }}
                          className="w-full bg-white px-2 py-1 rounded border border-slate-200 font-mono text-xs outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-semibold text-slate-500 mb-1">SGST (₹)</label>
                        <input
                          type="number"
                          value={row.samt}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBreakupList(prev => prev.map((r, i) => i === idx ? { ...r, samt: val } : r));
                          }}
                          className="w-full bg-white px-2 py-1 rounded border border-slate-200 font-mono text-xs outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-semibold text-slate-500 mb-1">Cess (₹)</label>
                        <input
                          type="number"
                          value={row.csamt}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBreakupList(prev => prev.map((r, i) => i === idx ? { ...r, csamt: val } : r));
                          }}
                          className="w-full bg-white px-2 py-1 rounded border border-slate-200 font-mono text-xs outline-none"
                        />
                      </div>
                    </div>
                  ))}

                  <div className="flex justify-between items-center pt-2">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => setBreakupList(prev => [...prev, { liab_period: '', iamt: 0, camt: 0, samt: 0, csamt: 0 }])}
                      className="text-xs"
                    >
                      + Add Period Breakup
                    </Button>
                    <Button
                      variant="fintech"
                      size="sm"
                      onClick={handleSaveBreakup}
                      disabled={actionLoading}
                      className="bg-purple-600 hover:bg-purple-700 text-white font-semibold"
                    >
                      <span>Save Breakup (RETBKP)</span>
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between">
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={fetchAllData}
            disabled={loading}
            className="text-xs text-purple-700 border-purple-300 hover:bg-purple-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh All Portal Data</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

