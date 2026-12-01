import { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ShieldAlert,
  Landmark,
  Lock,
  RefreshCw,
  AlertTriangle,
} from 'lucide-react';
import {
  PageHeader,
  MetricCard,
  Tabs,
  Button,
  Badge,
} from '../components/ui';
import PeriodSelector from '../components/PeriodSelector';
import ErrorMessage from '../components/ErrorMessage';
import NoticeRiskOverviewTab from '../components/notices/NoticeRiskOverviewTab';
import DepartmentNoticesTab from '../components/notices/DepartmentNoticesTab';
import { getLastMonthPeriod } from '../hooks/useReturns';
import { formatCurrency } from '../utils/format';
import {
  getNoticesOverview,
  runLiveRiskCheck,
  getItcBlockTransactions,
  getNoticeLedger,
  listDepartmentNotices,
  createDepartmentNotice,
  updateDepartmentNotice,
  deleteDepartmentNotice,
  downloadDepartmentAttachment,
} from '../api/notices.api';

export default function NoticesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [period, setPeriod] = useState(getLastMonthPeriod());
  const tabParam = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState(
    tabParam === 'department' ? 'department' : 'risk'
  );

  const [overview, setOverview] = useState(null);
  const [deptList, setDeptList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [checkingBlock, setCheckingBlock] = useState(false);
  const [itcBlockData, setItcBlockData] = useState(null);
  const [checkingLedger, setCheckingLedger] = useState(false);
  const [ledgerBalance, setLedgerBalance] = useState(null);
  const [runningLiveCheck, setRunningLiveCheck] = useState(false);
  const [liveCheckResult, setLiveCheckResult] = useState(null);

  const loadAll = useCallback(async (selectedPeriod) => {
    setLoading(true);
    setError(null);
    try {
      const [ov, dept] = await Promise.all([
        getNoticesOverview({ period: selectedPeriod }),
        listDepartmentNotices(),
      ]);
      setOverview(ov);
      setLedgerBalance(ov?.ledgerBalance || null);
      setItcBlockData(ov?.itcBlockStatus || null);
      setDeptList(dept?.notices || []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    Promise.resolve().then(() => {
      if (ignore) return;
      loadAll(period);
    });
    return () => {
      ignore = true;
    };
  }, [loadAll, period]);

  const handleCheckItcBlock = async (range = {}) => {
    setCheckingBlock(true);
    setError(null);
    try {
      const res = await getItcBlockTransactions(range);
      setItcBlockData(res);
    } catch (err) {
      setItcBlockData({ error: err?.message || 'Failed to check ITC block status.', transactions: [] });
    } finally {
      setCheckingBlock(false);
    }
  };

  const handleCheckLedger = async (type, range = {}) => {
    setCheckingLedger(true);
    try {
      const res = await getNoticeLedger({ type, period, ...range });
      setLedgerBalance(res);
    } catch (err) {
      setError(err);
    } finally {
      setCheckingLedger(false);
    }
  };

  const handleRunLiveCheck = async (range = {}) => {
    setRunningLiveCheck(true);
    setError(null);
    try {
      const res = await runLiveRiskCheck({ period, ...range });
      setLiveCheckResult(res);
      if (res?.ledgerBalance) setLedgerBalance(res.ledgerBalance);
      if (res?.itcBlockTransactions) {
        setItcBlockData({ transactions: res.itcBlockTransactions });
      }
    } catch (err) {
      setError(err);
    } finally {
      setRunningLiveCheck(false);
    }
  };

  const handleCreateDept = async (payload) => {
    await createDepartmentNotice(payload);
    await loadAll(period);
  };

  const handleUpdateDept = async (id, payload) => {
    await updateDepartmentNotice(id, payload);
    await loadAll(period);
  };

  const handleDeleteDept = async (id) => {
    await deleteDepartmentNotice(id);
    await loadAll(period);
  };

  const recon = overview?.riskSimulation?.reconciliation;
  const atRiskItc = recon?.atRiskItc || 0;
  const missing2bCount = recon?.missingIn2bCount || 0;
  const mismatchedCount = recon?.mismatchedCount || 0;
  const issueBillsCount = missing2bCount + mismatchedCount;
  const blockCount = itcBlockData?.transactions?.length ?? overview?.itcBlockStatus?.transactions?.length ?? 0;
  const deptOpen = overview?.deptSummary?.open || 0;
  const deptDemand = overview?.deptSummary?.totalDemand || 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title="GST Notice & Risk Shield"
        subtitle="Rule 86A ITC Block Alerts, DRC-01B/01C Risk Check, Live Portal Ledgers, and Officer Notice (ASMT-10 / DRC-01) Reply Tracker"
        badge={
          <Badge variant={overview?.portalConnected ? 'success' : 'neutral'}>
            {overview?.portalConnected ? 'Portal Linked' : 'Local / Offline Mode'}
          </Badge>
        }
        actions={
          <div className="flex items-center gap-2.5 flex-wrap">
            <PeriodSelector value={period} onChange={setPeriod} />
            <Button
              size="sm"
              isLoading={runningLiveCheck}
              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={() => handleRunLiveCheck()}
            >
              Sync Live Portal
            </Button>
            <Button
              variant="outline"
              size="sm"
              isLoading={loading}
              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={() => loadAll(period)}
            >
              Refresh
            </Button>
          </div>
        }
      />

      {error && <ErrorMessage error={error} onRetry={() => loadAll(period)} />}

      {/* Summary KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <MetricCard
          title="At-Risk ITC (2B Diff)"
          value={formatCurrency(atRiskItc)}
          subvalue={`Missing: ${missing2bCount} • Mismatch: ${mismatchedCount}`}
          icon={ShieldAlert}
          onClick={() => setActiveTab('risk')}
        />
        <MetricCard
          title="2B Issue Bills"
          value={String(issueBillsCount)}
          subvalue="Missing in 2B + Value Mismatch"
          icon={AlertTriangle}
          onClick={() => setActiveTab('risk')}
        />
        <MetricCard
          title="Rule 86A ITC Blocks"
          value={String(blockCount)}
          subvalue={overview?.portalConnected ? 'Live GST Portal Ledger' : 'Connect OTP to check'}
          icon={Lock}
          onClick={() => setActiveTab('risk')}
        />
        <MetricCard
          title="Officer Notices (Open)"
          value={String(deptOpen)}
          subvalue={`Demand: ${formatCurrency(deptDemand)} • Overdue: ${overview?.deptSummary?.overdue || 0}`}
          icon={Landmark}
          onClick={() => setActiveTab('department')}
        />
      </div>

      <Tabs
        activeTab={activeTab}
        onChange={(tab) => {
          setActiveTab(tab);
          setSearchParams({ tab }, { replace: true });
        }}
        tabs={[
          {
            id: 'risk',
            label: 'Notice Risk & Rule 86A',
            icon: <ShieldAlert className="w-3.5 h-3.5" />,
            badge: blockCount || undefined,
          },
          {
            id: 'department',
            label: 'Officer Notices (ASMT / DRC)',
            icon: <Landmark className="w-3.5 h-3.5" />,
            badge: deptOpen || undefined,
          },
        ]}
      />

      {activeTab === 'risk' && (
        <NoticeRiskOverviewTab
          overview={overview}
          itcBlockData={itcBlockData}
          checkingBlock={checkingBlock}
          onCheckItcBlock={handleCheckItcBlock}
          ledgerBalance={ledgerBalance}
          checkingLedger={checkingLedger}
          onCheckLedger={handleCheckLedger}
          liveCheckResult={liveCheckResult}
          runningLiveCheck={runningLiveCheck}
          onRunLiveCheck={handleRunLiveCheck}
        />
      )}

      {activeTab === 'department' && (
        <DepartmentNoticesTab
          notices={deptList}
          loading={loading}
          riskSummary={liveCheckResult?.liveSimulation || overview?.riskSimulation || {}}
          onCreate={handleCreateDept}
          onUpdate={handleUpdateDept}
          onDelete={handleDeleteDept}
          onDownloadAttachment={downloadDepartmentAttachment}
        />
      )}
    </div>
  );
}
