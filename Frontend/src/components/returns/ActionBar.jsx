import { useEffect, useRef, useState } from 'react';
import {
  TrendingUp,
  Building2,
  FileText,
  RefreshCw,
  FileCode2,
  Zap,
  ShieldCheck,
  CheckCircle2,
  Sparkles,
  Plus
} from 'lucide-react';
import Button from '../ui/Button';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ActionMenu } from '../ui/ActionMenu';
import { useToast } from '../ui/toastContext';
import { formatDate } from '../../utils/format';
import { generateSummary } from '../../api/returns.api';

/**
 * Action buttons bar for GSTR-1
 * @param {Object} props
 * @param {boolean} props.isPortalGstr1Active
 * @param {boolean} props.gstr1Loading
 * @param {Object|null} props.liveGstr1Data
 * @param {Function} props.onToggleViewMode
 * @param {Function} props.onRefresh
 * @param {Function} props.onOpenJsonModal
 * @param {Function} props.onOpenNilModal
 * @param {Function} props.onOpenEvcModal
 * @param {Function} [props.onSeedSampleInvoices]
 * @param {boolean} [props.seeding]
 * @param {boolean} [props.canFileEvc]
 * @param {Object|null} [props.gstr1Filing]
 * @param {string} [props.period]
 * @param {boolean} [props.isDraftSaved]
 */
export function ActionBar({
  isPortalGstr1Active = false,
  gstr1Loading = false,
  liveGstr1Data = null,
  gstr1Filing = null,
  period = '',
  onToggleViewMode,
  onRefresh,
  onOpenJsonModal,
  onOpenNilModal,
  onOpenEvcModal,
  onSeedSampleInvoices,
  seeding = false,
  canFileEvc,
  isDraftSaved = false,
  // Backwards compatibility aliases
  onSwitchMode,
  onRefreshPortal,
  setGstr1ViewMode,
  summary
}) {
  const toast = useToast();
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [summaryMsg, setSummaryMsg] = useState(null);
  const msgTimerRef = useRef(null);
  const refreshTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (msgTimerRef.current) clearTimeout(msgTimerRef.current);
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  const handleModeToggle = (mode) => {
    if (onToggleViewMode) onToggleViewMode(mode);
    else if (onSwitchMode) onSwitchMode(mode);
    else if (setGstr1ViewMode) setGstr1ViewMode(mode);
  };

  const handleRefreshClick = () => {
    if (onRefresh) onRefresh();
    else if (onRefreshPortal) onRefreshPortal();
  };

  const handleGenerateSummary = async () => {
    if (!period) return;
    setGeneratingSummary(true);
    setSummaryMsg(null);
    try {
      const res = await generateSummary(period, { returnType: 'GSTR1' });
      setSummaryMsg(res.message || 'Summary generation requested on GST Portal.');
      msgTimerRef.current = setTimeout(() => setSummaryMsg(null), 6000);
      refreshTimerRef.current = setTimeout(() => {
        if (onRefresh) onRefresh();
        else if (onRefreshPortal) onRefreshPortal();
      }, 3000);
    } catch (err) {
      toast.error(
        err?.message || 'Unable to request return summary on the GST portal right now.',
        'Summary Request Failed'
      );
    } finally {
      setGeneratingSummary(false);
    }
  };

  const isEvcDisabled = gstr1Loading || (
    canFileEvc !== undefined
      ? !canFileEvc
      : (!isPortalGstr1Active && summary?.includedInvoices === 0)
  );

  return (
    <div className="space-y-2">
      {summaryMsg && (
        <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-blue-900 text-xs font-semibold flex items-center gap-2 animate-in fade-in shadow-2xs">
          <Sparkles className="w-4 h-4 text-blue-600 animate-pulse shrink-0" />
          <span>{summaryMsg}</span>
        </div>
      )}
      <div className="p-3.5 sm:p-4 rounded-lg bg-white border border-slate-200/90 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        {/* Header with Title and Badges */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-100/80 flex items-center justify-center text-indigo-600 shrink-0">
            <TrendingUp className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm sm:text-base font-bold text-slate-900 leading-none">
                GSTR-1 Outward Supplies
              </h2>
              {isPortalGstr1Active ? (
                <span className="text-[11px] font-mono font-bold px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  Govt GST Portal Data
                </span>
              ) : (
                <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-full bg-brand-50 text-brand-800 border border-brand-200/80">
                  10 Tables
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-1">
              {isPortalGstr1Active
                ? `Official filed return data retrieved from GST System (TaxPro API) • Fetched: ${liveGstr1Data?.fetchedAt ? formatDate(liveGstr1Data.fetchedAt) : 'Synced'
                }`
                : 'Categorized outward supply tables. Click any card to inspect invoices.'}
            </p>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-2.5 flex-wrap shrink-0">
          {/* View mode segmented radio group (Govt Portal / Local Invoices) */}
          <SegmentedControl
            ariaLabel="Select GSTR-1 data source"
            size="xs"
            value={isPortalGstr1Active ? 'taxpro' : 'local'}
            onChange={handleModeToggle}
            options={[
              {
                value: 'taxpro',
                label: gstr1Loading && !isPortalGstr1Active ? 'Fetching...' : 'Govt Portal',
                disabled: gstr1Loading && !isPortalGstr1Active,
                icon:
                  gstr1Loading && !isPortalGstr1Active ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-accent-600" />
                  ) : (
                    <Building2 className="w-3.5 h-3.5 text-accent-600" />
                  ),
              },
              {
                value: 'local',
                label: 'Local Invoices',
                icon: <FileText className="w-3.5 h-3.5 text-brand-700" />,
              },
            ]}
          />

        {/* Secondary Actions Consolidated in Three-Dots Menu */}
        <ActionMenu
          align="right"
          ariaLabel="GSTR-1 quick actions"
          items={[
            {
              id: 'add-sample-data',
              label: seeding ? 'Generating Sample Data...' : 'Add Sample Data',
              icon: Sparkles,
              onClick: onSeedSampleInvoices,
              disabled: seeding || gstr1Loading,
              hidden: Boolean(gstr1Filing) || !onSeedSampleInvoices,
            },
            {
              id: 'create-invoice',
              label: 'Create Invoice',
              icon: Plus,
              to: '/sales/invoices',
              hidden: Boolean(gstr1Filing),
            },
            {
              id: 'json-payload',
              label: 'Inspect & Export JSON',
              icon: FileCode2,
              onClick: onOpenJsonModal,
            },
            {
              id: 'divider-portal',
              divider: true,
              hidden: !isPortalGstr1Active && Boolean(gstr1Filing),
            },
            {
              id: 'refresh-portal',
              label: liveGstr1Data ? 'Refresh Portal GSTR-1' : 'Fetch Portal GSTR-1',
              icon: RefreshCw,
              onClick: handleRefreshClick,
              disabled: gstr1Loading,
              hidden: !isPortalGstr1Active,
            },
            {
              id: 'generate-summary',
              label: generatingSummary ? 'Generating Portal Summary...' : 'Generate Portal Summary',
              icon: Sparkles,
              onClick: handleGenerateSummary,
              disabled: generatingSummary || gstr1Loading,
              hidden: Boolean(gstr1Filing),
            },
          ]}
        />

        {/* Primary Filing Action buttons or Already Filed indicator */}
        {gstr1Filing ? (
          <Button
            variant="outline"
            size="sm"
            disabled={true}
            className="text-emerald-800 border-emerald-300 bg-emerald-50 font-semibold shadow-2xs opacity-90 cursor-not-allowed"
            title={`Return already filed with official ARN: ${gstr1Filing.arn}`}
          >
            <CheckCircle2 className="w-3.5 h-3.5 mr-1.5 text-emerald-600" />
            <span>Already Filed ({gstr1Filing.arn.slice(0, 8)}...)</span>
          </Button>
        ) : (
          <>
            {/* Single Nil Return Button (Rule 67A) */}
            <Button
              variant="outline"
              size="sm"
              onClick={onOpenNilModal}
              disabled={Boolean(
                gstr1Loading ||
                (summary?.includedInvoices && summary?.includedInvoices > 0) ||
                (summary?.totalTaxable && summary?.totalTaxable > 0)
              )}
              leftIcon={<Zap className="w-3.5 h-3.5 text-amber-600" />}
              className="h-9 min-w-[144px] justify-center text-xs font-semibold bg-white text-slate-700 shadow-2xs"
              title={
                (summary?.includedInvoices && summary?.includedInvoices > 0) ||
                (summary?.totalTaxable && summary?.totalTaxable > 0)
                  ? 'Unavailable when outward supplies exist'
                  : 'File Nil Return (Rule 67A)'
              }
            >
              File Nil Return
            </Button>

            {/* Regular Return Filing Button (same size as Nil Return button) */}
            <Button
              variant="fintech"
              size="sm"
              onClick={onOpenEvcModal}
              disabled={isEvcDisabled}
              leftIcon={<ShieldCheck className="w-3.5 h-3.5" />}
              className={`h-9 min-w-[144px] justify-center text-xs font-semibold shadow-xs transition-all ${
                isDraftSaved
                  ? 'bg-gradient-to-r from-accent-600 to-brand-700 hover:from-accent-700 hover:to-brand-800 ring-2 ring-accent-500/20 text-white'
                  : ''
              }`}
              title="File GSTR-1 with EVC (Aadhaar/PAN OTP)"
            >
              File
            </Button>
          </>
        )}
        </div>
      </div>
    </div>
  );
}

export default ActionBar;
