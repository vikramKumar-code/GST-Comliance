process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const XLSX = require(path.resolve(__dirname, '../../Frontend/node_modules/xlsx'));

const Invoice = require('../src/models/Invoice');
const ImportController = require('../src/controllers/import.controller');
const InvoiceController = require('../src/controllers/invoice.controller');
const Gstr1Service = require('../src/services/gstr1.service');
const Gstr3bService = require('../src/services/gstr3b.service');
const { validateGstr1Schema } = require('../src/utils/gstr1Validator');

async function runTests() {
  console.log('\n--- Running GST(eco) Table 14 (Table A TCS + Table B 9(5)) Tests ---');

  // 1. Model platform normalization
  assert.equal(Invoice.normalizeEcomPlatform('Amazon'), 'AMAZON');
  assert.equal(Invoice.normalizeEcomPlatform('Flipkart'), 'FLIPKART');
  assert.equal(Invoice.normalizeEcomPlatform('Meesho'), 'MEESHO');
  assert.equal(Invoice.normalizeEcomPlatform('Zomato'), 'ZOMATO');
  assert.equal(Invoice.normalizeEcomPlatform('Swiggy'), 'SWIGGY');
  console.log('✓ 1. Invoice.normalizeEcomPlatform handles all 5 GST(eco) platforms');

  // 2. Frontend multi-platform parser tests (Amazon, Flipkart, Meesho, Zomato, Swiggy)
  const parserUrl = pathToFileURL(
    path.resolve(__dirname, '../../Frontend/src/utils/gstEcoParsers.js')
  ).href;
  const {
    GST_ECO_PLATFORMS,
    parseGstEcoWorkbook,
    computePlatformTable14Summary
  } = await import(parserUrl);

  assert.equal(GST_ECO_PLATFORMS.filter((p) => p.tableGroup === 'A').length, 3);
  assert.equal(GST_ECO_PLATFORMS.filter((p) => p.tableGroup === 'B').length, 2);

  // Amazon (Table A - SUPECOM_52) with Shipment + Refund
  const amzWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    amzWb,
    XLSX.utils.json_to_sheet([
      {
        'Invoice Number': 'AMZ-001',
        'Order Date': '10-11-2026',
        'Transaction Type': 'Shipment',
        'Ship To State': 'Haryana',
        'Tax Exclusive Gross': 1000,
        'IGST Tax': 0,
        'CGST Tax': 90,
        'SGST Tax': 90,
        'Marketplace TCS GSTIN': '06AACCA0000A1Z5'
      },
      {
        'Invoice Number': 'AMZ-CN1',
        'Order Date': '15-11-2026',
        'Transaction Type': 'Refund',
        'Ship To State': 'Haryana',
        'Tax Exclusive Gross': -200,
        'IGST Tax': 0,
        'CGST Tax': -18,
        'SGST Tax': -18,
        'Marketplace TCS GSTIN': '06AACCA0000A1Z5'
      }
    ]),
    'Amazon_MTR'
  );
  const amzParsed = parseGstEcoWorkbook(amzWb, XLSX, 'AMAZON', {
    period: '112026',
    sellerGstin: '06APNPJ5509D1Z0'
  });
  assert.equal(amzParsed.rows.length, 2);
  assert.equal(amzParsed.rows[0].ecomReportingTable, 'SUPECOM_52');
  assert.equal(amzParsed.rows[0].ecomPlatform, 'AMAZON');
  assert.equal(amzParsed.rows[1].documentType, 'CREDIT_NOTE');
  const amzSummary = computePlatformTable14Summary(amzParsed.rows, 'AMAZON');
  assert.equal(amzSummary.netTaxable, 800);
  assert.equal(amzSummary.totalTax, 144);
  console.log('✓ 2. Amazon MTR shipment + refund parsed cleanly into Table 14(a) SUPECOM_52');

  // Meesho (Table A - SUPECOM_52)
  const mshWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    mshWb,
    XLSX.utils.json_to_sheet([
      {
        'Order Number': 'MSH-101',
        'Order Date': '12-11-2026',
        'Order Status': 'Delivered',
        'End Customer State New': 'Delhi',
        'Total Taxable Sale Value': 500,
        'GST Rate': 12,
        'IGST': 60,
        'CGST': 0,
        'SGST': 0,
        'Meesho GSTIN': '06AACCM0000M1Z2'
      }
    ]),
    'Meesho_Sales'
  );
  const mshParsed = parseGstEcoWorkbook(mshWb, XLSX, 'MEESHO', {
    period: '112026',
    sellerGstin: '06APNPJ5509D1Z0'
  });
  assert.equal(mshParsed.rows[0].ecomReportingTable, 'SUPECOM_52');
  assert.equal(mshParsed.rows[0].placeOfSupply, '07');
  assert.equal(mshParsed.rows[0].igstAmount, 60);
  console.log('✓ 3. Meesho sales parsed cleanly into Table 14(a) SUPECOM_52');

  // Zomato & Swiggy (Table B - SUPECOM_95)
  const zmtWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    zmtWb,
    XLSX.utils.json_to_sheet([
      {
        'Order ID': 'ZMT-501',
        'Order Date': '14-11-2026',
        'Net Order Value': 1000,
        'GST %': 5,
        'Zomato GSTIN': '06AABCZ0000Z1Z9'
      }
    ]),
    'Zomato_95'
  );
  const zmtParsed = parseGstEcoWorkbook(zmtWb, XLSX, 'ZOMATO', {
    period: '112026',
    sellerGstin: '06APNPJ5509D1Z0'
  });
  assert.equal(zmtParsed.rows[0].ecomReportingTable, 'SUPECOM_95');
  assert.equal(zmtParsed.rows[0].cgstAmount, 25);
  assert.equal(zmtParsed.rows[0].sgstAmount, 25);

  const swgWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    swgWb,
    XLSX.utils.json_to_sheet([
      {
        'Order ID': 'SWG-901',
        'Order Date': '18-11-2026',
        'Item Total': 600,
        'GST Rate': 5,
        'Swiggy GSTIN': '06AABCS0000S1Z1'
      }
    ]),
    'Swiggy_95'
  );
  const swgParsed = parseGstEcoWorkbook(swgWb, XLSX, 'SWIGGY', {
    period: '112026',
    sellerGstin: '06APNPJ5509D1Z0'
  });
  assert.equal(swgParsed.rows[0].ecomReportingTable, 'SUPECOM_95');
  assert.equal(swgParsed.rows[0].cgstAmount, 15);
  assert.equal(swgParsed.rows[0].sgstAmount, 15);
  console.log('✓ 4. Zomato & Swiggy 9(5) parsed cleanly into Table 14(b) SUPECOM_95');

  // 5. Verify Gstr1Service & Gstr3bService Table 14(a) + 14(b) payload + tax separation
  const allImportedDocs = [...amzParsed.rows, ...mshParsed.rows, ...zmtParsed.rows, ...swgParsed.rows].map((r, i) => ({
    _id: `inv-${i}`,
    invoiceNumber: r.invoiceNumber,
    invoiceDate: new Date(r.invoiceDate),
    documentType: r.documentType,
    customerName: r.customerName,
    customerGstin: '',
    placeOfSupply: r.placeOfSupply,
    subTotal: r.taxableAmount,
    totalIgst: r.igstAmount,
    totalCgst: r.cgstAmount,
    totalSgst: r.sgstAmount,
    totalCess: 0,
    totalTax: r.igstAmount + r.cgstAmount + r.sgstAmount,
    grandTotal: r.totalAmount,
    status: 'Sent',
    isEcommerce: true,
    ecomPlatform: r.ecomPlatform,
    ecomReportingTable: r.ecomReportingTable,
    ecomOperatorGstin: r.ecomOperatorGstin,
    lineItems: [
      {
        name: r.itemName,
        hsnSac: r.hsnSac,
        unit: r.unit,
        quantity: r.quantity,
        taxableAmount: r.taxableAmount,
        gstRate: r.gstRate,
        igstAmount: r.igstAmount,
        cgstAmount: r.cgstAmount,
        sgstAmount: r.sgstAmount,
        cessAmount: 0,
        taxPreference: 'TAXABLE'
      }
    ]
  }));

  const origInvFind = Invoice.find;
  const origBillFind = require('../src/models/Bill').find;
  const origDocSeriesFind = require('../src/models/Gstr1DocSeries').find;

  Invoice.find = () => ({
    sort: () => ({ lean: async () => allImportedDocs }),
    lean: async () => allImportedDocs
  });
  require('../src/models/Bill').find = () => ({ lean: async () => [] });
  require('../src/models/Gstr1DocSeries').find = () => ({ sort: () => ({ lean: async () => [] }) });

  try {
    const g1 = await Gstr1Service.preparePayload('ws-eco', '06APNPJ5509D1Z0', '112026');
    assert.equal(g1.payload.supeco.clttx.length, 2, 'Table 14(a) clttx must contain Amazon + Meesho');
    assert.equal(g1.payload.supeco.paytx.length, 2, 'Table 14(b) paytx must contain Zomato + Swiggy');

    const amzRow = g1.payload.supeco.clttx.find((x) => x.etin === '06AACCA0000A1Z5');
    assert.equal(amzRow.suppval, 800);
    assert.equal(amzRow.cgst, 72);
    assert.equal(amzRow.sgst, 72);

    const zmtRow = g1.payload.supeco.paytx.find((x) => x.etin === '06AABCZ0000Z1Z9');
    assert.equal(zmtRow.suppval, 1000);

    // Table 14(b) 9(5) supplies must NOT appear in B2CS
    const b2csTaxable = (g1.payload.b2cs || []).reduce((s, r) => s + Number(r.txval || 0), 0);
    assert.equal(b2csTaxable, 1300, 'B2CS must include Amazon(800)+Meesho(500)=1300 and exclude Zomato/Swiggy 9(5)');

    validateGstr1Schema(g1.payload);
    console.log('✓ 5. Gstr1Service supeco.clttx + supeco.paytx pass official GSTN schema without 9(5) B2CS leakage');

    // Verify per-card / single-platform GSTR-1 prepare scoping (only clicked card's data!)
    const meeshoOnly = await Gstr1Service.preparePayload('ws-eco', '06APNPJ5509D1Z0', '112026', {
      ecomPlatform: 'MEESHO'
    });
    assert.equal(meeshoOnly.payload.supeco.clttx.length, 1, 'Meesho-scoped GSTR-1 must only contain Meesho clttx');
    assert.equal(meeshoOnly.payload.supeco.clttx[0].etin, '06AACCM0000M1Z2');
    assert.equal(meeshoOnly.payload.supeco.paytx, undefined, 'Meesho-scoped GSTR-1 must exclude Zomato/Swiggy 9(5)');
    assert.equal(meeshoOnly.payload.b2cs.reduce((s, r) => s + Number(r.txval || 0), 0), 500);
    validateGstr1Schema(meeshoOnly.payload);
    console.log('✓ 5b. Gstr1Service ecomPlatform scoping prepares ONLY the selected card platform');

    const g3b = await Gstr3bService.preparePayload('ws-eco', '06APNPJ5509D1Z0', '112026');
    // Seller GSTR-3B 3.1(a) outward taxable = 1300 (Amazon+Meesho); 3.1.1(ii) eco_reg_sup = 1600 (Zomato+Swiggy)
    assert.equal(g3b.payload.sup_details.osup_det.txval, 1300);
    assert.equal(g3b.payload.eco_dtls.eco_reg_sup.txval, 1600);
    console.log('✓ 6. Gstr3bService isolates Zomato/Swiggy 9(5) into eco_reg_sup (3.1.1(ii)) with zero seller tax');
  } finally {
    Invoice.find = origInvFind;
    require('../src/models/Bill').find = origBillFind;
    require('../src/models/Gstr1DocSeries').find = origDocSeriesFind;
  }

  // Ensure controllers load cleanly + regression check for qty rounding, long order IDs & tax head normalization
  assert.equal(typeof ImportController.importInvoices, 'function');
  assert.equal(typeof InvoiceController.deleteAllInvoices, 'function');

  const { calculateInvoiceTotals } = require('../src/utils/taxCalculator');
  const oddQtyCalc = calculateInvoiceTotals(
    [{ name: 'Pack of 3', quantity: 3, rate: 33.33, taxableAmount: 100, gstRate: 18 }],
    '06APNPJ5509D1Z0',
    '06'
  );
  assert.equal(oddQtyCalc.subTotal, 100, 'Explicit taxableAmount within rounding tolerance must stay 100.00');

  const edgeWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    edgeWb,
    XLSX.utils.json_to_sheet([
      {
        'Order ID': '402-1234567-8901234',
        'Invoice Date': '2026-11-18',
        'Quantity': 3,
        'Tax Exclusive Gross': 100,
        'IGST Amount': 18, // mistakenly put in IGST for intra-state POS 06
        'Ship To State': 'Haryana',
        'Amazon GSTIN': '06AACCA0000A1Z5'
      },
      {
        'Order ID': '402-1234567-8901999',
        'Invoice Date': '2026-11-18',
        'Quantity': 1,
        'Tax Exclusive Gross': 200,
        'IGST Amount': 36,
        'Ship To State': 'Delhi',
        'Amazon GSTIN': '06AACCA0000A1Z5'
      }
    ]),
    'EdgeCases'
  );
  const edgeParsed = parseGstEcoWorkbook(edgeWb, XLSX, 'AMAZON', {
    period: '112026',
    sellerGstin: '06APNPJ5509D1Z0'
  });
  assert.notEqual(edgeParsed.rows[0].invoiceNumber, edgeParsed.rows[1].invoiceNumber, 'Long 19-char Amazon order IDs must not collide on prefix');
  assert.equal(edgeParsed.rows[0].rate, 0, 'rate=0 preserves exact taxableAmount across backend calculateInvoiceTotals');
  assert.equal(edgeParsed.rows[0].cgstAmount, 9, 'Intra-state POS 06 must normalize IGST 18 -> CGST 9');
  assert.equal(edgeParsed.rows[0].sgstAmount, 9, 'Intra-state POS 06 must normalize IGST 18 -> SGST 9');
  assert.equal(edgeParsed.rows[0].igstAmount, 0);
  console.log('✓ 7. Edge-case guards (qty=3 rounding, 19-char order ID uniqueness, POS tax head split) passed');

  console.log('\n🎉 ALL GST(eco) TABLE 14 TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ TEST FAILED:', err);
  process.exit(1);
});

