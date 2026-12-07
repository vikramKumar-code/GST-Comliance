/**
 * Unit & Integration Tests for Nil Return Filing (CGST Rule 67A)
 */
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
process.env.NODE_ENV = 'test';
process.env.FEATURE_FILING = 'false';
const NilReturnService = require('../src/services/nilReturn.service');
const Invoice = require('../src/models/Invoice');
const Bill = require('../src/models/Bill');
const Filing = require('../src/models/Filing');
const Return = require('../src/models/Return');
const AuditLog = require('../src/models/AuditLog');

async function runCheck(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ FAIL: ${name}`);
    console.error(err);
    process.exit(1);
  }
}

async function main() {
  console.log('--- Running Nil Return Filing (CGST Rule 67A) Tests ---');

  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/gst-compliance-test';
  await mongoose.connect(mongoUri);

  const testWs1 = new mongoose.Types.ObjectId();
  const testWs2 = new mongoose.Types.ObjectId();
  const testGstin1 = '33AANCS2882A1ZG';
  const testGstin2 = '29ABCDE1234F1Z5';
  const period = '102026';
  const duplicateArn = `ARN-NIL-${new mongoose.Types.ObjectId().toString()}`;

  try {
    // Clean up test data
    await Invoice.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await Bill.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await Filing.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await Return.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await AuditLog.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });

    // Test 1: Check eligibility with zero invoices (100% eligible)
    await runCheck('1. Zero transactions in period is 100% eligible for Nil Return', async () => {
      const eligibility = await NilReturnService.checkEligibility(testWs1, testGstin1, period, 'GSTR1');
      assert.equal(eligibility.alreadyFiled, false);
      assert.equal(eligibility.eligible, true);
      assert.equal(eligibility.hasBusinessActivity, false);
      assert.equal(eligibility.activeInvoicesCount, 0);
      assert.equal(eligibility.localEligibilityOnly, true);
      assert.equal(eligibility.portalConfirmationRequired, true);
      assert.ok(eligibility.warnings.length > 0, 'Eligibility must disclose checks that remain portal-only');
    });

    // Test 2: Check eligibility when active sales invoice exists
    await runCheck('2. Active sales invoice detects business activity and issues warning', async () => {
      await Invoice.create({
        workspaceId: testWs1,
        invoiceNumber: 'INV-NIL-01',
        invoiceDate: new Date('2026-10-15T10:00:00Z'),
        customerName: 'Test Buyer',
        customerGstin: '33AABCT1234A1Z1',
        placeOfSupply: '33-Tamil Nadu',
        status: 'Sent',
        subTotal: 50000,
        grandTotal: 59000,
        lineItems: [{ name: 'Service', taxableAmount: 50000, gstRate: 18, cgstAmount: 4500, sgstAmount: 4500 }]
      });

      const eligibility = await NilReturnService.checkEligibility(testWs1, testGstin1, period, 'GSTR1');
      assert.equal(eligibility.hasBusinessActivity, true);
      assert.equal(eligibility.activeInvoicesCount, 1);
      assert.ok(eligibility.warnings.length > 0);
    });

    // Test 3: Rejects filing if declaration is not accepted
    await runCheck('3. Mandatory statutory declaration under Rule 67A is strictly enforced', async () => {
      await assert.rejects(
        async () => {
          await NilReturnService.fileNilReturn(testWs1, testGstin1, period, 'GSTR1', {
            declarationAccepted: false
          });
        },
        (err) => {
          assert.equal(err.code, 'VALIDATION_ERROR');
          assert.ok(err.message.includes('declaration per CGST Rule 67A'));
          return true;
        }
      );
    });

    // Test 4: Rejects live filing outside production
    await runCheck('4. Does not fabricate a filed Nil GSTR-1 outside production', async () => {
      await assert.rejects(
        NilReturnService.fileNilReturn(testWs2, testGstin2, period, 'GSTR1', {
          declarationAccepted: true,
          verificationMode: 'EVC',
          username: 'test_portal_user',
          otp: '654321',
          pan: 'ABCDE1234F'
        }),
        (err) => {
          assert.equal(err.statusCode, 503);
          assert.ok(err.message.includes('No return was filed'));
          return true;
        }
      );

      assert.equal(await Filing.countDocuments({ workspaceId: testWs1 }), 0);
      assert.equal(await Return.countDocuments({ workspaceId: testWs1 }), 0);
    });

    // Test 5: Rejects duplicate filing for same period
    await runCheck('5. Prohibits duplicate filing for already filed return period', async () => {
      await Filing.create({
        workspaceId: testWs1,
        gstin: testGstin1,
        type: 'GSTR1',
        period,
        arn: duplicateArn,
        status: 'Filed',
        mode: 'NIL_ONLINE',
        declarationAccepted: true,
        isNil: true
      });

      await assert.rejects(
        async () => {
          await NilReturnService.fileNilReturn(testWs1, testGstin1, period, 'GSTR1', {
            declarationAccepted: true,
            verificationMode: 'EVC',
            username: 'test_portal_user',
            otp: '654321',
            pan: 'AANCS2882A'
          });
        },
        (err) => {
          assert.equal(err.code, 'VALIDATION_ERROR');
          assert.ok(err.message.includes('already filed'));
          return true;
        }
      );
    });

    // Test 6: GSTR-3B is also protected from simulated filing outside production
    await runCheck('6. Does not fabricate a filed Nil GSTR-3B outside production', async () => {
      await assert.rejects(
        NilReturnService.fileNilReturn(testWs2, testGstin2, period, 'GSTR3B', {
          declarationAccepted: true,
          verificationMode: 'EVC',
          username: 'test_portal_user',
          otp: '654321',
          pan: 'ABCDE1234F'
        }),
        (err) => {
          assert.equal(err.statusCode, 503);
          assert.ok(err.message.includes('No return was filed'));
          return true;
        }
      );
    });

    // Test 7: Tenancy isolation strictly confines filings
    await runCheck('7. Workspace tenancy isolation strictly isolates filings between accounts', async () => {
      const ws1Filings = await Filing.find({ workspaceId: testWs1 });
      const ws2Filings = await Filing.find({ workspaceId: testWs2 });
      assert.equal(ws1Filings.length, 1); // Only the explicit duplicate-filing fixture
      assert.equal(ws2Filings.length, 0); // WS2 has 0 filings
    });

    console.log('\n🎉 ALL NIL RETURN (RULE 67A) TESTS PASSED SUCCESSFULLY!\n');
  } finally {
    // Cleanup
    await Invoice.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await Bill.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await Filing.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await Return.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await AuditLog.deleteMany({ workspaceId: { $in: [testWs1, testWs2] } });
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
