process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const ReconciliationService = require('../src/services/reconciliation.service');
const Bill = require('../src/models/Bill');
const Invoice = require('../src/models/Invoice');
const FinaggService = require('../src/services/finagg.service');

async function runTests() {
  console.log('\n--- Running Offline GSTR-2B Reconciliation & Rule 88A Calculation Tests ---');

  const origBillFind = Bill.find;
  const origInvoiceFind = Invoice.find;
  const origGetReturn = FinaggService.getReturn;

  try {
    // 1. _extract2bInvoices handles TaxPro cgst/sgst/igst/cess, camt/samt/iamt/csamt, ecom, cdnr (C vs D), itcavl='N'
    const raw2b = {
      status_cd: '1',
      data: {
        docdata: {
          b2b: [
            {
              ctin: '27AAAAA0000A1Z5',
              inv: [
                {
                  inum: 'B2B-01',
                  dt: '05-11-2026',
                  itms: [{ itm_det: { txval: 1000, cgst: 90, sgst: 90, igst: 0, cess: 10 } }]
                }
              ]
            }
          ],
          ecom: [
            {
              stin: '06AACCF0683K1ZL',
              inv: [
                {
                  inum: 'ECOM-01',
                  dt: '10-11-2026',
                  itcavl: 'Y',
                  itms: [{ itm_det: { txval: 500, iamt: 90, camt: 0, samt: 0 } }]
                }
              ]
            }
          ],
          cdnr: [
            {
              ctin: '27AAAAA0000A1Z5',
              nt: [
                {
                  ntnum: 'CN-01',
                  ntty: 'C',
                  nt_dt: '12-11-2026',
                  itms: [{ itm_det: { txval: 200, camt: 18, samt: 18 } }]
                }
              ]
            }
          ]
        }
      }
    };

    const extracted = ReconciliationService._extract2bInvoices(raw2b);
    assert.strictEqual(extracted.length, 3);
    assert.strictEqual(extracted[0].cgst, 90);
    assert.strictEqual(extracted[0].cess, 10);
    assert.strictEqual(extracted[1].supplierGstin, '06AACCF0683K1ZL');
    assert.strictEqual(extracted[1].igst, 90);
    assert.strictEqual(extracted[2].docSign, -1);
    assert.strictEqual(extracted[2].taxableAmount, -200);
    assert.strictEqual(extracted[2].cgst, -18);
    assert.strictEqual(extracted[2].sgst, -18);
    console.log('✓ 1. _extract2bInvoices reads cgst/sgst/igst/cess, ECOM, and negative CDNR Credit Notes');

    // 2. reconcileItc matches regular bill, ECOM bill, and nets Credit Note correctly
    const mockBills = [
      {
        _id: 'b1', billNumber: 'B2B-01', vendorGstin: '27AAAAA0000A1Z5', vendorName: 'Vendor A',
        billDate: new Date('2026-11-05T06:00:00Z'), documentType: 'INVOICE',
        subTotal: 1000, totalCgst: 90, totalSgst: 90, totalIgst: 0, totalCess: 10, totalTax: 190
      },
      {
        _id: 'b2', billNumber: 'ECOM-01', vendorGstin: '06AACCF0683K1ZL', vendorName: 'Flipkart Fees',
        billDate: new Date('2026-11-10T06:00:00Z'), documentType: 'INVOICE',
        subTotal: 500, totalCgst: 0, totalSgst: 0, totalIgst: 90, totalCess: 0, totalTax: 90
      },
      {
        _id: 'b3', billNumber: 'CN-01', vendorGstin: '27AAAAA0000A1Z5', vendorName: 'Vendor A',
        billDate: new Date('2026-11-12T06:00:00Z'), documentType: 'CREDIT_NOTE',
        subTotal: 200, totalCgst: 18, totalSgst: 18, totalIgst: 0, totalCess: 0, totalTax: 36
      }
    ];
    Bill.find = () => ({ lean: async () => mockBills });
    FinaggService.getReturn = async () => raw2b;

    const recon = await ReconciliationService.reconcileItc('ws_test', '112026', { gstin: '06APNPJ5509D1Z0' });
    assert.strictEqual(recon.summary.matchedCount, 3);
    assert.strictEqual(recon.summary.totalBooksTaxable, 1300); // 1000 + 500 - 200
    assert.strictEqual(recon.summary.totalBooksTax, 244); // 190 + 90 - 36
    assert.strictEqual(recon.summary.eligibleItc.cgst, 72); // 90 - 18
    assert.strictEqual(recon.summary.eligibleItc.sgst, 72); // 90 - 18
    assert.strictEqual(recon.summary.eligibleItc.igst, 90);
    assert.strictEqual(recon.summary.eligibleItc.cess, 10);
    assert.strictEqual(recon.summary.eligibleItc.total, 244);
    console.log('✓ 2. reconcileItc nets purchase Credit Notes and accumulates CGST/SGST/IGST/Cess ITC cleanly');

    // 3. Tax head mismatch (CGST+SGST vs IGST) must flag MISMATCHED_VALUE, never MATCHED
    Bill.find = () => ({
      lean: async () => [
        {
          _id: 'b_hm', billNumber: 'B2B-01', vendorGstin: '27AAAAA0000A1Z5', vendorName: 'Vendor A',
          billDate: new Date('2026-11-05T06:00:00Z'), documentType: 'INVOICE',
          subTotal: 1000, totalCgst: 0, totalSgst: 0, totalIgst: 180, totalCess: 10, totalTax: 190
        }
      ]
    });
    const headMismatchRes = await ReconciliationService.reconcileItc('ws_test', '112026', { gstin: '06APNPJ5509D1Z0' });
    assert.strictEqual(headMismatchRes.summary.mismatchedCount, 1);
    assert.strictEqual(headMismatchRes.summary.matchedCount, 0);
    assert.strictEqual(headMismatchRes.mismatched[0].gstr2b.cgst, 90);
    console.log('✓ 3. Tax head mismatch (IGST vs CGST+SGST) caught and gstr2b heads populated');

    // 4. Rule 88A Cross-Utilization + Credit Note subtraction in calculateRefundEstimate
    // Scenario: Output SGST=100, IGST=50 (plus Credit Note reducing IGST by 20 => Output SGST=100, IGST=30).
    // Eligible ITC = CGST 100, SGST 0, IGST 0.
    // Rule 88A: CGST 100 sets off IGST 30 (leaving 70 CGST surplus), but CANNOT pay SGST 100 -> Cash Payable = 100!
    Bill.find = () => ({
      lean: async () => [
        {
          _id: 'b_cgst', billNumber: 'IN-1', vendorGstin: '06ZZZZZ0000Z1Z5', vendorName: 'Local',
          billDate: new Date('2026-11-05T06:00:00Z'), documentType: 'INVOICE',
          subTotal: 1000, totalCgst: 100, totalSgst: 0, totalIgst: 0, totalTax: 100
        }
      ]
    });
    FinaggService.getReturn = async () => ({
      data: {
        docdata: {
          b2b: [
            {
              ctin: '06ZZZZZ0000Z1Z5',
              inv: [{ inum: 'IN-1', itms: [{ itm_det: { txval: 1000, camt: 100, samt: 0, iamt: 0 } }] }]
            }
          ]
        }
      }
    });
    Invoice.find = () => ({
      lean: async () => [
        { documentType: 'INVOICE', subTotal: 1000, totalCgst: 0, totalSgst: 100, totalIgst: 50, totalCess: 0 },
        { documentType: 'CREDIT_NOTE', subTotal: 200, totalCgst: 0, totalSgst: 0, totalIgst: 20, totalCess: 0 }
      ]
    });

    const est = await ReconciliationService.calculateRefundEstimate('ws_test', '112026', { gstin: '06APNPJ5509D1Z0' });
    assert.strictEqual(est.outputLiability.igst, 30);
    assert.strictEqual(est.outputLiability.sgst, 100);
    assert.strictEqual(est.netPosition.status, 'TAX_PAYABLE');
    assert.strictEqual(est.netPosition.estimatedTaxPayable, 100, 'SGST 100 cannot be paid with CGST ITC under Rule 88A');
    assert.strictEqual(est.netPosition.estimatedRefundAmount, 70, 'Remaining 70 CGST ITC carries forward');
    console.log('✓ 4. Statutory Rule 88A (CGST/SGST cross-head block + CN output deduction) verified');

    console.log('\n🎉 ALL GSTR-2B RECONCILIATION & RULE 88A TESTS PASSED!\n');
  } finally {
    Bill.find = origBillFind;
    Invoice.find = origInvoiceFind;
    FinaggService.getReturn = origGetReturn;
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

