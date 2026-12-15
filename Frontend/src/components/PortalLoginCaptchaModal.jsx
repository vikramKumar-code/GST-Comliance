import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Globe,
  ShieldCheck,
  RefreshCw,
  X,
  Eye,
  EyeOff,
  Lock,
  CheckCircle2,
  AlertCircle,
  KeyRound
} from 'lucide-react';
import useFocusTrap from '../hooks/useFocusTrap';
import { useAuth } from '../context/AuthContext';
import {
  startPortalLogin,
  refreshPortalLoginCaptcha,
  submitPortalLogin,
  cancelPortalLogin
} from '../api/auth.api';
import Button from './ui/Button';
import Badge from './ui/Badge';

export default function PortalLoginCaptchaModal({
  isOpen,
  onClose,
  onSuccess,
  defaultUsername = '',
  title = 'GST Portal Login (CAPTCHA)',
  subtitle = 'Sign in directly to services.gst.gov.in to sync your browser session for Table 6.1 offset & portal automation.'
}) {
  const { user, checkAuth } = useAuth();
  const modalRef = useRef(null);
  const captchaInputRef = useRef(null);
  const loginSessionIdRef = useRef(null);

  const [loginSessionId, setLoginSessionId] = useState(null);
  const [captchaImg, setCaptchaImg] = useState(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [captcha, setCaptcha] = useState('');
  const [saveCredentials, setSaveCredentials] = useState(true);
  const [hasSavedPassword, setHasSavedPassword] = useState(false);

  const [initializing, setInitializing] = useState(false);
  const [refreshingCaptcha, setRefreshingCaptcha] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [connectedResult, setConnectedResult] = useState(null);

  const hintUsername = String(defaultUsername || user?.gstPortalUsername || user?.portalUsername || '').trim();
  const fallbackGstin = user?.gstin || '';
  const workspaceHasSavedPassword = Boolean(user?.hasPortalPassword);

  const [prevIsOpen, setPrevIsOpen] = useState(false);
  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    setPassword('');
    setCaptcha('');
    setError(null);
    setConnectedResult(null);
    if (!isOpen) {
      setLoginSessionId(null);
      setCaptchaImg(null);
    }
  }

  useFocusTrap(modalRef, isOpen);

  const releaseSession = useCallback(() => {
    const activeId = loginSessionIdRef.current;
    loginSessionIdRef.current = null;
    if (activeId) {
      void cancelPortalLogin(activeId).catch(() => {});
    }
  }, []);

  const initSession = useCallback(async () => {
    releaseSession();
    setInitializing(true);
    setError(null);
    setConnectedResult(null);
    setCaptcha('');
    setCaptchaImg(null);

    try {
      const res = await startPortalLogin({ username: hintUsername });
      loginSessionIdRef.current = res.loginSessionId;
      setLoginSessionId(res.loginSessionId);
      setCaptchaImg(res.captchaImageBase64 || null);
      setUsername(res.username || hintUsername || fallbackGstin);
      setHasSavedPassword(Boolean(res.hasSavedPassword || workspaceHasSavedPassword));
      setTimeout(() => captchaInputRef.current?.focus(), 60);
    } catch (err) {
      setError(err?.message || 'Unable to load GST Portal CAPTCHA. Please try again.');
    } finally {
      setInitializing(false);
    }
  }, [releaseSession, hintUsername, fallbackGstin, workspaceHasSavedPassword]);

  useEffect(() => {
    if (!isOpen) {
      releaseSession();
      return undefined;
    }

    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) {
        void initSession();
      }
    });
    return () => {
      cancelled = true;
      releaseSession();
    };
  }, [isOpen, initSession, releaseSession]);

  const handleClose = useCallback(() => {
    if (submitting) return;
    releaseSession();
    onClose?.();
  }, [submitting, releaseSession, onClose]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClose]);

  const handleRefreshCaptcha = async () => {
    if (!loginSessionId || refreshingCaptcha || submitting) {
      if (!loginSessionId) await initSession();
      return;
    }
    setRefreshingCaptcha(true);
    setError(null);
    setCaptcha('');
    try {
      const res = await refreshPortalLoginCaptcha(loginSessionId);
      if (res?.captchaImageBase64) {
        setCaptchaImg(res.captchaImageBase64);
      }
      setTimeout(() => captchaInputRef.current?.focus(), 50);
    } catch (err) {
      const msg = err?.message || 'Could not refresh CAPTCHA.';
      setError(msg);
      if (err?.code === 'SESSION_EXPIRED') {
        await initSession();
      }
    } finally {
      setRefreshingCaptcha(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting || initializing) return;

    if (!loginSessionId) {
      setError('Portal login session is not ready. Refreshing CAPTCHA...');
      await initSession();
      return;
    }

    if (!username.trim()) {
      setError('Please enter your GST Portal Username.');
      return;
    }

    if (!password && !hasSavedPassword) {
      setError('Please enter your GST Portal Password.');
      return;
    }

    if (!captcha.trim()) {
      setError('Please enter the CAPTCHA characters shown above.');
      captchaInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const res = await submitPortalLogin({
        loginSessionId,
        username: username.trim(),
        password: password || '',
        captcha: captcha.trim(),
        saveCredentials
      });

      loginSessionIdRef.current = null;
      setLoginSessionId(null);
      setConnectedResult(res);
      await checkAuth({ silent: true }).catch(() => {});

      if (typeof onSuccess === 'function') {
        await onSuccess(res);
      }
    } catch (err) {
      const details = err?.details || err?.data?.details || null;
      if (details?.captchaImageBase64) {
        setCaptchaImg(details.captchaImageBase64);
      }
      if (details?.loginSessionId) {
        loginSessionIdRef.current = details.loginSessionId;
        setLoginSessionId(details.loginSessionId);
      }
      setCaptcha('');
      setError(err?.message || 'GST Portal login failed. Please verify credentials & CAPTCHA.');
      setTimeout(() => captchaInputRef.current?.focus(), 50);
      if (err?.code === 'SESSION_EXPIRED') {
        await initSession();
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  const modalContent = (
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="portal-captcha-modal-title"
    >
      <div
        ref={modalRef}
        className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
      >
        <div className="px-5 py-4 bg-gradient-to-r from-slate-900 via-indigo-950 to-purple-950 text-white flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-white/10 border border-white/15 flex items-center justify-center shrink-0 mt-0.5">
              <Globe className="w-4 h-4 text-emerald-300" />
            </div>
            <div>
              <h3 id="portal-captcha-modal-title" className="text-sm font-bold text-white leading-snug">
                {title}
              </h3>
              <p className="text-[11px] text-slate-300 mt-0.5 mb-0">
                {user?.gstin ? `GSTIN: ${user.gstin}` : 'services.gst.gov.in'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            className="p-1 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition cursor-pointer disabled:opacity-40"
            aria-label="Close portal login modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {connectedResult ? (
            <div className="text-center py-4 space-y-3" role="status">
              <div className="w-12 h-12 mx-auto rounded-full bg-emerald-100 border border-emerald-300 text-emerald-700 flex items-center justify-center">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <Badge variant="success" size="sm" className="mb-1.5">
                  GST PORTAL CONNECTED
                </Badge>
                <p className="text-sm font-bold text-slate-900 mb-1">
                  Session Synced Successfully
                </p>
                <p className="text-xs text-slate-600 mb-0">
                  {connectedResult.message || 'GST Portal cookies captured and stored securely.'}
                </p>
              </div>
              <Button variant="primary" size="sm" onClick={handleClose} className="w-full justify-center">
                Done
              </Button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-3.5">
              <div className="p-3 rounded-xl bg-indigo-50/70 border border-indigo-200/80 text-[11px] text-indigo-950 leading-relaxed">
                {subtitle}
              </div>

              {error && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2" role="alert">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="flex-1">{error}</span>
                </div>
              )}

              <div>
                <label htmlFor="portal-modal-username" className="block text-xs font-semibold text-slate-700 mb-1">
                  GST Portal Username
                </label>
                <input
                  id="portal-modal-username"
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Enter gst.gov.in username"
                  disabled={initializing || submitting}
                  className="w-full px-3 py-2 text-xs font-mono text-slate-900 bg-white rounded-lg border border-slate-300 focus:outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="portal-modal-password" className="block text-xs font-semibold text-slate-700">
                    GST Portal Password
                  </label>
                  {hasSavedPassword && !password && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">
                      <Lock className="w-2.5 h-2.5" /> Saved Vault Ready
                    </span>
                  )}
                </div>
                <div className="relative flex items-center">
                  <input
                    id="portal-modal-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={hasSavedPassword ? '•••••••• (Leave blank to use saved password)' : 'Enter gst.gov.in password'}
                    required={!hasSavedPassword}
                    disabled={initializing || submitting}
                    className="w-full pl-3 pr-9 py-2 text-xs font-mono text-slate-900 bg-white rounded-lg border border-slate-300 focus:outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5 text-indigo-600" />
                    Official Portal CAPTCHA
                  </span>
                  <button
                    type="button"
                    onClick={handleRefreshCaptcha}
                    disabled={initializing || refreshingCaptcha || submitting}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${(initializing || refreshingCaptcha) ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>

                <div className="flex items-center gap-3">
                  <div className="h-12 min-w-[140px] px-2 rounded-lg bg-white border border-slate-300 flex items-center justify-center overflow-hidden">
                    {initializing ? (
                      <span className="text-[11px] text-slate-400 flex items-center gap-1.5">
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Loading...
                      </span>
                    ) : captchaImg ? (
                      <img
                        src={captchaImg}
                        alt="GST Portal CAPTCHA"
                        className="max-h-10 w-auto object-contain select-none"
                      />
                    ) : (
                      <span className="text-[11px] text-rose-500">Unavailable</span>
                    )}
                  </div>

                  <input
                    ref={captchaInputRef}
                    type="text"
                    value={captcha}
                    onChange={(e) => setCaptcha(e.target.value)}
                    placeholder="Type characters"
                    disabled={initializing || submitting || !captchaImg}
                    autoComplete="off"
                    spellCheck={false}
                    className="flex-1 px-3 py-2.5 text-sm font-mono font-bold tracking-widest text-center text-slate-900 bg-white rounded-lg border border-indigo-300 focus:outline-none focus:border-indigo-600 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
                  />
                </div>
              </div>

              <label className="flex items-center gap-2 text-[11px] text-slate-600 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={saveCredentials}
                  onChange={(e) => setSaveCredentials(e.target.checked)}
                  disabled={submitting}
                  className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span>Encrypt &amp; remember credentials in Settings for faster portal sync</span>
              </label>

              <div className="flex items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleClose}
                  disabled={submitting}
                  className="px-4"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="fintech"
                  size="sm"
                  disabled={initializing || submitting || !captchaImg || !captcha.trim()}
                  className="flex-1 justify-center"
                >
                  {submitting ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1.5" />
                      <span>Verifying Portal Login...</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-3.5 h-3.5 mr-1.5" />
                      <span>Login &amp; Sync Portal Session</span>
                    </>
                  )}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
