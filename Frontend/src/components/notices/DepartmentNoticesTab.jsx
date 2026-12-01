import { useState } from 'react';
import {
  Plus,
  Trash2,
  Download,
  FileUp,
  Edit3,
  Search,
  ExternalLink,
  Sparkles,
  Copy,
  Check,
  Info,
  Puzzle,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  CardContent,
  Button,
  Badge,
  Input,
  Select,
  Modal,
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '../ui';
import {
  GST_PORTAL_LOGIN_URL,
  DEPT_FORM_TYPE_OPTIONS,
  DEPT_STATUS_OPTIONS,
  buildStatutoryReplyTemplate,
  readPdfAsBase64,
  downloadBase64Document,
} from '../../utils/noticeConstants';
import { formatCurrency, formatDate } from '../../utils/format';

const EMPTY_FORM = {
  noticeNumber: '',
  arn: '',
  formType: 'ASMT-10',
  section: 'Section 61',
  period: '',
  fy: '2026-27',
  issueDate: new Date().toISOString().slice(0, 10),
  dueDate: '',
  subject: '',
  description: '',
  tax: 0,
  interest: 0,
  penalty: 0,
  fee: 0,
  replyFormType: 'ASMT-11',
  replyDraft: '',
  attachments: [],
};

function defaultReplyFormFor(formType) {
  switch (formType) {
    case 'DRC-01':
    case 'SCN':
    case 'ORDER':
      return 'DRC-06';
    case 'DRC-01A':
      return 'DRC-01A Part B';
    case 'DRC-01B':
      return 'DRC-01B Part B';
    case 'DRC-01C':
      return 'DRC-01C Part B';
    default:
      return 'ASMT-11';
  }
}

export default function DepartmentNoticesTab({
  notices = [],
  loading,
  riskSummary = {},
  onCreate,
  onUpdate,
  onDelete,
  onDownloadAttachment,
}) {
  const [nowMs] = useState(() => Date.now());
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [formState, setFormState] = useState(EMPTY_FORM);
  const [activeNotice, setActiveNotice] = useState(null);
  const [manageState, setManageState] = useState({});
  const [copiedReply, setCopiedReply] = useState(false);
  const [extGuideOpen, setExtGuideOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const filtered = notices.filter((n) => {
    if (statusFilter !== 'ALL' && n.status !== statusFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        n.noticeNumber?.toLowerCase().includes(q) ||
        n.arn?.toLowerCase().includes(q) ||
        n.formType?.toLowerCase().includes(q) ||
        n.subject?.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const handleAttachPdf = async (e, mode = 'create') => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const pdf = await readPdfAsBase64(file);
      if (mode === 'create') {
        setFormState((p) => ({
          ...p,
          attachments: [...p.attachments, { ...pdf, role: 'NOTICE' }],
        }));
      } else {
        setManageState((p) => ({
          ...p,
          appendAttachment: { ...pdf, role: 'REPLY' },
        }));
      }
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    setErrorMsg('');
    setSubmitting(true);
    try {
      await onCreate({
        noticeNumber: formState.noticeNumber.trim(),
        arn: formState.arn.trim(),
        formType: formState.formType,
        section: formState.section.trim(),
        period: formState.period.trim(),
        fy: formState.fy.trim(),
        issueDate: formState.issueDate || undefined,
        dueDate: formState.dueDate || null,
        subject: formState.subject.trim(),
        description: formState.description.trim(),
        demandBreakdown: {
          tax: Number(formState.tax || 0),
          interest: Number(formState.interest || 0),
          penalty: Number(formState.penalty || 0),
          fee: Number(formState.fee || 0),
        },
        replyFormType: formState.replyFormType.trim() || defaultReplyFormFor(formState.formType),
        replyDraft: formState.replyDraft.trim(),
        attachments: formState.attachments,
      });
      setFormState(EMPTY_FORM);
      setCreateOpen(false);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to save department notice.');
    } finally {
      setSubmitting(false);
    }
  };

  const openManageModal = (notice) => {
    setActiveNotice(notice);
    setManageState({
      status: notice.status,
      replyFormType: notice.replyFormType || defaultReplyFormFor(notice.formType),
      replyDraft: notice.replyDraft || '',
      replyArn: notice.replyArn || '',
      drc03Arn: notice.drc03Arn || '',
      appendAttachment: null,
    });
    setCopiedReply(false);
    setErrorMsg('');
  };

  const handleAutoDraftReply = () => {
    if (!activeNotice) return;
    const draft = buildStatutoryReplyTemplate(activeNotice, riskSummary);
    setManageState((p) => ({
      ...p,
      replyDraft: draft,
      replyFormType: p.replyFormType || defaultReplyFormFor(activeNotice.formType),
    }));
  };

  const handleCopyReply = async () => {
    const text = String(manageState.replyDraft || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedReply(true);
      setTimeout(() => setCopiedReply(false), 2000);
    } catch {
      setErrorMsg('Clipboard copy unavailable — select and copy text manually.');
    }
  };

  const handleUpdate = async (e) => {
    e.preventDefault();
    if (!activeNotice) return;
    setErrorMsg('');
    setSubmitting(true);
    try {
      const payload = {
        status: manageState.status,
        replyFormType: manageState.replyFormType,
        replyDraft: manageState.replyDraft,
        replyArn: manageState.replyArn,
        drc03Arn: manageState.drc03Arn,
      };
      if (manageState.appendAttachment) {
        payload.appendAttachment = manageState.appendAttachment;
      }
      await onUpdate(activeNotice._id, payload);
      setActiveNotice(null);
    } catch (err) {
      setErrorMsg(err?.message || 'Failed to update notice.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownloadStoredPdf = async (noticeId, attIndex) => {
    const res = await onDownloadAttachment(noticeId, attIndex);
    if (res?.document?.data) {
      downloadBase64Document(res.document);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2 flex-wrap">
            <Select
              options={[{ value: 'ALL', label: 'All Statuses' }, ...DEPT_STATUS_OPTIONS]}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              containerClassName="w-44"
            />
            <Input
              placeholder="Search Notice No, ARN, Form..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              leftIcon={<Search className="w-3.5 h-3.5" />}
              containerClassName="w-60"
            />
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              size="sm"
              variant="outline"
              leftIcon={<Puzzle className="w-3.5 h-3.5 text-indigo-600" />}
              onClick={() => setExtGuideOpen(true)}
            >
              Chrome Extension
            </Button>
            <a
              href={GST_PORTAL_LOGIN_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5 text-indigo-600" />
              Open GST Portal
            </a>
            <Button
              size="sm"
              leftIcon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => {
                setFormState(EMPTY_FORM);
                setErrorMsg('');
                setCreateOpen(true);
              }}
            >
              Add Dept Notice
            </Button>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Form & Section</TableHead>
                <TableHead>Notice No / ARN</TableHead>
                <TableHead>Subject & Period</TableHead>
                <TableHead>Due Date</TableHead>
                <TableHead className="text-right">Demand (₹)</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-slate-400">
                    Loading department notices...
                  </TableCell>
                </TableRow>
              ) : filtered.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-slate-400">
                    No ASMT-10 / DRC-01 / SCN officer notices recorded yet.
                  </TableCell>
                </TableRow>
              ) : (
                filtered.map((n) => {
                  const isOverdue =
                    ['OPEN', 'IN_PROGRESS'].includes(n.status) &&
                    n.dueDate &&
                    new Date(n.dueDate).getTime() < nowMs;
                  return (
                    <TableRow key={n._id}>
                      <TableCell>
                        <Badge variant={isOverdue ? 'danger' : 'indigo'}>{n.formType}</Badge>
                        {n.section && <div className="text-[11px] text-slate-500 mt-1">{n.section}</div>}
                      </TableCell>
                      <TableCell className="font-mono">
                        <div className="font-semibold text-slate-900">{n.noticeNumber}</div>
                        {n.arn && <div className="text-[11px] text-slate-500">ARN: {n.arn}</div>}
                      </TableCell>
                      <TableCell className="max-w-xs">
                        <div className="font-medium text-slate-900 truncate">{n.subject}</div>
                        <div className="text-[11px] text-slate-500">
                          {n.period || n.fy || '—'} • Issued: {formatDate(n.issueDate)}
                        </div>
                      </TableCell>
                      <TableCell className={`font-mono ${isOverdue ? 'text-rose-600 font-semibold' : 'text-slate-600'}`}>
                        {n.dueDate ? formatDate(n.dueDate) : '—'}
                        {isOverdue && <span className="block text-[10px]">Overdue</span>}
                      </TableCell>
                      <TableCell className="text-right font-mono font-semibold text-slate-900">
                        {formatCurrency(n.demandBreakdown?.total || 0)}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            n.status === 'CLOSED' || n.status === 'PAID_DRC03'
                              ? 'success'
                              : n.status === 'REPLIED'
                                ? 'indigo'
                                : n.status === 'IN_PROGRESS'
                                  ? 'blue'
                                  : 'warning'
                          }
                        >
                          {n.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {(n.attachments || []).length > 0 && (
                            <Button
                              size="xs"
                              variant="outline"
                              leftIcon={<Download className="w-3 h-3" />}
                              onClick={() => handleDownloadStoredPdf(n._id, 0)}
                            >
                              PDF
                            </Button>
                          )}
                          <Button
                            size="xs"
                            variant="outline"
                            leftIcon={<Edit3 className="w-3 h-3" />}
                            onClick={() => openManageModal(n)}
                          >
                            Reply / Manage
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => onDelete(n._id)}
                            aria-label={`Delete ${n.noticeNumber}`}
                          >
                            <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Add Department Notice Modal */}
      <Modal
        isOpen={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Record GST Officer / Department Notice"
        subtitle="Track ASMT-10, DRC-01, SCN, Orders & Reply Due Dates"
        size="lg"
      >
        <form onSubmit={handleCreate} className="space-y-4">
          {errorMsg && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
              {errorMsg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Select
              label="Form Type"
              options={DEPT_FORM_TYPE_OPTIONS}
              value={formState.formType}
              onChange={(e) => {
                const nextType = e.target.value;
                setFormState((p) => ({
                  ...p,
                  formType: nextType,
                  replyFormType: defaultReplyFormFor(nextType),
                }));
              }}
            />
            <Input
              label="Notice Reference No"
              required
              placeholder="ZA271126000123A"
              value={formState.noticeNumber}
              onChange={(e) => setFormState((p) => ({ ...p, noticeNumber: e.target.value }))}
            />
            <Input
              label="Case ARN (Optional)"
              placeholder="AD271126000999B"
              value={formState.arn}
              onChange={(e) => setFormState((p) => ({ ...p, arn: e.target.value }))}
            />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Input
              label="Section"
              placeholder="Section 61 / 73"
              value={formState.section}
              onChange={(e) => setFormState((p) => ({ ...p, section: e.target.value }))}
            />
            <Input
              label="Tax Period / FY"
              placeholder="102026 / 2026-27"
              value={formState.period}
              onChange={(e) => setFormState((p) => ({ ...p, period: e.target.value }))}
            />
            <Input
              label="Issue Date"
              type="date"
              value={formState.issueDate}
              onChange={(e) => setFormState((p) => ({ ...p, issueDate: e.target.value }))}
            />
            <Input
              label="Reply Due Date"
              type="date"
              value={formState.dueDate}
              onChange={(e) => setFormState((p) => ({ ...p, dueDate: e.target.value }))}
            />
          </div>

          <Input
            label="Notice Subject"
            required
            placeholder="Excess ITC discrepancy between GSTR-3B and GSTR-2B"
            value={formState.subject}
            onChange={(e) => setFormState((p) => ({ ...p, subject: e.target.value }))}
          />

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Input label="Tax Demand (₹)" type="number" min="0" step="0.01" value={formState.tax} onChange={(e) => setFormState((p) => ({ ...p, tax: e.target.value }))} />
            <Input label="Interest (₹)" type="number" min="0" step="0.01" value={formState.interest} onChange={(e) => setFormState((p) => ({ ...p, interest: e.target.value }))} />
            <Input label="Penalty (₹)" type="number" min="0" step="0.01" value={formState.penalty} onChange={(e) => setFormState((p) => ({ ...p, penalty: e.target.value }))} />
            <Input label="Late Fee (₹)" type="number" min="0" step="0.01" value={formState.fee} onChange={(e) => setFormState((p) => ({ ...p, fee: e.target.value }))} />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Summary / Working Notes</label>
            <textarea
              rows={2}
              value={formState.description}
              onChange={(e) => setFormState((p) => ({ ...p, description: e.target.value }))}
              placeholder="Officer observations or reconciliation notes..."
              className="w-full text-xs text-slate-900 bg-white rounded-lg border border-slate-300 p-2.5 focus:outline-hidden focus:border-indigo-600"
            />
          </div>

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 flex-wrap">
            <label className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 cursor-pointer">
              <FileUp className="w-3.5 h-3.5" />
              <span>Attach Portal Notice PDF (Max 2MB)</span>
              <input type="file" accept="application/pdf" className="hidden" onChange={(e) => handleAttachPdf(e, 'create')} />
            </label>
            <div className="flex items-center gap-2">
              {formState.attachments.map((a, idx) => (
                <Badge key={idx} variant="indigo">{a.doc_nam}</Badge>
              ))}
              <Button variant="outline" size="sm" onClick={() => setCreateOpen(false)}>Cancel</Button>
              <Button type="submit" size="sm" isLoading={submitting}>Save Notice</Button>
            </div>
          </div>
        </form>
      </Modal>

      {/* Manage & CA Reply Modal */}
      <Modal
        isOpen={Boolean(activeNotice)}
        onClose={() => setActiveNotice(null)}
        title={activeNotice ? `${activeNotice.formType} — ${activeNotice.noticeNumber}` : 'Manage Notice'}
        subtitle={activeNotice?.subject}
        size="lg"
      >
        {activeNotice && (
          <form onSubmit={handleUpdate} className="space-y-4 text-xs">
            {errorMsg && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700">{errorMsg}</div>
            )}

            <div className="p-3 rounded-lg bg-indigo-50/70 border border-indigo-200 text-indigo-900 flex items-start gap-2">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-indigo-600" />
              <div className="space-y-1">
                <div className="font-semibold">GST Portal Statutory Filing Workflow</div>
                <p className="text-[11px] text-indigo-800 leading-relaxed">
                  GSTN requires EVC / DSC verification directly on{' '}
                  <span className="font-mono font-semibold">services.gst.gov.in</span> for filing{' '}
                  <span className="font-semibold">ASMT-11 / DRC-06 / DRC-01B / DRC-01C</span> replies. Use
                  Auto-Draft below with your return figures, copy & file on GST Portal, then record your Reply ARN / DRC-03 ARN here.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <Select
                label="Status"
                options={DEPT_STATUS_OPTIONS}
                value={manageState.status || 'OPEN'}
                onChange={(e) => setManageState((p) => ({ ...p, status: e.target.value }))}
              />
              <Input
                label="Reply Form"
                placeholder="ASMT-11 / DRC-06"
                value={manageState.replyFormType || ''}
                onChange={(e) => setManageState((p) => ({ ...p, replyFormType: e.target.value }))}
              />
              <Input
                label="Portal Reply ARN"
                placeholder="AA271126000456Z"
                value={manageState.replyArn || ''}
                onChange={(e) => setManageState((p) => ({ ...p, replyArn: e.target.value }))}
              />
              <Input
                label="DRC-03 ARN (If Paid)"
                placeholder="AD271126000789X"
                value={manageState.drc03Arn || ''}
                onChange={(e) => setManageState((p) => ({ ...p, drc03Arn: e.target.value }))}
              />
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
                <label className="text-xs font-semibold text-slate-700">
                  Statutory Reply Draft / Submission Text
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    leftIcon={<Sparkles className="w-3 h-3 text-indigo-600" />}
                    onClick={handleAutoDraftReply}
                  >
                    Auto-Draft Reply
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!manageState.replyDraft?.trim()}
                    leftIcon={copiedReply ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                    onClick={handleCopyReply}
                  >
                    {copiedReply ? 'Copied' : 'Copy Reply'}
                  </Button>
                  <a
                    href={GST_PORTAL_LOGIN_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-indigo-200 bg-indigo-50 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 transition-colors"
                  >
                    <ExternalLink className="w-3 h-3" />
                    File on gst.gov.in
                  </a>
                </div>
              </div>
              <textarea
                rows={7}
                value={manageState.replyDraft || ''}
                onChange={(e) => setManageState((p) => ({ ...p, replyDraft: e.target.value }))}
                placeholder="Click 'Auto-Draft Reply' to pre-fill statutory ASMT-11 / DRC-06 text with your GSTR-1, 3B & 2B figures, or type your submission..."
                className="w-full text-xs text-slate-900 bg-white rounded-lg border border-slate-300 p-2.5 focus:outline-hidden focus:border-indigo-600 font-sans leading-relaxed"
              />
            </div>

            {(activeNotice.attachments || []).length > 0 && (
              <div className="flex flex-wrap gap-2">
                {activeNotice.attachments.map((att, idx) => (
                  <Button
                    key={`${att.doc_nam}-${idx}`}
                    size="xs"
                    variant="outline"
                    leftIcon={<Download className="w-3 h-3" />}
                    onClick={() => handleDownloadStoredPdf(activeNotice._id, idx)}
                  >
                    {att.doc_nam} ({att.role})
                  </Button>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between pt-2 border-t border-slate-100 flex-wrap gap-2">
              <label className="inline-flex items-center gap-1.5 font-medium text-indigo-700 cursor-pointer">
                <FileUp className="w-3.5 h-3.5" />
                <span>Attach Reply / Evidence PDF</span>
                <input type="file" accept="application/pdf" className="hidden" onChange={(e) => handleAttachPdf(e, 'manage')} />
              </label>
              <div className="flex items-center gap-2">
                {manageState.appendAttachment && (
                  <Badge variant="indigo">{manageState.appendAttachment.doc_nam}</Badge>
                )}
                <Button variant="outline" size="sm" onClick={() => setActiveNotice(null)}>Cancel</Button>
                <Button type="submit" size="sm" isLoading={submitting}>Save Reply & Status</Button>
              </div>
            </div>
          </form>
        )}
      </Modal>

      {/* Chrome Extension Setup & CA Workflow Guide Modal */}
      <Modal
        isOpen={extGuideOpen}
        onClose={() => setExtGuideOpen(false)}
        title="CandidTax Chrome Extension (CA Assistant)"
        subtitle="1-click Notice Import & Statutory Reply Auto-Fill on services.gst.gov.in"
        size="md"
      >
        <div className="space-y-3 text-xs text-slate-700">
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
            <div className="font-semibold text-slate-900">Step 1: Load Extension in Chrome</div>
            <p className="leading-relaxed">
              Open <span className="font-mono font-semibold text-indigo-700">chrome://extensions</span>, enable{' '}
              <span className="font-semibold">Developer mode</span>, click <span className="font-semibold">Load unpacked</span>,
              and select the repository <span className="font-mono font-semibold">Extension/</span> folder.
            </p>
          </div>

          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
            <div className="font-semibold text-slate-900">Step 2: Connect Active CA Session</div>
            <p className="leading-relaxed">
              Stay signed into CandidTax in Chrome, click the <span className="font-semibold">CandidTax</span> toolbar icon,
              verify your <span className="font-semibold">Backend URL</span> (<code className="text-xs bg-white px-1 py-0.5 rounded border border-slate-200">https://.../api</code> in production, or localhost in dev),
              and click <span className="font-semibold">Connect from Open Web App</span> (approve Chrome&apos;s site access prompt if shown).
            </p>
          </div>

          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
            <div className="font-semibold text-slate-900">Step 3: Import &amp; Auto-Fill on gst.gov.in</div>
            <ul className="list-disc pl-4 space-y-1">
              <li>Log in on <span className="font-mono">services.gst.gov.in</span> (Password &amp; CAPTCHA remain CA-entered).</li>
              <li>On <span className="font-semibold">View Notices &amp; Orders</span>, click <span className="font-semibold">Import Visible Notices</span>.</li>
              <li>On reply forms (<span className="font-semibold">ASMT-11 / DRC-06</span>), click <span className="font-semibold">Auto-Fill Reply</span>, attach PDF, submit via EVC/DSC, and click <span className="font-semibold">Save</span> to store Reply ARN.</li>
            </ul>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <a
              href={GST_PORTAL_LOGIN_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open gst.gov.in
            </a>
            <Button variant="outline" size="sm" onClick={() => setExtGuideOpen(false)}>Close</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
