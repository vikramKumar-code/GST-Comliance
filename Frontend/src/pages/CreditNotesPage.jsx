import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import useDebouncedValue from '../hooks/useDebounce';
import usePagination from '../hooks/usePagination';
import { listInvoices, createInvoice, deleteInvoice } from '../api/invoices.api';
import { searchGstin } from '../api/auth.api';
import { formatCurrency, formatDate } from '../utils/format';
import PageHeader from '../components/ui/PageHeader';
import Card from '../components/ui/Card';
import MetricCard from '../components/ui/MetricCard';
import Button from '../components/ui/Button';
import Badge from '../components/ui/Badge';
import { Modal } from '../components/ui/Modal';
import { SegmentedControl } from '../components/ui/SegmentedControl';
import { SearchInput } from '../components/ui/SearchInput';
import { TablePagination } from '../components/ui/TablePagination';
import Loader from '../components/common/Loader';
import ErrorMessage from '../components/ErrorMessage';
import EmptyState from '../components/common/EmptyState';
import ConfirmDialog from '../components/common/ConfirmDialog';
import {
  Plus,
  RefreshCw,
  FileMinus,
  FilePlus,
  Trash2,
  AlertCircle,
  TrendingDown,
  ShieldCheck
} from 'lucide-react';

export default function CreditNotesPage() {
  const { user } = useAuth();
  const [notes, setNotes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 250);
  const [typeFilter, setTypeFilter] = useState('ALL'); // 'ALL' | 'CREDIT_NOTE' | 'DEBIT_NOTE'
  const mountedRef = useRef(true);
  const fetchReqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState(null);
  const [verifyingGstin, setVerifyingGstin] = useState(false);
  const [gstinVerifiedName, setGstinVerifiedName] = useState(null);
  const [deleteTargetId, setDeleteTargetId] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const workspaceStateCode = user?.currentWorkspace?.stateCode;
  const createEmptyForm = useCallback(() => ({
    documentType: 'CREDIT_NOTE',
    invoiceNumber: `CN-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
    invoiceDate: new Date().toISOString().split('T')[0],
    originalInvoiceNumber: '',
    originalInvoiceDate: '',
    customerName: '',
    customerGstin: '',
    placeOfSupply: workspaceStateCode ? `${workspaceStateCode}-State` : '',
    noteReason: 'Sales Return',
    itemName: '',
    taxableAmount: '',
    gstRate: 18
  }), [workspaceStateCode]);

  const [formData, setFormData] = useState(createEmptyForm);

  const fetchNotes = useCallback(async () => {
    const reqId = ++fetchReqIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listInvoices({ limit: 1000 });
      if (!mountedRef.current || reqId !== fetchReqIdRef.current) return;
      const allDocs = res?.invoices || res?.data || (Array.isArray(res) ? res : []);
      const creditAndDebitNotes = allDocs.filter(
        (doc) => doc.documentType === 'CREDIT_NOTE' || doc.documentType === 'DEBIT_NOTE'
      );

      setNotes(creditAndDebitNotes);
    } catch (err) {
      if (mountedRef.current && reqId === fetchReqIdRef.current) {
        setError(err);
      }
    } finally {
      if (mountedRef.current && reqId === fetchReqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) fetchNotes();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchNotes, user?.workspaceId]);

  // Tax calculations for modal
  const supplierStateCode =
    user?.currentWorkspace?.stateCode ||
    (user?.gstin && user.gstin.length >= 2 ? user.gstin.slice(0, 2) : '06');

  const modalCalculations = useMemo(() => {
    const taxable = Number(formData.taxableAmount || 0);
    const rate = Number(formData.gstRate || 0);
    const pos = String(formData.placeOfSupply || '').trim();
    const isInterState = pos ? !pos.startsWith(supplierStateCode) : false;
    const tax = Number(((taxable * rate) / 100).toFixed(2));
    const igst = isInterState ? tax : 0;
    const cgst = isInterState ? 0 : Number((tax / 2).toFixed(2));
    const sgst = isInterState ? 0 : Number((tax / 2).toFixed(2));
    const total = Number((taxable + tax).toFixed(2));
    return { taxable, igst, cgst, sgst, totalTax: tax, grandTotal: total };
  }, [formData.taxableAmount, formData.gstRate, formData.placeOfSupply, supplierStateCode]);

  // Auto-verify GSTIN
  const handleVerifyCustomerGstin = async () => {
    if (!formData.customerGstin || formData.customerGstin.length < 15) {
      setModalError('Enter a valid 15-character GSTIN to verify.');
      return;
    }
    setVerifyingGstin(true);
    setModalError(null);
    try {
      const res = await searchGstin(formData.customerGstin.trim().toUpperCase());
      const legalName = res?.taxpayer?.legalName || res?.taxpayer?.tradeName || res?.legalName || res?.tradeName;
      if (legalName) {
        setGstinVerifiedName(legalName);
        setFormData((prev) => ({
          ...prev,
          customerName: legalName,
          placeOfSupply: `${prev.customerGstin.slice(0, 2)}-State`
        }));
      }
    } catch (err) {
      setModalError('Could not verify GSTIN: ' + (err.message || 'Entity not found'));
    } finally {
      setVerifyingGstin(false);
    }
  };

  // Submit Note
  const handleCreateNote = async (e) => {
    e.preventDefault();
    setModalLoading(true);
    setModalError(null);
    try {
      const payload = {
        invoiceNumber: formData.invoiceNumber.trim(),
        documentType: formData.documentType,
        originalInvoiceNumber: formData.originalInvoiceNumber.trim(),
        originalInvoiceDate: formData.originalInvoiceDate,
        noteReason: formData.noteReason,
        invoiceDate: formData.invoiceDate,
        customerName: formData.customerName.trim(),
        customerGstin: formData.customerGstin.trim().toUpperCase(),
        placeOfSupply: formData.placeOfSupply,
        lineItems: [
          {
            name: formData.itemName || 'Credit Note Adjustment',
            quantity: 1,
            rate: modalCalculations.taxable,
            taxableAmount: modalCalculations.taxable,
            gstRate: Number(formData.gstRate),
            igstAmount: modalCalculations.igst,
            cgstAmount: modalCalculations.cgst,
            sgstAmount: modalCalculations.sgst,
            totalTax: modalCalculations.totalTax,
            totalAmount: modalCalculations.grandTotal
          }
        ],
        subTotal: modalCalculations.taxable,
        totalIgst: modalCalculations.igst,
        totalCgst: modalCalculations.cgst,
        totalSgst: modalCalculations.sgst,
        totalTax: modalCalculations.totalTax,
        grandTotal: modalCalculations.grandTotal,
        status: 'Sent'
      };

      await createInvoice(payload);
      setIsModalOpen(false);
      setFormData(createEmptyForm());
      setGstinVerifiedName(null);
      fetchNotes();
    } catch (err) {
      setModalError(err?.message || 'Unable to issue the credit/debit note. Please check your entries and try again.');
    } finally {
      setModalLoading(false);
    }
  };

  // Delete Note with ConfirmDialog
  const handleConfirmDeleteNote = async () => {
    if (!deleteTargetId) return;
    setIsDeleting(true);
    try {
      await deleteInvoice(deleteTargetId);
      setNotes((prev) => prev.filter((n) => n._id !== deleteTargetId));
      setDeleteTargetId(null);
    } catch (err) {
      setError(err);
      setDeleteTargetId(null);
    } finally {
      setIsDeleting(false);
    }
  };

  // Filtering
  const filteredNotes = useMemo(() => {
    const q = debouncedSearchQuery.toLowerCase();
    return notes.filter((n) => {
      const matchesSearch =
        !q ||
        (n.invoiceNumber || '').toLowerCase().includes(q) ||
        (n.customerName || '').toLowerCase().includes(q) ||
        (n.customerGstin || '').toLowerCase().includes(q) ||
        (n.originalInvoiceNumber || '').toLowerCase().includes(q);
      const matchesType = typeFilter === 'ALL' || n.documentType === typeFilter;
      return matchesSearch && matchesType;
    });
  }, [notes, debouncedSearchQuery, typeFilter]);

  const {
    currentPage,
    totalPages,
    totalItems: totalFilteredNotes,
    pageSize,
    paginatedItems: paginatedNotes,
    nextPage,
    prevPage,
    hasNextPage,
    hasPrevPage,
    resetPage,
  } = usePagination(filteredNotes, 25);

  // Metrics
  const metrics = useMemo(() => {
    let creditTotal = 0;
    let debitTotal = 0;
    let creditTax = 0;
    let countCredit = 0;
    let countDebit = 0;

    notes.forEach((n) => {
      const val = Number(n.grandTotal || n.subTotal || 0);
      const tax = Number(n.totalTax || 0);
      if (n.documentType === 'CREDIT_NOTE') {
        creditTotal += val;
        creditTax += tax;
        countCredit += 1;
      } else {
        debitTotal += val;
        countDebit += 1;
      }
    });

    return { creditTotal, debitTotal, creditTax, countCredit, countDebit };
  }, [notes]);

  return (
    <div className="space-y-4 sm:space-y-5">
      <PageHeader
        title="Credit & Debit Notes (Table 9B)"
        subtitle="Issue GST-compliant Credit & Debit Notes against sales invoices to adjust outward tax liability in GSTR-1."
        actions={
          <div className="flex items-center gap-2.5 flex-wrap">
            <Button variant="outline" size="sm" onClick={fetchNotes}>
              <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
              <span>Refresh</span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setModalError(null);
                setIsModalOpen(true);
              }}
              leftIcon={<Plus className="w-3.5 h-3.5" />}
            >
              Issue Credit / Debit Note
            </Button>
          </div>
        }
      />

      <ErrorMessage error={error} onRetry={fetchNotes} />

      {/* METRIC CARDS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-3.5">
        <MetricCard
          title="Total Credit Notes"
          value={metrics.countCredit}
          subvalue={`Value: ${formatCurrency(metrics.creditTotal)}`}
          icon={FileMinus}
        />
        <MetricCard
          title="Tax Liability Reversal"
          value={formatCurrency(metrics.creditTax)}
          subvalue="Reduces GSTR-1 liability"
          icon={TrendingDown}
        />
        <MetricCard
          title="Debit Notes Issued"
          value={metrics.countDebit}
          subvalue={`Value: ${formatCurrency(metrics.debitTotal)}`}
          icon={FilePlus}
        />
        <MetricCard
          title="Statutory Schedule"
          value="Table 9B CDNR"
          subvalue="Rule 53 of CGST Rules"
          icon={ShieldCheck}
        />
      </div>

      {/* SEARCH AND FILTERS */}
      <div className="p-3 bg-white rounded-lg border border-surface-border shadow-2xs flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
        <SearchInput
          size="sm"
          ariaLabel="Search credit and debit notes"
          value={searchQuery}
          onChange={(e) => {
            setSearchQuery(e.target.value);
            resetPage();
          }}
          onClear={() => {
            setSearchQuery('');
            resetPage();
          }}
          placeholder="Search by Note #, Party, GSTIN..."
          className="w-full sm:w-80"
        />

        <SegmentedControl
          ariaLabel="Filter notes by type"
          size="sm"
          value={typeFilter}
          onChange={(val) => {
            setTypeFilter(val);
            resetPage();
          }}
          options={[
            { value: 'ALL', label: 'All Notes', badge: notes.length },
            { value: 'CREDIT_NOTE', label: 'Credit Notes', badge: metrics.countCredit },
            { value: 'DEBIT_NOTE', label: 'Debit Notes', badge: metrics.countDebit },
          ]}
        />
      </div>

      {/* TABLE */}
      {loading ? (
        <div className="py-10 bg-white rounded-lg border border-surface-border text-center">
          <Loader message="Loading Table 9B Credit & Debit Notes..." />
        </div>
      ) : filteredNotes.length === 0 ? (
        <EmptyState
          title="No Credit or Debit Notes Found"
          description="No note records match your active search or filter criteria. Issue a new Credit or Debit Note to adjust tax liability."
          actionLabel="Issue Credit / Debit Note"
          onAction={() => {
            setModalError(null);
            setIsModalOpen(true);
          }}
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-surface-border text-slate-600 font-semibold">
                <tr>
                  <th className="py-3 px-4 text-left">Note Number</th>
                  <th className="py-3 px-4 text-left">Type</th>
                  <th className="py-3 px-4 text-left">Date</th>
                  <th className="py-3 px-4 text-left">Original Inv #</th>
                  <th className="py-3 px-4 text-left">Customer / Recipient</th>
                  <th className="py-3 px-4 text-left">Reason</th>
                  <th className="py-3 px-4 text-right">Taxable (₹)</th>
                  <th className="py-3 px-4 text-right">Tax (₹)</th>
                  <th className="py-3 px-4 text-right">Total (₹)</th>
                  <th className="py-3 px-4 text-center">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {paginatedNotes.map((note) => {
                  const isCredit = note.documentType === 'CREDIT_NOTE';
                  return (
                    <tr key={note._id} className="hover:bg-slate-50/60 transition-colors">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">
                        {note.invoiceNumber}
                      </td>
                      <td className="py-3 px-4">
                        <Badge
                          variant={isCredit ? 'info' : 'warning'}
                          size="sm"
                          className={
                            isCredit
                              ? 'bg-purple-50 text-purple-700 border-purple-200'
                              : 'bg-blue-50 text-blue-700 border-blue-200'
                          }
                        >
                          {isCredit ? 'Credit Note (C)' : 'Debit Note (D)'}
                        </Badge>
                      </td>
                      <td className="py-3 px-4 text-slate-600">{formatDate(note.invoiceDate)}</td>
                      <td className="py-3 px-4 font-mono font-medium text-slate-700">
                        {note.originalInvoiceNumber || '—'}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">{note.customerName}</div>
                        {note.customerGstin && (
                          <div className="font-mono text-[10px] text-slate-400">
                            {note.customerGstin}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-slate-600">{note.noteReason || 'Sales Return'}</td>
                      <td className="py-3 px-4 text-right font-mono text-slate-900">
                        {formatCurrency(note.subTotal || 0)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-semibold text-rose-600">
                        {isCredit ? '-' : '+'}
                        {formatCurrency(note.totalTax || 0)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-slate-900">
                        {formatCurrency(note.grandTotal || 0)}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <button
                          type="button"
                          onClick={() => setDeleteTargetId(note._id)}
                          aria-label={`Delete note ${note.invoiceNumber}`}
                          className="p-1.5 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition cursor-pointer"
                          title="Delete Note"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <TablePagination
            currentPage={currentPage}
            totalPages={totalPages}
            totalItems={totalFilteredNotes}
            pageSize={pageSize}
            onPrev={prevPage}
            onNext={nextPage}
            hasPrevPage={hasPrevPage}
            hasNextPage={hasNextPage}
            itemLabel="notes"
          />
        </Card>
      )}

      {/* CREATE NOTE MODAL */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => !modalLoading && setIsModalOpen(false)}
        title="Issue GST Credit / Debit Note (Table 9B)"
        subtitle="Creates a GST-compliant Credit or Debit Note linked to an original invoice."
        size="lg"
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsModalOpen(false)}
              disabled={modalLoading}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="credit-debit-note-form"
              variant="primary"
              size="sm"
              isLoading={modalLoading}
            >
              Issue Note Now
            </Button>
          </>
        }
      >
        <form id="credit-debit-note-form" onSubmit={handleCreateNote} className="space-y-4 text-xs">
          {modalError && (
            <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{modalError}</span>
            </div>
          )}

          {/* Document Type Radio Group */}
          <div>
            <span className="block font-semibold text-slate-700 mb-1.5">
              Note Nature <span className="text-rose-600" aria-hidden="true">*</span>
            </span>
            <SegmentedControl
              variant="cards"
              ariaLabel="Select note type"
              value={formData.documentType}
              onChange={(val) =>
                setFormData((p) => ({
                  ...p,
                  documentType: val,
                  invoiceNumber: `${val === 'CREDIT_NOTE' ? 'CN' : 'DN'}-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
                }))
              }
              options={[
                {
                  value: 'CREDIT_NOTE',
                  label: 'Credit Note (C)',
                  description: 'Sales return, rate reduction, or excess bill',
                },
                {
                  value: 'DEBIT_NOTE',
                  label: 'Debit Note (D)',
                  description: 'Additional charge or upward price revision',
                  activeTone: 'teal',
                },
              ]}
            />
          </div>

          {/* Note Details Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="cn-note-number" className="block font-semibold text-slate-700 mb-1">
                Note Number <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <input
                id="cn-note-number"
                type="text"
                required
                value={formData.invoiceNumber}
                onChange={(e) => setFormData({ ...formData, invoiceNumber: e.target.value })}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 font-mono font-bold focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
            </div>
            <div>
              <label htmlFor="cn-note-date" className="block font-semibold text-slate-700 mb-1">
                Note Date <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <input
                id="cn-note-date"
                type="date"
                required
                value={formData.invoiceDate}
                onChange={(e) => setFormData({ ...formData, invoiceDate: e.target.value })}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
            </div>
          </div>

          {/* Original Invoice Reference */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="cn-orig-inv" className="block font-semibold text-slate-700 mb-1">
                Original Invoice # <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <input
                id="cn-orig-inv"
                type="text"
                required
                placeholder="e.g. INV-2026-001"
                value={formData.originalInvoiceNumber}
                onChange={(e) =>
                  setFormData({ ...formData, originalInvoiceNumber: e.target.value })
                }
                className="w-full px-3 py-2 rounded-lg border border-slate-300 font-mono focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
            </div>
            <div>
              <label htmlFor="cn-orig-date" className="block font-semibold text-slate-700 mb-1">
                Original Invoice Date
              </label>
              <input
                id="cn-orig-date"
                type="date"
                value={formData.originalInvoiceDate}
                onChange={(e) =>
                  setFormData({ ...formData, originalInvoiceDate: e.target.value })
                }
                className="w-full px-3 py-2 rounded-lg border border-slate-300 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
            </div>
          </div>

          {/* Customer GSTIN with Live Verification */}
          <div>
            <label htmlFor="cn-customer-gstin" className="block font-semibold text-slate-700 mb-1">
              Recipient GSTIN &amp; Name <span className="text-rose-600" aria-hidden="true">*</span>
            </label>
            <div className="flex items-center gap-2">
              <input
                id="cn-customer-gstin"
                type="text"
                maxLength={15}
                placeholder="e.g. 27AAACT2727Q1ZW (leave blank for B2C)"
                value={formData.customerGstin}
                onChange={(e) =>
                  setFormData({ ...formData, customerGstin: e.target.value.toUpperCase() })
                }
                className="flex-1 px-3 py-2 rounded-lg border border-slate-300 font-mono uppercase focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleVerifyCustomerGstin}
                disabled={verifyingGstin || !formData.customerGstin}
              >
                {verifyingGstin ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : 'Verify'}
              </Button>
            </div>
            {gstinVerifiedName && (
              <p className="text-[11px] text-emerald-700 font-semibold mt-1 mb-0">
                Verified Legal Name: {gstinVerifiedName}
              </p>
            )}
            <label htmlFor="cn-customer-name" className="sr-only">
              Customer Legal Business Name
            </label>
            <input
              id="cn-customer-name"
              type="text"
              required
              placeholder="Customer Legal Business Name *"
              value={formData.customerName}
              onChange={(e) => setFormData({ ...formData, customerName: e.target.value })}
              className="w-full mt-2 px-3 py-2 rounded-lg border border-slate-300 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
            />
          </div>

          {/* Reason & Supply */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="cn-note-reason" className="block font-semibold text-slate-700 mb-1">
                Note Reason <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <select
                id="cn-note-reason"
                value={formData.noteReason}
                onChange={(e) => setFormData({ ...formData, noteReason: e.target.value })}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              >
                <option value="Sales Return">01 - Sales Return</option>
                <option value="Post Sale Discount">02 - Post Sale Discount</option>
                <option value="Deficiency in Service">03 - Deficiency in Service</option>
                <option value="Correction in Invoice">04 - Correction in Invoice</option>
                <option value="Other">05 - Other Adjustment</option>
              </select>
            </div>
            <div>
              <label htmlFor="cn-pos" className="block font-semibold text-slate-700 mb-1">
                Place of Supply <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <input
                id="cn-pos"
                type="text"
                required
                value={formData.placeOfSupply}
                onChange={(e) => setFormData({ ...formData, placeOfSupply: e.target.value })}
                placeholder="e.g. 27-Maharashtra"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
            </div>
          </div>

          {/* Taxable Amount and GST Rate */}
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="cn-taxable" className="block font-semibold text-slate-700 mb-1">
                Taxable Amount (₹) <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <input
                id="cn-taxable"
                type="number"
                min="1"
                step="0.01"
                required
                placeholder="e.g. 10000"
                value={formData.taxableAmount}
                onChange={(e) =>
                  setFormData({ ...formData, taxableAmount: e.target.value })
                }
                className="w-full px-3 py-2 rounded-lg border border-slate-300 font-mono font-bold bg-white focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              />
            </div>
            <div>
              <label htmlFor="cn-gst-rate" className="block font-semibold text-slate-700 mb-1">
                GST Rate <span className="text-rose-600" aria-hidden="true">*</span>
              </label>
              <select
                id="cn-gst-rate"
                value={formData.gstRate}
                onChange={(e) => setFormData({ ...formData, gstRate: Number(e.target.value) })}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white focus:outline-none focus:border-brand-700 focus:ring-2 focus:ring-brand-600/15"
              >
                <option value={5}>5% GST</option>
                <option value={12}>12% GST</option>
                <option value={18}>18% GST (Standard)</option>
                <option value={28}>28% GST</option>
              </select>
            </div>

            <div className="sm:col-span-2 pt-2 border-t border-slate-200 flex items-center justify-between text-xs">
              <span className="text-slate-600 font-medium">Calculated Tax Adjustment:</span>
              <span className="font-mono font-bold text-rose-700 tabular-nums">
                {formatCurrency(modalCalculations.totalTax)}
              </span>
            </div>
            <div className="sm:col-span-2 flex items-center justify-between text-xs">
              <span className="text-slate-900 font-bold">Total Note Amount:</span>
              <span className="font-mono font-bold text-slate-900 text-sm tabular-nums">
                {formatCurrency(modalCalculations.grandTotal)}
              </span>
            </div>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        isOpen={Boolean(deleteTargetId)}
        title="Delete Credit / Debit Note"
        message="Are you sure you want to delete this note? It will be permanently removed from Table 9B adjustment calculations."
        confirmLabel="Delete Note"
        cancelLabel="Cancel"
        isDestructive={true}
        isLoading={isDeleting}
        onConfirm={handleConfirmDeleteNote}
        onCancel={() => setDeleteTargetId(null)}
      />
    </div>
  );
}
