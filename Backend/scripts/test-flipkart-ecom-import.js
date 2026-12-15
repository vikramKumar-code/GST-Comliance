process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const mongoose = require('mongoose');
const XLSX = require(path.resolve(__dirname, '../../Frontend/node_modules/xlsx'));

const { extractStateCode, calculateInvoiceTotals } = require('../src/utils/taxCalculator');
const ImportService = require('../src/services/import.service');
const Gstr1Service = require('../src/services/gstr1.service');
const Gstr3bService = require('../src/services/gstr3b.service');
const { validateGstr1Schema } = require('../src/utils/gstr1Validator');
const { TaxProProvider } = require('../src/services/providers/taxpro');
const Invoice = require('../src/models/Invoice');
const Bill = require('../src/models/Bill');
const Customer = require('../src/models/Customer');
const Gstr1DocSeries = require('../src/models/Gstr1DocSeries');

const FLIPKART_CSV = `Report for GSTR-1 and GSTR-8 Return Filing,,,,
What is the use of this report?,,,,
"This report contains exact same columns and information which are required to be uploaded into GST portal by Sellers on 10th of every month. 
Each report sheet exactly tells you where the corresponding data needs to be uploaded into GST Portal (under which section and which GSTR form)",,,,
,,,,
Return Name,Return Due date,Section,Sheet Name,Reporting Purpose
GSTR-1,10th of next month,5B,Section 5B in GSTR-1,Reporting of all B2C interstate sales - ONLY for the invoice value greater than Rs. 2.5 Lakhs per invoice.
GSTR-1,10th of next month,7(A)(2),Section 7(A)(2) in GSTR-1,Reportig of all intrastate (local sales) B2C supply of goods
GSTR-1,10th of next month,7(B)(2),Section 7(B)(2) in GSTR-1,Reporting all inter-state B2C supply of goods EXCLUDING invoices having value per invoice above Rs.2.50 Lakh
GSTR-1,10th of next month,13,Section 13 in GSTR-1,Reporting of invoice series details for B2C Invoice issued by seller through 'Flipkart.com'
GSTR-1,10th of next month,12,Section 12 in GSTR-1,HSN wise summary of B2C Goods supplies made through 'Flipkart.com'
GSTR-1,10th of next month,10A(1)/10B(2),Section 10A(1) in GSTR-1/Section 10(B)1 in GSTR-1,Reporting of amended sales information for priori periods
GSTR-8,10th of next month,3,Section 3 in GSTR-8,Flipkart will report HSN level sales detail on GSTN portal before 10th of next month. It will be auto populated in Section C of GSTR 2A for sellers
GSTIN,Delivered State (PoS),Invoice Number,Invoice Date,Invoice Amount Rs.,IGST %,Taxable Value Rs.,IGST Amount Rs.,Cess %,"CESS
Amount Rs."
GSTIN,Gross Taxable Value Rs.,Taxable Sales Return Value Rs.,Aggregate Taxable Value Rs.,CGST %,CGST Amount Rs.,SGST/UT %,SGST /UT Amount Rs.,Cess %,CESS Amount Rs.
06APNPJ5509D1Z0,1372.38,1372.38,0.0,2.5,0.0,2.5,0.0,0.0,0.0
GSTIN,Gross Taxable Value Rs.,Taxable Sales Return Value Rs.,Aggregate Taxable Value Rs.,IGST %,IGST Amount Rs.,Cess %,CESS Amount Rs.,Delivered State (PoS),Delivered State Code
06APNPJ5509D1Z0,1372.38,1372.38,0.0,5.0,0.0,0.0,0.0,Rajasthan,IN-RJ
06APNPJ5509D1Z0,1372.38,0.0,1372.38,5.0,68.62,0.0,0.0,Gujarat,IN-GJ
06APNPJ5509D1Z0,2205.71,2205.71,0.0,5.0,0.0,0.0,0.0,Uttar Pradesh,IN-UP
06APNPJ5509D1Z0,1372.38,1372.38,0.0,5.0,0.0,0.0,0.0,West Bengal,IN-WB
06APNPJ5509D1Z0,1372.38,0.0,1372.38,5.0,68.62,0.0,0.0,Dadra and Nagar Haveli,IN-DN
GSTIN,Invoice Series From,"Invoice Series 
To",Total Number of Invoices,Cancelled if any,Net invoices Issued
06APNPJ5509D1Z0,LWAFJ66270000002,LWAFJ66270000007,6,0,6
GSTIN,HSN Number,Total Quantity in Nos.,"Total
 Value Rs.",Total Taxable Value Rs.,IGST Amount Rs.,CGST Amount Rs.,SGST Amount Rs.,Cess Rs.
06APNPJ5509D1Z0,4911,2.0,16160.0,2744.76,137.24,0.0,0.0,0.0
GSTIN,Seller ID issued by Flipkart.Com,GSTIN of Flipkart.Com,Gross Taxable Value Rs.,Taxable Sales Return Value Rs.,Net Taxable Value,TCS %,TCS IGST amount Rs.,TCS CGST amount Rs.,TCS SGST amount Rs.,IGST Amount Rs.,CGST Amount Rs.,SGST Amount Rs.,"Invoice Qty
(Net)"
06APNPJ5509D1Z0,785ff3d324cc4c5e,06AACCF0683K1ZL,2744.76,0.0,2744.76,0.5,13.724000000000002,0.0,0.0,137.24,0.0,0.0,2
GSTIN,Taxable Value Rs.,CGST %,CGST Amount Rs.,SGST/UT %,SGST /UT Amount Rs.,CESS Amount Rs.,Amended Period
GSTIN,Aggregate Taxable Value Rs.,IGST %,IGST Amount Rs.,CESS Amount Rs.,Delivered State (PoS),Delivered State Code,Amended Period`;

function makeMultiSheetFlipkartWorkbook() {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['Report for GSTR-1 and GSTR-8 Return Filing'],
    ['Return Name', 'Return Due date', 'Section', 'Sheet Name', 'Reporting Purpose'],
    ['GSTR-1', '10th of next month', '7(B)(2)', 'Section 7(B)(2) in GSTR-1', 'Inter-state B2C']
  ]), 'Index');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['GSTIN', 'Gross Taxable Value Rs.', 'Taxable Sales Return Value Rs.', 'Aggregate Taxable Value Rs.', 'IGST %', 'IGST Amount Rs.', 'Cess %', 'CESS Amount Rs.', 'Delivered State (PoS)', 'Delivered State Code'],
    ['06APNPJ5509D1Z0', 1372.38, 0, 1372.38, 5.0, 68.62, 0, 0, 'Gujarat', 'IN-GJ'],
    ['06APNPJ5509D1Z0', 1372.38, 0, 1372.38, 5.0, 68.62, 0, 0, 'Dadra and Nagar Haveli', 'IN-DN']
  ]), 'Section 7(B)(2) in GSTR-1');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['GSTIN', 'Invoice Series From', 'Invoice Series \nTo', 'Total Number of Invoices', 'Cancelled if any', 'Net invoices Issued'],
    ['06APNPJ5509D1Z0', 'LWAFJ66270000002', 'LWAFJ66270000007', 6, 0, 6]
  ]), 'Section 13 in GSTR-1');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['GSTIN', 'HSN Number', 'Total Quantity in Nos.', 'Total\n Value Rs.', 'Total Taxable Value Rs.', 'IGST Amount Rs.', 'CGST Amount Rs.', 'SGST Amount Rs.', 'Cess Rs.'],
    ['06APNPJ5509D1Z0', '4911', 2.0, 16160.0, 2744.76, 137.24, 0, 0, 0]
  ]), 'Section 12 in GSTR-1');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['GSTIN', 'Seller ID issued by Flipkart.Com', 'GSTIN of Flipkart.Com', 'Gross Taxable Value Rs.', 'Taxable Sales Return Value Rs.', 'Net Taxable Value', 'TCS %', 'TCS IGST amount Rs.', 'TCS CGST amount Rs.', 'TCS SGST amount Rs.', 'IGST Amount Rs.', 'CGST Amount Rs.', 'SGST Amount Rs.', 'Invoice Qty\n(Net)'],
    ['06APNPJ5509D1Z0', '785ff3d324cc4c5e', '06AACCF0683K1ZL', 2744.76, 0, 2744.76, 0.5, 13.724, 0, 0, 137.24, 0, 0, 2]
  ]), 'Section 3 in GSTR-8');
  return wb;
}

async function runTests() {
  console.log('\n--- Running Flipkart E-Commerce Import & GSTR-1 Verification Tests ---');

  // 1. State resolver
  assert.strictEqual(extractStateCode('IN-GJ'), '24');
  assert.strictEqual(extractStateCode('IN-DN'), '26');
  assert.strictEqual(extractStateCode('Dadra and Nagar Haveli'), '26');
  assert.strictEqual(extractStateCode('Gujarat'), '24');
  assert.strictEqual(extractStateCode('IN-RJ'), '08');
  assert.strictEqual(extractStateCode('IN-UP'), '09');
  assert.strictEqual(extractStateCode('IN-WB'), '19');

  const cessCalc = calculateInvoiceTotals(
    [{ name: 'Packaged Good', quantity: 1, rate: 1000, gstRate: 18, cessAmount: 50 }],
    '06APNPJ5509D1Z0',
    '24'
  );
  assert.strictEqual(cessCalc.totalCess, 50);
  assert.strictEqual(cessCalc.totalTax, 230);
  console.log('✓ 1. State ISO/name lookup and explicit cess handling verified');

  // 2. Parse both CSV export & multi-sheet XLSX via Frontend flipkartImportParser
  const parserUrl = pathToFileURL(path.resolve(__dirname, '../../Frontend/src/utils/flipkartImportParser.js')).href;
  const { parseFlipkartGstrReport, buildFlipkartImportPayload } = await import(parserUrl);

  const csvWb = XLSX.read(FLIPKART_CSV, { type: 'string' });
  const csvReport = parseFlipkartGstrReport(csvWb, XLSX);
  assert(csvReport, 'Concatenated Flipkart CSV must be detected');
  assert.strictEqual(csvReport.sellerGstin, '06APNPJ5509D1Z0');
  assert.strictEqual(csvReport.operatorGstin, '06AACCF0683K1ZL');
  assert.strictEqual(csvReport.totals.netTaxable, 2744.76);
  assert.strictEqual(csvReport.totals.netTax, 137.24);
  assert.strictEqual(csvReport.hsnRows[0].hsn, '4911');
  assert.strictEqual(csvReport.docSeriesRows[0].from, 'LWAFJ66270000002');
  assert.strictEqual(csvReport.docSeriesRows[0].to, 'LWAFJ66270000007');

  const multiWb = makeMultiSheetFlipkartWorkbook();
  const multiReport = parseFlipkartGstrReport(multiWb, XLSX);
  assert(multiReport, 'Multi-sheet Flipkart XLSX must be detected');
  assert.strictEqual(multiReport.totals.netTaxable, 2744.76);

  // Clipped !ref regression (e.g. Java/POI XLSX exports writing <dimension ref="A1"/>)
  const clippedWb = makeMultiSheetFlipkartWorkbook();
  clippedWb.Sheets['Section 7(B)(2) in GSTR-1']['!ref'] = 'A1:A1';
  clippedWb.Sheets['Section 12 in GSTR-1']['!ref'] = 'A1';
  const clippedReport = parseFlipkartGstrReport(clippedWb, XLSX);
  assert(clippedReport && clippedReport.isEmpty === false, 'Clipped !ref worksheets must still read full cell coordinates');
  assert.strictEqual(clippedReport.totals.netTaxable, 2744.76);
  assert.strictEqual(clippedReport.hsnRows[0].hsn, '4911');

  // Empty/NIL Flipkart workbook with Index sheet must still be detected as isEmpty=true instead of falling back to Index rows
  const emptyFkWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    emptyFkWb,
    XLSX.utils.aoa_to_sheet([
      ['Report for GSTR-1 and GSTR-8 Return Filing'],
      ['What is the use of this report?'],
      ['Return Name', 'Sheet Name', 'Reporting Purpose']
    ]),
    'Index'
  );
  const emptyFkReport = parseFlipkartGstrReport(emptyFkWb, XLSX);
  assert(emptyFkReport && emptyFkReport.isEmpty === true, 'Empty Flipkart workbook must not fall back to regular sheet parser');

  const built = buildFlipkartImportPayload(csvReport, { period: '112026' });
  assert.strictEqual(built.rows.length, 2, 'Only positive net rows (GJ & DN) should materialize as invoices');
  assert.strictEqual(built.rows[0].placeOfSupply, '24');
  assert.strictEqual(built.rows[1].placeOfSupply, '26');
  assert.strictEqual(built.rows[0].ecomReportingTable, 'SUPECOM_52');
  assert.strictEqual(built.rows[0].ecomOperatorGstin, '06AACCF0683K1ZL');
  assert.strictEqual(built.rows[0].hsnSac, '4911');
  assert.strictEqual(built.rows[0].quantity + built.rows[1].quantity, 2);
  assert.strictEqual(built.docSeries.length, 1);
  console.log('✓ 2. Flipkart CSV & multi-sheet XLSX parser verified (totals, HSN, E-Com, Table 13 series)');

  // 3. ImportService + idempotent dedupe + Gstr1DocSeries + Gstr1Service integration
  const storedInvoices = [];
  const storedCustomers = [];
  const storedDocSeries = [];

  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

  const origInvFind = Invoice.find;
  const origInvCreate = Invoice.create;
  const origCustFind = Customer.find;
  const origCustCreate = Customer.create;
  const origSeriesFindOneAndUpdate = Gstr1DocSeries.findOneAndUpdate;
  const origSeriesFind = Gstr1DocSeries.find;

  try {
    Invoice.find = (filter = {}) => {
      let data = [...storedInvoices];
      if (filter.invoiceNumber?.$in) {
        const set = new Set(filter.invoiceNumber.$in);
        data = data.filter((i) => set.has(i.invoiceNumber));
      }
      return {
        select: () => ({ lean: () => Promise.resolve(data) }),
        sort: () => ({ lean: () => Promise.resolve(data) }),
        lean: () => Promise.resolve(data)
      };
    };

    Invoice.create = async (doc) => {
      const created = {
        _id: `inv_${storedInvoices.length + 1}`,
        ...doc
      };
      storedInvoices.push(created);
      return created;
    };

    Customer.find = () => ({
      lean: () => Promise.resolve(storedCustomers)
    });

    Customer.create = async (doc) => {
      const created = { _id: `cust_${storedCustomers.length + 1}`, ...doc };
      storedCustomers.push(created);
      return created;
    };

    Gstr1DocSeries.findOneAndUpdate = async (query, update) => {
      const idx = storedDocSeries.findIndex(
        (d) =>
          d.workspaceId === query.workspaceId &&
          d.gstin === query.gstin &&
          d.period === query.period &&
          d.source === query.source &&
          d.docNum === query.docNum &&
          d.from === query.from &&
          d.to === query.to
      );
      const record = { ...(update.$set || {}) };
      if (idx >= 0) storedDocSeries[idx] = record;
      else storedDocSeries.push(record);
      return record;
    };

    Gstr1DocSeries.find = (query = {}) => ({
      lean: () => Promise.resolve(
        storedDocSeries.filter(
          (d) =>
            d.workspaceId === query.workspaceId &&
            d.gstin === query.gstin &&
            d.period === query.period
        )
      )
    });

    // Regression: Even when workspace supplierGstin is empty (''), explicit IGST from Flipkart import must be preserved and docSeries must fall back to options.sellerGstin
    const noGstinImport = await ImportService.importInvoices(
      'ws_fk_empty_gstin',
      '',
      built.rows,
      { skipDuplicates: true, docSeries: built.docSeries, sellerGstin: '06APNPJ5509D1Z0' }
    );
    assert.strictEqual(noGstinImport.importedCount, 2);
    assert.strictEqual(noGstinImport.docSeriesImportedCount, 1);
    assert.strictEqual(storedInvoices[0].totalIgst, 68.62);
    assert.strictEqual(storedInvoices[0].totalCgst, 0);
    assert.strictEqual(storedInvoices[0].totalSgst, 0);
    assert.strictEqual(storedInvoices[0].totalTax, 68.62);
    assert.strictEqual(storedInvoices[0].grandTotal, 1441);
    storedInvoices.length = 0;
    storedCustomers.length = 0;
    storedDocSeries.length = 0;

    const firstImport = await ImportService.importInvoices(
      'ws_fk_test',
      '06APNPJ5509D1Z0',
      built.rows,
      { skipDuplicates: true, docSeries: built.docSeries }
    );
    assert.strictEqual(firstImport.importedCount, 2);
    assert.strictEqual(firstImport.skippedCount, 0);
    assert.strictEqual(firstImport.docSeriesImportedCount, 1);

    // Re-import must create 0 duplicates
    const secondImport = await ImportService.importInvoices(
      'ws_fk_test',
      '06APNPJ5509D1Z0',
      built.rows,
      { skipDuplicates: true, docSeries: built.docSeries }
    );
    assert.strictEqual(secondImport.importedCount, 0);
    assert.strictEqual(secondImport.skippedCount, 2);
    assert.strictEqual(storedInvoices.length, 2);

    const prepared = await Gstr1Service.preparePayload('ws_fk_test', '06APNPJ5509D1Z0', '112026');
    assert.doesNotThrow(() => {
      Gstr1Service.validateFilingPayload(prepared);
      validateGstr1Schema(prepared.payload);
    }, 'Prepared Flipkart GSTR-1 payload must validate strictly against RETSAVE schema');

    // Table 7 B2CS check
    assert.strictEqual(prepared.payload.b2cs.length, 2);
    const b2csTxval = prepared.payload.b2cs.reduce((s, r) => s + r.txval, 0);
    const b2csIgst = prepared.payload.b2cs.reduce((s, r) => s + r.iamt, 0);
    assert.strictEqual(Math.round(b2csTxval * 100) / 100, 2744.76);
    assert.strictEqual(Math.round(b2csIgst * 100) / 100, 137.24);

    // Table 12 HSN check
    assert.strictEqual(prepared.payload.hsn.hsn_b2c.length, 1);
    assert.strictEqual(prepared.payload.hsn.hsn_b2c[0].hsn_sc, '4911');
    assert.strictEqual(prepared.payload.hsn.hsn_b2c[0].uqc, 'NOS');
    assert.strictEqual(prepared.payload.hsn.hsn_b2c[0].qty, 2);
    assert.strictEqual(prepared.payload.hsn.hsn_b2c[0].txval, 2744.76);
    assert.strictEqual(prepared.payload.hsn.hsn_b2c[0].iamt, 137.24);

    // Table 13 Doc Series check (must use imported Flipkart range, NOT FK112026...)
    assert.strictEqual(prepared.payload.doc_issue.doc_det[0].docs.length, 1);
    assert.strictEqual(prepared.payload.doc_issue.doc_det[0].docs[0].from, 'LWAFJ66270000002');
    assert.strictEqual(prepared.payload.doc_issue.doc_det[0].docs[0].to, 'LWAFJ66270000007');
    assert.strictEqual(prepared.payload.doc_issue.doc_det[0].docs[0].totnum, 6);
    assert.strictEqual(prepared.payload.doc_issue.doc_det[0].docs[0].net_issue, 6);

    // Table 14(a) SUPECOM_52 check
    assert.strictEqual(prepared.payload.supeco.clttx.length, 1);
    assert.strictEqual(prepared.payload.supeco.clttx[0].etin, '06AACCF0683K1ZL');
    assert.strictEqual(prepared.payload.supeco.clttx[0].suppval, 2744.76);
    assert.strictEqual(prepared.payload.supeco.clttx[0].igst, 137.24);
    console.log('✓ 3. ImportService + Gstr1Service built exact GSTR-1 Table 7, 12, 13, 14(a) without duplicates');

    // GSTR-3B verification on imported Flipkart SUPECOM_52 invoices (Table 3.1(a) + Table 3.2 unreg_details + Rule 88A)
    const origBillFind = Bill.find;
    Bill.find = () => ({ lean: async () => [] });
    try {
      const g3bPrepared = await Gstr3bService.preparePayload('ws_fk_test', '06APNPJ5509D1Z0', '112026');
      assert.strictEqual(g3bPrepared.isNil, false);
      assert.strictEqual(g3bPrepared.payload.sup_details.osup_det.txval, 2744.76);
      assert.strictEqual(g3bPrepared.payload.sup_details.osup_det.iamt, 137.24);
      assert.strictEqual(g3bPrepared.payload.eco_dtls, undefined, 'SUPECOM_52 must not route to Table 3.1.1');
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details.length, 2, 'Table 3.2 unreg_details must include Gujarat (24) & Dadra (26)');
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details[0].pos, '24');
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details[0].txval, 1372.38);
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details[0].iamt, 68.62);
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details[1].pos, '26');
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details[1].txval, 1372.38);
      assert.strictEqual(g3bPrepared.payload.inter_sup.unreg_details[1].iamt, 68.62);
      assert.strictEqual(g3bPrepared.offsetPayload.pdcash[0].ipd, 137.24);
      console.log('✓ 3b. Gstr3bService verified Table 3.1(a), Table 3.2 inter-state unreg POS (24 & 26), and Rule 88A offset');
    } finally {
      Bill.find = origBillFind;
    }

    // 4. Credit Note netting for SUPECOM_52 + Missing ETIN blocking
    storedInvoices.push({
      _id: 'inv_cn_1',
      invoiceNumber: 'CN-FK-01',
      documentType: 'CREDIT_NOTE',
      invoiceDate: new Date('2026-11-28T06:30:00Z'),
      customerGstin: '',
      placeOfSupply: '24',
      status: 'Sent',
      ecomReportingTable: 'SUPECOM_52',
      ecomOperatorGstin: '06AACCF0683K1ZL',
      subTotal: 500,
      totalIgst: 25,
      totalCgst: 0,
      totalSgst: 0,
      totalCess: 0,
      grandTotal: 525,
      lineItems: [{
        name: 'Flipkart Return',
        hsnSac: '4911',
        unit: 'NOS',
        quantity: 1,
        gstRate: 5,
        taxableAmount: 500,
        igstAmount: 25
      }]
    });

    const netPrepared = await Gstr1Service.preparePayload('ws_fk_test', '06APNPJ5509D1Z0', '112026');
    assert.strictEqual(netPrepared.payload.supeco.clttx[0].suppval, 2244.76);
    assert.strictEqual(netPrepared.payload.supeco.clttx[0].igst, 112.24);

    // Invalid ETIN on SUPECOM_95 must throw in validateFilingPayload
    storedInvoices.push({
      _id: 'inv_bad_supeco',
      invoiceNumber: 'BAD-SUP-01',
      documentType: 'INVOICE',
      invoiceDate: new Date('2026-11-28T06:30:00Z'),
      customerGstin: '',
      placeOfSupply: '24',
      status: 'Sent',
      ecomReportingTable: 'SUPECOM_95',
      ecomOperatorGstin: '',
      subTotal: 1000,
      totalIgst: 50,
      grandTotal: 1050,
      lineItems: [{
        name: 'Bad E-Com Item',
        hsnSac: '4911',
        unit: 'NOS',
        quantity: 1,
        gstRate: 5,
        taxableAmount: 1000,
        igstAmount: 50
      }]
    });

    const badPrepared = await Gstr1Service.preparePayload('ws_fk_test', '06APNPJ5509D1Z0', '112026');
    assert.throws(() => Gstr1Service.validateFilingPayload(badPrepared), /Operator GSTIN\/TCS ID/i);
    console.log('✓ 4. SUPECOM_52 credit-note netting and missing ETIN pre-filing blocker verified');
  } finally {
    Invoice.find = origInvFind;
    Invoice.create = origInvCreate;
    Customer.find = origCustFind;
    Customer.create = origCustCreate;
    Gstr1DocSeries.findOneAndUpdate = origSeriesFindOneAndUpdate;
    Gstr1DocSeries.find = origSeriesFind;
    if (origReadyDesc) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
    }
  }

  // 5. TaxProProvider.getGstr1Section must NOT swallow 500/gateway errors
  const provider = new TaxProProvider({
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: 'current'
  });
  provider.httpClient = {
    get: async () => {
      const err = new Error('Gateway 502 Bad Gateway');
      err.response = { status: 502, data: { error: { error_cd: 'GATEWAY_ERR', message: 'Upstream down' } } };
      throw err;
    }
  };
  await assert.rejects(
    () => provider.getGstr1Section('06APNPJ5509D1Z0', '112026', 'SUPECOM', { username: 'user1', token: 'tok1' }),
    (e) => Boolean(e)
  );
  console.log('✓ 5. TaxProProvider.getGstr1Section re-throws genuine API failures cleanly');

  console.log('\n🎉 ALL FLIPKART E-COMMERCE & GSTR-1 TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
