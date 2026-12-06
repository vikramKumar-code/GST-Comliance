process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const { TaxProProvider } = require('../src/services/providers/taxpro');
const ReturnService = require('../src/services/return.service');
const returnsController = require('../src/controllers/returns.controller');
const returnsRouter = require('../src/routes/returns.routes');

function createFakeHttp(handler) {
  const calls = [];
  return {
    calls,
    async get(url, config = {}) {
      calls.push({ method: 'GET', url, config });
      return handler({ method: 'GET', url, config });
    },
    async put(url, body, config = {}) {
      calls.push({ method: 'PUT', url, body, config });
      return handler({ method: 'PUT', url, body, config });
    },
    async post(url, body, config = {}) {
      calls.push({ method: 'POST', url, body, config });
      return handler({ method: 'POST', url, body, config });
    }
  };
}

function makeProvider(fakeHttp, profile = 'current') {
  return new TaxProProvider({
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: profile,
    ipUsr: '127.0.0.1',
    httpClient: fakeHttp
  });
}

async function runTests() {
  console.log('\n--- Running GSTR-2B (GET2B multi-file, GEN2B, GENSTS2B) Verification Tests ---');

  // 1. Single-file GET2B uses exactly 1 HTTP call (no wasted file_num calls)
  {
    const fakeHttp = createFakeHttp(async () => ({
      data: {
        status_cd: '1',
        data: {
          gstin: '06APNPJ5509D1Z0',
          rtnprd: '112026',
          docdata: {
            b2b: [{ ctin: '27AAAAA0000A1Z5', inv: [{ inum: 'INV-1', val: 1180, itms: [{ num: 1, itm_det: { txval: 1000, igst: 180 } }] }] }]
          }
        }
      }
    }));
    const provider = makeProvider(fakeHttp, 'current');
    const res = await provider.getReturn('GSTR2B', '06APNPJ5509D1Z0', '112026', 'tok123', 'vikram');
    assert.strictEqual(fakeHttp.calls.length, 1, 'Single-file GET2B must perform only 1 HTTP call');
    assert.strictEqual(res.data.docdata.b2b.length, 1);
    console.log('✓ 1. GET2B single-file uses 1 API call (cost-optimized)');
  }

  // 2. Multi-file GET2B (fc=2) fetches page 2 with file_num=2 and merges docdata sections + ecom mapping
  {
    const fakeHttp = createFakeHttp(async ({ config }) => {
      const fnum = config.params?.file_num;
      if (!fnum) {
        return {
          data: {
            status_cd: '1',
            fc: 2,
            data: {
              gstin: '06APNPJ5509D1Z0',
              rtnprd: '112026',
              docdata: {
                fc: 2,
                b2b: [{ ctin: '27AAAAA0000A1Z5', inv: [{ inum: 'INV-1', itms: [{ itm_det: { txval: 1000, igst: 180 } }] }] }]
              }
            }
          }
        };
      }
      assert.strictEqual(fnum, '2');
      return {
        data: {
          status_cd: '1',
          data: {
            docdata: {
              b2b: [{ ctin: '29BBBBB1111B1Z2', inv: [{ inum: 'INV-2', itms: [{ itm_det: { txval: 2000, igst: 360 } }] }] }],
              ecom: [{ stin: '06AACCF0683K1ZL', inv: [{ inum: 'EC-1', itms: [{ itm_det: { txval: 500, igst: 90 } }] }] }]
            }
          }
        }
      };
    });
    const provider = makeProvider(fakeHttp, 'current');
    const res = await provider.getReturn('GSTR2B', '06APNPJ5509D1Z0', '112026', 'tok123', 'vikram');
    assert.strictEqual(fakeHttp.calls.length, 2, 'Multi-file fc=2 should fetch page 1 + file_num=2');
    assert.strictEqual(res.data.docdata.b2b.length, 2);
    assert.strictEqual(res.data.docdata.ecom.length, 1);

    const mapped = ReturnService.mapGstr2b(res, '112026', 'taxpro');
    assert.strictEqual(mapped.totals.taxable, 3500);
    assert.strictEqual(mapped.totals.igst, 630);
    assert(mapped.rows.some((r) => r.label.startsWith('ECOM')), 'Mapped GSTR-2B must include ECOM section');
    console.log('✓ 2. Multi-file GET2B (file_num) merge & ECOM ReturnService.mapGstr2b verified');
  }

  // 3. Generate GSTR-2B On Demand (PUT action=GEN2B) & Check Status (GET action=GENSTS2B)
  {
    const fakeHttp = createFakeHttp(async ({ method, url, body, config }) => {
      if (method === 'PUT') {
        assert.strictEqual(config.params.action, 'GEN2B');
        assert.strictEqual(config.headers.userrole, 'GSTR2B');
        assert.strictEqual(config.headers.rtn_typ, 'GSTR2B');
        assert.deepStrictEqual(body, { rtin: '06APNPJ5509D1Z0', itcprd: '112026' });
        if (url.includes('/v4.4/')) {
          const e = new Error('Not found');
          e.response = { status: 404, data: {} };
          throw e;
        }
        return { data: { status_cd: '1', reference_id: '0032e479bcb644c' } };
      }
      assert.strictEqual(config.params.action, 'GENSTS2B');
      assert.strictEqual(config.params.int_tran_id, '0032e479bcb644c');
      assert.strictEqual(config.headers.userrole, 'GSTR2B');
      return { data: { status_cd: 'P', err_cd: '', err_msg: '' } };
    });

    const provider = makeProvider(fakeHttp, 'current');
    const genRes = await provider.generateGstr2bOnDemand('06APNPJ5509D1Z0', '112026', {
      username: 'vikram',
      token: 'tok123'
    });
    assert.strictEqual(genRes.reference_id, '0032e479bcb644c');
    assert.strictEqual(provider._preferredGstr2bGenPath, '/taxpayerapi/dec/v4.1/returns/gstr2b');

    const statusRes = await provider.getGstr2bGenStatus('06APNPJ5509D1Z0', '112026', genRes.reference_id, {
      username: 'vikram',
      token: 'tok123'
    });
    assert.strictEqual(statusRes.status_cd, 'P');
    console.log('✓ 3. GEN2B (PUT + v4.1 fallback + route cache) & GENSTS2B (GET int_tran_id) verified');
  }

  // 4. GTR2B-002 surfaces clear on-demand hint + routes & controller exports exist
  {
    const fakeHttp = createFakeHttp(async () => ({
      data: {
        status_cd: '0',
        error: { error_cd: 'GTR2B-002', message: 'Not generated' }
      }
    }));
    const provider = makeProvider(fakeHttp, 'current');
    await assert.rejects(
      () => provider.getReturn('GSTR2B', '06APNPJ5509D1Z0', '112026', 'tok123', 'vikram'),
      (err) => err?.code === 'DATA_NOT_AVAILABLE' && /GTR2B-002/.test(err.message)
    );

    assert.strictEqual(typeof returnsController.generateGstr2b, 'function');
    assert.strictEqual(typeof returnsController.getGstr2bStatus, 'function');
    const paths = returnsRouter.stack.filter((l) => l.route).map((l) => l.route.path);
    assert(paths.includes('/gstr2b/generate'));
    assert(paths.includes('/gstr2b/status'));
    console.log('✓ 4. GTR2B-002 guidance, controller exports, and Express routes verified');
  }

  console.log('\n🎉 ALL GSTR-2B API TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

