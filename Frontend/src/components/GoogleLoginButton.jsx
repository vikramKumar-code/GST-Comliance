import { useState } from 'react';
import { googleAuth } from '../api/auth.api';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { Loader2, ExternalLink } from 'lucide-react';
import { Modal } from './ui/Modal';
import Button from './ui/Button';

export default function GoogleLoginButton({ onSuccess, onError }) {
  const [loading, setLoading] = useState(false);
  const [showConfigNotice, setShowConfigNotice] = useState(false);
  const { loginSuccess } = useAuth();
  const navigate = useNavigate();

  const googleClientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;

  const loadGoogleScript = () => {
    return new Promise((resolve) => {
      if (window.google?.accounts?.id) {
        resolve(true);
        return;
      }
      const existingScript = document.querySelector('script[src="https://accounts.google.com/gsi/client"]');
      if (existingScript) {
        existingScript.onload = () => resolve(true);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  const handleCredentialResponse = async (response) => {
    if (!response?.credential) return;
    setLoading(true);
    try {
      const res = await googleAuth(response.credential);
      if (res && res.success) {
        loginSuccess(res);
        if (onSuccess) onSuccess(res);
        if (res.isSuperAdmin || res.user?.isSuperAdmin || res.user?.systemRole === 'SUPER_ADMIN') {
          navigate('/admin');
        } else {
          navigate('/dashboard');
        }
      }
    } catch (err) {
      if (onError) onError(err);
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleClick = async () => {
    if (!googleClientId || googleClientId.includes('your_google_client_id') || googleClientId.trim() === '') {
      setShowConfigNotice(true);
      return;
    }

    setLoading(true);
    try {
      const loaded = await loadGoogleScript();
      if (!loaded || !window.google?.accounts?.id) {
        throw new Error('Google Sign-In SDK could not be loaded. Please check your internet connection.');
      }

      window.google.accounts.id.initialize({
        client_id: googleClientId,
        callback: handleCredentialResponse
      });

      // Prompt official Google Sign-In popup
      window.google.accounts.id.prompt((notification) => {
        if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
          setLoading(false);
        }
      });
    } catch (err) {
      if (onError) onError(err);
      setLoading(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleGoogleClick}
        disabled={loading}
        className="w-full py-2.5 px-4 flex items-center justify-center gap-2.5 rounded-xl border border-surface-border bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold shadow-xs transition-all hover:border-slate-300 disabled:opacity-60 cursor-pointer"
      >
        {loading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin text-slate-500" />
            <span>Connecting to Google...</span>
          </>
        ) : (
          <>
            <svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg">
              <path d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.616z" fill="#4285F4"/>
              <path d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.258c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z" fill="#34A853"/>
              <path d="M3.964 10.707c-.18-.54-.282-1.117-.282-1.707s.102-1.167.282-1.707V4.961H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.039l3.007-2.332z" fill="#FBBC05"/>
              <path d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.961L3.964 7.293C4.672 5.166 6.656 3.58 9 3.58z" fill="#EA4335"/>
            </svg>
            <span>Continue with Google</span>
          </>
        )}
      </button>

      {/* Google Cloud Console Setup Guidance Modal */}
      <Modal
        isOpen={showConfigNotice}
        onClose={() => setShowConfigNotice(false)}
        title="Google OAuth Setup Required"
        subtitle="Configure your Google Client ID to enable single sign-on."
        size="sm"
        footer={
          <div className="w-full flex items-center justify-between gap-2">
            <a
              href="https://console.cloud.google.com/apis/credentials"
              target="_blank"
              rel="noreferrer"
              className="text-xs font-semibold text-brand-700 hover:text-brand-900 flex items-center gap-1 no-underline"
            >
              <span>Google Cloud Console</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
            <Button variant="primary" size="sm" onClick={() => setShowConfigNotice(false)}>
              Close
            </Button>
          </div>
        }
      >
        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
          <div className="flex items-start gap-2">
            <span className="font-bold text-brand-700">1.</span>
            <span className="text-slate-700">Open <b>Google Cloud Console</b> &gt; APIs &amp; Services &gt; Credentials.</span>
          </div>
          <div className="flex items-start gap-2">
            <span className="font-bold text-brand-700">2.</span>
            <span className="text-slate-700">Create an <b>OAuth Client ID (Web Application)</b> matching this origin.</span>
          </div>
          <div className="flex items-start gap-2">
            <span className="font-bold text-brand-700">3.</span>
            <span className="text-slate-700">
              Add to <code>Frontend/.env</code>:{' '}
              <code className="text-[11px] bg-slate-200 px-1.5 py-0.5 rounded block mt-1">
                VITE_GOOGLE_CLIENT_ID=your_id.apps.googleusercontent.com
              </code>
            </span>
          </div>
        </div>
      </Modal>
    </>
  );
}
