const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const ImportService = require('../src/services/import.service');
const ReconciliationService = require('../src/services/reconciliation.service');
const FinaggService = require('../src/services/finagg.service');
const Bill = require('../src/models/Bill');

async function main() {
  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/gst-compliance-test';
  await mongoose.connect(mongoUri);
  const workspaceId = new mongoose.Types.ObjectId();
  const buyerGstin = '27ABCDE1234F1Z5';

  try {
    await Bill.syncIndexes();

    const baseLine = {
      'Bill Date': '15-10-2026',
      'Document Type': 'INVOICE',
      'Vendor GSTIN': '27AABCV1111V1Z1',
      'Place of Supply': '27',
      'Quantity': 2,
      'Rate': 100,
      'Discount': 10,
      'Taxable Amount': 190,
      'GST Rate (%)': 18,
      'IGST Amount': 0,
      'CGST Amount': 17.1,
      'SGST Amount': 17.1,
      'Cess Rate (%)': 2,
      'Cess Amount': 3.8,
      'Total Amount': 228,
      'Tax Preference': 'TAXABLE',
      'RCM': false,
      'ITC Eligible': false,
      'Category': 'Raw Material'
    };

    const discountResult = await ImportService.importBills(workspaceId, buyerGstin, [{
      ...baseLine,
      'Bill Number': 'PUR-TEST-001',
      'Vendor Name': 'Local Vendor'
    }]);
    assert.equal(discountResult.importedCount, 1);
    assert.equal(discountResult.errors.length, 0);

    const discountedBill = await Bill.findOne({ workspaceId, billNumber: 'PUR-TEST-001' }).lean();
    assert.equal(discountedBill.subTotal, 190);
    assert.equal(discountedBill.totalCgst, 17.1);
    assert.equal(discountedBill.totalSgst, 17.1);
    assert.equal(discountedBill.totalCess, 3.8);
    assert.equal(discountedBill.grandTotal, 228);
    assert.equal(discountedBill.category, 'Inventory');
    assert.equal(discountedBill.isReverseCharge, false);
    assert.equal(discountedBill.itcEligible, false);

    const rcmResult = await ImportService.importBills(workspaceId, buyerGstin, [{
      ...baseLine,
      'Bill Number': 'PUR-RCM-001',
      'Vendor Name': 'RCM Vendor',
      'CGST Amount': '',
      'SGST Amount': '',
      'Cess Rate (%)': 0,
      'Cess Amount': 0,
      'Total Amount': 190,
      'RCM': true
    }]);
    assert.equal(rcmResult.importedCount, 1);
    assert.equal(rcmResult.errors.length, 0);
    const rcmBill = await Bill.findOne({ workspaceId, billNumber: 'PUR-RCM-001' }).lean();
    assert.equal(rcmBill.totalCgst, 17.1);
    assert.equal(rcmBill.totalSgst, 17.1);
    assert.equal(rcmBill.totalTax, 34.2);
    assert.equal(rcmBill.grandTotal, 190);
    assert.equal(rcmBill.lineItems[0].totalAmount, 190);

    const duplicateNumberResult = await ImportService.importBills(workspaceId, buyerGstin, [
      { ...baseLine, 'Bill Number': 'PUR-SAME-001', 'Vendor Name': 'Vendor One', 'Vendor GSTIN': '27AABCV1111V1Z1' },
      { ...baseLine, 'Bill Number': 'PUR-SAME-001', 'Vendor Name': 'Vendor Two', 'Vendor GSTIN': '07AABCC2222C1Z2', 'IGST Amount': 34.2, 'CGST Amount': 0, 'SGST Amount': 0, 'Total Amount': 228 }
    ]);
    assert.equal(duplicateNumberResult.importedCount, 2);
    assert.equal(duplicateNumberResult.errors.length, 0);

    const creditNoteResult = await ImportService.importBills(workspaceId, buyerGstin, [{
      ...baseLine,
      'Bill Number': 'PUR-CN-001',
      'Document Type': 'CREDIT_NOTE',
      'Vendor Name': 'Local Vendor'
    }]);
    assert.equal(creditNoteResult.importedCount, 1);
    assert.equal(
      (await Bill.findOne({ workspaceId, billNumber: 'PUR-CN-001' }).lean()).documentType,
      'CREDIT_NOTE'
    );

    const mismatchResult = await ImportService.importBills(workspaceId, buyerGstin, [{
      ...baseLine,
      'Bill Number': 'PUR-BAD-001',
      'Vendor Name': 'Mismatch Vendor',
      'Taxable Amount': 180
    }]);
    assert.equal(mismatchResult.importedCount, 0);
    assert.ok(mismatchResult.errors.some((entry) => /Taxable Amount differs/.test(entry.error)));
    assert.equal(await Bill.countDocuments({ workspaceId, billNumber: 'PUR-BAD-001' }), 0);

    const taxMismatchResult = await ImportService.importBills(workspaceId, buyerGstin, [{
      ...baseLine,
      'Bill Number': 'PUR-BAD-TAX-001',
      'Vendor Name': 'Tax Mismatch Vendor',
      'CGST Amount': 18.1,
      'Total Amount': 229
    }]);
    assert.equal(taxMismatchResult.importedCount, 0);
    assert.ok(taxMismatchResult.errors.some((entry) => /GST amounts differ/.test(entry.error)));
    assert.equal(await Bill.countDocuments({ workspaceId, billNumber: 'PUR-BAD-TAX-001' }), 0);

    // Import purchase bills matching user's Excel structure (blank GST Rate, integer-rounded tax, supplier state in POS for IGST, blank Total Amount, D-MMM-YY & Excel serial dates)
    const haryanaBuyerGstin = '06ABCDE1234F1Z5';
    const excelStyleResult = await ImportService.importBills(workspaceId, haryanaBuyerGstin, [
      {
        'Bill Number': '0784/26-27',
        'Bill Date': '1-Sep-26',
        'Document Type': 'INVOICE',
        'Vendor Name': 'ALEX TELECOM',
        'Vendor GSTIN': '06AZLPK0540M1Z9',
        'Place of Supply': '06',
        'Taxable Amount': 4800,
        'CGST Amount': 432,
        'SGST Amount': 432,
        'Total Amount': 5664
      },
      {
        'Bill Number': '0170',
        'Bill Date': 46267, // 2-Sep-26 Excel serial
        'Document Type': 'INVOICE',
        'Vendor Name': 'NEHA ENTERPRISES',
        'Vendor GSTIN': '06AEKPB7864D1ZK',
        'Place of Supply': '06',
        'Taxable Amount': 4320,
        'CGST Amount': 389,
        'SGST Amount': 389,
        'Total Amount': 5098
      },
      {
        'Bill Number': '262721806',
        'Bill Date': '2-Sep-26',
        'Document Type': 'INVOICE',
        'Vendor Name': 'Doshi Brothers Marketing Pvt Ltd',
        'Vendor GSTIN': '07AABCD6657N1Z6',
        'Place of Supply': '7',
        'Taxable Amount': 1400,
        'IGST Amount': 252,
        'Total Amount': 1652
      },
      {
        'Bill Number': 'EPPL/26-27/658',
        'Bill Date': '10-Sep-26',
        'Document Type': 'INVOICE',
        'Vendor Name': 'EMSONS PRODUCTS PRIVATE LIMITED',
        'Vendor GSTIN': '06AAACE2308J1Z0',
        'Place of Supply': '06',
        'Taxable Amount': 505050,
        'CGST Amount': 45454,
        'SGST Amount': 45454,
        'Total Amount': 595959
      },
      {
        'Bill Number': '114',
        'Bill Date': '30-Sep-26',
        'Document Type': 'INVOICE',
        'Vendor Name': 'Vas Enterprises',
        'Vendor GSTIN': '09BHWPS3403B1Z7',
        'Place of Supply': '9',
        'Taxable Amount': 35568,
        'IGST Amount': 6402
      }
    ]);
    assert.equal(excelStyleResult.importedCount, 5);
    assert.equal(excelStyleResult.errors.length, 0);

    const interStateBill = await Bill.findOne({ workspaceId, billNumber: '262721806' }).lean();
    assert.equal(interStateBill.totalIgst, 252);
    assert.equal(interStateBill.totalCgst, 0);
    assert.equal(interStateBill.placeOfSupply, '06');
    assert.equal(interStateBill.vendorStateCode, '07');
    assert.equal(interStateBill.lineItems[0].gstRate, 18);

    const blankTotalBill = await Bill.findOne({ workspaceId, billNumber: '114' }).lean();
    assert.equal(blankTotalBill.totalIgst, 6402);
    assert.equal(blankTotalBill.grandTotal, 41970);

    // Reconcile September 2026 imported bills against GSTR-2B
    const originalGetReturn = FinaggService.getReturn;
    FinaggService.getReturn = async () => ({
      data: {
        docdata: {
          b2b: [
            {
              ctin: '06AZLPK0540M1Z9',
              inv: [{ inum: '0784/26-27', dt: '01-09-2026', val: 5664, itms: [{ itm_det: { txval: 4800, camt: 432, samt: 432 } }] }]
            },
            {
              ctin: '07AABCD6657N1Z6',
              inv: [{ inum: '262721806', dt: '02-09-2026', val: 1652, itms: [{ itm_det: { txval: 1400, iamt: 252 } }] }]
            },
            {
              ctin: '06AAACE2308J1Z0',
              inv: [{ inum: 'EPPL/26-27/658', dt: '10-09-2026', val: 595959, itms: [{ itm_det: { txval: 505050, camt: 45454.5, samt: 45454.5 } }] }]
            },
            {
              ctin: '09BHWPS3403B1Z7',
              inv: [{ inum: '114', dt: '30-09-2026', val: 41970.24, itms: [{ itm_det: { txval: 35568, iamt: 6402.24 } }] }]
            }
          ]
        }
      }
    });
    try {
      const recon = await ReconciliationService.reconcileItc(workspaceId, '092026', {
        gstin: haryanaBuyerGstin
      });
      assert.equal(recon.summary.matchedCount, 4);
      assert.equal(recon.summary.mismatchedCount, 0);
      assert.equal(recon.summary.missingIn2bCount, 1); // Bill 0170 not in mock 2B
    } finally {
      FinaggService.getReturn = originalGetReturn;
    }

    console.log('Purchase bill import checks passed.');
  } finally {
    await Bill.deleteMany({ workspaceId });
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = main;
