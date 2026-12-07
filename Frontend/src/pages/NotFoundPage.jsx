import { Link } from 'react-router-dom';
import { FileQuestion, ArrowLeft, LayoutDashboard } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export default function NotFoundPage() {
  const { user } = useAuth();
  const isAuthenticated = Boolean(user && (user.id || user.gstin));

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-card border border-slate-200 p-8 text-center animate-in">
        <div className="w-14 h-14 mx-auto mb-4 rounded-xl bg-brand-50 border border-brand-200 text-brand-800 flex items-center justify-center">
          <FileQuestion className="w-7 h-7" />
        </div>
        <h1 className="text-4xl font-extrabold text-brand-900 tracking-tight mb-1">404</h1>
        <h2 className="text-base font-bold text-slate-900 mb-2">Page Not Found</h2>
        <p className="text-xs text-slate-600 mb-6 leading-relaxed">
          The page or GST compliance resource you requested could not be found or may have moved.
        </p>
        <div className="flex flex-col gap-2.5">
          {isAuthenticated ? (
            <Link
              to="/dashboard"
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-brand-800 hover:bg-brand-900 text-white text-xs font-semibold no-underline transition-colors"
            >
              <LayoutDashboard className="w-4 h-4" />
              Go to Dashboard
            </Link>
          ) : (
            <Link
              to="/"
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-brand-800 hover:bg-brand-900 text-white text-xs font-semibold no-underline transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              Return to Home
            </Link>
          )}
          <Link
            to={isAuthenticated ? '/' : '/login'}
            className="text-xs font-medium text-slate-600 hover:text-brand-800 no-underline py-1"
          >
            {isAuthenticated ? '← Return to Home' : 'Sign in to Workspace'}
          </Link>
        </div>
      </div>
    </div>
  );
}
