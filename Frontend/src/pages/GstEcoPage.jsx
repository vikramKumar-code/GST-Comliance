import { useState, useEffect, useMemo, useCallback, lazy, Suspense } from 'react';
import { ArrowRight, RefreshCw, CheckCircle2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { listInvoices } from '../api/invoices.api';
import { getLastMonthPeriod } from '../utils/validators';
import { formatCurrency, formatPeriod } from '../utils/format';
import PageHeader from '../components/ui/PageHeader';
import PeriodSelector from '../components/PeriodSelector';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import Loader from '../components/Loader';
import ErrorMessage from '../components/ErrorMessage';
import GstEcoPlatformModal from '../components/returns/GstEcoPlatformModal';
import PlatformLogo from '../components/returns/PlatformLogo';
import {
  GST_ECO_PLATFORMS,
  computePlatformTable14Summary
} from '../utils/gstEcoParsers';

const Gstr1PrepareModal = lazy(() => import('../components/Gstr1PrepareModal'));
const Gstr1EvcModal = lazy(() => import('../components/Gstr1EvcModal'));

const PLATFORM_CARD_STYLES = {
  amber: {
    topBar: 'from-amber-500 via-orange-400 to-amber-300',
    tint: 'from-amber-50/70 via-white to-white',
    badge: 'bg-amber-50 text-amber-800 border-amber-200',
    border: 'hover:border-amber-300',
    tax: 'text-amber-700'
  },
  blue: {
    topBar: 'from-blue-600 via-indigo-500 to-sky-400',
    tint: 'from-blue-50/70 via-white to-white',
    badge: 'bg-blue-50 text-blue-800 border-blue-200',
    border: 'hover:border-blue-300',
    tax: 'text-blue-700'
  },
  pink: {
    topBar: 'from-pink-600 via-fuchsia-500 to-rose-400',
    tint: 'from-pink-50/70 via-white to-white',
    badge: 'bg-pink-50 text-pink-800 border-pink-200',
    border: 'hover:border-pink-300',
    tax: 'text-pink-700'
  },
  rose: {
    topBar: 'from-rose-600 via-red-500 to-rose-400',
    tint: 'from-rose-50/70 via-white to-white',
    badge: 'bg-rose-50 text-rose-800 border-rose-200',
    border: 'hover:border-rose-300',
    tax: 'text-rose-700'
  },
  orange: {
    topBar: 'from-orange-500 via-amber-500 to-orange-400',
    tint: 'from-orange-50/70 via-white to-white',
    badge: 'bg-orange-50 text-orange-800 border-orange-200',
    border: 'hover:border-orange-300',
    tax: 'text-orange-700'
  }
};

function resolveRowPlatformId(inv) {
  const explicit = String(inv?.ecomPlatform || '').trim().toUpperCase();
  if (explicit && ['AMAZON', 'FLIPKART', 'MEESHO', 'ZOMATO', 'SWIGGY'].includes(explicit)) {
    return explicit;
  }
  const src = String(inv?.summarySource || '').toUpperCase();
  const notes = String(inv?.notes || '').toUpperCase();
  const name = String(inv?.customerName || '').toUpperCase();
  if (src.includes('FLIPKART') || notes.includes('FLIPKART') || name.includes('FLIPKART')) return 'FLIPKART';
  if (notes.includes('AMAZON') || name.includes('AMAZON')) return 'AMAZON';
  if (notes.includes('MEESHO') || name.includes('MEESHO')) return 'MEESHO';
  if (notes.includes('ZOMATO') || name.includes('ZOMATO')) return 'ZOMATO';
  if (notes.includes('SWIGGY') || name.includes('SWIGGY')) return 'SWIGGY';
  return '';
}

function PlatformCard({ platform, rows, onClick }) {
  const style = PLATFORM_CARD_STYLES[platform.accent] || PLATFORM_CARD_STYLES.blue;
  const summary = useMemo(
    () => computePlatformTable14Summary(rows, platform.id),
    [rows, platform.id]
  );
  const hasData = summary.recordCount > 0;
  const operatorEtin = summary.operators
    .map((o) => o.etin)
    .find((e) => e && e !== 'UNASSIGNED');

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onClick(platform)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick(platform);
        }
      }}
      className={`group relative overflow-hidden flex flex-col justify-between rounded-lg border border-slate-200/90 bg-gradient-to-b ${style.tint} shadow-2xs hover:shadow-md ${style.border} transition-all duration-150 cursor-pointer`}
      aria-label={`Open ${platform.name} workspace`}
    >
      <div className={`h-1 w-full bg-gradient-to-r ${style.topBar}`} />

      <div className="p-4 flex-1 flex flex-col justify-between">
        <div>
          <div className="flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-3 min-w-0">
              <PlatformLogo platformId={platform.id} size="sm" />
              <div className="min-w-0">
                <h3 className="font-bold text-slate-900 text-base leading-tight group-hover:text-indigo-700 transition-colors m-0 truncate">
                  {platform.name}
                </h3>
                <span className="text-[11px] font-medium text-slate-500 block mt-0.5">
                  {platform.tableGroup === 'A' ? 'TCS u/s 52' : 'Liable u/s 9(5)'}
                </span>
              </div>
            </div>

            <span
              className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border shrink-0 ${
                hasData ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : style.badge
              }`}
            >
              {hasData ? `${summary.recordCount} entries` : 'Empty'}
            </span>
          </div>

          <div className="mt-3 p-3 rounded-md bg-white/90 border border-slate-200/70 shadow-2xs space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-500 font-medium">Net Supply</span>
              <span className="font-bold text-slate-900 font-mono">
                {formatCurrency(summary.netTaxable)}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-500 font-medium">
                {platform.tableGroup === 'A' ? 'Tax' : '9(5) Tax'}
              </span>
              <span className={`font-bold font-mono ${style.tax}`}>
                {formatCurrency(summary.totalTax)}
              </span>
            </div>
            {operatorEtin && (
              <div className="flex items-center justify-between text-[11px] pt-1.5 border-t border-slate-100">
                <span className="text-slate-400">Operator GSTIN</span>
                <span className="font-mono text-slate-700">{operatorEtin}</span>
              </div>
            )}
          </div>
        </div>

        <div className="mt-3 pt-2.5 border-t border-slate-200/60 flex items-center justify-between text-xs">
          <span className="text-[11px] font-medium text-slate-500 flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full shrink-0 ${hasData ? 'bg-emerald-500' : 'bg-slate-300'}`} />
            <span>{hasData ? 'Ready to File' : 'No data imported'}</span>
          </span>
          <span className="font-bold text-xs text-indigo-600 group-hover:text-indigo-700 flex items-center gap-1 group-hover:translate-x-1 transition-transform">
            <span>{hasData ? 'Report & File' : 'Import Excel'}</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </span>
        </div>
      </div>
    </div>
  );
}

export default function GstEcoPage() {
  const { user } = useAuth();
  const [period, setPeriod] = useState(() => getLastMonthPeriod());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [ecomInvoices, setEcomInvoices] = useState([]);
  const [activePlatform, setActivePlatform] = useState(null);
  const [preparePlatform, setPreparePlatform] = useState(null);
  const [evcPlatform, setEvcPlatform] = useState(null);
  const [filedNotice, setFiledNotice] = useState(null);

  const gstin = user?.currentWorkspace?.gstin || user?.gstin || '';
  const username = user?.currentWorkspace?.gstPortalUsername || user?.gstPortalUsername || '';

  const fetchEcomInvoices = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const collected = [];
      let page = 1;
      let totalPages = 1;
      do {
        const res = await listInvoices({
          isEcommerce: 'true',
          period,
          page,
          limit: 2000
        });
        const rows = res?.data?.invoices || res?.invoices || res?.data || [];
        if (Array.isArray(rows)) {
          collected.push(...rows);
        }
        totalPages = Number(res?.pagination?.totalPages || res?.data?.pagination?.totalPages || 1);
        page += 1;
      } while (page <= totalPages && page <= 25);
      setEcomInvoices(collected);
    } catch (err) {
      setError(err);
      setEcomInvoices([]);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    let ignore = false;
    Promise.resolve().then(() => {
      if (!ignore) fetchEcomInvoices();
    });
    return () => {
      ignore = true;
    };
  }, [fetchEcomInvoices]);

  const rowsByPlatform = useMemo(() => {
    const grouped = {
      AMAZON: [],
      FLIPKART: [],
      MEESHO: [],
      ZOMATO: [],
      SWIGGY: []
    };
    for (const inv of ecomInvoices) {
      const pid = resolveRowPlatformId(inv);
      if (pid && grouped[pid]) {
        grouped[pid].push(inv);
      }
    }
    return grouped;
  }, [ecomInvoices]);

  const tableAPlatforms = useMemo(
    () => GST_ECO_PLATFORMS.filter((p) => p.tableGroup === 'A'),
    []
  );
  const tableBPlatforms = useMemo(
    () => GST_ECO_PLATFORMS.filter((p) => p.tableGroup === 'B'),
    []
  );

  const totals = useMemo(() => {
    const tableARows = [...rowsByPlatform.AMAZON, ...rowsByPlatform.FLIPKART, ...rowsByPlatform.MEESHO];
    const tableBRows = [...rowsByPlatform.ZOMATO, ...rowsByPlatform.SWIGGY];
    return {
      tableA: computePlatformTable14Summary(tableARows, 'TABLE_A'),
      tableB: computePlatformTable14Summary(tableBRows, 'TABLE_B')
    };
  }, [rowsByPlatform]);

  const evcPlatformSummary = useMemo(() => {
    if (!evcPlatform) return { totalTaxable: 0, totalTax: 0, supecoCount: 0 };
    const pRows = rowsByPlatform[evcPlatform.id] || [];
    const s = computePlatformTable14Summary(pRows, evcPlatform.id);
    return {
      totalTaxable: s.netTaxable,
      totalTax: s.totalTax,
      supecoCount: s.recordCount
    };
  }, [evcPlatform, rowsByPlatform]);

  return (
    <div className="space-y-4 sm:space-y-5 pb-6">
      <PageHeader
        title="GST(eco)"
        subtitle="GSTR-1 Table No. 14 — E-Commerce Returns"
        badge={
          <Badge variant="primary" size="sm">
            Table No. 14
          </Badge>
        }
        actions={
          <div className="flex items-center gap-2.5 flex-wrap">
            <PeriodSelector selectedPeriod={period} onPeriodChange={setPeriod} />
            <Button
              variant="outline"
              size="sm"
              onClick={fetchEcomInvoices}
              loading={loading}
              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            >
              Refresh
            </Button>
          </div>
        }
      />

      {error && <ErrorMessage error={error} />}

      {filedNotice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="font-medium">{filedNotice}</span>
        </div>
      )}

      {/* Main Table No. 14 Card */}
      <section className="rounded-lg border border-slate-200 bg-white shadow-2xs overflow-hidden">
        <div className="px-4 py-3.5 sm:px-5 bg-gradient-to-r from-slate-900 via-slate-800 to-indigo-950 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white m-0">
              Table No. 14
            </h2>
            <p className="text-xs text-slate-300 mt-0.5 mb-0">
              {gstin || 'Active GSTIN'} • {formatPeriod(period)}
            </p>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="px-3 py-1.5 rounded-md bg-white/10 border border-white/15">
              <div className="text-[10px] uppercase tracking-wider text-slate-300 font-semibold">
                Table A • TCS u/s 52
              </div>
              <div className="text-sm font-bold font-mono text-white mt-0.5">
                {formatCurrency(totals.tableA.netTaxable)}
              </div>
            </div>
            <div className="px-3 py-1.5 rounded-md bg-white/10 border border-white/15">
              <div className="text-[10px] uppercase tracking-wider text-slate-300 font-semibold">
                Table B • u/s 9(5)
              </div>
              <div className="text-sm font-bold font-mono text-amber-300 mt-0.5">
                {formatCurrency(totals.tableB.netTaxable)}
              </div>
            </div>
          </div>
        </div>

        <div className="p-4 sm:p-5 space-y-5">
          {loading ? (
            <div className="py-10">
              <Loader message={`Loading Table 14 data for ${formatPeriod(period)}...`} />
            </div>
          ) : (
            <>
              {/* Table A: 14(a) TCS (Amazon, Flipkart, Meesho) */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-mono font-bold">
                      Table A
                    </span>
                    <h3 className="text-sm sm:text-base font-bold text-slate-900 m-0">
                      14(a) — Liable to Collect Tax u/s 52 (TCS)
                    </h3>
                  </div>
                  <span className="text-xs text-slate-600 font-mono">
                    {totals.tableA.recordCount} entries • <strong>{formatCurrency(totals.tableA.totalTax)}</strong>
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 sm:gap-3.5">
                  {tableAPlatforms.map((platform) => (
                    <PlatformCard
                      key={platform.id}
                      platform={platform}
                      rows={rowsByPlatform[platform.id] || []}
                      onClick={setActivePlatform}
                    />
                  ))}
                </div>
              </div>

              {/* Table B: 14(b) 9(5) (Zomato, Swiggy) */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 text-xs font-mono font-bold">
                      Table B
                    </span>
                    <h3 className="text-sm sm:text-base font-bold text-slate-900 m-0">
                      14(b) — Liable to Pay Tax u/s 9(5)
                    </h3>
                  </div>
                  <span className="text-xs text-slate-600 font-mono">
                    {totals.tableB.recordCount} entries • <strong>{formatCurrency(totals.tableB.totalTax)}</strong>
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-3.5">
                  {tableBPlatforms.map((platform) => (
                    <PlatformCard
                      key={platform.id}
                      platform={platform}
                      rows={rowsByPlatform[platform.id] || []}
                      onClick={setActivePlatform}
                    />
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      {/* Platform Import / Report / File Modal (scoped strictly to the clicked card) */}
      <GstEcoPlatformModal
        isOpen={Boolean(activePlatform)}
        onClose={() => setActivePlatform(null)}
        platform={activePlatform}
        period={period}
        sellerGstin={gstin}
        savedRows={activePlatform ? (rowsByPlatform[activePlatform.id] || []) : []}
        onImported={fetchEcomInvoices}
        onOpenPrepareGstr1={(plat) => setPreparePlatform(plat || activePlatform)}
        onOpenFileGstr1={(plat) => setEvcPlatform(plat || activePlatform)}
      />

      {/* GSTR-1 Prepare & Save Modal (scoped to clicked card platform) */}
      <Suspense fallback={null}>
        {Boolean(preparePlatform) && (
          <Gstr1PrepareModal
            isOpen={Boolean(preparePlatform)}
            onClose={() => setPreparePlatform(null)}
            period={period}
            ecomPlatform={preparePlatform.id}
            ecomPlatformLabel={preparePlatform.name}
            onOpenEvcModal={() => {
              const plat = preparePlatform;
              setPreparePlatform(null);
              setEvcPlatform(plat);
            }}
          />
        )}
      </Suspense>

      {/* GSTR-1 EVC Filing Modal (scoped to clicked card platform) */}
      <Suspense fallback={null}>
        {Boolean(evcPlatform) && (
          <Gstr1EvcModal
            isOpen={Boolean(evcPlatform)}
            onClose={() => setEvcPlatform(null)}
            returnType="GSTR1"
            period={period}
            gstin={gstin}
            username={username}
            ecomPlatform={evcPlatform.id}
            ecomPlatformLabel={evcPlatform.name}
            summary={evcPlatformSummary}
            onSuccess={(res) => {
              setFiledNotice(
                `${evcPlatform.name} GSTR-1 filed successfully${res?.arn ? ` (ARN: ${res.arn})` : ''}.`
              );
              setEvcPlatform(null);
              fetchEcomInvoices();
            }}
          />
        )}
      </Suspense>
    </div>
  );
}
