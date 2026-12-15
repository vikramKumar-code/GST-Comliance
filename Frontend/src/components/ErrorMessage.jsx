import { useState, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  RefreshCw,
  KeyRound,
  LogIn,
  Lightbulb,
  X,
} from 'lucide-react';
import {
  sanitizeUserMessage,
  sanitizeValidationDetails,
  UNCERTAIN_FILING_MESSAGE,
} from '../utils/errorMessages';

/**
 * User-friendly, actionable Error & Notice Banner.
 * Replaces technical HTTP/Axios/JSON jargon with clear titles, explanations, and next steps.
 */
export default function ErrorMessage({ error, onRetry, onReconnect, className = '' }) {
  const [dismissedFor, setDismissedFor] = useState(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!error || dismissedFor === error) return null;

  const isString = typeof error === 'string';
  const code = isString ? null : error?.code;
  const status = isString ? null : error?.status;
  const sessionScope = isString ? null : error?.sessionScope;
  const rawData = isString ? null : error?.data;
  const requestId = isString ? null : error?.requestId || rawData?.requestId || null;
  const pendingVerification = Boolean(!isString && (error?.pendingVerification || rawData?.pendingVerification));
  const errorCd = isString
    ? null
    : error?.errorCd || error?.error_cd || rawData?.errorCd || rawData?.error_cd;
  const validationDetails = sanitizeValidationDetails(
    isString ? null : error?.validationDetails || rawData?.validationDetails || null
  );

  const primaryMessage = pendingVerification
    ? UNCERTAIN_FILING_MESSAGE
    : sanitizeUserMessage(
        isString ? error : error?.message,
        'Something went wrong. Please try again later.'
      );
  const lowerMsg = primaryMessage.toLowerCase();

  let errorTitle = 'Unable to Complete Action';
  let userTip = null;
  let actionType = null; // 'login' | 'otp' | null

  const isGstPortalError =
    code === 'PROVIDER_AUTH' ||
    code === 'PROVIDER_ERROR' ||
    sessionScope === 'portal';

  if (code === 'SESSION_EXPIRED' || status === 401) {
    if (sessionScope === 'app' && !lowerMsg.includes('otp') && !lowerMsg.includes('gst portal')) {
      errorTitle = 'Session Expired';
      userTip = 'Your login session has expired for security. Please sign in again to continue.';
      actionType = 'login';
    } else {
      errorTitle = 'GST Portal Session Expired';
      userTip = 'Your temporary GST Portal OTP session has expired. Verify a fresh OTP to reconnect.';
      actionType = 'otp';
    }
  } else if (isGstPortalError) {
    errorTitle = 'GST Portal Request Unsuccessful';
    if (
      errorCd === 'GSP102' ||
      errorCd === 'AUTH4038' ||
      errorCd === 'GSP052A' ||
      errorCd === 'AUTH4033' ||
      lowerMsg.includes('authtoken') ||
      lowerMsg.includes('otp session')
    ) {
      errorTitle = 'GST Portal Session Expired';
      userTip = 'Reconnect your GST Portal session with a fresh OTP from GST Return Hub.';
      actionType = 'otp';
    } else if (errorCd === 'OTP0010' || lowerMsg.includes('authorized signatory')) {
      errorTitle = 'Authorized Signatory Required';
      userTip = 'For Companies or LLPs, enter the personal PAN of an authorized Director or Partner.';
    } else if (errorCd === 'AUTH143' || lowerMsg.includes('invalid request parameters')) {
      errorTitle = 'Invalid Return Period or Details';
      userTip = 'Please confirm that the selected tax period (MMYYYY) is active on the GST portal.';
    } else if (errorCd === 'RET11406' || errorCd === 'RET11404') {
      errorTitle = 'Return Summary In Progress';
      userTip = 'The GST portal is still generating your summary. Wait 1–2 minutes and click Retry.';
    } else if (errorCd === 'AUTH4037') {
      errorTitle = 'GST Portal API Access Disabled';
      userTip = 'Log in to gst.gov.in and enable API Access under My Profile > Manage API Access.';
    } else if (errorCd === 'RET01202') {
      errorTitle = 'Previous Period Return Pending';
      userTip = 'File earlier tax periods first — the GST portal requires sequential monthly filing.';
    } else if (errorCd && String(errorCd).toUpperCase().startsWith('RTN-3BRCLM')) {
      errorTitle = 'ITC Reclaim Balance Mismatch';
      userTip = 'Reclaimed ITC in Table 4(D)(1) exceeds your Electronic Credit Reversal & Re-claimed ledger balance.';
    } else {
      userTip = 'Check your GST portal connection and return period, then try again.';
    }
  } else if (code === 'INVALID_GSTIN' || (lowerMsg.includes('gstin') && lowerMsg.includes('invalid'))) {
    errorTitle = 'Invalid GSTIN Format';
    userTip = 'Please enter a valid 15-character alphanumeric GSTIN (for example, 27AABCU9603R1ZM).';
  } else if (code === 'OTP_INVALID' || lowerMsg.includes('otp') || lowerMsg.includes('verification code')) {
    errorTitle = 'Invalid or Expired OTP';
    userTip = 'Double-check the digits you entered or request a new OTP.';
  } else if (code === 'FORBIDDEN' || status === 403 || lowerMsg.includes('permission')) {
    errorTitle = 'Permission Required';
    userTip = 'Your current workspace role does not allow this action. Ask a workspace Owner or Admin for access.';
  } else if (code === 'CONFLICT' || status === 409) {
    errorTitle = 'Duplicate or Conflicting Entry';
    userTip = 'A matching record already exists. Review your entries or update the existing record.';
  } else if (code === 'RATE_LIMITED' || status === 429) {
    errorTitle = 'Too Many Requests';
    userTip = 'Please wait a minute before trying again.';
  } else if (code === 'NETWORK_ERROR') {
    errorTitle = 'Connection Unavailable';
    userTip = 'Check your internet connection and verify the server is reachable, then try again.';
  } else if (code === 'REQUEST_TIMEOUT' || code === 'GATEWAY_TIMEOUT' || status === 504 || pendingVerification) {
    errorTitle = pendingVerification ? 'Status Verification Needed' : 'Request Timed Out';
    userTip = pendingVerification
      ? 'Check your return status on GST Return Hub before retrying this action.'
      : 'The request is taking longer than expected. Please check the status before retrying.';
  } else if (code === 'PROVIDER_DOWN' || code === 'SERVICE_UNAVAILABLE' || status === 503) {
    errorTitle = 'Service Temporarily Unavailable';
    userTip = 'GST service is temporarily unavailable. Please try again later.';
  } else if (status === 404 || code === 'NOT_FOUND' || code === 'DATA_NOT_AVAILABLE') {
    errorTitle = code === 'DATA_NOT_AVAILABLE' ? 'No Data Available Yet' : 'Record Not Found';
    userTip =
      code === 'DATA_NOT_AVAILABLE'
        ? 'No return data was found for this period. Try syncing or choosing another month.'
        : 'Requested information could not be found.';
  } else if (code === 'GST_VALIDATION_ERROR' || status === 422) {
    errorTitle = 'GST Details Need Attention';
    userTip = 'Some GST details are invalid. Please review the details and try again.';
  } else if (code === 'VALIDATION_ERROR' || status === 400) {
    errorTitle = 'Please Check Your Details';
    userTip = 'Review the highlighted information and correct any invalid fields.';
  }

  return (
    <div
      role="alert"
      aria-live="polite"
      className={`my-3 rounded-xl border border-rose-200 border-l-4 border-l-rose-600 bg-white p-4 shadow-xs animate-in ${className}`}
    >
      <div className="flex items-start gap-3">
        <div className="w-8 h-8 rounded-lg bg-rose-50 border border-rose-200/80 text-rose-600 flex items-center justify-center shrink-0 mt-0.5">
          <AlertCircle className="w-4 h-4" />
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2 flex-wrap">
            <h4 className="text-xs font-bold text-slate-900 tracking-tight mb-0">
              {errorTitle}
            </h4>

            <div className="flex items-center gap-1.5 flex-wrap">
              {actionType === 'login' && (
                <Link
                  to="/login"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-brand-800 hover:bg-brand-900 text-white text-[11px] font-semibold no-underline transition-colors"
                >
                  <LogIn className="w-3 h-3" />
                  Log In Again
                </Link>
              )}

              {actionType === 'otp' &&
                (onReconnect ? (
                  <button
                    type="button"
                    onClick={onReconnect}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-brand-800 hover:bg-brand-900 text-white text-[11px] font-semibold cursor-pointer transition-colors"
                  >
                    <KeyRound className="w-3 h-3" />
                    Reconnect Portal OTP
                  </button>
                ) : (
                  <Link
                    to="/returns"
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-brand-800 hover:bg-brand-900 text-white text-[11px] font-semibold no-underline transition-colors"
                  >
                    <KeyRound className="w-3 h-3" />
                    Reconnect Portal OTP
                  </Link>
                ))}

              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white hover:bg-rose-50 text-rose-700 border border-rose-300 text-[11px] font-semibold cursor-pointer transition-colors"
                >
                  <RefreshCw className="w-3 h-3" />
                  Retry
                </button>
              )}

              <button
                type="button"
                onClick={() => setDismissedFor(error)}
                aria-label="Dismiss error message"
                className="p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <p className="text-xs text-slate-700 mt-1 mb-0 leading-relaxed break-words">
            {primaryMessage}
          </p>

          {Array.isArray(validationDetails) && validationDetails.length > 0 && (
            <ul className="mt-1.5 mb-0 pl-4 list-disc space-y-0.5 text-[11px] text-rose-700">
              {validationDetails.slice(0, 5).map((item, i) => (
                <li key={i}>
                  {typeof item === 'string'
                    ? item
                    : item?.message || `${item?.field || 'Field'}: invalid value`}
                </li>
              ))}
            </ul>
          )}

          {userTip && (
            <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-slate-50 border border-slate-200/70 px-2.5 py-1.5 text-[11px] text-slate-600">
              <Lightbulb className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
              <span className="leading-snug">{userTip}</span>
            </div>
          )}

          {requestId && (
            <p className="mt-2 mb-0 text-[11px] text-slate-400">
              Reference ID: <span className="font-mono">{requestId}</span>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
