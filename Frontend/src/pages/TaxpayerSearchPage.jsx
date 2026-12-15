import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Search, Building2, Settings, ShieldCheck, ArrowRight } from 'lucide-react';
import { searchGstin } from '../api/auth.api';
import { isValidGstin } from '../utils/validators';
import ErrorMessage from '../components/ErrorMessage';
import { PageHeader, Card, CardHeader, CardTitle, CardContent, Button, Badge } from '../components/ui';

export default function TaxpayerSearchPage() {
  const [gstin, setGstin] = useState('');
  const [searching, setSearching] = useState(false);
  const [taxpayer, setTaxpayer] = useState(null);
  const [error, setError] = useState(null);

  const handleSearch = async (e) => {
    e.preventDefault();
    const clean = gstin.trim().toUpperCase();

    if (!isValidGstin(clean)) {
      setError({
        code: 'INVALID_GSTIN',
        message: 'Please enter a valid 15-character alphanumeric GSTIN (for example, 29ABCDE1234F1Z5).',
      });
      return;
    }

    setSearching(true);
    setError(null);
    setTaxpayer(null);

    try {
      const data = await searchGstin(clean);
      setTaxpayer(data);
    } catch (err) {
      setError(err);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="space-y-4 sm:space-y-5 max-w-4xl">
      <PageHeader
        title="Taxpayer Verification & Search"
        subtitle="Verify registered taxpayer details, filing status, and legal identities directly from the GST system."
      />

      {/* Guidance banner for linking organization GSTIN */}
      <Card className="p-4 bg-brand-50/60 border-brand-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 text-xs text-brand-950">
          <Building2 className="w-4 h-4 text-brand-700 shrink-0 mt-0.5" />
          <p className="mb-0 leading-relaxed">
            <strong>Linking your own business GSTIN?</strong> Use Taxpayer Search to inspect third-party customers and vendors. To link or update your workspace GSTIN, open <strong>Organization Settings</strong>.
          </p>
        </div>
        <Link to="/settings" className="no-underline shrink-0">
          <Button variant="primary" size="xs" leftIcon={<Settings className="w-3.5 h-3.5" />}>
            Link in Settings
          </Button>
        </Link>
      </Card>

      {/* Search Card */}
      <Card className="p-4">
        <form onSubmit={handleSearch} className="space-y-3" noValidate>
          <label htmlFor="taxpayer-gstin-input" className="block text-xs font-semibold text-slate-700">
            15-Digit Taxpayer GSTIN <span className="text-rose-600" aria-hidden="true">*</span>
          </label>
          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="taxpayer-gstin-input"
                type="text"
                className="w-full pl-9 pr-3 py-2.5 text-sm font-mono font-semibold uppercase rounded-lg border border-slate-300 bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
                placeholder="e.g. 29ABCDE1234F1Z5"
                maxLength={15}
                value={gstin}
                onChange={(e) => {
                  setGstin(e.target.value.toUpperCase());
                  setError(null);
                }}
                disabled={searching}
                required
              />
            </div>
            <Button
              type="submit"
              variant="primary"
              size="lg"
              isLoading={searching}
              disabled={gstin.trim().length < 15 || searching}
              rightIcon={<ArrowRight className="w-4 h-4" />}
              className="sm:w-auto w-full"
            >
              {searching ? 'Searching...' : 'Verify GSTIN'}
            </Button>
          </div>
          <p className="text-[11px] text-slate-500 mb-0">
            Enter a 15-character Goods and Services Tax Identification Number ({gstin.trim().length}/15 characters).
          </p>
        </form>
      </Card>

      <ErrorMessage error={error} onRetry={() => setError(null)} />

      {!taxpayer && !error && !searching && (
        <Card className="p-6 text-center bg-slate-50/50 border-dashed">
          <div className="w-11 h-11 mx-auto mb-3 rounded-xl bg-white border border-slate-200 text-slate-500 flex items-center justify-center shadow-2xs">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <h3 className="text-sm font-semibold text-slate-800 mb-1">Ready for Live GSTIN Lookup</h3>
          <p className="text-xs text-slate-500 max-w-md mx-auto mb-0">
            Verify vendor or customer registration status, constitution of business, and registered address before generating B2B invoices.
          </p>
        </Card>
      )}

      {taxpayer && (
        <Card className="overflow-hidden animate-in">
          <CardHeader className="bg-slate-50/80">
            <div className="flex items-center gap-2.5 flex-wrap">
              <Badge variant="success" size="sm">Verified Taxpayer</Badge>
              <CardTitle className="font-mono mb-0">{taxpayer.gstin || gstin}</CardTitle>
            </div>
            <Badge
              variant={taxpayer.status === 'Active' ? 'success' : 'neutral'}
              size="sm"
            >
              {taxpayer.status || 'Active'}
            </Badge>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Legal Name of Business
                </div>
                <div className="text-sm font-bold text-slate-900">
                  {taxpayer.legalName || 'N/A'}
                </div>
              </div>

              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Trade Name
                </div>
                <div className="text-sm font-semibold text-slate-800">
                  {taxpayer.tradeName || taxpayer.legalName || 'N/A'}
                </div>
              </div>

              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Constitution of Business
                </div>
                <div className="font-medium text-slate-800">
                  {taxpayer.businessType || taxpayer.taxpayerType || 'Private Limited Company'}
                </div>
              </div>

              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Registration Date &amp; Taxpayer Type
                </div>
                <div className="font-medium text-slate-800">
                  {taxpayer.regDate || 'Registered'} • {taxpayer.taxpayerType || 'Regular'}
                </div>
              </div>

              <div className="md:col-span-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
                  Principal Place of Business
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200/80 text-slate-800 leading-relaxed">
                  {taxpayer.address || taxpayer.principalAddress || 'Registered business address on GST portal records.'}
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
