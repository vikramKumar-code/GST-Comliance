import { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getLastMonthPeriod } from '../hooks/useReturns';

// Custom Hooks
import { useReturnData } from '../hooks/useReturnData';
import useFocusTrap from '../hooks/useFocusTrap';
import usePagination from '../hooks/usePagination';

// Utilities
import {
  getDueDateDisplay,
  totalTaxForRows,
  buildSectionCards,
  computeGstr3bHubPreview
} from '../utils/returnHelpers';
import {
  isValidPeriod,
  isFuturePeriod,
  getCurrentIstPeriod,
  normalizeNilReturnType
} from '../utils/validators';

// Layout & UI Components
import PageHeader from '../components/ui/PageHeader';
import PeriodSelector from '../components/PeriodSelector';
import Button from '../components/ui/Button';
import {
  Calendar,
  ShieldCheck,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  X,
  RefreshCw
} from 'lucide-react';

// Returns Modular Components (eagerly needed for initial GSTR-1 view)
import ReturnSelector from '../components/returns/ReturnSelector';
import Gstr1Dashboard from '../components/returns/Gstr1Dashboard';
import SectionCards from '../components/returns/SectionCards';
import ActionBar from '../components/returns/ActionBar';
import EmptyStates from '../components/returns/EmptyStates';
import ConfirmDialog from '../components/common/ConfirmDialog';

import { prepareGstr1Filing } from '../api/returns.api';

// Code-split heavy views & modals so only active views load on demand
const AuthScreen = lazy(() => import('../components/returns/AuthScreen'));
const DrcAuditSimulator = lazy(() => import('../components/compliance/DrcAuditSimulator'));
const Gstr2bView = lazy(() => import('../components/returns/Gstr2bView'));
const Gstr2xView = lazy(() => import('../components/returns/Gstr2xView'));
const Gstr3bView = lazy(() => import('../components/returns/Gstr3bView'));
const InvoiceDrilldownModal = lazy(() => import('../components/returns/InvoiceDrilldownModal'));
const JsonViewerModal = lazy(() => import('../components/returns/JsonViewerModal'));
const NilReturnModal = lazy(() => import('../components/NilReturnModal'));
const ItcReconciliationModal = lazy(() => import('../components/ItcReconciliationModal'));
const Gstr1EvcModal = lazy(() => import('../components/Gstr1EvcModal'));
const Gstr3bPortalFilingModal = lazy(() => import('../components/Gstr3bPortalFilingModal'));
const PreFilingReviewModal = lazy(() => import('../components/returns/PreFilingReviewModal'));
const ChallanModal = lazy(() => import('../components/returns/ChallanModal'));

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const ALLOWED_RETURN_PATHS = new Set([
  '/notices',
  '/returns/summary',
  '/returns/filing-history'
]);

function normalizeReturnKey(value) {
  const raw = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

  if (raw === 'gstr1' || raw === 'r1' || raw === '1') return 'gstr1';
  if (raw === 'gstr2b' || raw === 'r2b' || raw === '2b') return 'gstr2b';
  if (raw === 'gstr2x' || raw === 'r2x' || raw === '2x' || raw === 'tcs') return 'gstr2x';
  if (raw === 'gstr3b' || raw === 'r3b' || raw === '3b' || raw === 'gstr3') {
    return 'gstr3b';
  }

  return null;
}

function normalizeReturnType(value) {
  const normalized = normalizeNilReturnType(value);

  if (normalized === 'GSTR1' || normalized === 'R1') return 'GSTR1';
  if (normalized === 'GSTR3B' || normalized === 'R3B' || normalized === 'GSTR3') {
    return 'GSTR3B';
  }

  return normalized || 'GSTR1';
}

function getIssueLabel(issue, fallback = 'Unknown') {
  if (!issue) return fallback;
  if (typeof issue === 'string') return issue;

  return (
    issue.invoiceNumber ||
    issue.inum ||
    issue.hsn_sc ||
    issue.hsn ||
    issue._id ||
    issue.id ||
    fallback
  );
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * GstReturnHubPage - Refactored Orchestrator Component for GST Return Hub
 *
 * Backend-aligned flow:
 * - GSTR-1 / GSTR-3B filing uses prepare-filing -> EVC OTP -> file-evc
 * - Nil filing uses statutory Rule 67A declaration + EVC
 * - Pending/timeout filing outcomes are shown as PENDING, not blind retry
 * - GSTR-1 local prepare blocking issues are surfaced before filing
 */
export default function GstReturnHubPage() {
  const { user, checkAuth, markPortalSessionVerified } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  /* ------------------------------------------------------------------------ */
  /* URL + Period + Return Selection                                          */
  /* ------------------------------------------------------------------------ */

  const urlPeriod = searchParams.get('period');
  const urlReturn = searchParams.get('return');
  const rawReturnTo = String(searchParams.get('returnTo') || '').trim();
  const safeReturnTo = ALLOWED_RETURN_PATHS.has(rawReturnTo) ? rawReturnTo : null;
  const forcePortalAuth = searchParams.get('portalAuth') === '1';

  const initialPeriod = useMemo(() => {
    const p = String(urlPeriod || '').trim();
    return isValidPeriod(p) ? p : getLastMonthPeriod();
  }, [urlPeriod]);

  const initialReturn = useMemo(
    () => normalizeReturnKey(urlReturn) || 'gstr1',
    [urlReturn]
  );

  const [period, setPeriod] = useState(initialPeriod);
  const [selectedReturn, setSelectedReturn] = useState(initialReturn);
  const [gstr2xData, setGstr2xData] = useState(null);

  const periodRef = useRef(period);
  const selectedReturnRef = useRef(selectedReturn);

  useEffect(() => {
    periodRef.current = period;
  }, [period]);

  useEffect(() => {
    selectedReturnRef.current = selectedReturn;
  }, [selectedReturn]);

  // Sync local state -> URL
  useEffect(() => {
    const next = new URLSearchParams(searchParams);

    if (next.get('period') !== period) {
      next.set('period', period);
    }

    if (next.get('return') !== selectedReturn) {
      next.set('return', selectedReturn);
    }

    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
  }, [period, selectedReturn, searchParams, setSearchParams]);

  // Sync external URL changes -> local state
  useEffect(() => {
    const p = String(urlPeriod || '').trim();

    if (isValidPeriod(p) && p !== periodRef.current) {
      setPeriod(p);
    }

    const r = normalizeReturnKey(urlReturn);

    if (r && r !== selectedReturnRef.current) {
      setSelectedReturn(r);
    }
  }, [urlPeriod, urlReturn]);

  /* ------------------------------------------------------------------------ */
  /* Page-level notices                                                       */
  /* ------------------------------------------------------------------------ */

  const [notice, setNotice] = useState(null);
  const [filingPending, setFilingPending] = useState(null);

  /* ------------------------------------------------------------------------ */
  /* Authentication / GSTN Portal Session State                               */
  /* ------------------------------------------------------------------------ */

  const authStateKey = user?.workspaceId || user?.gstin || 'no-workspace';

  const [verifiedState, setVerifiedState] = useState(null);
  const hasApiSession = Boolean(user?.hasPortalSession);
  const hasBrowserSession = Boolean(user?.portalCookiesSynced);
  const isVerified =
    verifiedState?.key === authStateKey
      ? verifiedState.value
      : (hasApiSession || hasBrowserSession);

  const setIsVerified = useCallback(
    (value) => setVerifiedState({ key: authStateKey, value }),
    [authStateKey]
  );

  const showAuthScreen = forcePortalAuth || !isVerified;

  const [authGstinOverride, setAuthGstinOverride] = useState(null);
  const authGstin =
    authGstinOverride?.key === authStateKey
      ? authGstinOverride.value
      : user?.gstin || user?.currentWorkspace?.gstin || '';

  const setAuthGstin = useCallback(
    (value) => setAuthGstinOverride({ key: authStateKey, value }),
    [authStateKey]
  );

  const [authUsernameOverride, setAuthUsernameOverride] = useState(null);
  const authUsername =
    authUsernameOverride?.key === authStateKey
      ? authUsernameOverride.value
      : user?.portalUsername || user?.username || user?.email?.split('@')[0] || '';

  const setAuthUsername = useCallback(
    (value) => setAuthUsernameOverride({ key: authStateKey, value }),
    [authStateKey]
  );

  const [otpState, setOtpState] = useState(null);
  const otpSent = otpState?.key === authStateKey && otpState.sent;
  const otpInput = otpState?.key === authStateKey ? otpState.value : '';

  const setOtpSent = useCallback(
    (sent) => setOtpState({ key: authStateKey, sent, value: '' }),
    [authStateKey]
  );

  const setOtpInput = useCallback(
    (value) =>
      setOtpState((previous) => ({
        key: authStateKey,
        sent: previous?.key === authStateKey && previous.sent,
        value
      })),
    [authStateKey]
  );

  const [taxpayerLookup, setTaxpayerLookup] = useState(null);
  const taxpayerDetails =
    taxpayerLookup?.gstin === String(authGstin || '').trim().toUpperCase()
      ? taxpayerLookup.details
      : null;

  const setTaxpayerDetails = useCallback(
    (details) =>
      setTaxpayerLookup({
        gstin: String(authGstin || '').trim().toUpperCase(),
        details
      }),
    [authGstin]
  );

  const [verifyingGstin, setVerifyingGstin] = useState(false);
  const [authConsent, setAuthConsent] = useState(true);
  const [authLoading, setAuthLoading] = useState(false);
  const [authErrorMsg, setAuthErrorMsg] = useState(null);
  const [authSuccessMsg, setAuthSuccessMsg] = useState(null);

  /* ------------------------------------------------------------------------ */
  /* Modals and Active Section State                                          */
  /* ------------------------------------------------------------------------ */

  const [activeSectionKey, setActiveSectionKey] = useState(null);
  const [isNilModalOpen, setIsNilModalOpen] = useState(false);
  const [isJsonModalOpen, setIsJsonModalOpen] = useState(false);
  const [isReconcileModalOpen, setIsReconcileModalOpen] = useState(false);
  const [isEvcModalOpen, setIsEvcModalOpen] = useState(false);
  const [isG3bPortalModalOpen, setIsG3bPortalModalOpen] = useState(false);
  const [g3bPortalIsNil, setG3bPortalIsNil] = useState(false);
  const [isPreFilingReviewOpen, setIsPreFilingReviewOpen] = useState(false);
  const [isHubChallanOpen, setIsHubChallanOpen] = useState(false);
  const [challanShortfallOverride, setChallanShortfallOverride] = useState(null);
  const [preFilingTargetType, setPreFilingTargetType] = useState('GSTR1');
  const [preFilingExtra, setPreFilingExtra] = useState(null);

  const [savingDraft, setSavingDraft] = useState(false);
  const [savedDraftRefId, setSavedDraftRefId] = useState(null);
  const [showSwitchConfirm, setShowSwitchConfirm] = useState(false);
  const saveDraftLockRef = useRef(false);

  const [evcReturnType, setEvcReturnType] = useState('GSTR1');
  const [nilReturnType, setNilReturnType] = useState('GSTR1');

  // Only trap container focus for non-portaled modals that do not manage their own focus trap
  const inlineOverlayOpen = Boolean(isPreFilingReviewOpen || isHubChallanOpen);

  const closeAllModals = useCallback(() => {
    setActiveSectionKey(null);
    setIsJsonModalOpen(false);
    setIsNilModalOpen(false);
    setIsReconcileModalOpen(false);
    setIsEvcModalOpen(false);
    setIsG3bPortalModalOpen(false);
    setIsPreFilingReviewOpen(false);
    setIsHubChallanOpen(false);
  }, []);

  const modalContainerRef = useFocusTrap(inlineOverlayOpen, closeAllModals);

  /* ------------------------------------------------------------------------ */
  /* Return Data Hook                                                         */
  /*                                                                          */
  /* Hook owns exclusions so InvoiceDrilldownModal toggle works correctly.    */
  /* ------------------------------------------------------------------------ */

  const {
    // GSTR-1 state
    gstr1Loading,
    gstr1Error,
    liveGstr1Error,
    prepareData,
    saveResult,
    setSaveResult,
    gstr1ViewMode,
    setGstr1ViewMode,
    liveGstr1Data,
    isDataNotAvailable,

    // GSTR-1 derived
    summary,
    sectionDetails,
    validationIssues,
    hasBlockingIssues,
    blockingIssueCount,
    gstr1Warnings,
    isPortalGstr1Active,
    portalB2bItems,
    portalB2clItems,
    portalB2csItems,
    portalCdnrItems,
    portalExpItems,
    portalNilItems,
    portalSupecoItems,
    portalEcomItems,
    portalHsnItems,
    portalDocItems,
    portalAllInvoices,
    portalB2clTaxable,
    portalB2clTax,
    portalB2csTaxable,
    portalB2csTax,
    portalCdnrTaxable,
    portalCdnrTax,
    portalExpTaxable,
    portalExpTax,
    portalNilAmount,
    portalSupecoTaxable,
    portalSupecoTax,
    portalEcomTaxable,
    portalEcomTax,
    portalHsnTaxable,
    portalHsnTax,
    g1Taxable,
    g1TotalTax,
    g1InvoiceCount,

    // GSTR-2B state
    gstr2bData,
    g2bTotals,
    g2bTotalTax,
    g2bCount,
    gstr2bListedItc,

    // GSTR-3B state
    gstr3bData,
    g3bOutwardRows,
    g3bRcmRows,
    g3bItcRows,
    outwardLiability,
    rcmLiability,
    outwardTaxableTurnover,
    g3bItcAvailable,

    // Other returns status
    otherReturnsLoading,
    otherReturnsError,

    // Actions
    fetchGstr1Data,
    fetchGstr2bData,
    fetchGstr3bData,

    // Exclusions
    excludedIds,
    canModifyExclusions,
    toggleExcludeInvoice,
    handleExcludeAll,
    handleIncludeAll,
    clearExclusions,

    // Seeding
    seeding,
    seedSuccessMsg,
    handleSeedSampleInvoices,

    // Filing history/status
    gstr1Filing,
    gstr3bFiling,
    gstr1ReadyFiling,
    gstr3bReadyFiling
  } = useReturnData(period, undefined, { enabled: !showAuthScreen });

  /* ------------------------------------------------------------------------ */
  /* Auth handlers                                                            */
  /* ------------------------------------------------------------------------ */

  const handleAuthSuccess = useCallback(
    (payload = {}) => {
      const isBrowserOnly = Boolean(payload?.portalBrowserOnly);
      if (isBrowserOnly) {
        void checkAuth?.({ silent: true }).catch(() => {});
      } else {
        markPortalSessionVerified?.(payload);
      }
      setIsVerified(true);
      setAuthErrorMsg(null);
      setAuthSuccessMsg(
        isBrowserOnly
          ? 'GST Portal browser session connected via CAPTCHA.'
          : 'GST portal session verified.'
      );

      if (safeReturnTo) {
        navigate(safeReturnTo, { replace: true });
        return;
      }

      if (forcePortalAuth) {
        const next = new URLSearchParams(searchParams);
        next.set('period', period);
        next.set('return', selectedReturn);
        next.delete('portalAuth');
        next.delete('returnTo');
        setSearchParams(next, { replace: true });
      }

      setNotice({
        type: 'success',
        message: isBrowserOnly
          ? 'Entered Returns Hub via Password + CAPTCHA! Local GSTR-1/3B data & Table 6.1 portal automation are active. Connect OTP anytime when GSP API filing/sync is needed.'
          : 'GST portal session verified. Loading live return data...'
      });
    },
    [
      checkAuth,
      markPortalSessionVerified,
      setIsVerified,
      safeReturnTo,
      navigate,
      forcePortalAuth,
      searchParams,
      selectedReturn,
      setSearchParams,
      period
    ]
  );

  const handleBackToCaller = useCallback(() => {
    if (safeReturnTo) {
      navigate(safeReturnTo);
      return;
    }

    if (forcePortalAuth) {
      const next = new URLSearchParams(searchParams);
      next.set('period', period);
      next.set('return', selectedReturn);
      next.delete('portalAuth');
      next.delete('returnTo');
      setSearchParams(next, { replace: true });
    }
  }, [
    safeReturnTo,
    navigate,
    forcePortalAuth,
    searchParams,
    period,
    selectedReturn,
    setSearchParams
  ]);

  const handleSwitchGstin = useCallback(() => {
    setShowSwitchConfirm(true);
  }, []);

  const confirmSwitchGstin = useCallback(() => {
    setShowSwitchConfirm(false);
    setIsVerified(false);
    setOtpSent(false);
    setOtpInput('');
    setAuthSuccessMsg(null);
    setAuthErrorMsg(null);
    setSaveResult(null);
    setSavedDraftRefId(null);
    setFilingPending(null);
    setNotice(null);
    clearExclusions();
    closeAllModals();
  }, [
    setIsVerified,
    setOtpSent,
    setOtpInput,
    setSaveResult,
    clearExclusions,
    closeAllModals
  ]);

  /* ------------------------------------------------------------------------ */
  /* Period / return handlers                                                 */
  /* ------------------------------------------------------------------------ */

  const handlePeriodChange = useCallback(
    (newPeriod) => {
      const p = String(newPeriod || '').trim();

      if (!isValidPeriod(p)) {
        setNotice({
          type: 'error',
          message: 'Invalid return period. Period must be MMYYYY and cannot be in the future.'
        });
        return;
      }

      if (isFuturePeriod(p)) {
        setNotice({
          type: 'error',
          message: 'Return period cannot be in the future.'
        });
        return;
      }

      setPeriod(p);
      clearExclusions();
      setSaveResult(null);
      setSavedDraftRefId(null);
      setFilingPending(null);
      setGstr2xData(null);
      setActiveSectionKey(null);
      setNotice(null);
    },
    [clearExclusions, setSaveResult]
  );

  const handleSelectReturnCard = useCallback(
    (returnKey) => {
      const key = normalizeReturnKey(returnKey) || 'gstr1';
      setSelectedReturn(key);
      setNotice(null);

      if (key === 'gstr1' && !prepareData) {
        fetchGstr1Data(period, undefined, false);
      }
    },
    [period, prepareData, fetchGstr1Data]
  );

  /* ------------------------------------------------------------------------ */
  /* Filing refresh helpers                                                   */
  /* ------------------------------------------------------------------------ */

  const refreshAfterFiling = useCallback(
    (type) => {
      const filingType = normalizeReturnType(type);

      // Always refresh GSTR-1 prepare + summary/filings.
      fetchGstr1Data(
        period,
        undefined,
        gstr1ViewMode === 'taxpro' && isVerified
      );

      // If a GSTR-3B was filed, also refresh GSTR-3B data and clear stale state/caches
      if (filingType === 'GSTR3B') {
        setPreFilingExtra(null);
        fetchGstr3bData(period);
        if (typeof window !== 'undefined' && window.sessionStorage) {
          const staleKeys = Object.keys(sessionStorage).filter(
            (k) => k.startsWith('gst_cache_gstr3b_') || k.startsWith('gst_cache_cash_ledger_')
          );
          staleKeys.forEach((k) => sessionStorage.removeItem(k));
        }
      }
    },
    [
      period,
      gstr1ViewMode,
      isVerified,
      fetchGstr1Data,
      fetchGstr3bData
    ]
  );

  const handleEvcSuccess = useCallback(
    (result) => {
      const type = normalizeReturnType(result?.type || evcReturnType);
      const arn = result?.arn || null;

      setSaveResult({
        message:
          result?.message ||
          `${type} successfully filed with EVC verification!`,
        ref_id: arn,
        gstin: authGstin
      });

      setFilingPending(null);
      setNotice({
        type: 'success',
        message: arn
          ? `${type} filed successfully. ARN: ${arn}`
          : `${type} filed successfully.`
      });

      refreshAfterFiling(type);
    },
    [evcReturnType, authGstin, setSaveResult, refreshAfterFiling]
  );

  const handleEvcPending = useCallback(
    (pending) => {
      const type = normalizeReturnType(pending?.type || evcReturnType);

      setFilingPending({
        type,
        period,
        message:
          pending?.message ||
          'The GST portal did not confirm the filing yet. Please check filing status before retrying.',
        referenceId:
          pending?.referenceId ||
          pending?.reference_id ||
          pending?.refId ||
          null
      });

      setNotice(null);
    },
    [evcReturnType, period]
  );

  const handleNilSuccess = useCallback(
    (result) => {
      const type = normalizeReturnType(result?.type || nilReturnType);
      const arn = result?.arn || null;

      setSaveResult({
        message:
          result?.message ||
          `Nil ${type} successfully filed under CGST Rule 67A!`,
        ref_id: arn,
        gstin: authGstin
      });

      setFilingPending(null);
      setNotice({
        type: 'success',
        message: arn
          ? `Nil ${type} filed successfully. ARN: ${arn}`
          : `Nil ${type} filed successfully.`
      });

      refreshAfterFiling(type);
    },
    [nilReturnType, authGstin, setSaveResult, refreshAfterFiling]
  );

  const handleNilPending = useCallback(
    (pending) => {
      const type = normalizeReturnType(pending?.type || nilReturnType);

      setFilingPending({
        type,
        period,
        message:
          pending?.message ||
          'The GST portal did not confirm the nil filing yet. Please check filing status before retrying.',
        referenceId:
          pending?.referenceId ||
          pending?.reference_id ||
          pending?.refId ||
          null
      });

      setNotice(null);
    },
    [nilReturnType, period]
  );

  /* ------------------------------------------------------------------------ */
  /* Modal open handlers                                                      */
  /* ------------------------------------------------------------------------ */

  const openPreFilingReview = useCallback((type = 'GSTR1', extra = null) => {
    const resolved = normalizeReturnType(type);
    setPreFilingTargetType(resolved);
    setPreFilingExtra(extra);
    setIsPreFilingReviewOpen(true);
    setNotice(null);
  }, []);

  const openEvcModal = useCallback((type = 'GSTR1') => {
    const resolved = normalizeReturnType(type);
    if (resolved === 'GSTR3B' && !hasApiSession) {
      setG3bPortalIsNil(false);
      setIsG3bPortalModalOpen(true);
      setNotice(null);
      return;
    }
    setEvcReturnType(resolved);
    setIsEvcModalOpen(true);
    setNotice(null);
  }, [hasApiSession]);

  const openG3bPortalFilingModal = useCallback((isNil = false) => {
    setG3bPortalIsNil(Boolean(isNil));
    setIsG3bPortalModalOpen(true);
    setNotice(null);
  }, []);

  const openNilModal = useCallback(
    (type) => {
      const resolved = normalizeReturnType(
        type || (selectedReturn === 'gstr3b' ? 'GSTR3B' : 'GSTR1')
      );
      if (resolved === 'GSTR3B' && !hasApiSession) {
        setG3bPortalIsNil(true);
        setIsG3bPortalModalOpen(true);
        setNotice(null);
        return;
      }

      setNilReturnType(resolved);
      setIsNilModalOpen(true);
      setNotice(null);
    },
    [hasApiSession, selectedReturn]
  );

  /* ------------------------------------------------------------------------ */
  /* GSTR-1 Draft Save (RETSAVE) Handler                                      */
  /* ------------------------------------------------------------------------ */

  const isG1DraftSaved = Boolean(gstr1ReadyFiling) || Boolean(savedDraftRefId);
  const g1DraftRefId = gstr1ReadyFiling?.referenceId || savedDraftRefId || null;

  const handleSaveDraft = useCallback(async () => {
    if (!period || saveDraftLockRef.current) return;
    saveDraftLockRef.current = true;
    setSavingDraft(true);
    setNotice(null);
    try {
      const res = await prepareGstr1Filing(period, Array.from(excludedIds));
      const refId = res?.reference_id || res?.referenceId || res?.ref_id || null;
      setSavedDraftRefId(refId);

      setSaveResult({
        message: 'GSTR-1 Draft saved to GST Portal (RETSAVE)! Live portal data loaded for review below.',
        ref_id: refId,
        gstin: authGstin,
        isDraft: true
      });

      // Switch to Govt Portal view so user reviews live portal data
      setGstr1ViewMode('taxpro');

      // Fetch live portal data (forceSync) and update filings status from GSTN/backend
      await fetchGstr1Data(period, excludedIds, true);

      setNotice({
        type: 'success',
        message: 'GSTR-1 Draft successfully saved on GST Portal! Please inspect the cards and invoices below in Govt Portal view. When satisfied, click "2. File with EVC OTP (Final)" to submit OTP.'
      });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err?.message || 'Failed to save GSTR-1 draft on GST Portal.'
      });
    } finally {
      saveDraftLockRef.current = false;
      setSavingDraft(false);
    }
  }, [period, excludedIds, authGstin, setSaveResult, setGstr1ViewMode, fetchGstr1Data]);

  /* ------------------------------------------------------------------------ */
  /* Memoized section cards                                                   */
  /* ------------------------------------------------------------------------ */

  const sectionCards = useMemo(
    () =>
      buildSectionCards({
        isPortalGstr1Active,
        portalB2bItems,
        portalB2clItems,
        portalB2csItems,
        portalCdnrItems,
        portalExpItems,
        portalNilItems,
        portalSupecoItems,
        portalEcomItems,
        portalHsnItems,
        portalDocItems,
        portalAllInvoices,
        portalB2clTaxable,
        portalB2clTax,
        portalB2csTaxable,
        portalB2csTax,
        portalCdnrTaxable,
        portalCdnrTax,
        portalExpTaxable,
        portalExpTax,
        portalNilAmount,
        portalSupecoTaxable,
        portalSupecoTax,
        portalEcomTaxable,
        portalEcomTax,
        portalHsnTaxable,
        portalHsnTax,
        summary,
        sectionDetails,
        prepareData,
        g1Taxable,
        g1TotalTax
      }),
    [
      isPortalGstr1Active,
      portalB2bItems,
      portalB2clItems,
      portalB2csItems,
      portalCdnrItems,
      portalExpItems,
      portalNilItems,
      portalSupecoItems,
      portalEcomItems,
      portalHsnItems,
      portalDocItems,
      portalAllInvoices,
      portalB2clTaxable,
      portalB2clTax,
      portalB2csTaxable,
      portalB2csTax,
      portalCdnrTaxable,
      portalCdnrTax,
      portalExpTaxable,
      portalExpTax,
      portalNilAmount,
      portalSupecoTaxable,
      portalSupecoTax,
      portalEcomTaxable,
      portalEcomTax,
      portalHsnTaxable,
      portalHsnTax,
      summary,
      sectionDetails,
      prepareData,
      g1Taxable,
      g1TotalTax
    ]
  );

  const { paginatedItems: paginatedSectionCards } = usePagination(
    sectionCards,
    12
  );

  const activeSection = sectionCards.find((c) => c.key === activeSectionKey);

  /* ------------------------------------------------------------------------ */
  /* Due date                                                                 */
  /* ------------------------------------------------------------------------ */

  const dueDateDisplay = useMemo(() => getDueDateDisplay(period), [period]);
  const currentIstPeriod = useMemo(() => getCurrentIstPeriod(), []);
  const isCurrentPeriodSelected = period === currentIstPeriod;

  /* ------------------------------------------------------------------------ */
  /* Render helpers                                                           */
  /* ------------------------------------------------------------------------ */

  const renderNotice = () => {
    if (!notice) return null;

    const isError = notice.type === 'error';
    const isSuccess = notice.type === 'success';

    return (
      <div
        role={isError ? 'alert' : 'status'}
        className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${isError
          ? 'border-rose-200 bg-rose-50 text-rose-800'
          : isSuccess
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
            : 'border-indigo-200 bg-indigo-50 text-indigo-800'
          }`}
      >
        <div className="flex items-start gap-2">
          {isError ? (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          ) : isSuccess ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{notice.message}</span>
        </div>

        <button
          type="button"
          onClick={() => setNotice(null)}
          className="shrink-0 rounded p-1 hover:bg-black/5"
          aria-label="Dismiss notice"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    );
  };

  const renderPendingFilingBanner = () => {
    if (!filingPending) return null;

    return (
      <div
        role="status"
        className="flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
      >
        <div className="flex items-start gap-2">
          <Clock className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <div className="font-semibold">
              {filingPending.type} filing status is pending
            </div>
            <div className="mt-1 text-xs">
              {filingPending.message}
            </div>
            {filingPending.referenceId && (
              <div className="mt-1 font-mono text-[11px]">
                Reference: {filingPending.referenceId}
              </div>
            )}
            <div className="mt-1 text-[11px] font-semibold text-amber-800">
              Do not file again immediately. Please check Filing History or GST portal status.
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => refreshAfterFiling(filingPending.type)}
          >
            <RefreshCw className="mr-1 h-3.5 w-3.5" />
            Refresh Status
          </Button>
          <button
            type="button"
            onClick={() => setFilingPending(null)}
            className="rounded p-1 hover:bg-black/5"
            aria-label="Dismiss pending notice"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  };

  const renderGstr1BlockingIssues = () => {
    if (selectedReturn !== 'gstr1') return null;
    if (!hasBlockingIssues) return null;

    const invalidInvoiceNumbers = validationIssues?.invalidInvoiceNumbers || [];
    const invalidDates = validationIssues?.invalidDates || [];
    const invalidHsn = validationIssues?.invalidHsn || [];
    const missingIrn = validationIssues?.missingIrn || [];
    const unclassifiedZeroRate = validationIssues?.unclassifiedZeroRate || [];
    const warnings = gstr1Warnings || [];

    return (
      <div
        role="alert"
        className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
      >
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
          <div className="flex-1">
            <div className="font-semibold">
              GSTR-1 filing blocked: {blockingIssueCount} data issue(s) found.
            </div>

            <div className="mt-2 space-y-2 text-xs">
              {invalidInvoiceNumbers.length > 0 && (
                <div>
                  <strong>Invalid invoice numbers:</strong>{' '}
                  {invalidInvoiceNumbers
                    .slice(0, 5)
                    .map((x) => getIssueLabel(x, 'Unknown'))
                    .join(', ')}
                  {invalidInvoiceNumbers.length > 5 ? ' ...' : ''}
                </div>
              )}

              {invalidDates.length > 0 && (
                <div>
                  <strong>Invalid invoice dates:</strong>{' '}
                  {invalidDates
                    .slice(0, 5)
                    .map((x) => getIssueLabel(x, 'Unknown'))
                    .join(', ')}
                  {invalidDates.length > 5 ? ' ...' : ''}
                </div>
              )}

              {invalidHsn.length > 0 && (
                <div>
                  <strong>Invalid HSN/SAC:</strong>{' '}
                  {invalidHsn
                    .slice(0, 5)
                    .map((x) => getIssueLabel(x, 'Unknown'))
                    .join(', ')}
                  {invalidHsn.length > 5 ? ' ...' : ''}
                </div>
              )}

              {missingIrn.length > 0 && (
                <div>
                  <strong>Missing IRN:</strong>{' '}
                  {missingIrn
                    .slice(0, 5)
                    .map((x) => getIssueLabel(x, 'Unknown'))
                    .join(', ')}
                  {missingIrn.length > 5 ? ' ...' : ''}
                </div>
              )}

              {unclassifiedZeroRate.length > 0 && (
                <div>
                  <strong>Unclassified zero-rated supplies:</strong>{' '}
                  {unclassifiedZeroRate
                    .slice(0, 5)
                    .map((x) => getIssueLabel(x, 'Unknown'))
                    .join(', ')}
                  {unclassifiedZeroRate.length > 5 ? ' ...' : ''}
                </div>
              )}

              {warnings.length > 0 && (
                <div className="pt-1 text-slate-600">
                  <strong>Warnings:</strong>
                  <ul className="mt-1 list-disc pl-4">
                    {warnings.slice(0, 5).map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderErrorBanner = ({
    title,
    error,
    onRetry,
    retrying
  }) => {
    if (!error) return null;

    const message =
      error?.message ||
      error?.error ||
      'Request failed. Please try again.';

    const code = error?.code || null;
    const errorCd = error?.errorCd || error?.error_cd || null;
    const retryAfter = error?.rateLimit?.retryAfterSeconds || null;

    return (
      <div
        role="alert"
        className="flex items-start justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
      >
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <div className="font-semibold">{title}</div>
            <div className="mt-1 text-xs">{message}</div>

            {(import.meta.env.DEV && (code || errorCd)) || retryAfter ? (
              <div className="mt-1 space-x-2 font-mono text-[11px] text-rose-600">
                {import.meta.env.DEV && code && <span>Code: {code}</span>}
                {import.meta.env.DEV && errorCd && <span>GSTN: {errorCd}</span>}
                {retryAfter && <span>Please wait {retryAfter}s before retrying</span>}
              </div>
            ) : null}
          </div>
        </div>

        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            disabled={retrying}
            className="shrink-0 font-semibold underline disabled:opacity-50"
          >
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        )}
      </div>
    );
  };

  // Compute GSTR-3B offset preview only when Challan or EVC filing modal is open
  const activeHubLedger = preFilingExtra?.cashLedger || null;
  const hubOffset = useMemo(() => {
    if (!isHubChallanOpen && !isEvcModalOpen) {
      return {
        totalLiability: 0,
        totalShortage: 0,
        totalNetCashNeeded: 0,
        cgstShortage: 0,
        sgstShortage: 0,
        igstShortage: 0,
        cessShortage: 0,
        netCgstNeeded: 0,
        netSgstNeeded: 0,
        netIgstNeeded: 0,
        netCessNeeded: 0,
        shortfallHeads: null,
        requiredMinorHeads: null,
        totalItcBal: 0,
      };
    }
    return computeGstr3bHubPreview({
      gstr3bData,
      g3bOutwardRows,
      g3bRcmRows,
      g3bItcRows,
      outwardLiability,
      rcmLiability,
      g3bItcAvailable,
      outwardTaxableTurnover,
      cashLedger: activeHubLedger,
    });
  }, [
    isHubChallanOpen,
    isEvcModalOpen,
    gstr3bData,
    g3bOutwardRows,
    g3bRcmRows,
    g3bItcRows,
    outwardLiability,
    rcmLiability,
    g3bItcAvailable,
    outwardTaxableTurnover,
    activeHubLedger,
  ]);
  const overrideHeads = challanShortfallOverride?.shortfallHeads || null;
  const overrideTotal = Number(challanShortfallOverride?.totalShortfall || 0);

  /* ------------------------------------------------------------------------ */
  /* RENDER: AUTH SCREEN                                                      */
  /* ------------------------------------------------------------------------ */

  if (showAuthScreen) {
    return (
      <Suspense
        fallback={
          <div className="p-8 text-center text-sm text-slate-500">
            Loading GST Portal authentication...
          </div>
        }
      >
        <AuthScreen
          authGstin={authGstin}
          setAuthGstin={setAuthGstin}
          authUsername={authUsername}
          setAuthUsername={setAuthUsername}
          otpSent={otpSent}
          setOtpSent={setOtpSent}
          otpInput={otpInput}
          setOtpInput={setOtpInput}
          taxpayerDetails={taxpayerDetails}
          setTaxpayerDetails={setTaxpayerDetails}
          verifyingGstin={verifyingGstin}
          setVerifyingGstin={setVerifyingGstin}
          authConsent={authConsent}
          setAuthConsent={setAuthConsent}
          authLoading={authLoading}
          setAuthLoading={setAuthLoading}
          authErrorMsg={authErrorMsg}
          setAuthErrorMsg={setAuthErrorMsg}
          authSuccessMsg={authSuccessMsg}
          setAuthSuccessMsg={setAuthSuccessMsg}
          onVerifySuccess={handleAuthSuccess}
          contextNotice={
            safeReturnTo === '/notices'
              ? 'Verifying OTP here links this taxpayer for both GST Return Hub and Orders & Notices. After verification you will return to Notices & Alerts automatically.'
              : null
          }
          submitVerifyLabel={
            safeReturnTo === '/notices' ? 'Verify OTP & Return to Notices →' : undefined
          }
          onCancelRedirect={
            safeReturnTo || (forcePortalAuth && isVerified) ? handleBackToCaller : undefined
          }
          cancelRedirectLabel={
            safeReturnTo === '/notices'
              ? 'Back to Notices & Alerts'
              : safeReturnTo
                ? 'Go Back'
                : 'Back to GST Return Hub'
          }
        />
      </Suspense>
    );
  }

  /* ------------------------------------------------------------------------ */
  /* RENDER: MAIN DASHBOARD                                                   */
  /* ------------------------------------------------------------------------ */

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Top Header */}
      <PageHeader
        title="GST Return Hub"
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50/90 px-3 py-1.5 text-xs font-medium text-amber-900 shadow-2xs">
              <Calendar className="h-3.5 w-3.5 text-amber-600" />
              <span>
                Due:{' '}
                <strong className="font-semibold text-amber-700">
                  {dueDateDisplay}
                </strong>
              </span>
            </div>

            <PeriodSelector
              selectedPeriod={period}
              onPeriodChange={handlePeriodChange}
            />

            <Button
              variant="outline"
              size="sm"
              onClick={handleSwitchGstin}
              className="border-brand-200 bg-brand-50/60 text-brand-800 hover:bg-brand-100/70"
              title="Switch GSTIN or connect your GST portal session with OTP"
            >
              <ShieldCheck className="mr-1.5 h-3.5 w-3.5 text-brand-700" />
              <span>
                {hasApiSession
                  ? 'Reconnect / Switch GSTIN'
                  : 'Connect Optional OTP (API)'}
              </span>
            </Button>
          </div>
        }
      />

      {/* Portal Browser-only (CAPTCHA) Mode Info Banner */}
      {isVerified && !hasApiSession && (
        <div
          role="status"
          className="rounded-lg border border-indigo-200 bg-indigo-50/80 px-4 py-3 text-xs text-indigo-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
        >
          <div className="flex items-start gap-2">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
            <div>
              <strong>Portal Browser Session Active (Password + CAPTCHA).</strong>{' '}
              Local GSTR-1/3B preparation, JSON export, Challan, and Table 6.1 portal offset are ready. For GSP API portal sync, RETSAVE, or EVC filing, connect optional GSTN OTP.
            </div>
          </div>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              setIsVerified(false);
              setOtpSent(false);
            }}
            className="shrink-0 bg-white border-indigo-300 text-indigo-700 hover:bg-indigo-100"
          >
            Connect GSTN OTP
          </Button>
        </div>
      )}

      {/* Notices */}
      {renderNotice()}
      {renderPendingFilingBanner()}

      {/* Current period warning */}
      {isCurrentPeriodSelected && (
        <div
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <strong>Current tax period is not closed.</strong>{' '}
              Filing for an ongoing month may be premature if transactions can
              still occur in the same period.
            </div>
          </div>
        </div>
      )}

      {/* GSTR-1 local prepare error */}
      {selectedReturn === 'gstr1' &&
        renderErrorBanner({
          title: 'GSTR-1 preparation failed',
          error: gstr1Error,
          retrying: gstr1Loading,
          onRetry: () => fetchGstr1Data(period, undefined, false)
        })}

      {/* Live GSTR-1 portal error */}
      {selectedReturn === 'gstr1' &&
        gstr1ViewMode === 'taxpro' &&
        renderErrorBanner({
          title: 'Live GSTR-1 portal data failed',
          error: liveGstr1Error,
          retrying: gstr1Loading,
          onRetry: () => fetchGstr1Data(period, undefined, true)
        })}

      {/* Other returns error */}
      {(selectedReturn === 'gstr2b' || selectedReturn === 'gstr3b') &&
        renderErrorBanner({
          title: selectedReturn === 'gstr2b' ? 'GSTR-2B data failed' : 'GSTR-3B data failed',
          error: otherReturnsError,
          retrying: otherReturnsLoading,
          onRetry: () =>
            selectedReturn === 'gstr2b'
              ? fetchGstr2bData(period)
              : fetchGstr3bData(period)
        })}

      {/* GSTR-1 blocking validation issues */}
      {renderGstr1BlockingIssues()}

      {/* No data calm state */}
      {selectedReturn === 'gstr1' && isDataNotAvailable && !gstr1Loading && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
          No GSTR-1 data is available for this period yet. Try another month or
          check invoice/bill records.
        </div>
      )}

      {/* Return Type Selector Cards */}
      <ReturnSelector
        selectedReturn={selectedReturn}
        onSelectReturn={handleSelectReturnCard}
        g1InvoiceCount={g1InvoiceCount}
        g2bCount={g2bCount}
        g2bTotalTax={g2bTotalTax}
        isG1Filed={Boolean(gstr1Filing)}
        isG3bFiled={Boolean(gstr3bFiling)}
        isG1Ready={Boolean(gstr1ReadyFiling)}
        isG3bReady={Boolean(gstr3bReadyFiling)}
        isG2xFiled={Boolean(gstr2xData?.filing?.status === 'Filed' && gstr2xData?.filing?.arn)}
        g2xCount={Number(gstr2xData?.computedTotals?.totalRecords || 0)}
        g3bNetCash={
          gstr3bData
            ? Math.max(
              0,
              Number(outwardLiability || 0) +
              Number(rcmLiability || 0) -
              Number(g3bItcAvailable || 0)
            )
            : null
        }
      />

      {/* DRC Audit Simulator */}
      {isPortalGstr1Active &&
        gstr3bData &&
        gstr2bData &&
        g3bOutwardRows.length &&
        g3bItcRows.length ? (
        <Suspense fallback={null}>
          <DrcAuditSimulator
            gstr1Tax={g1TotalTax}
            gstr3bTax={totalTaxForRows(g3bOutwardRows)}
            gstr2bItc={g2bTotalTax}
            gstr3bItc={g3bItcAvailable}
          />
        </Suspense>
      ) : (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
          Statutory risk comparison is unavailable until GSTR-1, GSTR-2B and
          GSTR-3B return data is loaded.
        </div>
      )}

      {/* GSTR-1 View */}
      {selectedReturn === 'gstr1' && (
        <Gstr1Dashboard
          period={period}
          gstr1Loading={gstr1Loading}
          gstr1Error={gstr1Error}
          liveGstr1Error={liveGstr1Error}
          prepareData={prepareData}
          liveGstr1Data={liveGstr1Data}
          gstr1ViewMode={gstr1ViewMode}
          setGstr1ViewMode={setGstr1ViewMode}
          excludedIds={excludedIds}
          canModifyExclusions={canModifyExclusions}
          fetchGstr1Data={fetchGstr1Data}
          onOpenNilModal={() => openNilModal('GSTR1')}
          onOpenJsonModal={() => setIsJsonModalOpen(true)}
          onOpenEvcModal={() => openPreFilingReview('GSTR1')}
          saveResult={saveResult}
          summary={summary}
          sectionDetails={sectionDetails}
          validationIssues={validationIssues}
          hasBlockingIssues={hasBlockingIssues}
          blockingIssueCount={blockingIssueCount}
          warnings={gstr1Warnings}
          isDataNotAvailable={isDataNotAvailable}
          SECTION_CARDS={paginatedSectionCards || sectionCards}
          onSectionCardClick={(key) => setActiveSectionKey(key)}
          seeding={seeding}
          seedSuccessMsg={seedSuccessMsg}
          handleSeedSampleInvoices={handleSeedSampleInvoices}
          ActionBarComponent={ActionBar}
          SectionCardsComponent={SectionCards}
          EmptyStatesComponent={EmptyStates}
          gstr1Filing={gstr1Filing}
          gstr1ReadyFiling={gstr1ReadyFiling}
          onSaveDraft={handleSaveDraft}
          savingDraft={savingDraft}
          isDraftSaved={isG1DraftSaved}
          draftRefId={g1DraftRefId}
        />
      )}

      {/* GSTR-2B View */}
      {selectedReturn === 'gstr2b' && (
        <Suspense fallback={<div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">Loading GSTR-2B view...</div>}>
          <Gstr2bView
            period={period}
            gstr2bData={gstr2bData}
            otherReturnsLoading={otherReturnsLoading}
            fetchGstr2bData={fetchGstr2bData}
            onOpenReconcileModal={() => setIsReconcileModalOpen(true)}
            g2bTotals={g2bTotals}
            g2bTotalTax={g2bTotalTax}
            g2bCount={g2bCount}
            gstr2bListedItc={gstr2bListedItc}
          />
        </Suspense>
      )}

      {/* GSTR-3B View */}
      {selectedReturn === 'gstr3b' && (
        <Suspense fallback={<div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">Loading GSTR-3B view...</div>}>
          <Gstr3bView
            period={period}
            gstin={authGstin}
            gstr3bData={gstr3bData}
            g3bOutwardRows={g3bOutwardRows}
            g3bRcmRows={g3bRcmRows}
            g3bItcRows={g3bItcRows}
            otherReturnsLoading={otherReturnsLoading}
            fetchGstr3bData={fetchGstr3bData}
            onOpenNilModal={(type = 'GSTR3B') => openNilModal(type)}
            onOpenEvcModal={(type = 'GSTR3B', extra = null) => openPreFilingReview(type, extra)}
            onOpenPortalFilingModal={openG3bPortalFilingModal}
            outwardLiability={outwardLiability}
            rcmLiability={rcmLiability}
            g3bItcAvailable={g3bItcAvailable}
            gstr3bFiling={gstr3bFiling}
            gstr3bReadyFiling={gstr3bReadyFiling}
          />
        </Suspense>
      )}

      {/* GSTR-2X View (TDS & TCS Credit Received - strict on-demand) */}
      {selectedReturn === 'gstr2x' && (
        <Suspense fallback={<div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">Loading GSTR-2X view...</div>}>
          <Gstr2xView
            period={period}
            gstin={authGstin}
            username={authUsername}
            userId={user?._id || user?.id}
            gstr2xData={gstr2xData}
            setGstr2xData={setGstr2xData}
            onFilingSuccess={(res) => {
              setNotice({
                type: 'success',
                message: res?.message || `GSTR-2X filed successfully (ARN: ${res?.arn || res?.ack_num}).`
              });
              setGstr2xData((prev) =>
                prev
                  ? {
                    ...prev,
                    filing: {
                      status: 'Filed',
                      arn: res?.arn || res?.ack_num || '',
                      ackNumber: res?.ack_num || res?.arn || ''
                    }
                  }
                  : prev
              );
              if (typeof window !== 'undefined' && window.sessionStorage) {
                const staleCash = Object.keys(sessionStorage).filter((k) =>
                  k.startsWith('gst_cache_cash_ledger_')
                );
                staleCash.forEach((k) => sessionStorage.removeItem(k));
              }
            }}
          />
        </Suspense>
      )}

      {/* Conditionally Mounted & Lazy-Loaded Modals */}
      <div ref={modalContainerRef}>
        <Suspense fallback={null}>
          {/* Pre-Filing Summary Review Modal */}
          {isPreFilingReviewOpen && (
            <PreFilingReviewModal
              isOpen={isPreFilingReviewOpen}
              onClose={() => setIsPreFilingReviewOpen(false)}
              returnType={preFilingTargetType}
              period={period}
              gstin={authGstin}
              gstr1Summary={summary}
              sectionDetails={sectionDetails}
              validationIssues={validationIssues}
              gstr3bData={gstr3bData}
              g3bOutwardRows={g3bOutwardRows}
              g3bRcmRows={g3bRcmRows}
              g3bItcRows={g3bItcRows}
              outwardLiability={outwardLiability}
              rcmLiability={rcmLiability}
              outwardTaxableTurnover={outwardTaxableTurnover}
              g3bItcAvailable={g3bItcAvailable}
              cashLedger={preFilingExtra?.cashLedger || null}
              onOpenChallan={() => setIsHubChallanOpen(true)}
              onConfirmAndProceed={() => openEvcModal(preFilingTargetType)}
            />
          )}

          {/* In-App PMT-06 Challan Generation Modal + EVC Filing Modal */}
          {isHubChallanOpen && hubOffset && (
            <ChallanModal
              isOpen={isHubChallanOpen}
              onClose={() => {
                setIsHubChallanOpen(false);
                setChallanShortfallOverride(null);
              }}
              gstin={authGstin}
              period={period}
              outwardLiability={hubOffset.totalLiability}
              cashShortage={
                overrideTotal > 0
                  ? overrideTotal
                  : (activeHubLedger ? hubOffset.totalShortage : hubOffset.totalNetCashNeeded)
              }
              taxBreakdown={
                overrideHeads
                  ? {
                    cgst: Number(overrideHeads.cgst?.tx || 0),
                    sgst: Number(overrideHeads.sgst?.tx || 0),
                    igst: Number(overrideHeads.igst?.tx || 0),
                    cess: Number(overrideHeads.cess?.tx || 0),
                    total: overrideTotal,
                    shortfallHeads: overrideHeads
                  }
                  : {
                    cgst: activeHubLedger ? hubOffset.cgstShortage : hubOffset.netCgstNeeded,
                    sgst: activeHubLedger ? hubOffset.sgstShortage : hubOffset.netSgstNeeded,
                    igst: activeHubLedger ? hubOffset.igstShortage : hubOffset.netIgstNeeded,
                    cess: activeHubLedger ? hubOffset.cessShortage : hubOffset.netCessNeeded,
                    total: activeHubLedger ? hubOffset.totalShortage : hubOffset.totalNetCashNeeded,
                    shortfallHeads: activeHubLedger ? hubOffset.shortfallHeads : hubOffset.requiredMinorHeads
                  }
              }
              onBalanceUpdated={(fresh) => {
                const data = fresh?.data || fresh;
                setPreFilingExtra((prev) => ({ ...(prev || {}), cashLedger: data }));
                setChallanShortfallOverride(null);
                if (typeof window !== 'undefined' && window.sessionStorage && period && data) {
                  try {
                    sessionStorage.setItem(
                      `gst_cache_cash_ledger_${authGstin || 'default'}_${period}`,
                      JSON.stringify(data)
                    );
                  } catch {
                    // Non-critical session cache sync
                  }
                }
                fetchGstr3bData(period);
              }}
              onProceedToFile={() => {
                setIsHubChallanOpen(false);
                setChallanShortfallOverride(null);
                openEvcModal('GSTR3B');
              }}
            />
          )}

          {/* EVC Filing Modal */}
          {isEvcModalOpen && hubOffset && (
            <Gstr1EvcModal
              isOpen={isEvcModalOpen}
              onClose={() => setIsEvcModalOpen(false)}
              period={period}
              gstin={authGstin}
              username={authUsername}
              workspaceName={
                user?.workspaceName || user?.currentWorkspace?.name || ''
              }
              returnType={evcReturnType}
              summary={
                evcReturnType === 'GSTR3B'
                  ? {
                    totalTaxable: outwardTaxableTurnover ?? 0,
                    totalTax: hubOffset.totalLiability,
                    eligibleItc: hubOffset.totalItcBal > 0 ? hubOffset.totalItcBal : (g3bItcAvailable ?? 0),
                    netCashPayable:
                      preFilingExtra?.netCashPayable ?? hubOffset.totalNetCashNeeded
                  }
                  : summary
              }
              excludedInvoiceIds={excludedIds}
              requiresOffset={
                evcReturnType === 'GSTR3B' &&
                (hubOffset.totalLiability > 0 || Number(g3bItcAvailable || 0) > 0)
              }
              alreadyPrepared={evcReturnType === 'GSTR1' ? isG1DraftSaved : Boolean(gstr3bReadyFiling)}
              preparedReferenceId={evcReturnType === 'GSTR1' ? g1DraftRefId : (gstr3bReadyFiling?.referenceId || null)}
              onOpenChallan={(details) => {
                setChallanShortfallOverride(details || null);
                setIsHubChallanOpen(true);
              }}
              onSuccess={handleEvcSuccess}
              onPending={handleEvcPending}
            />
          )}

          {/* Genius-Style In-App GSTR-3B Portal Filing Modal (CAPTCHA + EVC) */}
          {isG3bPortalModalOpen && (
            <Gstr3bPortalFilingModal
              isOpen={isG3bPortalModalOpen}
              onClose={() => setIsG3bPortalModalOpen(false)}
              period={period}
              gstin={authGstin}
              isNil={g3bPortalIsNil}
              summary={
                hubOffset
                  ? {
                    totalTaxable: outwardTaxableTurnover ?? 0,
                    outwardLiability: Number(outwardLiability || 0),
                    rcmLiability: Number(rcmLiability || 0),
                    totalLiability: hubOffset.totalLiability,
                    eligibleItc:
                      hubOffset.totalItcBal > 0 ? hubOffset.totalItcBal : Number(g3bItcAvailable || 0),
                    netCashPayable: preFilingExtra?.netCashPayable ?? hubOffset.totalNetCashNeeded
                  }
                  : null
              }
              onOpenChallan={(details) => {
                setChallanShortfallOverride(details || null);
                setIsHubChallanOpen(true);
              }}
              onSuccess={handleEvcSuccess}
            />
          )}

          {/* Invoice Drilldown Modal */}
          {Boolean(activeSection) && (
            <InvoiceDrilldownModal
              activeSection={activeSection}
              isPortalGstr1Active={isPortalGstr1Active}
              period={period}
              onClose={() => setActiveSectionKey(null)}
              onToggleExclude={toggleExcludeInvoice}
              onExcludeAll={handleExcludeAll}
              onIncludeAll={handleIncludeAll}
            />
          )}

          {/* Raw JSON Viewer Modal */}
          {isJsonModalOpen && (
            <JsonViewerModal
              isOpen={isJsonModalOpen}
              onClose={() => setIsJsonModalOpen(false)}
              prepareData={prepareData}
              authGstin={authGstin}
              period={period}
            />
          )}

          {/* Nil Return Modal */}
          {isNilModalOpen && (
            <NilReturnModal
              isOpen={isNilModalOpen}
              onClose={() => setIsNilModalOpen(false)}
              initialPeriod={period}
              initialType={nilReturnType}
              gstin={authGstin}
              username={authUsername}
              onSuccess={handleNilSuccess}
              onPending={handleNilPending}
            />
          )}

          {/* ITC Reconciliation Modal */}
          {isReconcileModalOpen && (
            <ItcReconciliationModal
              isOpen={isReconcileModalOpen}
              onClose={() => setIsReconcileModalOpen(false)}
              period={period}
            />
          )}
        </Suspense>
      </div>

      <ConfirmDialog
        isOpen={showSwitchConfirm}
        title="Switch or Reconnect GSTIN"
        message="This will clear the currently loaded portal return cache and disconnect your active GST portal OTP session so you can verify again."
        confirmLabel="Clear &amp; Reconnect"
        cancelLabel="Stay Connected"
        isDestructive={false}
        onConfirm={confirmSwitchGstin}
        onCancel={() => setShowSwitchConfirm(false)}
      />
    </div>
  );
}