import { Link } from 'react-router-dom';
import { ArrowLeft, ShieldCheck } from 'lucide-react';

export default function PrivacyPage() {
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
            to="/terms"
            className="text-xs font-medium text-slate-600 hover:text-brand-800 no-underline"
          >
            View Terms of Service →
          </Link>
        </div>

        <article className="bg-white rounded-2xl border border-slate-200 shadow-card p-6 sm:p-10 space-y-6">
          <header className="border-b border-slate-100 pb-5">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-brand-50 border border-brand-200 text-brand-800 text-[11px] font-semibold mb-3">
              <ShieldCheck className="w-3.5 h-3.5" />
              Data Protection &amp; Compliance
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1">
              Privacy Policy
            </h1>
            <p className="text-xs text-slate-500 mb-0">Last Updated: December 2026</p>
          </header>

          <section className="space-y-2">
            <h2 className="text-sm font-bold text-slate-900 mb-1">1. Information We Collect</h2>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              Our platform accesses GST taxpayer details solely upon your explicit consent. This includes GSTIN, entity registration details, invoice registers, and return filing metadata retrieved via licensed GST Suvidha Provider (GSP) APIs.
            </p>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              If you submit the contact form, we store your name, email address, subject, and message to respond to your inquiry. Contact inquiries are automatically deleted after 180 days.
            </p>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-bold text-slate-900 mb-1">2. Data Security &amp; Encryption</h2>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              Stored return summaries, portal tokens, and compliance credentials are encrypted at rest using industry-standard AES-256-GCM encryption and transmitted over TLS. We never persist temporary taxpayer OTPs.
            </p>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-bold text-slate-900 mb-1">3. Taxpayer Consent &amp; Purpose</h2>
            <p className="text-xs text-slate-600 leading-relaxed mb-0">
              Compliance data is processed strictly for billing, GST analytics, ITC reconciliation, and statutory return filing. We never sell or share taxpayer data with unauthorized third parties.
            </p>
          </section>

          <footer className="pt-4 border-t border-slate-100 flex items-center justify-between flex-wrap gap-2 text-xs text-slate-500">
            <span>For privacy inquiries, reach out via the contact section on the Home page.</span>
            <Link to="/terms" className="font-semibold text-brand-800 hover:underline no-underline">
              Terms of Service
            </Link>
          </footer>
        </article>
      </div>
    </div>
  );
}
