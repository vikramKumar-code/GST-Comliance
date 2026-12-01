const crypto = require('node:crypto');
const Workspace = require('../models/Workspace');
const User = require('../models/User');
const Payment = require('../models/Payment');
const BankSettlement = require('../models/BankSettlement');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');
const { resolveWorkspaceId } = require('../utils/workspaceHelper');
const {
  PLANS_CATALOG,
  getPlanById,
  getPlanPrice,
  getWorkspaceLimitsForPlan
} = require('../config/plans');
const {
  createRazorpayOrder,
  verifyPaymentSignature,
  verifyWebhookSignature,
  calculateSettlement,
  getRuntimeCredentials,
  getRazorpayKey
} = require('../utils/razorpay');

const COMPANY_BANK_NAME = process.env.COMPANY_BANK_NAME || 'HDFC Bank Ltd';
const COMPANY_BANK_ACCOUNT_MASKED = process.env.COMPANY_BANK_ACCOUNT_MASKED || 'Current A/C Ending in **8492';

function normalizeBillingCycle(raw) {
  return String(raw || 'MONTHLY').trim().toUpperCase() === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
}

function normalizePaymentMethod(raw) {
  const clean = String(raw || 'UPI').trim().toUpperCase();
  if (clean === 'NET_BANKING' || clean === 'NB') return 'NETBANKING';
  return ['UPI', 'CARD', 'NETBANKING', 'WALLET'].includes(clean) ? clean : 'UPI';
}

/**
 * Shared idempotent subscription activation & ledger persistence used by both
 * interactive /verify and asynchronous Razorpay webhook events.
 */
async function activateSubscriptionAndRecordPayment({
  workspaceId,
  plan,
  billingCycle,
  orderId,
  paymentId,
  signature = null,
  paymentMethod = 'UPI',
  userId = null,
  userEmail = null,
  userName = null,
  ipAddress = '',
  userAgent = '',
  source = 'VERIFY_API'
}) {
  const existingSuccess = await Payment.findOne({
    $or: [{ razorpayPaymentId: paymentId }, { gatewayPaymentId: paymentId }],
    status: 'SUCCESS'
  }).lean();

  if (existingSuccess) {
    return {
      alreadyProcessed: true,
      subscription: existingSuccess.metadata?.subscriptionSnapshot || null,
      payment: existingSuccess,
      settlement: existingSuccess.bankSettlement || null
    };
  }

  const ws = await Workspace.findById(workspaceId);
  if (!ws) throw ApiError.notFound('Workspace not found.');

  const daysToAdd = billingCycle === 'YEARLY' ? 365 : 30;
  const now = new Date();
  const currentValidUntil = ws.subscription?.validUntil ? new Date(ws.subscription.validUntil) : null;
  const baseDate = currentValidUntil && currentValidUntil > now && ws.subscription?.plan === plan.id && ws.subscription?.status === 'ACTIVE'
    ? currentValidUntil
    : now;
  const validUntil = new Date(baseDate.getTime() + daysToAdd * 24 * 60 * 60 * 1000);
  const amount = getPlanPrice(plan.id, billingCycle);
  const updatedLimits = getWorkspaceLimitsForPlan(plan.id);

  const updatedWs = await Workspace.findByIdAndUpdate(
    workspaceId,
    {
      $set: {
        'subscription.plan': plan.id,
        'subscription.status': 'ACTIVE',
        'subscription.billingCycle': billingCycle,
        'subscription.validUntil': validUntil,
        'subscription.paymentId': paymentId,
        'subscription.orderId': orderId,
        'subscription.pendingOrder': {
          orderId: '',
          planId: '',
          billingCycle: '',
          amount: 0,
          createdAt: null
        },
        limits: updatedLimits
      }
    },
    { returnDocument: 'after' }
  ).lean();

  const userDoc = userId ? await User.findById(userId).lean().catch(() => null) : null;
  const resolvedEmail = userEmail || userDoc?.email || 'user@candidtax.com';
  const resolvedName = userName || userDoc?.name || 'Verified Taxpayer';

  const settlement = calculateSettlement(amount);
  const { hasValidSecret, hasValidWebhookSecret } = getRuntimeCredentials();
  const awaitRealWebhookSettlement = hasValidSecret && hasValidWebhookSecret;
  const receiptNumber = `INV-CT-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;

  let settlementStatus = 'PENDING_SETTLEMENT';
  let bankSettlementData = {
    bankAccount: COMPANY_BANK_ACCOUNT_MASKED,
    grossAmount: settlement.grossAmount,
    gatewayFee: settlement.gatewayFee,
    gatewayTax: settlement.tax,
    netWithdrawnToBank: settlement.netWithdrawnToBank,
    settledAt: null
  };

  if (!awaitRealWebhookSettlement) {
    const settlementId = `setl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const utr = `UTR_RZP_${Date.now()}`;
    settlementStatus = 'SETTLED_TO_BANK';
    bankSettlementData = {
      settlementId,
      utr,
      bankAccount: COMPANY_BANK_ACCOUNT_MASKED,
      grossAmount: settlement.grossAmount,
      gatewayFee: settlement.gatewayFee,
      gatewayTax: settlement.tax,
      netWithdrawnToBank: settlement.netWithdrawnToBank,
      settledAt: new Date()
    };

    await BankSettlement.create({
      workspaceId: ws._id,
      settlementId,
      utr,
      bankName: COMPANY_BANK_NAME,
      accountMasked: COMPANY_BANK_ACCOUNT_MASKED,
      grossAmount: settlement.grossAmount,
      gatewayFees: settlement.gatewayFee,
      taxOnFees: settlement.tax,
      netAmount: settlement.netWithdrawnToBank,
      status: 'SETTLED',
      settledAt: new Date(),
      transactionCount: 1,
      notes: `Subscription payment for ${plan.name} (${billingCycle}) by ${resolvedName} (${resolvedEmail})`
    }).catch((err) => logger.warn('[BankSettlement] Log warning:', { error: err.message }));
  }

  let paymentRecord;
  try {
    paymentRecord = await Payment.create({
      userId: userId || userDoc?._id || ws.ownerUserId || null,
      userEmail: resolvedEmail,
      userName: resolvedName,
      workspaceId: ws._id,
      workspaceName: ws.name,
      gstin: ws.gstin || '',
      planId: plan.id,
      planName: plan.name,
      billingCycle,
      amount,
      currency: 'INR',
      gatewayProvider: 'RAZORPAY',
      gatewayOrderId: orderId,
      gatewayPaymentId: paymentId,
      gatewaySignature: signature || null,
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signature || null,
      paymentMethod: normalizePaymentMethod(paymentMethod),
      status: 'SUCCESS',
      receiptNumber,
      settlementStatus,
      bankSettlement: bankSettlementData,
      metadata: {
        ipAddress,
        userAgent,
        source,
        subscriptionSnapshot: updatedWs.subscription
      }
    });
  } catch (createErr) {
    if (createErr?.code === 11000) {
      const concurrent = await Payment.findOne({
        $or: [{ razorpayPaymentId: paymentId }, { gatewayPaymentId: paymentId }]
      }).lean();
      if (concurrent) {
        return {
          alreadyProcessed: true,
          subscription: concurrent.metadata?.subscriptionSnapshot || updatedWs.subscription,
          payment: concurrent,
          settlement: concurrent.bankSettlement || settlement
        };
      }
    }
    throw createErr;
  }

  await AuditLog.create({
    workspaceId: ws._id,
    userId: userId || null,
    userName: resolvedName,
    userEmail: resolvedEmail,
    gstin: updatedWs?.gstin || 'UNKNOWN',
    action: 'SUBSCRIPTION_UPGRADED',
    status: 'SUCCESS',
    details: `Purchased ${plan.name} (${billingCycle}) for ₹${amount} via ${source}. Receipt: ${receiptNumber}`,
    metadata: {
      amount,
      planId: plan.id,
      billingCycle,
      paymentId,
      orderId,
      settlementStatus,
      source
    }
  }).catch(() => {});

  return {
    alreadyProcessed: false,
    subscription: updatedWs.subscription,
    payment: paymentRecord,
    settlement
  };
}

exports.getPlans = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    let activeSub = null;
    let workspaceName = '';
    let gstin = '';

    if (workspaceId) {
      const ws = await Workspace.findById(workspaceId).lean();
      if (ws) {
        activeSub = ws.subscription || {
          plan: 'FREE',
          status: 'TRIAL',
          billingCycle: 'MONTHLY',
          validUntil: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)
        };
        workspaceName = ws.name;
        gstin = ws.gstin;
      }
    }

    let pastPayments = [];
    if (workspaceId) {
      pastPayments = await Payment.find({ workspaceId })
        .sort({ createdAt: -1 })
        .limit(10)
        .lean()
        .catch(() => []);
    }

    res.status(200).json({
      success: true,
      plans: PLANS_CATALOG,
      currentSubscription: activeSub,
      workspace: { id: workspaceId, name: workspaceName, gstin },
      pastPayments,
      razorpayKey: getRazorpayKey()
    });
  } catch (error) {
    next(error);
  }
};

exports.createOrder = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const { planId, billingCycle: rawCycle = 'MONTHLY' } = req.body;
    const plan = getPlanById(planId);
    if (!plan || plan.id === 'FREE') {
      throw ApiError.validationError('Please select a valid paid plan (PRO or ENTERPRISE).');
    }

    const billingCycle = normalizeBillingCycle(rawCycle);
    const amount = getPlanPrice(plan.id, billingCycle);
    const receipt = `rcpt_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`;

    const rzpOrder = await createRazorpayOrder({
      amount,
      currency: 'INR',
      receipt,
      notes: { workspaceId: workspaceId.toString(), planId: plan.id, billingCycle }
    });

    await Workspace.findByIdAndUpdate(workspaceId, {
      $set: {
        'subscription.orderId': rzpOrder.orderId,
        'subscription.pendingOrder': {
          orderId: rzpOrder.orderId,
          planId: plan.id,
          billingCycle,
          amount,
          createdAt: new Date()
        }
      }
    });

    res.status(200).json({
      success: true,
      order: {
        orderId: rzpOrder.orderId,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency,
        planId: plan.id,
        planName: plan.name,
        billingCycle,
        key: rzpOrder.key,
        isLive: rzpOrder.isLive
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.verifyPayment = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const {
      planId,
      billingCycle: rawCycle = 'MONTHLY',
      paymentId,
      orderId,
      signature,
      paymentMethod = 'UPI'
    } = req.body;

    const plan = getPlanById(planId);
    if (!plan || plan.id === 'FREE') throw ApiError.validationError('Invalid plan ID.');

    if (!paymentId || !orderId) {
      throw ApiError.validationError('Both paymentId and orderId are required for payment verification.');
    }

    const billingCycle = normalizeBillingCycle(rawCycle);

    // Early idempotency check
    const existingPayment = await Payment.findOne({
      $or: [{ razorpayPaymentId: paymentId }, { gatewayPaymentId: paymentId }],
      status: 'SUCCESS'
    }).lean();

    if (existingPayment) {
      return res.status(200).json({
        success: true,
        message: 'Payment already verified and processed previously.',
        subscription: existingPayment.metadata?.subscriptionSnapshot || null,
        payment: {
          receiptNumber: existingPayment.receiptNumber,
          amount: existingPayment.amount,
          paymentId: existingPayment.razorpayPaymentId || existingPayment.gatewayPaymentId,
          status: existingPayment.status
        }
      });
    }

    const ws = await Workspace.findById(workspaceId).lean();
    if (!ws) throw ApiError.notFound('Workspace not found.');

    if (ws.subscription?.orderId && ws.subscription.orderId !== orderId) {
      throw ApiError.validationError('orderId does not match current pending workspace order.');
    }

    const pending = ws.subscription?.pendingOrder;
    if (pending && pending.orderId === orderId) {
      if (
        (pending.planId && pending.planId !== plan.id) ||
        (pending.billingCycle && pending.billingCycle !== billingCycle)
      ) {
        throw ApiError.validationError('Plan or billing cycle does not match the created Razorpay order.');
      }
    }

    // Cryptographic signature verification reusing utils/razorpay.js
    const { hasValidSecret } = getRuntimeCredentials();
    if (hasValidSecret || process.env.NODE_ENV === 'production') {
      if (!hasValidSecret && process.env.NODE_ENV === 'production') {
        throw ApiError.serverError('Payment gateway secret is not configured in production.');
      }
      if (!signature) {
        throw ApiError.validationError('Payment signature is required.');
      }
      const sigOk = verifyPaymentSignature({ orderId, paymentId, signature });
      if (!sigOk) {
        throw ApiError.validationError('Payment verification failed: invalid signature.');
      }
    }

    const result = await activateSubscriptionAndRecordPayment({
      workspaceId,
      plan,
      billingCycle,
      orderId,
      paymentId,
      signature,
      paymentMethod,
      userId: req.userId || null,
      userEmail: req.session?.email || null,
      userName: req.session?.name || null,
      ipAddress: req.ip || '',
      userAgent: req.headers?.['user-agent'] || '',
      source: 'VERIFY_API'
    });

    if (result.alreadyProcessed) {
      return res.status(200).json({
        success: true,
        message: 'Payment already verified and processed previously.',
        subscription: result.subscription,
        payment: {
          receiptNumber: result.payment.receiptNumber,
          amount: result.payment.amount,
          paymentId: result.payment.razorpayPaymentId || result.payment.gatewayPaymentId,
          status: result.payment.status
        }
      });
    }

    const validUntil = new Date(result.subscription.validUntil);

    res.status(200).json({
      success: true,
      message: `Successfully upgraded to ${plan.name}! Your subscription is active until ${validUntil.toLocaleDateString('en-IN')}.`,
      subscription: result.subscription,
      payment: {
        receiptNumber: result.payment.receiptNumber,
        amount: result.payment.amount,
        currency: 'INR',
        paymentId,
        status: 'SUCCESS',
        settlementStatus: result.payment.settlementStatus,
        settledToBank: result.settlement?.netWithdrawnToBank ?? result.payment.bankSettlement?.netWithdrawnToBank ?? null,
        utr: result.payment.bankSettlement?.utr || null
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.handleWebhook = async (req, res, next) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const rawBody = req.rawBody
      ? req.rawBody
      : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));

    if (!verifyWebhookSignature(rawBody, signature)) {
      throw ApiError.unauthorized('Invalid Razorpay webhook signature.');
    }

    const eventPayload = req.body || {};
    const eventName = String(eventPayload.event || '').trim();
    const paymentEntity = eventPayload.payload?.payment?.entity || null;
    const orderEntity = eventPayload.payload?.order?.entity || null;
    const settlementEntity = eventPayload.payload?.settlement?.entity || null;
    const refundEntity = eventPayload.payload?.refund?.entity || null;

    if (eventName === 'payment.captured' || eventName === 'order.paid') {
      const entity = paymentEntity || orderEntity;
      const orderId = paymentEntity?.order_id || orderEntity?.id || '';
      const paymentId = paymentEntity?.id || '';
      const notes = paymentEntity?.notes || orderEntity?.notes || {};

      if (orderId && paymentId) {
        let workspaceId = notes.workspaceId || null;
        let planId = notes.planId || '';
        let billingCycle = normalizeBillingCycle(notes.billingCycle);

        if (!workspaceId || !planId) {
          const matchedWs = await Workspace.findOne({ 'subscription.orderId': orderId }).lean();
          if (matchedWs) {
            workspaceId = workspaceId || matchedWs._id;
            planId = planId || matchedWs.subscription?.pendingOrder?.planId || '';
            billingCycle = normalizeBillingCycle(
              notes.billingCycle || matchedWs.subscription?.pendingOrder?.billingCycle
            );
          }
        }

        const plan = getPlanById(planId);
        if (workspaceId && plan && plan.id !== 'FREE') {
          await activateSubscriptionAndRecordPayment({
            workspaceId,
            plan,
            billingCycle,
            orderId,
            paymentId,
            paymentMethod: entity?.method || 'UPI',
            source: `WEBHOOK:${eventName}`
          });
        }
      }
    } else if (eventName === 'settlement.processed' && settlementEntity?.id) {
      const settlementId = String(settlementEntity.id);
      const utr = String(settlementEntity.utr || settlementId);
      const grossInr = Math.round(((Number(settlementEntity.amount || 0)) / 100) * 100) / 100;
      const feesInr = Math.round(((Number(settlementEntity.fees || 0)) / 100) * 100) / 100;
      const taxInr = Math.round(((Number(settlementEntity.tax || 0)) / 100) * 100) / 100;
      const netInr = Math.max(0, Math.round((grossInr - feesInr - taxInr) * 100) / 100);
      const settledAt = settlementEntity.settled_at
        ? new Date(settlementEntity.settled_at * 1000)
        : new Date();

      const pendingPayments = await Payment.find({
        gatewayProvider: 'RAZORPAY',
        status: 'SUCCESS',
        settlementStatus: 'PENDING_SETTLEMENT'
      }).limit(50);

      const firstWorkspaceId = pendingPayments[0]?.workspaceId || null;
      if (firstWorkspaceId) {
        await BankSettlement.findOneAndUpdate(
          { settlementId },
          {
            $setOnInsert: {
              workspaceId: firstWorkspaceId,
              settlementId,
              utr,
              bankName: COMPANY_BANK_NAME,
              accountMasked: COMPANY_BANK_ACCOUNT_MASKED,
              grossAmount: grossInr || netInr,
              gatewayFees: feesInr,
              taxOnFees: taxInr,
              netAmount: netInr || grossInr,
              status: 'SETTLED',
              settledAt,
              transactionCount: pendingPayments.length || 1,
              notes: 'Razorpay webhook settlement reconciled',
              rawResponse: settlementEntity
            }
          },
          { upsert: true, returnDocument: 'after' }
        ).catch(() => {});

        await Payment.updateMany(
          { _id: { $in: pendingPayments.map((p) => p._id) } },
          {
            $set: {
              settlementStatus: 'SETTLED_TO_BANK',
              'bankSettlement.settlementId': settlementId,
              'bankSettlement.utr': utr,
              'bankSettlement.settledAt': settledAt
            }
          }
        ).catch(() => {});
      }
    } else if (eventName === 'payment.failed' && paymentEntity?.id) {
      await AuditLog.create({
        workspaceId: paymentEntity.notes?.workspaceId || null,
        action: 'SUBSCRIPTION_PAYMENT_FAILED',
        status: 'FAILED',
        details: paymentEntity.error_description || 'Razorpay payment failed via webhook.',
        metadata: {
          paymentId: paymentEntity.id,
          orderId: paymentEntity.order_id || null,
          errorCode: paymentEntity.error_code || null
        }
      }).catch(() => {});
    } else if ((eventName === 'refund.processed' || eventName === 'refund.created') && refundEntity?.payment_id) {
      await Payment.findOneAndUpdate(
        {
          $or: [
            { gatewayPaymentId: refundEntity.payment_id },
            { razorpayPaymentId: refundEntity.payment_id }
          ]
        },
        {
          $set: {
            status: 'REFUNDED',
            'refundDetails.isRefunded': true,
            'refundDetails.refundId': refundEntity.id || '',
            'refundDetails.refundAmount': Math.round(((Number(refundEntity.amount || 0)) / 100) * 100) / 100,
            'refundDetails.reason': refundEntity.notes?.reason || 'Razorpay webhook refund',
            'refundDetails.refundedAt': new Date()
          }
        }
      ).catch(() => {});
    }

    res.status(200).json({ success: true, received: true, event: eventName });
  } catch (error) {
    next(error);
  }
};

exports.cancelSubscription = async (req, res, next) => {
  try {
    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) throw ApiError.unauthorized('Workspace context is required.');

    const updatedWs = await Workspace.findByIdAndUpdate(
      workspaceId,
      { $set: { 'subscription.status': 'CANCELLED' } },
      { returnDocument: 'after' }
    ).lean();

    await AuditLog.create({
      workspaceId,
      userId: req.userId || null,
      action: 'SUBSCRIPTION_CANCELLED',
      status: 'SUCCESS',
      details: 'User initiated subscription cancellation. Plan active until period end.'
    }).catch(() => {});

    res.status(200).json({
      success: true,
      message: 'Subscription has been cancelled. It will remain active until the end of the current billing period.',
      subscription: updatedWs.subscription
    });
  } catch (error) {
    next(error);
  }
};
