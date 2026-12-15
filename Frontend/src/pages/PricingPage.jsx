import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Sparkles,
  Check,
  ShieldCheck,
  CreditCard,
  Lock,
  CheckCircle2,
  X,
  Zap,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  getSubscriptionPlans,
  createSubscriptionOrder,
  verifySubscriptionPayment,
} from '../api/subscription.api';
import Loader from '../components/common/Loader';
import ErrorMessage from '../components/ErrorMessage';
import {
  Card,
  CardContent,
  Button,
  Badge,
  Modal,
  Input,
  SegmentedControl,
} from '../components/ui';

const PAYMENT_METHOD_OPTIONS = [
  {
    value: 'UPI',
    label: 'UPI Instant',
    description: 'GPay, PhonePe, Paytm or BHIM',
  },
  {
    value: 'CARD',
    label: 'Credit / Debit Card',
    description: 'Visa, Mastercard or RuPay',
  },
  {
    value: 'NETBANKING',
    label: 'Net Banking',
    description: 'Corporate & retail Indian banks',
    activeTone: 'teal',
  },
];

export default function PricingPage() {
  const { user, checkAuth } = useAuth();
  const [loading, setLoading] = useState(true);
  const [plans, setPlans] = useState([]);
  const [currentSub, setCurrentSub] = useState(null);
  const [workspace, setWorkspace] = useState(null);
  const [billingCycle, setBillingCycle] = useState('MONTHLY');
  const [error, setError] = useState(null);
  const [successMsg, setSuccessMsg] = useState(null);

  // Modal checkout state
  const [selectedPlan, setSelectedPlan] = useState(null);
  const [processing, setProcessing] = useState(false);
  const [modalError, setModalError] = useState(null);
  const [paymentMethod, setPaymentMethod] = useState('UPI');
  const [upiId, setUpiId] = useState('');

  const loadPlans = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getSubscriptionPlans();
      if (res.success) {
        setPlans(res.plans || []);
        setCurrentSub(res.currentSubscription);
        setWorkspace(res.workspace);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) loadPlans();
    });
    return () => {
      cancelled = true;
    };
  }, [loadPlans]);

  const handleOpenCheckout = (plan) => {
    if (!plan) return;
    setSelectedPlan(plan);
    setSuccessMsg(null);
    setModalError(null);
  };

  const loadRazorpayScript = () => {
    return new Promise((resolve) => {
      if (window.Razorpay) {
        resolve(true);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.async = true;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  const handleConfirmPayment = async (forceSandbox = false) => {
    if (!selectedPlan || processing) return;

    if (!forceSandbox && paymentMethod === 'UPI' && upiId.trim() && !/^[a-zA-Z0-9.\-_]{2,}@[a-zA-Z]{2,}$/.test(upiId.trim())) {
      setModalError('Please enter a valid UPI ID / VPA (for example, name@okhdfcbank), or leave it blank to pick in Razorpay.');
      return;
    }

    setProcessing(true);
    setModalError(null);

    try {
      const orderRes = await createSubscriptionOrder(selectedPlan.id, billingCycle);
      const order = orderRes?.order;
      const orderId = order?.orderId;
      const key = order?.key;

      if (!forceSandbox && order?.isLive && key && !key.includes('xxxx') && typeof window !== 'undefined') {
        const loaded = await loadRazorpayScript();
        if (loaded && window.Razorpay) {
          const options = {
            key,
            amount: order.amount * 100,
            currency: order.currency || 'INR',
            name: 'CandidTax GST SaaS',
            description: `${selectedPlan.name} Subscription (${billingCycle})`,
            order_id: orderId,
            prefill: {
              name: user?.name || '',
              email: user?.email || '',
              contact: user?.mobile || '',
            },
            theme: { color: '#1e3a8a' },
            handler: async (response) => {
              try {
                const verifyRes = await verifySubscriptionPayment({
                  planId: selectedPlan.id,
                  billingCycle,
                  orderId: response.razorpay_order_id || orderId,
                  paymentId: response.razorpay_payment_id,
                  signature: response.razorpay_signature,
                  paymentMethod,
                });
                if (verifyRes.success) {
                  setSuccessMsg(verifyRes.message || `Upgraded to ${selectedPlan.name} successfully!`);
                  setSelectedPlan(null);
                  await Promise.all([
                    loadPlans(),
                    checkAuth({ silent: true }).catch(() => {}),
                  ]);
                }
              } catch (err) {
                setModalError(err);
              } finally {
                setProcessing(false);
              }
            },
            modal: {
              ondismiss: () => {
                setProcessing(false);
              },
            },
          };

          const rzp = new window.Razorpay(options);
          rzp.open();
          return;
        }
      }

      // Sandbox / instant verification flow
      const verifyRes = await verifySubscriptionPayment({
        planId: selectedPlan.id,
        billingCycle,
        orderId,
        paymentId: `PAY_RZP_${Date.now()}`,
        paymentMethod,
      });

      if (verifyRes.success) {
        setSuccessMsg(verifyRes.message || `Upgraded to ${selectedPlan.name} successfully!`);
        setSelectedPlan(null);
        await Promise.all([
          loadPlans(),
          checkAuth({ silent: true }).catch(() => {}),
        ]);
      }
      setProcessing(false);
    } catch (err) {
      setModalError(err);
      setProcessing(false);
    }
  };

  const checkoutSummary = useMemo(() => {
    if (!selectedPlan) return null;
    const grossTotal =
      billingCycle === 'YEARLY'
        ? selectedPlan.yearlyPrice
        : selectedPlan.monthlyPrice;
    const taxableBase = Math.round(grossTotal / 1.18);
    const gstIncluded = Math.max(0, grossTotal - taxableBase);
    return { grossTotal, taxableBase, gstIncluded };
  }, [selectedPlan, billingCycle]);

  const currentPlanId = currentSub?.plan || 'FREE';
  const validUntilDate = currentSub?.validUntil
    ? new Date(currentSub.validUntil).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : 'N/A';

  const upgradeCandidate = plans.find((p) => p.id === 'PRO') || plans.find((p) => p.id !== currentPlanId);

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Page Hero Header */}
      <div className="text-center pt-2 pb-1 space-y-3">
        <Badge variant="accent" size="md">
          <Sparkles className="w-3.5 h-3.5 mr-1 inline" />
          Plans &amp; Pricing
        </Badge>
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 mb-0">
          Transparent, Scalable GST Compliance Plans
        </h1>
        <p className="text-xs sm:text-sm text-slate-600 max-w-2xl mx-auto mb-0 leading-relaxed">
          Equip your practice and business with real-time GST portal filing, e-invoicing, automated ITC reconciliation, and multi-workspace tenancy.
        </p>

        {/* Billing Cycle Segmented Control */}
        <div className="pt-2 flex justify-center">
          <SegmentedControl
            ariaLabel="Select billing cycle"
            size="md"
            value={billingCycle}
            onChange={setBillingCycle}
            options={[
              { value: 'MONTHLY', label: 'Monthly Billing' },
              { value: 'YEARLY', label: 'Annual Billing', badge: 'Save 17%' },
            ]}
          />
        </div>
      </div>

      {/* Success Banner */}
      {successMsg && (
        <div role="status" className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-semibold">{successMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMsg(null)}
            aria-label="Dismiss notification"
            className="p-1 rounded-md text-emerald-700 hover:bg-emerald-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <ErrorMessage error={error} onRetry={loadPlans} />

      {/* Active Subscription Banner */}
      {currentSub && (
        <Card className="p-4 bg-slate-50/70">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-brand-50 border border-brand-200 text-brand-800 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div className="text-xs space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-semibold text-slate-700">Current Active Plan:</span>
                  <Badge status={currentPlanId} size="xs" className="font-mono">
                    {currentPlanId}
                  </Badge>
                  <Badge status={currentSub.status || 'ACTIVE'} size="xs">
                    {currentSub.status || 'ACTIVE'}
                  </Badge>
                </div>
                <p className="text-slate-600 mb-0">
                  Valid Until: <strong className="text-slate-900">{validUntilDate}</strong> • Workspace:{' '}
                  <strong>{workspace?.name || 'My Organization'}</strong> ({workspace?.gstin || 'GSTIN Unlinked'})
                </p>
              </div>
            </div>
            {currentPlanId !== 'ENTERPRISE' && upgradeCandidate && (
              <Button
                variant="accent"
                size="sm"
                onClick={() => handleOpenCheckout(upgradeCandidate)}
                leftIcon={<Zap className="w-3.5 h-3.5" />}
                className="shrink-0"
              >
                Upgrade Plan
              </Button>
            )}
          </div>
        </Card>
      )}

      {loading ? (
        <div className="py-10">
          <Loader message="Loading subscription plans and pricing..." />
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch">
          {plans.map((plan) => {
            const isCurrent = currentPlanId === plan.id;
            const price =
              billingCycle === 'YEARLY' ? Math.round(plan.yearlyPrice / 12) : plan.monthlyPrice;
            const totalPrice =
              billingCycle === 'YEARLY' ? plan.yearlyPrice : plan.monthlyPrice;

            return (
              <Card
                key={plan.id}
                className={`relative flex flex-col p-4 sm:p-5 transition-shadow ${
                  plan.popular
                    ? 'border-2 border-brand-700 shadow-card-hover ring-1 ring-brand-600/15'
                    : 'border-slate-200'
                }`}
              >
                {plan.popular && plan.badge && (
                  <div className="mb-3">
                    <Badge variant="navy" size="xs">
                      {plan.badge}
                    </Badge>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <h2 className="text-base font-bold text-slate-900 mb-0">{plan.name}</h2>
                  {!plan.popular && plan.badge && (
                    <Badge variant="neutral" size="xs">
                      {plan.badge}
                    </Badge>
                  )}
                </div>

                <p className="text-xs text-slate-600 mb-4 min-h-[34px] leading-relaxed">
                  {plan.description}
                </p>

                <div className="pb-4 mb-4 border-b border-slate-100">
                  <div className="flex items-baseline gap-1">
                    <span className="text-lg font-bold text-slate-500">₹</span>
                    <span className="text-3xl font-extrabold text-slate-900 font-mono tabular-nums">
                      {price.toLocaleString('en-IN')}
                    </span>
                    <span className="text-xs text-slate-500">/ month</span>
                  </div>
                  {billingCycle === 'YEARLY' && plan.yearlyPrice > 0 && (
                    <div className="text-xs font-semibold text-accent-700 mt-1">
                      Billed ₹{totalPrice.toLocaleString('en-IN')} annually
                    </div>
                  )}
                  {plan.id === 'FREE' && (
                    <div className="text-xs text-slate-500 mt-1">Free forever for evaluation</div>
                  )}
                </div>

                <div className="flex-1 mb-6">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
                    What&apos;s Included
                  </div>
                  <ul className="space-y-2 pl-0 mb-0 list-none">
                    {plan.features.map((feat, idx) => (
                      <li key={idx} className="flex items-start gap-2 text-xs text-slate-700">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                        <span>{feat}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <Button
                  variant={isCurrent ? 'secondary' : plan.popular ? 'primary' : 'outline'}
                  size="md"
                  disabled={isCurrent}
                  onClick={() => handleOpenCheckout(plan)}
                  className="w-full"
                >
                  {isCurrent ? 'Current Plan' : plan.id === 'FREE' ? 'Get Started' : 'Subscribe Now'}
                </Button>
              </Card>
            );
          })}
        </div>
      )}

      {/* FAQ Section */}
      <Card className="p-4 sm:p-5 bg-slate-50/70">
        <h2 className="text-base font-bold text-slate-900 text-center mb-4">
          Frequently Asked Questions
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {[
            {
              q: 'How does GST billing work for my subscription?',
              a: 'All subscriptions are billed in INR under Indian GST rules. Provide your GSTIN to receive an 18% GST tax invoice eligible for Input Tax Credit.',
            },
            {
              q: 'Can I switch plans or cancel anytime?',
              a: 'Yes. You can upgrade plans at any time with automatic proration or cancel auto-renewal without penalty.',
            },
            {
              q: 'Is E-Invoicing (IRN) supported?',
              a: 'Pro plans include 500 IRNs and E-Way bills per month through our NIC gateway adapter; Enterprise supports unlimited high-throughput issuance.',
            },
            {
              q: 'What happens when a trial expires?',
              a: 'Your workspace invoices and return history remain completely safe. Upgrade whenever you are ready to resume live portal submissions.',
            },
          ].map((item) => (
            <Card key={item.q} className="p-4">
              <CardContent className="p-0 space-y-1">
                <h3 className="text-xs font-bold text-slate-900 mb-0">{item.q}</h3>
                <p className="text-xs text-slate-600 leading-relaxed mb-0">{item.a}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </Card>

      {/* Accessible Checkout Modal */}
      <Modal
        isOpen={Boolean(selectedPlan)}
        onClose={() => !processing && setSelectedPlan(null)}
        title={selectedPlan ? `Subscribe to ${selectedPlan.name}` : 'Checkout'}
        subtitle={`Billing Cycle: ${billingCycle} • Secure INR Checkout`}
        size="md"
        closeOnEsc={!processing}
        closeOnBackdrop={!processing}
        footer={
          <div className="w-full flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setSelectedPlan(null)}
              disabled={processing}
            >
              Cancel
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              {import.meta.env.DEV && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleConfirmPayment(true)}
                  disabled={processing}
                  leftIcon={<Zap className="w-3.5 h-3.5 text-amber-600" />}
                >
                  Test Sandbox Pay
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                onClick={() => handleConfirmPayment(false)}
                isLoading={processing}
                leftIcon={<CreditCard className="w-3.5 h-3.5" />}
              >
                {processing ? 'Processing...' : 'Pay with Razorpay'}
              </Button>
            </div>
          </div>
        }
      >
        {selectedPlan && (
          <div className="space-y-4">
            <ErrorMessage error={modalError} onRetry={() => setModalError(null)} />

            {/* Plan Cost Breakdown */}
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-900">{selectedPlan.name}</span>
                <Badge variant="navy" size="xs" className="font-mono">
                  {billingCycle}
                </Badge>
              </div>
              {checkoutSummary && (
                <>
                  <div className="flex justify-between text-slate-600">
                    <span>Taxable Value (Excl. GST)</span>
                    <span className="font-mono tabular-nums">₹{checkoutSummary.taxableBase.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between text-slate-600">
                    <span>Included GST (18% ITC Eligible)</span>
                    <span className="font-mono tabular-nums">₹{checkoutSummary.gstIncluded.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between items-center font-bold text-slate-900 pt-2 border-t border-slate-200">
                    <span>Total Payable (Incl. GST)</span>
                    <span className="text-base text-emerald-700 font-mono tabular-nums">
                      ₹{checkoutSummary.grossTotal.toLocaleString('en-IN')}
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* Payment Method Radio Cards */}
            <div>
              <span className="block text-xs font-semibold text-slate-700 mb-2">
                Select Payment Method
              </span>
              <SegmentedControl
                variant="cards"
                ariaLabel="Select payment method"
                value={paymentMethod}
                onChange={setPaymentMethod}
                options={PAYMENT_METHOD_OPTIONS}
              />
            </div>

            {paymentMethod === 'UPI' && (
              <Input
                id="checkout-upi-id"
                label="UPI ID / VPA (Optional)"
                placeholder="e.g. business@okhdfcbank"
                value={upiId}
                onChange={(e) => setUpiId(e.target.value)}
                helperText="You can also choose any UPI app inside Razorpay Checkout."
              />
            )}

            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span>256-bit encrypted checkout via Razorpay Payment Gateway.</span>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
