import { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import useDebouncedValue from '../hooks/useDebounce';
import usePagination from '../hooks/usePagination';
import {
  ShoppingCart,
  Plus,
  Scale,
  Trash2,
  CheckCircle2,
  Clock,
  ReceiptText,
  Building2,
  Package2,
  Calculator,
  Save,
} from 'lucide-react';
import {
  listBills,
  createBill,
  updateBill,
  deleteBill,
} from '../api/bills.api';
import Loader from '../components/common/Loader';
import ErrorMessage from '../components/ErrorMessage';
import ConfirmDialog from '../components/common/ConfirmDialog';
import {
  PageHeader,
  Card,
  MetricCard,
  Button,
  Input,
  Select,
  Modal,
  Badge,
  SearchInput,
  TablePagination,
} from '../components/ui';
import { formatCurrency, formatDate } from '../utils/format';

const ItcReconciliationModal = lazy(() => import('../components/ItcReconciliationModal'));

const createInitialBill = () => ({
  billNumber: '',
  vendorName: '',
  vendorGstin: '',
  vendorStateCode: '',
  placeOfSupply: '',
  billDate: new Date().toISOString().slice(0, 10),
  dueDate: '',
  documentType: 'INVOICE',
  category: 'Expense',
  description: 'Vendor Purchase / Service',
  hsnSac: '',
  quantity: 1,
  unit: 'PCS',
  rate: 0,
  discount: 0,
  gstRate: 18,
  cessRate: 0,
  taxPreference: 'TAXABLE',
  isReverseCharge: false,
  itcEligible: true,
  notes: '',
});

export default function BillsPage() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const [bills, setBills] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 300);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [showReconcileModal, setShowReconcileModal] = useState(false);
  const [formData, setFormData] = useState(createInitialBill);
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState(null);
  const [updatingStatusId, setUpdatingStatusId] = useState(null);
  const mountedRef = useRef(true);
  const billsReqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const {
    currentPage,
    totalPages,
    totalItems: totalBillsCount,
    pageSize,
    paginatedItems: paginatedBills,
    nextPage,
    prevPage,
    hasNextPage,
    hasPrevPage,
    resetPage,
  } = usePagination(bills, 25);

  // Confirm delete dialog state
  const [deleteTargetId, setDeleteTargetId] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const handleOpenCreate = useCallback(() => {
    setFormData(createInitialBill());
    setModalError(null);
    setShowModal(true);
  }, []);

  const fetchBills = useCallback(async (q = '', cat = '') => {
    const reqId = ++billsReqIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listBills({ q, category: cat });
      if (!mountedRef.current || reqId !== billsReqIdRef.current) return;
      setBills(res.data || []);
    } catch (err) {
      if (mountedRef.current && reqId === billsReqIdRef.current) {
        setError(err);
      }
    } finally {
      if (mountedRef.current && reqId === billsReqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    Promise.resolve().then(() => {
      if (isMounted) {
        resetPage();
        fetchBills(debouncedSearchQuery, categoryFilter);
      }
    });
    return () => {
      isMounted = false;
    };
  }, [fetchBills, resetPage, debouncedSearchQuery, categoryFilter, user?.workspaceId]);

  useEffect(() => {
    let isMounted = true;
    if (searchParams.get('action') === 'new') {
      Promise.resolve().then(() => {
        if (isMounted) handleOpenCreate();
      });
    }
    return () => {
      isMounted = false;
    };
  }, [searchParams, handleOpenCreate]);

  // Derived financial statistics
  const stats = useMemo(() => {
    let total = 0;
    let paid = 0;
    let unpaid = 0;
    for (const b of bills) {
      const sign = String(b.documentType || 'INVOICE').toUpperCase() === 'CREDIT_NOTE' ? -1 : 1;
      const amt = sign * Number(b.grandTotal || b.totalAmount || 0);
      total += amt;
      if (b.status?.toLowerCase() === 'paid') {
        paid += amt;
      } else {
        unpaid += amt;
      }
    }
    return { total, paid, unpaid };
  }, [bills]);

  const billPreview = useMemo(() => {
    const quantity = Number(formData.quantity) || 1;
    const rate = Number(formData.rate) || 0;
    const discount = Number(formData.discount) || 0;
    const taxable = Math.max(0, quantity * rate - discount);
    const isTaxable = formData.taxPreference === 'TAXABLE';
    const gst = isTaxable ? taxable * (Number(formData.gstRate) || 0) / 100 : 0;
    const cess = isTaxable ? taxable * (Number(formData.cessRate) || 0) / 100 : 0;
    const roundToTwo = (value) => Math.round(value * 100) / 100;

    return {
      taxable: roundToTwo(taxable),
      tax: roundToTwo(gst + cess),
      total: roundToTwo(taxable + (formData.isReverseCharge ? 0 : gst + cess)),
    };
  }, [
    formData.quantity,
    formData.rate,
    formData.discount,
    formData.taxPreference,
    formData.gstRate,
    formData.cessRate,
    formData.isReverseCharge,
  ]);

  const handleSave = async (e) => {
    e.preventDefault();
    if (!formData.billNumber.trim() || !formData.vendorName.trim()) {
      setModalError('Please enter both the supplier bill number and vendor name.');
      return;
    }

    setSaving(true);
    setModalError(null);

    const payload = {
      billNumber: formData.billNumber.trim(),
      documentType: formData.documentType,
      vendorName: formData.vendorName.trim(),
      vendorGstin: formData.vendorGstin.trim().toUpperCase(),
      vendorStateCode: formData.vendorStateCode.trim(),
      placeOfSupply: formData.placeOfSupply.trim(),
      billDate: formData.billDate,
      dueDate: formData.dueDate || undefined,
      category: formData.category,
      isReverseCharge: formData.isReverseCharge,
      itcEligible: formData.itcEligible,
      notes: formData.notes.trim(),
      lineItems: [
        {
          description: formData.description.trim() || 'Item',
          hsnSac: formData.hsnSac.trim(),
          quantity: Number(formData.quantity) || 1,
          unit: formData.unit,
          rate: Number(formData.rate) || 0,
          discount: Number(formData.discount) || 0,
          gstRate: Number(formData.gstRate) || 0,
          cessRate: Number(formData.cessRate) || 0,
          taxPreference: formData.taxPreference,
        },
      ],
    };

    try {
      await createBill(payload);
      setShowModal(false);
      fetchBills(searchQuery, categoryFilter);
    } catch (err) {
      setModalError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (id, newStatus) => {
    setUpdatingStatusId(id);
    try {
      await updateBill(id, { status: newStatus });
      fetchBills(searchQuery, categoryFilter);
    } catch (err) {
      setError(err);
    } finally {
      setUpdatingStatusId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTargetId) return;
    setIsDeleting(true);
    try {
      await deleteBill(deleteTargetId);
      setDeleteTargetId(null);
      fetchBills(searchQuery, categoryFilter);
    } catch (err) {
      setError(err);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <PageHeader
        title="Purchase Bills"
        actions={
          <div className="flex items-center gap-2.5 flex-wrap">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowReconcileModal(true)}
              leftIcon={<Scale className="w-3.5 h-3.5 text-indigo-600" />}
            >
              Reconcile ITC
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={handleOpenCreate}
              leftIcon={<Plus className="w-3.5 h-3.5" />}
            >
              Record Bill
            </Button>
          </div>
        }
      />

      <ErrorMessage error={error} onRetry={() => fetchBills(searchQuery, categoryFilter)} />

      {/* Financial Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <MetricCard
          title="Total Purchases & Inward Supplies"
          value={formatCurrency(stats.total)}
          subvalue={`${bills.length} bills recorded`}
          icon={ShoppingCart}
        />
        <MetricCard
          title="Paid Vendor Invoices"
          value={formatCurrency(stats.paid)}
          subvalue="Fully settled purchases"
          icon={CheckCircle2}
          badge={<Badge status="PAID">Settled</Badge>}
        />
        <MetricCard
          title="Outstanding / Due Amount"
          value={formatCurrency(stats.unpaid)}
          subvalue="Payable to suppliers"
          icon={Clock}
          badge={<Badge status={stats.unpaid > 0 ? 'OVERDUE' : 'PAID'}>Outstanding</Badge>}
        />
      </div>

      {/* Filter & Search Bar */}
      <Card className="p-3.5 bg-slate-50/60">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 flex-1 max-w-lg">
            <SearchInput
              size="sm"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              ariaLabel="Search purchase bills"
              placeholder="Search by bill #, vendor name, GSTIN..."
              className="flex-1 min-w-[200px]"
            />

            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              aria-label="Filter by bill category"
              className="h-9 px-3 text-xs rounded-lg border border-surface-border bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand-500/20 focus:border-brand-700"
            >
              <option value="">All Categories</option>
              <option value="Expense">Expense</option>
              <option value="Asset">Capital Goods (Asset)</option>
              <option value="Inventory">Raw Material / Inventory</option>
              <option value="Service">Inward Service</option>
            </select>
          </div>

          <div className="text-xs text-slate-500 font-medium">
            Showing <strong className="font-mono text-slate-700">{bills.length}</strong> purchase bills
          </div>
        </div>
      </Card>

      {/* Bills Data Table */}
      <Card className="overflow-hidden">
        {loading ? (
          <div className="py-16">
            <Loader message="Loading purchase bills..." />
          </div>
        ) : bills.length > 0 ? (
          <>
            <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50/80 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider">
                    Bill #
                  </th>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider">
                    Vendor Details
                  </th>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider">
                    Date & Due
                  </th>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider">
                    Category
                  </th>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider text-right">
                    Total Amount
                  </th>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider text-center">
                    Status
                  </th>
                  <th className="py-3 px-4 text-[11px] font-semibold uppercase tracking-wider text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {paginatedBills.map((b) => (
                  <tr key={b._id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="py-3 px-4 font-mono font-semibold text-slate-900">
                      {b.billNumber}
                      {b.documentType && b.documentType !== 'INVOICE' && (
                        <div className="mt-1">
                          <Badge variant="neutral" size="xs">
                            {b.documentType.replace('_', ' ')}
                          </Badge>
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <div className="font-semibold text-slate-900">{b.vendorName}</div>
                      {b.vendorGstin ? (
                        <div className="font-mono text-[10px] text-slate-400 mt-0.5">
                          GSTIN: {b.vendorGstin}
                        </div>
                      ) : (
                        <div className="text-[10px] text-slate-400">Unregistered Vendor</div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-500">
                      <div>{formatDate(b.billDate)}</div>
                      {b.dueDate && (
                        <div className="text-[10px] text-amber-700 font-mono">
                          Due: {formatDate(b.dueDate)}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <Badge variant="neutral" size="xs">
                        {b.category || 'Expense'}
                      </Badge>
                    </td>
                    <td className="py-3 px-4 font-mono font-semibold text-right tabular-nums text-slate-900">
                      {formatCurrency(
                        (String(b.documentType || 'INVOICE').toUpperCase() === 'CREDIT_NOTE' ? -1 : 1) *
                        Number(b.grandTotal || b.totalAmount || 0)
                      )}
                    </td>
                    <td className="py-3 px-4 text-center">
                      <select
                        value={b.status || 'Draft'}
                        onChange={(e) => handleStatusChange(b._id, e.target.value)}
                        disabled={updatingStatusId === b._id}
                        aria-label={`Payment status for bill ${b.billNumber}`}
                        className={`text-xs px-2 py-0.5 rounded-md border font-medium focus:outline-none cursor-pointer disabled:opacity-50 ${
                          b.status?.toLowerCase() === 'paid'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-amber-50 text-amber-700 border-amber-200'
                        }`}
                      >
                        <option value="Draft">Draft</option>
                        <option value="Pending">Pending / Unpaid</option>
                        <option value="Paid">Paid</option>
                      </select>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => setDeleteTargetId(b._id)}
                        className="p-1 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition cursor-pointer"
                        title="Delete Bill"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <TablePagination
            currentPage={currentPage}
            totalPages={totalPages}
            totalItems={totalBillsCount}
            pageSize={pageSize}
            onPrev={prevPage}
            onNext={nextPage}
            hasPrevPage={hasPrevPage}
            hasNextPage={hasNextPage}
            itemLabel="bills"
          />
          </>
        ) : (
          <div className="py-16 text-center text-slate-400">
            <ShoppingCart className="w-10 h-10 mx-auto mb-2 text-slate-300" />
            <h4 className="text-sm font-semibold text-slate-700">No purchase bills recorded</h4>
            <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
              Record supplier bills to auto-calculate input tax credit and reconcile against GSTR-2B.
            </p>
            <Button
              variant="primary"
              size="sm"
              onClick={handleOpenCreate}
              className="mt-4"
              leftIcon={<Plus className="w-3.5 h-3.5" />}
            >
              Record First Bill
            </Button>
          </div>
        )}
      </Card>

      {/* Record Bill Modal */}
      <Modal
        isOpen={showModal}
        onClose={() => setShowModal(false)}
        title="Record Purchase Bill"
        subtitle="Enter supplier invoice details and review the tax estimate before saving."
        size="xl"
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowModal(false)}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="record-bill-form"
              variant="primary"
              size="sm"
              isLoading={saving}
              leftIcon={<Save className="w-3.5 h-3.5" />}
            >
              Save Purchase Bill
            </Button>
          </>
        }
      >
        <form id="record-bill-form" onSubmit={handleSave} className="space-y-4 sm:space-y-5">
          <ErrorMessage error={modalError} onRetry={() => setModalError(null)} />
          <section className="rounded-2xl border border-slate-200 bg-gradient-to-br from-brand-50/70 via-white to-white p-4 sm:p-5">
            <div className="mb-4 flex items-start gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-100 text-brand-800">
                <ReceiptText className="h-5 w-5" />
              </span>
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Supplier & bill details</h3>
                <p className="mt-0.5 text-xs text-slate-500">Enter the details exactly as shown on the supplier invoice.</p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <Input
                label="Bill number"
                value={formData.billNumber}
                onChange={(e) => setFormData({ ...formData, billNumber: e.target.value })}
                placeholder="e.g. BILL-2026-091"
                required
                className="font-mono uppercase"
                containerClassName="lg:col-span-2"
              />
              <Input
                label="Vendor name"
                value={formData.vendorName}
                onChange={(e) => setFormData({ ...formData, vendorName: e.target.value })}
                placeholder="e.g. Reliance Corporate IT Ltd"
                required
                containerClassName="lg:col-span-2"
              />
              <Select
                label="Document type"
                value={formData.documentType}
                onChange={(e) => setFormData({ ...formData, documentType: e.target.value })}
                containerClassName="lg:col-span-2"
              >
                <option value="INVOICE">Purchase invoice</option>
                <option value="CREDIT_NOTE">Supplier credit note</option>
                <option value="DEBIT_NOTE">Supplier debit note</option>
              </Select>
              <Select
                label="Purchase category"
                value={formData.category}
                onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                containerClassName="lg:col-span-2"
              >
                <option value="Expense">Operational expense</option>
                <option value="Asset">Capital goods / assets</option>
                <option value="Inventory">Raw material / inventory</option>
                <option value="Service">Inward services</option>
              </Select>
            </div>

            <div className="mt-5 border-t border-slate-200/80 pt-4">
              <div className="mb-3 flex items-center gap-2">
                <Building2 className="h-4 w-4 text-slate-500" />
                <h4 className="text-xs font-semibold text-slate-700">Supplier tax details</h4>
              </div>
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-6">
                <Input
                  label="Vendor GSTIN"
                  value={formData.vendorGstin}
                  onChange={(e) => setFormData({ ...formData, vendorGstin: e.target.value.toUpperCase() })}
                  placeholder="15-character GSTIN"
                  maxLength={15}
                  className="font-mono uppercase"
                  helperText="Leave blank for an unregistered vendor."
                  containerClassName="lg:col-span-2"
                />
                <Input
                  label="Vendor state"
                  value={formData.vendorStateCode}
                  onChange={(e) => setFormData({ ...formData, vendorStateCode: e.target.value })}
                  placeholder="e.g. 06 or Haryana"
                  helperText="Needed when GSTIN is unavailable."
                  containerClassName="lg:col-span-2"
                />
                <Input
                  label="Place of supply"
                  value={formData.placeOfSupply}
                  onChange={(e) => setFormData({ ...formData, placeOfSupply: e.target.value })}
                  placeholder="e.g. 06 or Haryana"
                  helperText="Defaults to your GST registration state."
                  containerClassName="lg:col-span-2"
                />
              </div>
              <div className="mt-3.5 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Input
                  label="Bill date"
                  type="date"
                  value={formData.billDate}
                  onChange={(e) => setFormData({ ...formData, billDate: e.target.value })}
                  required
                />
                <Input
                  label="Payment due date"
                  type="date"
                  value={formData.dueDate}
                  onChange={(e) => setFormData({ ...formData, dueDate: e.target.value })}
                />
              </div>
            </div>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
            <div className="mb-4 flex items-start gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
                <Package2 className="h-5 w-5" />
              </span>
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Item & tax breakdown</h3>
                <p className="mt-0.5 text-xs text-slate-500">Add the line-item values and tax rates from the bill.</p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Input
                label="Item / expense description"
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                placeholder="e.g. Raw material purchase"
              />
              <Input
                label="HSN / SAC code"
                value={formData.hsnSac}
                onChange={(e) => setFormData({ ...formData, hsnSac: e.target.value })}
                placeholder="e.g. 7208"
              />
            </div>

            <div className="mt-3.5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              <Input
                label="Quantity"
                type="number"
                min="0.01"
                step="any"
                value={formData.quantity}
                onChange={(e) => setFormData({ ...formData, quantity: e.target.value })}
                className="font-mono"
              />
              <Select
                label="Unit"
                value={formData.unit}
                onChange={(e) => setFormData({ ...formData, unit: e.target.value })}
                className="font-mono"
              >
                <option value="PCS">Pieces (PCS)</option>
                <option value="NOS">Numbers (NOS)</option>
                <option value="KGS">Kilograms (KGS)</option>
                <option value="LTR">Litres (LTR)</option>
                <option value="MTR">Metres (MTR)</option>
                <option value="HRS">Hours (HRS)</option>
                <option value="SET">Sets (SET)</option>
              </Select>
              <Input
                label="Rate per unit (₹)"
                type="number"
                min="0"
                step="0.01"
                value={formData.rate}
                onChange={(e) => setFormData({ ...formData, rate: e.target.value })}
                className="font-mono"
              />
              <Input
                label="Discount (₹)"
                type="number"
                min="0"
                step="0.01"
                value={formData.discount}
                onChange={(e) => setFormData({ ...formData, discount: e.target.value })}
                className="font-mono"
              />
              <Select
                label="GST rate"
                value={formData.gstRate}
                onChange={(e) => setFormData({ ...formData, gstRate: Number(e.target.value) })}
              >
                <option value={0}>0% / No GST</option>
                <option value={0.25}>0.25%</option>
                <option value={3}>3%</option>
                <option value={5}>5%</option>
                <option value={12}>12%</option>
                <option value={18}>18%</option>
                <option value={28}>28%</option>
              </Select>
              <Input
                label="Cess rate (%)"
                type="number"
                min="0"
                step="0.01"
                value={formData.cessRate}
                onChange={(e) => setFormData({ ...formData, cessRate: e.target.value })}
                className="font-mono"
              />
            </div>
          </section>

          <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4">
              <div className="mb-3 flex items-center gap-2">
                <Calculator className="h-4 w-4 text-slate-500" />
                <h3 className="text-xs font-semibold text-slate-800">Tax treatment</h3>
              </div>
              <Select
                label="Supply type"
                value={formData.taxPreference}
                onChange={(e) => setFormData({ ...formData, taxPreference: e.target.value })}
              >
                <option value="TAXABLE">Taxable</option>
                <option value="NIL">Nil-rated</option>
                <option value="EXEMPT">Exempt</option>
                <option value="NON_GST">Non-GST</option>
              </Select>
              <p className="mt-2 text-[11px] leading-5 text-slate-500">
                Select the treatment shown on the supplier invoice.
              </p>
            </div>

            <div className="space-y-2.5">
              <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors ${
                formData.isReverseCharge ? 'border-amber-300 bg-amber-50/70' : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}>
                <input
                  type="checkbox"
                  checked={formData.isReverseCharge}
                  onChange={(e) => setFormData({ ...formData, isReverseCharge: e.target.checked })}
                  className="mt-0.5 h-4 w-4 accent-amber-600"
                />
                <span>
                  <span className="block text-xs font-semibold text-slate-800">Reverse charge (RCM)</span>
                  <span className="mt-0.5 block text-[11px] leading-4 text-slate-500">
                    Supplier payable excludes RCM tax; your tax liability is calculated separately.
                  </span>
                </span>
              </label>
              <label className={`flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition-colors ${
                formData.itcEligible ? 'border-emerald-300 bg-emerald-50/60' : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}>
                <input
                  type="checkbox"
                  checked={formData.itcEligible}
                  onChange={(e) => setFormData({ ...formData, itcEligible: e.target.checked })}
                  className="mt-0.5 h-4 w-4 accent-emerald-600"
                />
                <span>
                  <span className="block text-xs font-semibold text-slate-800">ITC eligible</span>
                  <span className="mt-0.5 block text-[11px] leading-4 text-slate-500">
                    Confirm eligibility against GST rules and your GSTR-2B.
                  </span>
                </span>
              </label>
            </div>
          </section>

          <section className="rounded-2xl border border-brand-200 bg-gradient-to-r from-brand-50 to-white p-4 sm:p-5">
            <div className="flex items-center gap-2">
              <Calculator className="h-4 w-4 text-brand-700" />
              <h3 className="text-xs font-semibold text-brand-900">Bill summary</h3>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
              <div>
                <p className="text-slate-500">Taxable value</p>
                <p className="mt-1 font-mono font-semibold text-slate-800">{formatCurrency(billPreview.taxable)}</p>
              </div>
              <div>
                <p className="text-slate-500">{formData.isReverseCharge ? 'RCM tax (separate)' : 'Estimated tax'}</p>
                <p className="mt-1 font-mono font-semibold text-slate-800">{formatCurrency(billPreview.tax)}</p>
              </div>
              <div className="col-span-2 border-t border-brand-200/70 pt-3 sm:col-span-1 sm:border-l sm:border-t-0 sm:pl-4 sm:pt-0">
                <p className="text-slate-500">Estimated supplier payable</p>
                <p className="mt-1 font-mono text-lg font-bold text-brand-900">{formatCurrency(billPreview.total)}</p>
              </div>
            </div>
          </section>
        </form>
      </Modal>

      {/* ITC Reconciliation Modal (lazy-loaded) */}
      {showReconcileModal && (
        <Suspense fallback={null}>
          <ItcReconciliationModal
            isOpen={showReconcileModal}
            onClose={() => setShowReconcileModal(false)}
          />
        </Suspense>
      )}

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        isOpen={Boolean(deleteTargetId)}
        title="Delete Purchase Bill"
        message="Are you sure you want to delete this bill? This action cannot be undone."
        confirmLabel="Delete Bill"
        cancelLabel="Cancel"
        isDestructive={true}
        isLoading={isDeleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTargetId(null)}
      />
    </div>
  );
}
