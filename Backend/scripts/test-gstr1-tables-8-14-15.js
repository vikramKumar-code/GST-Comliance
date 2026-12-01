// Backend/scripts/test-gstr1-tables-8-14-15.js
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';

const Invoice = require('../src/models/Invoice');
const { calculateInvoiceTotals } = require('../src/utils/taxCalculator');
const Gstr1Service = require('../src/services/gstr1.service');
const { validateGstr1Schema } = require('../src/utils/gstr1Validator');
const { TaxProProvider } = require('../src/services/providers/taxpro');
const FinaggMock = require('../src/services/finagg.mock');
const ReturnService = require('../src/services/return.service');

async function runTests() {
  console.log('--- Running GSTR-1 Tables 8, 14 & 15 Verification Tests ---');
  const supplierGstin = '06AABCU9603R1ZM';
  const period = '102026';

  // 1. Tax Calculator preserves taxPreference & forces 0% for non-taxable items
  const calc = calculateInvoiceTotals(
    [
      { name: 'Taxable Goods', quantity: 2, rate: 1000, gstRate: 18, taxPreference: 'TAXABLE' },
      { name: 'Nil Rated Item', quantity: 1, rate: 5000, gstRate: 18, taxPreference: 'NIL' },
      { name: 'Exempt Supply', quantity: 1, rate: 3000, gstRate: 12, taxPreference: 'EXEMPT' },
      { name: 'Non-GST Petrol', quantity: 1, rate: 2000, gstRate: 28, taxPreference: 'NON_GST' }
    ],
    supplierGstin,
    '06-Haryana'
  );
  assert.strictEqual(calc.calculatedItems[0].gstRate, 18);
  assert.strictEqual(calc.calculatedItems[0].taxPreference, 'TAXABLE');
  assert.strictEqual(calc.calculatedItems[1].gstRate, 0);
  assert.strictEqual(calc.calculatedItems[1].taxPreference, 'NIL');
  assert.strictEqual(calc.calculatedItems[1].totalTax, 0);
  assert.strictEqual(calc.calculatedItems[2].gstRate, 0);
  assert.strictEqual(calc.calculatedItems[2].taxPreference, 'EXEMPT');
  assert.strictEqual(calc.calculatedItems[3].gstRate, 0);
  assert.strictEqual(calc.calculatedItems[3].taxPreference, 'NON_GST');
  assert.strictEqual(calc.subTotal, 12000);
  assert.strictEqual(calc.totalTax, 360);
  console.log('✓ 1. taxCalculator preserves taxPreference and zeros GST on NIL/EXEMPT/NON_GST');

  // 2. Gstr1Service.preparePayload for Tables 8, 14 (clttx/paytx), 15 (b2b/b2c/urp2b/urp2c)
  const mockInvoices = [
    // Table 8: Intra B2B Nil + Exempt + Inter B2C Non-GST
    {
      _id: 'nil_b2b_intra',
      invoiceNumber: 'NIL/2026/01',
      invoiceDate: new Date('2026-10-03T10:00:00Z'),
      customerName: 'Haryana Registered Buyer',
      customerGstin: '06CCCCC1111C1Z2',
      placeOfSupply: '06-Haryana',
      status: 'Sent',
      subTotal: 15000,
      grandTotal: 15000,
      lineItems: [
        { name: 'Fresh Milk', hsnSac: '0401', gstRate: 0, taxPreference: 'EXEMPT', taxableAmount: 10000, unit: 'NOS', quantity: 1 },
        { name: 'Unbranded Grain', hsnSac: '1001', gstRate: 0, taxPreference: 'NIL', taxableAmount: 5000, unit: 'KGS', quantity: 1 }
      ]
    },
    {
      _id: 'nil_b2c_inter',
      invoiceNumber: 'NIL/2026/02',
      invoiceDate: new Date('2026-10-04T10:00:00Z'),
      customerName: 'Delhi Consumer',
      customerGstin: '',
      placeOfSupply: '07-Delhi',
      status: 'Sent',
      subTotal: 4000,
      grandTotal: 4000,
      lineItems: [
        { name: 'HSD Diesel', hsnSac: '2710', gstRate: 0, taxPreference: 'NON_GST', taxableAmount: 4000, unit: 'NOS', quantity: 1 }
      ]
    },
    // Table 14(a): Through ECO liable for TCS Sec 52 (stays in B2B AND enters supeco.clttx)
    {
      _id: 'sup_52_01',
      invoiceNumber: 'ECO52/2026/01',
      invoiceDate: new Date('2026-10-05T10:00:00Z'),
      customerName: 'Registered Store',
      customerGstin: '07DDDDD2222D1Z3',
      placeOfSupply: '07-Delhi',
      isEcommerce: true,
      ecomReportingTable: 'SUPECOM_52',
      ecomOperatorGstin: '29AABCU9603R1C1',
      status: 'Sent',
      subTotal: 20000,
      totalIgst: 3600,
      grandTotal: 23600,
      lineItems: [
        { name: 'Electronics', hsnSac: '8517', gstRate: 18, taxableAmount: 20000, igstAmount: 3600, unit: 'PCS', quantity: 1 }
      ]
    },
    // Table 14(b): Through ECO u/s 9(5) (supeco.paytx ONLY - must NOT enter b2b/b2cs)
    {
      _id: 'sup_95_01',
      invoiceNumber: 'ECO95S/2026/01',
      invoiceDate: new Date('2026-10-06T10:00:00Z'),
      customerName: 'Ride Rider',
      customerGstin: '',
      placeOfSupply: '06-Haryana',
      isEcommerce: true,
      ecomReportingTable: 'SUPECOM_95',
      ecomOperatorGstin: '27AABCU9603R1C2',
      status: 'Sent',
      subTotal: 1000,
      totalCgst: 25,
      totalSgst: 25,
      grandTotal: 1050,
      lineItems: [
        { name: 'Cab Ride', hsnSac: '9964', gstRate: 5, taxableAmount: 1000, cgstAmount: 25, sgstAmount: 25, unit: 'OTH', quantity: 1 }
      ]
    },
    // Table 15 (Operator u/s 9(5)) - all 4 sub-buckets (B2B, URP2B, B2C, URP2C)
    {
      _id: 'ecom_b2b_01',
      invoiceNumber: 'OPB2B/01',
      invoiceDate: new Date('2026-10-07T10:00:00Z'),
      customerName: 'Corporate Client',
      customerGstin: '07EEEEE3333E1Z4',
      placeOfSupply: '07-Delhi',
      isEcommerce: true,
      ecomReportingTable: 'ECOM_95',
      ecomSupplierGstin: '06FFFFF4444F1Z5',
      status: 'Sent',
      subTotal: 10000,
      totalIgst: 500,
      grandTotal: 10500,
      lineItems: [
        { name: 'Cloud Kitchen Catering', hsnSac: '9963', gstRate: 5, taxableAmount: 10000, igstAmount: 500, unit: 'OTH', quantity: 1 }
      ]
    },
    {
      _id: 'ecom_urp2b_01',
      invoiceNumber: 'OPU2B/01',
      invoiceDate: new Date('2026-10-08T10:00:00Z'),
      customerName: 'Registered Hotel Stay',
      customerGstin: '06GGGGG5555G1Z6',
      placeOfSupply: '06-Haryana',
      isEcommerce: true,
      ecomReportingTable: 'ECOM_95',
      ecomSupplierGstin: '',
      status: 'Sent',
      subTotal: 4000,
      totalCgst: 240,
      totalSgst: 240,
      grandTotal: 4480,
      lineItems: [
        { name: 'Budget Stay', hsnSac: '9963', gstRate: 12, taxableAmount: 4000, cgstAmount: 240, sgstAmount: 240, unit: 'OTH', quantity: 1 }
      ]
    },
    {
      _id: 'ecom_b2c_01',
      invoiceNumber: 'OPB2C/01',
      invoiceDate: new Date('2026-10-09T10:00:00Z'),
      customerName: 'Walkin Consumer',
      customerGstin: '',
      placeOfSupply: '06-Haryana',
      isEcommerce: true,
      ecomReportingTable: 'ECOM_95',
      ecomSupplierGstin: '06HHHHH6666H1Z7',
      status: 'Sent',
      subTotal: 2000,
      totalCgst: 50,
      totalSgst: 50,
      grandTotal: 2100,
      lineItems: [
        { name: 'Food Delivery', hsnSac: '9963', gstRate: 5, taxableAmount: 2000, cgstAmount: 50, sgstAmount: 50, unit: 'OTH', quantity: 1 }
      ]
    },
    {
      _id: 'ecom_urp2c_01',
      invoiceNumber: 'OPU2C/01',
      invoiceDate: new Date('2026-10-10T10:00:00Z'),
      customerName: 'Retail App User',
      customerGstin: '',
      placeOfSupply: '27-Maharashtra',
      isEcommerce: true,
      ecomReportingTable: 'ECOM_95',
      ecomSupplierGstin: '',
      status: 'Sent',
      subTotal: 3000,
      totalIgst: 150,
      grandTotal: 3150,
      lineItems: [
        { name: 'Unregistered Restaurant Delivery', hsnSac: '9963', gstRate: 5, taxableAmount: 3000, igstAmount: 150, unit: 'OTH', quantity: 1 }
      ]
    }
  ];

  const originalFind = Invoice.find;
  Invoice.find = () => ({
    sort: () => ({
      lean: async () => mockInvoices
    })
  });

  try {
    const prepared = await Gstr1Service.preparePayload('60d5ec49f1b2c8b1f8e4e1a1', supplierGstin, period);
    assert.doesNotThrow(
      () => validateGstr1Schema(prepared.payload),
      'Prepared Table 8/14/15 payload must pass strict GSTN schema validation'
    );

    // Verify Table 8 (NIL)
    assert(prepared.payload.nil && Array.isArray(prepared.payload.nil.inv), 'payload.nil.inv must exist');
    assert.strictEqual(prepared.sectionDetails.nil.length, 2, 'Two NIL invoices should appear in sectionDetails.nil');
    assert.strictEqual(prepared.summary.sections.nilAmount, 5000);
    assert.strictEqual(prepared.summary.sections.exptAmount, 10000);
    assert.strictEqual(prepared.summary.sections.ngsupAmount, 4000);

    // Verify Table 14 (SUPECOM)
    assert.strictEqual(prepared.payload.supeco.clttx.length, 1);
    assert.strictEqual(prepared.payload.supeco.paytx.length, 1);
    assert.strictEqual(prepared.sectionDetails.supeco.length, 2);
    // SUPECOM_52 stays in B2B, SUPECOM_95 excluded from B2CS/B2B
    assert.strictEqual(prepared.sectionDetails.b2b.length, 1, 'Only SUPECOM_52 should remain in regular B2B');
    assert.strictEqual(prepared.sectionDetails.b2cs.length, 0, 'SUPECOM_95 & ECOM_95 must NOT double count into B2CS');

    // Verify Table 15 (ECOM u/s 9(5))
    assert.strictEqual(prepared.payload.ecom.b2b.length, 1);
    assert.strictEqual(prepared.payload.ecom.urp2b.length, 1);
    assert.strictEqual(prepared.payload.ecom.b2c.length, 1);
    assert.strictEqual(prepared.payload.ecom.urp2c.length, 1);
    assert.strictEqual(prepared.sectionDetails.ecom.length, 4);
    console.log('✓ 2. Gstr1Service.preparePayload Tables 8, 14 & 15 build and pass validateGstr1Schema');
  } finally {
    Invoice.find = originalFind;
  }

  // 3. TaxProProvider.getGstr1Section & FinaggMock.getGstr1Section
  const nilMock = await FinaggMock.getGstr1Section(supplierGstin, period, 'NIL');
  const supecoMock = await FinaggMock.getGstr1Section(supplierGstin, period, 'SUPECOM');
  const ecomMock = await FinaggMock.getGstr1Section(supplierGstin, period, 'ECOM');
  assert(nilMock.nil.inv.length > 0);
  assert(supecoMock.supeco.clttx.length > 0);
  assert(ecomMock.ecom.urp2c.length > 0);

  const provider = new TaxProProvider({
    baseURL: 'https://gstsandbox.charteredinfo.com',
    aspid: 'TESTASP',
    password: 'TESTPWD',
    apiProfile: 'current'
  });
  provider.httpClient = {
    get: async (url, config) => {
      if (config.params.action === 'NIL') {
        return { data: { status_cd: '1', ...nilMock } };
      }
      if (config.params.action === 'SUPECOM') {
        return { data: { status_cd: '1', ...supecoMock } };
      }
      const err = new Error('No records');
      err.response = { data: { status_cd: '0', error: { error_cd: 'RET13509', message: 'No records found' } } };
      throw err;
    }
  };
  const liveNil = await provider.getGstr1Section(supplierGstin, period, 'NIL', {
    token: 'tok-123',
    username: 'user1'
  });
  const liveEmpty = await provider.getGstr1Section(supplierGstin, period, 'ECOM', {
    token: 'tok-123',
    username: 'user1'
  });
  assert.strictEqual(liveNil.nil.inv[0].nil_amt, 12000);
  assert.strictEqual(liveEmpty, null, 'Empty GSTN RET13509 section should return null gracefully');
  console.log('✓ 3. TaxProProvider.getGstr1Section & FinaggMock handle NIL/SUPECOM/ECOM and RET13509');

  // 4. ReturnService.mapGstr1 branch ordering (detailed payload + sec_sum must stay Branch 3)
  const combinedMapped = ReturnService.mapGstr1(
    {
      b2b: [],
      nil: nilMock.nil,
      supeco: supecoMock.supeco,
      ecom: ecomMock.ecom,
      sec_sum: [
        { sec_nm: 'NIL', ttl_rec: 1, ttl_nilsup: 12000, ttl_expt: 8000, ttl_ngsup: 2500 },
        { sec_nm: 'SUPECOM', ttl_rec: 1, ttl_val: 45000, ttl_cgst: 4050, ttl_sgst: 4050 },
        { sec_nm: 'ECOM', ttl_rec: 1, ttl_val: 20000, ttl_cgst: 500, ttl_sgst: 500 }
      ]
    },
    period,
    supplierGstin
  );
  assert.notStrictEqual(combinedMapped.summary, true, 'Combined detailed + sec_sum must not short-circuit to RETSUM summary');
  assert(combinedMapped.nil && combinedMapped.nil.inv.length === 1);
  assert(combinedMapped.supeco && combinedMapped.supeco.clttx.length === 1);
  assert(combinedMapped.ecom && combinedMapped.ecom.urp2c.length === 1);
  assert(Array.isArray(combinedMapped.sec_sum) && combinedMapped.sec_sum.length === 3);

  const retsumOnly = ReturnService.mapGstr1(
    {
      sec_sum: [
        { sec_nm: 'SUPECOM', ttl_rec: 1, ttl_val: 45000, ttl_cgst: 4050, ttl_sgst: 4050 },
        { sec_nm: 'ECOM', ttl_rec: 1, ttl_val: 20000, ttl_cgst: 500, ttl_sgst: 500 }
      ]
    },
    period,
    supplierGstin
  );
  assert.strictEqual(retsumOnly.summary, true, 'Pure RETSUM without section arrays must map via Branch 2');
  assert(retsumOnly.rows.some((r) => r.label.includes('14 -')));
  assert(retsumOnly.rows.some((r) => r.label.includes('15 -')));
  console.log('✓ 4. ReturnService.mapGstr1 handles detailed + sec_sum and RETSUM-only cleanly');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
