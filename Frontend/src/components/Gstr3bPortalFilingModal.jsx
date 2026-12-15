import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  ShieldCheck,
  Globe,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  X,
  KeyRound,
  Lock,
  CreditCard,
  UserCheck,
  Copy,
  Check,
  Zap,
  ArrowRight,
  Printer
} from 'lucide-react';
import useFocusTrap from '../hooks/useFocusTrap';
import { useAuth } from '../context/AuthContext';
import {
  startGstr3bPortalFiling,
  sendGstr3bPortalEvcOtp,
  verifyGstr3bPortalEvc,
  cancelGstr3bPortalFiling
} from '../api/returns.api';
import { formatCurrency, formatPeriod } from '../utils/format';
import Button from './ui/Button';
import Badge from './ui/Badge';
import PortalLoginCaptchaModal from './PortalLoginCaptchaModal';
import FilingCertificateModal from './FilingCertificateModal';

const STAGE_STEPS = [
  { id: 'prepare', label: '1. Save & Offset' },
  { id: 'evc', label: '2. Signatory & EVC' },
  { id: 'filed', label: '3. ARN Filed' }
];

export default function Gstr3bPortalFilingModal({
  isOpen,
  onClose,
  period,
  gstin,
  isNil = false,
  summary = null,
  onSuccess,
  onOpenChallan
}) {
  const { user } = useAuth();
  const modalRef = useRef(null);
  const otpInputRef = useRef(null);
  const filingSessionIdRef = useRef(null);
  const inFlightStartRef = useRef(false);
  const completedPortalLoginRef = useRef(false);
  const mountedRef = useRef(true);

  const [stage, setStage] = useState('CONNECTING'); // CONNECTING | NEED_PORTAL_LOGIN | READY_TO_FILE | OTP_SENT | FILED | ERROR
  const [filingSessionId, setFilingSessionId] = useState(null);
  const [signatories, setSignatories] = useState([]);
  const [selectedSignatory, setSelectedSignatory] = useState('');
  const [declarationAccepted, setDeclarationAccepted] = useState(false);
  const [localSummary, setLocalSummary] = useState(null);
  const [otp, setOtp] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState(null);
  const [errorDetails, setErrorDetails] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [filedResult, setFiledResult] = useState(null);
  const [copiedArn, setCopiedArn] = useState(false);
  const [isPortalLoginOpen, setIsPortalLoginOpen] = useState(false);
  const [isReceiptOpen, setIsReceiptOpen] = useState(false);

  const [prevOpenKey, setPrevOpenKey] = useState('');
  const currentOpenKey = `${Boolean(isOpen)}:${period || ''}:${Boolean(isNil)}`;
  if (currentOpenKey !== prevOpenKey) {
    setPrevOpenKey(currentOpenKey);
    if (isOpen) {
      setStage('CONNECTING');
      setFilingSessionId(null);
      setSignatories([]);
      setSelectedSignatory('');
      setDeclarationAccepted(false);
      setLocalSummary(null);
      setOtp('');
      setStatusMessage('');
      setError(null);
      setErrorDetails(null);
      setSubmitting(false);
      setFiledResult(null);
      setCopiedArn(false);
      setIsPortalLoginOpen(false);
      setIsReceiptOpen(false);
    }
  }

  useEffect(() => {
    completedPortalLoginRef.current = false;
  }, [currentOpenKey]);

  useFocusTrap(modalRef, isOpen && !isPortalLoginOpen && !isReceiptOpen);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const releaseSession = useCallback(() => {
    const activeId = filingSessionIdRef.current;
    filingSessionIdRef.current = null;
    if (activeId) {
      void cancelGstr3bPortalFiling(activeId).catch(() => {});
    }
  }, []);

  const beginPortalFiling = useCallback(async () => {
    if (inFlightStartRef.current) return;
    inFlightStartRef.current = true;
    releaseSession();
    if (!mountedRef.current || !period) {
      inFlightStartRef.current = false;
      return;
    }

    setStage('CONNECTING');
    setError(null);
    setErrorDetails(null);
    setStatusMessage(
      isNil
        ? 'Connecting to GST Portal and preparing Nil GSTR-3B return...'
        : 'Connecting to GST Portal, saving tables & checking Table 6.1 offset...'
    );

    try {
      const res = await startGstr3bPortalFiling(period, { isNil });
      if (!mountedRef.current) {
        if (res?.filingSessionId) {
          void cancelGstr3bPortalFiling(res.filingSessionId).catch(() => {});
        }
        return;
      }

      filingSessionIdRef.current = res.filingSessionId;
      setFilingSessionId(res.filingSessionId);
      const list = Array.isArray(res.signatories) ? res.signatories : [];
      setSignatories(list);
      setSelectedSignatory(list[0]?.value || list[0]?.label || '');
      setLocalSummary(res.localSummary || null);
      setStatusMessage('');
      setStage('READY_TO_FILE');
    } catch (err) {
      if (!mountedRef.current) return;
      const details = err?.details || err?.data?.details || null;
      const cd = String(err?.errorCd || err?.error_cd || details?.errorCd || '').toUpperCase();
      if (
        details?.portalAuthRequired ||
        cd === 'CAPTCHA_REQUIRED' ||
        cd === 'PORTAL_CREDENTIALS_MISSING'
      ) {
        // A successful CAPTCHA followed by another auth rejection means the
        // portal refused the new session. Reopening the same CAPTCHA modal
        // creates a confusing login loop and cannot repair that session.
        if (completedPortalLoginRef.current) {
          setStage('ERROR');
          setError(
            'GST Portal ne CAPTCHA login ke baad bhi session accept nahi kiya. Portal session reset karke dobara login karein; CAPTCHA ko baar-baar submit karne se filing continue nahi hogi.'
          );
          setErrorDetails(details);
          return;
        }
        setStage('NEED_PORTAL_LOGIN');
        setError(err?.message || 'GST Portal session login is required.');
        setErrorDetails(details);
        setIsPortalLoginOpen(true);
        return;
      }

      setStage('ERROR');
      setError(err?.message || 'Unable to prepare GSTR-3B on GST Portal.');
      setErrorDetails(details);
    } finally {
      inFlightStartRef.current = false;
    }
  }, [isNil, period, releaseSession]);

  useEffect(() => {
    if (!isOpen) {
      releaseSession();
      return undefined;
    }
    const timer = setTimeout(() => {
      void beginPortalFiling();
    }, 0);
    return () => {
      clearTimeout(timer);
      releaseSession();
    };
  }, [beginPortalFiling, isOpen, releaseSession]);

  const handleClose = () => {
    releaseSession();
    onClose?.();
  };

  const handleRequestEvc = async (e) => {
    e?.preventDefault?.();
    if (!filingSessionId || submitting) return;
    if (!selectedSignatory) {
      setError('Please select an Authorised Signatory.');
      return;
    }
    if (!declarationAccepted) {
      setError('Please accept the statutory filing declaration.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setErrorDetails(null);
    try {
      const res = await sendGstr3bPortalEvcOtp({
        filingSessionId,
        signatoryValue: selectedSignatory,
        declarationAccepted: true
      });
      if (!mountedRef.current) return;
      setStatusMessage(
        res?.message || 'EVC OTP sent to your registered mobile number & email.'
      );
      setStage('OTP_SENT');
      setTimeout(() => otpInputRef.current?.focus(), 60);
    } catch (err) {
      if (!mountedRef.current) return;
      const details = err?.details || err?.data?.details || null;
      const cd = String(err?.errorCd || err?.error_cd || '').toUpperCase();
      if (details?.portalAuthRequired || cd === 'CAPTCHA_REQUIRED') {
        setStage('NEED_PORTAL_LOGIN');
        setIsPortalLoginOpen(true);
      }
      setError(err?.message || 'Failed to trigger EVC OTP on GST Portal.');
      setErrorDetails(details);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleVerifyEvc = async (e) => {
    e?.preventDefault?.();
    if (!filingSessionId || submitting) return;
    const cleanOtp = String(otp || '').trim().toUpperCase();
    if (cleanOtp.length < 4) {
      setError('Please enter the EVC OTP received on mobile/email.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setErrorDetails(null);
    try {
      const res = await verifyGstr3bPortalEvc({
        filingSessionId,
        otp: cleanOtp
      });
      if (!mountedRef.current) return;
      // Backend already closed browser and cleared session on success
      filingSessionIdRef.current = null;
      setFilingSessionId(null);
      setFiledResult(res);
      setStage('FILED');
      onSuccess?.(res);
    } catch (err) {
      if (!mountedRef.current) return;
      const details = err?.details || err?.data?.details || null;
      const cd = String(err?.errorCd || err?.error_cd || '').toUpperCase();
      if (cd === 'SESSION_EXPIRED' || cd === 'NOT_FOUND') {
        filingSessionIdRef.current = null;
        setFilingSessionId(null);
        setStage('ERROR');
      }
      setError(err?.message || 'EVC verification failed. Please check the OTP and try again.');
      setErrorDetails(details);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleCopyArn = async () => {
    const arn = filedResult?.arn;
    if (!arn || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(arn);
      setCopiedArn(true);
      setTimeout(() => setCopiedArn(false), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  if (!isOpen) return null;

  const displaySummary = localSummary || summary || {};
  const totalOutward = Number(displaySummary.outwardLiability || 0);
  const totalRcm = Number(displaySummary.rcmLiability || 0);
  const totalLiability = Number(displaySummary.totalLiability ?? (totalOutward + totalRcm));
  const totalItc = Number(displaySummary.eligibleItc || 0);
  const netCash = Number(displaySummary.netCashPayable || 0);

  const activeStepIdx =
    stage === 'FILED' ? 2 : stage === 'OTP_SENT' || stage === 'READY_TO_FILE' ? 1 : 0;

  const isCashShortfall =
    String(errorDetails?.errorCd || errorDetails?.code || '').toUpperCase() === 'CASH_LEDGER_SHORTFALL' ||
    Boolean(errorDetails?.shortfallHeads);

  const displayGstin = gstin || user?.gstin || '—';

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4"
        role="dialog"
        aria-modal="true"
        aria-label="In-App GST Portal GSTR-3B Filing"
      >
        <div
          ref={modalRef}
          className="relative w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
        >
          {/* Header */}
          <div className="bg-indigo-950 bg-gradient-to-r from-indigo-950 via-purple-900 to-indigo-900 px-5 py-4 text-white flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                {isNil ? (
                  <Zap className="w-5 h-5 text-amber-300" />
                ) : (
                  <Globe className="w-5 h-5 text-emerald-300" />
                )}
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-base font-bold tracking-tight">
                    {isNil ? 'File Nil GSTR-3B via GST Portal' : 'File GSTR-3B via GST Portal'}
                  </h2>
                  <Badge className="bg-emerald-500/20 text-emerald-200 border border-emerald-400/30 text-[10px]">
                    CAPTCHA + EVC
                  </Badge>
                </div>
                <p className="text-xs text-indigo-100/90 mt-0.5">
                  Direct Genius-style portal filing for <span className="font-mono font-semibold">{displayGstin}</span> • Period{' '}
                  <span className="font-semibold">{formatPeriod(period)}</span>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close portal filing modal"
              className="rounded-lg p-1.5 text-indigo-200 hover:bg-white/10 hover:text-white transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* 3-Step Progress Bar */}
          <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 grid grid-cols-3 gap-2">
            {STAGE_STEPS.map((step, idx) => {
              const isDone = idx < activeStepIdx || stage === 'FILED';
              const isCurrent = idx === activeStepIdx && stage !== 'FILED';
              return (
                <div
                  key={step.id}
                  className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    isDone
                      ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                      : isCurrent
                      ? 'bg-purple-50 text-purple-900 border border-purple-200'
                      : 'bg-white text-slate-400 border border-slate-200'
                  }`}
                >
                  {isDone ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  ) : (
                    <span
                      className={`w-3.5 h-3.5 rounded-full flex items-center justify-center text-[9px] shrink-0 ${
                        isCurrent ? 'bg-purple-700 text-white' : 'bg-slate-200 text-slate-500'
                      }`}
                    >
                      {idx + 1}
                    </span>
                  )}
                  <span className="truncate">{step.label.replace(/^\d+\.\s*/, '')}</span>
                </div>
              );
            })}
          </div>

          {/* Body */}
          <div className="p-5 space-y-4">
            {/* Summary Strip */}
            {stage !== 'FILED' && (
              <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs">
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Total Tax Liability
                  </div>
                  <div className="mt-0.5 font-bold font-mono text-slate-900">
                    {isNil ? '₹0.00 (Nil)' : formatCurrency(totalLiability)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Eligible ITC
                  </div>
                  <div className="mt-0.5 font-bold font-mono text-emerald-700">
                    {isNil ? '₹0.00' : formatCurrency(totalItc)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Net Cash Payable
                  </div>
                  <div className="mt-0.5 font-bold font-mono text-purple-800">
                    {isNil ? '₹0.00' : formatCurrency(netCash)}
                  </div>
                </div>
              </div>
            )}

            {/* Error Banner */}
            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900 space-y-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <div className="font-semibold">Portal Filing Notice</div>
                    <p className="leading-relaxed text-rose-800">{error}</p>
                  </div>
                </div>
                {isCashShortfall && onOpenChallan && (
                  <div className="pt-1 flex justify-end">
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        handleClose();
                        onOpenChallan(errorDetails);
                      }}
                      leftIcon={<CreditCard className="w-3.5 h-3.5" />}
                      className="h-8 text-xs bg-rose-700 hover:bg-rose-800 border-rose-800"
                    >
                      Pay Cash Shortfall (PMT-06 Challan)
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* Stage 1: Connecting / Preparing */}
            {stage === 'CONNECTING' && (
              <div className="py-6 px-4 text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-purple-50 border border-purple-200 text-purple-700 flex items-center justify-center mx-auto">
                  <RefreshCw className="w-6 h-6 animate-spin" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-slate-900">
                    Preparing GSTR-3B on GST Portal
                  </h3>
                  <p className="text-xs text-slate-600 max-w-sm mx-auto leading-relaxed">
                    {statusMessage}
                  </p>
                </div>
                <div className="text-[11px] text-slate-400">
                  Do not close this dialog — this usually takes 10–25 seconds on the government portal.
                </div>
              </div>
            )}

            {/* Stage 1b: Portal Login Needed */}
            {stage === 'NEED_PORTAL_LOGIN' && (
              <div className="py-4 px-4 rounded-xl bg-amber-50/70 border border-amber-200 text-center space-y-3">
                <div className="w-11 h-11 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center mx-auto">
                  <Lock className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-amber-950">
                    GST Portal Session Refresh Needed
                  </h3>
                  <p className="text-xs text-amber-900 leading-relaxed max-w-sm mx-auto">
                    Your <span className="font-mono font-semibold">services.gst.gov.in</span> session expired on the GST server (or was cleared on restart). Refresh login with CAPTCHA once and GSTR-3B filing will resume automatically.
                  </p>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setIsPortalLoginOpen(true)}
                  leftIcon={<Globe className="w-4 h-4" />}
                  className="bg-amber-600 hover:bg-amber-700 border-amber-700 text-white"
                >
                  Open Portal Login (CAPTCHA)
                </Button>
              </div>
            )}

            {/* Stage 2a: Select Signatory + Declaration */}
            {stage === 'READY_TO_FILE' && (
              <form onSubmit={handleRequestEvc} className="space-y-4">
                <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-900 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>
                    {isNil
                      ? 'Nil GSTR-3B verified on portal and ready for EVC.'
                      : 'GSTR-3B tables saved & Table 6.1 offset verified on GST Portal.'}
                  </span>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Authorised Signatory
                  </label>
                  <div className="relative">
                    <UserCheck className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <select
                      value={selectedSignatory}
                      onChange={(e) => setSelectedSignatory(e.target.value)}
                      className="w-full h-10 pl-9 pr-3 rounded-xl border border-slate-300 bg-white text-xs font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                      required
                    >
                      {signatories.length === 0 && (
                        <option value="">No signatory found on portal</option>
                      )}
                      {signatories.map((sig) => (
                        <option key={sig.value} value={sig.value}>
                          {sig.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50/70 cursor-pointer hover:bg-slate-50">
                  <input
                    type="checkbox"
                    checked={declarationAccepted}
                    onChange={(e) => setDeclarationAccepted(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-purple-700 focus:ring-purple-600"
                  />
                  <span className="text-[11px] leading-relaxed text-slate-700">
                    I hereby solemnly affirm and declare that the information given herein above is true and correct to the best of my knowledge and belief and nothing has been concealed therefrom.
                  </span>
                </label>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button type="button" variant="outline" size="sm" onClick={handleClose}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={submitting || !selectedSignatory || !declarationAccepted}
                    className="bg-purple-700 hover:bg-purple-800 border-purple-800"
                    rightIcon={!submitting ? <ArrowRight className="w-3.5 h-3.5" /> : undefined}
                  >
                    {submitting ? 'Sending EVC OTP...' : 'Send EVC OTP & Proceed'}
                  </Button>
                </div>
              </form>
            )}

            {/* Stage 2b: Enter EVC OTP */}
            {stage === 'OTP_SENT' && (
              <form onSubmit={handleVerifyEvc} className="space-y-4">
                <div className="rounded-xl bg-indigo-50 border border-indigo-200 p-3 text-xs text-indigo-950 flex items-start gap-2">
                  <KeyRound className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">EVC OTP Dispatched by GST Portal</div>
                    <p className="text-[11px] text-indigo-800 mt-0.5">
                      {statusMessage ||
                        'Enter the EVC OTP received on the Authorised Signatory’s registered mobile and email.'}
                    </p>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Enter EVC OTP
                  </label>
                  <input
                    ref={otpInputRef}
                    type="text"
                    inputMode="text"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.toUpperCase().replace(/\s+/g, ''))}
                    placeholder="e.g. A1B2C3"
                    className="w-full h-11 px-4 rounded-xl border border-slate-300 text-center font-mono text-lg font-bold tracking-[0.35em] text-slate-900 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600 uppercase"
                    required
                  />
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <Button type="button" variant="outline" size="sm" onClick={handleClose}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={submitting || otp.trim().length < 4}
                    leftIcon={
                      submitting ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ShieldCheck className="w-3.5 h-3.5" />
                      )
                    }
                    className="bg-emerald-600 hover:bg-emerald-700 border-emerald-700"
                  >
                    {submitting ? 'Verifying & Filing...' : 'Verify EVC & File GSTR-3B'}
                  </Button>
                </div>
              </form>
            )}

            {/* Stage 3: Filed Success + Real ARN */}
            {stage === 'FILED' && filedResult && (
              <div className="py-3 text-center space-y-4">
                <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-8 h-8" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-base font-bold text-slate-900">
                    {isNil ? 'Nil GSTR-3B Filed Successfully!' : 'GSTR-3B Filed Successfully!'}
                  </h3>
                  <p className="text-xs text-slate-600">
                    {filedResult.message || 'Official ARN confirmed by GST Portal.'}
                  </p>
                </div>

                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-2 text-left">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-emerald-800">
                      Acknowledgement Reference Number (ARN)
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyArn}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:text-emerald-900"
                    >
                      {copiedArn ? (
                        <>
                          <Check className="w-3.5 h-3.5" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" /> Copy ARN
                        </>
                      )}
                    </button>
                  </div>
                  <div className="font-mono text-base font-bold text-emerald-950 tracking-wide break-all">
                    {filedResult.arn}
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-emerald-800 pt-1 border-t border-emerald-200/70">
                    <span>Period: <strong>{formatPeriod(period)}</strong></span>
                    <span>Filed On: <strong>{filedResult.filingDate}</strong></span>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setIsReceiptOpen(true)}
                    leftIcon={<Printer className="w-3.5 h-3.5" />}
                  >
                    Print / Save Receipt
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={handleClose}
                    className="bg-emerald-600 hover:bg-emerald-700 border-emerald-700"
                  >
                    Done &amp; Return to Hub
                  </Button>
                </div>
              </div>
            )}

            {/* Generic Error Retry */}
            {stage === 'ERROR' && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button type="button" variant="outline" size="sm" onClick={handleClose}>
                  Close
                </Button>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setIsPortalLoginOpen(true)}
                    leftIcon={<Globe className="w-3.5 h-3.5" />}
                  >
                    Re-login Portal
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() => void beginPortalFiling()}
                    leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                    className="bg-purple-700 hover:bg-purple-800 border-purple-800"
                  >
                    Retry Portal Filing
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Inline Portal CAPTCHA Login Fallback */}
      {isPortalLoginOpen && (
        <PortalLoginCaptchaModal
          isOpen={isPortalLoginOpen}
          onClose={() => setIsPortalLoginOpen(false)}
          onSuccess={() => {
            completedPortalLoginRef.current = true;
            setIsPortalLoginOpen(false);
            void beginPortalFiling();
          }}
        />
      )}

      {/* Printable Acknowledgement Certificate Receipt */}
      {isReceiptOpen && filedResult?.arn && (
        <FilingCertificateModal
          isOpen={isReceiptOpen}
          onClose={() => setIsReceiptOpen(false)}
          filing={{
            arn: filedResult.arn,
            period: filedResult.period || period,
            type: 'GSTR3B',
            filingDate: filedResult.filedAtIso || new Date().toISOString(),
            dateStr: filedResult.filingDate,
            mode: isNil ? 'NIL_EVC' : 'EVC',
            isNil,
            gstin: displayGstin,
            summary: {
              taxable: Number(filedResult.summary?.outwardTaxable || displaySummary.totalTaxable || 0),
              totalTax: Number(filedResult.summary?.totalTax ?? totalLiability),
              eligibleItc: Number(filedResult.summary?.eligibleItc ?? totalItc),
              netCashPayable: Number(filedResult.summary?.netCashPayable ?? netCash)
            }
          }}
          workspace={{
            gstin: displayGstin,
            name: user?.workspaceName || user?.currentWorkspace?.name || ''
          }}
        />
      )}
    </>,
    document.body
  );
}

