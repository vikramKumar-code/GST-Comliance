import { Link } from 'react-router-dom';
import { ArrowLeft, FileText } from 'lucide-react';

export default function TermsPage() {
  return (
    <div className="min-h-screen bg-slate-50 py-10 px-4">
      <div className="max-w-3xl mx-auto">
        <div className="mb-5 flex items-center justify-between gap-4 flex-wrap">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-800 hover:text-brand-900 no-underline"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Home
          </Link>
          <Link
            to="/privacy"
            className="text-xs font-medium text-slate-600 hover:text-brand-800 no-underline"
          >
            View Privacy Policy →
          </Link>
        </div>

        <article className="bg-white rounded-2xl border border-slate-200 shadow-card p-6 sm:p-10 space-y-6">
          <header className="border-b border-slate-100 pb-5">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-brand-50 border border-brand-200 text-brand-800 text-[11px] font-semibold mb-3">
              <FileText className="w-3.5 h-3.5" />
              Platform Terms
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1">
              Terms of Service
            </h1>
            <p className="text-xs text-slate-500 mb-0">Last Updated: December 2026</p>
          </header>

          <section className="space-y-2">
            <h2 className="text-sm font-bold text-slate-900 mb-1">1. Acceptance of Terms</h2>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              By creating a workspace, linking a GSTIN, or authenticating with an OTP sent by the GST system, you agree to comply with and be bound by these Terms of Service.
            </p>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-bold text-slate-900 mb-1">2. GSP Authorized Data Access</h2>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              GST returns (GSTR-1, GSTR-2B, GSTR-2X, and GSTR-3B) and filing actions are executed through licensed GST Suvidha Provider (GSP) channels. Users must confirm they are authorized representatives for each workspace GSTIN.
            </p>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-bold text-slate-900 mb-1">3. Billing, Return Filing &amp; Payments</h2>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              CandidTax assists with invoice management, ITC reconciliation, draft saving, EVC return filing, and subscription billing. Final review of figures and statutory declarations before submitting returns to the GST portal remains the responsibility of the taxpayer or authorized practitioner.
            </p>
          </section>

          <footer className="pt-4 border-t border-slate-100 flex items-center justify-between flex-wrap gap-2 text-xs text-slate-500">
            <span>
              For support or partnership inquiries, contact us via the{' '}
              <Link to="/" className="font-semibold text-brand-800 hover:underline no-underline">
                Home page contact form
              </Link>
              .
            </span>
            <Link to="/privacy" className="font-semibold text-brand-800 hover:underline no-underline">
              Privacy Policy
            </Link>
          </footer>
        </article>
      </div>
    </div>
  );
}
