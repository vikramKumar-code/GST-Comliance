process.env.NODE_ENV = process.env.NODE_ENV || 'test';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  TaxProProvider,
  PERIOD_PLACEMENT,
  SESSION_ERROR_CODES,
  checkTaxProResponse,
  mapTaxProErrorCode,
  formatSafeHeaderDiagnostics
} = require('../src/services/providers/taxpro');
const {
  formatSafeHeaderDiagnostics: collectorFormatDiagnostics,
  providerErrorMessage,
  formatSafeNetworkDiagnostics,
  PERIOD_PLACEMENT: collectorPeriodPlacement
} = require('./capture-taxpro-samples');
const ReturnService = require('../src/services/return.service');
const FinaggService = require('../src/services/finagg.service');
const ApiError = require('../src/utils/apiError');
const logger = require('../src/utils/logger');
const { sanitizeSample } = require('./sanitize-sample');
const { isValidPeriod } = require('../src/utils/gstin');
const {
  TaxProGspSession,
  aesEncryptBase64,
  aesDecryptBase64,
  createSignedContent,
  formatTaxProTimestamp
} = require('../src/services/providers/taxproGspSession');

// Load sample files from doc/ folder or fallback inline samples
const DOC_DIR = path.resolve(__dirname, '../../doc');
const SAMPLES = {
  'otprequest-success.json': { status_cd: '1', data: null, message: 'OTP has been dispatched' },
  'authtoken-success.json': { status_cd: '1', auth_token: 'test_token', expiry: 3600 },
  'gstr2b-error-RET2B1023.json': { status_cd: '0', error: { error_cd: 'RET2B1023', message: 'Data for this period is not available yet.' } },
  'error-AUTH4041.json': { status_cd: '0', error: { error_cd: 'AUTH4041', message: 'Could not complete the request. Please try again.' } }
};

function loadSample(filename) {
  const primary = path.join(DOC_DIR, filename);
  if (fs.existsSync(primary)) return JSON.parse(fs.readFileSync(primary, 'utf8'));
  const backup = path.join(DOC_DIR, 'backup-before-rerun', filename);
  if (fs.existsSync(backup)) return JSON.parse(fs.readFileSync(backup, 'utf8'));
  if (SAMPLES[filename]) return SAMPLES[filename];
  throw new Error(`Sample file not found: ${filename}`);
}
const otpRequestSuccess = loadSample('otprequest-success.json');
const authTokenSuccess = loadSample('authtoken-success.json');
const gstr2bError = loadSample('gstr2b-error-RET2B1023.json');
const auth4041Error = loadSample('error-AUTH4041.json');

/**
 * Fake HTTP Client for offline testing
 */
class FakeHttpClient {
  constructor() {
    this.calls = [];
    this.handler = null;
  }

  setHandler(fn) {
    this.handler = fn;
  }

  async get(url, config) {
    this.calls.push({ url, config });
    if (!this.handler) {
      throw new Error('FakeHttpClient: No handler configured');
    }
    return this.handler(url, config);
  }

  async post(url, body, config) {
    this.calls.push({ url, body, config });
    if (!this.handler) throw new Error('FakeHttpClient: No handler configured');
    return this.handler(url, { ...config, body });
  }

  async put(url, body, config) {
    this.calls.push({ url, body, config });
    if (!this.handler) throw new Error('FakeHttpClient: No handler configured');
    return this.handler(url, { ...config, body });
  }
}

let currentCheck = '';

function runCheck(name, fn) {
  currentCheck = name;
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`\n❌ FAILED: ${currentCheck}`);
    console.error(err);
    process.exit(1);
  }
}

async function runAsyncCheck(name, fn) {
  currentCheck = name;
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`\n❌ FAILED: ${currentCheck}`);
    console.error(err);
    process.exit(1);
  }
}

async function main() {
  console.log('--- Running TaxPro Provider Adapter Test Suite (node:assert, offline) ---\n');

  runCheck('sample sanitizer redacts credentials and taxpayer personal data but preserves shape', () => {
    const cleaned = sanitizeSample({
      status_cd: '1',
      gstin: '27AAAAA0000A1Z5',
      legalName: 'Example Person',
      email: 'owner@example.com',
      mobile: '9876543210',
      auth_token: 'sample-token',
      invoiceNo: 'INV-0001',
      amount: 1234
    });
    assert.deepEqual(cleaned, {
      status_cd: '1',
      gstin: 'REDACTED',
      legalName: 'REDACTED',
      email: 'REDACTED',
      mobile: 'REDACTED',
      auth_token: 'REDACTED',
      invoiceNo: 'REDACTED',
      amount: 1234
    });
  });

  runCheck('TaxPro GetKey RSA signature and AES session-key wrapping match the published demo algorithm', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const aspPassword = crypto.randomBytes(32).toString('base64');
    const sessionKey = crypto.randomBytes(32).toString('base64');
    const encryptedSessionKey = aesEncryptBase64(sessionKey, aspPassword);
    assert.equal(aesDecryptBase64(encryptedSessionKey, aspPassword), sessionKey);
    assert.throws(() => aesEncryptBase64('%%%invalid%%%', sessionKey), /Base64/);
    assert.throws(() => aesDecryptBase64('AQID', aspPassword), /invalid length/);
    const timestamp = formatTaxProTimestamp(new Date(2026, 9, 22, 15, 4, 5, 6));
    assert.match(timestamp, /^22102026150405006000$/);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxpro-key-test-'));
    const keyPath = path.join(tempDir, 'test-key.pem');
    try {
      fs.writeFileSync(keyPath, privateKey, { flag: 'wx' });
      const signature = createSignedContent('TESTASP', timestamp, keyPath);
      assert.equal(crypto.verify(
        'RSA-SHA256',
        Buffer.from(`TESTASP${timestamp}`, 'utf8'),
        publicKey,
        Buffer.from(signature, 'base64')
      ), true);
      const quotePaddedSignature = createSignedContent(' "TESTASP" ', timestamp, keyPath);
      assert.equal(crypto.verify(
        'RSA-SHA256',
        Buffer.from(`TESTASP${timestamp}`, 'utf8'),
        publicKey,
        Buffer.from(quotePaddedSignature, 'base64')
      ), true, 'Signature input must strip quotes and whitespace from aspid');
    } finally {
      if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath);
      fs.rmdirSync(tempDir);
    }
  });

  runCheck('TaxPro signing key validation provides safe diagnostics for missing, malformed, non-existent, and non-RSA keys', () => {
    const timestamp = formatTaxProTimestamp(new Date());

    // 1. Missing aspid
    assert.throws(
      () => createSignedContent('', timestamp, '/any/path'),
      (err) => err.message === 'TAXPRO_ASPID is not configured'
    );

    // 2. Missing key path
    assert.throws(
      () => createSignedContent('TESTASP', timestamp, ''),
      (err) => err.message === 'TAXPRO_ASP_PRIVATE_KEY_PATH is not configured'
    );

    // 3. Non-existent file path
    assert.throws(
      () => createSignedContent('TESTASP', timestamp, '/nonexistent/path/key.pem'),
      (err) => err.message === 'TaxPro ASP signing key file not found at configured path'
    );

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxpro-diag-test-'));
    try {
      // 4. Malformed PEM file
      const malformedKeyPath = path.join(tempDir, 'malformed.pem');
      fs.writeFileSync(malformedKeyPath, '---NOT A VALID PEM---');
      assert.throws(
        () => createSignedContent('TESTASP', timestamp, malformedKeyPath),
        (err) => err.message === 'TaxPro ASP signing key is not a readable PEM private key'
      );

      // 5. Non-RSA key (EC key)
      const ecKeyPath = path.join(tempDir, 'ec-key.pem');
      const { privateKey: ecKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });
      fs.writeFileSync(ecKeyPath, ecKey);
      assert.throws(
        () => createSignedContent('TESTASP', timestamp, ecKeyPath),
        (err) => err.message === 'TaxPro ASP signing key must be an RSA private key'
      );

      // 6. Encrypted RSA key without passphrase vs with passphrase
      const encKeyPath = path.join(tempDir, 'enc-key.pem');
      const testPassphrase = 'TestPassphrase123!';
      const { privateKey: encRsaKey, publicKey: encRsaPub } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: {
          type: 'pkcs8',
          format: 'pem',
          cipher: 'aes-256-cbc',
          passphrase: testPassphrase
        },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
      });
      fs.writeFileSync(encKeyPath, encRsaKey);

      // Without passphrase or wrong passphrase
      assert.throws(
        () => createSignedContent('TESTASP', timestamp, encKeyPath, 'wrong-pass'),
        (err) => err.message.includes('passphrase is incorrect')
      );

      // With correct passphrase
      const sig = createSignedContent('TESTASP', timestamp, encKeyPath, testPassphrase);
      assert.equal(crypto.verify(
        'RSA-SHA256',
        Buffer.from(`TESTASP${timestamp}`, 'utf8'),
        encRsaPub,
        Buffer.from(sig, 'base64')
      ), true);

      // 7. Path with surrounding quotes and whitespace
      const quotedPath = `  "${encKeyPath}"  `;
      const quotedSig = createSignedContent('TESTASP', timestamp, quotedPath, testPassphrase);
      assert.equal(quotedSig, sig);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  await runAsyncCheck('TaxPro GSP session refresh reports missing credentials and key path without exposing secrets', async () => {
    const httpClient = new FakeHttpClient();

    // Missing aspid
    const noAspSession = new TaxProGspSession({ aspid: '', password: 'PASS', privateKeyPath: '/path', httpClient });
    await assert.rejects(
      () => noAspSession.refreshSession(),
      (err) => err.message === 'TAXPRO_ASPID is not configured'
    );

    // Missing password
    const noPassSession = new TaxProGspSession({ aspid: 'ASP', password: '', privateKeyPath: '/path', httpClient });
    await assert.rejects(
      () => noPassSession.refreshSession(),
      (err) => err.message === 'TAXPRO_PASSWORD is not configured'
    );

    // Missing key path
    const noKeySession = new TaxProGspSession({ aspid: 'ASP', password: 'PASS', privateKeyPath: '', httpClient });
    await assert.rejects(
      () => noKeySession.refreshSession(),
      (err) => err.message === 'TAXPRO_ASP_PRIVATE_KEY_PATH is not configured'
    );
  });

  await runAsyncCheck('TaxPro GSP GetKey session is signed, transaction-bound, cached, and sends only encrypted ASP secret', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taxpro-session-test-'));
    const keyPath = path.join(tempDir, 'test-key.pem');
    const aspPassword = crypto.randomBytes(32).toString('base64');
    const sessionKey = crypto.randomBytes(32).toString('base64');
    const httpClient = new FakeHttpClient();
    let now = new Date(2026, 9, 22, 15, 4, 5, 6).getTime();
    try {
      fs.writeFileSync(keyPath, privateKey, { flag: 'wx' });
      httpClient.setHandler((url, config) => {
        assert.equal(url, '/aspapi/v1.0/getKey');
        const { body, headers } = config;
        assert.equal(headers.aspid, 'TESTASP');
        assert.ok(crypto.verify(
          'RSA-SHA256',
          Buffer.from(`TESTASP${body.timestamp}`, 'utf8'),
          publicKey,
          Buffer.from(body.signed_content, 'base64')
        ));
        return {
          status: 200,
          data: {
            status_cd: '1',
            txn: headers.txn,
            session_id: 'TEST_SESSION',
            validity_min: 30,
            enc_key: aesEncryptBase64(sessionKey, aspPassword)
          }
        };
      });
      const session = new TaxProGspSession({
        aspid: 'TESTASP',
        password: aspPassword,
        privateKeyPath: keyPath,
        httpClient,
        now: () => now
      });
      const headers = await session.getHeaders();
      assert.equal(headers.aspid, 'TESTASP');
      assert.equal(headers['session-id'], 'TEST_SESSION');
      assert.equal(headers['asp-secret'], aesEncryptBase64(aspPassword, sessionKey));
      assert.notEqual(headers['asp-secret'], aspPassword);
      assert.equal(httpClient.calls.filter((call) => call.url === '/aspapi/v1.0/getKey').length, 1);
      await session.getHeaders();
      assert.equal(httpClient.calls.filter((call) => call.url === '/aspapi/v1.0/getKey').length, 1);
      now += 26 * 60 * 1000;
      await session.getHeaders();
      assert.equal(httpClient.calls.filter((call) => call.url === '/aspapi/v1.0/getKey').length, 2);
    } finally {
      if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath);
      fs.rmdirSync(tempDir);
    }
  });

  runCheck('operational logger redacts TaxPro credentials and taxpayer identifiers in nested metadata', () => {
    const captured = [];
    const originalLog = console.log;
    console.log = (...args) => captured.push(args.map((value) => (
      typeof value === 'string' ? value : JSON.stringify(value)
    )).join(' '));
    try {
      logger.info('redaction-test', {
        nested: {
          aspid: 'TEST_ASPID_VALUE',
          'asp-secret': 'TEST_ASP_SECRET_VALUE',
          gstin: '27AAAAA0000A1Z5',
          username: 'TEST_TAXPAYER_USERNAME',
          session_id: 'TEST_SESSION_VALUE',
          email: 'test@example.com'
        }
      });
    } finally {
      console.log = originalLog;
    }
    const output = captured.join('\n');
    for (const value of [
      'TEST_ASPID_VALUE', 'TEST_ASP_SECRET_VALUE', '27AAAAA0000A1Z5',
      'TEST_TAXPAYER_USERNAME', 'TEST_SESSION_VALUE', 'test@example.com'
    ]) {
      assert.ok(!output.includes(value), `Logger must not emit ${value}`);
    }
    assert.equal((output.match(/\[REDACTED\]/g) || []).length, 6);
  });

  runCheck('TaxPro adapter accepts only the exact official sandbox and production hosts', () => {
    assert.doesNotThrow(() => new TaxProProvider({ baseURL: 'https://gstapi.charteredinfo.com' }));
    assert.throws(
      () => new TaxProProvider({ baseURL: 'https://fake.charteredinfo.com' }),
      /official TaxPro sandbox or production host/
    );
  });

  runCheck('documented GSP errors map to safe auth, rate-limit, and outage classes', () => {
    const cases = [
      ['GSP014', 'PROVIDER_AUTH', 502, 'Could not complete the request. Please try again.'],
      ['GSP022', 'PROVIDER_AUTH', 502, 'Could not complete the request. Please try again.'],
      ['GSP025', 'RATE_LIMITED', 429, 'Too many requests. Please wait and try again.'],
      ['GSP030', 'PROVIDER_DOWN', 503, 'GST service is unavailable. Please try again later.'],
      ['GSP053', 'OTP_INVALID', 400, 'OTP request has expired or was not found. Please request a new OTP.'],
      ['AUTH4037', 'VALIDATION_ERROR', 400, 'Portal user is not registered with this GSTIN. Please check your portal username and GSTIN.'],
      ['AUTH002', 'VALIDATION_ERROR', 400, 'GST Portal Error (AUTH002): API access is disabled for this GSTIN or GSP is not authorized. Please login to gst.gov.in > My Profile > Manage API Access and enable API access.'],
      ['AUTH003', 'VALIDATION_ERROR', 400, 'GST Portal Error (AUTH003): API access is restricted for this taxpayer status. Please verify GSTIN status on the GST portal.'],
      ['OTP0006', 'VALIDATION_ERROR', 400, 'GST Portal Error (OTP0006): PAN entered does not match the Authorized Signatory registered on the GST portal. For Companies/LLPs, please enter the personal PAN of the designated Director/Partner (4th letter must be "P").'],
      ['OTP0007', 'PROVIDER_DOWN', 503, 'GST Portal Error: GST OTP server is temporarily unavailable. Please retry in a few moments.'],
      ['TEC4001', 'PROVIDER_DOWN', 503, 'GST Portal Error: GST OTP server is temporarily unavailable. Please retry in a few moments.'],
      ['OTP0011', 'SESSION_EXPIRED', 401, 'Please verify OTP again.'],
      ['AUTH4042', 'SESSION_EXPIRED', 401, 'Please verify OTP again.'],
      ['AUT4031', 'PROVIDER_AUTH', 502, 'Could not complete the request. Please try again.'],
      ['GSP101', 'PROVIDER_ERROR', 502, 'Could not complete the request. Please try again.'],
      ['RET2B1023', 'DATA_NOT_AVAILABLE', 404, 'Data for this period is not available yet. Try another month.'],
      ['RET11400', 'PROVIDER_ERROR', 502, 'Could not complete the request. Please try again.'],
      ['RET2B1001', 'PROVIDER_ERROR', 502, 'Could not complete the request. Please try again.'],
      ['RT-3BGV1005', 'VALIDATION_ERROR', 400, 'GST Portal Error (RT-3BGV1005): Return period is invalid (MMYYYY format required).'],
      ['GSP500', 'PROVIDER_DOWN', 503, 'GST service is unavailable. Please try again later.'],
      ['AUTH117', 'VALIDATION_ERROR', 400, 'GST Portal Notice (AUTH117): GSTR-1 is already filed for current period.'],
      ['AUTH119', 'VALIDATION_ERROR', 400, 'GST Portal Notice (AUTH119): GSTR-3B is not filed for previous period. Please file previous GSTR-3B first.'],
      ['RT_FIL_31', 'VALIDATION_ERROR', 400, 'GST Portal Error (RT_FIL_31): Taxpayer is not authorized to file with EVC option (Companies and LLPs must file using Digital Signature Certificate - DSC).'],
      ['RET13506', 'VALIDATION_ERROR', 400, 'GST Portal Error (RET13506): OTP is either expired or incorrect. Please request a fresh OTP and try again.'],
      ['RET13504', 'PROVIDER_DOWN', 503, 'GST Portal Error (RET13504): Unable to process request. GST portal is busy, please try after some time.'],
      ['RET191150', 'VALIDATION_ERROR', 400, 'GST Portal Error (RET191150): IGST is required for interstate supply. Remove CGST and SGST.'],
      ['RET191111', 'VALIDATION_ERROR', 400, 'GST Portal Error (RET191111): Invoice number already exists in GSTR-1 for this period. Please enter correct invoice number.'],
      ['RT-1ABC1002', 'INVALID_GSTIN', 400, 'GST Portal Error (RT-1ABC1002): Taxpayer GSTIN is null or empty. Please select an active GSTIN.'],
      ['UNKNOWN999', 'PROVIDER_ERROR', 502, 'Could not complete the request. Please try again.']
    ];
    for (const [providerCode, expectedCode, expectedStatus, expectedMessage] of cases) {
      const mapped = mapTaxProErrorCode(providerCode);
      assert.equal(mapped.code, expectedCode, `${providerCode} should map to ${expectedCode}`);
      assert.equal(mapped.statusCode, expectedStatus, `${providerCode} should map to HTTP ${expectedStatus}`);
      assert.equal(mapped.message, expectedMessage);
    }
  });

  const fakeClient = new FakeHttpClient();
  const testAspid = 'TESTASP';
  const testPassword = 'TESTPASS';
  const testToken = 'TESTTOKEN';

  const adapter = new TaxProProvider({
    httpClient: fakeClient,
    aspid: testAspid,
    password: testPassword,
    apiProfile: 'legacy'
  });

  // 1. Check doc/otprequest-success.json
  await runAsyncCheck('1. requestOtp with otprequest-success.json sample', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: otpRequestSuccess
    }));

    const res = await adapter.requestOtp('27AAAAA0000A1Z5', 'testuser');
    assert.equal(res.status_cd, '1', 'Expected status_cd "1"');
    assert.ok(typeof res.message === 'string', 'Expected message to be a string');

    assert.equal(fakeClient.calls.length, 1);
    const call = fakeClient.calls[0];
    assert.equal(call.url, '/taxpayerapi/dec/v1.0/authenticate');
    assert.equal(call.config.params.action, 'OTPREQUEST');
    assert.equal(call.config.headers.aspid, testAspid);
    assert.equal(call.config.headers.password, testPassword);
    assert.equal(call.config.params.aspid, undefined);
    assert.equal(call.config.params.password, undefined);
    assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(call.config.params.username, 'testuser');
  });

  // 2. Check doc/authtoken-success.json
  await runAsyncCheck('2. verifyOtp with authtoken-success.json sample returns token, never stores sek', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: authTokenSuccess
    }));

    const res = await adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '123456');
    assert.equal(res.token, authTokenSuccess.auth_token, 'Expected token to match auth_token');
    assert.equal(res.sek, undefined, 'sek must NEVER be stored or returned');
    assert.equal(res.auth_token, undefined, 'Should normalize to token field');

    assert.equal(fakeClient.calls.length, 1);
    const call = fakeClient.calls[0];
    assert.equal(call.url, '/taxpayerapi/dec/v1.0/authenticate');
    assert.equal(call.config.params.action, 'AUTHTOKEN');
    assert.equal(call.config.params.OTP, '123456');
    assert.equal(call.config.headers.aspid, testAspid);
    assert.equal(call.config.headers.password, testPassword);
    assert.equal(call.config.params.aspid, undefined);
    assert.equal(call.config.params.password, undefined);
    assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(call.config.params.username, 'testuser');
  });

  // 2a. Check refreshToken
  await runAsyncCheck('2a. refreshToken with mocked response returns refreshed token, never stores sek', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: {
        status_cd: '1',
        auth_token: 'REFRESHED_AUTH_TOKEN_ABC123',
        expiry: '',
        sek: ''
      }
    }));

    const res = await adapter.refreshToken('27AAAAA0000A1Z5', 'testuser', testToken);
    assert.equal(res.token, 'REFRESHED_AUTH_TOKEN_ABC123');
    assert.equal(res.sek, undefined, 'sek must never be stored or returned');
    assert.equal(res.auth_token, undefined, 'Should normalize to token field');

    assert.equal(fakeClient.calls.length, 1);
    const call = fakeClient.calls[0];
    assert.equal(call.url, '/taxpayerapi/dec/v1.0/authenticate');
    assert.equal(call.config.params.action, 'REFRESHTOKEN');
    assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(call.config.params.username, 'testuser');
    assert.equal(call.config.headers.aspid, testAspid);
    assert.equal(call.config.headers.password, testPassword);
    assert.equal(call.config.headers['auth-token'], testToken);
    assert.equal(call.config.headers.AuthToken, testToken);
    assert.equal(call.config.params.token, undefined);
    assert.equal(call.config.params.auth_token, undefined);
  });

  // 2b. Check requestEvcOtp
  await runAsyncCheck('2b. requestEvcOtp with valid params dispatches EVC OTP', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: {
        status_cd: '1'
      }
    }));

    const res = await adapter.requestEvcOtp('27AAAAA0000A1Z5', 'testuser', 'ABCDE1234F', 'R1', testToken);
    assert.equal(res.status_cd, '1');
    assert.ok(typeof res.message === 'string');

    assert.equal(fakeClient.calls.length, 1);
    const call = fakeClient.calls[0];
    assert.equal(call.url, '/taxpayerapi/dec/v1.0/authenticate');
    assert.equal(call.config.params.action, 'EVCOTP');
    assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(call.config.params.username, 'testuser');
    assert.equal(call.config.params.pan, 'ABCDE1234F');
    assert.equal(call.config.params.form_type, 'R1');
    assert.equal(call.config.headers.aspid, testAspid);
    assert.equal(call.config.headers.password, testPassword);
    assert.equal(call.config.headers['auth-token'], testToken);
    assert.equal(call.config.headers.authtoken, testToken);
  });

  // 2c. Request validation
  await runAsyncCheck('2c. Taxpayer auth methods strictly validate required parameters', async () => {
    // requestOtp validation
    await assert.rejects(() => adapter.requestOtp('invalid-gstin', 'testuser'), { code: 'INVALID_GSTIN' });
    await assert.rejects(() => adapter.requestOtp('27AAAAA0000A1Z5', ''), { code: 'VALIDATION_ERROR' });

    // verifyOtp validation
    await assert.rejects(() => adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '12'), { code: 'VALIDATION_ERROR' });
    await assert.rejects(() => adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '123456789'), { code: 'VALIDATION_ERROR' });
    await assert.rejects(() => adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', 'abc123'), { code: 'VALIDATION_ERROR' });

    // refreshToken validation
    await assert.rejects(() => adapter.refreshToken('27AAAAA0000A1Z5', 'testuser', ''), { code: 'VALIDATION_ERROR' });
    await assert.rejects(() => adapter.refreshToken('27AAAAA0000A1Z5', '', testToken), { code: 'VALIDATION_ERROR' });

    // requestEvcOtp validation
    await assert.rejects(() => adapter.requestEvcOtp('27AAAAA0000A1Z5', 'testuser', 'INVALIDPAN', 'R1', testToken), { code: 'VALIDATION_ERROR' });
    await assert.rejects(() => adapter.requestEvcOtp('27AAAAA0000A1Z5', 'testuser', 'ABCDE1234F', '', testToken), { code: 'VALIDATION_ERROR' });
    await assert.rejects(() => adapter.requestEvcOtp('27AAAAA0000A1Z5', 'testuser', 'ABCDE1234F', 'R1', ''), { code: 'VALIDATION_ERROR' });
  });

  // 2d. Missing ASP credentials fail closed
  await runAsyncCheck('2d. Taxpayer auth methods fail closed when ASP credentials are missing', async () => {
    const unconfiguredAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: '',
      password: ''
    });
    await assert.rejects(() => unconfiguredAdapter.requestOtp('27AAAAA0000A1Z5', 'testuser'), { code: 'PROVIDER_ERROR', statusCode: 500 });
    await assert.rejects(() => unconfiguredAdapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '123456'), { code: 'PROVIDER_ERROR', statusCode: 500 });
    await assert.rejects(() => unconfiguredAdapter.refreshToken('27AAAAA0000A1Z5', 'testuser', testToken), { code: 'PROVIDER_ERROR', statusCode: 500 });
    await assert.rejects(() => unconfiguredAdapter.requestEvcOtp('27AAAAA0000A1Z5', 'testuser', 'ABCDE1234F', 'R1', testToken), { code: 'PROVIDER_ERROR', statusCode: 500 });
  });

  // 2e. Taxpayer authentication separation
  await runAsyncCheck('2e. Taxpayer authentication is completely separated from GSP GetKey session and signing', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: { status_cd: '1', auth_token: 'TOKEN_XYZ' }
    }));

    let gspSessionCalled = false;
    const originalGetHeaders = adapter.gspSession.getHeaders;
    adapter.gspSession.getHeaders = async () => {
      gspSessionCalled = true;
      return originalGetHeaders.call(adapter.gspSession);
    };

    await adapter.requestOtp('27AAAAA0000A1Z5', 'testuser');
    await adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '123456');
    await adapter.refreshToken('27AAAAA0000A1Z5', 'testuser', 'TOKEN_XYZ');
    await adapter.requestEvcOtp('27AAAAA0000A1Z5', 'testuser', 'ABCDE1234F', 'R1', 'TOKEN_XYZ');

    adapter.gspSession.getHeaders = originalGetHeaders;

    assert.equal(gspSessionCalled, false, 'Taxpayer authentication must NEVER call GSP GetKey session');

    for (const call of fakeClient.calls) {
      assert.equal(call.config.headers['session-id'], undefined);
      assert.equal(call.config.headers['asp-secret'], undefined);
      assert.equal(call.config.headers['AspEK'], undefined);
      assert.equal(call.config.headers['state-cd'], undefined);
    }
  });

  // 2f. Expired / invalid token error codes in refreshToken
  await runAsyncCheck('2f. Expired or invalid token codes (AUTH4038, GSP052A) map to SESSION_EXPIRED (401)', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: {
        status_cd: '0',
        error: {
          error_cd: 'GSP052A',
          message: 'GSTN Error: Authtoken Required for GST API RefreshToken action'
        }
      }
    }));

    let caughtErr = null;
    try {
      await adapter.refreshToken('27AAAAA0000A1Z5', 'testuser', testToken);
    } catch (err) {
      caughtErr = err;
    }
    assert.ok(caughtErr);
    assert.equal(caughtErr.code, 'SESSION_EXPIRED');
    assert.equal(caughtErr.statusCode, 401);
    assert.equal(caughtErr.message, 'Please verify OTP again.');
    assert.ok(!caughtErr.message.includes('GSTN Error'));
  });

  // 3. Check doc/gstr2b-error-RET2B1023.json -> DATA_NOT_AVAILABLE (404)
  await runAsyncCheck('3. getReturn GSTR-2B with RET2B1023 sample maps to DATA_NOT_AVAILABLE (404)', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: gstr2bError
    }));

    let caughtError = null;
    try {
      await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '012022', testToken, 'testuser');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, 'Expected getReturn to throw an error');
    assert.equal(caughtError.code, 'DATA_NOT_AVAILABLE', 'Expected code: DATA_NOT_AVAILABLE');
    assert.equal(caughtError.statusCode, 404, 'Expected HTTP 404');
    assert.equal(caughtError.message, 'Data for this period is not available yet. Try another month.');
    assert.ok(!caughtError.message.includes('GSTN Error'), 'Must never forward raw provider message');

    assert.equal(fakeClient.calls.length, 1);
    const call = fakeClient.calls[0];
    assert.equal(call.url, '/taxpayerapi/dec/v1.0/returns/gstr2b');
    assert.equal(call.config.params.action, 'GET2B');
    assert.equal(call.config.params.ret_period, '012022');
    assert.equal(call.config.params.rtnprd, '012022', 'ret_period and rtnprd must have same value');
    assert.equal(call.config.headers['auth-token'], testToken);
    assert.equal(call.config.headers.authtoken, undefined, 'Must not send duplicate authtoken header');
    assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(call.config.params.authtoken, undefined);
    assert.equal(call.config.params.password, undefined);
    assert.equal(call.config.params.aspid, undefined);
  });

  await runAsyncCheck('current API profile uses current routes and documented common headers', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    const currentAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword,
      apiProfile: 'current',
      gstr1ActionRequired: 'N',
      ipUsr: '203.0.113.1',
      // Force 'both' so the test is independent of TAXPRO_PERIOD_PLACEMENT in .env
      periodPlacement: 'both'
    });

    await currentAdapter.getReturn('GSTR1', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
    await currentAdapter.getReturn('GSTR3B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
    await currentAdapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');

    assert.deepEqual(fakeClient.calls.map((call) => call.url), [
      '/taxpayerapi/dec/v4.1/returns/gstr1',
      '/taxpayerapi/dec/v7.0/returns/gstr3b',
      '/taxpayerapi/dec/v4.2/returns/gstr2b'
    ]);
    assert.equal(fakeClient.calls[0].config.params.action, 'B2B');
    for (const call of fakeClient.calls) {
      assert.equal(call.config.headers['auth-token'], testToken, 'Must send hyphenated auth-token header');
      assert.equal(call.config.headers.authtoken, undefined, 'Must not send duplicate authtoken header');
      assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5', 'TaxPro current profile requires gstin in query parameters');
      assert.equal(call.config.params.username, call.url.includes('/v4.1/returns/gstr1') ? 'testuser' : undefined);
      assert.equal(call.config.params.ret_prd, undefined);
      assert.equal(call.config.headers.ret_prd, undefined, 'Must not send ret_prd header in current profile');
      assert.equal(call.config.headers['state-cd'], '27', 'TaxPro current profile requires state-cd header');
      assert.equal(call.config.headers.username, 'testuser');
      assert.equal(call.config.headers['ip-usr'], '203.0.113.1', 'Must forward ip-usr header from config');
      assert.match(
        call.config.headers.txn,
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i,
        'Must send unique UUID v4 txn transaction ID'
      );
    }
    assert.equal(fakeClient.calls[0].config.headers.ret_period, '092026', 'GSTR-1 includes ret_period header in default mode');
    assert.equal(fakeClient.calls[0].config.headers.gstin, '27AAAAA0000A1Z5');
    assert.equal(fakeClient.calls[1].config.headers.ret_period, undefined);
    assert.equal(fakeClient.calls[1].config.headers.gstin, undefined);
    assert.equal(fakeClient.calls[1].config.headers['Content-Type'], 'application/json');
    const txns = fakeClient.calls.map((call) => call.config.headers.txn);
    assert.equal(new Set(txns).size, 3, 'Each return request must receive a unique txn transaction ID');
    assert.equal(fakeClient.calls[0].config.params.ret_period, '092026', 'GSTR-1 includes ret_period in default both mode');
    assert.equal(fakeClient.calls[0].config.params.rtnprd, undefined, 'GSTR-1 does not include rtnprd in query params');
    assert.equal(fakeClient.calls[1].config.params.ret_period, '092026', 'GSTR-3B includes ret_period in default both mode');
    assert.equal(fakeClient.calls[1].config.params.rtnprd, undefined, 'GSTR-3B does not include rtnprd in query params');
    assert.equal(fakeClient.calls[1].config.headers.api_version, '7.0');
    assert.equal(fakeClient.calls[1].config.headers.userrole, 'GSTR3B');
    assert.equal(fakeClient.calls[1].config.headers.rtn_typ, 'GSTR3B');
    assert.equal(fakeClient.calls[2].config.params.ret_period, '092026', 'GSTR-2B includes ret_period in default both mode');
    assert.equal(fakeClient.calls[2].config.params.rtnprd, '092026', 'GSTR-2B GET2B requires rtnprd in query parameters');
    assert.equal(fakeClient.calls[2].config.headers.ret_period, '092026', 'GSTR-2B includes ret_period header');
    assert.equal(fakeClient.calls[2].config.headers.ret_prd, undefined, 'GSTR-2B does not send ret_prd header');
  });

  await runAsyncCheck('GSTR-2B v4.2 GET2B conforms to confirmed contract and omits unconfirmed body or params', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    const currentAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword,
      apiProfile: 'current',
      ipUsr: '203.0.113.1',
      // Force 'both' so test is independent of TAXPRO_PERIOD_PLACEMENT in .env
      periodPlacement: 'both'
    });

    await currentAdapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');

    assert.equal(fakeClient.calls.length, 1);
    const call = fakeClient.calls[0];
    assert.equal(call.url, '/taxpayerapi/dec/v4.2/returns/gstr2b');
    assert.equal(call.config.params.action, 'GET2B');
    assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(call.body, undefined, 'GET2B request must not attach a request body');
    assert.equal(call.config.params.typ, undefined, 'Must not send unconfirmed typ parameter');
    assert.equal(call.config.params.file_num, undefined, 'Must not send unconfirmed file_num parameter');
    assert.equal(call.config.params.api_version, undefined);
    assert.equal(call.config.params.userrole, undefined);
    assert.equal(call.config.params.rtn_typ, undefined);
    assert.equal(call.config.params.int_tran_id, undefined);
    assert.equal(call.config.headers['auth-token'], testToken);
    assert.equal(call.config.headers.ret_period, '092026');
    assert.equal(call.config.headers.ret_prd, undefined);
    assert.equal(call.config.headers['session-id'], undefined, 'Must not send GSP GetKey session headers on /dec/ calls');
    assert.equal(call.config.headers['asp-secret'], undefined, 'Must not send GSP GetKey session headers on /dec/ calls');
  });

  await runAsyncCheck('request-shape guard for current TaxPro API profiles', async () => {
    assert.equal(PERIOD_PLACEMENT, 'both', 'Default PERIOD_PLACEMENT constant must be both');
    // collectorPeriodPlacement is runtime-env driven (TAXPRO_PERIOD_PLACEMENT), skip env-dependent assertion.
    // The collector's fallback default is 'both' per capture-taxpro-samples.js:28.

    const modes = ['both', 'header', 'query'];

    for (const mode of modes) {
      fakeClient.calls = [];
      fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
      const adapterForMode = new TaxProProvider({
        httpClient: fakeClient,
        aspid: testAspid,
        password: testPassword,
        apiProfile: 'current',
        periodPlacement: mode,
        gstr1ActionRequired: 'N',
        ipUsr: '203.0.113.1'
      });

      await adapterForMode.getReturn('GSTR1', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
      await adapterForMode.getReturn('GSTR3B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
      await adapterForMode.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');

      assert.equal(fakeClient.calls.length, 3, `Expected 3 calls for mode: ${mode}`);

      const [gstr1Call, gstr3bCall, gstr2bCall] = fakeClient.calls;

      // 1. Assert routes are preserved
      assert.equal(gstr1Call.url, '/taxpayerapi/dec/v4.1/returns/gstr1');
      assert.equal(gstr3bCall.url, '/taxpayerapi/dec/v7.0/returns/gstr3b');
      assert.equal(gstr2bCall.url, '/taxpayerapi/dec/v4.2/returns/gstr2b');

      // 2. Assert common headers on GSTR-1 and GSTR-2B.
      for (const call of [gstr1Call, gstr2bCall]) {
        const headers = call.config.headers;
        const params = call.config.params;
        const url = call.url;

        // Mandatory headers
        assert.equal(headers['auth-token'], testToken, 'Must send hyphenated auth-token header');
        assert.equal(headers.authtoken, undefined, 'Unhyphenated authtoken header must NOT be sent');
        assert.equal(headers.ret_prd, undefined, 'ret_prd header must NOT be sent in current profile');
        assert.equal(headers.aspid, testAspid);
        assert.equal(headers.password, testPassword);
        assert.equal(headers.gstin, '27AAAAA0000A1Z5');
        assert.equal(headers.username, 'testuser');
        assert.equal(headers['state-cd'], '27', 'Must send state-cd (first two digits of GSTIN)');
        assert.equal(headers['ip-usr'], '203.0.113.1');
        assert.match(headers.txn, /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i);

        // Security check: no credentials ever appear in URL string or query parameters
        assert.ok(!url.includes(testAspid), 'URL must never contain aspid');
        assert.ok(!url.includes(testPassword), 'URL must never contain password');
        assert.ok(!url.includes(testToken), 'URL must never contain auth token');
        assert.equal(params.aspid, undefined, 'query parameters must never contain aspid');
        assert.equal(params.password, undefined, 'query parameters must never contain password');
        assert.equal(params.authtoken, undefined, 'query parameters must never contain authtoken');
        assert.equal(params['auth-token'], undefined, 'query parameters must never contain auth-token');
        assert.equal(params.username, call === gstr1Call ? 'testuser' : undefined);
        assert.equal(params.ret_prd, undefined, 'current profile never passes ret_prd in query params');

        // Check header ret_period placement per mode
        if (mode === 'both' || mode === 'header') {
          assert.equal(headers.ret_period, '092026', `ret_period header must be sent in ${mode} mode`);
        } else {
          assert.equal(headers.ret_period, undefined, `ret_period header must NOT be sent in ${mode} mode`);
        }
      }

      const gstr3bHeaders = gstr3bCall.config.headers;
      assert.equal(gstr3bHeaders.username, 'testuser');
      assert.equal(gstr3bHeaders['auth-token'], testToken);
      assert.equal(gstr3bHeaders['state-cd'], '27');
      assert.equal(gstr3bHeaders['ip-usr'], '203.0.113.1');
      assert.equal(gstr3bHeaders.api_version, '7.0');
      assert.equal(gstr3bHeaders.userrole, 'GSTR3B');
      assert.equal(gstr3bHeaders.rtn_typ, 'GSTR3B');
      assert.equal(gstr3bHeaders['Content-Type'], 'application/json');
      assert.equal(gstr3bHeaders.aspid, testAspid);
      assert.equal(gstr3bHeaders.password, testPassword);
      assert.equal(gstr3bHeaders.gstin, undefined);
      assert.equal(gstr3bHeaders.ret_period, undefined);
      assert.match(gstr3bHeaders.txn, /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i);

      // 3. Assert intended query parameter names per mode
      if (mode === 'both') {
        // GSTR-1: action, gstin, username, ret_period
        assert.deepEqual(Object.keys(gstr1Call.config.params).sort(), ['action', 'gstin', 'username', 'ret_period'].sort());
        assert.equal(gstr1Call.config.params.action, 'B2B');
        assert.equal(gstr1Call.config.params.username, 'testuser');
        assert.equal(gstr1Call.config.params.ret_period, '092026');

        // GSTR-3B: action, gstin, ret_period
        assert.deepEqual(Object.keys(gstr3bCall.config.params).sort(), ['action', 'gstin', 'ret_period'].sort());
        assert.equal(gstr3bCall.config.params.action, 'RETSUM');
        assert.equal(gstr3bCall.config.params.ret_period, '092026');

        // GSTR-2B: action, gstin, ret_period, rtnprd
        assert.deepEqual(Object.keys(gstr2bCall.config.params).sort(), ['action', 'gstin', 'ret_period', 'rtnprd'].sort());
        assert.equal(gstr2bCall.config.params.action, 'GET2B');
        assert.equal(gstr2bCall.config.params.ret_period, '092026');
        assert.equal(gstr2bCall.config.params.rtnprd, '092026');
      } else if (mode === 'header') {
        // GSTR-1: action, gstin, username (period in header)
        assert.deepEqual(Object.keys(gstr1Call.config.params).sort(), ['action', 'gstin', 'username'].sort());
        assert.equal(gstr1Call.config.params.action, 'B2B');
        assert.equal(gstr1Call.config.params.username, 'testuser');
        assert.equal(gstr1Call.config.params.ret_period, undefined);

        // GSTR-3B: action, gstin (no ret_period)
        assert.deepEqual(Object.keys(gstr3bCall.config.params).sort(), ['action', 'gstin'].sort());
        assert.equal(gstr3bCall.config.params.action, 'RETSUM');
        assert.equal(gstr3bCall.config.params.ret_period, undefined);

        // GSTR-2B: action, gstin (no ret_period, no rtnprd)
        assert.deepEqual(Object.keys(gstr2bCall.config.params).sort(), ['action', 'gstin'].sort());
        assert.equal(gstr2bCall.config.params.action, 'GET2B');
        assert.equal(gstr2bCall.config.params.ret_period, undefined);
        assert.equal(gstr2bCall.config.params.rtnprd, undefined);
      } else if (mode === 'query') {
        // GSTR-1: action, gstin, username, ret_period
        assert.deepEqual(Object.keys(gstr1Call.config.params).sort(), ['action', 'gstin', 'username', 'ret_period'].sort());
        assert.equal(gstr1Call.config.params.action, 'B2B');
        assert.equal(gstr1Call.config.params.username, 'testuser');
        assert.equal(gstr1Call.config.params.ret_period, '092026');

        // GSTR-3B: action, gstin, ret_period
        assert.deepEqual(Object.keys(gstr3bCall.config.params).sort(), ['action', 'gstin', 'ret_period'].sort());
        assert.equal(gstr3bCall.config.params.action, 'RETSUM');
        assert.equal(gstr3bCall.config.params.ret_period, '092026');

        // GSTR-2B: action, gstin, ret_period, rtnprd
        assert.deepEqual(Object.keys(gstr2bCall.config.params).sort(), ['action', 'gstin', 'ret_period', 'rtnprd'].sort());
        assert.equal(gstr2bCall.config.params.action, 'GET2B');
        assert.equal(gstr2bCall.config.params.ret_period, '092026');
        assert.equal(gstr2bCall.config.params.rtnprd, '092026');
      }
    }
  });

  await runAsyncCheck('legacy API profile matches the TaxPro sandbox email routes and period fields', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    await adapter.getReturn('GSTR1', '27AAAAA0000A1Z5', '022022', testToken, 'testuser');
    await adapter.getReturn('GSTR3B', '27AAAAA0000A1Z5', '022022', testToken, 'testuser');
    await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '012022', testToken, 'testuser');

    assert.deepEqual(fakeClient.calls.map((call) => call.url), [
      '/taxpayerapi/dec/v2.0/returns/gstr1',
      '/taxpayerapi/dec/v0.3/returns/gstr3b',
      '/taxpayerapi/dec/v1.0/returns/gstr2b'
    ]);
    assert.equal(fakeClient.calls[1].config.headers.api_version, '0.3');

    await adapter.offsetGstr3b('022022', {
      gstin: '27AAAAA0000A1Z5',
      username: 'testuser',
      token: testToken,
      body: {
        pdcash: [{ liab_ldg_id: 0, trans_typ: 30002, ipd: 100, cpd: 0, spd: 0, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }],
        pdnls: []
      }
    });
    const legacyOffsetCall = fakeClient.calls[3];
    assert.equal(legacyOffsetCall.url, '/taxpayerapi/dec/v0.3/returns/gstr3b');
    assert.equal(legacyOffsetCall.config.params.action, 'RETOFFSET');
    assert.equal(legacyOffsetCall.config.headers.api_version, '0.3');
    fakeClient.calls.pop();
    assert.equal(fakeClient.calls[0].config.params.ret_period, '022022');
    assert.equal(fakeClient.calls[1].config.params.ret_period, '022022');
    assert.equal(fakeClient.calls[2].config.params.ret_period, '012022');
    assert.equal(fakeClient.calls[2].config.params.rtnprd, '012022');
    for (const call of fakeClient.calls) {
      assert.equal(call.config.headers.aspid, testAspid);
      assert.equal(call.config.headers.password, testPassword);
      assert.equal(call.config.headers['auth-token'], testToken, 'Must send hyphenated auth-token header');
      assert.equal(call.config.headers.authtoken, undefined, 'Must not send duplicate authtoken header');
      assert.equal(call.config.params.gstin, '27AAAAA0000A1Z5');
      assert.equal(call.config.params.aspid, undefined);
      assert.equal(call.config.params.password, undefined);
      assert.equal(call.config.params.authtoken, undefined);
    }
  });

  await runAsyncCheck('GSTR-1 v2.0 catalogue routes advertise API version 2.1', async () => {
    fakeClient.calls = [];
    const regularSummary = {
      gstin: '27AAAAA0000A1Z5',
      ret_period: '022022',
      chksum: 'TEST-SUMMARY-CHECKSUM',
      newSumFlag: true,
      sec_sum: []
    };
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: config.params.action === 'RETSAVE'
        ? { reference_id: 'TEST-RETSAVE-REF' }
        : config.params.action === 'RETSUM'
          ? JSON.stringify(regularSummary)
          : { status_cd: '1', ack_num: 'TEST-ACK' }
    }));
    const tokenRequiredAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword
    });
    await assert.rejects(
      () => tokenRequiredAdapter.saveGstr1(
        { gstin: '27AAAAA0000A1Z5', fp: '022022' },
        { gstin: '27AAAAA0000A1Z5', period: '022022', username: 'testuser' }
      ),
      { code: 'SESSION_EXPIRED' }
    );
    assert.equal(fakeClient.calls.length, 0, 'RETSAVE must not be sent without a GST auth token');

    const saveResult = await adapter.saveGstr1(
      { gstin: '27AAAAA0000A1Z5', fp: '022022' },
      { gstin: '27AAAAA0000A1Z5', period: '022022', username: 'testuser', gstToken: testToken }
    );
    assert.equal(saveResult.ref_id, 'TEST-RETSAVE-REF');
    await adapter.fileGstr1('022022', {
      gstin: '27AAAAA0000A1Z5',
      username: 'testuser',
      token: testToken,
      pan: 'ABCDE1234F',
      otp: '123456'
    });

    assert.deepEqual(fakeClient.calls.map((call) => call.url), [
      '/taxpayerapi/dec/v2.0/returns/gstr1',
      '/taxpayerapi/dec/v2.0/returns/gstr1',
      '/taxpayerapi/dec/v2.0/returns/gstr1'
    ]);
    assert.equal(fakeClient.calls[0].config.params.action, 'RETSAVE');
    assert.equal(fakeClient.calls[0].config.headers.api_version, '2.1');
    assert.equal(fakeClient.calls[1].config.params.action, 'RETSUM');
    assert.equal(fakeClient.calls[2].config.params.action, 'RETFILE');
    assert.equal(fakeClient.calls[1].config.headers.api_version, '2.1');
    assert.equal(fakeClient.calls[2].config.headers.api_version, '2.1');
    assert.deepEqual(JSON.parse(fakeClient.calls[2].body), {
      gstin: '27AAAAA0000A1Z5',
      ret_period: '022022',
      chksum: 'TEST-SUMMARY-CHECKSUM',
      newSumFlag: true,
      sec_sum: []
    });
  });

  await runAsyncCheck('legacy PROCEEDFILE sends required request body and fails closed on upstream error', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    await adapter.proceedToFile('022022', {
      gstin: '27AAAAA0000A1Z5',
      username: 'testuser',
      gstToken: testToken
    });
    const proceedCall = fakeClient.calls[0];
    assert.equal(proceedCall.url, '/taxpayerapi/dec/v1.1/returns/gstrptf');
    assert.equal(proceedCall.config.params.action, 'RETNEWPTF');
    assert.deepEqual(proceedCall.body, {
      gstin: '27AAAAA0000A1Z5',
      ret_period: '022022'
    });

    fakeClient.calls = [];
    await adapter.proceedToFile('022022', {
      gstin: '27AAAAA0000A1Z5',
      username: 'testuser',
      gstToken: testToken,
      isNil: true
    });
    assert.deepEqual(fakeClient.calls[0].body, {
      gstin: '27AAAAA0000A1Z5',
      ret_period: '022022',
      isnil: 'Y'
    });

    fakeClient.setHandler(() => ({
      status: 200,
      data: { status_cd: '0', error: { error_cd: 'RETFILE_NOT_READY' } }
    }));
    await assert.rejects(
      () => adapter.proceedToFile('022022', {
        gstin: '27AAAAA0000A1Z5',
        username: 'testuser',
        gstToken: testToken
      }),
      { code: 'PROVIDER_ERROR' }
    );
  });

  await runAsyncCheck('current GSTR-1 RETSAVE uses documented route and reference_id response', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({
      status: 200,
      data: { reference_id: 'CURRENT-RETSAVE-REF' }
    }));
    const currentAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword,
      apiProfile: 'current'
    });

    const result = await currentAdapter.saveGstr1(
      { gstin: '27AAAAA0000A1Z5', fp: '022022' },
      { gstin: '27AAAAA0000A1Z5', period: '022022', username: 'testuser', gstToken: testToken }
    );

    assert.equal(fakeClient.calls[0].url, '/taxpayerapi/dec/v4.1/returns/gstr1');
    assert.equal(fakeClient.calls[0].config.params.action, 'RETSAVE');
    assert.equal(result.ref_id, 'CURRENT-RETSAVE-REF');
    assert.equal(result.data.status_cd, undefined);

    fakeClient.setHandler(() => ({ status: 200, data: {} }));
    await assert.rejects(
      () => currentAdapter.saveGstr1(
        { gstin: '27AAAAA0000A1Z5', fp: '022022' },
        { gstin: '27AAAAA0000A1Z5', period: '022022', username: 'testuser', gstToken: testToken }
      ),
      { code: 'PROVIDER_ERROR' }
    );
  });

  await runAsyncCheck('current GSTR-3B save, summary, offset, and EVC filing use collection v7.0 route', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1', reference_id: 'REF-123', ack_num: 'TEST-ACK', message: 'Payment of tax successfully done', sup_details: {}, itc_elg: {} } }));
    const currentAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword,
      apiProfile: 'current',
      ipUsr: '203.0.113.1',
      // Force 'both' so test is independent of TAXPRO_PERIOD_PLACEMENT in .env
      periodPlacement: 'both'
    });
    const options = {
      gstin: '27AAAAA0000A1Z5',
      username: 'testuser',
      period: '092026',
      gstToken: testToken
    };

    await currentAdapter.saveGstr3b({ gstin: options.gstin, ret_period: options.period }, options);
    await currentAdapter.getGstr3bRetSum(options.gstin, options.period, options);
    await currentAdapter.offsetGstr3b(options.period, {
      ...options,
      body: {
        pdcash: [{ liab_ldg_id: 30002, trans_typ: 30002, ipd: 100, cpd: 50, spd: 50, cspd: 0, i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0, c_lfeepd: 0, s_lfeepd: 0 }],
        pditc: { liab_ldg_id: 30002, trans_typ: 30002, i_pdi: 200, i_pdc: 0, i_pds: 0, c_pdi: 0, c_pdc: 100, s_pdi: 0, s_pds: 100, cs_pdcs: 0 },
        nettaxpay: [{ trans_typ: 30002, trans_desc: 'Other than reverse charge', liab_ldg_id: 30002, igst: { tx: 300, intr: 0, fee: 0 }, cgst: { tx: 150, intr: 0, fee: 0 }, sgst: { tx: 150, intr: 0, fee: 0 }, cess: { tx: 0, intr: 0, fee: 0 } }]
      }
    });
    const result = await currentAdapter.fileGstr3b(options.period, {
      ...options,
      pan: 'ABCDE1234F',
      otp: '123456',
      mode: 'EVC'
    });

    assert.equal(result.arn, 'TEST-ACK');
    assert.deepEqual(fakeClient.calls.map((call) => call.url), Array(5).fill('/taxpayerapi/dec/v7.0/returns/gstr3b'));
    for (const call of fakeClient.calls) {
      assert.equal(call.config.headers.api_version, '7.0');
      assert.equal(call.config.headers.userrole, 'GSTR3B');
      assert.equal(call.config.headers.rtn_typ, 'GSTR3B');
      assert.equal(call.config.headers['ip-usr'], '203.0.113.1');
      assert.match(call.config.headers.txn, /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i);
    }
    assert.equal(fakeClient.calls[0].config.params.action, 'RETSAVE');
    assert.equal(fakeClient.calls[1].config.params.action, 'RETSUM');
    assert.equal(fakeClient.calls[2].config.params.action, 'RETOFFSET');
    assert.equal(fakeClient.calls[2].config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(fakeClient.calls[2].config.params.ret_period, '092026');
    assert.equal(fakeClient.calls[2].body.gstin, undefined);
    assert.equal(fakeClient.calls[2].body.ret_period, undefined);
    assert.equal(fakeClient.calls[2].body.pdcash[0].trans_typ, 30002);
    assert.equal(fakeClient.calls[2].body.pdcash[0].ipd, 100);
    assert.equal(fakeClient.calls[2].body.pditc.trans_typ, 30002);
    assert.equal(fakeClient.calls[2].body.pditc.i_pdi, 200);
    assert.equal(fakeClient.calls[2].body.nettaxpay[0].trans_desc, 'Other than reverse charge');
    assert.equal(fakeClient.calls[4].config.params.action, 'RETFILE');
    assert.equal(typeof fakeClient.calls[4].config.params.sign, 'string');
  });

  await runAsyncCheck('current GSTR-1 save, EVCOTP, RETSUM, and RETFILE use collection v4.1 contract', async () => {
    fakeClient.calls = [];
    const summaryResponse = {
      gstin: '27AAAAA0000A1Z5',
      ret_period: '092026',
      status_cd: '1',
      chksum: 'SUMMARY-CHECKSUM',
      newSumFlag: true,
      sec_sum: [{
        sec_nm: 'B2B',
        chksum: 'SECTION-CHECKSUM',
        ttl_rec: 1,
        ttl_tax: 100,
        ttl_igst: 100,
        ttl_sgst: 0,
        ttl_cgst: 0,
        ttl_val: 1000,
        ttl_cess: 0
      }]
    };
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: config.params.action === 'RETSUM'
        ? JSON.stringify(summaryResponse)
        : config.params.action === 'RETSAVE'
          ? { reference_id: 'CURRENT-RETSAVE-REF' }
          : config.params.action === 'RETFILE'
            ? { ack_num: 'GSTR1-ACK' }
            : { status_cd: '1' }
    }));
    const currentAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword,
      apiProfile: 'current',
      ipUsr: '203.0.113.1',
      // Force 'both' so test is independent of TAXPRO_PERIOD_PLACEMENT in .env
      periodPlacement: 'both'
    });
    const gstin = '27AAAAA0000A1Z5';
    const username = 'testuser';
    const period = '092026';
    const token = testToken;

    await currentAdapter.saveGstr1(
      { gstin, fp: period, gt: 0, cur_gt: 1000, b2b: [] },
      { gstin, period, username, gstToken: token }
    );
    await currentAdapter.requestEvcOtp(gstin, username, 'ABCDE1234F', 'R1', token, period);
    const result = await currentAdapter.fileGstr1(period, {
      gstin,
      username,
      gstToken: token,
      pan: 'ABCDE1234F',
      otp: '123456',
      mode: 'EVC'
    });

    assert.equal(result.arn, 'GSTR1-ACK');
    assert.deepEqual(fakeClient.calls.map((call) => call.url), [
      '/taxpayerapi/dec/v4.1/returns/gstr1',
      '/taxpayerapi/dec/v4.1/returns/gstr1',
      '/taxpayerapi/dec/v4.1/returns/gstr1',
      '/taxpayerapi/dec/v4.1/returns/gstr1'
    ]);
    assert.equal(fakeClient.calls[0].config.params.action, 'RETSAVE');
    assert.equal(fakeClient.calls[0].config.headers.api_version, '4.1');
    assert.equal(fakeClient.calls[1].config.params.action, 'EVCOTP');
    assert.equal(fakeClient.calls[1].config.params.ret_period, period);
    assert.equal(fakeClient.calls[1].config.params.form_type, 'R1');
    assert.deepEqual(Object.keys(fakeClient.calls[1].config.params).sort(), [
      'action', 'aspid', 'form_type', 'gstin', 'authtoken', 'pan', 'ret_period', 'username'
    ].sort());
    assert.deepEqual(fakeClient.calls[1].config.headers, { password: testPassword });
    assert.equal(fakeClient.calls[2].config.params.action, 'RETSUM');
    assert.equal(fakeClient.calls[3].config.params.action, 'RETFILE');
    assert.equal(fakeClient.calls[2].config.headers['Content-Type'], 'application/json');
    assert.equal(fakeClient.calls[3].config.headers['Content-Type'], 'application/json');
    assert.equal(fakeClient.calls[3].config.params.st, 'EVC');
    assert.equal(fakeClient.calls[3].config.params.sid, 'ABCDE1234F|123456');
    const fileBody = JSON.parse(fakeClient.calls[3].body);
    assert.deepEqual(Object.keys(fileBody).sort(), ['chksum', 'gstin', 'newSumFlag', 'ret_period', 'sec_sum']);
    assert.equal(fileBody.chksum, summaryResponse.chksum);
    assert.equal(fileBody.newSumFlag, summaryResponse.newSumFlag);
    assert.equal(typeof fileBody.newSumFlag, 'boolean');
    assert.deepEqual(fileBody.sec_sum, summaryResponse.sec_sum);

    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => {
      if (config.params.action === 'EVCOTP') {
        return { status: 200, data: { status_cd: '0', error: { error_cd: 'EVC_REJECTED' } } };
      }
      return { status: 200, data: { status_cd: '1' } };
    });
    await assert.rejects(
      () => currentAdapter.requestEvcOtp(gstin, username, 'ABCDE1234F', 'R1', token, period),
      { code: 'PROVIDER_ERROR' }
    );
    assert.equal(fakeClient.calls.length, 1, 'Documented EVCOTP failure must not trigger alternate routes');
    assert.equal(fakeClient.calls[0].url, '/taxpayerapi/dec/v4.1/returns/gstr1');

    fakeClient.calls = [];
    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: config.params.action === 'RETSUM'
        ? JSON.stringify({ ...summaryResponse, newSumFlag: 'Y' })
        : { ack_num: 'SHOULD-NOT-FILE' }
    }));
    await assert.rejects(
      () => currentAdapter.fileGstr1(period, {
        gstin,
        username,
        gstToken: token,
        pan: 'ABCDE1234F',
        otp: '123456',
        mode: 'EVC'
      }),
      { code: 'PROVIDER_ERROR' }
    );
    assert.equal(fakeClient.calls.some((call) => call.config.params.action === 'RETFILE'), false);

    fakeClient.setHandler((url, config) => ({
      status: 200,
      data: config.params.action === 'RETSUM'
        ? JSON.stringify(summaryResponse)
        : { status_cd: '1' }
    }));
    await assert.rejects(
      () => currentAdapter.fileGstr1(period, {
        gstin,
        username,
        gstToken: token,
        pan: 'ABCDE1234F',
        otp: '123456',
        mode: 'EVC'
      }),
      { code: 'PROVIDER_ERROR' }
    );
  });

  await runAsyncCheck('current GSTR-1 B2B request follows the collection contract without an action flag', async () => {
    fakeClient.calls = [];
    const unconfirmedAdapter = new TaxProProvider({
      httpClient: fakeClient,
      apiProfile: 'current',
      periodPlacement: 'both',
      ipUsr: '203.0.113.1'
    });
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    await unconfirmedAdapter.getReturn('GSTR1', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
    await unconfirmedAdapter.getReturn('GSTR3B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
    await unconfirmedAdapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
    assert.equal(fakeClient.calls.length, 3);
    assert.equal(fakeClient.calls[0].config.params.username, 'testuser');
    assert.equal(fakeClient.calls[0].config.params.action, 'B2B');
    assert.equal(fakeClient.calls[0].config.params.action_required, undefined);
    assert.equal(fakeClient.calls[1].config.headers.api_version, '7.0');
    assert.equal(fakeClient.calls[1].config.headers.userrole, 'GSTR3B');
    assert.equal(fakeClient.calls[2].config.headers.ret_period, '092026');
    assert.equal(fakeClient.calls[0].config.headers['auth-token'], testToken);
    assert.equal(fakeClient.calls[1].config.headers['auth-token'], testToken);
    assert.equal(fakeClient.calls[2].config.headers['auth-token'], testToken);
    assert.equal(fakeClient.calls[1].config.params.gstin, '27AAAAA0000A1Z5');
    assert.equal(fakeClient.calls[0].config.headers['ip-usr'], '203.0.113.1');
    assert.equal(fakeClient.calls[1].config.headers['ip-usr'], '203.0.113.1');
    assert.match(
      fakeClient.calls[0].config.headers.txn,
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i
    );
    assert.match(
      fakeClient.calls[1].config.headers.txn,
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i
    );
    assert.notEqual(fakeClient.calls[0].config.headers.txn, fakeClient.calls[1].config.headers.txn);
    assert.equal(fakeClient.calls[1].config.params.ret_period, '092026');
    assert.equal(fakeClient.calls[1].config.params.rtnprd, undefined);
  });

  await runAsyncCheck('current API profile fails safely when TAXPRO_GSP_IP_USR is missing', async () => {
    fakeClient.calls = [];
    const savedEnvIp = process.env.TAXPRO_GSP_IP_USR;
    delete process.env.TAXPRO_GSP_IP_USR;
    try {
      const noIpAdapter = new TaxProProvider({
        httpClient: fakeClient,
        aspid: testAspid,
        password: testPassword,
        apiProfile: 'current',
        gstr1ActionRequired: 'N',
        ipUsr: ''
      });

      await assert.rejects(
        () => noIpAdapter.getReturn('GSTR1', '27AAAAA0000A1Z5', '092026', testToken, 'testuser'),
        (error) => {
          assert.equal(error.code, 'PROVIDER_ERROR');
          assert.equal(error.statusCode, 500);
          assert.match(error.message, /TAXPRO_GSP_IP_USR is required/);
          return true;
        }
      );
      assert.equal(fakeClient.calls.length, 0, 'No HTTP request should be sent when ip-usr is missing');
    } finally {
      if (savedEnvIp !== undefined) {
        process.env.TAXPRO_GSP_IP_USR = savedEnvIp;
      } else {
        delete process.env.TAXPRO_GSP_IP_USR;
      }
    }
  });

  runCheck('return period validator strictly enforces MMYYYY format and calendar boundaries', () => {
    // Valid historical and current MMYYYY periods
    assert.equal(isValidPeriod('012022'), true, '012022 should be valid MMYYYY');
    assert.equal(isValidPeriod('022022'), true, '022022 should be valid MMYYYY');
    assert.equal(isValidPeriod('122025'), true, '122025 should be valid MMYYYY');
    assert.equal(isValidPeriod('092026'), true, '092026 should be valid MMYYYY format');

    // Invalid format, length, separators, or non-numeric
    assert.equal(isValidPeriod(''), false, 'Empty string should be invalid');
    assert.equal(isValidPeriod(null), false, 'null should be invalid');
    assert.equal(isValidPeriod(undefined), false, 'undefined should be invalid');
    assert.equal(isValidPeriod('01-2022'), false, 'Hyphenated period should be invalid');
    assert.equal(isValidPeriod('01/2022'), false, 'Slashed period should be invalid');
    assert.equal(isValidPeriod('202201'), false, 'YYYYMM should be invalid');
    assert.equal(isValidPeriod('12022'), false, '5-digit period should be invalid');
    assert.equal(isValidPeriod('0120222'), false, '7-digit period should be invalid');
    assert.equal(isValidPeriod('MMYYYY'), false, 'Placeholder string should be invalid');

    // Invalid months
    assert.equal(isValidPeriod('002022'), false, 'Month 00 should be invalid');
    assert.equal(isValidPeriod('132022'), false, 'Month 13 should be invalid');

    // Distant future periods
    assert.equal(isValidPeriod('012099'), false, 'Distant future period should be invalid');
  });

  await runAsyncCheck('current return request headers strictly contain required keys and exclude unverified keys', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    const currentAdapter = new TaxProProvider({
      httpClient: fakeClient,
      aspid: testAspid,
      password: testPassword,
      apiProfile: 'current',
      gstr1ActionRequired: 'Y',
      ipUsr: '198.51.100.25',
      // Force 'both' so test is independent of TAXPRO_PERIOD_PLACEMENT in .env
      periodPlacement: 'both'
    });

    const testGstin = '33AANCS2882A1ZG'; // Tamil Nadu (state-cd: '33')
    const testUser = 'TN_NT2.2265';
    const testPeriod = '092026';

    await currentAdapter.getReturn('GSTR1', testGstin, testPeriod, testToken, testUser);
    await currentAdapter.getReturn('GSTR3B', testGstin, testPeriod, testToken, testUser);
    await currentAdapter.getReturn('GSTR2B', testGstin, testPeriod, testToken, testUser);

    assert.equal(fakeClient.calls.length, 3);
    const expectedHeaderKeys = [
      'aspid', 'password', 'auth-token', 'gstin', 'username',
      'state-cd', 'ret_period', 'txn', 'ip-usr'
    ].sort();
    const expectedGstr3bHeaderKeys = [
      'username', 'auth-token', 'aspid', 'password', 'state-cd', 'ip-usr',
      'txn', 'api_version', 'userrole', 'rtn_typ', 'Content-Type'
    ].sort();

    for (let i = 0; i < 3; i++) {
      const call = fakeClient.calls[i];
      const actualKeys = Object.keys(call.config.headers).sort();
      assert.deepEqual(
        actualKeys,
        i === 1 ? expectedGstr3bHeaderKeys : expectedHeaderKeys,
        `Call ${i} must have exact expected header keys`
      );

      // Verify header values
      assert.equal(call.config.headers['auth-token'], testToken);
      assert.equal(call.config.headers.username, testUser);
      assert.equal(call.config.headers['state-cd'], '33', 'state-cd must be first 2 characters of GSTIN');
      assert.equal(call.config.headers['ip-usr'], '198.51.100.25');
      assert.match(call.config.headers.txn, /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i);
      if (i === 1) {
        assert.equal(call.config.headers.aspid, testAspid);
        assert.equal(call.config.headers.password, testPassword);
        assert.equal(call.config.headers.api_version, '7.0');
        assert.equal(call.config.headers.userrole, 'GSTR3B');
        assert.equal(call.config.headers.rtn_typ, 'GSTR3B');
        assert.equal(call.config.headers['Content-Type'], 'application/json');
      } else {
        assert.equal(call.config.headers.aspid, testAspid);
        assert.equal(call.config.headers.password, testPassword);
        assert.equal(call.config.headers.gstin, testGstin);
        assert.equal(call.config.headers.ret_period, testPeriod);
      }

      // Verify excluded keys
      assert.equal(call.config.headers.authtoken, undefined, 'Must not send unhyphenated authtoken');
      assert.equal(call.config.headers.ret_prd, undefined, 'ret_prd header must not be set');
      assert.equal(call.config.headers.rtnprd, undefined, 'rtnprd header must not be set in headers');
    }

    // Verify query parameters per return type in default both mode
    assert.deepEqual(fakeClient.calls[0].config.params, {
      action: 'B2B',
      gstin: testGstin,
      username: testUser,
      ret_period: testPeriod
    });
    assert.deepEqual(fakeClient.calls[1].config.params, {
      action: 'RETSUM',
      gstin: testGstin,
      ret_period: testPeriod
    });
    assert.deepEqual(fakeClient.calls[2].config.params, {
      action: 'GET2B',
      gstin: testGstin,
      ret_period: testPeriod,
      rtnprd: testPeriod
    });
  });

  runCheck('safe header diagnostics reports header names and presence only, never values or secrets', () => {
    const testHeaders = {
      aspid: testAspid,
      password: testPassword,
      'auth-token': testToken,
      gstin: '27AAAAA0000A1Z5',
      'state-cd': '27',
      ret_prd: '092026',
      txn: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
      'ip-usr': '203.0.113.1',
      empty_field: '',
      null_field: null,
      undef_field: undefined
    };

    for (const fn of [formatSafeHeaderDiagnostics, collectorFormatDiagnostics]) {
      const diagnostics = fn(testHeaders);
      assert.deepEqual(diagnostics, {
        aspid: '[PRESENT]',
        password: '[PRESENT]',
        'auth-token': '[PRESENT]',
        gstin: '[PRESENT]',
        'state-cd': '[PRESENT]',
        ret_prd: '[PRESENT]',
        txn: '[PRESENT]',
        'ip-usr': '[PRESENT]',
        empty_field: '[EMPTY]',
        null_field: '[EMPTY]',
        undef_field: '[EMPTY]'
      });

      const serialized = JSON.stringify(diagnostics);
      const sensitiveValues = [
        testAspid, testPassword, testToken,
        '27AAAAA0000A1Z5', '092026', '3fa85f64-5717-4562-b3fc-2c963f66afa6', '203.0.113.1'
      ];
      for (const val of sensitiveValues) {
        assert.ok(!serialized.includes(val), `Serialized safe diagnostics must not leak "${val}"`);
      }
    }
  });

  runCheck('safe provider error message extraction sanitizes sensitive taxpayer and credential strings', () => {
    assert.equal(providerErrorMessage(null), null);
    assert.equal(providerErrorMessage({}), null);
    assert.equal(providerErrorMessage({ status_cd: '0' }), null);

    const normal = providerErrorMessage({
      status_cd: '0',
      error: {
        error_cd: 'AUTH4037',
        message: 'GSTN Error: API Access is not enabled for the taxpayer'
      }
    });
    assert.equal(normal, 'GSTN Error: API Access is not enabled for the taxpayer');

    const withSensitive = providerErrorMessage({
      status_cd: '0',
      error: {
        error_cd: 'AUTH403',
        message: 'Error for 27AAAAA0000A1Z5 user test@example.com phone 9876543210 pan ABCDE1234F token abcdef0123456789abcdef0123456789\r\n'
      }
    });
    assert.ok(!withSensitive.includes('27AAAAA0000A1Z5'));
    assert.ok(!withSensitive.includes('test@example.com'));
    assert.ok(!withSensitive.includes('9876543210'));
    assert.ok(!withSensitive.includes('ABCDE1234F'));
    assert.ok(!withSensitive.includes('abcdef0123456789abcdef0123456789'));
    assert.ok(withSensitive.includes('REDACTED'));
    assert.ok(!withSensitive.includes('\r'));
    assert.ok(!withSensitive.includes('\n'));

    const maxSession = providerErrorMessage({
      status_cd: '0',
      error: {
        error_cd: 'AUTH403',
        message: 'GSTN Error: Maximum session allowed for user with this GSP account exceeded.'
      }
    });
    assert.equal(maxSession, 'GSTN Error: Maximum session allowed for user with this GSP account exceeded.');
  });

  // 4. Check the AUTH4041 response independently; source call is undocumented.
  await runAsyncCheck('4. AUTH4041 sample maps to PROVIDER_ERROR (502) without assuming its source call', async () => {
    fakeClient.calls = [];

    let caughtError = null;
    try {
      checkTaxProResponse(auth4041Error, 'sample-AUTH4041');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, 'Expected getReturn to throw an error');
    assert.equal(caughtError.code, 'PROVIDER_ERROR', 'Expected code: PROVIDER_ERROR');
    assert.equal(caughtError.statusCode, 502, 'Expected HTTP 502');
    assert.equal(caughtError.message, 'Could not complete the request. Please try again.');
    assert.ok(!caughtError.message.includes('state-cd'), 'Must never forward raw provider message');

    assert.equal(fakeClient.calls.length, 0, 'The sample does not identify an API call; do not invent one');
  });

  // 5. Check unknown error_cd -> PROVIDER_ERROR (502)
  await runAsyncCheck('5. Unknown error_cd maps to PROVIDER_ERROR (502)', async () => {
    fakeClient.calls = [];
    let caughtError = null;
    try {
      checkTaxProResponse({
        status_cd: '0',
        error: {
          error_cd: 'CUSTOM999',
          message: 'Some internal raw provider error text'
        }
      }, 'unknown-error-test');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, 'Expected provider response validation to throw');
    assert.equal(caughtError.code, 'PROVIDER_ERROR');
    assert.equal(caughtError.statusCode, 502);
    assert.equal(caughtError.message, 'Could not complete the request. Please try again.');
    assert.ok(!caughtError.message.includes('internal raw'), 'Never forward raw provider message');

    assert.equal(fakeClient.calls.length, 0, 'Error mapping must not depend on unconfirmed endpoint paths');
  });

  // 5b. Check GSP101 provider error envelope -> PROVIDER_ERROR (502)
  await runAsyncCheck('5b. GSP101 provider error envelope maps to PROVIDER_ERROR (502) without raw detail leaks', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => ({
      status: 200,
      data: {
        status_cd: '0',
        error: {
          error_cd: 'GSP101',
          message: 'Error: Missing GST mandatory parms Gstin and/or auth-token.'
        }
      }
    }));

    let caughtError = null;
    try {
      await adapter.getReturn('GSTR3B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, 'Expected getReturn to throw on GSP101 error envelope');
    assert.equal(caughtError.code, 'PROVIDER_ERROR');
    assert.equal(caughtError.statusCode, 502);
    assert.equal(caughtError.message, 'Could not complete the request. Please try again.');
    assert.ok(!caughtError.message.includes('Missing GST'), 'Never forward raw GSP101 provider message');
    assert.ok(!caughtError.message.includes('auth-token'), 'Never forward raw provider error details');
  });

  // 5c. Check RET2B1023 provider error envelope -> DATA_NOT_AVAILABLE (404)
  runCheck('5c. RET2B1023 provider error envelope validates to DATA_NOT_AVAILABLE (404)', () => {
    assert.throws(
      () => checkTaxProResponse({
        status_cd: '0',
        error: {
          error_cd: 'RET2B1023',
          message: 'GSTN Error: Data for the requested period is not available'
        }
      }, 'test-RET2B1023'),
      (err) => err.code === 'DATA_NOT_AVAILABLE' &&
        err.statusCode === 404 &&
        err.message === 'Data for this period is not available yet. Try another month.' &&
        !err.message.includes('GSTN Error')
    );
  });

  // 5d. Check AUTH403 provider error stops requestOtp flow immediately without retrying
  await runAsyncCheck('5d. AUTH403 provider error stops requestOtp immediately without repeated requests', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 400');
      err.response = {
        status: 400,
        data: {
          status_cd: '0',
          error: {
            error_cd: 'AUTH403',
            message: 'GSTN Error: Maximum session allowed for user with this GSP account exceeded.'
          }
        }
      };
      throw err;
    });

    let caughtError = null;
    try {
      await adapter.requestOtp('33AANCS2882A1ZG', 'TN_NT2.2265');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, 'Expected requestOtp to throw an error on AUTH403');
    assert.equal(caughtError.code, 'PROVIDER_ERROR');
    assert.equal(caughtError.statusCode, 502);
    assert.equal(caughtError.message, 'Could not complete the request. Please try again.');
    assert.ok(!caughtError.message.includes('Maximum session'), 'Never forward raw provider message');
    assert.ok(!caughtError.message.includes('GSP account'), 'Never forward raw provider message');

    // Regression check: exactly 1 request was dispatched. Proves no automated retry occurs on AUTH403.
    assert.equal(fakeClient.calls.length, 1, 'requestOtp must halt immediately without repeated requests on AUTH403');
    assert.equal(fakeClient.calls[0].url, '/taxpayerapi/dec/v1.0/authenticate');
    assert.equal(fakeClient.calls[0].config.params.action, 'OTPREQUEST');
    assert.equal(fakeClient.calls[0].config.params.gstin, '33AANCS2882A1ZG');
    assert.equal(fakeClient.calls[0].config.params.username, 'TN_NT2.2265');
  });

  // 5e. Check sandbox error envelopes for RET11400, RET2B1001, and RT-3BGV1005 map safely without leaks
  runCheck('5e. Sandbox error envelopes RET11400, RET2B1001, RT-3BGV1005 validate safely', () => {
    for (const [code, rawMsg, expectedCode, expectedStatus, expectedMsg] of [
      ['RET11400', 'GSTN Error: Header Value Missing', 'PROVIDER_ERROR', 502, 'Could not complete the request. Please try again.'],
      ['RET2B1001', 'GSTN Error: API Header Value Missing', 'PROVIDER_ERROR', 502, 'Could not complete the request. Please try again.'],
      ['RT-3BGV1005', 'GSTN Error: Return period is invalid. If error persists quote error number RT-3BGV1005 when you contact customer care for quick resolution', 'VALIDATION_ERROR', 400, 'GST Portal Error (RT-3BGV1005): Return period is invalid (MMYYYY format required).']
    ]) {
      assert.throws(
        () => checkTaxProResponse({
          status_cd: '0',
          error: {
            error_cd: code,
            message: rawMsg
          }
        }, `test-${code}`),
        (err) => {
          assert.equal(err.code, expectedCode);
          assert.equal(err.statusCode, expectedStatus);
          assert.equal(err.message, expectedMsg);
          assert.ok(!err.message.includes('GSTN Error'));
          assert.ok(!err.message.includes('Header Value'));
          assert.ok(!err.message.includes('customer care'));
          return true;
        }
      );
    }
  });

  // 5f. Check GSP053 and AUTH4037 error envelopes map to specific client errors and never expose secrets
  await runAsyncCheck('5f. GSP053 and AUTH4037 error envelopes map to specific client errors and never expose secrets', async () => {
    const rawGsp053 = {
      status_cd: '0',
      error: {
        error_cd: 'GSP053',
        message: 'GSTN Error: OTP Request is not made or expired for 33AANCS2882A1ZG with token TESTTOKEN'
      }
    };

    assert.throws(
      () => checkTaxProResponse(rawGsp053, 'test-GSP053'),
      (err) => {
        assert.equal(err.code, 'OTP_INVALID');
        assert.equal(err.statusCode, 400);
        assert.equal(err.message, 'OTP request has expired or was not found. Please request a new OTP.');
        assert.ok(!err.message.includes('GSTN Error'));
        assert.ok(!err.message.includes('TESTTOKEN'));
        assert.ok(!err.message.includes('33AANCS2882A1ZG'));
        return true;
      }
    );

    const rawAuth4037 = {
      status_cd: '0',
      error: {
        error_cd: 'AUTH4037',
        message: 'GSTN Error: User not registered with this GSTIN 33AANCS2882A1ZG user TN_NT2.2265'
      }
    };

    assert.throws(
      () => checkTaxProResponse(rawAuth4037, 'test-AUTH4037'),
      (err) => {
        assert.equal(err.code, 'VALIDATION_ERROR');
        assert.equal(err.statusCode, 400);
        assert.equal(err.message, 'Portal user is not registered with this GSTIN. Please check your portal username and GSTIN.');
        assert.ok(!err.message.includes('GSTN Error'));
        assert.ok(!err.message.includes('User not registered'));
        assert.ok(!err.message.includes('33AANCS2882A1ZG'));
        assert.ok(!err.message.includes('TN_NT2.2265'));
        return true;
      }
    );

    // Also verify when handled via verifyOtp and requestOtp network mock
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 400');
      err.response = { status: 400, data: rawGsp053 };
      throw err;
    });

    let verifyOtpError = null;
    try {
      await adapter.verifyOtp('33AANCS2882A1ZG', 'TN_NT2.2265', '123456');
    } catch (err) {
      verifyOtpError = err;
    }

    assert.ok(verifyOtpError);
    assert.equal(verifyOtpError.code, 'OTP_INVALID');
    assert.equal(verifyOtpError.statusCode, 400);
    assert.equal(verifyOtpError.message, 'OTP request has expired or was not found. Please request a new OTP.');
    assert.ok(!JSON.stringify(verifyOtpError).includes(testAspid));
    assert.ok(!JSON.stringify(verifyOtpError).includes(testPassword));
    assert.ok(!JSON.stringify(verifyOtpError).includes('123456'));

    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 400');
      err.response = { status: 400, data: rawAuth4037 };
      throw err;
    });

    let requestOtpError = null;
    try {
      await adapter.requestOtp('33AANCS2882A1ZG', 'TN_NT2.2265');
    } catch (err) {
      requestOtpError = err;
    }

    assert.ok(requestOtpError);
    assert.equal(requestOtpError.code, 'VALIDATION_ERROR');
    assert.equal(requestOtpError.statusCode, 400);
    assert.equal(requestOtpError.message, 'Portal user is not registered with this GSTIN. Please check your portal username and GSTIN.');
    assert.ok(!JSON.stringify(requestOtpError).includes(testAspid));
    assert.ok(!JSON.stringify(requestOtpError).includes(testPassword));
  });

  // 6. Check timeout -> PROVIDER_DOWN (503)
  await runAsyncCheck('6. Timeout maps to PROVIDER_DOWN (503)', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('timeout of 20000ms exceeded');
      err.code = 'ECONNABORTED';
      throw err;
    });

    let caughtError = null;
    try {
      await adapter.requestOtp('27AAAAA0000A1Z5', 'testuser');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError);
    assert.equal(caughtError.code, 'PROVIDER_DOWN');
    assert.equal(caughtError.statusCode, 503);
    assert.equal(caughtError.message, 'GST service is unavailable. Please try again later.');

    // Regression check: verify exactly 1 request was dispatched (no automated retries on timeout/ECONNABORTED)
    assert.equal(fakeClient.calls.length, 1, 'requestOtp must not retry on timeout/ECONNABORTED');
  });

  runCheck('safe network diagnostics distinguishes timeout, cancellation, abort, and redacts sensitive strings', () => {
    // 1. Timeout with elapsedMs
    const timeoutErr = new Error('timeout of 20000ms exceeded');
    timeoutErr.code = 'ECONNABORTED';
    timeoutErr.elapsedMs = 20042;
    const timeoutDiag = formatSafeNetworkDiagnostics(timeoutErr, 20000);
    assert.match(timeoutDiag, /condition: timed out waiting for upstream response/);
    assert.match(timeoutDiag, /code: ECONNABORTED/);
    assert.match(timeoutDiag, /message: "timeout of 20000ms exceeded"/);
    assert.match(timeoutDiag, /elapsed: 20042ms/);
    assert.match(timeoutDiag, /configured timeout: 20000ms/);

    // 2. Cancellation
    const cancelErr = new Error('Request canceled by caller');
    cancelErr.code = 'ERR_CANCELED';
    cancelErr.elapsedMs = 45;
    const cancelDiag = formatSafeNetworkDiagnostics(cancelErr, 20000);
    assert.match(cancelDiag, /condition: explicitly cancelled/);
    assert.match(cancelDiag, /code: ERR_CANCELED/);
    assert.match(cancelDiag, /elapsed: 45ms/);

    // 3. Abort without timeout (e.g. ECONNABORTED from socket abort before timeout)
    const abortErr = new Error('socket hang up');
    abortErr.code = 'ECONNABORTED';
    abortErr.elapsedMs = 1200;
    const abortDiag = formatSafeNetworkDiagnostics(abortErr, 20000);
    assert.match(abortDiag, /condition: aborted/);
    assert.match(abortDiag, /code: ECONNABORTED/);

    // 4. Connection refused
    const refusedErr = new Error('connect ECONNREFUSED 127.0.0.1:443');
    refusedErr.code = 'ECONNREFUSED';
    refusedErr.elapsedMs = 10;
    const refusedDiag = formatSafeNetworkDiagnostics(refusedErr, 20000);
    assert.match(refusedDiag, /condition: connection refused by host/);

    // 5. DNS failure
    const dnsErr = new Error('getaddrinfo ENOTFOUND gstsandbox.charteredinfo.com');
    dnsErr.code = 'ENOTFOUND';
    const dnsDiag = formatSafeNetworkDiagnostics(dnsErr, 20000);
    assert.match(dnsDiag, /condition: DNS lookup failed/);

    // 6. TCP connection timeout
    const tcpTimeoutErr = new Error('connect ETIMEDOUT 1.2.3.4:443');
    tcpTimeoutErr.code = 'ETIMEDOUT';
    tcpTimeoutErr.elapsedMs = 21000;
    const tcpTimeoutDiag = formatSafeNetworkDiagnostics(tcpTimeoutErr, 20000);
    assert.match(tcpTimeoutDiag, /condition: TCP connection timed out/);

    // 7. Sanitization of sensitive data in error message
    const sensitiveErr = new Error('failed for 27AAAAA0000A1Z5 user test@example.com token abcdef0123456789abcdef0123456789 phone 9876543210 pan ABCDE1234F');
    sensitiveErr.code = 'ECONNABORTED';
    const sensitiveDiag = formatSafeNetworkDiagnostics(sensitiveErr, 20000);
    assert.ok(!sensitiveDiag.includes('27AAAAA0000A1Z5'));
    assert.ok(!sensitiveDiag.includes('test@example.com'));
    assert.ok(!sensitiveDiag.includes('abcdef0123456789abcdef0123456789'));
    assert.ok(!sensitiveDiag.includes('9876543210'));
    assert.ok(!sensitiveDiag.includes('ABCDE1234F'));
    assert.ok(sensitiveDiag.includes('REDACTED'));
  });

  // 7. Check network error / connection refused -> PROVIDER_DOWN (503)
  await runAsyncCheck('7. Network connection failure maps to PROVIDER_DOWN (503)', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:443');
      err.code = 'ECONNREFUSED';
      throw err;
    });

    let caughtError = null;
    try {
      await adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '123456');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError);
    assert.equal(caughtError.code, 'PROVIDER_DOWN');
    assert.equal(caughtError.statusCode, 503);
  });

  // 8. Check HTTP 500 / 502 / 503 -> PROVIDER_DOWN (503)
  await runAsyncCheck('8. Upstream HTTP 5xx maps to PROVIDER_DOWN (503)', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 503');
      err.response = { status: 503, data: {} };
      throw err;
    });

    let caughtError = null;
    try {
      await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken);
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError);
    assert.equal(caughtError.code, 'PROVIDER_DOWN');
    assert.equal(caughtError.statusCode, 503);
  });

  // 9. Check HTTP 429 -> RATE_LIMITED (429)
  await runAsyncCheck('9. Upstream HTTP 429 maps to RATE_LIMITED (429)', async () => {
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 429');
      err.response = { status: 429, data: {} };
      throw err;
    });

    let caughtError = null;
    try {
      await adapter.requestOtp('27AAAAA0000A1Z5', 'testuser');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError);
    assert.equal(caughtError.code, 'RATE_LIMITED');
    assert.equal(caughtError.statusCode, 429);
    assert.equal(caughtError.message, 'Too many requests. Please wait and try again.');
  });

  // 10. Check HTTP 401 and 403 map to PROVIDER_AUTH (502)
  await runAsyncCheck('10. HTTP 401 and 403 map to PROVIDER_AUTH (502)', async () => {
    // 401
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 401');
      err.response = { status: 401, data: {} };
      throw err;
    });

    let err401 = null;
    try {
      await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken);
    } catch (err) {
      err401 = err;
    }
    assert.ok(err401, 'Expected 401 to throw');
    assert.equal(err401.code, 'PROVIDER_AUTH');
    assert.equal(err401.statusCode, 502);
    assert.equal(err401.message, 'Could not complete the request. Please try again.');

    // 403
    fakeClient.calls = [];
    fakeClient.setHandler(() => {
      const err = new Error('Request failed with status code 403');
      err.response = { status: 403, data: {} };
      throw err;
    });

    let err403 = null;
    try {
      await adapter.requestOtp('27AAAAA0000A1Z5', 'testuser');
    } catch (err) {
      err403 = err;
    }
    assert.ok(err403, 'Expected 403 to throw');
    assert.equal(err403.code, 'PROVIDER_AUTH');
    assert.equal(err403.statusCode, 502);
    assert.equal(err403.message, 'Could not complete the request. Please try again.');
  });

  // 11. Check error_cd listed in SESSION_ERROR_CODES maps to SESSION_EXPIRED (401)
  await runAsyncCheck('11. error_cd listed in SESSION_ERROR_CODES maps to SESSION_EXPIRED (401)', async () => {
    SESSION_ERROR_CODES.push('TOKEN_EXPIRED_TEST');
    try {
      fakeClient.calls = [];
      fakeClient.setHandler(() => ({
        status: 200,
        data: {
          status_cd: '0',
          error: {
            error_cd: 'TOKEN_EXPIRED_TEST',
            message: 'Token has expired on GST portal'
          }
        }
      }));

      let caughtError = null;
      try {
        await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken);
      } catch (err) {
        caughtError = err;
      }

      assert.ok(caughtError, 'Expected SESSION_ERROR_CODES match to throw');
      assert.equal(caughtError.code, 'SESSION_EXPIRED');
      assert.equal(caughtError.statusCode, 401);
      assert.equal(caughtError.message, 'Please verify OTP again.');
      assert.ok(!caughtError.message.includes('Token has expired'), 'Never forward raw provider message');
    } finally {
      SESSION_ERROR_CODES.pop();
    }
  });

  // 12. Public search requires the ASP caller GSTIN.
  await runAsyncCheck('12. searchGstin fails closed when the ASP caller GSTIN is not configured', async () => {
    let caughtError = null;
    try {
      await adapter.searchGstin('27AAAAA0000A1Z5');
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError);
    assert.equal(caughtError.code, 'PROVIDER_ERROR');
    assert.equal(caughtError.statusCode, 502);
  });

  // 13. RETTRACK sends its documented request, but response mapping requires a real sample.
  await runAsyncCheck('13. RETTRACK sends target GSTIN and financial year, then gates unknown response mapping', async () => {
    const trackingClient = new FakeHttpClient();
    trackingClient.setHandler(() => ({ status: 200, data: { status_cd: '1' } }));
    const trackingAdapter = new TaxProProvider({
      httpClient: trackingClient,
      aspid: testAspid,
      password: testPassword,
      gspSession: { getHeaders: async () => ({ aspid: testAspid, txn: 'TESTTXN' }) }
    });
    let caughtError = null;
    try {
      await trackingAdapter.getReturnsSummary('27AAAAA0000A1Z5', '012026', testToken);
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError);
    assert.equal(caughtError.code, 'PROVIDER_ERROR');
    assert.equal(caughtError.statusCode, 502);
    assert.equal(trackingClient.calls[0].url, '/commonapi/v1.0/returns');
    assert.deepEqual(trackingClient.calls[0].config.params, {
      action: 'RETTRACK', gstin: '27AAAAA0000A1Z5', fy: '2025-26'
    });
  });

  // 13b. RETTRACK maps official GSTN EFiledlist response into availablePeriods and filings
  await runAsyncCheck('13b. RETTRACK maps official GSTN EFiledlist into availablePeriods and filings', async () => {
    const trackingClient = new FakeHttpClient();
    trackingClient.setHandler(() => ({
      status: 200,
      data: {
        status_cd: '1',
        EFiledlist: [
          {
            valid: 'Y',
            mof: 'ONLINE',
            dof: '11/10/2026',
            rtntype: 'GSTR1',
            ret_prd: '092026',
            arn: 'AA2709260012345',
            status: 'Filed'
          },
          {
            valid: 'Y',
            mof: 'ONLINE',
            dof: '20/10/2026',
            rtntype: 'GSTR3B',
            ret_prd: '092026',
            arn: 'AA2709260067890',
            status: 'Filed'
          }
        ]
      }
    }));
    const trackingAdapter = new TaxProProvider({
      httpClient: trackingClient,
      aspid: testAspid,
      password: testPassword,
      gspSession: { getHeaders: async () => ({ aspid: testAspid, txn: 'TESTTXN' }) }
    });

    const summary = await trackingAdapter.getReturnsSummary('27AAAAA0000A1Z5', '092026', testToken);
    assert.equal(summary.gstin, '27AAAAA0000A1Z5');
    assert.equal(summary.financialYear, '2026-27');
    assert.equal(summary.filings.length, 2);
    assert.equal(summary.filings[0].arn, 'AA2709260012345');
    assert.equal(summary.filings[0].type, 'GSTR1');
    assert.equal(summary.filings[1].arn, 'AA2709260067890');
    assert.equal(summary.filings[1].type, 'GSTR3B');
    assert.equal(summary.availablePeriods.length, 1);
    assert.equal(summary.availablePeriods[0].gstr1, 'FILED');
    assert.equal(summary.availablePeriods[0].gstr3b, 'FILED');
  });

  // 14. Mappers in TaxPro mode throw PROVIDER_ERROR with "needs a recognized response shape"
  runCheck('14. ReturnService mappers in TaxPro mode throw PROVIDER_ERROR', () => {
    assert.throws(
      () => ReturnService.mapGstr1({ some: 'data' }, '092026', 'taxpro'),
      (err) => err.code === 'PROVIDER_ERROR' && err.statusCode === 502 && err.message.includes('needs a recognized response shape')
    );

    assert.throws(
      () => ReturnService.mapGstr2b({ some: 'data' }, '092026', 'taxpro'),
      (err) => err.code === 'PROVIDER_ERROR' && err.statusCode === 502 && err.message.includes('needs a recognized response shape')
    );

    assert.throws(
      () => ReturnService.mapGstr3b({ some: 'data' }, '092026', 'taxpro'),
      (err) => err.code === 'PROVIDER_ERROR' && err.statusCode === 502 && err.message.includes('needs a recognized response shape')
    );
  });

  // 14b. ReturnService mappers accurately parse real TaxPro / GSTN payloads (GSTR-1, 2B, 3B)
  runCheck('14b. ReturnService mappers map real TaxPro & GSTN return payloads', () => {
    // 1. GSTR-1 B2B Real Sample
    const gstr1RealSample = {
      b2b: [
        {
          ctin: '07AAAAA0000A1Z5',
          inv: [
            {
              inum: 'NOVINV2',
              idt: '25-11-2021',
              val: 2100,
              itms: [
                {
                  itm_det: {
                    rt: 5,
                    txval: 2000,
                    iamt: 100,
                    camt: 0,
                    samt: 0,
                    csamt: 0
                  }
                }
              ]
            }
          ]
        }
      ]
    };
    const mappedGstr1 = ReturnService.mapGstr1(gstr1RealSample, '112021', 'taxpro');
    assert.equal(mappedGstr1.type, 'GSTR1');
    assert.equal(mappedGstr1.period, '112021');
    assert.equal(mappedGstr1.totals.taxable, 2000);
    assert.equal(mappedGstr1.totals.igst, 100);
    assert.equal(mappedGstr1.rows.length, 1);
    assert.ok(mappedGstr1.rows[0].label.includes('07AAAAA0000A1Z5'));

    // 2. GSTR-2B Inward supplies
    const gstr2bRealSample = {
      data: {
        docdata: {
          b2b: [
            {
              inv: [
                {
                  itms: [
                    {
                      itm_det: {
                        txval: 5000,
                        iamt: 900,
                        camt: 0,
                        samt: 0,
                        csamt: 0
                      }
                    }
                  ]
                }
              ]
            }
          ]
        },
        itc_elg: {
          itc_avl: {
            txval: 5000,
            iamt: 900,
            camt: 0,
            samt: 0,
            csamt: 0
          }
        }
      }
    };
    const mappedGstr2b = ReturnService.mapGstr2b(gstr2bRealSample, '112021', 'taxpro');
    assert.equal(mappedGstr2b.type, 'GSTR2B');
    assert.equal(mappedGstr2b.totals.taxable, 5000);
    assert.equal(mappedGstr2b.totals.igst, 900);

    const mappedGstr2bSummaryOnly = ReturnService.mapGstr2b({
      data: {
        itc_elg: {
          itc_avl: {
            txval: 5000,
            iamt: 900
          }
        }
      }
    }, '112021', 'taxpro');
    assert.equal(mappedGstr2bSummaryOnly.totals.taxable, 5000);
    assert.equal(mappedGstr2bSummaryOnly.totals.igst, 900);

    // 3. GSTR-3B Summary Real Sample
    const gstr3bRealSample = {
      sup_details: {
        osup_det: {
          txval: 10000,
          iamt: 1800,
          camt: 0,
          samt: 0,
          csamt: 0
        }
      },
      itc_elg: {
        itc_avl: [
          {
            txval: 5000,
            iamt: 900,
            camt: 0,
            samt: 0,
            csamt: 0
          }
        ]
      }
    };
    const mappedGstr3b = ReturnService.mapGstr3b(gstr3bRealSample, '112021', 'taxpro');
    assert.equal(mappedGstr3b.type, 'GSTR3B');
    assert.equal(mappedGstr3b.totals.taxable, 10000);
    assert.equal(mappedGstr3b.totals.igst, 1800);
    assert.equal(mappedGstr3b.itcTotals.igst, 900);
  });

  // 15. In taxpro mode: POST /api/gstin/search calls TaxPro public API and marks a documented result verified.
  await runAsyncCheck('15. Controller uses configured TaxPro public search and keeps invalid GSTIN fail-closed', async () => {
    const gstinController = require('../src/controllers/gstin.controller');
    const taxproAdapter = require('../src/services/providers/taxpro');

    const prevProvider = process.env.PROVIDER;
    const prevUseMock = process.env.USE_MOCK;

    let providerCalled = 0;
    const originalGspConfig = {
      aspCallerGstin: taxproAdapter.aspCallerGstin,
      gspSession: taxproAdapter.gspSession,
      httpClient: taxproAdapter.httpClient
    };
    taxproAdapter.aspCallerGstin = '27AAAAA0000A1Z5';
    taxproAdapter.gspSession = { getHeaders: async () => ({ aspid: 'TESTASP', txn: 'TESTTXN' }) };
    taxproAdapter.httpClient = {
      get: async (url, config) => {
        providerCalled += 1;
        assert.equal(url, '/commonapi/v1.1/search');
        assert.equal(config.params.action, 'TP');
        assert.equal(config.params.gstin, '27AAAAA0000A1Z5');
        assert.equal(config.params.searchgstin, '27AAAAA0000A1Z5');
        return {
          status: 200, data: {
            status_cd: '1', gstin: '27AAAAA0000A1Z5', lgnm: 'Example Legal Name',
            ctb: 'Private Limited Company', sts: 'Active', rgdt: '01/07/2017', nba: ['Wholesale Business']
          }
        };
      }
    };

    try {
      process.env.PROVIDER = 'taxpro';
      process.env.USE_MOCK = 'false';

      // (a) Valid GSTIN is searched upstream and returned with documented fields.
      let responseStatus = null;
      let responseData = null;
      const req = {
        body: { gstin: '27AAAAA0000A1Z5' }
      };
      const res = {
        headers: {},
        setHeader(k, v) {
          this.headers[k] = v;
        },
        status(s) {
          responseStatus = s;
          return this;
        },
        json(d) {
          responseData = d;
          return this;
        }
      };
      let nextError = null;
      await gstinController.search(req, res, (err) => { nextError = err; });

      assert.equal(nextError, null, 'Expected no error for valid GSTIN in taxpro mode');
      assert.equal(responseStatus, 200, 'Expected status 200');
      assert.equal(responseData.success, true, 'Expected success: true');
      assert.equal(responseData.gstin, '27AAAAA0000A1Z5');
      assert.equal(responseData.legalName, 'Example Legal Name');
      assert.equal(responseData.tradeName, null, 'Expected tradeName: null');
      assert.equal(responseData.status, 'ACTIVE');
      assert.equal(responseData.verified, true);
      assert.equal(providerCalled, 1, 'TaxPro must be called exactly once for a valid GSTIN');

      // (b) Invalid GSTIN format must still be rejected with INVALID_GSTIN (400)
      let badFormatError = null;
      const badReq = { body: { gstin: 'BAD_FORMAT' } };
      await gstinController.search(badReq, res, (err) => { badFormatError = err; });
      assert.ok(badFormatError, 'Expected bad format to trigger error');
      assert.equal(badFormatError.code, 'INVALID_GSTIN');
      assert.equal(badFormatError.statusCode, 400);
      assert.equal(providerCalled, 1, 'Invalid GSTIN must be rejected before contacting TaxPro');
    } finally {
      Object.assign(taxproAdapter, originalGspConfig);
      process.env.PROVIDER = prevProvider;
      process.env.USE_MOCK = prevUseMock;
    }
  });

  // 16. Invalid provider names must fail closed instead of silently selecting mock data.
  await runAsyncCheck('16. Invalid PROVIDER fails closed unless USE_MOCK explicitly forces mock', async () => {
    const prevProvider = process.env.PROVIDER;
    const prevUseMock = process.env.USE_MOCK;
    try {
      process.env.PROVIDER = 'taxproo';
      delete process.env.USE_MOCK;
      assert.throws(() => FinaggService.getProviderName(), /PROVIDER must be either/);

      process.env.USE_MOCK = 'true';
      assert.equal(FinaggService.getProviderName(), 'mock');
    } finally {
      if (prevProvider === undefined) delete process.env.PROVIDER;
      else process.env.PROVIDER = prevProvider;
      if (prevUseMock === undefined) delete process.env.USE_MOCK;
      else process.env.USE_MOCK = prevUseMock;
    }
  });

  // 17. STRENGTHENED SECURITY LEAK TEST: TESTASP, TESTPASS, TESTTOKEN must NEVER appear
  await runAsyncCheck('17. Strengthened credential leak test: TESTASP, TESTPASS, TESTTOKEN never logged or returned', async () => {
    const capturedLogs = [];

    // Intercept console logging methods
    const originalConsole = {
      log: console.log,
      error: console.error,
      warn: console.warn,
      info: console.info,
      debug: console.debug
    };

    const interceptor = (level) => (...args) => {
      const formatted = args.map((arg) => (typeof arg === 'object' ? JSON.stringify(arg) : String(arg))).join(' ');
      capturedLogs.push(`[${level}] ${formatted}`);
    };

    console.log = interceptor('log');
    console.error = interceptor('error');
    console.warn = interceptor('warn');
    console.info = interceptor('info');
    console.debug = interceptor('debug');

    const thrownErrors = [];

    try {
      // (a) a response with status_cd "2" whose body contains auth_token TESTTOKEN
      fakeClient.setHandler(() => ({
        status: 200,
        data: {
          status_cd: '2',
          auth_token: testToken,
          message: `Unexpected status code body containing ${testToken}`
        }
      }));
      try {
        await adapter.verifyOtp('27AAAAA0000A1Z5', 'testuser', '123456');
      } catch (e) {
        thrownErrors.push(e);
      }

      // (b) a non-object response containing TESTTOKEN
      fakeClient.setHandler(() => ({
        status: 200,
        data: `<html><body>Error with token ${testToken}</body></html>`
      }));
      try {
        await adapter.requestOtp('27AAAAA0000A1Z5', 'testuser');
      } catch (e) {
        thrownErrors.push(e);
      }

      // (c) status_cd "0" with an unknown error_cd and a message containing TESTPASS
      fakeClient.setHandler(() => ({
        status: 200,
        data: {
          status_cd: '0',
          error: {
            error_cd: 'UNKNOWN_CODE',
            message: `Authentication failed for password ${testPassword} on GST portal`
          }
        }
      }));
      try {
        await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '092026', testToken, 'testuser');
      } catch (e) {
        thrownErrors.push(e);
      }

      // (d) a thrown error whose config.params contains TESTASP, TESTPASS and TESTTOKEN
      fakeClient.setHandler(() => {
        const axiosErr = new Error('Request failed with status code 500');
        axiosErr.config = {
          url: `/taxpayerapi/dec/v1.0/authenticate?aspid=${testAspid}&password=${testPassword}&authtoken=${testToken}`,
          params: {
            aspid: testAspid,
            password: testPassword,
            authtoken: testToken
          }
        };
        axiosErr.response = {
          status: 500,
          data: {
            error: {
              error_cd: 'SERVER_ERR',
              message: `Server failed with ${testAspid}`
            }
          }
        };
        throw axiosErr;
      });
      try {
        await adapter.getReturn('GSTR2B', '27AAAAA0000A1Z5', '012022', testToken, 'testuser');
      } catch (e) {
        thrownErrors.push(e);
      }
    } finally {
      // Restore original console
      console.log = originalConsole.log;
      console.error = originalConsole.error;
      console.warn = originalConsole.warn;
      console.info = originalConsole.info;
      console.debug = originalConsole.debug;
    }

    const secrets = [testAspid, testPassword, testToken];

    // Assert that none of these strings appear in the captured logger output
    for (const logLine of capturedLogs) {
      for (const secret of secrets) {
        assert.ok(
          !logLine.includes(secret),
          `SECURITY LEAK: Found secret "${secret}" in log output: ${logLine}`
        );
      }
    }

    // Assert that none of these strings appear in the thrown error or in its JSON.stringify
    for (const err of thrownErrors) {
      const errString = JSON.stringify(err);
      const msg = err.message || '';
      const name = err.name || '';
      const code = err.code || '';
      const fullErr = `${name}: ${msg} (code: ${code}) ${errString}`;

      for (const secret of secrets) {
        assert.ok(
          !fullErr.includes(secret),
          `SECURITY LEAK: Found secret "${secret}" in thrown error: ${fullErr}`
        );
      }
    }

    assert.equal(thrownErrors.length, 4, 'Expected all 4 leak test cases to have thrown errors');
    assert.ok(capturedLogs.length > 0, 'Expected logger output to have been generated and evaluated');
  });

  console.log('\n🎉 ALL TAXPRO ADAPTER TESTS PASSED! (0 leaks, 100% assertions satisfied)\n');
}

main().catch((err) => {
  console.error('\n❌ TaxPro adapter test suite failed:', err);
  process.exit(1);
});
