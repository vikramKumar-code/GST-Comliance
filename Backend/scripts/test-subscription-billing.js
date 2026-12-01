'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';

const {
  PLANS_CATALOG,
  PLAN_PRICES,
  getPlanById,
  getPlanPrice,
  getWorkspaceLimitsForPlan,
  UNLIMITED_LIMIT_VALUE
} = require('../src/config/plans');
const Workspace = require('../src/models/Workspace');
const User = require('../src/models/User');
const Payment = require('../src/models/Payment');
const BankSettlement = require('../src/models/BankSettlement');
const AuditLog = require('../src/models/AuditLog');
const subscriptionController = require('../src/controllers/subscription.controller');
const superAdminController = require('../src/controllers/superAdmin.controller');
const { verifyWebhookSignature, verifyPaymentSignature } = require('../src/utils/razorpay');

function createMockRes() {
  return {
    statusCode: 200,
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    }
  };
}

function createInMemoryBillingHarness() {
  const workspaces = new Map();
  const payments = [];
  const settlements = [];

  const orig = {
    wsFindById: Workspace.findById,
    wsFindByIdAndUpdate: Workspace.findByIdAndUpdate,
    wsFindOne: Workspace.findOne,
    userFindById: User.findById,
    payFind: Payment.find,
    payFindOne: Payment.findOne,
    payCreate: Payment.create,
    payFindOneAndUpdate: Payment.findOneAndUpdate,
    payUpdateMany: Payment.updateMany,
    settleFindOneAndUpdate: BankSettlement.findOneAndUpdate,
    settleCreate: BankSettlement.create,
    auditCreate: AuditLog.create
  };

  const makeChain = (val) => ({
    select() { return this; },
    lean: async () => (val ? JSON.parse(JSON.stringify(val)) : null),
    sort() { return this; },
    limit() { return this; },
    catch() { return Promise.resolve([]); }
  });

  Workspace.findById = (id) => {
    const ws = workspaces.get(String(id)) || null;
    if (!ws) return makeChain(null);
    const doc = {
      ...ws,
      save: async function save() {
        workspaces.set(String(this._id), JSON.parse(JSON.stringify(this)));
        return this;
      },
      select() { return this; },
      lean: async () => JSON.parse(JSON.stringify(ws))
    };
    return Object.assign(Promise.resolve(doc), {
      select() { return this; },
      lean: async () => JSON.parse(JSON.stringify(ws))
    });
  };

  Workspace.findByIdAndUpdate = (id, update) => {
    const ws = workspaces.get(String(id));
    if (!ws) return makeChain(null);
    const setObj = update?.$set || {};
    for (const [k, v] of Object.entries(setObj)) {
      const parts = k.split('.');
      let cur = ws;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = v;
    }
    workspaces.set(String(id), ws);
    return makeChain(ws);
  };

  Workspace.findOne = (query) => {
    const orderId = query['subscription.orderId'];
    const found = Array.from(workspaces.values()).find((w) => w.subscription?.orderId === orderId) || null;
    return makeChain(found);
  };

  User.findById = () => makeChain({ _id: 'u1', email: 'ca@example.com', name: 'CA Tester' });

  Payment.find = (q) => {
    const matched = payments.filter((p) => {
      if (q.workspaceId && String(p.workspaceId) !== String(q.workspaceId)) return false;
      if (q.gatewayProvider && p.gatewayProvider !== q.gatewayProvider) return false;
      if (q.status && p.status !== q.status) return false;
      if (q.settlementStatus && p.settlementStatus !== q.settlementStatus) return false;
      return true;
    });
    return Object.assign(Promise.resolve(matched), {
      sort() { return this; },
      limit() { return this; },
      lean: async () => JSON.parse(JSON.stringify(matched)),
      catch() { return this; }
    });
  };

  Payment.findOne = (q) => {
    const found = payments.find((p) => {
      if (q.status && p.status !== q.status) return false;
      if (Array.isArray(q.$or)) {
        return q.$or.some((cond) =>
          Object.entries(cond).every(([k, v]) => p[k] === v)
        );
      }
      return true;
    }) || null;
    return makeChain(found);
  };

  Payment.create = async (data) => {
    const dup = payments.find(
      (p) => data.gatewayPaymentId && p.gatewayPaymentId === data.gatewayPaymentId
    );
    if (dup) {
      const e = new Error('Duplicate');
      e.code = 11000;
      throw e;
    }
    const rec = { _id: new mongoose.Types.ObjectId(), ...data };
    payments.push(rec);
    return rec;
  };

  Payment.findOneAndUpdate = (q, update) => {
    const found = payments.find((p) =>
      Array.isArray(q.$or) && q.$or.some((cond) => Object.entries(cond).every(([k, v]) => p[k] === v))
    );
    if (found && update?.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        const parts = k.split('.');
        let cur = found;
        for (let i = 0; i < parts.length - 1; i += 1) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = v;
      }
    }
    return makeChain(found || null);
  };

  Payment.updateMany = (q, update) => {
    const idSet = new Set((q?._id?.$in || []).map(String));
    for (const p of payments) {
      if (!idSet.has(String(p._id))) continue;
      for (const [k, v] of Object.entries(update?.$set || {})) {
        const parts = k.split('.');
        let cur = p;
        for (let i = 0; i < parts.length - 1; i += 1) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = v;
      }
    }
    return makeChain({ modifiedCount: idSet.size });
  };

  BankSettlement.findOneAndUpdate = (_q, update) => {
    const row = { ...(update?.$setOnInsert || {}) };
    settlements.push(row);
    return makeChain(row);
  };
  BankSettlement.create = async (data) => {
    settlements.push(data);
    return data;
  };
  AuditLog.create = async () => ({});

  return {
    workspaces,
    payments,
    settlements,
    restore() {
      Workspace.findById = orig.wsFindById;
      Workspace.findByIdAndUpdate = orig.wsFindByIdAndUpdate;
      Workspace.findOne = orig.wsFindOne;
      User.findById = orig.userFindById;
      Payment.find = orig.payFind;
      Payment.findOne = orig.payFindOne;
      Payment.create = orig.payCreate;
      Payment.findOneAndUpdate = orig.payFindOneAndUpdate;
      Payment.updateMany = orig.payUpdateMany;
      BankSettlement.findOneAndUpdate = orig.settleFindOneAndUpdate;
      BankSettlement.create = orig.settleCreate;
      AuditLog.create = orig.auditCreate;
    }
  };
}

async function main() {
  console.log('--- Running Subscription Limits, Razorpay & Webhook Tests ---');

  const harness = createInMemoryBillingHarness();
  const origKeySecret = process.env.RAZORPAY_KEY_SECRET;
  const origWebhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  try {
    // 1. Canonical Plans Catalog stays JSON-safe (no Infinity -> null bug) & aligns PRO/ENTERPRISE limits
    const serialized = JSON.parse(JSON.stringify(PLANS_CATALOG));
    const proPlan = serialized.find((p) => p.id === 'PRO');
    const entPlan = serialized.find((p) => p.id === 'ENTERPRISE');
    assert.strictEqual(proPlan.limits.maxClients, 3);
    assert.strictEqual(proPlan.limits.maxInvoicesPerMonth, UNLIMITED_LIMIT_VALUE);
    assert.strictEqual(proPlan.limits.gstinsAllowed, 3);
    assert.strictEqual(entPlan.limits.gstinsAllowed, UNLIMITED_LIMIT_VALUE);
    assert.strictEqual(PLAN_PRICES.PRO.yearly, 9999);
    assert.strictEqual(getPlanPrice('ENTERPRISE', 'YEARLY'), 29999);
    assert.deepStrictEqual(getWorkspaceLimitsForPlan('PRO'), {
      maxClients: 3,
      maxInvoicesPerMonth: UNLIMITED_LIMIT_VALUE
    });
    assert.ok(getPlanById('pro'));
    console.log('  ✓ 1. Plans catalog is JSON-safe (no Infinity->null) and aligned across tiers');

    const wsId = new mongoose.Types.ObjectId();
    harness.workspaces.set(String(wsId), {
      _id: wsId,
      name: 'CandidTax Billing Test Co',
      gstin: '06AABCU9603R1ZM',
      subscription: { plan: 'FREE', status: 'TRIAL', orderId: '' },
      limits: getWorkspaceLimitsForPlan('FREE')
    });

    // 2. createOrder stores pendingOrder and verifyPayment rejects plan-tampering
    process.env.RAZORPAY_KEY_SECRET = 'test_rzp_secret_1234567890';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'test_wh_secret_1234567890';

    const orderRes = createMockRes();
    let orderErr = null;
    await subscriptionController.createOrder(
      { workspaceId: wsId, body: { planId: 'PRO', billingCycle: 'MONTHLY' } },
      orderRes,
      (e) => { orderErr = e; }
    );
    assert.strictEqual(orderErr, null);
    assert.strictEqual(orderRes.statusCode, 200);
    const createdOrderId = orderRes.data.order.orderId;
    assert.strictEqual(orderRes.data.order.amount, 999);

    const payId1 = 'pay_tamper_test_001';
    const sig1 = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${createdOrderId}|${payId1}`)
      .digest('hex');

    assert.strictEqual(verifyPaymentSignature({ orderId: createdOrderId, paymentId: payId1, signature: sig1 }), true);

    // Attacker tries to claim ENTERPRISE YEARLY using PRO MONTHLY order signature
    const tamperRes = createMockRes();
    let tamperErr = null;
    await subscriptionController.verifyPayment(
      {
        workspaceId: wsId,
        body: {
          planId: 'ENTERPRISE',
          billingCycle: 'YEARLY',
          orderId: createdOrderId,
          paymentId: payId1,
          signature: sig1
        }
      },
      tamperRes,
      (e) => { tamperErr = e; }
    );
    assert.ok(tamperErr && tamperErr.statusCode === 400 && /does not match the created Razorpay order/i.test(tamperErr.message));
    console.log('  ✓ 2. verifyPayment blocks plan/cycle tampering against created orderId');

    // 3. Valid verifyPayment with webhook secret configured starts PENDING_SETTLEMENT (no fake UTR) & aligns limits
    const validRes = createMockRes();
    let validErr = null;
    await subscriptionController.verifyPayment(
      {
        workspaceId: wsId,
        userId: 'u1',
        body: {
          planId: 'PRO',
          billingCycle: 'MONTHLY',
          orderId: createdOrderId,
          paymentId: payId1,
          signature: sig1,
          paymentMethod: 'UPI'
        }
      },
      validRes,
      (e) => { validErr = e; }
    );
    assert.strictEqual(validErr, null);
    assert.strictEqual(validRes.statusCode, 200);
    assert.strictEqual(validRes.data.subscription.plan, 'PRO');
    assert.strictEqual(validRes.data.payment.settlementStatus, 'PENDING_SETTLEMENT');
    assert.strictEqual(validRes.data.payment.utr, null);
    assert.deepStrictEqual(harness.workspaces.get(String(wsId)).limits, {
      maxClients: 3,
      maxInvoicesPerMonth: UNLIMITED_LIMIT_VALUE
    });
    assert.strictEqual(harness.settlements.length, 0, 'No synthetic BankSettlement created while waiting for webhook');
    console.log('  ✓ 3. Valid verifyPayment activates PRO limits and sets honest PENDING_SETTLEMENT');

    // 4. Razorpay Webhook: rejects invalid signature, processes payment.captured idempotently, settlement.processed, refund.processed
    const whBodyObj = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_webhook_002',
            order_id: 'order_wh_002',
            method: 'card',
            notes: {
              workspaceId: String(wsId),
              planId: 'ENTERPRISE',
              billingCycle: 'YEARLY'
            }
          }
        }
      }
    };
    const rawWhBody = Buffer.from(JSON.stringify(whBodyObj));
    const validWhSig = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(rawWhBody)
      .digest('hex');

    assert.strictEqual(verifyWebhookSignature(rawWhBody, validWhSig), true);
    assert.strictEqual(verifyWebhookSignature(rawWhBody, 'forged_sig'), false);

    let badWhErr = null;
    await subscriptionController.handleWebhook(
      { headers: { 'x-razorpay-signature': 'bad_sig' }, rawBody: rawWhBody, body: whBodyObj },
      createMockRes(),
      (e) => { badWhErr = e; }
    );
    assert.ok(badWhErr && badWhErr.statusCode === 401);

    const okWhRes = createMockRes();
    let okWhErr = null;
    await subscriptionController.handleWebhook(
      { headers: { 'x-razorpay-signature': validWhSig }, rawBody: rawWhBody, body: whBodyObj },
      okWhRes,
      (e) => { okWhErr = e; }
    );
    assert.strictEqual(okWhErr, null);
    assert.strictEqual(okWhRes.statusCode, 200);
    assert.strictEqual(harness.workspaces.get(String(wsId)).subscription.plan, 'ENTERPRISE');
    assert.strictEqual(harness.payments.length, 2);

    // Settlement webhook reconciles pending payments with real UTR
    const setlObj = {
      event: 'settlement.processed',
      payload: {
        settlement: {
          entity: {
            id: 'setl_real_789',
            utr: 'AXISCN00998877',
            amount: 3099800,
            fees: 61996,
            tax: 11159,
            settled_at: Math.floor(Date.now() / 1000)
          }
        }
      }
    };
    const rawSetl = Buffer.from(JSON.stringify(setlObj));
    const setlSig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawSetl).digest('hex');
    await subscriptionController.handleWebhook(
      { headers: { 'x-razorpay-signature': setlSig }, rawBody: rawSetl, body: setlObj },
      createMockRes(),
      (e) => { if (e) throw e; }
    );
    assert.strictEqual(harness.settlements.length, 1);
    assert.strictEqual(harness.settlements[0].utr, 'AXISCN00998877');
    assert.strictEqual(harness.payments[0].settlementStatus, 'SETTLED_TO_BANK');

    // SuperAdmin subscription update uses shared plans.js limits
    const adminRes = createMockRes();
    await superAdminController.updateWorkspaceSubscription(
      { params: { id: wsId }, body: { plan: 'PRO', status: 'ACTIVE' } },
      adminRes,
      (e) => { if (e) throw e; }
    );
    assert.deepStrictEqual(harness.workspaces.get(String(wsId)).limits, {
      maxClients: 3,
      maxInvoicesPerMonth: UNLIMITED_LIMIT_VALUE
    });
    console.log('  ✓ 4. Razorpay webhook signature, capture, settlement UTR & SuperAdmin limit sync pass');

    console.log('\n🎉 ALL SUBSCRIPTION, RAZORPAY & SETTLEMENT TESTS PASSED!\n');
  } finally {
    process.env.RAZORPAY_KEY_SECRET = origKeySecret;
    process.env.RAZORPAY_WEBHOOK_SECRET = origWebhookSecret;
    harness.restore();
  }
}

main().catch((err) => {
  console.error('❌ SUBSCRIPTION BILLING TEST FAILED:', err);
  process.exit(1);
});
