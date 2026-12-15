const axios = require('axios');
const crypto = require('node:crypto');
const Invoice = require('../models/Invoice');
const Customer = require('../models/Customer');
const Workspace = require('../models/Workspace');
const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');
const config = require('../config/env');
const { decrypt } = require('../utils/crypto');
const { isValidGstin, normalizeGstin } = require('../utils/gstin');

const VALID_PIN_RE = /^[1-9][0-9]{5}$/;
const PIN_EXTRACT_RE = /\b([1-9][0-9]{5})\b/;
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const VEHICLE_NO_RE = /^[A-Z0-9]{4,15}$/;
const CANCEL_REASONS = new Set(['1', '2', '3', '4']);
const TRANSPORT_MODES = new Set(['1', '2', '3', '4']);
const SANDBOX_EINV_USERS = new Set(['TaxProEnvPON']);

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function extractPin(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  if (VALID_PIN_RE.test(trimmed)) return parseInt(trimmed, 10);
  const match = trimmed.match(PIN_EXTRACT_RE);
  return match ? parseInt(match[1], 10) : null;
}

function cleanPhoneForNic(val) {
  const digits = String(val || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  return digits.length >= 6 && digits.length <= 12 ? digits : '';
}

function cleanEmailForNic(val) {
  const em = String(val || '').trim();
  return EMAIL_RE.test(em) && em.length <= 100 ? em : '';
}

function extractLocation(city, address = '', stateName = '') {
  const directCity = String(city || '').trim();
  if (directCity.length >= 3) {
    return directCity.slice(0, 50);
  }

  const stripped = String(address || '')
    .replace(/[-,\s]*\b[1-9][0-9]{5}\b/g, ' ')
    .trim();

  if (stripped) {
    const parts = stripped
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length >= 3 && !/^\d+$/.test(p));

    const cleanState = String(stateName || '').trim().toLowerCase();
    if (parts.length >= 2 && cleanState && parts[parts.length - 1].toLowerCase() === cleanState) {
      return parts[parts.length - 2].slice(0, 50);
    }
    if (parts.length > 0) {
      return parts[parts.length - 1].slice(0, 50);
    }
  }

  const fallbackState = String(stateName || '').trim();
  return fallbackState.length >= 3 ? fallbackState.slice(0, 50) : '';
}

function parseGatewayData(rawData) {
  if (typeof rawData !== 'string') return rawData;
  try {
    return JSON.parse(rawData);
  } catch {
    return rawData;
  }
}

class EInvoiceService {
  constructor() {
    this.tokenCache = new Map();
    this.inFlightAuth = new Map();
  }

  clearTokenCache() {
    this.tokenCache.clear();
    this.inFlightAuth.clear();
  }

  /**
   * Helper to format date as DD/MM/YYYY for NIC e-Invoice schema
   */
  formatNicDate(dateInput) {
    const d = dateInput ? new Date(dateInput) : new Date();
    if (isNaN(d.getTime())) return '';
    const tzOffsetMin = Number(process.env.GST_TZ_OFFSET_MIN || 330);
    const local = new Date(d.getTime() + tzOffsetMin * 60 * 1000);
    const day = String(local.getUTCDate()).padStart(2, '0');
    const month = String(local.getUTCMonth() + 1).padStart(2, '0');
    const year = local.getUTCFullYear();
    return `${day}/${month}/${year}`;
  }

  /**
   * Ensure 4-8 digit HSN code for goods / services
   */
  sanitizeHsn(hsn) {
    if (!hsn) return '100610';
    const cleaned = String(hsn).replace(/\D/g, '');
    if (cleaned.length < 4) return '100610';
    if (cleaned.length >= 8) return cleaned.slice(0, 8);
    if (cleaned.length === 5) return cleaned.padEnd(6, '0');
    if (cleaned.length === 7) return cleaned.padEnd(8, '0');
    return cleaned;
  }

  _isLiveGatewayHost() {
    try {
      const host = new URL(config.TAXPRO_BASE_URL).hostname.toLowerCase();
      return !host.includes('sandbox');
    } catch {
      return false;
    }
  }

  resolveSellerGstin(workspace) {
    const wsGstin = normalizeGstin(workspace?.gstin || '');
    if (!wsGstin) {
      throw ApiError.validationError(
        'Valid 15-character Seller GSTIN is required in Workspace Settings for E-Invoice / E-Way Bill operations.'
      );
    }
    if (!isValidGstin(wsGstin)) {
      throw ApiError.validationError(
        `Workspace GSTIN "${wsGstin}" is invalid. Please update a valid 15-character GSTIN in Settings.`
      );
    }
    return wsGstin;
  }

  _resolveCredentials(workspace = null) {
    const wsUser = String(workspace?.einvoiceCredentials?.username || '').trim();
    const wsPassEnc = workspace?.einvoiceCredentials?.passwordEnc;

    if (wsUser && wsPassEnc) {
      const wsPass = decrypt(wsPassEnc);
      if (!wsPass) {
        throw ApiError.validationError('Stored Workspace E-Invoice IRP password could not be decrypted.');
      }
      return { username: wsUser, password: wsPass, source: 'workspace' };
    }

    const envUser = String(config.TAXPRO_EINV_USER || '').trim();
    const envPass = String(config.TAXPRO_EINV_PASSWORD || '');

    if (!config.USE_MOCK) {
      if (!envUser || !envPass) {
        throw ApiError.validationError(
          'E-Invoice IRP API credentials are not configured for this workspace or server.'
        );
      }
      if (this._isLiveGatewayHost() && SANDBOX_EINV_USERS.has(envUser)) {
        throw ApiError.validationError(
          `Sandbox E-Invoice user "${envUser}" cannot be used against live TaxPro gateway (${config.TAXPRO_BASE_URL}). Configure production IRP API credentials.`
        );
      }
    }

    return {
      username: envUser || 'mock_einv_user',
      password: envPass || 'mock_einv_pass',
      source: 'env'
    };
  }

  _pruneExpiredTokens() {
    if (this.tokenCache.size <= 100) return;
    const now = Date.now();
    for (const [key, entry] of this.tokenCache.entries()) {
      if (!entry || entry.expiresAt <= now) {
        this.tokenCache.delete(key);
      }
    }
  }

  /**
   * Authenticate with TaxPro E-Invoice Decrypted Gateway (with per-GSTIN cache & in-flight dedupe)
   */
  async getAuthToken(gstin, workspace = null, options = {}) {
    const targetGstin = normalizeGstin(gstin || workspace?.gstin || '');
    if (!targetGstin || !isValidGstin(targetGstin)) {
      throw ApiError.validationError('Valid Seller GSTIN is required for E-Invoice authentication.');
    }

    const { username, password } = this._resolveCredentials(workspace);
    const modeTag = config.USE_MOCK ? 'mock' : 'live';
    const cacheKey = `${modeTag}:${targetGstin}:${username}`;

    if (!options.forceRefresh) {
      const cached = this.tokenCache.get(cacheKey);
      if (cached && cached.token && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
        return cached.token;
      }
    } else {
      this.tokenCache.delete(cacheKey);
    }

    if (this.inFlightAuth.has(cacheKey)) {
      return this.inFlightAuth.get(cacheKey);
    }

    const authPromise = (async () => {
      if (config.USE_MOCK) {
        const mockToken = 'mock_einv_' + crypto.randomBytes(12).toString('hex');
        this._pruneExpiredTokens();
        this.tokenCache.set(cacheKey, {
          token: mockToken,
          expiresAt: Date.now() + 6 * 3600 * 1000
        });
        return mockToken;
      }

      if (!config.TAXPRO_ASPID || !config.TAXPRO_PASSWORD) {
        throw ApiError.validationError('TaxPro ASP credentials (TAXPRO_ASPID / TAXPRO_PASSWORD) are required.');
      }

      const authUrl = `${config.TAXPRO_BASE_URL.replace(/\/$/, '')}/eivital/dec/v1.04/auth`;
      try {
        const res = await axios.get(authUrl, {
          params: {
            aspid: config.TAXPRO_ASPID,
            password: config.TAXPRO_PASSWORD,
            Gstin: targetGstin,
            User_name: username,
            eInvPwd: password
          },
          timeout: 15000
        });

        const body = res.data || {};
        if (body.Status !== 1 && body.Status !== '1') {
          const errorDetail = body.ErrorDetails?.[0];
          const errCode = errorDetail?.ErrorCode ? String(errorDetail.ErrorCode) : undefined;
          const errMsg = errorDetail?.ErrorMessage || 'TaxPro E-Invoice authentication failed.';
          const authErr = ApiError.providerAuth('GST service authentication failed. Please check credentials and try again.')
            .withContext({
              module: 'E-Invoice',
              operation: 'AUTH',
              provider: 'TaxPro',
              providerCode: errCode,
              sanitizedProviderMessage: errMsg
            });
          authErr._providerLogged = true;
          logger.error('[E-Invoice] Auth failed', {
            module: 'E-Invoice',
            operation: 'AUTH',
            provider: 'TaxPro',
            providerCode: errCode,
            sanitizedProviderMessage: errMsg
          });
          throw authErr;
        }

        const authToken = body.Data?.AuthToken;
        if (!authToken) {
          throw ApiError.providerAuth('GST service authentication failed. Please try again.')
            .withContext({ module: 'E-Invoice', operation: 'AUTH', provider: 'TaxPro' });
        }

        let expiresAt = Date.now() + 6 * 3600 * 1000;
        if (body.Data?.TokenExpiry) {
          const parsedExp = new Date(body.Data.TokenExpiry);
          if (!isNaN(parsedExp.getTime())) {
            expiresAt = parsedExp.getTime();
          }
        }

        this._pruneExpiredTokens();
        this.tokenCache.set(cacheKey, { token: authToken, expiresAt });
        logger.info('[E-Invoice] Obtained E-Invoice AuthToken', {
          module: 'E-Invoice',
          operation: 'AUTH',
          provider: 'TaxPro'
        });
        return authToken;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        const upstreamErr = err.response?.data?.ErrorDetails?.[0]?.ErrorMessage || err.message;
        const errCode = err.response?.data?.ErrorDetails?.[0]?.ErrorCode;
        const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT';
        const wrapped = isTimeout
          ? ApiError.gatewayTimeout(undefined, { module: 'E-Invoice', operation: 'AUTH', provider: 'TaxPro' })
          : ApiError.providerDown('GST service is temporarily unavailable. Please try again later.')
              .withContext({
                module: 'E-Invoice',
                operation: 'AUTH',
                provider: 'TaxPro',
                providerCode: errCode ? String(errCode) : undefined,
                sanitizedProviderMessage: upstreamErr
              });
        wrapped._providerLogged = true;
        logger.error('[E-Invoice] Auth request error', {
          module: 'E-Invoice',
          operation: 'AUTH',
          provider: 'TaxPro',
          statusCode: wrapped.statusCode,
          net_code: err.code,
          providerCode: errCode ? String(errCode) : undefined,
          sanitizedProviderMessage: upstreamErr
        });
        throw wrapped;
      }
    })();

    this.inFlightAuth.set(cacheKey, authPromise);
    try {
      return await authPromise;
    } finally {
      this.inFlightAuth.delete(cacheKey);
    }
  }

  /**
   * Shared authenticated TaxPro E-Invoice / EWB POST helper with automatic token-expiry retry
   */
  async _callTaxProEinv(endpointPath, requestBody, {
    sellerGstin,
    workspace = null,
    extraParams = {},
    timeout = 25000,
    operationName = 'E-Invoice',
    customErrorMapper = null
  }) {
    if (!config.TAXPRO_ASPID || !config.TAXPRO_PASSWORD) {
      throw ApiError.validationError('TaxPro ASP credentials (TAXPRO_ASPID / TAXPRO_PASSWORD) are required.');
    }

    const { username } = this._resolveCredentials(workspace);
    const url = `${config.TAXPRO_BASE_URL.replace(/\/$/, '')}${endpointPath}`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const forceRefresh = attempt > 0;
      const authToken = await this.getAuthToken(sellerGstin, workspace, { forceRefresh });

      try {
        const res = await axios.post(url, requestBody, {
          params: {
            aspid: config.TAXPRO_ASPID,
            password: config.TAXPRO_PASSWORD,
            Gstin: sellerGstin,
            AuthToken: authToken,
            User_name: username,
            ...extraParams
          },
          headers: { 'Content-Type': 'application/json' },
          timeout
        });

        const body = res.data || {};
        if (body.Status !== 1 && body.Status !== '1') {
          const errorDetails = Array.isArray(body.ErrorDetails) ? body.ErrorDetails : [];
          const codes = errorDetails.map((e) => String(e.ErrorCode || ''));
          const isTokenExpired = codes.includes('1005') || codes.includes('2147') ||
            errorDetails.some((e) => /invalid.*auth\s*token|token.*expired/i.test(String(e.ErrorMessage || '')));

          if (isTokenExpired && attempt === 0) {
            logger.warn(`[${operationName}] AuthToken expired/rejected, refreshing token once`, {
              module: operationName.toLowerCase().includes('way') ? 'E-Way Bill' : 'E-Invoice',
              operation: operationName,
              provider: 'TaxPro'
            });
            continue;
          }

          if (typeof customErrorMapper === 'function') {
            const customErr = customErrorMapper(errorDetails);
            if (customErr) throw customErr;
          }

          const firstCode = errorDetails[0]?.ErrorCode ? String(errorDetails[0].ErrorCode) : undefined;
          const errMsg = errorDetails.map((e) => `[${e.ErrorCode}] ${e.ErrorMessage}`).join('; ') || `${operationName} failed.`;
          const modName = operationName.toLowerCase().includes('way') ? 'E-Way Bill' : 'E-Invoice';
          const err = ApiError.gstValidationError(
            'Some GST details are invalid. Please check and try again.'
          ).withContext({
            module: modName,
            operation: operationName,
            provider: 'TaxPro',
            providerCode: firstCode,
            sanitizedProviderMessage: errMsg
          });
          err.errorDetails = errorDetails;
          if (firstCode) err.errorCd = firstCode;
          err._providerLogged = true;
          logger.warn(`[${operationName}] Gateway rejected request`, {
            module: modName,
            operation: operationName,
            provider: 'TaxPro',
            statusCode: 422,
            providerCode: firstCode,
            sanitizedProviderMessage: errMsg
          });
          throw err;
        }

        return parseGatewayData(body.Data);
      } catch (err) {
        if (err instanceof ApiError) throw err;

        const respErrors = err.response?.data?.ErrorDetails;
        const isHttpAuthRetry = attempt === 0 && (err.response?.status === 401 ||
          (Array.isArray(respErrors) && respErrors.some((e) => ['1005', '2147'].includes(String(e.ErrorCode || '')))));

        const modName = operationName.toLowerCase().includes('way') ? 'E-Way Bill' : 'E-Invoice';

        if (isHttpAuthRetry) {
          logger.warn(`[${operationName}] HTTP auth error, refreshing token once`, {
            module: modName,
            operation: operationName,
            provider: 'TaxPro'
          });
          continue;
        }

        const upstreamErr = respErrors?.[0]?.ErrorMessage || err.message;
        const firstCode = respErrors?.[0]?.ErrorCode ? String(respErrors[0].ErrorCode) : undefined;
        const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT';
        const wrapped = isTimeout
          ? ApiError.gatewayTimeout(
              "We couldn't confirm the status. Please check the return status before retrying.",
              {
                module: modName,
                operation: operationName,
                provider: 'TaxPro',
                providerCode: firstCode,
                sanitizedProviderMessage: upstreamErr,
                pendingVerification: true
              }
            )
          : ApiError.providerError(
              'GST service is temporarily unavailable. Please try again later.',
              err.response?.status === 429 ? 429 : 502,
              firstCode,
              {
                module: modName,
                operation: operationName,
                provider: 'TaxPro',
                providerCode: firstCode,
                sanitizedProviderMessage: upstreamErr
              }
            );
        wrapped._providerLogged = true;
        logger.error(`[${operationName}] Call failed`, {
          module: modName,
          operation: operationName,
          provider: 'TaxPro',
          statusCode: wrapped.statusCode,
          net_code: err.code,
          providerCode: firstCode,
          sanitizedProviderMessage: upstreamErr
        });
        throw wrapped;
      }
    }

    throw ApiError.providerAuth('Your GST session is unavailable or expired. Please try again.')
      .withContext({ module: 'E-Invoice', operation: operationName, provider: 'TaxPro' });
  }

  /**
   * Prepares NIC E-Invoice JSON Schema v1.1 strictly from real workspace, invoice & customer data
   */
  buildNicPayload(invoice, workspace, options = {}) {
    if (!invoice) {
      throw ApiError.validationError('Invoice data is required to build E-Invoice payload.');
    }

    const customer = options?.customer || (options?.billingAddress || options?.gstType ? options : null);
    const sellerGstin = this.resolveSellerGstin(workspace);
    const sellerState = sellerGstin.slice(0, 2);

    const docNo = String(invoice.invoiceNumber || '').trim().slice(0, 16);
    if (!docNo) {
      throw ApiError.validationError('Invoice number is required for E-Invoice generation.');
    }
    const docDt = this.formatNicDate(invoice.invoiceDate);
    if (!docDt) {
      throw ApiError.validationError('Valid invoice date is required for E-Invoice generation.');
    }

    const items = Array.isArray(invoice.lineItems) ? invoice.lineItems : [];
    if (items.length === 0) {
      throw ApiError.validationError('At least one line item is required for E-Invoice generation.');
    }

    // Seller details strictly from Workspace
    const sellerLegalName = String(workspace?.name || '').trim().slice(0, 100);
    if (sellerLegalName.length < 3) {
      throw ApiError.validationError(
        'Workspace Legal Name (at least 3 characters) is required in Settings for E-Invoice generation.'
      );
    }
    const sellerTradeName = String(workspace?.tradeName || sellerLegalName).trim().slice(0, 100);
    const sellerFullAddr = String(workspace?.address || '').trim();
    if (sellerFullAddr.length < 3) {
      throw ApiError.validationError(
        'Workspace registered business address is required in Settings for E-Invoice generation.'
      );
    }
    const sellerAddr1 = sellerFullAddr.slice(0, 100);
    const sellerAddr2 = sellerFullAddr.length > 100 ? sellerFullAddr.slice(100, 200) : '';
    const sellerPin = extractPin(workspace?.pincode) || extractPin(sellerFullAddr);
    if (!sellerPin) {
      throw ApiError.validationError(
        'Valid 6-digit Seller PIN code is required in Workspace Settings for E-Invoice generation.'
      );
    }
    const sellerLoc = extractLocation(workspace?.city, sellerFullAddr, workspace?.stateName) ||
      (sellerLegalName.length >= 3 ? sellerLegalName.slice(0, 50) : '');
    const sellerPhone = cleanPhoneForNic(workspace?.phone);
    const sellerEmail = cleanEmailForNic(workspace?.email);

    // Buyer details strictly from Invoice / Customer (no fabricated sandbox fallback!)
    const isExport = Boolean(invoice.isExport);
    const isSezCustomer = customer?.gstType === 'SEZ';
    const rawBuyerGstin = normalizeGstin(invoice.customerGstin || customer?.gstin || '');

    let buyerGstin;
    let buyerState;
    let pos;
    let buyerPin;
    let buyerAddr1;
    let buyerAddr2 = '';
    let buyerLoc;

    if (isExport) {
      buyerGstin = 'URP';
      buyerState = '96';
      pos = '96';
      buyerPin = 999999;
      const exportAddr = String(
        invoice.billingAddress?.street || customer?.billingAddress?.street || invoice.billingAddress?.country || 'Export Supply'
      ).trim();
      buyerAddr1 = exportAddr.slice(0, 100);
      buyerAddr2 = exportAddr.length > 100 ? exportAddr.slice(100, 200) : '';
      buyerLoc = extractLocation(
        invoice.billingAddress?.city || customer?.billingAddress?.city,
        exportAddr,
        invoice.billingAddress?.country || 'Export'
      ) || 'Export';
    } else {
      if (!rawBuyerGstin || !isValidGstin(rawBuyerGstin)) {
        throw ApiError.validationError(
          'Valid 15-character Buyer GSTIN is required for E-Invoice generation (not applicable for unregistered B2C domestic invoices).'
        );
      }
      buyerGstin = rawBuyerGstin;
      buyerState = buyerGstin.slice(0, 2);

      const posMatch = String(invoice.placeOfSupply || '').trim().match(/^(\d{2})/);
      pos = posMatch && posMatch[1] !== '00' ? posMatch[1] : buyerState;

      const invAddr = invoice.billingAddress || {};
      const custAddr = customer?.billingAddress || {};
      const fullBuyerAddr = String(invAddr.street || custAddr.street || '').trim();
      if (fullBuyerAddr.length < 3) {
        throw ApiError.validationError(
          'Buyer billing street address (minimum 3 characters) is required on the invoice or customer profile for E-Invoice generation.'
        );
      }
      buyerAddr1 = fullBuyerAddr.slice(0, 100);
      buyerAddr2 = fullBuyerAddr.length > 100 ? fullBuyerAddr.slice(100, 200) : '';

      buyerPin = extractPin(invAddr.pincode) ||
        extractPin(custAddr.pincode) ||
        extractPin(invAddr.street) ||
        extractPin(custAddr.street);
      if (!buyerPin) {
        throw ApiError.validationError(
          'Valid 6-digit Buyer PIN code is required on the invoice or customer profile for E-Invoice generation.'
        );
      }

      buyerLoc = extractLocation(
        invAddr.city || custAddr.city,
        fullBuyerAddr,
        invAddr.state || custAddr.state || ''
      );
      if (buyerLoc.length < 3) {
        throw ApiError.validationError(
          'Buyer city/location (minimum 3 characters) is required on the invoice or customer profile for E-Invoice generation.'
        );
      }
    }

    const buyerLegalName = String(invoice.customerName || customer?.companyName || customer?.name || '').trim().slice(0, 100);
    if (buyerLegalName.length < 3) {
      throw ApiError.validationError('Buyer Legal Name (minimum 3 characters) is required for E-Invoice generation.');
    }
    const buyerTradeName = String(customer?.name || buyerLegalName).trim().slice(0, 100);
    const buyerPhone = cleanPhoneForNic(customer?.phone);
    const buyerEmail = cleanEmailForNic(customer?.email);

    const hasAnyTaxRate = items.some((it) => {
      const pref = String(it.taxPreference || 'TAXABLE').toUpperCase();
      return pref === 'TAXABLE' && Number(it.gstRate ?? 0) > 0;
    });

    let supTyp = 'B2B';
    if (isExport) {
      if (invoice.exportType === 'WOPAY') supTyp = 'EXPWOP';
      else if (invoice.exportType === 'WPAY') supTyp = 'EXPWP';
      else supTyp = hasAnyTaxRate ? 'EXPWP' : 'EXPWOP';
    } else if (isSezCustomer) {
      supTyp = hasAnyTaxRate ? 'SEZWP' : 'SEZWOP';
    }

    const isZeroTaxSupply = supTyp === 'EXPWOP' || supTyp === 'SEZWOP';
    const isInterState = sellerState !== pos || supTyp === 'EXPWP' || supTyp === 'SEZWP';
    const igstOnIntra = (!isExport && isSezCustomer && sellerState === pos && supTyp === 'SEZWP') ? 'Y' : 'N';

    let docType = 'INV';
    if (invoice.documentType === 'CREDIT_NOTE') docType = 'CRN';
    else if (invoice.documentType === 'DEBIT_NOTE') docType = 'DBN';

    const lineItems = items.map((it, idx) => {
      const qty = Math.max(0.001, Number(it.quantity) || 1);
      let rate = Math.max(0, Number(it.rate) || 0);
      const discount = round2(Math.max(0, Number(it.discount) || 0));

      const hasExplicitTaxableWithoutRate = rate === 0 && Number(it.taxableAmount) > 0;
      if (hasExplicitTaxableWithoutRate) {
        rate = Math.round(((Number(it.taxableAmount) + discount) / qty) * 10000) / 10000;
      }

      const taxable = hasExplicitTaxableWithoutRate
        ? round2(Number(it.taxableAmount))
        : round2(Math.max(0, round2(qty * rate) - discount));
      const totAmt = hasExplicitTaxableWithoutRate ? round2(taxable + discount) : round2(qty * rate);

      const taxPref = String(it.taxPreference || 'TAXABLE').trim().toUpperCase();
      let gstRate = 0;
      if (!isZeroTaxSupply && taxPref === 'TAXABLE') {
        const parsedRate = it.gstRate !== undefined && it.gstRate !== null ? Number(it.gstRate) : 0;
        gstRate = Number.isFinite(parsedRate) ? Math.max(0, parsedRate) : 0;
      }

      let cgst = 0;
      let sgst = 0;
      let igst = 0;

      if (gstRate > 0) {
        if (isInterState) {
          igst = round2(taxable * (gstRate / 100));
        } else {
          cgst = round2(taxable * ((gstRate / 2) / 100));
          sgst = round2(taxable * ((gstRate / 2) / 100));
        }
      }

      const totalItemVal = round2(taxable + cgst + sgst + igst);
      const hsn = this.sanitizeHsn(it.hsnSac);

      return {
        SlNo: String(idx + 1),
        PrdDesc: (it.name || 'Goods').slice(0, 100),
        IsServc: hsn.startsWith('99') ? 'Y' : 'N',
        HsnCd: hsn,
        Qty: qty,
        Unit: (it.unit || 'PCS').slice(0, 8).toUpperCase(),
        UnitPrice: Math.round(rate * 1000) / 1000,
        TotAmt: totAmt,
        Discount: discount,
        AssAmt: taxable,
        GstRt: gstRate,
        IgstAmt: igst,
        CgstAmt: cgst,
        SgstAmt: sgst,
        TotItemVal: totalItemVal
      };
    });

    const assVal = round2(lineItems.reduce((acc, it) => acc + it.AssAmt, 0));
    const cgstVal = round2(lineItems.reduce((acc, it) => acc + it.CgstAmt, 0));
    const sgstVal = round2(lineItems.reduce((acc, it) => acc + it.SgstAmt, 0));
    const igstVal = round2(lineItems.reduce((acc, it) => acc + it.IgstAmt, 0));
    const totInvVal = round2(assVal + cgstVal + sgstVal + igstVal);

    return {
      Version: '1.1',
      TranDtls: {
        TaxSch: 'GST',
        SupTyp: supTyp,
        RegRev: invoice.isReverseCharge ? 'Y' : 'N',
        IgstOnIntra: igstOnIntra
      },
      DocDtls: {
        Typ: docType,
        No: docNo,
        Dt: docDt
      },
      SellerDtls: {
        Gstin: sellerGstin,
        LglNm: sellerLegalName,
        TrdNm: sellerTradeName,
        Addr1: sellerAddr1,
        ...(sellerAddr2 ? { Addr2: sellerAddr2 } : {}),
        Loc: sellerLoc,
        Pin: sellerPin,
        Stcd: sellerState,
        ...(sellerPhone ? { Ph: sellerPhone } : {}),
        ...(sellerEmail ? { Em: sellerEmail } : {})
      },
      BuyerDtls: {
        Gstin: buyerGstin,
        LglNm: buyerLegalName,
        TrdNm: buyerTradeName,
        Pos: pos,
        Addr1: buyerAddr1,
        ...(buyerAddr2 ? { Addr2: buyerAddr2 } : {}),
        Loc: buyerLoc,
        Pin: buyerPin,
        Stcd: buyerState,
        ...(buyerPhone ? { Ph: buyerPhone } : {}),
        ...(buyerEmail ? { Em: buyerEmail } : {})
      },
      ItemList: lineItems,
      ValDtls: {
        AssVal: assVal,
        CgstVal: cgstVal,
        SgstVal: sgstVal,
        IgstVal: igstVal,
        TotInvVal: totInvVal
      }
    };
  }

  /**
   * Generates IRN for a sales invoice / credit note / debit note
   */
  async generateIrn(invoiceId, workspaceId) {
    const [invoice, workspace] = await Promise.all([
      Invoice.findOne({ _id: invoiceId, workspaceId }),
      Workspace.findById(workspaceId).lean()
    ]);

    if (!invoice) {
      throw ApiError.notFound('Invoice not found in this workspace.');
    }
    if (!workspace) {
      throw ApiError.notFound('Workspace not found.');
    }
    if (invoice.status === 'Cancelled') {
      throw ApiError.validationError('Cannot generate E-Invoice for a cancelled invoice.');
    }
    if (invoice.einvoiceStatus === 'Generated') {
      throw ApiError.validationError(`E-Invoice already generated for ${invoice.invoiceNumber}. IRN: ${invoice.irn}`);
    }

    const customer = invoice.customerId
      ? await Customer.findOne({ _id: invoice.customerId, workspaceId }).lean()
      : null;

    const payload = this.buildNicPayload(invoice, workspace, { customer });
    const sellerGstin = payload.SellerDtls.Gstin;

    if (config.USE_MOCK) {
      const mockIrn = crypto.randomBytes(32).toString('hex');
      const mockAckNo = '1526' + Math.floor(10000000000 + Math.random() * 90000000000);

      invoice.irn = mockIrn;
      invoice.ackNo = mockAckNo;
      invoice.ackDate = new Date();
      invoice.signedInvoice = 'mock_signed_jwt_' + mockIrn.slice(0, 16);
      invoice.signedQrCode = 'mock_qr_jwt_' + mockIrn.slice(0, 16);
      invoice.qrCodeImage = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      invoice.einvoiceStatus = 'Generated';
      invoice.einvoiceError = '';
      await invoice.save();
      return invoice;
    }

    try {
      const parsedData = await this._callTaxProEinv('/eicore/dec/v1.03/Invoice', payload, {
        sellerGstin,
        workspace,
        extraParams: { QrCodeSize: 250 },
        timeout: 25000,
        operationName: 'E-Invoice IRN'
      });

      invoice.irn = parsedData?.Irn || '';
      invoice.ackNo = String(parsedData?.AckNo || '');
      invoice.ackDate = parsedData?.AckDt ? new Date(parsedData.AckDt) : new Date();
      invoice.signedInvoice = parsedData?.SignedInvoice || '';
      invoice.signedQrCode = parsedData?.SignedQRCode || '';
      invoice.qrCodeImage = parsedData?.QrCodeImage || '';
      invoice.einvoiceStatus = 'Generated';
      invoice.einvoiceError = '';

      if (parsedData?.EwbNo) {
        invoice.ewayBillNo = String(parsedData.EwbNo);
        invoice.ewayBillDate = parsedData.EwbDt ? new Date(parsedData.EwbDt) : new Date();
        invoice.ewayBillValidUpto = parsedData.EwbValidTill ? new Date(parsedData.EwbValidTill) : null;
      }

      await invoice.save();
      logger.info(`[E-Invoice] Successfully generated IRN ${invoice.irn} for invoice ${invoice.invoiceNumber}`);
      return invoice;
    } catch (err) {
      invoice.einvoiceStatus = 'Failed';
      invoice.einvoiceError = err.message;
      await invoice.save().catch(() => {});
      throw err;
    }
  }

  /**
   * Cancel an existing IRN (within 24 hours per GST rules)
   */
  async cancelIrn(invoiceId, workspaceId, { reasonCode = '1', remarks = 'Order cancelled' } = {}) {
    const cleanReasonCode = String(reasonCode || '1').trim();
    if (!CANCEL_REASONS.has(cleanReasonCode)) {
      throw ApiError.validationError('Cancellation reason code must be 1 (Duplicate), 2 (Data Entry), 3 (Order Cancelled), or 4 (Others).');
    }
    const cleanRemarks = String(remarks || '').trim().slice(0, 100);
    if (!cleanRemarks) {
      throw ApiError.validationError('Cancellation remarks are required.');
    }

    const [invoice, workspace] = await Promise.all([
      Invoice.findOne({ _id: invoiceId, workspaceId }),
      Workspace.findById(workspaceId).lean()
    ]);

    if (!invoice) {
      throw ApiError.notFound('Invoice not found in this workspace.');
    }
    if (!workspace) {
      throw ApiError.notFound('Workspace not found.');
    }
    if (invoice.einvoiceStatus !== 'Generated' || !invoice.irn) {
      throw ApiError.validationError('Invoice does not have an active IRN to cancel.');
    }

    const sellerGstin = this.resolveSellerGstin(workspace);

    if (config.USE_MOCK) {
      invoice.einvoiceStatus = 'Cancelled';
      invoice.cancelReason = cleanReasonCode;
      invoice.cancelRemarks = cleanRemarks;
      invoice.cancelledAt = new Date();
      await invoice.save();
      return invoice;
    }

    await this._callTaxProEinv(
      '/eicore/dec/v1.03/Invoice/Cancel',
      {
        Irn: invoice.irn,
        CnlRsn: cleanReasonCode,
        CnlRem: cleanRemarks
      },
      {
        sellerGstin,
        workspace,
        timeout: 20000,
        operationName: 'IRN Cancellation'
      }
    );

    invoice.einvoiceStatus = 'Cancelled';
    invoice.cancelReason = cleanReasonCode;
    invoice.cancelRemarks = cleanRemarks;
    invoice.cancelledAt = new Date();
    await invoice.save();

    logger.info(`[E-Invoice] Cancelled IRN ${invoice.irn} for invoice ${invoice.invoiceNumber}`);
    return invoice;
  }

  /**
   * Generate E-Way Bill for an IRN (strictly uses real workspace GSTIN & transport inputs)
   */
  async generateEwayBill(invoiceId, workspaceId, transportDetails = {}) {
    const [invoice, workspace] = await Promise.all([
      Invoice.findOne({ _id: invoiceId, workspaceId }),
      Workspace.findById(workspaceId).lean()
    ]);

    if (!invoice) {
      throw ApiError.notFound('Invoice not found in this workspace.');
    }
    if (!workspace) {
      throw ApiError.notFound('Workspace not found.');
    }
    if (invoice.status === 'Cancelled') {
      throw ApiError.validationError('Cannot generate E-Way Bill for a cancelled invoice.');
    }
    if (invoice.einvoiceStatus !== 'Generated' || !invoice.irn) {
      throw ApiError.validationError('An active IRN is required before generating an E-Way Bill.');
    }

    const sellerGstin = this.resolveSellerGstin(workspace);

    const rawDistance = transportDetails.distance !== undefined && transportDetails.distance !== ''
      ? Number(transportDetails.distance)
      : 0;
    if (!Number.isFinite(rawDistance) || rawDistance < 0 || rawDistance > 4000) {
      throw ApiError.validationError('Transit distance must be between 0 (auto pin-to-pin) and 4000 km.');
    }
    const distance = Math.round(rawDistance);

    const transMode = String(transportDetails.transportMode || '1').trim();
    if (!TRANSPORT_MODES.has(transMode)) {
      throw ApiError.validationError('Transport mode must be 1 (Road), 2 (Rail), 3 (Air), or 4 (Ship).');
    }

    const vehNo = transportDetails.vehicleNo
      ? String(transportDetails.vehicleNo).toUpperCase().replace(/[\s-]+/g, '')
      : '';
    if (vehNo && !VEHICLE_NO_RE.test(vehNo)) {
      throw ApiError.validationError('Vehicle registration number format is invalid (e.g. DL01AB1234).');
    }

    const transId = transportDetails.transporterId
      ? normalizeGstin(transportDetails.transporterId)
      : '';
    if (transId && !isValidGstin(transId) && !/^[0-9]{2}[A-Z0-9]{13}$/.test(transId)) {
      throw ApiError.validationError('Transporter ID must be a valid 15-character GSTIN / TRANSIN.');
    }

    if (!vehNo && !transId) {
      throw ApiError.validationError(
        'Either Vehicle Number (Part-B) or Transporter ID (Part-A) is required to generate an E-Way Bill.'
      );
    }

    const transName = transportDetails.transporterName
      ? String(transportDetails.transporterName).trim().slice(0, 100)
      : '';
    const transDocNo = transportDetails.transDocNo
      ? String(transportDetails.transDocNo).trim().slice(0, 15)
      : '';
    const transDocDt = transportDetails.transDocDt
      ? this.formatNicDate(transportDetails.transDocDt)
      : (transDocNo ? this.formatNicDate(new Date()) : '');
    const vehType = transportDetails.vehType === 'O' ? 'O' : 'R';

    if (config.USE_MOCK) {
      invoice.ewayBillNo = '58100' + Math.floor(1000000 + Math.random() * 9000000);
      invoice.ewayBillDate = new Date();
      invoice.ewayBillValidUpto = new Date(Date.now() + 2 * 24 * 3600 * 1000);
      invoice.transporterId = transId;
      invoice.transporterName = transName;
      invoice.vehicleNo = vehNo;
      invoice.transportMode = transMode;
      await invoice.save();
      return invoice;
    }

    const ewbBody = {
      Irn: invoice.irn,
      Distance: distance,
      TransMode: transMode,
      ...(transId ? { TransId: transId } : {}),
      ...(transName ? { TransName: transName } : {}),
      ...(transDocNo ? { TransDocNo: transDocNo, TransDocDt: transDocDt } : {}),
      ...(vehNo ? { VehNo: vehNo, VehType: vehType } : {})
    };

    const parsedData = await this._callTaxProEinv('/eiewb/dec/v1.03/ewaybill', ewbBody, {
      sellerGstin,
      workspace,
      timeout: 25000,
      operationName: 'E-Way Bill',
      customErrorMapper: (errorDetails) => {
        const code = String(errorDetails?.[0]?.ErrorCode || '');
        if (code === '4002') {
          return ApiError.validationError('E-Way Bill is already generated for this IRN on the government portal.');
        }
        if (code === '4013') {
          return ApiError.validationError(
            'Distance between pincodes is too high or low. Please enter 0 for automatic Pin-to-Pin distance.'
          );
        }
        return null;
      }
    });

    invoice.ewayBillNo = String(parsedData?.EwbNo || '');
    invoice.ewayBillDate = parsedData?.EwbDt ? new Date(parsedData.EwbDt) : new Date();
    invoice.ewayBillValidUpto = parsedData?.EwbValidTill ? new Date(parsedData.EwbValidTill) : null;
    invoice.transporterId = transId;
    invoice.transporterName = transName;
    invoice.vehicleNo = vehNo;
    invoice.transportMode = transMode;
    await invoice.save();

    logger.info(`[E-WayBill] Generated EWB ${invoice.ewayBillNo} for IRN ${invoice.irn}`);
    return invoice;
  }
}

module.exports = new EInvoiceService();
