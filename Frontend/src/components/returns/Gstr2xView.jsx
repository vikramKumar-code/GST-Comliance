import { useState, useMemo, useCallback, useRef } from 'react';
import {
  Coins,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Save,
  ShieldCheck,
  KeyRound,
  Info
} from 'lucide-react';
import Button from '../ui/Button';
import Badge from '../ui/Badge';
import Modal from '../ui/Modal';
import Input from '../ui/Input';
import Tabs from '../ui/Tabs';
import MetricCard from '../ui/MetricCard';
import ErrorMessage from '../ErrorMessage';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell
} from '../ui/Table';
import { requestEvcOtp } from '../../api/auth.api';
import {
  getGstr2x,
  saveGstr2x,
  fileGstr2xWithEvc,
  createReturnIdempotencyKey
} from '../../api/returns.api';
import { formatCurrency, formatPeriod } from '../../utils/format';
import { isValidEvcOtp, isValidPan } from '../../utils/validators';

const SECTION_TABS = [
  { id: 'all', label: 'All Records' },
  { id: 'tcs', label: 'TCS (E-Com)' },
  { id: 'tds', label: 'TDS (Sec 51)' },
  { id: 'amended', label: 'Amendments' }
];

const REMARK_CODES = [
  { value: '', label: 'Select reason (optional)' },
  { value: 'GVAL', label: 'GVAL - Wrong gross value' },
  { value: 'TAX', label: 'TAX - Tax amount mismatch' },
  { value: 'DUP', label: 'DUP - Duplicate entry' },
  { value: 'OTH', label: 'OTH - Other reason' }
];

function flattenRecords(data) {
  if (!data) return [];
  return [
    ...(Array.isArray(data.tcs) ? data.tcs : []),
    ...(Array.isArray(data.tcsa) ? data.tcsa : []),
    ...(Array.isArray(data.tds) ? data.tds : []),
    ...(Array.isArray(data.tdsa) ? data.tdsa : [])
  ];
}

function getFlagBadge(flag) {
  const f = String(flag || 'N').toUpperCase();
  if (f === 'A') return <Badge variant="success" size="xs">Accepted (A)</Badge>;
  if (f === 'R') return <Badge variant="danger" size="xs">Rejected (R)</Badge>;
  return <Badge variant="warning" size="xs">Pending (N)</Badge>;
}

/**
 * GSTR-2X TDS & TCS Credit Received View.
 * Zero automatic API calls on mount/tab switch — fetches strictly on user click.
 */
export default function Gstr2xView({
  period,
  gstin,
  username,
  userId,
  gstr2xData,
  setGstr2xData,
  onFilingSuccess
}) {
  const [recFilter, setRecFilter] = useState('');
  const [sectionTab, setSectionTab] = useState('all');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [statusBanner, setStatusBanner] = useState(null);

  // Per-row local Accept ('A') / Reject ('R') overrides keyed by rowKey
  const [decisions, setDecisions] = useState({});

  // EVC Filing Modal state
  const [evcOpen, setEvcOpen] = useState(false);
  const [pan, setPan] = useState('');
  const [evcOtp, setEvcOtp] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [evcBusy, setEvcBusy] = useState(false);
  const [evcError, setEvcError] = useState('');
  const [evcSuccess, setEvcSuccess] = useState(null);
  const [evcDeclared, setEvcDeclared] = useState(false);
  const saveLockRef = useRef(false);
  const evcLockRef = useRef(false);

  const handleFetch = useCallback(
    async ({ forceSync = false } = {}) => {
      setLoading(true);
      setError(null);
      setStatusBanner(null);
      try {
        const res = await getGstr2x(period, {
          recType: recFilter || undefined,
          forceSync
        });
        setGstr2xData(res);
        setDecisions({});
      } catch (err) {
        setError(err);
      } finally {
        setLoading(false);
      }
    },
    [period, recFilter, setGstr2xData]
  );

  const records = useMemo(() => flattenRecords(gstr2xData), [gstr2xData]);

  const effectiveRecords = useMemo(
    () =>
      records.map((row) => {
        const override = decisions[row.rowKey];
        if (!override) return row;
        return {
          ...row,
          flag: override.flag ?? row.flag,
          remarks: override.remarks ?? row.remarks,
          comment: override.comment ?? row.comment
        };
      }),
    [records, decisions]
  );

  const visibleRecords = useMemo(() => {
    if (sectionTab === 'all') return effectiveRecords;
    if (sectionTab === 'tcs') return effectiveRecords.filter((r) => r.section === 'tcs');
    if (sectionTab === 'tds') return effectiveRecords.filter((r) => r.section === 'tds');
    return effectiveRecords.filter((r) => r.section === 'tcsa' || r.section === 'tdsa');
  }, [effectiveRecords, sectionTab]);

  const stats = useMemo(() => {
    let acceptedCount = 0;
    let rejectedCount = 0;
    let pendingCount = 0;
    let acceptedTax = 0;
    let tcsAcceptedTax = 0;
    for (const r of effectiveRecords) {
      const tax = Number(r.iamt || 0) + Number(r.camt || 0) + Number(r.samt || 0);
      if (r.flag === 'A') {
        acceptedCount += 1;
        acceptedTax += tax;
        if (r.section === 'tcs' || r.section === 'tcsa') tcsAcceptedTax += tax;
      } else if (r.flag === 'R') {
        rejectedCount += 1;
      } else {
        pendingCount += 1;
      }
    }
    return {
      total: effectiveRecords.length,
      acceptedCount,
      rejectedCount,
      pendingCount,
      acceptedTax: Math.round(acceptedTax * 100) / 100,
      tcsAcceptedTax: Math.round(tcsAcceptedTax * 100) / 100
    };
  }, [effectiveRecords]);

  const hasUnsavedChanges = Object.keys(decisions).length > 0;
  const isFiled = gstr2xData?.filing?.status === 'Filed' && Boolean(gstr2xData?.filing?.arn);

  const setRowFlag = (row, flag) => {
    setDecisions((prev) => ({
      ...prev,
      [row.rowKey]: {
        ...(prev[row.rowKey] || {}),
        flag
      }
    }));
  };

  const setRowRejectMeta = (row, patch) => {
    setDecisions((prev) => ({
      ...prev,
      [row.rowKey]: {
        flag: prev[row.rowKey]?.flag || row.flag || 'R',
        ...(prev[row.rowKey] || {}),
        ...patch
      }
    }));
  };

  const handleBulkAcceptPending = () => {
    const next = { ...decisions };
    for (const r of effectiveRecords) {
      if (r.flag === 'N') {
        next[r.rowKey] = { ...(next[r.rowKey] || {}), flag: 'A' };
      }
    }
    setDecisions(next);
  };

  const buildActionBuckets = () => {
    const buckets = { tds: [], tdsa: [], tcs: [], tcsa: [] };
    for (const r of effectiveRecords) {
      if (r.flag !== 'A' && r.flag !== 'R') continue;
      if (!buckets[r.section]) continue;
      buckets[r.section].push(r);
    }
    return buckets;
  };

  const handleSaveDecisions = async () => {
    if (saveLockRef.current) return;
    const buckets = buildActionBuckets();
    const totalToSave =
      buckets.tds.length + buckets.tdsa.length + buckets.tcs.length + buckets.tcsa.length;
    if (totalToSave === 0) {
      setError({ message: 'Select at least one record to Accept (A) or Reject (R) before saving.' });
      return;
    }

    saveLockRef.current = true;
    setSaving(true);
    setError(null);
    setStatusBanner(null);
    try {
      const idempotencyKey = createReturnIdempotencyKey('gstr2x-save', period, userId);
      const res = await saveGstr2x({
        period,
        ...buckets,
        username,
        userId,
        idempotencyKey
      });
      setStatusBanner({
        type: 'success',
        message: res?.message || `Saved ${totalToSave} GSTR-2X decisions. Ref ID: ${res?.reference_id}`
      });
      setDecisions({});
      // Refresh portal summary + checksum once after save
      const refreshed = await getGstr2x(period, { recType: recFilter || undefined, forceSync: true });
      setGstr2xData(refreshed);
    } catch (err) {
      setError(err);
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const handleRequestEvcOtp = async () => {
    if (evcLockRef.current) return;
    const cleanPan = pan.trim().toUpperCase();
    if (!isValidPan(cleanPan)) {
      setEvcError('Please enter a valid 10-character PAN of the Authorised Signatory (e.g. ABCDE1234F).');
      return;
    }
    evcLockRef.current = true;
    setEvcBusy(true);
    setEvcError('');
    try {
      await requestEvcOtp({
        gstin,
        username,
        pan: cleanPan,
        form_type: 'GSTR2X',
        period
      });
      setOtpSent(true);
    } catch (err) {
      setEvcError(err?.message || 'Unable to send EVC OTP right now. Please verify PAN and try again.');
    } finally {
      evcLockRef.current = false;
      setEvcBusy(false);
    }
  };

  const handleFileGstr2x = async () => {
    if (evcLockRef.current) return;
    const cleanPan = pan.trim().toUpperCase();
    const cleanOtp = evcOtp.trim();
    if (!isValidPan(cleanPan)) {
      setEvcError('Please enter a valid 10-character PAN.');
      return;
    }
    if (!evcDeclared) {
      setEvcError('Please confirm the verification declaration before filing GSTR-2X.');
      return;
    }
    if (!isValidEvcOtp(cleanOtp)) {
      setEvcError('Please enter the 4 to 8 character EVC OTP sent to your registered mobile/email.');
      return;
    }

    evcLockRef.current = true;
    setEvcBusy(true);
    setEvcError('');
    try {
      const buckets = buildActionBuckets();
      const hasDecisions =
        buckets.tds.length + buckets.tdsa.length + buckets.tcs.length + buckets.tcsa.length > 0;
      const res = await fileGstr2xWithEvc({
        period,
        otp: cleanOtp,
        pan: cleanPan,
        alreadyPrepared: !hasUnsavedChanges,
        ...(hasUnsavedChanges && hasDecisions ? buckets : {}),
        ...( !hasUnsavedChanges && gstr2xData?.summary ? { summaryData: { summary: gstr2xData.summary, gstin, ret_period: period } } : {}),
        username,
        userId,
        idempotencyKey: createReturnIdempotencyKey('gstr2x-file-evc', period, userId)
      });
      setEvcSuccess(res);
      setDecisions({});
      onFilingSuccess?.(res);
    } catch (err) {
      setEvcError(err?.message || 'GSTR-2X filing could not be completed. Verify your OTP and try again.');
    } finally {
      evcLockRef.current = false;
      setEvcBusy(false);
    }
  };

  return (
    <div className="space-y-4 pt-1">
      {/* Top Banner */}
      <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-start gap-3 text-xs">
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <Coins className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <strong className="text-sm">TDS &amp; TCS Credit Received (GSTR-2X)</strong>
              {isFiled && (
                <Badge variant="success" size="xs">
                  Filed · ARN {gstr2xData.filing.arn}
                </Badge>
              )}
            </div>
            <p className="opacity-85 mt-0.5 mb-0">
              Accept Flipkart / Amazon Section 52 TCS or Section 51 TDS credits and file GSTR-2X via EVC to credit your Electronic Cash Ledger. Fetched only on click.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <select
            value={recFilter}
            onChange={(e) => setRecFilter(e.target.value)}
            aria-label="Filter record type"
            className="h-8 rounded-lg border border-amber-300 bg-white px-2.5 text-xs font-medium text-slate-700 focus:outline-hidden"
          >
            <option value="">All (TCS + TDS)</option>
            <option value="TCS">TCS Only (E-Com)</option>
            <option value="TDS">TDS Only</option>
          </select>

          <Button
            variant="outline"
            size="sm"
            onClick={() => handleFetch({ forceSync: Boolean(gstr2xData) })}
            disabled={loading || saving}
            className="bg-white hover:bg-slate-50 border-amber-300 text-amber-900"
          >
            <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{gstr2xData ? 'Refresh from Portal' : 'Fetch TCS / TDS'}</span>
          </Button>
        </div>
      </div>

      <ErrorMessage error={error} onRetry={() => handleFetch({ forceSync: Boolean(gstr2xData) })} />

      {statusBanner && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center gap-2.5">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
          <span>{statusBanner.message}</span>
        </div>
      )}

      {/* On-demand Fetch Prompt */}
      {!gstr2xData ? (
        <div className="p-10 bg-white rounded-xl border border-dashed border-amber-300 text-center space-y-3 shadow-xs">
          <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto">
            <Coins className="w-6 h-6" />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <h4 className="text-sm font-semibold text-slate-800">
              TCS &amp; TDS Credit Not Fetched Yet ({formatPeriod(period)})
            </h4>
            <p className="text-xs text-slate-500">
              To save GST API credits, GSTR-2X data is only downloaded when you click the button below. Once fetched, it stays cached in this session.
            </p>
          </div>
          <div className="pt-1">
            <Button
              variant="primary"
              size="sm"
              isLoading={loading}
              onClick={() => handleFetch({ forceSync: false })}
              className="bg-amber-600 hover:bg-amber-700 border-amber-700/20"
            >
              Fetch TCS / TDS Credit ({formatPeriod(period)})
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* KPI Summary */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <MetricCard
              title="Total Portal Records"
              value={stats.total}
              subvalue={gstr2xData.cached ? 'From session cache' : 'Live TaxPro sync'}
              icon={Coins}
            />
            <MetricCard
              title="Accepted TCS Credit"
              value={formatCurrency(stats.tcsAcceptedTax)}
              subvalue={`${stats.acceptedCount} accepted total`}
              icon={CheckCircle2}
            />
            <MetricCard
              title="Total Cash Ledger Claim"
              value={formatCurrency(stats.acceptedTax)}
              subvalue="Credited after EVC File"
              icon={ShieldCheck}
            />
            <MetricCard
              title="Pending / Rejected"
              value={`${stats.pendingCount} / ${stats.rejectedCount}`}
              subvalue={hasUnsavedChanges ? 'Unsaved local changes' : 'Synced with portal'}
              icon={Info}
            />
          </div>

          {/* Action Toolbar + Table */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="p-4 border-b border-slate-100 flex flex-col md:flex-row md:items-center justify-between gap-3">
              <Tabs
                variant="pills"
                ariaLabel="Filter GSTR-2X credit sections"
                tabs={SECTION_TABS}
                activeTab={sectionTab}
                onChange={setSectionTab}
              />

              <div className="flex items-center gap-2 flex-wrap">
                {!isFiled && stats.pendingCount > 0 && (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={handleBulkAcceptPending}
                  >
                    Accept All Pending ({stats.pendingCount})
                  </Button>
                )}
                {!isFiled && (
                  <Button
                    variant="secondary"
                    size="xs"
                    isLoading={saving}
                    disabled={!hasUnsavedChanges || saving}
                    leftIcon={<Save className="w-3.5 h-3.5" />}
                    onClick={handleSaveDecisions}
                  >
                    Save Decisions
                  </Button>
                )}
                {!isFiled && (
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={stats.acceptedCount + stats.rejectedCount === 0 || saving}
                    leftIcon={<KeyRound className="w-3.5 h-3.5" />}
                    onClick={() => {
                      setEvcError('');
                      setEvcSuccess(null);
                      setOtpSent(false);
                      setEvcOtp('');
                      setEvcDeclared(false);
                      setEvcOpen(true);
                    }}
                  >
                    File GSTR-2X with EVC
                  </Button>
                )}
              </div>
            </div>

            {visibleRecords.length === 0 ? (
              <div className="p-10 text-center text-xs text-slate-500">
                No TDS/TCS credit records found on GST Portal for {formatPeriod(period)}.
              </div>
            ) : (
              <Table containerClassName="border-0 rounded-none">
                <TableHeader>
                  <TableRow hover={false}>
                    <TableHead>Type</TableHead>
                    <TableHead>Collector / Deductor GSTIN</TableHead>
                    <TableHead>Month / POS</TableHead>
                    <TableHead>Net Taxable / Supplies</TableHead>
                    <TableHead>IGST / CGST / SGST</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead align="right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleRecords.map((row) => {
                    const isTcs = row.section === 'tcs' || row.section === 'tcsa';
                    return (
                      <TableRow key={row.rowKey}>
                        <TableCell className="whitespace-nowrap">
                          <Badge variant={isTcs ? 'amber' : 'indigo'} size="xs" dot={false}>
                            {row.section.toUpperCase()}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-xs font-semibold text-slate-900 whitespace-nowrap">
                          {row.ctin}
                          {row.inum && (
                            <div className="text-[11px] font-normal text-slate-500">
                              Inv: {row.inum} {row.idt ? `(${row.idt})` : ''}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          <span className="font-mono">{row.month || '—'}</span>
                          {row.omonth && (
                            <span className="text-[11px] text-slate-500 ml-1">(Orig: {row.omonth})</span>
                          )}
                          {row.pos && <div className="text-[11px] text-slate-500">POS: {row.pos}</div>}
                        </TableCell>
                        <TableCell className="font-mono text-xs whitespace-nowrap">
                          {formatCurrency(isTcs ? row.amt : row.amt_ded)}
                          {isTcs && (
                            <div className="text-[10px] text-slate-500">
                              Sup: {formatCurrency((row.supR || 0) + (row.supU || 0))} · Ret: {formatCurrency((row.retsupR || 0) + (row.retsupU || 0))}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="font-mono text-xs whitespace-nowrap">
                          <div>I: {formatCurrency(row.iamt)}</div>
                          <div className="text-[11px] text-slate-500">
                            C: {formatCurrency(row.camt)} · S: {formatCurrency(row.samt)}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {getFlagBadge(row.flag)}
                          {row.flag === 'R' && !isFiled && (
                            <div className="mt-1.5 flex flex-col gap-1 max-w-[160px]">
                              <select
                                value={row.remarks || ''}
                                onChange={(e) => setRowRejectMeta(row, { remarks: e.target.value })}
                                className="text-[10px] border border-slate-200 rounded px-1.5 py-0.5 bg-white"
                              >
                                {REMARK_CODES.map((opt) => (
                                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                                ))}
                              </select>
                              <input
                                type="text"
                                maxLength={100}
                                value={row.comment || ''}
                                onChange={(e) => setRowRejectMeta(row, { comment: e.target.value })}
                                placeholder="Comment (optional)"
                                className="text-[10px] border border-slate-200 rounded px-1.5 py-0.5"
                              />
                            </div>
                          )}
                        </TableCell>
                        <TableCell align="right" className="whitespace-nowrap">
                          {!isFiled && (
                            <div className="inline-flex items-center gap-1">
                              <Button
                                size="xs"
                                variant={row.flag === 'A' ? 'success' : 'outline'}
                                leftIcon={<CheckCircle2 className="w-3 h-3" />}
                                onClick={() => setRowFlag(row, 'A')}
                              >
                                Accept
                              </Button>
                              <Button
                                size="xs"
                                variant={row.flag === 'R' ? 'danger' : 'outline'}
                                leftIcon={<XCircle className="w-3 h-3" />}
                                onClick={() => setRowFlag(row, 'R')}
                              >
                                Reject
                              </Button>
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </div>
        </>
      )}

      {/* EVC Filing Modal for GSTR-2X */}
      <Modal
        isOpen={evcOpen}
        onClose={() => !evcBusy && setEvcOpen(false)}
        title="File GSTR-2X with EVC"
        subtitle={`TDS & TCS Credit Received · Period ${formatPeriod(period)}`}
        size="md"
        footer={
          evcSuccess ? (
            <Button variant="primary" size="sm" onClick={() => setEvcOpen(false)}>
              Done
            </Button>
          ) : (
            <div className="flex items-center justify-end gap-2 w-full">
              <Button variant="ghost" size="sm" disabled={evcBusy} onClick={() => setEvcOpen(false)}>
                Cancel
              </Button>
              {otpSent ? (
                <Button
                  variant="primary"
                  size="sm"
                  isLoading={evcBusy}
                  onClick={handleFileGstr2x}
                >
                  Confirm &amp; File GSTR-2X
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  isLoading={evcBusy}
                  onClick={handleRequestEvcOtp}
                >
                  Send EVC OTP
                </Button>
              )}
            </div>
          )
        }
      >
        {evcSuccess ? (
          <div className="space-y-3 py-2 text-center">
            <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div className="text-sm font-bold text-slate-900">GSTR-2X Filed Successfully</div>
            <div className="text-xs font-mono bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 text-emerald-900">
              ARN: {evcSuccess.arn || evcSuccess.ack_num}
            </div>
            <p className="text-xs text-slate-600 mb-0">
              Accepted TCS/TDS credit ({formatCurrency(stats.acceptedTax)}) has been posted to your Electronic Cash Ledger.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-slate-600">Accepted Records:</span>
                <span className="font-mono font-semibold text-emerald-700">{stats.acceptedCount} ({formatCurrency(stats.acceptedTax)})</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">Rejected Records:</span>
                <span className="font-mono font-semibold text-rose-600">{stats.rejectedCount}</span>
              </div>
              {hasUnsavedChanges && (
                <div className="text-[11px] text-amber-700 pt-1">
                  Unsaved selections will be saved automatically before final EVC filing.
                </div>
              )}
            </div>

            {evcError && (
              <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-700">
                {evcError}
              </div>
            )}

            <Input
              label="Authorised Signatory PAN"
              value={pan}
              onChange={(e) => setPan(e.target.value.toUpperCase())}
              placeholder="ABCDE1234F"
              maxLength={10}
              required
              disabled={otpSent || evcBusy}
              className="font-mono"
            />

            {otpSent && (
              <>
                <Input
                  label="EVC OTP"
                  value={evcOtp}
                  onChange={(e) => setEvcOtp(e.target.value.trim())}
                  placeholder="Enter OTP received on mobile/email"
                  maxLength={8}
                  required
                  className="font-mono"
                />
                <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={evcDeclared}
                    onChange={(e) => setEvcDeclared(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-brand-700 focus:ring-brand-600 cursor-pointer"
                  />
                  <span>
                    I solemnly declare that the TDS/TCS credit accept/reject decisions above are true and accurate as per GST law.
                  </span>
                </label>
              </>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}

