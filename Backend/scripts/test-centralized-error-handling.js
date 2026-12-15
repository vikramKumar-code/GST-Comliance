const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ApiError = require('../src/utils/apiError');
const logger = require('../src/utils/logger');
const errorHandler = require('../src/middleware/errorHandler');
const {
  UNCERTAIN_STATUS_MESSAGE,
  normalizeError
} = require('../src/utils/errorResponse');
const { handleTaxProError } = require('../src/services/providers/taxpro');

function createMockRes() {
  const res = {
    statusCode: 200,
    headersSent: false,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      return this;
    }
  };
  return res;
}

function captureConsole(fn) {
  const captured = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const origDebug = console.debug;

  console.log = (...args) => captured.push({ method: 'log', args });
  console.warn = (...args) => captured.push({ method: 'warn', args });
  console.error = (...args) => captured.push({ method: 'error', args });
  console.debug = (...args) => captured.push({ method: 'debug', args });

  return Promise.resolve()
    .then(() => fn(captured))
    .finally(() => {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      console.debug = origDebug;
    });
}

async function runTests() {
  const results = [];
  function record(name, fn) {
    return Promise.resolve()
      .then(fn)
      .then(() => {
        results.push({ name, passed: true });
        console.log(`  [PASS] ${name}`);
      })
      .catch((err) => {
        results.push({ name, passed: false, error: err.message });
        console.error(`  [FAIL] ${name}: ${err.message}`);
      });
  }

  console.log('\n=== Centralized Error Handling & Masking Verification ===\n');

  await record('1. Backend Validation Error (400 VALIDATION_ERROR + 422 GST_VALIDATION_ERROR)', async () => {
    const req = {
      requestId: 'req-val-1',
      workspaceId: 'ws-101',
      userId: 'usr-202',
      method: 'POST',
      originalUrl: '/api/returns/gstr1/prepare?gstin=06AAOCR7234E1Z9',
      requestStartTimeNs: process.hrtime.bigint()
    };
    const res400 = createMockRes();
    await captureConsole(() => {
      errorHandler(ApiError.validationError('Return period must be MMYYYY.'), req, res400, () => {});
    });
    assert.strictEqual(res400.statusCode, 400);
    assert.strictEqual(res400.body.success, false);
    assert.strictEqual(res400.body.code, 'VALIDATION_ERROR');
    assert.strictEqual(res400.body.requestId, 'req-val-1');
    assert.strictEqual(res400.body.stack, undefined);

    const res422 = createMockRes();
    await captureConsole(() => {
      errorHandler(ApiError.gstValidationError(), req, res422, () => {});
    });
    assert.strictEqual(res422.statusCode, 422);
    assert.strictEqual(res422.body.code, 'GST_VALIDATION_ERROR');
  });

  await record('2. MongoDB Connection Failure & Mongoose Errors (503 / 409 / 400)', async () => {
    const req = {
      requestId: 'req-db-1',
      workspaceId: 'ws-101',
      userId: 'usr-202',
      method: 'GET',
      originalUrl: '/api/invoices',
      requestStartTimeNs: process.hrtime.bigint()
    };

    // MongoServerSelectionError -> 503 SERVICE_UNAVAILABLE
    const mongoDown = new Error('connect ECONNREFUSED 127.0.0.1:27017');
    mongoDown.name = 'MongoServerSelectionError';
    const res503 = createMockRes();
    let logs = [];
    await captureConsole((c) => {
      logs = c;
      errorHandler(mongoDown, req, res503, () => {});
    });
    assert.strictEqual(res503.statusCode, 503);
    assert.strictEqual(res503.body.code, 'SERVICE_UNAVAILABLE');
    assert(!res503.body.message.includes('27017'));
    assert(!res503.body.message.includes('ECONNREFUSED'));
    assert.strictEqual(res503.body.stack, undefined);
    assert(logs.some((l) => l.method === 'error'));

    // Mongo duplicate key E11000 -> 409 DUPLICATE_KEY_ERROR
    const dupErr = new Error('E11000 duplicate key error collection: candidtax.invoices index: workspaceId_1_inum_1');
    dupErr.name = 'MongoServerError';
    dupErr.code = 11000;
    const res409 = createMockRes();
    await captureConsole(() => {
      errorHandler(dupErr, req, res409, () => {});
    });
    assert.strictEqual(res409.statusCode, 409);
    assert.strictEqual(res409.body.code, 'DUPLICATE_KEY_ERROR');
    assert(!res409.body.message.includes('workspaceId_1_inum_1'));

    // Mongoose ValidationError -> 400
    const valErr = new Error('Path `totalAmount` is required.');
    valErr.name = 'ValidationError';
    const resVal = createMockRes();
    await captureConsole(() => {
      errorHandler(valErr, req, resVal, () => {});
    });
    assert.strictEqual(resVal.statusCode, 400);
    assert.strictEqual(resVal.body.code, 'VALIDATION_ERROR');
  });

  await record('3. Network Timeout & RETOFFSET / RETFILE Uncertain Responses (504 pendingVerification)', async () => {
    // TaxPro RETOFFSET timeout
    const offsetTimeoutErr = new Error('timeout of 45000ms exceeded');
    offsetTimeoutErr.code = 'ECONNABORTED';

    let mappedOffset;
    await captureConsole(() => {
      mappedOffset = handleTaxProError(offsetTimeoutErr, 'offsetGstr3b');
    });
    assert.strictEqual(mappedOffset.statusCode, 504);
    assert.strictEqual(mappedOffset.code, 'GATEWAY_TIMEOUT');
    assert.strictEqual(mappedOffset.pendingVerification, true);
    assert.strictEqual(mappedOffset.message, UNCERTAIN_STATUS_MESSAGE);
    assert.strictEqual(mappedOffset.module, 'GSTR-3B');
    assert.strictEqual(mappedOffset.provider, 'TaxPro');

    // Express errorHandler for RETFILE timeout
    const reqFile = {
      requestId: 'req-file-timeout',
      workspaceId: 'ws-101',
      userId: 'usr-202',
      method: 'POST',
      originalUrl: '/api/returns/gstr3b/file',
      requestStartTimeNs: process.hrtime.bigint()
    };
    const resFile = createMockRes();
    const mappedFile = handleTaxProError({ code: 'ETIMEDOUT', message: 'ETIMEDOUT' }, 'fileGstr3b');
    await captureConsole(() => {
      errorHandler(mappedFile, reqFile, resFile, () => {});
    });
    assert.strictEqual(resFile.statusCode, 504);
    assert.strictEqual(resFile.body.code, 'GATEWAY_TIMEOUT');
    assert.strictEqual(resFile.body.pendingVerification, true);
    assert.strictEqual(resFile.body.message, UNCERTAIN_STATUS_MESSAGE);
  });

  await record('4. TaxPro / GSP API Errors, GST Portal Errors & Invalid/Expired OTP', async () => {
    let logs = [];
    let mapped503;
    let mappedPortal;
    let mappedOtp;

    await captureConsole((c) => {
      logs = c;
      mapped503 = handleTaxProError({ response: { status: 503, data: { message: 'Service Unavailable' } } }, 'saveGstr3b');
      mappedPortal = handleTaxProError({
        response: {
          status: 400,
          data: {
            error: {
              error_cd: 'RT-3BAS1009',
              message: 'No data found for 06AAOCR7234E1Z9'
            }
          }
        }
      }, 'getGstr3bRetSum');
      mappedOtp = handleTaxProError({
        response: {
          status: 400,
          data: {
            error_cd: 'GSP053',
            message: 'OTP request has expired for 482910'
          }
        }
      }, 'verifyOtp');
    });

    assert.strictEqual(mapped503.statusCode, 503);
    assert.strictEqual(mapped503.code, 'PROVIDER_DOWN');
    assert.strictEqual(mappedPortal.errorCd, 'RT-3BAS1009');
    assert.strictEqual(mappedOtp.code, 'OTP_INVALID');
    assert.strictEqual(mappedOtp.statusCode, 400);

    // Ensure logs contain structured fields and masked GSTIN/OTP
    const dumped = JSON.stringify(logs);
    assert(dumped.includes('GSTR-3B'));
    assert(dumped.includes('TaxPro'));
    assert(!dumped.includes('06AAOCR7234E1Z9'), 'Raw GSTIN leaked in TaxPro logs');
    assert(!dumped.includes('482910'), 'Raw OTP leaked in TaxPro logs');
  });

  await record('5. Authentication Failures (401 JWT / SESSION_EXPIRED) & Authorization (403)', async () => {
    const req = {
      requestId: 'req-auth-1',
      method: 'POST',
      originalUrl: '/api/returns/gstr3b/prepare-filing',
      requestStartTimeNs: process.hrtime.bigint()
    };

    const jwtErr = new Error('jwt expired');
    jwtErr.name = 'TokenExpiredError';
    const res401 = createMockRes();
    await captureConsole(() => errorHandler(jwtErr, req, res401, () => {}));
    assert.strictEqual(res401.statusCode, 401);
    assert.strictEqual(res401.body.code, 'UNAUTHORIZED');

    const corsErr = new Error('Origin https://evil.example not allowed by CORS');
    const res403 = createMockRes();
    await captureConsole(() => errorHandler(corsErr, req, res403, () => {}));
    assert.strictEqual(res403.statusCode, 403);
    assert.strictEqual(res403.body.code, 'FORBIDDEN');
  });

  await record('6. Rate Limiting (429 RATE_LIMITED)', async () => {
    const req = {
      requestId: 'req-rl-1',
      method: 'POST',
      originalUrl: '/api/auth/otp/request',
      requestStartTimeNs: process.hrtime.bigint()
    };
    const res429 = createMockRes();
    await captureConsole(() => errorHandler(ApiError.rateLimited(), req, res429, () => {}));
    assert.strictEqual(res429.statusCode, 429);
    assert.strictEqual(res429.body.code, 'RATE_LIMITED');
  });

  await record('7. Unknown Internal Error (500 SERVER_ERROR) hides stack from client, logs on backend', async () => {
    const req = {
      requestId: 'req-500-1',
      workspaceId: 'ws-999',
      userId: 'usr-888',
      method: 'POST',
      originalUrl: '/api/invoices?secret=abc',
      requestStartTimeNs: process.hrtime.bigint()
    };
    const boom = new TypeError("Cannot read properties of undefined (reading 'taxableValue') at C:\\app\\secret\\file.js");
    const res500 = createMockRes();
    let logs = [];
    await captureConsole((c) => {
      logs = c;
      errorHandler(boom, req, res500, () => {});
    });

    assert.strictEqual(res500.statusCode, 500);
    assert.strictEqual(res500.body.code, 'SERVER_ERROR');
    assert.strictEqual(res500.body.stack, undefined);
    assert(!res500.body.message.includes('TypeError'));
    assert(!res500.body.message.includes('C:\\app'));
    assert.strictEqual(res500.body.requestId, 'req-500-1');

    const errLog = logs.find((l) => l.method === 'error');
    assert(errLog, 'Expected error log entry for 500');
    const serialized = JSON.stringify(errLog);
    assert(serialized.includes('req-500-1'));
    assert(serialized.includes('ws-999'));
    assert(serialized.includes('usr-888'));
    assert(serialized.includes('Sales Invoices'));
    assert(serialized.includes('stack'));
    assert(!serialized.includes('?secret=abc'), 'Query secret leaked in endpoint log');
  });

  await record('8. Comprehensive Sensitive Data Masking (GSTIN, PAN, OTP, Password, Tokens, Keys)', async () => {
    let logs = [];
    await captureConsole((c) => {
      logs = c;
      logger.runWithContext(
        {
          requestId: 'req-mask-1',
          workspaceId: 'ws-mask',
          userId: 'usr-mask',
          method: 'POST',
          endpoint: '/api/auth/otp/verify',
          startTimeNs: process.hrtime.bigint()
        },
        () => {
          logger.error(
            'Auth failed for GSTIN 27AABCU9603R1ZM PAN AABCU9603R otp=991122 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abc123def456 email user@example.com +91 9876543210',
            {
              gstin: '27AABCU9603R1ZM',
              pan: 'AABCU9603R',
              otp: '991122',
              password: 'MySecretPassword!1',
              aspSecret: 'asp-secret-999',
              authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abc123def456',
              privateKey: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ==\n-----END PRIVATE KEY-----',
              nested: {
                evc: '123456',
                refresh_token: 'rtok_sensitive_value'
              },
              safeField: '112026'
            }
          );
        }
      );
    });

    const output = JSON.stringify(logs);
    const forbiddenValues = [
      '27AABCU9603R1ZM',
      'AABCU9603R',
      '991122',
      'MySecretPassword!1',
      'asp-secret-999',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'MIIEvQIBADANBgkqhkiG9w0BAQ',
      'user@example.com',
      '9876543210',
      '123456',
      'rtok_sensitive_value'
    ];
    for (const secret of forbiddenValues) {
      assert(!output.includes(secret), `Sensitive value leaked in logs: ${secret}`);
    }
    assert(output.includes('112026'), 'Safe non-sensitive field should remain visible');
    assert(output.includes('req-mask-1'), 'Request ID correlation missing');
  });

  await record('9. Context Normalization Verification for non-ApiError Timeout on /returns/gstr3b/offset', () => {
    const req = { method: 'PUT', originalUrl: '/api/returns/gstr3b/offset' };
    const norm = normalizeError({ code: 'ETIMEDOUT', timeout: true, message: 'ETIMEDOUT' }, req);
    assert.strictEqual(norm.statusCode, 504);
    assert.strictEqual(norm.pendingVerification, true);
    assert.strictEqual(norm.module, 'GSTR-3B');
    assert.strictEqual(norm.operation, 'RETOFFSET');
    assert.strictEqual(norm.userMessage, UNCERTAIN_STATUS_MESSAGE);
  });

  await record('10. Frontend errorMessages Utility Mapping & Raw Error Blocking', async () => {
    const feModuleUrl = pathToFileURL(
      path.resolve(__dirname, '../../Frontend/src/utils/errorMessages.js')
    ).href;
    const fe = await import(feModuleUrl);

    assert.strictEqual(
      fe.sanitizeUserMessage('MongoServerError: E11000 duplicate key', 'Fallback'),
      'Fallback'
    );
    assert.strictEqual(
      fe.sanitizeUserMessage('Request failed with status code 500', 'Fallback'),
      'Fallback'
    );
    assert.strictEqual(
      fe.getFriendlyErrorMessage({
        code: 'GATEWAY_TIMEOUT',
        status: 504,
        rawMessage: 'timeout of 45000ms exceeded',
        isMutatingFiling: true
      }),
      fe.UNCERTAIN_FILING_MESSAGE
    );
    assert.strictEqual(
      fe.getFriendlyErrorMessage({
        code: 'GST_VALIDATION_ERROR',
        status: 422,
        rawMessage: ''
      }),
      'Some GST details are invalid. Please check and try again.'
    );
  });

  const failed = results.filter((r) => !r.passed);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} scenarios passed.\n`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

runTests().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
