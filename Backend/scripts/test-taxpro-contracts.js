process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const {
  TaxProProvider,
  OK_SHAPE,
  buildGstr3bRetFileBody
} = require('../src/services/providers/taxpro');

class MockHttpClient {
  constructor() {
    this.calls = [];
    this.handler = null;
  }
  setHandler(fn) {
    this.handler = fn;
  }
  async get(url, config) {
    this.calls.push({ method: 'GET', url, config });
    return this.handler(url, config);
  }
  async post(url, data, config) {
    this.calls.push({ method: 'POST', url, data, config });
    return this.handler(url, { ...config, body: data });
  }
  async put(url, data, config) {
    this.calls.push({ method: 'PUT', url, data, config });
    return this.handler(url, { ...config, body: data });
  }
}

async function runContractTests() {
  console.log('--- Running TaxPro Contract & GSTN Schema Alignment Tests ---');

  const fakeClient = new MockHttpClient();
  const provider = new TaxProProvider({
    httpClient: fakeClient,
    aspid: 'TEST_ASPID',
    password: 'TEST_PASSWORD',
    apiProfile: 'legacy'
  });

  const gstin = '27AAAAA0000A1Z5';
  const period = '022022';
  const username = 'testuser';
  const gstToken = 'TEST_TOKEN_XYZ';

  // 1. saveGstr1 returns both reference_id & ref_id (including nested data.data.reference_id)
  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', data: { reference_id: 'REF-GSTR1-NESTED-999' } }
  }));
  const save1Res = await provider.saveGstr1({ gstin, fp: period }, { gstin, period, username, gstToken });
  assert.equal(save1Res.reference_id, 'REF-GSTR1-NESTED-999', 'saveGstr1 must return reference_id');
  assert.equal(save1Res.ref_id, 'REF-GSTR1-NESTED-999', 'saveGstr1 must return ref_id');
  console.log('✓ 1. saveGstr1 returns both reference_id & ref_id on nested TaxPro responses');

  // 2. saveGstr3b returns both reference_id & ref_id
  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', data: { reference_id: 'REF-GSTR3B-NESTED-888' } }
  }));
  const save3bRes = await provider.saveGstr3b({ gstin, ret_period: period }, { gstin, period, username, gstToken });
  assert.equal(save3bRes.reference_id, 'REF-GSTR3B-NESTED-888', 'saveGstr3b must return reference_id');
  assert.equal(save3bRes.ref_id, 'REF-GSTR3B-NESTED-888', 'saveGstr3b must return ref_id');
  console.log('✓ 2. saveGstr3b returns both reference_id & ref_id on nested TaxPro responses');

  // 3. proceedToFile returns both reference_id, ref_id, and normalized isSync
  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', reference_id: 'REF-PROCEED-111' }
  }));
  const procRes = await provider.proceedToFile(period, { gstin, username, token: gstToken });
  assert.equal(procRes.reference_id, 'REF-PROCEED-111');
  assert.equal(procRes.ref_id, 'REF-PROCEED-111');
  console.log('✓ 3. proceedToFile returns both reference_id & ref_id for async responses');

  // 3b. proceedToFile handles synchronous isSync = 'Y'
  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', isSync: 'Y' }
  }));
  const procSyncRes = await provider.proceedToFile(period, { gstin, username, token: gstToken });
  assert.equal(procSyncRes.isSync, 'Y');
  console.log('✓ 3b. proceedToFile handles synchronous isSync: Y');

  // 4. submitGstr1 sends strictly Submit Schema body (gstin, ret_period, generate_summary)
  fakeClient.setHandler((url, cfg) => {
    assert.deepEqual(Object.keys(cfg.body).sort(), ['generate_summary', 'gstin', 'ret_period']);
    assert.equal(cfg.body.gstin, gstin);
    assert.equal(cfg.body.ret_period, period);
    assert.equal(cfg.body.generate_summary, 'Y');
    return { status: 200, data: { status_cd: '1', reference_id: 'REF-SUBMIT-222' } };
  });
  const subRes = await provider.submitGstr1(period, { gstin, username, token: gstToken, optionsLeaked: 'should_not_be_in_body' });
  assert.equal(subRes.reference_id, 'REF-SUBMIT-222');
  assert.equal(subRes.ref_id, 'REF-SUBMIT-222');
  console.log('✓ 4. submitGstr1 payload conforms strictly to Submit Request schema without leaking stray options');

  // 4a. Preserve a statutory RET192409 from ProceedToFile fallback instead of replacing it with generic GSTNBadRequest
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('/returns/gstr1') && cfg.params?.action === 'RETSUBMIT') {
      const err = new Error('Request failed with status code 400');
      err.response = {
        status: 400,
        data: { status_cd: '0', error: { error_cd: 'GSTNBadRequest', message: 'Upstream Server Error: Bad Request' } }
      };
      throw err;
    }

    if (url.includes('/returns/gstrptf') && cfg.params?.action === 'RETNEWPTF') {
      const err = new Error('Request failed with status code 400');
      err.response = {
        status: 400,
        data: { status_cd: '0', error: { error_cd: 'RET192409', message: 'GSTR-3B for previous period is not filed' } }
      };
      throw err;
    }

    throw new Error(`Unexpected TaxPro test URL: ${url}`);
  });
  await assert.rejects(
    () => provider.submitGstr1(period, { gstin, username, token: gstToken, isNil: true }),
    (err) => {
      assert.equal(err.errorCd, 'RET192409');
      assert.match(err.message, /preceding GSTR-3B is pending filing/i);
      return true;
    }
  );
  console.log('✓ 4a. submitGstr1 fallback preserves actionable RET192409 over generic GSTNBadRequest');

  // 5. trackStatus handles refId as string OR as object, unwraps nested data.data.status_cd
  fakeClient.setHandler(() => ({
    status: 200,
    data: {
      status_cd: '1',
      data: {
        status_cd: 'P',
        form_typ: 'GSTR1'
      }
    }
  }));
  const trackRes1 = await provider.trackStatus('REF-123', { gstin, username, token: gstToken });
  assert.equal(trackRes1.status_cd, 'P', 'trackStatus must unwrap real GSTN status P from nested data');
  const trackRes2 = await provider.trackStatus({ reference_id: 'REF-123' }, { gstin, username, token: gstToken });
  assert.equal(trackRes2.status_cd, 'P', 'trackStatus must accept object reference');
  console.log('✓ 5. trackStatus accepts both string and object refId, and unwraps real status_cd P');

  // 5a. RT-3BAS1009 is a deterministic no-data response; don't retry the same RETSUM call
  fakeClient.calls.length = 0;
  fakeClient.setHandler(() => {
    const err = new Error('Request failed with status code 400');
    err.response = {
      status: 400,
      data: {
        status_cd: '0',
        error: {
          error_cd: 'RT-3BAS1009',
          message: 'No data found as there are no saved/auto populated values or 3B has been filed as NIL'
        }
      }
    };
    throw err;
  });
  await assert.rejects(
    () => provider.getReturn('GSTR3B', gstin, period, gstToken, username),
    (err) => {
      assert.equal(err.errorCd, 'RT-3BAS1009');
      assert.equal(err.statusCode, 400);
      assert.match(err.message, /No saved or auto-populated GSTR-3B data exists/i);
      assert.match(err.message, /prepare the regular GSTR-3B.*save it/i);
      return true;
    }
  );
  assert.equal(fakeClient.calls.length, 1, 'RT-3BAS1009 must not trigger a duplicate RETSUM request');
  console.log('✓ 5a. RT-3BAS1009 shows the no-data cause and avoids a duplicate RETSUM request');

  // 6. fileGstr1 returns both arn and ack_num
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('returns/gstr1') && cfg.params.action === 'RETSUM') {
      return {
        status: 200,
        data: JSON.stringify({
          gstin,
          ret_period: period,
          chksum: 'SUM-CHK',
          smryTyp: 'L',
          newSumFlag: true,
          sec_sum: []
        })
      };
    }
    if (url.includes('returns/gstr1') && cfg.params.action === 'RETFILE') {
      return {
        status: 200,
        data: {
          status_cd: '1',
          data: { ack_num: 'ARN-GSTR1-7777777' }
        }
      };
    }
    return { status: 200, data: { status_cd: '1' } };
  });
  const file1Res = await provider.fileGstr1(period, {
    gstin,
    username,
    token: gstToken,
    pan: 'ABCDE1234F',
    otp: '123456',
    mode: 'EVC'
  });
  assert.equal(file1Res.arn, 'ARN-GSTR1-7777777');
  assert.equal(file1Res.ack_num, 'ARN-GSTR1-7777777');
  console.log('✓ 6. fileGstr1 returns both arn & ack_num, handling nested ack_num');

  // 7. Regular GSTR-1 summary containing isnil: "N" does NOT fail with 502
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('returns/gstr1') && cfg.params.action === 'RETSUM') {
      return {
        status: 200,
        data: JSON.stringify({
          gstin,
          ret_period: period,
          isnil: 'N', // GST portal echoes isnil: N for regular returns
          chksum: 'SUM-CHK-REG',
          smryTyp: 'L',
          newSumFlag: true,
          sec_sum: []
        })
      };
    }
    if (url.includes('returns/gstr1') && cfg.params.action === 'RETFILE') {
      // Assert that isnil was stripped from regular body so it adheres to additionalProperties: false
      const sent = JSON.parse(cfg.body);
      assert.equal(sent.isnil, undefined, 'isnil: N must be stripped from regular RETFILE body');
      assert.equal(sent.chksum, 'SUM-CHK-REG');
      return {
        status: 200,
        data: { status_cd: '1', ack_num: 'ARN-GSTR1-REGULAR' }
      };
    }
    return { status: 200, data: { status_cd: '1' } };
  });
  const file1RegRes = await provider.fileGstr1(period, {
    gstin,
    username,
    token: gstToken,
    pan: 'ABCDE1234F',
    otp: '123456',
    mode: 'EVC'
  });
  assert.equal(file1RegRes.arn, 'ARN-GSTR1-REGULAR');
  console.log('✓ 7. Regular GSTR-1 summary with isnil: "N" cleanly strips isnil and succeeds without 502');

  // 7b. validateGstr1SummaryResponse keeps improved isMultipleOf01 (not overwritten by duplicate declaration)
  const taxproDefault = require('../src/services/providers/taxpro');
  const validatedSummary = taxproDefault.validateGstr1SummaryResponse({
    gstin,
    ret_period: period,
    chksum: 'SUM-CHK-FLOAT',
    sec_sum: [{
      sec_nm: 'HSN_B2B',
      ttl_rec: 1,
      ttl_val: 118.000001,
      ttl_tax: 1e-7,
      ttl_igst: 18
    }]
  }, gstin, period, false);
  assert.equal(validatedSummary.sec_sum[0].ttl_val, 118);
  assert.equal(validatedSummary.sec_sum[0].ttl_tax, 0);
  console.log('✓ 7b. validateGstr1SummaryResponse preserves single improved isMultipleOf01 rounding/tolerance check');

  // 8. fileGstr3b returns both arn and ack_num
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('returns/gstr3b') && cfg.params.action === 'RETSUM') {
      return {
        status: 200,
        data: JSON.stringify({
          gstin,
          ret_period: period,
          sup_details: {},
          itc_elg: {}
        })
      };
    }
    if (url.includes('returns/gstr3b') && cfg.params.action === 'RETFILE') {
      return {
        status: 200,
        data: {
          status_cd: '1',
          data: { ack_num: 'ARN-GSTR3B-8888888' }
        }
      };
    }
    return { status: 200, data: { status_cd: '1' } };
  });
  const file3bRes = await provider.fileGstr3b(period, {
    gstin,
    username,
    token: gstToken,
    pan: 'ABCDE1234F',
    otp: '123456',
    mode: 'EVC'
  });
  assert.equal(file3bRes.arn, 'ARN-GSTR3B-8888888');
  assert.equal(file3bRes.ack_num, 'ARN-GSTR3B-8888888');
  console.log('✓ 8. fileGstr3b returns both arn & ack_num, handling nested ack_num');

  // 9. fileGstr3b maps RT-3BAS1029 with actionable statutory message
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('returns/gstr3b') && cfg.params.action === 'RETSUM') {
      return {
        status: 200,
        data: JSON.stringify({ gstin, ret_period: period, sup_details: {}, itc_elg: {} })
      };
    }
    if (url.includes('returns/gstr3b') && cfg.params.action === 'RETFILE') {
      const err = new Error('Request failed with status code 400');
      err.response = {
        status: 400,
        data: {
          status_cd: '0',
          error: {
            error_cd: 'RT-3BAS1029',
            message: 'GSTN Error: There is a mismatch between signed data and payload or You cannot file Nil return as there are already saved values in 3B'
          }
        }
      };
      throw err;
    }
    return { status: 200, data: { status_cd: '1' } };
  });

  try {
    await provider.fileGstr3b(period, {
      gstin,
      username,
      token: gstToken,
      pan: 'ABCDE1234F',
      otp: '123456',
      mode: 'EVC',
      evcMode: 'double'
    });
    assert.fail('fileGstr3b should have thrown RT-3BAS1029');
  } catch (err) {
    assert.equal(err.errorCd, 'RT-3BAS1029');
    assert.match(err.message, /Cannot file Nil return as saved values or tax liabilities already exist in GSTR-3B/);
    console.log('✓ 9. fileGstr3b maps RT-3BAS1029 with actionable statutory message');
  }

  // 9a. Nil GSTR-3B RT-3BAS1079 explains portal state without instructing Nil users to offset
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('returns/gstr3b') && cfg.params.action === 'RETFILE') {
      const err = new Error('Request failed with status code 400');
      err.response = {
        status: 400,
        data: {
          status_cd: '0',
          error: {
            error_cd: 'RT-3BAS1079',
            message: 'GSTN Error: You cannot file a nil return as there are outstanding liabilities.'
          }
        }
      };
      throw err;
    }
    return { status: 200, data: { status_cd: '1' } };
  });
  await assert.rejects(
    () => provider.fileGstr3b(period, {
      gstin,
      username,
      token: gstToken,
      pan: 'ABCDE1234F',
      otp: '123456',
      mode: 'EVC',
      isNil: true,
      evcMode: 'double',
      finalSummaryData: { gstin, ret_period: period },
      finalSummaryRaw: JSON.stringify({ gstin, ret_period: period })
    }),
    (err) => {
      assert.equal(err.errorCd, 'RT-3BAS1079');
      assert.match(err.message, /Nil returns do not require offset/);
      assert.match(err.message, /saved values or outstanding liability/);
      return true;
    }
  );
  console.log('✓ 9a. Nil GSTR-3B RT-3BAS1079 explains saved portal data without suggesting Nil offset');

  // 9b. buildGstr3bRetFileBody preserves portal final=Y tx_pmt rows (and portal liab_ldg_id) + liab_breakup
  const portalFinalSummary = {
    gstin,
    ret_period: period,
    ret_status: 'OFFSET',
    sup_details: { osup_det: { txval: 1000, iamt: 180, camt: 0, samt: 0, csamt: 0 } },
    itc_elg: { itc_avl: [] },
    tx_pmt: {
      pditc: { liab_ldg_id: 482910, trans_typ: 30002, i_pdi: 180, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
      pdcash: [{ liab_ldg_id: 482910, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }]
    },
    liab_breakup: [{ ret_period: period, liability: { iamt: 180, camt: 0, samt: 0, csamt: 0 } }]
  };
  const localZeroCashOffset = {
    pditc: { liab_ldg_id: 30002, trans_typ: 30002, i_pdi: 180, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
    pdcash: [{ liab_ldg_id: 30002, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }]
  };
  const retFileBody = buildGstr3bRetFileBody(portalFinalSummary, gstin, period, false, localZeroCashOffset);
  assert.equal(retFileBody.ret_status, undefined, 'ret_status must be stripped from RETFILE body');
  assert.equal(retFileBody.tx_pmt.pdcash[0].liab_ldg_id, 482910, 'portal liab_ldg_id in zero pdcash must NOT be overwritten by pre-offset offsetPayload');
  assert.equal(retFileBody.tx_pmt.pditc.liab_ldg_id, 482910, 'portal liab_ldg_id in pditc must be preserved');
  assert.ok(Array.isArray(retFileBody.liab_breakup) && retFileBody.liab_breakup.length === 1, 'liab_breakup from final=Y RETSUM must be preserved');

  // Cash-only final=Y RETSUM (without pditc) must NOT get a synthetic zero pditc injected
  const cashOnlyPortalFinal = {
    gstin,
    ret_period: period,
    ret_status: 'OFFSET',
    sup_details: { osup_det: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 } },
    itc_elg: { itc_avl: [] },
    tx_pmt: {
      pdcash: [{ liab_ldg_id: 482911, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 250, s_lfeepd: 250 }]
    }
  };
  const cashOnlyBody = buildGstr3bRetFileBody(cashOnlyPortalFinal, gstin, period, false, null);
  assert.equal(cashOnlyBody.tx_pmt.pditc, undefined, 'cash-only RETSUM final=Y must not have synthetic pditc injected');

  // 9c. RT-3BAS1027 checksum mismatch automatically retries verbatim raw_clean / raw_exact summary variant
  let retfileAttempt = 0;
  fakeClient.setHandler((url, cfg) => {
    if (url.includes('returns/gstr3b') && cfg.params.action === 'RETFILE') {
      retfileAttempt += 1;
      if (retfileAttempt === 1) {
        const err = new Error('Request failed with status code 400');
        err.response = {
          status: 400,
          data: { status_cd: '0', error: { error_cd: 'RT-3BAS1027', message: 'There is a checksum mismatch' } }
        };
        throw err;
      }
      return { status: 200, data: { status_cd: '1', ack_num: 'ARN-CHECKSUM-RECOVERED' } };
    }
    return { status: 200, data: { status_cd: '1' } };
  });
  const recoveredChecksumRes = await provider.fileGstr3b(period, {
    gstin,
    username,
    token: gstToken,
    pan: 'ABCDE1234F',
    otp: '123456',
    mode: 'EVC',
    finalSummaryRaw: JSON.stringify({ ...cashOnlyPortalFinal, extra_portal_field: 'keep-me' }),
    finalSummaryData: cashOnlyPortalFinal
  });
  assert.equal(recoveredChecksumRes.arn, 'ARN-CHECKSUM-RECOVERED');
  assert.equal(retfileAttempt, 2);
  console.log('✓ 9b/9c. buildGstr3bRetFileBody preserves portal final=Y tx_pmt & fileGstr3b recovers RT-3BAS1027 via verbatim variant');

  // 10. Gstr3bService and validate middleware support nettaxpay in offset payload
  const Gstr3bService = require('../src/services/gstr3b.service');
  const validOffsetPayload = {
    pdcash: [{
      liab_ldg_id: 30002,
      trans_typ: 30002,
      ipd: 100,
      cpd: 0,
      spd: 0,
      cspd: 0,
      i_intrpd: 0,
      c_intrpd: 0,
      s_intrpd: 0,
      cs_intrpd: 0,
      c_lfeepd: 0,
      s_lfeepd: 0
    }],
    nettaxpay: [{
      trans_typ: 30002,
      trans_desc: 'Other than reverse charge',
      liab_ldg_id: 30002,
      igst: { tx: 100, intr: 0 },
      cgst: { tx: 0, intr: 0, fee: 0 },
      sgst: { tx: 0, intr: 0, fee: 0 },
      cess: { tx: 0, intr: 0 }
    }]
  };
  assert.equal(Gstr3bService.validateOffsetPayload(validOffsetPayload), true);
  console.log('✓ 10. Gstr3bService.validateOffsetPayload accepts nettaxpay conforming to GSTN schema');

  // 10b. Portal-assigned liab_ldg_id (e.g. 11191), liab_ldg_id: 0 in pdcash/pditc, and pdnls: [] are accepted
  const portalOffsetPayload = {
    pdcash: [{
      liab_ldg_id: 0,
      trans_typ: 30002,
      ipd: 0,
      cpd: 0,
      spd: 0,
      cspd: 0,
      i_intrpd: 0,
      c_intrpd: 0,
      s_intrpd: 0,
      cs_intrpd: 0,
      c_lfeepd: 0,
      s_lfeepd: 0
    }],
    pditc: {
      liab_ldg_id: 0,
      trans_typ: 30002,
      i_pdi: 0,
      i_pdc: 0,
      i_pds: 0,
      c_pdi: 0,
      c_pdc: 25,
      s_pdi: 0,
      s_pds: 25,
      cs_pdcs: 0
    },
    nettaxpay: [{
      trans_typ: 30002,
      trans_desc: 'Other than reverse charge',
      liab_ldg_id: 11191,
      sgst: { intr: 0, tx: 25, fee: 0 },
      cgst: { intr: 0, tx: 25, fee: 0 },
      cess: { intr: 0, tx: 0 },
      igst: { intr: 0, tx: 0 }
    }],
    pdnls: []
  };
  assert.equal(Gstr3bService.validateOffsetPayload(portalOffsetPayload), true);

  const normalizedNetTaxPay = Gstr3bService.normalizePortalNetTaxPay({
    data: {
      tx_pmt: {
        net_tax_pay: portalOffsetPayload.nettaxpay
      }
    }
  });
  assert.ok(Array.isArray(normalizedNetTaxPay) && normalizedNetTaxPay.length === 1);
  assert.equal(normalizedNetTaxPay[0].liab_ldg_id, 11191, 'normalizePortalNetTaxPay must preserve portal liab_ldg_id');
  assert.equal(normalizedNetTaxPay[0].trans_typ, 30002);
  console.log('✓ 10b. Portal liab_ldg_id (11191), liab_ldg_id: 0 in pdcash/pditc, and pdnls: [] are preserved and validated');

  // 10c. alignOffsetPayloadWithPortalNetTaxPay syncs portal interest & late fee into pdcash without mutating inputs
  const portalFeeNetTaxPay = [{
    trans_typ: 30002,
    trans_desc: 'Other than reverse charge',
    liab_ldg_id: 11191,
    sgst: { intr: 12.5, tx: 25, fee: 250 },
    cgst: { intr: 12.5, tx: 25, fee: 250 },
    cess: { intr: 0, tx: 0 },
    igst: { intr: 45.5, tx: 0 }
  }];
  const alignedWithFees = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(portalOffsetPayload, portalFeeNetTaxPay);
  assert.equal(portalOffsetPayload.pdcash[0].c_lfeepd, 0, 'original pdcash must remain unmutated');
  assert.equal(alignedWithFees.pdcash[0].c_lfeepd, 250, 'cgst late fee must sync into pdcash.c_lfeepd');
  assert.equal(alignedWithFees.pdcash[0].s_lfeepd, 250, 'sgst late fee must sync into pdcash.s_lfeepd');
  assert.equal(alignedWithFees.pdcash[0].i_intrpd, 45.5, 'igst interest must sync into pdcash.i_intrpd');
  assert.equal(alignedWithFees.pdcash[0].c_intrpd, 12.5, 'cgst interest must sync into pdcash.c_intrpd');
  assert.equal(alignedWithFees.pdcash[0].s_intrpd, 12.5, 'sgst interest must sync into pdcash.s_intrpd');
  assert.equal(alignedWithFees.nettaxpay[0].liab_ldg_id, 11191);
  assert.equal(Gstr3bService.validateOffsetPayload(alignedWithFees), true);

  const zeroTaxLateFeeAligned = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(
    {
      pdcash: [],
      pditc: { liab_ldg_id: 0, trans_typ: 30002, i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
      nettaxpay: [],
      pdnls: []
    },
    [{
      trans_typ: 30002,
      trans_desc: 'Other than reverse charge',
      liab_ldg_id: 22291,
      sgst: { intr: 0, tx: 0, fee: 500 },
      cgst: { intr: 0, tx: 0, fee: 500 },
      cess: { intr: 0, tx: 0 },
      igst: { intr: 0, tx: 0 }
    }]
  );
  assert.equal(zeroTaxLateFeeAligned.pdcash.length, 1);
  assert.equal(zeroTaxLateFeeAligned.pdcash[0].c_lfeepd, 500);
  assert.equal(zeroTaxLateFeeAligned.pdcash[0].s_lfeepd, 500);
  assert.equal(Gstr3bService.validateOffsetPayload(zeroTaxLateFeeAligned), true);

  // Stale local late fee / interest (e.g. cached ₹150) must align down to live portal RETSUM (₹0)
  const staleFeeCleared = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(
    {
      pdcash: [{
        liab_ldg_id: 0, trans_typ: 30002,
        ipd: 100, cpd: 0, spd: 0, cspd: 0,
        i_intrpd: 50, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0,
        c_lfeepd: 150, s_lfeepd: 150
      }],
      pditc: { liab_ldg_id: 0, trans_typ: 30002, i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
      nettaxpay: [],
      pdnls: []
    },
    [{
      trans_typ: 30002,
      trans_desc: 'Other than reverse charge',
      liab_ldg_id: 11191,
      sgst: { intr: 0, tx: 0, fee: 0 },
      cgst: { intr: 0, tx: 0, fee: 0 },
      cess: { intr: 0, tx: 0 },
      igst: { intr: 0, tx: 100 }
    }]
  );
  assert.equal(staleFeeCleared.pdcash[0].ipd, 100);
  assert.equal(staleFeeCleared.pdcash[0].c_lfeepd, 0);
  assert.equal(staleFeeCleared.pdcash[0].s_lfeepd, 0);
  assert.equal(staleFeeCleared.pdcash[0].i_intrpd, 0);
  assert.equal(Gstr3bService.validateOffsetPayload(staleFeeCleared), true);
  console.log('✓ 10c. Portal interest & late fee sync cleanly into pdcash without mutation');

  // Portal-edited GSTR-3B RETSUM direct RETOFFSET builder (Rule 88A + Section 49(4) RCM)
  const portalBuiltOffset = Gstr3bService.buildOffsetPayloadFromPortalNetTaxPay(
    [
      {
        trans_typ: 30002,
        trans_desc: 'Other than reverse charge',
        liab_ldg_id: 22291,
        igst: { intr: 0, tx: 1000 },
        cgst: { intr: 50, tx: 500, fee: 100 },
        sgst: { intr: 50, tx: 500, fee: 100 },
        cess: { intr: 0, tx: 0 }
      },
      {
        trans_typ: 30003,
        trans_desc: 'Reverse charge',
        liab_ldg_id: 22292,
        igst: { intr: 0, tx: 200 },
        cgst: { intr: 0, tx: 0, fee: 0 },
        sgst: { intr: 0, tx: 0, fee: 0 },
        cess: { intr: 0, tx: 0 }
      }
    ],
    { availableItc: { igst: 1200, cgst: 400, sgst: 400, cess: 0 } }
  );
  assert.equal(portalBuiltOffset.pditc.i_pdi, 1000);
  assert.equal(portalBuiltOffset.pditc.c_pdi, 100);
  assert.equal(portalBuiltOffset.pditc.s_pdi, 100);
  assert.equal(portalBuiltOffset.pditc.i_pdc, 0);
  assert.equal(portalBuiltOffset.pditc.i_pds, 0);
  assert.equal(portalBuiltOffset.pditc.c_pdc, 400);
  assert.equal(portalBuiltOffset.pditc.s_pds, 400);
  const outCashRow = portalBuiltOffset.pdcash.find((r) => r.trans_typ === 30002);
  const rcmCashRow = portalBuiltOffset.pdcash.find((r) => r.trans_typ === 30003);
  assert.equal(outCashRow.cpd, 0);
  assert.equal(outCashRow.c_intrpd, 50);
  assert.equal(outCashRow.c_lfeepd, 100);
  assert.equal(rcmCashRow.ipd, 200);
  assert.equal(Gstr3bService.validateOffsetPayload(portalBuiltOffset), true);

  const ReturnService = require('../src/services/return.service');
  const mappedOffset3b = ReturnService.mapGstr3b({
    ret_status: 'OFFSET',
    sup_details: { osup_det: { txval: 10000, iamt: 1800, camt: 0, samt: 0, csamt: 0 } },
    itc_elg: { itc_net: { iamt: 0, camt: 0, samt: 0, csamt: 0 } },
    tx_pmt: { pdcash: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: 1800 }] }
  }, '112026', 'taxpro');
  assert.equal(mappedOffset3b.retStatus, 'OFFSET');
  assert.equal(mappedOffset3b.ret_status, 'OFFSET');

  // normalizePortalNetTaxPay tolerates extra trans_typ rows (e.g. 30004) without aborting 30002/30003,
  // and synthesizePortalNetTaxPayFromSummary derives liability when RETSUM omits tx_pmt.net_tax_pay
  const filteredRows = Gstr3bService.normalizePortalNetTaxPay({
    tx_pmt: {
      net_tax_pay: [
        { trans_typ: 30002, igst: { tx: 100 }, cgst: { tx: 0 }, sgst: { tx: 0 }, cess: { tx: 0 } },
        { trans_typ: 30004, igst: { tx: 0 } }
      ]
    }
  });
  assert.equal(filteredRows.length, 1);
  assert.equal(filteredRows[0].igst.tx, 100);

  const synthRows = Gstr3bService.synthesizePortalNetTaxPayFromSummary({
    sup_details: {
      osup_det: { txval: 1000, iamt: 180, camt: 0, samt: 0, csamt: 0 },
      isup_rev: { txval: 500, iamt: 0, camt: 45, samt: 45, csamt: 0 }
    },
    intr_ltfee: { ltfee_details: { camt: 50, samt: 50 } }
  });
  assert.equal(synthRows.length, 2);
  assert.equal(synthRows[0].igst.tx, 180);
  assert.equal(synthRows[0].cgst.fee, 50);
  assert.equal(synthRows[1].cgst.tx, 45);

  // Verify offsetLiabilities({ usePortalSummary: true }) falls back to intr_ltfee/sup_details when net_tax_pay has all-zero rows
  let capturedPortalFeeOffset = null;
  const origEnv = process.env.GST_LIVE_FILING_ENABLED;
  process.env.GST_LIVE_FILING_ENABLED = 'true';
  try {
    const mockProvider = {
      getGstr3bRetSum: async () => ({
        gstin: '09AAOPK7749L1ZS',
        ret_period: '102026',
        ret_status: 'SAVED',
        sup_details: { osup_det: { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 } },
        intr_ltfee: { ltfee_details: { camt: 250, samt: 250 } },
        tx_pmt: {
          net_tax_pay: [{
            trans_typ: 30002,
            liab_ldg_id: 22291,
            igst: { tx: 0, intr: 0 },
            cgst: { tx: 0, intr: 0, fee: 0 },
            sgst: { tx: 0, intr: 0, fee: 0 },
            cess: { tx: 0, intr: 0 }
          }]
        }
      }),
      getCashItcBalance: async () => ({
        cash_bal: {
          cgst: { fee: 250 },
          sgst: { fee: 250 }
        },
        itc_bal: { igst_bal: 0, cgst_bal: 0, sgst_bal: 0, cess_bal: 0 }
      }),
      offsetGstr3b: async (_period, opts) => {
        capturedPortalFeeOffset = opts.body;
        return { success: true, message: 'Payment of tax successfully done' };
      }
    };
    const feeOffsetRes = await Gstr3bService.offsetLiabilities(null, '09AAOPK7749L1ZS', '102026', {
      usePortalSummary: true,
      provider: mockProvider,
      gstToken: 'tok-live',
      username: 'user1'
    });
    assert.equal(feeOffsetRes.success, true);
    assert.ok(capturedPortalFeeOffset, 'RETOFFSET must dispatch when ltfee_details > 0 despite all-zero net_tax_pay');
    assert.equal(capturedPortalFeeOffset.pdcash[0].c_lfeepd, 250);
    assert.equal(capturedPortalFeeOffset.pdcash[0].s_lfeepd, 250);
  } finally {
    if (origEnv === undefined) delete process.env.GST_LIVE_FILING_ENABLED;
    else process.env.GST_LIVE_FILING_ENABLED = origEnv;
  }
  console.log('✓ 10c2. Portal-edited GSTR-3B RETSUM direct offset builder, fallback synthesizer & all-zero net_tax_pay fee recovery verified');

  // 10d. normalizePortalNetTaxPay tolerates omitted zero sub-fields & alignOffsetPayload drops unused 30003 rows
  const sparseNetTaxPay = Gstr3bService.normalizePortalNetTaxPay({
    data: {
      tx_pmt: {
        net_tax_pay: [{
          trans_typ: 30002,
          liab_ldg_id: 11191,
          igst: { tx: 18000 }
        }]
      }
    }
  });
  assert.ok(Array.isArray(sparseNetTaxPay) && sparseNetTaxPay.length === 1);
  assert.equal(sparseNetTaxPay[0].liab_ldg_id, 11191);
  assert.equal(sparseNetTaxPay[0].cess.tx, 0);

  const prunedOffset = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay({
    pdcash: [
      { liab_ldg_id: 30002, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 },
      { liab_ldg_id: 30003, trans_typ: 30003, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
    ],
    pditc: { liab_ldg_id: 30002, trans_typ: 30002, i_pdi: 18000, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 0, s_pdi: 0, s_pds: 0, cs_pdcs: 0 },
    nettaxpay: []
  }, sparseNetTaxPay);
  assert.equal(prunedOffset.pdcash.length, 1);
  assert.equal(prunedOffset.pdcash[0].trans_typ, 30002);
  console.log('✓ 10d. Sparse RETSUM net_tax_pay preserves liab_ldg_id and prunes non-existent zero 30003 pdcash rows');

  // 10e. Missing liab_ldg_id defaults to 0 (not 30002/30003) & empty zero 30003 nettaxpay rows drop symmetrically
  const liveNoLedgerId = Gstr3bService.normalizePortalNetTaxPay({
    data: {
      ret_status: '',
      tx_pmt: {
        net_tax_pay: [
          {
            trans_typ: 30003,
            igst: { tx: 0, intr: 0, fee: 0 },
            cgst: { tx: 0, intr: 0, fee: 0 },
            sgst: { tx: 0, intr: 0, fee: 0 },
            cess: { tx: 0, intr: 0, fee: 0 }
          },
          {
            trans_typ: 30002,
            igst: { tx: 0, intr: 0, fee: 0 },
            cgst: { tx: 25, intr: 0, fee: 0 },
            sgst: { tx: 25, intr: 0, fee: 0 },
            cess: { tx: 0, intr: 0, fee: 0 }
          }
        ]
      }
    }
  });
  assert.equal(liveNoLedgerId.length, 2);
  assert.equal(liveNoLedgerId[0].liab_ldg_id, 0);
  assert.equal(liveNoLedgerId[1].liab_ldg_id, 0);

  const symmetricAligned = Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay({
    pdcash: [
      { liab_ldg_id: 30002, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
    ],
    pditc: { liab_ldg_id: 30002, trans_typ: 30002, i_pdi: 0, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 25, s_pdi: 0, s_pds: 25, cs_pdcs: 0 },
    nettaxpay: [],
    pdnls: []
  }, liveNoLedgerId);
  assert.equal(symmetricAligned.pdcash.length, 1);
  assert.equal(symmetricAligned.nettaxpay.length, 1);
  assert.equal(symmetricAligned.nettaxpay[0].trans_typ, 30002);
  assert.deepEqual(symmetricAligned.pdnls, []);
  assert.equal(Gstr3bService.validateOffsetPayload(symmetricAligned), true);
  console.log('✓ 10e. Missing RETSUM liab_ldg_id avoids synthetic 30002/30003 IDs & drops unmatched empty 30003 rows');

  // 10f. validateGstr3bAutoCalculated strips RETSAVE array tx_pmt while keeping object { pdcash }
  let capturedValidBody = null;
  fakeClient.setHandler((_url, cfg) => {
    capturedValidBody = cfg.body;
    return { status: 200, data: { status_cd: '1', data: { gstin, ret_period: period, isValid: 'Y' } } };
  });
  await provider.validateGstr3bAutoCalculated(gstin, period, {
    gstin,
    ret_period: period,
    sup_details: { osup_det: { txval: 500, iamt: 0, camt: 25, samt: 25, csamt: 0 } },
    tx_pmt: [{ trans_typ: 30002, liab_ldg_id: 30002 }]
  }, { username, token: gstToken });
  assert.equal(capturedValidBody.tx_pmt, undefined, 'Array tx_pmt must be omitted before Step 8 VALID call');

  await provider.validateGstr3bAutoCalculated(gstin, period, {
    gstin,
    ret_period: period,
    tx_pmt: { pdcash: [{ trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }] }
  }, { username, token: gstToken });
  assert.ok(capturedValidBody.tx_pmt && Array.isArray(capturedValidBody.tx_pmt.pdcash), 'Object tx_pmt.pdcash must be preserved');
  console.log('✓ 10f. validateGstr3bAutoCalculated normalizes tx_pmt for VALID schema');

  // 10g. GSTN-EXEC1003 error code maps to actionable 502 ApiError via catalog and HTTP error handler
  const { resolveGstnCatalogError } = require('../src/services/providers/gstnErrorCatalog');
  const exec1003Err = resolveGstnCatalogError('GSTN-EXEC1003');
  assert.ok(exec1003Err, 'GSTN-EXEC1003 must exist in gstnErrorCatalog');
  assert.equal(exec1003Err.statusCode, 502);
  assert.equal(exec1003Err.errorCd, 'GSTN-EXEC1003');
  assert.match(exec1003Err.message, /GSTN-EXEC1003/);
  const lg9053Err = resolveGstnCatalogError('LG9053');
  assert.ok(lg9053Err, 'LG9053 must have a user-actionable GSTN error mapping');
  assert.equal(lg9053Err.statusCode, 400);
  assert.match(lg9053Err.message, /Cash validation failed/i);
  console.log('✓ 10g. GSTN-EXEC1003 resolves to actionable 502 PROVIDER_ERROR');

  // 10h. Shared searchGstinCached deduplicates concurrent lookups & PortalCache validates
  const { searchGstinCached } = require('../src/services/gstinLookup.service');
  const FinaggService = require('../src/services/finagg.service');
  const PortalCache = require('../src/models/PortalCache');
  const origSearchGstin = FinaggService.searchGstin;
  let searchCalls = 0;
  FinaggService.searchGstin = async (g) => {
    searchCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return { gstin: g, legalName: 'Test Enterprise', tradeName: 'Test Enterprise', verified: true };
  };
  try {
    const [r1, r2, r3] = await Promise.all([
      searchGstinCached('06AFKPM0525P1Z6'),
      searchGstinCached('06AFKPM0525P1Z6'),
      searchGstinCached('06AFKPM0525P1Z6')
    ]);
    assert.equal(searchCalls, 1, 'concurrent searchGstinCached calls must coalesce to 1 provider hit');
    assert.equal(r1.legalName, 'Test Enterprise');
    assert.equal(r2.legalName, 'Test Enterprise');
    assert.equal(r3.legalName, 'Test Enterprise');
  } finally {
    FinaggService.searchGstin = origSearchGstin;
  }
  const cacheDoc = new PortalCache({
    key: 'RETTRACK:06AFKPM0525P1Z6:2026-27',
    data: { filings: [] },
    expiresAt: new Date(Date.now() + 60000)
  });
  await cacheDoc.validate();
  console.log('✓ 10h. searchGstinCached coalesces concurrent TP lookups and PortalCache validates');

  // 10i. offsetGstr3b rejects false-positive failure words ("unsuccessful") and status_cd='0'
  const sampleValidOffsetBody = {
    pdcash: [
      { liab_ldg_id: 0, trans_typ: 30002, ipd: 10, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }
    ],
    pdnls: []
  };

  fakeClient.setHandler(() => ({
    status: 200,
    data: { message: 'Payment was unsuccessful' }
  }));
  await assert.rejects(
    () => provider.offsetGstr3b(period, {
      gstin,
      username,
      token: gstToken,
      body: sampleValidOffsetBody
    }),
    { code: 'PROVIDER_ERROR', statusCode: 502 }
  );

  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '0', message: 'Offset completed successfully' }
  }));
  await assert.rejects(
    () => provider.offsetGstr3b(period, {
      gstin,
      username,
      token: gstToken,
      body: sampleValidOffsetBody
    }),
    { code: 'PROVIDER_ERROR', statusCode: 502 }
  );

  fakeClient.setHandler(() => ({
    status: 200,
    data: { status_cd: '1', data: { message: 'Payment of tax successfully done' } }
  }));
  const nestedOffsetOk = await provider.offsetGstr3b(period, {
    gstin,
    username,
    token: gstToken,
    body: sampleValidOffsetBody
  });
  assert.equal(nestedOffsetOk.success, true);
  assert.equal(nestedOffsetOk.message, 'Payment of tax successfully done');
  console.log('✓ 10i. offsetGstr3b rejects "unsuccessful" / status_cd="0" and extracts nested success message');

  // 10i2. offsetGstr3b accepts PascalCase { Message: "Payment of tax successfully done" } and rejects { Message: "The request is invalid." }
  fakeClient.setHandler(() => ({
    status: 200,
    data: { Message: 'Payment of tax successfully done' }
  }));
  const pascalOk = await provider.offsetGstr3b(period, {
    gstin,
    username,
    token: gstToken,
    body: sampleValidOffsetBody
  });
  assert.equal(pascalOk.success, true);
  assert.equal(pascalOk.message, 'Payment of tax successfully done');

  fakeClient.setHandler(() => ({
    status: 200,
    data: { Message: 'The request is invalid.' }
  }));
  await assert.rejects(
    () => provider.offsetGstr3b(period, {
      gstin,
      username,
      token: gstToken,
      body: sampleValidOffsetBody
    }),
    (err) => err && err.statusCode === 502 && String(err.sanitizedProviderMessage || '').includes('The request is invalid.')
  );
  console.log('✓ 10i2. offsetGstr3b handles PascalCase Message (both success and invalid error preservation)');

  // 10j. FinaggMock.offsetGstr3b keeps no-body compat and validates options.body when provided
  const FinaggMock = require('../src/services/finagg.mock');
  const mockOk = await FinaggMock.offsetGstr3b(period, { gstin });
  assert.equal(mockOk.success, true);
  await assert.rejects(
    () => FinaggMock.offsetGstr3b(period, {
      gstin,
      body: {
        pdnls: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: 0, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0 }]
      }
    }),
    /not an allowed field|Allowed:/i
  );
  console.log('✓ 10j. FinaggMock.offsetGstr3b enforces 6-key pdnls validation when body is passed');

  // 11. All GSTR-3B official schemas parse and validate
  const fs = require('fs');
  const path = require('path');
  const schemaDir = path.join(__dirname, '../src/schemas');
  const schemasToCheck = [
    'gstr3b.schema.json',
    'gstr3b.offsetRequest.schema.json',
    'gstr3b.offsetResponse.schema.json',
    'gstr3b.fileRequest.schema.json',
    'gstr3b.fileResponse.schema.json',
    'gstr3b.autoliab.schema.json',
    'gstr3b.recomputeInterest.request.schema.json',
    'gstr3b.recomputeInterest.response.schema.json',
    'gstr3b.openingBalance.request.schema.json',
    'gstr3b.openingBalance.response.schema.json',
    'gstr3b.rcmOpeningBalance.request.schema.json',
    'gstr3b.rcmOpeningBalance.response.schema.json',
    'gstr3b.getOpeningBalance.response.schema.json',
    'gstr3b.validate.request.schema.json',
    'gstr3b.validate.response.schema.json',
    'gstr3b.liabilityBreakup.request.schema.json',
    'gstr3b.liabilityBreakup.response.schema.json',
    'gstr3b.retInt.response.schema.json',
    'gstr3b.itcReversalBalance.response.schema.json'
  ];

  for (const sName of schemasToCheck) {
    const sPath = path.join(schemaDir, sName);
    assert.ok(fs.existsSync(sPath), `${sName} must exist`);
    const parsed = JSON.parse(fs.readFileSync(sPath, 'utf8'));
    assert.ok(parsed && typeof parsed === 'object', `${sName} must be valid JSON object`);
  }
  console.log(`✓ 11. All ${schemasToCheck.length} official GSTR-3B GSTN schemas exist and parse validly`);

  console.log('\n🎉 ALL TAXPRO CONTRACT & SCHEMA VERIFICATION TESTS PASSED (100%)!');
}

runContractTests().catch((err) => {
  console.error('\n❌ CONTRACT TEST FAILED:', err);
  process.exit(1);
});

