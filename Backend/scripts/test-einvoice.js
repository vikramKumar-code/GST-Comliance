const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const axios = require('axios');
const einvoiceService = require('../src/services/einvoice.service');
const Invoice = require('../src/models/Invoice');
const Customer = require('../src/models/Customer');
const Workspace = require('../src/models/Workspace');
const config = require('../src/config/env');

function createInMemoryHarness() {
  const workspaces = new Map();
  const customers = new Map();
  const invoices = new Map();

  const wrapDoc = (map, raw) => {
    const doc = { ...raw };
    Object.defineProperty(doc, 'save', {
      enumerable: false,
      value: async function save() {
        map.set(String(this._id), { ...this });
        return this;
      }
    });
    return doc;
  };

  const wrapLeanResult = (value) => ({
    lean: async () => (value ? { ...value } : null)
  });

  const orig = {
    wsCreate: Workspace.create,
    wsFindById: Workspace.findById,
    wsDelete: Workspace.findByIdAndDelete,
    custCreate: Customer.create,
    custFindOne: Customer.findOne,
    custDeleteMany: Customer.deleteMany,
    invCreate: Invoice.create,
    invFindOne: Invoice.findOne,
    invDeleteMany: Invoice.deleteMany
  };

  Workspace.create = async (data) => {
    const _id = data._id || new mongoose.Types.ObjectId();
    const doc = new Workspace({ ...data, _id });
    workspaces.set(String(_id), doc.toObject());
    doc.save = async function save() {
      workspaces.set(String(this._id), this.toObject());
      return this;
    };
    return doc;
  };
  Workspace.findById = (id) => wrapLeanResult(workspaces.get(String(id)) || null);
  Workspace.findByIdAndDelete = async (id) => workspaces.delete(String(id));

  Customer.create = async (data) => {
    const _id = data._id || new mongoose.Types.ObjectId();
    const doc = { ...data, _id };
    customers.set(String(_id), doc);
    return wrapDoc(customers, doc);
  };
  Customer.findOne = (query) => {
    const match = Array.from(customers.values()).find(
      (c) => String(c._id) === String(query._id) && String(c.workspaceId) === String(query.workspaceId)
    );
    return wrapLeanResult(match || null);
  };
  Customer.deleteMany = async (q) => {
    for (const [k, v] of customers.entries()) {
      if (String(v.workspaceId) === String(q.workspaceId)) customers.delete(k);
    }
  };

  Invoice.create = async (data) => {
    const _id = data._id || new mongoose.Types.ObjectId();
    const doc = wrapDoc(invoices, { einvoiceStatus: 'Not Generated', status: 'Draft', ...data, _id });
    invoices.set(String(_id), { ...doc });
    return doc;
  };
  Invoice.findOne = async (query) => {
    const match = Array.from(invoices.values()).find(
      (inv) => String(inv._id) === String(query._id) && String(inv.workspaceId) === String(query.workspaceId)
    );
    return match ? wrapDoc(invoices, match) : null;
  };
  Invoice.deleteMany = async (q) => {
    for (const [k, v] of invoices.entries()) {
      if (String(v.workspaceId) === String(q.workspaceId)) invoices.delete(k);
    }
  };

  return () => {
    Workspace.create = orig.wsCreate;
    Workspace.findById = orig.wsFindById;
    Workspace.findByIdAndDelete = orig.wsDelete;
    Customer.create = orig.custCreate;
    Customer.findOne = orig.custFindOne;
    Customer.deleteMany = orig.custDeleteMany;
    Invoice.create = orig.invCreate;
    Invoice.findOne = orig.invFindOne;
    Invoice.deleteMany = orig.invDeleteMany;
  };
}

async function runTests() {
  console.log('--- Running E-Invoice & E-Way Bill Verification Tests ---');

  let usingDb = false;
  let restoreMemoryHarness = null;
  try {
    await mongoose.connect(config.MONGO_URI, { serverSelectionTimeoutMS: 2000, connectTimeoutMS: 2000 });
    usingDb = true;
    console.log('  [Mode] Connected to MongoDB for persistence checks');
  } catch {
    restoreMemoryHarness = createInMemoryHarness();
    console.log('  [Mode] MongoDB unavailable locally — running deterministic in-memory store harness');
  }

  const testWorkspaceId = new mongoose.Types.ObjectId();
  const secondWorkspaceId = new mongoose.Types.ObjectId();
  const otherWorkspaceId = new mongoose.Types.ObjectId();

  const origMock = config.USE_MOCK;
  const origBaseUrl = config.TAXPRO_BASE_URL;
  const origAspId = config.TAXPRO_ASPID;
  const origAspPass = config.TAXPRO_PASSWORD;
  const origEinvUser = config.TAXPRO_EINV_USER;
  const origEinvPass = config.TAXPRO_EINV_PASSWORD;
  const origEinvGstin = config.TAXPRO_EINV_GSTIN;
  const origAxiosGet = axios.get;
  const origAxiosPost = axios.post;

  try {
    einvoiceService.clearTokenCache();

    // Workspace 1: Haryana client (NOT sandbox 34AACCC1596Q002!)
    const workspaceDoc = await Workspace.create({
      _id: testWorkspaceId,
      name: 'CandidTax Logistics Pvt Ltd',
      tradeName: 'CandidTax Logistics',
      gstin: '06AABCU9603R1ZM',
      address: '123 Cyber Park, Sector 29, Gurugram, Haryana',
      stateName: 'Haryana',
      pincode: '122001',
      phone: '+91-9876543210',
      status: 'ACTIVE'
    });
    workspaceDoc.setEinvoiceCredentials('IRP_CLIENT_06', 'StrongIrpPass!99');
    await workspaceDoc.save();

    const customer = await Customer.create({
      workspaceId: testWorkspaceId,
      name: 'Acme Karnataka Retailers Pvt Ltd',
      gstin: '29AWGPV7107B1Z1',
      phone: '9811223344',
      email: 'billing@acmeretail.in',
      billingAddress: {
        street: '42 MG Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        stateCode: '29',
        pincode: '560001',
        country: 'India'
      }
    });

    // 1. Date formatting & HSN sanitation
    assert.strictEqual(einvoiceService.formatNicDate(new Date('2026-10-28')), '28/10/2026');
    assert.strictEqual(einvoiceService.sanitizeHsn('1006'), '1006');
    assert.strictEqual(einvoiceService.sanitizeHsn('100610'), '100610');
    assert.strictEqual(einvoiceService.sanitizeHsn(''), '100610');
    console.log('  ✓ 1. Date formatting and HSN sanitation conform to NIC v1.1 standards');

    // 2. Payload builder: Workspace GSTIN & address override global sandbox config; Customer address fallback; 0% GST preserved
    const invoice = await Invoice.create({
      workspaceId: testWorkspaceId,
      invoiceNumber: 'INV-TEST-EINV-01',
      invoiceDate: new Date('2026-10-28'),
      customerId: customer._id,
      customerName: 'Acme Karnataka Retailers Pvt Ltd',
      customerGstin: '29AWGPV7107B1Z1',
      placeOfSupply: '29',
      // Omit billingAddress intentionally to verify Customer billingAddress fallback
      lineItems: [
        {
          name: 'Premium Basmati Rice',
          hsnSac: '100610',
          quantity: 20,
          rate: 150,
          discount: 100,
          taxableAmount: 2900,
          gstRate: 18,
          igstRate: 18,
          igstAmount: 522,
          totalTax: 522,
          totalAmount: 3422
        },
        {
          name: 'Unbranded Exempt Grain',
          hsnSac: '1001',
          quantity: 1,
          rate: 1000,
          discount: 0,
          taxableAmount: 1000,
          gstRate: 0,
          taxPreference: 'EXEMPT',
          totalTax: 0,
          totalAmount: 1000
        }
      ],
      subTotal: 3900,
      totalIgst: 522,
      totalTax: 522,
      grandTotal: 4422,
      status: 'Sent'
    });

    config.TAXPRO_EINV_GSTIN = '34AACCC1596Q002'; // Simulate sandbox env still set — workspace MUST win!
    const workspace = await Workspace.findById(testWorkspaceId).lean();
    const custLean = await Customer.findOne({ _id: customer._id, workspaceId: testWorkspaceId }).lean();
    const payload = einvoiceService.buildNicPayload(invoice, workspace, { customer: custLean });

    assert.strictEqual(payload.Version, '1.1');
    assert.strictEqual(payload.DocDtls.Typ, 'INV');
    assert.strictEqual(payload.DocDtls.No, 'INV-TEST-EINV-01');
    assert.strictEqual(payload.SellerDtls.Gstin, '06AABCU9603R1ZM');
    assert.strictEqual(payload.SellerDtls.Pin, 122001);
    assert.strictEqual(payload.SellerDtls.Loc, 'Gurugram');
    assert.strictEqual(payload.SellerDtls.Ph, '9876543210');
    assert.strictEqual(payload.SellerDtls.Em, undefined);
    assert.strictEqual(payload.BuyerDtls.Gstin, '29AWGPV7107B1Z1');
    assert.strictEqual(payload.BuyerDtls.Pin, 560001);
    assert.strictEqual(payload.BuyerDtls.Loc, 'Bengaluru');
    assert.strictEqual(payload.BuyerDtls.Em, 'billing@acmeretail.in');
    assert.strictEqual(payload.ItemList.length, 2);
    assert.strictEqual(payload.ItemList[0].GstRt, 18);
    assert.strictEqual(payload.ItemList[1].GstRt, 0, '0% / EXEMPT item must keep GstRt=0 (not coerce to 18)');
    assert.strictEqual(payload.ItemList[1].IgstAmt, 0);
    assert.strictEqual(payload.ValDtls.AssVal, 3900);
    assert.strictEqual(payload.ValDtls.IgstVal, 522);
    assert.strictEqual(payload.ValDtls.TotInvVal, 4422);
    console.log('  ✓ 2. buildNicPayload uses real Workspace/Customer data & preserves 0% GST rate');

    // 3. Credit Note & Export payload mapping + Strict B2C / Missing PIN guards
    const crnPayload = einvoiceService.buildNicPayload(
      { ...invoice, documentType: 'CREDIT_NOTE', isReverseCharge: true },
      workspace,
      { customer: custLean }
    );
    assert.strictEqual(crnPayload.DocDtls.Typ, 'CRN');
    assert.strictEqual(crnPayload.TranDtls.RegRev, 'Y');

    const exportPayload = einvoiceService.buildNicPayload(
      {
        ...invoice,
        customerGstin: '',
        placeOfSupply: '96',
        isExport: true,
        exportType: 'WPAY',
        billingAddress: { street: '77 Orchard Blvd', city: 'Singapore', country: 'Singapore' }
      },
      workspace
    );
    assert.strictEqual(exportPayload.TranDtls.SupTyp, 'EXPWP');
    assert.strictEqual(exportPayload.BuyerDtls.Gstin, 'URP');
    assert.strictEqual(exportPayload.BuyerDtls.Pos, '96');
    assert.strictEqual(exportPayload.BuyerDtls.Pin, 999999);

    assert.throws(
      () => einvoiceService.buildNicPayload({ ...invoice, customerGstin: '', isExport: false }, workspace, {}),
      (err) => err.statusCode === 400 && /Buyer GSTIN/i.test(err.message)
    );
    assert.throws(
      () => einvoiceService.buildNicPayload(invoice, { ...workspace, pincode: '', address: 'Sector 29, Gurugram' }, { customer: custLean }),
      (err) => err.statusCode === 400 && /Seller PIN/i.test(err.message)
    );
    console.log('  ✓ 3. CRN/RCM/Export payloads and strict B2C/PIN guards behave accurately');

    // 4. Mock IRN + duplicate rejection + EWB validation (no fake transporter fallback) + Cancel IRN + Tenancy isolation
    config.USE_MOCK = true;
    const generated = await einvoiceService.generateIrn(invoice._id, testWorkspaceId);
    assert.strictEqual(generated.einvoiceStatus, 'Generated');
    assert.ok(generated.irn && generated.irn.length > 0);
    assert.ok(generated.ackNo && generated.ackNo.length > 0);

    await assert.rejects(
      () => einvoiceService.generateIrn(invoice._id, testWorkspaceId),
      (err) => err.statusCode === 400 && /already generated/i.test(err.message)
    );

    await assert.rejects(
      () => einvoiceService.generateEwayBill(invoice._id, testWorkspaceId, { distance: 100 }),
      (err) => err.statusCode === 400 && /Vehicle Number|Transporter ID/i.test(err.message)
    );

    const ewbResult = await einvoiceService.generateEwayBill(invoice._id, testWorkspaceId, {
      vehicleNo: 'HR26DK8337',
      distance: 150
    });
    assert.ok(ewbResult.ewayBillNo && ewbResult.ewayBillNo.length > 0);
    assert.strictEqual(ewbResult.vehicleNo, 'HR26DK8337');
    assert.strictEqual(ewbResult.transporterId, '', 'Missing transporterId must stay blank, never fabricated');
    assert.strictEqual(ewbResult.transporterName, '', 'Missing transporterName must stay blank, never fabricated');

    const cancelled = await einvoiceService.cancelIrn(invoice._id, testWorkspaceId, {
      reasonCode: '1',
      remarks: 'Incorrect line items entered'
    });
    assert.strictEqual(cancelled.einvoiceStatus, 'Cancelled');
    assert.strictEqual(cancelled.cancelReason, '1');

    await assert.rejects(
      () => einvoiceService.cancelIrn(invoice._id, otherWorkspaceId, { reasonCode: '1', remarks: 'test' }),
      (err) => err.statusCode === 404
    );
    console.log('  ✓ 4. Mock IRN, EWB (no fake transporter), Cancel IRN, and Tenancy Isolation pass');

    // 5. Live HTTP gateway path: sandbox user guard, concurrent auth dedupe, per-workspace creds & 1005 token-expiry retry
    einvoiceService.clearTokenCache();
    config.USE_MOCK = false;
    config.TAXPRO_BASE_URL = 'https://gstapi.charteredinfo.com';
    config.TAXPRO_ASPID = 'ASP_TEST';
    config.TAXPRO_PASSWORD = 'ASP_SECRET_TEST';
    config.TAXPRO_EINV_USER = 'TaxProEnvPON';
    config.TAXPRO_EINV_PASSWORD = 'abc34*';

    // Workspace WITHOUT per-workspace creds must refuse sandbox TaxProEnvPON on live host
    await Workspace.create({
      _id: secondWorkspaceId,
      name: 'Live Guard Pvt Ltd',
      gstin: '27AAPFU0939F1ZV',
      address: 'Nariman Point, Mumbai, Maharashtra',
      pincode: '400021',
      status: 'ACTIVE'
    });
    const ws2 = await Workspace.findById(secondWorkspaceId).lean();
    await assert.rejects(
      () => einvoiceService.getAuthToken('27AAPFU0939F1ZV', ws2),
      (err) => err.statusCode === 400 && /Sandbox E-Invoice user/i.test(err.message)
    );

    // Concurrent calls for workspace 1 (using its encrypted IRP creds) share ONE auth HTTP call
    let authCalls = 0;
    let postCalls = 0;
    const seenParams = [];
    axios.get = async (url, opts) => {
      authCalls += 1;
      seenParams.push(opts.params);
      await new Promise((r) => setTimeout(r, 15));
      return {
        data: {
          Status: 1,
          Data: { AuthToken: `LIVE_TOKEN_${authCalls}`, TokenExpiry: new Date(Date.now() + 3600000).toISOString() }
        }
      };
    };
    axios.post = async (url, body, opts) => {
      postCalls += 1;
      // First IRN post simulates expired token (1005), retry must succeed with LIVE_TOKEN_2
      if (postCalls === 1) {
        return {
          data: { Status: 0, ErrorDetails: [{ ErrorCode: '1005', ErrorMessage: 'Invalid AuthToken' }] }
        };
      }
      if (url.endsWith('/Invoice')) {
        return {
          data: {
            Status: 1,
            Data: JSON.stringify({
              Irn: 'a'.repeat(64),
              AckNo: 112233445566,
              AckDt: '2026-10-28 10:00:00',
              SignedInvoice: 'signed_jwt',
              SignedQRCode: 'qr_jwt'
            })
          }
        };
      }
      if (url.endsWith('/ewaybill')) {
        assert.strictEqual(opts.params.Gstin, '06AABCU9603R1ZM');
        assert.strictEqual(opts.params.User_name, 'IRP_CLIENT_06');
        assert.strictEqual(body.TransId, undefined);
        assert.strictEqual(body.TransName, undefined);
        return { data: { Status: 1, Data: { EwbNo: '998877665544', EwbDt: '2026-10-28 10:05:00' } } };
      }
      if (url.endsWith('/Invoice/Cancel')) {
        assert.strictEqual(opts.params.Gstin, '06AABCU9603R1ZM');
        return { data: { Status: 1, Data: { Irn: 'a'.repeat(64) } } };
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const ws1 = await Workspace.findById(testWorkspaceId).lean();
    const [t1, t2] = await Promise.all([
      einvoiceService.getAuthToken('06AABCU9603R1ZM', ws1),
      einvoiceService.getAuthToken('06AABCU9603R1ZM', ws1)
    ]);
    assert.strictEqual(t1, 'LIVE_TOKEN_1');
    assert.strictEqual(t2, 'LIVE_TOKEN_1');
    assert.strictEqual(authCalls, 1, 'Concurrent getAuthToken calls must deduplicate into 1 request');
    assert.strictEqual(seenParams[0].Gstin, '06AABCU9603R1ZM');
    assert.strictEqual(seenParams[0].User_name, 'IRP_CLIENT_06');
    assert.strictEqual(seenParams[0].eInvPwd, 'StrongIrpPass!99');

    const liveInv = await Invoice.create({
      workspaceId: testWorkspaceId,
      invoiceNumber: 'INV-LIVE-001',
      invoiceDate: new Date('2026-10-28'),
      customerId: customer._id,
      customerName: 'Acme Karnataka Retailers Pvt Ltd',
      customerGstin: '29AWGPV7107B1Z1',
      placeOfSupply: '29',
      lineItems: [{ name: 'Consulting', hsnSac: '998314', quantity: 1, rate: 1000, gstRate: 18, taxableAmount: 1000, igstAmount: 180, totalTax: 180, totalAmount: 1180 }],
      subTotal: 1000,
      totalIgst: 180,
      totalTax: 180,
      grandTotal: 1180,
      status: 'Sent'
    });

    const liveIrn = await einvoiceService.generateIrn(liveInv._id, testWorkspaceId);
    assert.strictEqual(liveIrn.einvoiceStatus, 'Generated');
    assert.strictEqual(authCalls, 2, '1005 expiry error must trigger 1 automatic token refresh');
    assert.strictEqual(postCalls, 2, '1005 expiry error must auto-retry IRN POST once');

    const liveEwb = await einvoiceService.generateEwayBill(liveInv._id, testWorkspaceId, { vehicleNo: 'DL01AB1234', distance: 0 });
    assert.strictEqual(liveEwb.ewayBillNo, '998877665544');

    const liveCancel = await einvoiceService.cancelIrn(liveInv._id, testWorkspaceId, { reasonCode: '2', remarks: 'Typo' });
    assert.strictEqual(liveCancel.einvoiceStatus, 'Cancelled');
    console.log('  ✓ 5. Live TaxPro HTTP flow, sandbox guard, auth dedupe, per-workspace creds & 1005 retry pass');

    console.log('\n🎉 ALL E-INVOICE & E-WAY BILL TESTS PASSED SUCCESSFULLY!\n');
  } finally {
    config.USE_MOCK = origMock;
    config.TAXPRO_BASE_URL = origBaseUrl;
    config.TAXPRO_ASPID = origAspId;
    config.TAXPRO_PASSWORD = origAspPass;
    config.TAXPRO_EINV_USER = origEinvUser;
    config.TAXPRO_EINV_PASSWORD = origEinvPass;
    config.TAXPRO_EINV_GSTIN = origEinvGstin;
    axios.get = origAxiosGet;
    axios.post = origAxiosPost;
    einvoiceService.clearTokenCache();

    await Invoice.deleteMany({ workspaceId: testWorkspaceId });
    await Customer.deleteMany({ workspaceId: testWorkspaceId });
    await Workspace.findByIdAndDelete(testWorkspaceId);
    await Workspace.findByIdAndDelete(secondWorkspaceId);

    if (restoreMemoryHarness) restoreMemoryHarness();
    if (usingDb) await mongoose.disconnect();
  }
}

runTests().catch((err) => {
  console.error('❌ E-INVOICE TEST FAILED:', err);
  process.exit(1);
});
