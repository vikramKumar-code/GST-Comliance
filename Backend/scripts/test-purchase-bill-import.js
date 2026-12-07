const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const ImportService = require('../src/services/import.service');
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
