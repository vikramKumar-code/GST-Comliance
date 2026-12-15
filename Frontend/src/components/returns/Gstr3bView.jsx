import { lazy, Suspense, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Scale,
  RefreshCw,
  Zap,
  ShieldCheck,
  TrendingUp,
  CheckCircle2,
  CreditCard,
  AlertTriangle,
  Wallet,
  Coins,
  Info,
  BookOpen,
  UploadCloud,
  Sparkles,
  Globe,
  KeyRound,
  X,
  Edit3
} from 'lucide-react';
import Button from '../ui/Button';
import { ActionMenu } from '../ui/ActionMenu';
import MetricCard from '../ui/MetricCard';
import { formatCurrency, formatDate, formatPeriod } from '../../utils/format';
import { computeGstr3bHubPreview } from '../../utils/returnHelpers';
import { getCashLedgerBalance, saveGstr3b, offsetGstr3b, runGstr3bRpaOffset } from '../../api/returns.api';
import { useAuth } from '../../context/AuthContext';

const ChallanModal = lazy(() => import('./ChallanModal'));
const OpeningBalanceModal = lazy(() => import('./OpeningBalanceModal'));
const Gstr3bPortalToolsModal = lazy(() => import('./Gstr3bPortalToolsModal'));
const Gstr3bTableEditorModal = lazy(() => import('./Gstr3bTableEditorModal'));
const PortalLoginCaptchaModal = lazy(() => import('../PortalLoginCaptchaModal'));
const Gstr3bPortalFilingModal = lazy(() => import('../Gstr3bPortalFilingModal'));

/**
 * GSTR-3B summary view with In-App Challan (PMT-06) and Live Cash/ITC Ledger reconciliation
 * @param {Object} props
 * @param {string} props.period
 * @param {string} props.gstin
 * @param {Object|null} props.gstr3bData
 * @param {Array} [props.g3bOutwardRows]
 * @param {Array} [props.g3bItcRows]
 * @param {boolean} props.otherReturnsLoading
 * @param {Function} props.fetchGstr3bData
 * @param {Function} props.onOpenNilModal
 * @param {Function} props.onOpenEvcModal
 * @param {number|null} props.outwardLiability
 * @param {number|null} props.g3bItcAvailable
 * @param {Object} [props.gstr3bFiling]
 * @param {Function} [props.onFetchGstr3b]
 */
const getCashLedgerKey = (g, p) => `gst_cache_cash_ledger_${g || 'default'}_${p}`;

const readCachedCashLedger = (g, p) => {
  if (typeof window === 'undefined' || !window.sessionStorage || !p) return null;
  try {
    const raw = sessionStorage.getItem(getCashLedgerKey(g, p));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

export function Gstr3bView({
  period,
  gstin,
  gstr3bData,
  g3bOutwardRows = [],
  g3bRcmRows = [],
  g3bItcRows = [],
  otherReturnsLoading = false,
  fetchGstr3bData,
  onOpenNilModal,
  onOpenEvcModal,
  onOpenPortalFilingModal,
  outwardLiability,
  rcmLiability,
  g3bItcAvailable,
  gstr3bFiling = null,
  gstr3bReadyFiling = null,
  onFetchGstr3b,
}) {
  const { user } = useAuth();
  const [isChallanModalOpen, setIsChallanModalOpen] = useState(false);
  const [isOpeningBalanceModalOpen, setIsOpeningBalanceModalOpen] = useState(false);
  const [isPortalToolsOpen, setIsPortalToolsOpen] = useState(false);
  const [isPortalLoginOpen, setIsPortalLoginOpen] = useState(false);
  const [isLocalPortalFilingOpen, setIsLocalPortalFilingOpen] = useState(false);
  const [localPortalFilingIsNil, setLocalPortalFilingIsNil] = useState(false);
  const [pendingRpaAfterLogin, setPendingRpaAfterLogin] = useState(false);
  const [runningRpaOffset, setRunningRpaOffset] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [offsettingApi, setOffsettingApi] = useState(false);
  const [localOffsetConfirmed, setLocalOffsetConfirmed] = useState(false);
  const [isTableEditorOpen, setIsTableEditorOpen] = useState(false);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState(null);
  const [saveErrorMsg, setSaveErrorMsg] = useState(null);
  const savingDraftLockRef = useRef(false);
  const offsetLockRef = useRef(false);

  const [prevPeriodKey, setPrevPeriodKey] = useState(period || '');
  if ((period || '') !== prevPeriodKey) {
    setPrevPeriodKey(period || '');
    setLocalOffsetConfirmed(false);
    setSaveSuccessMsg(null);
    setSaveErrorMsg(null);
  }

  const is3bFiled = Boolean(gstr3bFiling && (gstr3bFiling.arn || String(gstr3bFiling.status || '').toUpperCase() === 'FILED'));
  const portalRetStatus = String(gstr3bData?.retStatus || gstr3bData?.ret_status || '').trim().toUpperCase();
  const hasPortalTxPmtOffset = useMemo(() => {
    const txPmt = gstr3bData?.tx_pmt;
    if (!txPmt || typeof txPmt !== 'object') return false;
    const hasPositiveEntry = (rows) => {
      const list = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? [rows] : []);
      return list.some((row) =>
        Object.entries(row || {}).some(([k, v]) => {
          if (k === 'liab_ldg_id' || k === 'trans_typ' || k === 'trans_desc') return false;
          const n = Number(v);
          return Number.isFinite(n) && n > 0;
        })
      );
    };
    return hasPositiveEntry(txPmt.pditc) || hasPositiveEntry(txPmt.pdcash);
  }, [gstr3bData]);

  const is3bOffsetDone = Boolean(
    is3bFiled ||
    localOffsetConfirmed ||
    portalRetStatus === 'OFFSET' ||
    portalRetStatus === 'FIL' ||
    portalRetStatus === 'FILED' ||
    hasPortalTxPmtOffset ||
    gstr3bFiling?.offsetDetails?.offsetDate
  );
  const is3bDraftSaved = Boolean(!is3bFiled && (gstr3bReadyFiling || portalRetStatus === 'SAVED' || is3bOffsetDone));

  const handleRunRpaOffset = async () => {
    if (runningRpaOffset || is3bFiled) return;
    setRunningRpaOffset(true);
    setSaveSuccessMsg(null);
    setSaveErrorMsg(null);
    try {
      const res = await runGstr3bRpaOffset(period);
      setSaveSuccessMsg(res?.message || 'GSTR-3B Table 6.1 offset completed on GST portal.');
      if (fetchGstr3bData) {
        fetchGstr3bData(period);
      } else if (onFetchGstr3b) {
        onFetchGstr3b();
      }
    } catch (err) {
      const details = err?.details || err?.data?.details || null;
      const cd = String(err?.errorCd || err?.error_cd || '').toUpperCase();
      if (details?.portalAuthRequired || cd === 'CAPTCHA_REQUIRED' || cd === 'PORTAL_CREDENTIALS_MISSING') {
        setPendingRpaAfterLogin(true);
        setIsPortalLoginOpen(true);
      } else {
        setSaveErrorMsg(err?.message || 'Unable to complete GSTR-3B Table 6.1 portal offset.');
      }
    } finally {
      setRunningRpaOffset(false);
    }
  };

  const handleSaveDraft = async () => {
    if (savingDraftLockRef.current || is3bFiled) return;
    savingDraftLockRef.current = true;
    setSavingDraft(true);
    setSaveSuccessMsg(null);
    setSaveErrorMsg(null);
    try {
      const res = await saveGstr3b(period);
      setSaveSuccessMsg(res?.message || 'GSTR-3B draft saved to GST portal successfully.');
    } catch (err) {
      setSaveErrorMsg(err?.message || 'Unable to save GSTR-3B draft to the GST portal right now.');
    } finally {
      savingDraftLockRef.current = false;
      setSavingDraft(false);
    }
  };

  const [cashLedger, setCashLedger] = useState(() => readCachedCashLedger(gstin, period));
  const [loadingCashLedger, setLoadingCashLedger] = useState(false);
  const [cashLedgerError, setCashLedgerError] = useState(null);
  const cashLedgerSyncKey = `${gstin || 'default'}:${period || ''}`;
  const [prevCashLedgerSyncKey, setPrevCashLedgerSyncKey] = useState(cashLedgerSyncKey);
  if (cashLedgerSyncKey !== prevCashLedgerSyncKey) {
    setPrevCashLedgerSyncKey(cashLedgerSyncKey);
    setCashLedger(readCachedCashLedger(gstin, period));
    setCashLedgerError(null);
  }

  // On-demand fetch Cash & ITC Ledger balance (supports bypassing cache on manual refresh)
  const fetchCashLedger = useCallback(async (forceSync = false) => {
    setLoadingCashLedger(true);
    setCashLedgerError(null);
    try {
      const res = await getCashLedgerBalance(period, { forceSync: forceSync === true });
      const data = res?.data || res;
      setCashLedger(data);
      if (typeof window !== 'undefined' && window.sessionStorage && period) {
        try {
          sessionStorage.setItem(getCashLedgerKey(gstin, period), JSON.stringify(data));
        } catch {
          // Non-critical session cache sync
        }
      }
    } catch (err) {
      setCashLedgerError(err?.message || 'Could not fetch live cash/ITC ledger balance.');
    } finally {
      setLoadingCashLedger(false);
    }
  }, [period, gstin]);

  // Auto-fetch live ledger balance when GSP API session is active and cache is missing
  useEffect(() => {
    if (!period || !gstin || !user?.hasPortalSession) return undefined;
    const cached = readCachedCashLedger(gstin, period);
    if (cached) return undefined;

    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchCashLedger();
    });
    return () => {
      cancelled = true;
    };
  }, [period, gstin, user?.hasPortalSession, fetchCashLedger]);

  // Unified PMT-02/PMT-05 balance extraction + Rule 88A + Rule 86A + Section 49(4) RCM + Interest/Late Fee
  const {
    totalOpeningItc,
    totalBlockedItc,
    cgstItcBal,
    sgstItcBal,
    igstItcBal,
    cessItcBal,
    totalItcBal,
    cgstCashBal,
    sgstCashBal,
    igstCashBal,
    cessCashBal,
    cgstIntrBal,
    sgstIntrBal,
    igstIntrBal,
    cessIntrBal,
    cgstFeeBal,
    sgstFeeBal,
    totalCashBal,
    totalRcmLiability,
    totalInterestPayable,
    totalLateFeePayable,
    igstIntrNeeded,
    cgstIntrNeeded,
    sgstIntrNeeded,
    cessIntrNeeded,
    cgstFeeNeeded,
    sgstFeeNeeded,
    totalCgstLiability: cgstLiability,
    totalSgstLiability: sgstLiability,
    totalIgstLiability: igstLiability,
    totalCessLiability: cessLiability,
    totalLiability,
    cgstPaidViaItc,
    sgstPaidViaItc,
    igstPaidViaItc,
    cessPaidViaItc,
    totalPaidViaItc,
    netCgstNeeded,
    netSgstNeeded,
    netIgstNeeded,
    netCessNeeded,
    totalNetCashNeeded,
    cgstShortage,
    sgstShortage,
    igstShortage,
    cessShortage,
    totalShortage,
    shortfallHeads,
    requiredMinorHeads,
    surplusCgst,
    surplusSgst,
    surplusIgst,
    surplusCess,
    totalSurplusItc,
    outwardHeads,
    rcmHeads,
    itcHeads
  } = useMemo(
    () =>
      computeGstr3bHubPreview({
        gstr3bData,
        g3bOutwardRows,
        g3bRcmRows,
        g3bItcRows,
        outwardLiability,
        rcmLiability,
        g3bItcAvailable,
        cashLedger
      }),
    [gstr3bData, g3bOutwardRows, g3bRcmRows, g3bItcRows, outwardLiability, rcmLiability, g3bItcAvailable, cashLedger]
  );

  const totalTable4Itc = itcHeads.totalTax;

  const isSufficient = cashLedger != null && totalShortage === 0;
  const needsCashOrItcOffset = Boolean(
    totalLiability > 0 ||
    totalInterestPayable > 0 ||
    totalLateFeePayable > 0 ||
    totalNetCashNeeded > 0
  );
  const hasNonNil3bActivity =
    Number(outwardLiability || 0) > 0 ||
    Number(rcmLiability || 0) > 0 ||
    Number(g3bItcAvailable || 0) > 0 ||
    totalLiability > 0;

  const handleApiOffset = async () => {
    if (offsetLockRef.current || is3bFiled || is3bOffsetDone) return;
    if (totalShortage > 0) {
      setIsChallanModalOpen(true);
      return;
    }
    offsetLockRef.current = true;
    setOffsettingApi(true);
    setSaveSuccessMsg(null);
    setSaveErrorMsg(null);
    try {
      const res = await offsetGstr3b(period, undefined, { usePortalSummary: true });
      const inner = res?.result || res;
      if (inner?.alreadyOffset || !inner?.skipped) {
        setLocalOffsetConfirmed(true);
        setSaveSuccessMsg(
          inner?.message ||
          res?.message ||
          'GSTR-3B tax liability offset completed on GST portal (Status: OFFSET). Proceed to Step 3 to file with EVC.'
        );
      } else {
        setSaveErrorMsg(
          inner?.message ||
          res?.message ||
          'Offset was skipped because GST portal RETSUM shows ₹0 liability. Save edited tables via RETSAVE first if liability exists.'
        );
      }
      if (fetchGstr3bData) {
        fetchGstr3bData(period);
      } else if (onFetchGstr3b) {
        onFetchGstr3b();
      }
      fetchCashLedger(true);
    } catch (err) {
      setSaveErrorMsg(err?.message || 'Unable to offset GSTR-3B liability right now.');
    } finally {
      offsetLockRef.current = false;
      setOffsettingApi(false);
    }
  };

  const handleRefresh = () => {
    if (fetchGstr3bData) {
      fetchGstr3bData(period);
    } else if (onFetchGstr3b) {
      onFetchGstr3b();
    }
    fetchCashLedger(true);
  };

  const handleNil = () => {
    if (onOpenNilModal) onOpenNilModal('GSTR3B');
  };

  const handleEvc = () => {
    if (onOpenEvcModal) {
      onOpenEvcModal('GSTR3B', {
        cashLedger,
        netCashPayable: totalNetCashNeeded,
        cashShortage: totalShortage,
        totalSurplusItc
      });
    }
  };

  const handlePortalFiling = (isNilMode = false) => {
    if (is3bFiled) return;
    if (onOpenPortalFilingModal) {
      onOpenPortalFilingModal(Boolean(isNilMode));
      return;
    }
    setLocalPortalFilingIsNil(Boolean(isNilMode));
    setIsLocalPortalFilingOpen(true);
  };

  return (
    <div className="space-y-4 pt-1">
      {/* Top Banner with Action Buttons */}
      <div className="p-4 rounded-xl bg-purple-50/70 border border-purple-200 text-purple-950 flex flex-col gap-3 shadow-xs">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-xs">
            <div className="w-10 h-10 rounded-xl bg-purple-100 text-purple-700 flex items-center justify-center shrink-0">
              <Scale className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <strong className="text-sm text-slate-900">GSTR-3B Summary Return &amp; Tax Offsetting</strong>
                {is3bFiled && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                    <CheckCircle2 className="w-3 h-3" />
                    Filed {gstr3bFiling?.arn ? `(${gstr3bFiling.arn})` : ''}
                  </span>
                )}
                {is3bDraftSaved && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                    Draft Saved on Portal
                  </span>
                )}
              </div>
              <p className="text-slate-600 mt-0.5 mb-0">
                Live Cash &amp; ITC reconciliation, Form GST PMT-06 Challan generation, and EVC return filing.
                {gstr3bData?.fetchedAt && (
                  <span className="ml-2 font-mono text-[11px] text-purple-800 font-semibold">
                    • Synced: {formatDate(gstr3bData.fetchedAt)}
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {is3bFiled ? (
              <>
                <ActionMenu
                  align="right"
                  ariaLabel="GSTR-3B actions"
                  items={[
                    {
                      id: 'refresh-3b',
                      label: gstr3bData ? 'Refresh 3B from Portal' : 'Fetch 3B from Portal',
                      icon: RefreshCw,
                      onClick: handleRefresh,
                      disabled: otherReturnsLoading || loadingCashLedger,
                    },
                    {
                      id: 'cash-ledger',
                      label: loadingCashLedger ? 'Checking Cash Ledger...' : 'Check Cash & ITC Ledger',
                      icon: Wallet,
                      onClick: () => fetchCashLedger(true),
                      disabled: loadingCashLedger,
                    },
                    {
                      id: 'saveob',
                      label: 'Opening Balance (SAVEOB)',
                      icon: BookOpen,
                      onClick: () => setIsOpeningBalanceModalOpen(true),
                    },
                    {
                      id: 'portal-tools',
                      label: 'Auto-Calc & Portal Tools',
                      icon: Sparkles,
                      onClick: () => setIsPortalToolsOpen(true),
                    },
                    {
                      id: 'portal-login-captcha',
                      label: 'GST Portal Login (CAPTCHA)',
                      icon: Globe,
                      onClick: () => {
                        setPendingRpaAfterLogin(false);
                        setIsPortalLoginOpen(true);
                      },
                    },
                    {
                      id: 'portal-file-3b',
                      label: 'File GSTR-3B via Portal (CAPTCHA + EVC)',
                      icon: ShieldCheck,
                      onClick: () => handlePortalFiling(false),
                      disabled: otherReturnsLoading,
                    },
                    {
                      id: 'portal-table6-offset',
                      label: runningRpaOffset ? 'Posting Table 6.1...' : 'Post Credit via Portal (Table 6.1)',
                      icon: KeyRound,
                      onClick: handleRunRpaOffset,
                      disabled: runningRpaOffset || otherReturnsLoading,
                    },
                  ]}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled
                  className="shrink-0 h-9 border-emerald-300 bg-emerald-50 text-emerald-800 font-semibold opacity-95 cursor-not-allowed"
                  title={`GSTR-3B officially filed${gstr3bFiling?.arn ? ` (ARN: ${gstr3bFiling.arn})` : ''}`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 mr-1.5 text-emerald-600" />
                  <span>Already Filed</span>
                </Button>
              </>
            ) : (
              <>
                {/* Secondary & Draft/Challan Actions inside Three-Dots Menu */}
                <ActionMenu
                  align="right"
                  ariaLabel="GSTR-3B actions"
                  items={[
                    {
                      id: 'edit-save-3b',
                      label: 'Edit Tables & Save (RETSAVE)',
                      icon: Edit3,
                      onClick: () => setIsTableEditorOpen(true),
                      disabled: otherReturnsLoading,
                    },
                    {
                      id: 'save-3b',
                      label: savingDraft ? 'Saving 3B...' : 'Quick Save 3B Draft (RETSAVE)',
                      icon: UploadCloud,
                      onClick: handleSaveDraft,
                      disabled: savingDraft || otherReturnsLoading || is3bOffsetDone,
                    },
                    {
                      id: 'pay-challan',
                      label: totalShortage > 0 ? `Pay Shortfall (${formatCurrency(totalShortage)})` : 'Pay Tax (Challan)',
                      icon: CreditCard,
                      onClick: () => setIsChallanModalOpen(true),
                    },
                    {
                      id: 'divider-portal',
                      divider: true,
                    },
                    {
                      id: 'refresh-3b',
                      label: gstr3bData ? 'Refresh 3B from Portal' : 'Fetch 3B from Portal',
                      icon: RefreshCw,
                      onClick: handleRefresh,
                      disabled: otherReturnsLoading || loadingCashLedger,
                    },
                    {
                      id: 'cash-ledger',
                      label: loadingCashLedger ? 'Checking Cash Ledger...' : 'Check Cash & ITC Ledger',
                      icon: Wallet,
                      onClick: () => fetchCashLedger(true),
                      disabled: loadingCashLedger,
                    },
                    {
                      id: 'saveob',
                      label: 'Opening Balance (SAVEOB)',
                      icon: BookOpen,
                      onClick: () => setIsOpeningBalanceModalOpen(true),
                    },
                    {
                      id: 'portal-tools',
                      label: 'Auto-Calc & Portal Tools',
                      icon: Sparkles,
                      onClick: () => setIsPortalToolsOpen(true),
                    },
                    {
                      id: 'portal-login-captcha',
                      label: 'GST Portal Login (CAPTCHA)',
                      icon: Globe,
                      onClick: () => {
                        setPendingRpaAfterLogin(false);
                        setIsPortalLoginOpen(true);
                      },
                    },
                    {
                      id: 'portal-file-3b',
                      label: 'File GSTR-3B via Portal (CAPTCHA + EVC)',
                      icon: ShieldCheck,
                      onClick: () => handlePortalFiling(false),
                      disabled: otherReturnsLoading,
                    },
                    {
                      id: 'portal-table6-offset',
                      label: runningRpaOffset ? 'Posting Table 6.1...' : 'Post Credit via Portal (Table 6.1)',
                      icon: KeyRound,
                      onClick: handleRunRpaOffset,
                      disabled: runningRpaOffset || otherReturnsLoading,
                    },
                  ]}
                />

                {/* Nil Return Button (same size as regular filing button) */}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleNil}
                  disabled={hasNonNil3bActivity}
                  leftIcon={<Zap className="w-3.5 h-3.5 text-amber-600" />}
                  className="shrink-0 h-9 min-w-[144px] justify-center text-xs font-semibold bg-white text-slate-700 shadow-2xs"
                  title={
                    hasNonNil3bActivity
                      ? 'Unavailable with active liability/ITC'
                      : 'File Nil GSTR-3B (Rule 67A)'
                  }
                >
                  File Nil Return
                </Button>

                {/* Regular Return Filing Button (same size as Nil Return button) */}
                <Button
                  variant="primary"
                  size="sm"
                  onClick={handleEvc}
                  leftIcon={<ShieldCheck className="w-3.5 h-3.5" />}
                  className="shrink-0 h-9 min-w-[144px] justify-center text-xs font-semibold bg-purple-700 hover:bg-purple-800 border-purple-800"
                  title="File GSTR-3B with EVC"
                >
                  File GSTR-3B
                </Button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* GSTR-3B 3-Step Portal Workflow Bar */}
      {gstr3bData && !is3bFiled && (
        <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-slate-100">
            <span className="text-xs font-bold text-slate-800">
              GSTR-3B Guided Filing Workflow (Portal Sequence)
            </span>
            <span className="text-[11px] text-slate-500">
              1. Edit &amp; Save Tables &rarr; 2. Offset Liability &rarr; 3. File with EVC
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {/* Step 1 */}
            <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-slate-800">1. View / Edit &amp; Save Tables</div>
                <div className="text-[11px] text-slate-500 truncate">
                  3.1 Tax: {formatCurrency(totalLiability)} • ITC: {formatCurrency(totalTable4Itc)}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIsTableEditorOpen(true)}
                disabled={otherReturnsLoading}
                className="shrink-0 h-8 text-[11px] bg-white"
              >
                <Edit3 className="w-3 h-3 mr-1" />
                <span>{is3bOffsetDone ? 'View Tables' : 'Edit & Save'}</span>
              </Button>
            </div>

            {/* Step 2 */}
            <div className={`p-2.5 rounded-lg border flex items-center justify-between gap-2 ${is3bOffsetDone ? 'border-emerald-200 bg-emerald-50/70' : totalShortage > 0 ? 'border-amber-200 bg-amber-50/70' : 'border-purple-200 bg-purple-50/50'}`}>
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-slate-800">2. Offset Liability (RETOFFSET)</div>
                <div className="text-[11px] text-slate-600 truncate">
                  {is3bOffsetDone
                    ? 'Portal Status: OFFSET completed'
                    : totalShortage > 0
                      ? `Challan Needed: ${formatCurrency(totalShortage)}`
                      : `Net Cash: ${formatCurrency(totalNetCashNeeded)}`}
                </div>
              </div>
              {is3bOffsetDone ? (
                <span className="shrink-0 px-2 py-1 rounded text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                  ✓ Offset Done
                </span>
              ) : totalShortage > 0 ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setIsChallanModalOpen(true)}
                  className="shrink-0 h-8 text-[11px] bg-amber-600 hover:bg-amber-700 border-amber-700"
                >
                  <CreditCard className="w-3 h-3 mr-1" />
                  <span>Pay Challan</span>
                </Button>
              ) : needsCashOrItcOffset ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={handleApiOffset}
                  disabled={offsettingApi || otherReturnsLoading}
                  className="shrink-0 h-8 text-[11px] bg-indigo-600 hover:bg-indigo-700 border-indigo-700"
                >
                  <KeyRound className={`w-3 h-3 mr-1 ${offsettingApi ? 'animate-spin' : ''}`} />
                  <span>{offsettingApi ? 'Offsetting...' : 'Offset Liability'}</span>
                </Button>
              ) : (
                <span className="shrink-0 px-2 py-1 rounded text-[11px] font-semibold bg-slate-100 text-slate-600">
                  No Liability
                </span>
              )}
            </div>

            {/* Step 3 */}
            <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-slate-800">3. File GSTR-3B (EVC OTP)</div>
                <div className="text-[11px] text-slate-500 truncate">
                  {is3bOffsetDone ? 'Offset verified • Ready for EVC' : 'Verify summary & submit EVC'}
                </div>
              </div>
              <Button
                variant="primary"
                size="sm"
                onClick={handleEvc}
                disabled={otherReturnsLoading}
                className="shrink-0 h-8 text-[11px] bg-purple-700 hover:bg-purple-800 border-purple-800"
              >
                <ShieldCheck className="w-3 h-3 mr-1" />
                <span>File with EVC</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Save Draft Notifications */}
      {saveSuccessMsg && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-xl p-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-medium">{saveSuccessMsg}</span>
          </div>
          <button onClick={() => setSaveSuccessMsg(null)} className="text-emerald-600 hover:text-emerald-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {saveErrorMsg && (
        <div className="bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-xl p-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            <span className="font-medium">{saveErrorMsg}</span>
          </div>
          <button onClick={() => setSaveErrorMsg(null)} className="text-rose-600 hover:text-rose-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* On-demand Fetch Prompt (before user clicks Fetch) */}
      {!gstr3bData ? (
        <div className="p-8 bg-white rounded-xl border border-dashed border-purple-300 text-center space-y-3 shadow-xs">
          <div className="w-12 h-12 rounded-2xl bg-purple-50 text-purple-600 flex items-center justify-center mx-auto">
            <Scale className="w-6 h-6" />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <h4 className="text-sm font-semibold text-slate-800">
              GSTR-3B Data Not Fetched Yet ({formatPeriod(period)})
            </h4>
            <p className="text-xs text-slate-500">
              To save GST API usage and portal sessions, GSTR-3B and live ledger balances are only fetched when you click the button below. Once fetched, the data stays visible in your workspace session until you logout.
            </p>
          </div>
          <div className="pt-1">
            <Button
              variant="fintech"
              size="sm"
              onClick={handleRefresh}
              disabled={otherReturnsLoading || loadingCashLedger}
              className="bg-purple-600 hover:bg-purple-700 text-white font-semibold"
            >
              <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${otherReturnsLoading || loadingCashLedger ? 'animate-spin' : ''}`} />
              <span>{otherReturnsLoading || loadingCashLedger ? 'Fetching GSTR-3B from Portal...' : 'Fetch GSTR-3B from Govt Portal'}</span>
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* Live Cash Ledger & ITC Balance Reconciliation Status Card */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <Coins className="w-4 h-4" />
            </div>
            <div>
              <h4 className="text-xs font-bold text-slate-900">Government Portal Ledger Balances</h4>
              <p className="text-[11px] text-slate-500">
                Fetched directly from TaxPro / GSTN Ledger API (Form GST PMT-01 / PMT-02)
              </p>
            </div>
          </div>

          {/* Status Badge */}
          {is3bOffsetDone ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              <span>Liability Offset Completed on Portal</span>
            </span>
          ) : cashLedger ? (
            isSufficient ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                <span>Cash Ledger Sufficient to Offset</span>
              </span>
            ) : (
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                  <span>Cash Shortage: {formatCurrency(totalShortage)}</span>
                </span>
                <Button
                  size="sm"
                  variant="fintech"
                  onClick={() => setIsChallanModalOpen(true)}
                  className="bg-purple-600 hover:bg-purple-700 text-white text-xs py-1 px-2.5 h-7"
                >
                  <CreditCard className="w-3 h-3 mr-1" />
                  <span>Generate Challan & Pay</span>
                </Button>
              </div>
            )
          ) : (
            <span className="text-xs text-slate-500">
              {loadingCashLedger ? 'Fetching ledger balances...' : 'Click "Check Cash Ledger" to load balances.'}
            </span>
          )}
        </div>

        {/* Live Balances Grid */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
          {/* Cash Ledger */}
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-700">Cash Ledger Balance (PMT-05)</span>
              <span className="font-bold text-indigo-700 font-mono">{formatCurrency(totalCashBal)}</span>
            </div>
            <div className="grid grid-cols-3 gap-1 text-[11px] text-slate-500 pt-1 border-t border-slate-200">
              <div>CGST: <strong className="text-slate-800">{formatCurrency(cgstCashBal)}</strong></div>
              <div>SGST: <strong className="text-slate-800">{formatCurrency(sgstCashBal)}</strong></div>
              <div>IGST: <strong className="text-slate-800">{formatCurrency(igstCashBal)}</strong></div>
            </div>
          </div>

          {/* ITC Ledger */}
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <div>
                <span className="font-semibold text-slate-700">Total Available ITC (PMT-02 + Table 4)</span>
                <p className="text-[10px] text-slate-500">
                  PMT-02: {formatCurrency(totalOpeningItc)} + {formatPeriod(period)} Table 4: {formatCurrency(totalTable4Itc)}
                </p>
              </div>
              <span className="font-bold text-emerald-700 font-mono text-sm">{formatCurrency(totalItcBal)}</span>
            </div>
            <div className="grid grid-cols-3 gap-1 text-[11px] text-slate-500 pt-1 border-t border-slate-200">
              <div>CGST: <strong className="text-slate-800">{formatCurrency(cgstItcBal)}</strong></div>
              <div>SGST: <strong className="text-slate-800">{formatCurrency(sgstItcBal)}</strong></div>
              <div>IGST: <strong className="text-slate-800">{formatCurrency(igstItcBal)}</strong></div>
            </div>
          </div>

          {/* Settlement Requirement */}
          <div className={`p-3 rounded-lg border space-y-1.5 ${is3bOffsetDone ? 'bg-emerald-50/60 border-emerald-200' : totalShortage > 0 ? 'bg-amber-50/60 border-amber-200' : 'bg-emerald-50/60 border-emerald-200'}`}>
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-700">Net Tax Payable (Cash)</span>
              <span className={`font-bold font-mono ${!is3bOffsetDone && totalShortage > 0 ? 'text-amber-800' : 'text-emerald-800'}`}>
                {formatCurrency(totalNetCashNeeded)}
              </span>
            </div>
            <div className="text-[11px] text-slate-600 pt-1 border-t border-slate-200/60 flex items-center justify-between">
              {is3bOffsetDone ? (
                <>
                  <span>Status: <strong className="text-emerald-700">Offset Completed</strong></span>
                  <span className="text-emerald-700 font-medium">Ready for EVC</span>
                </>
              ) : (
                <>
                  <span>Shortage: <strong className={totalShortage > 0 ? 'text-amber-800 font-bold' : 'text-emerald-700'}>{formatCurrency(totalShortage)}</strong></span>
                  {totalShortage > 0 ? (
                    <button
                      onClick={() => setIsChallanModalOpen(true)}
                      className="text-purple-700 hover:text-purple-900 font-semibold underline text-[11px]"
                    >
                      Pay via Challan &rarr;
                    </button>
                  ) : (
                    <span className="text-emerald-700 font-medium">Ready for offset</span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {cashLedgerError && (
          <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-center gap-2">
            <Info className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span>{cashLedgerError}</span>
          </div>
        )}
      </div>

      {/* 4 Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <MetricCard
          title="Table 3.1 Tax Liability"
          value={formatCurrency(totalLiability)}
          subtitle={totalRcmLiability > 0 ? `Includes RCM ₹${totalRcmLiability.toLocaleString('en-IN')} (Cash)` : 'From GSTR-3B outward & RCM supplies'}
          variant="default"
          icon={TrendingUp}
        />
        <MetricCard
          title="Table 4 ITC Reported / Available"
          value={g3bItcAvailable != null ? formatCurrency(g3bItcAvailable) : (totalItcBal > 0 ? formatCurrency(totalItcBal) : '₹0')}
          subtitle="Available for offsetting liability"
          variant="accent"
          icon={CheckCircle2}
        />
        <MetricCard
          title="Live Cash in Ledger"
          value={formatCurrency(totalCashBal)}
          subtitle="Available in Electronic Cash Ledger"
          variant="default"
          icon={Wallet}
        />
        <MetricCard
          title="Table 6.1 Net Cash Payable"
          value={formatCurrency(totalNetCashNeeded)}
          subtitle={totalShortage > 0 ? `Challan needed: ₹${totalShortage}` : 'Sufficient balance available'}
          variant={totalShortage > 0 ? 'warning' : 'default'}
          icon={Zap}
        />
      </div>

      {/* Compact GSTR-3B Return Tables Summary (3.1, 4, 5.1) */}
      <div className="bg-white rounded-xl border border-surface-border overflow-hidden shadow-xs">
        <div className="px-3.5 py-2.5 bg-slate-50 border-b border-surface-border flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Scale className="w-4 h-4 text-purple-700" />
            <span className="text-xs font-bold text-slate-800">
              GSTR-3B Table Summary (3.1 Outward/RCM, 4 ITC, 5.1 Interest)
            </span>
          </div>
          {!is3bFiled && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setIsTableEditorOpen(true)}
              className="h-7 px-2.5 text-[11px] bg-white"
            >
              <Edit3 className="w-3 h-3 mr-1" />
              <span>{is3bOffsetDone ? 'View Tables' : 'Edit & Save Tables'}</span>
            </Button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-50/70 text-slate-600 font-semibold border-b border-surface-border">
              <tr>
                <th className="py-2 px-3.5">GSTR-3B Section</th>
                <th className="py-2 px-3 text-right">Taxable Value</th>
                <th className="py-2 px-3 text-right">IGST</th>
                <th className="py-2 px-3 text-right">CGST</th>
                <th className="py-2 px-3 text-right">SGST</th>
                <th className="py-2 px-3 text-right">Cess</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              <tr className="hover:bg-slate-50/50">
                <td className="py-2 px-3.5 font-medium text-slate-800">3.1(a)/(b) Outward Taxable &amp; Zero-Rated Supplies</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(outwardHeads.taxable)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(outwardHeads.igst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(outwardHeads.cgst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(outwardHeads.sgst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(outwardHeads.cess)}</td>
              </tr>
              <tr className="hover:bg-slate-50/50">
                <td className="py-2 px-3.5 font-medium text-slate-800">3.1(d) Inward Supplies (Reverse Charge - Cash)</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(rcmHeads.taxable)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(rcmHeads.igst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(rcmHeads.cgst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(rcmHeads.sgst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(rcmHeads.cess)}</td>
              </tr>
              <tr className="hover:bg-slate-50/50 text-emerald-800">
                <td className="py-2 px-3.5 font-medium">4(C) Net Eligible ITC Available</td>
                <td className="py-2 px-3 text-right font-mono text-slate-400">-</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(itcHeads.igst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(itcHeads.cgst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(itcHeads.sgst)}</td>
                <td className="py-2 px-3 text-right font-mono">{formatCurrency(itcHeads.cess)}</td>
              </tr>
              {(totalInterestPayable > 0 || totalLateFeePayable > 0) && (
                <tr className="bg-amber-50/40 text-amber-900">
                  <td className="py-2 px-3.5 font-medium">5.1 Interest &amp; Late Fee</td>
                  <td className="py-2 px-3 text-right font-mono text-slate-400">-</td>
                  <td className="py-2 px-3 text-right font-mono">{formatCurrency(igstIntrNeeded)}</td>
                  <td className="py-2 px-3 text-right font-mono">{formatCurrency(cgstIntrNeeded + cgstFeeNeeded)}</td>
                  <td className="py-2 px-3 text-right font-mono">{formatCurrency(sgstIntrNeeded + sgstFeeNeeded)}</td>
                  <td className="py-2 px-3 text-right font-mono">{formatCurrency(cessIntrNeeded)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Table 6.1 Payment of Tax Settlement Ledger */}
      <div className="bg-white rounded-xl border border-surface-border overflow-hidden shadow-xs">
        <div className="p-3.5 bg-slate-50 border-b border-surface-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Scale className="w-4 h-4 text-purple-700" />
            <span className="text-xs font-bold text-slate-800">Table 6.1 Payment of Tax Settlement Ledger</span>
          </div>
          <span className="text-xs text-slate-500 font-mono">Period: {formatPeriod(period)}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-50/70 text-slate-600 font-semibold border-b border-surface-border">
              <tr>
                <th className="py-2.5 px-3.5">Tax Head</th>
                <th className="py-2.5 px-3.5 text-right">Tax Liability</th>
                <th className="py-2.5 px-3.5 text-right">Paid via ITC</th>
                <th className="py-2.5 px-3.5 text-right">Net Tax Payable (Cash)</th>
                <th className="py-2.5 px-3.5 text-right">Cash Ledger Balance</th>
                <th className="py-2.5 px-3.5 text-center">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {/* Central Tax (CGST) */}
              <tr className="hover:bg-slate-50/50">
                <td className="py-2.5 px-3.5 font-medium text-slate-800">Central Tax (CGST)</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">{formatCurrency(cgstLiability)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-emerald-700">{formatCurrency(cgstPaidViaItc)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">
                  {formatCurrency(netCgstNeeded)}
                  {(cgstIntrNeeded > 0 || cgstFeeNeeded > 0) && (
                    <div className="text-[10px] text-amber-700 font-normal">
                      {cgstIntrNeeded > 0 ? `Intr: ${formatCurrency(cgstIntrNeeded)}` : ''}
                      {cgstIntrNeeded > 0 && cgstFeeNeeded > 0 ? ' • ' : ''}
                      {cgstFeeNeeded > 0 ? `Fee: ${formatCurrency(cgstFeeNeeded)}` : ''}
                    </div>
                  )}
                </td>
                <td className="py-2.5 px-3.5 text-right font-mono text-indigo-700">
                  {formatCurrency(cgstCashBal)}
                  {(cgstIntrNeeded > 0 || cgstFeeNeeded > 0) && (
                    <div className="text-[10px] text-slate-500 font-normal">
                      {cgstIntrNeeded > 0 ? `Intr: ${formatCurrency(cgstIntrBal)}` : ''}
                      {cgstIntrNeeded > 0 && cgstFeeNeeded > 0 ? ' • ' : ''}
                      {cgstFeeNeeded > 0 ? `Fee: ${formatCurrency(cgstFeeBal)}` : ''}
                    </div>
                  )}
                </td>
                <td className="py-2.5 px-3.5 text-center">
                  {cgstShortage > 0 ? (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-100 text-amber-800">
                      Short: {formatCurrency(cgstShortage)}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                      ✓ Covered
                    </span>
                  )}
                </td>
              </tr>

              {/* State Tax (SGST) */}
              <tr className="hover:bg-slate-50/50">
                <td className="py-2.5 px-3.5 font-medium text-slate-800">State Tax (SGST)</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">{formatCurrency(sgstLiability)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-emerald-700">{formatCurrency(sgstPaidViaItc)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">
                  {formatCurrency(netSgstNeeded)}
                  {(sgstIntrNeeded > 0 || sgstFeeNeeded > 0) && (
                    <div className="text-[10px] text-amber-700 font-normal">
                      {sgstIntrNeeded > 0 ? `Intr: ${formatCurrency(sgstIntrNeeded)}` : ''}
                      {sgstIntrNeeded > 0 && sgstFeeNeeded > 0 ? ' • ' : ''}
                      {sgstFeeNeeded > 0 ? `Fee: ${formatCurrency(sgstFeeNeeded)}` : ''}
                    </div>
                  )}
                </td>
                <td className="py-2.5 px-3.5 text-right font-mono text-indigo-700">
                  {formatCurrency(sgstCashBal)}
                  {(sgstIntrNeeded > 0 || sgstFeeNeeded > 0) && (
                    <div className="text-[10px] text-slate-500 font-normal">
                      {sgstIntrNeeded > 0 ? `Intr: ${formatCurrency(sgstIntrBal)}` : ''}
                      {sgstIntrNeeded > 0 && sgstFeeNeeded > 0 ? ' • ' : ''}
                      {sgstFeeNeeded > 0 ? `Fee: ${formatCurrency(sgstFeeBal)}` : ''}
                    </div>
                  )}
                </td>
                <td className="py-2.5 px-3.5 text-center">
                  {sgstShortage > 0 ? (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-100 text-amber-800">
                      Short: {formatCurrency(sgstShortage)}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                      ✓ Covered
                    </span>
                  )}
                </td>
              </tr>

              {/* Integrated Tax (IGST) */}
              <tr className="hover:bg-slate-50/50">
                <td className="py-2.5 px-3.5 font-medium text-slate-800">Integrated Tax (IGST)</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">{formatCurrency(igstLiability)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-emerald-700">{formatCurrency(igstPaidViaItc)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">
                  {formatCurrency(netIgstNeeded)}
                  {igstIntrNeeded > 0 && (
                    <div className="text-[10px] text-amber-700 font-normal">
                      Intr: {formatCurrency(igstIntrNeeded)}
                    </div>
                  )}
                </td>
                <td className="py-2.5 px-3.5 text-right font-mono text-indigo-700">
                  {formatCurrency(igstCashBal)}
                  {igstIntrNeeded > 0 && (
                    <div className="text-[10px] text-slate-500 font-normal">
                      Intr: {formatCurrency(igstIntrBal)}
                    </div>
                  )}
                </td>
                <td className="py-2.5 px-3.5 text-center">
                  {igstShortage > 0 ? (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-100 text-amber-800">
                      Short: {formatCurrency(igstShortage)}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                      ✓ Covered
                    </span>
                  )}
                </td>
              </tr>

              {(cessLiability > 0 || cessItcBal > 0 || cessCashBal > 0 || cessIntrNeeded > 0) && (
                <tr className="hover:bg-slate-50/50">
                  <td className="py-2.5 px-3.5 font-medium text-slate-800">Compensation Cess</td>
                  <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">{formatCurrency(cessLiability)}</td>
                  <td className="py-2.5 px-3.5 text-right font-mono text-emerald-700">{formatCurrency(cessPaidViaItc)}</td>
                  <td className="py-2.5 px-3.5 text-right font-mono text-slate-900">
                    {formatCurrency(netCessNeeded)}
                    {cessIntrNeeded > 0 && (
                      <div className="text-[10px] text-amber-700 font-normal">
                        Intr: {formatCurrency(cessIntrNeeded)}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-3.5 text-right font-mono text-indigo-700">
                    {formatCurrency(cessCashBal)}
                    {cessIntrNeeded > 0 && (
                      <div className="text-[10px] text-slate-500 font-normal">
                        Intr: {formatCurrency(cessIntrBal)}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-3.5 text-center">
                    {cessShortage > 0 ? (
                      <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-100 text-amber-800">
                        Short: {formatCurrency(cessShortage)}
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                        ✓ Covered
                      </span>
                    )}
                  </td>
                </tr>
              )}

              {/* Total Row */}
              <tr className="bg-purple-50/40 font-bold border-t border-slate-200">
                <td className="py-2.5 px-3.5 text-purple-950">Total Tax</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-purple-950">{formatCurrency(totalLiability)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-emerald-800">
                  {formatCurrency(totalPaidViaItc)}
                </td>
                <td className="py-2.5 px-3.5 text-right font-mono text-purple-950">{formatCurrency(totalNetCashNeeded)}</td>
                <td className="py-2.5 px-3.5 text-right font-mono text-indigo-800">{formatCurrency(totalCashBal)}</td>
                <td className="py-2.5 px-3.5 text-center">
                  {is3bOffsetDone ? (
                    <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-100 text-emerald-800">
                      ✓ Offset Done
                    </span>
                  ) : totalShortage > 0 ? (
                    <button
                      onClick={() => setIsChallanModalOpen(true)}
                      className="px-2 py-1 rounded text-[11px] font-bold bg-purple-600 hover:bg-purple-700 text-white shadow-xs transition-colors"
                    >
                      Pay ₹{totalShortage}
                    </button>
                  ) : needsCashOrItcOffset ? (
                    <button
                      type="button"
                      onClick={handleApiOffset}
                      disabled={offsettingApi || otherReturnsLoading}
                      className="px-2.5 py-1 rounded text-[11px] font-bold bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs transition-colors disabled:opacity-60"
                    >
                      {offsettingApi ? 'Offsetting...' : 'Offset Now'}
                    </button>
                  ) : (
                    <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-100 text-emerald-800">
                      ✓ Ready to File
                    </span>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Carried Forward Surplus ITC to Next Period Banner */}
        <div className="px-4 py-3 bg-emerald-50/80 border-t border-emerald-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-md bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
            </div>
            <div>
              <span className="font-semibold text-emerald-950">
                Surplus ITC Carried Forward to Next Month (PMT-02):
              </span>
              <span className="ml-1.5 font-bold font-mono text-emerald-800 text-sm">
                {formatCurrency(totalSurplusItc)}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-3 text-[11px] text-emerald-800 font-mono">
            <span>CGST: <strong>{formatCurrency(surplusCgst)}</strong></span>
            <span>SGST: <strong>{formatCurrency(surplusSgst)}</strong></span>
            {surplusIgst > 0 && <span>IGST: <strong>{formatCurrency(surplusIgst)}</strong></span>}
            {surplusCess > 0 && <span>Cess: <strong>{formatCurrency(surplusCess)}</strong></span>}
          </div>
        </div>
        {totalRcmLiability > 0 && (
          <div className="px-4 py-2 bg-amber-50/70 border-t border-amber-100 text-[11px] text-amber-900">
            Reverse Charge (Table 3.1(d)) of <strong>{formatCurrency(totalRcmLiability)}</strong> is payable 100% in Cash under CGST Section 49(4); ITC cannot offset RCM liability.
          </div>
        )}
        {(totalInterestPayable > 0 || totalLateFeePayable > 0) && (
          <div className="px-4 py-2 bg-amber-50/70 border-t border-amber-100 text-[11px] text-amber-900">
            Portal Interest ({formatCurrency(totalInterestPayable)}) &amp; Late Fee ({formatCurrency(totalLateFeePayable)}) must be funded under Interest / Late Fee minor cash heads (Tax balance cannot auto-adjust them).
          </div>
        )}
        {totalBlockedItc > 0 && (
          <div className="px-4 py-2 bg-rose-50/70 border-t border-rose-100 text-[11px] text-rose-900">
            Rule 86A Blocked ITC of <strong>{formatCurrency(totalBlockedItc)}</strong> has been deducted from usable credit before Table 6.1 offset calculation.
          </div>
        )}
      </div>
      </>
      )}

      {/* Lazy-Loaded & Conditionally Mounted Sub-Modals */}
      <Suspense fallback={null}>
        {isChallanModalOpen && (
          <ChallanModal
            isOpen={isChallanModalOpen}
            onClose={() => setIsChallanModalOpen(false)}
            gstin={gstin}
            period={period}
            outwardLiability={totalLiability}
            cashShortage={totalShortage}
            taxBreakdown={{
              cgst: cashLedger ? cgstShortage : netCgstNeeded,
              sgst: cashLedger ? sgstShortage : netSgstNeeded,
              igst: cashLedger ? igstShortage : netIgstNeeded,
              cess: cashLedger ? cessShortage : netCessNeeded,
              total: cashLedger ? totalShortage : totalNetCashNeeded,
              shortfallHeads: cashLedger ? shortfallHeads : requiredMinorHeads
            }}
            onBalanceUpdated={(fresh) => {
              const data = fresh?.data || fresh;
              setCashLedger(data);
              if (typeof window !== 'undefined' && window.sessionStorage && period && data) {
                try {
                  sessionStorage.setItem(getCashLedgerKey(gstin, period), JSON.stringify(data));
                } catch {
                  // Non-critical session cache sync
                }
              }
            }}
            onProceedToFile={() => {
              setIsChallanModalOpen(false);
              handleEvc();
            }}
          />
        )}

        {isOpeningBalanceModalOpen && (
          <OpeningBalanceModal
            isOpen={isOpeningBalanceModalOpen}
            onClose={() => setIsOpeningBalanceModalOpen(false)}
            gstin={gstin}
            period={period}
          />
        )}

        {isPortalToolsOpen && (
          <Gstr3bPortalToolsModal
            isOpen={isPortalToolsOpen}
            onClose={() => setIsPortalToolsOpen(false)}
            gstin={gstin}
            period={period}
          />
        )}

        {isTableEditorOpen && (
          <Gstr3bTableEditorModal
            isOpen={isTableEditorOpen}
            onClose={() => setIsTableEditorOpen(false)}
            gstin={gstin}
            period={period}
            gstr3bData={gstr3bData}
            fallbackHeads={{ outwardHeads, rcmHeads, itcHeads }}
            isOffsetOrFiled={is3bOffsetDone}
            onSaved={(res) => {
              setSaveErrorMsg(null);
              setSaveSuccessMsg(
                res?.reference_id
                  ? `GSTR-3B tables saved to GST portal (Ref: ${res.reference_id}). Proceed to Step 2: Offset Liability.`
                  : 'GSTR-3B tables saved to GST portal. Proceed to Step 2: Offset Liability.'
              );
              if (fetchGstr3bData) {
                fetchGstr3bData(period);
              } else if (onFetchGstr3b) {
                onFetchGstr3b();
              }
              fetchCashLedger(true);
            }}
          />
        )}

        {isPortalLoginOpen && (
          <PortalLoginCaptchaModal
            isOpen={isPortalLoginOpen}
            onClose={() => {
              setIsPortalLoginOpen(false);
              setPendingRpaAfterLogin(false);
            }}
            onSuccess={(res) => {
              setIsPortalLoginOpen(false);
              if (pendingRpaAfterLogin) {
                setPendingRpaAfterLogin(false);
                void handleRunRpaOffset();
              } else {
                setSaveErrorMsg(null);
                setSaveSuccessMsg(res?.message || 'GST Portal session connected via CAPTCHA.');
              }
            }}
          />
        )}

        {isLocalPortalFilingOpen && (
          <Gstr3bPortalFilingModal
            isOpen={isLocalPortalFilingOpen}
            onClose={() => setIsLocalPortalFilingOpen(false)}
            period={period}
            gstin={gstin}
            isNil={localPortalFilingIsNil}
            summary={{
              outwardLiability: Number(outwardLiability || 0),
              rcmLiability: Number(rcmLiability || 0),
              totalLiability,
              eligibleItc: Number(g3bItcAvailable || totalTable4Itc || 0),
              netCashPayable: totalNetCashNeeded
            }}
            onOpenChallan={() => setIsChallanModalOpen(true)}
            onSuccess={(res) => {
              setSaveErrorMsg(null);
              setSaveSuccessMsg(
                res?.arn
                  ? `GSTR-3B filed via GST Portal! ARN: ${res.arn}`
                  : (res?.message || 'GSTR-3B filed successfully via GST Portal.')
              );
              if (fetchGstr3bData) fetchGstr3bData(period);
              else if (onFetchGstr3b) onFetchGstr3b();
            }}
          />
        )}
      </Suspense>
    </div>
  );
}

export default Gstr3bView;
