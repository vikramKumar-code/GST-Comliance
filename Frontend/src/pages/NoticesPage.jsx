import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import useDebouncedValue from '../hooks/useDebounce';
import usePagination from '../hooks/usePagination';
import {
  FileText,
  RefreshCw,
  Search,
  Eye,
  Download,
  Code2,
  ShieldAlert,
  ShieldCheck,
  Clock,
  ExternalLink,
  Copy,
  Check,
  KeyRound,
  AlertTriangle,
  Inbox,
  IndianRupee,
  ArrowUpRight,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getNoticeList, getNoticeDetails } from '../api/notices.api';
import {
  PageHeader,
  Card,
  CardHeader,
  CardTitle,
  SegmentedControl,
  CardDescription,
  CardContent,
  Button,
  Input,
  Badge,
  Modal,
  TablePagination,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '../components/ui';
import ErrorMessage from '../components/ErrorMessage';

const NOTICE_REFID_REGEX = /^[A-Za-z0-9_./:-]{1,100}$/;

const STATUS_TABS = [
  { id: 'all', label: 'All' },
  { id: 'pending', label: 'Pending Action' },
  { id: 'demand', label: 'Orders & Demand' },
  { id: 'closed', label: 'Replied / Closed' },
];

function formatDateTime(value) {
  if (!value) return '—';
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return String(value);
  return dt.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getStatusCategory(status, formType = '') {
  const combined = `${status || ''} ${formType || ''}`.toUpperCase();
  if (/(OVERDUE|REJECTED|CANCELLED|SUSPENDED|DRC-07|DEMAND|ORDER)/.test(combined)) return 'demand';
  if (/(CLOSED|RESOLVED|DROPPED|REPLIED|FILED|COMPLETED|ACCEPTED)/.test(combined)) return 'closed';
  if (/(PENDING|OPEN|ISSUED|ACTIVE|ACTION|DUE|SHOW CAUSE|SCN|ASMT)/.test(combined)) return 'pending';
  return 'other';
}

function getStatusBadgeVariant(status) {
  const s = String(status || '').trim().toUpperCase();
  if (!s) return 'neutral';
  if (/(CLOSED|RESOLVED|DROPPED|REPLIED|FILED|COMPLETED|ACCEPTED)/.test(s)) return 'success';
  if (/(PENDING|OPEN|ISSUED|ACTIVE|ACTION|DUE|SHOW CAUSE|SCN)/.test(s)) return 'warning';
  if (/(OVERDUE|REJECTED|CANCELLED|SUSPENDED|ORDER|DEMAND)/.test(s)) return 'danger';
  return 'indigo';
}

function formatCurrency(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return String(val ?? '—');
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(num);
}

function formatDemandValue(demand) {
  if (demand === null || demand === undefined || demand === '') return '—';
  if (typeof demand === 'number' || (typeof demand === 'string' && !Number.isNaN(Number(demand)))) {
    return formatCurrency(demand);
  }
  if (typeof demand === 'string') return demand;
  if (typeof demand === 'object') {
    const entries = Object.entries(demand).filter(([, v]) => v !== null && v !== undefined && v !== '');
    if (entries.length === 0) return '—';
    return entries.map(([k, v]) => `${k.toUpperCase()}: ${formatCurrency(v)}`).join(' · ');
  }
  return String(demand);
}

function downloadBase64Document(doc, fallbackRefId) {
  if (!doc?.data) return false;
  let cleanBase64 = String(doc.data).trim();
  const dataUriPrefixMatch = cleanBase64.match(/^data:([^;]+);base64,(.*)$/i);
  let mimeType = doc.ct || 'application/octet-stream';
  if (dataUriPrefixMatch) {
    mimeType = dataUriPrefixMatch[1] || mimeType;
    cleanBase64 = dataUriPrefixMatch[2];
  }

  const binary = window.atob(cleanBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = doc.doc_nam || `gst-notice-${fallbackRefId || 'document'}.bin`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return true;
}

export default function NoticesPage() {
  const { user, workspaceEpoch } = useAuth();
  const activeGstin = user?.gstin || '';

  return (
    <NoticesWorkspace
      key={`${activeGstin || 'none'}-${user?.workspaceId || 'ws'}-${workspaceEpoch || 0}`}
      activeGstin={activeGstin}
      hasPortalSession={Boolean(user?.hasPortalSession)}
    />
  );
}

function NoticesWorkspace({ activeGstin, hasPortalSession }) {
  const navigate = useNavigate();

  // Manual sync only — zero automatic TaxPro API calls on page load
  const [listData, setListData] = useState(null);
  const [listLoading, setListLoading] = useState(false);
  const [listSyncing, setListSyncing] = useState(false);
  const [listError, setListError] = useState(null);

  // Filter / lookup inputs
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 250);
  const [statusFilter, setStatusFilter] = useState('all');
  const mountedRef = useRef(true);
  const listReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);
  const copyTimerRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const [lookupRefId, setLookupRefId] = useState('');
  const [lookupError, setLookupError] = useState('');

  // Clipboard & Raw JSON toggles
  const [showListRawJson, setShowListRawJson] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');

  // Detail modal state (NOTCEDETAILS — fetched strictly on-demand)
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [activeRefId, setActiveRefId] = useState('');
  const [detailData, setDetailData] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(null);
  const [showDetailRawJson, setShowDetailRawJson] = useState(false);
  const [docDownloadError, setDocDownloadError] = useState('');

  const handleOpenHubOtp = useCallback(() => {
    navigate('/returns?portalAuth=1&returnTo=/notices');
  }, [navigate]);

  const fetchNotices = useCallback(async ({ forceSync = false } = {}) => {
    const reqId = ++listReqIdRef.current;
    setListError(null);
    if (forceSync) {
      setListSyncing(true);
    } else {
      setListLoading(true);
    }

    try {
      const res = await getNoticeList({
        forceSync,
      });
      if (!mountedRef.current || reqId !== listReqIdRef.current) return;
      setListData(res);
    } catch (err) {
      if (mountedRef.current && reqId === listReqIdRef.current) {
        setListError(err);
      }
    } finally {
      if (mountedRef.current && reqId === listReqIdRef.current) {
        setListLoading(false);
        setListSyncing(false);
      }
    }
  }, []);

  const handleForceSyncList = () => {
    fetchNotices({ forceSync: true });
  };

  const openNoticeDetails = useCallback(async (refid, { forceSync = false } = {}) => {
    const cleanRefId = String(refid || '').trim();
    if (!NOTICE_REFID_REGEX.test(cleanRefId)) {
      return;
    }
    const reqId = ++detailReqIdRef.current;
    setActiveRefId(cleanRefId);
    setDetailModalOpen(true);
    setDetailError(null);
    setDocDownloadError('');
    if (!forceSync) {
      setDetailData(null);
      setShowDetailRawJson(false);
    }
    setDetailLoading(true);

    try {
      const res = await getNoticeDetails(cleanRefId, { forceSync });
      if (!mountedRef.current || reqId !== detailReqIdRef.current) return;
      setDetailData(res);
    } catch (err) {
      if (mountedRef.current && reqId === detailReqIdRef.current) {
        setDetailError(err);
      }
    } finally {
      if (mountedRef.current && reqId === detailReqIdRef.current) {
        setDetailLoading(false);
      }
    }
  }, []);

  const handleDirectLookup = (e) => {
    e.preventDefault();
    const cleanRefId = lookupRefId.trim();
    if (!cleanRefId) {
      setLookupError('Enter a Notice Reference ID.');
      return;
    }
    if (!NOTICE_REFID_REGEX.test(cleanRefId)) {
      setLookupError('Reference ID may only contain letters, digits, _, ., /, :, - (max 100 chars).');
      return;
    }
    setLookupError('');
    openNoticeDetails(cleanRefId, { forceSync: false });
  };

  const handleCopyText = async (key, value) => {
    try {
      const text = typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) setCopiedKey('');
      }, 1800);
    } catch {
      // Clipboard API unavailable in restricted contexts; ignore silently
    }
  };

  const handleDownloadDocument = (doc) => {
    setDocDownloadError('');
    try {
      downloadBase64Document(doc, activeRefId);
    } catch {
      setDocDownloadError(`Could not decode attachment "${doc?.doc_nam || 'document'}" from Base64.`);
    }
  };

  const notices = useMemo(
    () => (Array.isArray(listData?.notices) ? listData.notices : []),
    [listData]
  );

  const statusCounts = useMemo(() => {
    const counts = { all: notices.length, pending: 0, closed: 0, demand: 0 };
    for (const item of notices) {
      const cat = getStatusCategory(item.status, item.formType);
      if (cat === 'pending') counts.pending += 1;
      else if (cat === 'closed') counts.closed += 1;
      else if (cat === 'demand') counts.demand += 1;
    }
    return counts;
  }, [notices]);

  const filteredNotices = useMemo(() => {
    const q = debouncedSearchQuery.trim().toLowerCase();
    return notices.filter((item) => {
      if (statusFilter !== 'all') {
        const cat = getStatusCategory(item.status, item.formType);
        if (cat !== statusFilter) return false;
      }
      if (!q) return true;
      const haystack = [
        item.refid,
        item.noticeNumber,
        item.arn,
        item.formType,
        item.moduleCode,
        item.alertCode,
        item.section,
        item.period,
        item.issueDate,
        item.dueDate,
        item.status,
        item.subject,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [notices, debouncedSearchQuery, statusFilter]);

  const {
    currentPage,
    totalPages,
    totalItems: totalNoticesCount,
    pageSize,
    paginatedItems: paginatedNotices,
    nextPage,
    prevPage,
    hasNextPage,
    hasPrevPage,
  } = usePagination(filteredNotices, 25);

  const isSessionExpiredError = listError?.code === 'SESSION_EXPIRED' || listError?.status === 401;
  const portalConnected = isSessionExpiredError
    ? false
    : (listData ? Boolean(listData.portalConnected) : Boolean(hasPortalSession));
  const displayGstin = listData?.gstin || activeGstin || 'Not Set';
  const detailNotice = detailData?.notice || null;
  const detailDocs = Array.isArray(detailNotice?.documents) ? detailNotice.documents : [];
  const demandEntries = useMemo(() => {
    if (!detailNotice?.demand || typeof detailNotice.demand !== 'object') return [];
    return Object.entries(detailNotice.demand).filter(([, v]) => v !== null && v !== undefined && v !== '');
  }, [detailNotice]);

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Clean Light Fintech Page Header (matching workspace UI) */}
      <PageHeader
        title="GST Portal Orders & Notices"
        subtitle="View the orders and notices available from TaxPro. The date filter is optional, so a sync uses one NOTCELIST request."
        badge={
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant={portalConnected ? 'success' : 'warning'}>
              {portalConnected ? `OTP Verified · ${displayGstin}` : `OTP Required · ${displayGstin}`}
            </Badge>
            <Badge variant="indigo" dot={false}>
              Manual Sync · One Request
            </Badge>
          </div>
        }
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              leftIcon={<KeyRound className="w-3.5 h-3.5" />}
              onClick={handleOpenHubOtp}
            >
              {portalConnected ? 'Reconnect OTP' : 'Verify OTP on Hub'}
            </Button>
            <Link to="/returns">
              <Button
                variant="outline"
                size="sm"
                rightIcon={<ExternalLink className="w-3.5 h-3.5" />}
              >
                GST Return Hub
              </Button>
            </Link>
            <Button
              variant="primary"
              size="sm"
              isLoading={listSyncing}
              disabled={listLoading || listSyncing || !portalConnected}
              title={!portalConnected ? 'Verify OTP on GST Return Hub first' : 'Sync live Orders & Notices from GST Portal'}
              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={handleForceSyncList}
            >
              Sync Notices
            </Button>
          </>
        }
      />

      {/* Portal OTP Connection Callout */}
      {!portalConnected && (
        <Card className="border-amber-200 bg-amber-50/80">
          <CardContent className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <ShieldAlert className="w-4 h-4" />
              </div>
              <div>
                <p className="text-xs font-semibold text-amber-950">
                  Verify GST Return Hub OTP to Unlock Notices &amp; Orders
                </p>
                <p className="text-xs text-amber-800 mt-0.5 leading-relaxed">
                  {listData?.sessionExpiredMessage ? (
                    listData.sessionExpiredMessage
                  ) : (
                    <>
                      GSTIN <span className="font-mono font-semibold">{displayGstin}</span> does not have an active verified GSTN OTP session. Verify once on GST Return Hub and return here automatically.
                    </>
                  )}
                </p>
              </div>
            </div>
            <Button
              variant="primary"
              size="sm"
              className="shrink-0"
              leftIcon={<KeyRound className="w-3.5 h-3.5" />}
              onClick={handleOpenHubOtp}
            >
              Verify OTP on Hub
            </Button>
          </CardContent>
        </Card>
      )}

      {/* 4 Accent KPI Cards (myGSTRefund-inspired clean compliance summary) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-3.5">
        <Card className="p-4 border-l-4 border-l-indigo-500">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Total Notices
            </span>
            <div className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <FileText className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {listData ? notices.length : '0'}
            </span>
            <span className="text-[11px] text-slate-500">
              {listData ? 'fetched' : 'ready to sync'}
            </span>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 text-[11px] text-slate-500 font-mono truncate">
            GSTIN: {displayGstin}
          </div>
        </Card>

        <Card className="p-4 border-l-4 border-l-amber-500">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Action Pending
            </span>
            <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {listData ? statusCounts.pending : '0'}
            </span>
            <span className="text-[11px] text-amber-700 font-medium">
              Replies / SCN / ASMT
            </span>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 text-[11px] text-slate-500">
            Track due dates carefully
          </div>
        </Card>

        <Card className="p-4 border-l-4 border-l-rose-500">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Orders &amp; Demand
            </span>
            <div className="w-8 h-8 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center">
              <IndianRupee className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {listData ? statusCounts.demand : '0'}
            </span>
            <span className="text-[11px] text-rose-600 font-medium">
              DRC-01 / DRC-07 / Overdue
            </span>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 text-[11px] text-slate-500">
            {listData ? `${statusCounts.closed} resolved / replied` : 'Click View Details for PDF'}
          </div>
        </Card>

        <Card className={`p-4 border-l-4 ${portalConnected ? 'border-l-emerald-500' : 'border-l-slate-300'}`}>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Portal Connection
            </span>
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${portalConnected ? 'bg-emerald-50 text-emerald-600' : 'bg-slate-100 text-slate-500'
              }`}>
              {portalConnected ? <ShieldCheck className="w-4 h-4" /> : <Clock className="w-4 h-4" />}
            </div>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className="text-lg font-bold text-slate-900">
              {portalConnected ? 'Connected' : 'OTP Needed'}
            </span>
            <Badge variant={portalConnected ? 'success' : 'warning'} size="xs">
              {listData ? (listData.cached ? 'Cached' : 'Live') : 'Manual'}
            </Badge>
          </div>
          <div className="mt-2 pt-2 border-t border-slate-100 text-[11px] text-slate-500 truncate">
            {listData?.fetchedAt ? `Last sync: ${formatDateTime(listData.fetchedAt)}` : 'TaxPro Notice API v1.0'}
          </div>
        </Card>
      </div>

      {/* 2-Column Sync & Direct Reference Lookup Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <Card className="lg:col-span-7">
          <CardHeader className="py-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                  <CardTitle>Notices &amp; Alerts</CardTitle>
                <CardDescription>
                    Fetches this taxpayer's available notice list in one request. A date filter is optional.
                </CardDescription>
              </div>
              <Badge variant="neutral" dot={false} size="xs">
                NOTCELIST
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="p-4">
            <p className="text-xs text-slate-600">
              Active taxpayer: <span className="font-mono font-semibold text-slate-800">{displayGstin}</span>.
              Use <span className="font-semibold">Sync Notices</span> above to load notices and alerts; no date selection is needed.
            </p>
          </CardContent>
        </Card>

        <Card className="lg:col-span-5">
          <CardHeader className="py-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <CardTitle>Direct Lookup by Reference ID</CardTitle>
                <CardDescription>
                  Have a Reference ID from an SMS or email? Pull full notice text &amp; PDF directly.
                </CardDescription>
              </div>
              <Badge variant="neutral" dot={false} size="xs">
                NOTCEDETAILS
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="p-4 flex flex-col justify-between gap-3">
            <form onSubmit={handleDirectLookup} className="flex flex-col sm:flex-row sm:items-end gap-2.5">
              <div className="flex-1">
                <Input
                  label="Notice Reference ID"
                  value={lookupRefId}
                  onChange={(e) => {
                    setLookupRefId(e.target.value);
                    if (lookupError) setLookupError('');
                  }}
                  error={lookupError}
                  placeholder="e.g. ZD2408260012345"
                  className="font-mono"
                />
              </div>
              <div className={lookupError ? 'sm:pb-5' : ''}>
                <Button
                  type="submit"
                  variant="outline"
                  size="md"
                  disabled={!portalConnected}
                  title={!portalConnected ? 'Verify OTP on GST Return Hub first' : 'Fetch notice details from TaxPro'}
                  leftIcon={<Eye className="w-3.5 h-3.5" />}
                  className="w-full sm:w-auto"
                >
                  View Details
                </Button>
              </div>
            </form>
            <div className="rounded-lg bg-slate-50 border border-slate-200/70 px-3 py-2 text-[11px] text-slate-600 flex items-center justify-between gap-2">
              <span>Works for notices outside the default list if you have the reference ID.</span>
              <ArrowUpRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Error State */}
      {listError && (
        <div className="space-y-2">
          <ErrorMessage
            error={listError}
            onRetry={() => fetchNotices({ forceSync: true })}
          />
          {isSessionExpiredError && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
              <span>Verify GST Portal OTP once on GST Return Hub to reconnect your session.</span>
              <Button variant="primary" size="xs" leftIcon={<KeyRound className="w-3.5 h-3.5" />} onClick={handleOpenHubOtp}>
                Verify OTP on Hub
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Unified Notices Inbox / Ledger Card */}
      <Card>
        <CardHeader className="py-3.5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex items-center gap-3 flex-wrap">
            <div>
              <CardTitle>Notices &amp; Orders Register ({filteredNotices.length})</CardTitle>
              <CardDescription>
                {listData
                  ? `Showing portal records for taxpayer GSTIN ${displayGstin}.`
                  : 'Click "Sync Notices" above to load live GSTN records for this taxpayer.'}
              </CardDescription>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {notices.length > 0 && (
              <>
                <SegmentedControl
                  ariaLabel="Filter notices by status"
                  size="xs"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={STATUS_TABS.map((tab) => ({
                    value: tab.id,
                    label: tab.label,
                    badge: statusCounts[tab.id] ?? 0,
                  }))}
                />
                <div className="w-full sm:w-56">
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter Ref ID, Notice No, Form..."
                    aria-label="Filter notices by Reference ID, Notice number, or Form"
                    leftIcon={<Search className="w-3.5 h-3.5" />}
                  />
                </div>
              </>
            )}

            {listData?.raw !== undefined && listData?.raw !== null && (
              <Button
                variant="ghost"
                size="xs"
                leftIcon={<Code2 className="w-3.5 h-3.5" />}
                onClick={() => setShowListRawJson((prev) => !prev)}
              >
                {showListRawJson ? 'Hide Raw JSON' : 'Raw JSON'}
              </Button>
            )}
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {(listLoading || listSyncing) && !listData ? (
            <div className="p-14 text-center space-y-2.5 text-xs text-slate-500">
              <RefreshCw className="w-6 h-6 animate-spin text-indigo-600 mx-auto" />
              <div className="text-sm font-semibold text-slate-800">
                Checking available notices for {displayGstin}...
              </div>
              <div>Fetching the available notice list from TaxPro in one request.</div>
            </div>
          ) : filteredNotices.length === 0 ? (
            <div className="p-12 text-center space-y-3.5">
              <div className="w-12 h-12 rounded-2xl bg-indigo-50 text-indigo-600 border border-indigo-100 flex items-center justify-center mx-auto">
                <Inbox className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900">
                  {!listData
                    ? portalConnected
                      ? 'Ready to sync GST notices from TaxPro'
                      : 'OTP verification required on GST Return Hub'
                    : notices.length > 0
                      ? 'No notices match your active filter'
                      : listData?.emptyMessage || 'No notices found on GST portal'}
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                  {!listData
                    ? portalConnected
                      ? 'Click "Sync Notices" to check all notices available for this taxpayer. No date is required.'
                      : 'Verify OTP once on GST Return Hub, then come back here and click "Sync Notices".'
                    : notices.length > 0
                      ? 'Clear your search text or switch back to "All" to view every fetched notice.'
                      : portalConnected
                        ? 'No notices were returned by TaxPro. If you have a notice reference ID, try Direct Lookup.'
                        : 'Connect your GST Portal OTP session on GST Return Hub and click Sync Notices.'}
                </p>
              </div>
              {!listData && portalConnected && !listError && (
                <div className="pt-1 flex items-center justify-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    isLoading={listSyncing}
                    leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                    onClick={handleForceSyncList}
                  >
                    Sync Notices Now
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <Table containerClassName="border-0 rounded-none">
              <TableHeader>
                <TableRow hover={false}>
                  <TableHead>Ref ID &amp; Notice No</TableHead>
                  <TableHead>Form / Code</TableHead>
                  <TableHead>Period</TableHead>
                  <TableHead>Issue &amp; Due Date</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Particulars</TableHead>
                  <TableHead align="right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paginatedNotices.map((notice, idx) => {
                  const rowKey = notice.refid || notice.noticeNumber || `notice-${idx}`;
                  const canOpen = Boolean(notice.refid && NOTICE_REFID_REGEX.test(notice.refid));
                  const copyId = `ref-${rowKey}`;
                  return (
                    <TableRow key={rowKey}>
                      <TableCell className="whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-xs font-semibold text-slate-900 bg-slate-100 px-2 py-0.5 rounded-md">
                            {notice.refid || '—'}
                          </span>
                          {notice.refid && (
                            <button
                              type="button"
                              onClick={() => handleCopyText(copyId, notice.refid)}
                              title="Copy Ref ID"
                              className="text-slate-400 hover:text-slate-700 cursor-pointer"
                            >
                              {copiedKey === copyId ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                            </button>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-1">
                          {notice.noticeNumber && notice.noticeNumber !== notice.refid ? notice.noticeNumber : ''}
                          {notice.arn ? `${notice.noticeNumber && notice.noticeNumber !== notice.refid ? ' · ' : ''}ARN: ${notice.arn}` : ''}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="font-medium text-slate-800">{notice.formType || '—'}</div>
                        {(notice.section || notice.moduleCode || notice.alertCode) && (
                          <div className="text-[11px] text-slate-500">
                            {[notice.section, notice.moduleCode, notice.alertCode].filter(Boolean).join(' · ')}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="font-mono whitespace-nowrap">
                        {notice.period || '—'}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <div className="text-slate-800">{notice.issueDate || '—'}</div>
                        {notice.dueDate && (
                          <div className="text-[11px] font-medium text-rose-600">Due: {notice.dueDate}</div>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <Badge variant={getStatusBadgeVariant(notice.status)} size="xs">
                          {notice.status || 'Notice'}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-xs">
                        <p className="truncate text-slate-600 mb-0" title={notice.subject || ''}>
                          {notice.subject || '—'}
                        </p>
                      </TableCell>
                      <TableCell align="right" className="whitespace-nowrap">
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={!canOpen || !portalConnected}
                          leftIcon={<Eye className="w-3 h-3" />}
                          onClick={() => openNoticeDetails(notice.refid, { forceSync: false })}
                        >
                          View Details
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          {!listLoading && filteredNotices.length > 0 && (
            <TablePagination
              currentPage={currentPage}
              totalPages={totalPages}
              totalItems={totalNoticesCount}
              pageSize={pageSize}
              onPrev={prevPage}
              onNext={nextPage}
              hasPrevPage={hasPrevPage}
              hasNextPage={hasNextPage}
              itemLabel="notices"
            />
          )}
        </CardContent>

        {showListRawJson && listData?.raw !== undefined && (
          <div className="border-t border-slate-200 bg-slate-950 text-slate-100 p-4 rounded-b-xl">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
                Raw NOTCELIST Response JSON
              </span>
              <Button
                variant="ghost"
                size="xs"
                className="text-slate-300 hover:text-white hover:bg-slate-800"
                leftIcon={copiedKey === 'list' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                onClick={() => handleCopyText('list', listData.raw)}
              >
                {copiedKey === 'list' ? 'Copied' : 'Copy JSON'}
              </Button>
            </div>
            <pre className="text-[11px] font-mono overflow-x-auto max-h-80 leading-relaxed mb-0">
              {JSON.stringify(listData.raw, null, 2)}
            </pre>
          </div>
        )}
      </Card>

      {/* Notice Details Modal (NOTCEDETAILS) */}
      <Modal
        isOpen={detailModalOpen}
        onClose={() => setDetailModalOpen(false)}
        title={detailNotice?.noticeNumber ? `Notice ${detailNotice.noticeNumber}` : 'GST Notice Details'}
        subtitle={activeRefId ? `Reference ID: ${activeRefId}` : 'Notice Details'}
        size="xl"
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              leftIcon={<Code2 className="w-3.5 h-3.5" />}
              disabled={!detailNotice?.raw}
              onClick={() => setShowDetailRawJson((prev) => !prev)}
            >
              {showDetailRawJson ? 'Hide Raw JSON' : 'Show Raw JSON'}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                isLoading={detailLoading}
                leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                onClick={() => openNoticeDetails(activeRefId, { forceSync: true })}
              >
                Refresh Detail
              </Button>
              <Button variant="primary" size="sm" onClick={() => setDetailModalOpen(false)}>
                Close
              </Button>
            </div>
          </>
        }
      >
        <div className="space-y-4">
          {detailData && (
            <div className="flex items-center justify-between flex-wrap gap-2 pb-3 border-b border-slate-100 text-xs">
              <div className="flex items-center gap-2">
                <Badge variant={detailData.cached ? 'neutral' : 'indigo'} size="xs">
                  {detailData.cached ? 'Cached Result' : 'Live TaxPro Sync'}
                </Badge>
                {detailNotice?.status && (
                  <Badge variant={getStatusBadgeVariant(detailNotice.status)} size="xs">
                    {detailNotice.status}
                  </Badge>
                )}
                {detailNotice?.formType && (
                  <Badge variant="blue" size="xs" dot={false}>
                    {detailNotice.formType}
                  </Badge>
                )}
              </div>
              <span className="text-slate-500">
                Fetched {formatDateTime(detailData.fetchedAt)} · GSTIN {detailNotice?.gstin || detailData.gstin}
              </span>
            </div>
          )}

          {detailLoading && !detailNotice && (
            <div className="py-10 text-center space-y-2 text-xs text-slate-500">
              <RefreshCw className="w-5 h-5 animate-spin text-indigo-600 mx-auto" />
              <div>
                Fetching notice details for <span className="font-mono font-semibold">{activeRefId}</span>...
              </div>
            </div>
          )}

          {detailError && (
            <div className="space-y-2">
              <ErrorMessage
                error={detailError}
                onRetry={() => openNoticeDetails(activeRefId, { forceSync: true })}
              />
              {(detailError?.code === 'SESSION_EXPIRED' || detailError?.status === 401) && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  <span>Verify GST Portal OTP on GST Return Hub to view full notice details.</span>
                  <Button variant="primary" size="xs" leftIcon={<KeyRound className="w-3.5 h-3.5" />} onClick={handleOpenHubOtp}>
                    Verify OTP on Hub
                  </Button>
                </div>
              )}
            </div>
          )}

          {detailNotice && (
            <>
              {demandEntries.length > 0 && (
                <div className="rounded-xl border border-rose-200/80 bg-rose-50/60 p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-900 mb-2">
                    <IndianRupee className="w-3.5 h-3.5" />
                    Demand Breakdown
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                    {demandEntries.map(([key, value]) => (
                      <div key={key} className="rounded-lg bg-white border border-rose-100 px-3 py-2">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          {key}
                        </div>
                        <div className="text-xs font-bold text-slate-900 font-mono mt-0.5">
                          {formatCurrency(value)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {[
                  ['Reference ID', detailNotice.refid || activeRefId, true],
                  ['Notice Number', detailNotice.noticeNumber || '—', true],
                  ['ARN', detailNotice.arn || '—', true],
                  ['Form / Notice Type', detailNotice.formType || '—', false],
                  ['Section', detailNotice.section || '—', false],
                  ['Tax Period', detailNotice.period || '—', true],
                  ['Issue Date', detailNotice.issueDate || '—', false],
                  ['Due Date', detailNotice.dueDate || '—', false],
                  [
                    demandEntries.length > 0 ? 'Module / Alert' : 'Demand',
                    demandEntries.length > 0
                      ? [detailNotice.moduleCode, detailNotice.alertCode].filter(Boolean).join(' · ') || '—'
                      : formatDemandValue(detailNotice.demand),
                    false,
                  ],
                ].map(([label, val, mono]) => (
                  <div key={label} className="rounded-lg border border-slate-200/80 bg-slate-50/70 p-3">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                      {label}
                    </div>
                    <div className={`text-xs font-medium text-slate-900 mt-1 break-all ${mono ? 'font-mono' : ''}`}>
                      {val}
                    </div>
                  </div>
                ))}
              </div>

              {(detailNotice.subject || detailNotice.description) && (
                <div className="rounded-lg border border-slate-200/80 bg-white p-3.5 space-y-2.5">
                  {detailNotice.subject && (
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Subject
                      </div>
                      <p className="text-xs font-medium text-slate-900 mt-0.5 mb-0">
                        {detailNotice.subject}
                      </p>
                    </div>
                  )}
                  {detailNotice.description && (
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                        Description / Particulars
                      </div>
                      <p className="text-xs text-slate-700 mt-0.5 mb-0 whitespace-pre-wrap leading-relaxed">
                        {detailNotice.description}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Documents / Attachments */}
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-800">
                  Attachments ({detailDocs.length})
                </div>
                {docDownloadError && (
                  <div className="text-xs text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                    {docDownloadError}
                  </div>
                )}
                {detailDocs.length === 0 ? (
                  <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200/80 rounded-lg px-3 py-2.5">
                    No inline notice documents returned in this notice detail response.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 rounded-lg border border-slate-200/80 bg-white">
                    {detailDocs.map((doc, idx) => (
                      <div
                        key={`${doc.doc_id || doc.doc_nam || 'doc'}-${idx}`}
                        className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 truncate">
                            {doc.doc_nam || `Attachment ${idx + 1}`}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono">
                            {doc.ct || 'application/octet-stream'}
                            {doc.doc_id ? ` · ID: ${doc.doc_id}` : ''}
                          </div>
                        </div>
                        {doc.data ? (
                          <Button
                            variant="outline"
                            size="xs"
                            leftIcon={<Download className="w-3 h-3" />}
                            onClick={() => handleDownloadDocument(doc)}
                          >
                            Download
                          </Button>
                        ) : (
                          <Badge variant="neutral" size="xs">Metadata Only</Badge>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Raw JSON Viewer (NOTCEDETAILS) */}
              {showDetailRawJson && detailNotice.raw !== undefined && (
                <div className="rounded-lg bg-slate-950 text-slate-100 p-3.5">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400">
                      Raw NOTCEDETAILS Response JSON
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-slate-300 hover:text-white hover:bg-slate-800"
                      leftIcon={copiedKey === 'detail' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      onClick={() => handleCopyText('detail', detailNotice.raw)}
                    >
                      {copiedKey === 'detail' ? 'Copied' : 'Copy JSON'}
                    </Button>
                  </div>
                  <pre className="text-[11px] font-mono overflow-x-auto max-h-72 leading-relaxed mb-0">
                    {JSON.stringify(detailNotice.raw, null, 2)}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}
