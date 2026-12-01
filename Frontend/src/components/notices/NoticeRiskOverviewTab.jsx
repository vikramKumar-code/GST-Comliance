import { useState } from 'react';
import {
  ShieldAlert,
  RefreshCw,
  Wallet,
  Lock,
  CheckCircle2,
  AlertTriangle,
  Activity,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Button,
  Badge,
  Input,
} from '../ui';
import DrcAuditSimulator from '../compliance/DrcAuditSimulator';
import { formatCurrency, formatDate } from '../../utils/format';

function getDefaultDateRange() {
  const now = new Date();
  const past = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const fmt = (d) =>
    `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
  return { frDt: fmt(past), toDt: fmt(now) };
}

export default function NoticeRiskOverviewTab({
  overview,
  itcBlockData,
  checkingBlock,
  onCheckItcBlock,
  ledgerBalance,
  checkingLedger,
  onCheckLedger,
  liveCheckResult,
  runningLiveCheck,
  onRunLiveCheck,
}) {
  const [defaults] = useState(getDefaultDateRange);
  const [frDt, setFrDt] = useState(defaults.frDt);
  const [toDt, setToDt] = useState(defaults.toDt);
  const [ledgerView, setLedgerView] = useState('BAL');

  const risk = overview?.riskSimulation || {};
  const recon = risk.reconciliation || null;
  const simG1 = liveCheckResult?.liveSimulation?.gstr1Tax || risk.gstr1Tax || 0;
  const sim3bTax = liveCheckResult?.liveSimulation?.gstr3bTax || risk.gstr3bTax || 0;
  const sim2bItc = liveCheckResult?.liveSimulation?.gstr2bItc || risk.gstr2bItc || 0;
  const sim3bItc = liveCheckResult?.liveSimulation?.gstr3bItc || risk.gstr3bItc || 0;

  const blockTransactions =
    liveCheckResult?.itcBlockTransactions ??
    itcBlockData?.transactions ??
    overview?.itcBlockStatus?.transactions ??
    [];
  const blockError = itcBlockData?.error || overview?.itcBlockStatus?.error || null;
  const atRiskBills = [
    ...(recon?.missingIn2b || []).map((b) => ({ ...b, issueType: 'MISSING_IN_2B' })),
    ...(recon?.mismatched || []).map((b) => ({ ...b, issueType: 'MISMATCHED_VALUE' })),
  ];

  const cashBal = ledgerBalance?.cash_bal || ledgerBalance?.cashBal || null;
  const itcBal = ledgerBalance?.itc_bal || ledgerBalance?.itcBal || null;
  const ledgerTx = Array.isArray(ledgerBalance?.tr) ? ledgerBalance.tr : [];
  const probes = Array.isArray(liveCheckResult?.probes) ? liveCheckResult.probes : [];
  const okProbesCount = probes.filter((p) => p.ok).length;

  return (
    <div className="space-y-5">
      {/* Live DRC-01B & DRC-01C Risk Simulator */}
      <DrcAuditSimulator
        gstr1Tax={simG1}
        gstr3bTax={sim3bTax}
        gstr2bItc={sim2bItc}
        gstr3bItc={sim3bItc}
      />

      {/* Portal Sync Filter & CA Health Summary */}
      <Card>
        <CardHeader>
          <div>
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-600" />
              <CardTitle>Live GST Portal Risk & Ledger Sync</CardTitle>
            </div>
            <CardDescription>
              Pulls Rule 86A ITC blocks, Cash/ITC ledgers, GSTR-1, GSTR-3B, and GSTR-2B live for the selected return period
            </CardDescription>
          </div>
          <Button
            size="sm"
            isLoading={runningLiveCheck}
            leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={() => onRunLiveCheck({ fr_dt: frDt, to_dt: toDt })}
          >
            Sync Live Portal
          </Button>
        </CardHeader>

        <CardContent className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <Input
              label="From Date (DD-MM-YYYY)"
              value={frDt}
              onChange={(e) => setFrDt(e.target.value)}
              placeholder="01-10-2026"
            />
            <Input
              label="To Date (DD-MM-YYYY)"
              value={toDt}
              onChange={(e) => setToDt(e.target.value)}
              placeholder="27-11-2026"
            />
            <div className="text-[11px] text-slate-500 pb-2">
              {liveCheckResult?.checkedAt
                ? `Last synced at ${new Date(liveCheckResult.checkedAt).toLocaleTimeString()} (${okProbesCount}/${probes.length} portal modules loaded)`
                : 'Uses your active GST Portal OTP session token.'}
            </div>
          </div>

          {probes.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-1">
              {probes.map((probe) => (
                <div
                  key={probe.name}
                  className={`p-2.5 rounded-lg border text-xs ${
                    probe.ok ? 'bg-emerald-50/40 border-emerald-200' : 'bg-amber-50/40 border-amber-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900 truncate">{probe.name}</span>
                    <Badge variant={probe.ok ? 'success' : 'warning'} size="xs">
                      {probe.ok ? 'Synced' : 'Pending'}
                    </Badge>
                  </div>
                  {probe.error && (
                    <div className="text-[11px] text-amber-800 mt-1 line-clamp-2">{probe.error}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Rule 86A ITC Block / Unblock Card */}
        <Card>
          <CardHeader>
            <div>
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-rose-600" />
                <CardTitle>Rule 86A — ITC Block / Unblock Status</CardTitle>
              </div>
              <CardDescription>
                Live GST Portal check for Electronic Credit Ledger blocks u/r 86A
              </CardDescription>
            </div>
            <Button
              variant="outline"
              size="sm"
              isLoading={checkingBlock}
              onClick={() => onCheckItcBlock({ fr_dt: frDt, to_dt: toDt })}
              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            >
              Check Live
            </Button>
          </CardHeader>

          <CardContent className="space-y-3">
            {!overview?.portalConnected ? (
              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
                Connect your GST Portal OTP session on <span className="font-semibold">GST Return Hub</span> to check live Rule 86A ITC restrictions.
              </div>
            ) : blockError ? (
              <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{blockError}</span>
              </div>
            ) : blockTransactions.length === 0 ? (
              <div className="p-4 rounded-lg bg-emerald-50/70 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                <span>No active Rule 86A ITC block transactions reported for {frDt} to {toDt}.</span>
              </div>
            ) : (
              <div className="space-y-2.5">
                {blockTransactions.map((tx, idx) => (
                  <div
                    key={tx.ref_no || idx}
                    className="p-3 rounded-lg bg-rose-50/60 border border-rose-200 text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-rose-900">
                        {tx.ref_no || `Rule 86A Event #${idx + 1}`}
                      </span>
                      <Badge variant="danger">{tx.action || 'BLOCKED'}</Badge>
                    </div>
                    <div className="text-slate-700">{tx.reason || tx.rule || 'Rule 86A ITC restriction'}</div>
                    <div className="flex flex-wrap gap-3 text-[11px] font-mono text-slate-600 pt-1">
                      <span>Date: {formatDate(tx.dt)}</span>
                      <span>IGST: {formatCurrency(tx.igst || 0)}</span>
                      <span>CGST: {formatCurrency(tx.cgst || 0)}</span>
                      <span>SGST: {formatCurrency(tx.sgst || 0)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Electronic Cash & ITC Ledger Snapshot */}
        <Card>
          <CardHeader>
            <div>
              <div className="flex items-center gap-2">
                <Wallet className="w-4 h-4 text-indigo-600" />
                <CardTitle>Electronic Ledger Explorer</CardTitle>
              </div>
              <CardDescription>
                Live Cash, ITC, and Liability ledgers for notice demand & DRC-03 checks
              </CardDescription>
            </div>
            <div className="flex items-center gap-1.5">
              {['BAL', 'TAX', 'CASH', 'ITC'].map((type) => (
                <Button
                  key={type}
                  variant={ledgerView === type ? 'primary' : 'outline'}
                  size="xs"
                  isLoading={checkingLedger && ledgerView === type}
                  onClick={() => {
                    setLedgerView(type);
                    onCheckLedger(type, { fr_dt: frDt, to_dt: toDt });
                  }}
                >
                  {type}
                </Button>
              ))}
            </div>
          </CardHeader>

          <CardContent>
            {!overview?.portalConnected ? (
              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
                GST Portal OTP session is not connected. Verify OTP once to pull live Cash, ITC, and Liability ledgers.
              </div>
            ) : ledgerBalance ? (
              <div className="space-y-3 text-xs">
                {(cashBal || itcBal) && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div className="text-[11px] font-semibold uppercase text-slate-500 mb-1.5">Cash Ledger</div>
                      {cashBal ? (
                        <div className="space-y-1 font-mono text-slate-800">
                          <div>IGST Tax: {formatCurrency(cashBal.igst?.tx || 0)}</div>
                          <div>CGST Tax: {formatCurrency(cashBal.cgst?.tx || 0)}</div>
                          <div>SGST Tax: {formatCurrency(cashBal.sgst?.tx || 0)}</div>
                        </div>
                      ) : (
                        <div className="text-slate-500">No cash summary fields.</div>
                      )}
                    </div>

                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                      <div className="text-[11px] font-semibold uppercase text-slate-500 mb-1.5">ITC Credit Ledger</div>
                      {itcBal ? (
                        <div className="space-y-1 font-mono text-slate-800">
                          <div>IGST ITC: {formatCurrency(itcBal.igst_bal || 0)}</div>
                          <div>CGST ITC: {formatCurrency(itcBal.cgst_bal || 0)}</div>
                          <div>SGST ITC: {formatCurrency(itcBal.sgst_bal || 0)}</div>
                        </div>
                      ) : (
                        <div className="text-slate-500">No ITC summary fields.</div>
                      )}
                    </div>
                  </div>
                )}

                {ledgerTx.length > 0 ? (
                  <div className="space-y-1.5 max-h-44 overflow-y-auto">
                    {ledgerTx.slice(0, 15).map((entry, idx) => (
                      <div key={entry.ref_no || idx} className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 font-mono text-[11px] flex justify-between gap-2">
                        <span>{entry.dt || entry.dpt_dt || 'Entry'} • {entry.desc || entry.tr_typ || ledgerView}</span>
                        <span className="font-semibold text-slate-900">{formatCurrency(entry.tot_tr_amt || entry.amt || 0)}</span>
                      </div>
                    ))}
                  </div>
                ) : !cashBal && !itcBal ? (
                  <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
                    No {ledgerView} ledger entries or balance summary returned for {frDt} to {toDt}.
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
                Click <span className="font-semibold">BAL</span>, <span className="font-semibold">TAX</span>, <span className="font-semibold">CASH</span>, or <span className="font-semibold">ITC</span> to query live GST Portal ledger details.
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* GSTR-2B At-Risk Purchase Bills (DRC-01C Risk Feed) */}
      <Card>
        <CardHeader>
          <div>
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-600" />
              <CardTitle>GSTR-2B At-Risk Purchase Bills (DRC-01C Check)</CardTitle>
            </div>
            <CardDescription>
              Purchase bills missing in GSTR-2B or mismatched against supplier filings — key evidence for ASMT-10 & DRC-01C replies
            </CardDescription>
          </div>
          <Badge variant={atRiskBills.length > 0 ? 'warning' : 'success'}>
            {atRiskBills.length} Issue{atRiskBills.length === 1 ? '' : 's'}
          </Badge>
        </CardHeader>

        <CardContent>
          {atRiskBills.length === 0 ? (
            <div className="text-xs text-slate-500 py-4 text-center">
              No missing or mismatched purchase bills detected in GSTR-2B reconciliation for this period.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {atRiskBills.map((item, idx) => (
                <div
                  key={item.billId || `${item.vendorGstin}-${item.billNumber}-${idx}`}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-slate-900">
                        {item.vendorName || item.vendorGstin || 'Supplier'}
                      </span>
                      <span className="text-[11px] font-mono text-slate-500">{item.vendorGstin || 'No GSTIN'}</span>
                      <Badge status={item.issueType} size="xs">
                        {item.issueType === 'MISSING_IN_2B' ? 'Missing in 2B' : 'Mismatch'}
                      </Badge>
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono">
                      Bill #{item.billNumber} • {formatDate(item.billDate)}
                    </div>
                  </div>

                  <div className="text-xs font-mono font-semibold text-rose-700">
                    Tax at Risk: {formatCurrency(item.totalTax || 0)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
