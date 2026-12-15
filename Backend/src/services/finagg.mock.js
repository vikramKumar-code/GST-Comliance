const ApiError = require('../utils/apiError');

/**
 * In-memory Mock Provider Engine for FinAGG GSP APIs
 * Follows Section 9 (Mock mode specification) of docs/ARCHITECTURE.md.
 */
class FinaggMock {
  /**
   * Check for simulated provider downtime (GSTIN starting with '99' or test switch)
   */
  static _checkProviderDown(gstin, options = {}) {
    if (options.simulateDown || (gstin && gstin.startsWith('99'))) {
      throw ApiError.providerDown('FinAGG mock: GST system or provider temporarily unavailable.');
    }
  }

  /**
   * Search taxpayer business details by GSTIN
   * - GSTIN starting with '99' simulates PROVIDER_DOWN
   * - GSTIN ending with '0' simulates not found
   * - Any other valid GSTIN returns fake taxpayer
   */
  static async searchGstin(gstin) {
    FinaggMock._checkProviderDown(gstin);

    if (gstin.endsWith('0')) {
      throw ApiError.invalidGstin('Taxpayer GSTIN not found or status cancelled.');
    }

    const isDefaultTestGstin = gstin.startsWith('27AAAAA0000A1Z5');
    const dynamicName = isDefaultTestGstin
      ? 'Demo Traders Pvt Ltd'
      : `Taxpayer (${gstin.slice(2, 12)})`;
    const dynamicTrade = isDefaultTestGstin
      ? 'Demo Traders'
      : `Business ${gstin.slice(2, 12)}`;

    return {
      legalName: dynamicName,
      tradeName: dynamicTrade,
      status: 'Active',
      taxpayerType: 'Regular',
      state: 'Maharashtra',
      registrationDate: '2018-07-01',
      verified: true
    };
  }

  /**
   * Request OTP from GST System
   * - GSTIN starting with '99' simulates PROVIDER_DOWN
   * - OTPREQUEST returns { status_cd: "1" } per real sample
   */
  static async requestOtp(gstin, username) {
    FinaggMock._checkProviderDown(gstin);

    return {
      status_cd: '1'
    };
  }

  /**
   * Verify OTP with GST System
   * - OTP '123456' succeeds and returns { status_cd: "1", auth_token: <fake>, expiry: "", sek: "" }
   * - Any other OTP throws OTP_INVALID
   */
  static async verifyOtp(gstin, username, otp) {
    FinaggMock._checkProviderDown(gstin);

    if (otp !== '123456') {
      throw ApiError.otpInvalid('Invalid or expired OTP. (Hint: In mock mode, use OTP 123456)');
    }

    const mockGstToken = `mock_gst_token_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;

    return {
      status_cd: '1',
      auth_token: mockGstToken,
      expiry: '',
      sek: '',
      token: mockGstToken
    };
  }

  /**
   * Refresh GST AuthToken (Mock)
   */
  static async refreshToken(gstin, username, token) {
    FinaggMock._checkProviderDown(gstin);
    if (!token) {
      throw ApiError.validationError('Auth token is required to refresh session.');
    }
    const refreshedToken = `mock_gst_token_refreshed_${Date.now()}`;
    return {
      status_cd: '1',
      auth_token: refreshedToken,
      expiry: '',
      sek: '',
      token: refreshedToken
    };
  }

  /**
   * Request EVC OTP (Mock)
   */
  static async requestEvcOtp(gstin, username, pan, formType, token) {
    FinaggMock._checkProviderDown(gstin);
    if (!token) {
      throw ApiError.validationError('Auth token is required for EVC OTP request.');
    }
    return {
      status_cd: '1',
      message: 'OTP has been dispatched successfully to the registered mobile/email on GST portal.'
    };
  }

  /**
   * Fetch returns summary (available periods and filing status)
   */
  static async getReturnsSummary(gstin, requestedPeriod, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);

    return {
      gstin,
      availablePeriods: [
        { period: '092026', financialYear: '2026-27', gstr1: 'FILED', gstr2b: 'GENERATED', gstr3b: 'FILED' },
        { period: '082026', financialYear: '2026-27', gstr1: 'FILED', gstr2b: 'GENERATED', gstr3b: 'FILED' },
        { period: '072026', financialYear: '2026-27', gstr1: 'FILED', gstr2b: 'GENERATED', gstr3b: 'FILED' },
        { period: '062026', financialYear: '2026-27', gstr1: 'FILED', gstr2b: 'GENERATED', gstr3b: 'FILED' }
      ],
      filings: [
        { type: 'GSTR1', period: '092026', arn: 'AA2909260012345', date: '11/10/2026', status: 'Filed', mode: 'ONLINE' },
        { type: 'GSTR3B', period: '092026', arn: 'AA2909260067890', date: '20/10/2026', status: 'Filed', mode: 'ONLINE' },
        { type: 'GSTR1', period: '082026', arn: 'AA2908260054321', date: '11/09/2026', status: 'Filed', mode: 'ONLINE' },
        { type: 'GSTR3B', period: '082026', arn: 'AA2908260098765', date: '20/09/2026', status: 'Filed', mode: 'ONLINE' },
        { type: 'GSTR1', period: '072026', arn: 'AA2907260023456', date: '11/08/2026', status: 'Filed', mode: 'ONLINE' },
        { type: 'GSTR3B', period: '072026', arn: 'AA2907260087654', date: '20/08/2026', status: 'Filed', mode: 'ONLINE' }
      ]
    };
  }

  /**
   * Fetch raw provider-like return data for GSTR1, GSTR2B, or GSTR3B
   */
  static async getReturn(type, gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);

    // GSTR-2B for period 012022 simulates RET2B1023 (DATA_NOT_AVAILABLE) per doc/gstr2b-error-RET2B1023.json
    if (type.toUpperCase() === 'GSTR2B' && period === '012022') {
      throw ApiError.dataNotAvailable('Data for this period is not available yet. Try another month.');
    }

    switch (type.toUpperCase()) {
      case 'GSTR1':
        // mock shape, not verified
        return {
          gstin,
          period,
          source: 'FINAGG_MOCK_RAW_GSTR1',
          sections: [
            {
              table: '4A, 4B, 4C, 6B, 6C - B2B Invoices',
              taxable_value: 450000,
              igst_amount: 45000,
              cgst_amount: 18000,
              sgst_amount: 18000,
              cess_amount: 0
            },
            {
              table: '5A, 5B - B2C (Large) Invoices',
              taxable_value: 80000,
              igst_amount: 14400,
              cgst_amount: 0,
              sgst_amount: 0,
              cess_amount: 0
            },
            {
              table: '7 - B2C (Others)',
              taxable_value: 60000,
              igst_amount: 0,
              cgst_amount: 5400,
              sgst_amount: 5400,
              cess_amount: 0
            },
            {
              table: '6A - Exports Supplies',
              taxable_value: 50000,
              igst_amount: 9000,
              cgst_amount: 0,
              sgst_amount: 0,
              cess_amount: 0
            }
          ]
        };

      case 'GSTR2B':
        // mock shape, not verified
        return {
          gstin,
          period,
          source: 'FINAGG_MOCK_RAW_GSTR2B',
          itc_categories: [
            {
              heading: 'Part A: Inward Supplies from Registered Persons (B2B)',
              taxable_value: 360000,
              igst_amount: 36000,
              cgst_amount: 14400,
              sgst_amount: 14400,
              cess_amount: 0
            },
            {
              heading: 'Part B: Inward Supplies via E-Commerce (9(5))',
              taxable_value: 20000,
              igst_amount: 0,
              cgst_amount: 1800,
              sgst_amount: 1800,
              cess_amount: 0
            },
            {
              heading: 'Part C: Import of Goods (IMPG)',
              taxable_value: 40000,
              igst_amount: 7200,
              cgst_amount: 0,
              sgst_amount: 0,
              cess_amount: 0
            }
          ],
          summary: {
            itc_available: 75600,
            itc_claimed: 75600
          }
        };

      case 'GSTR3B':
        // mock shape, not verified
        return {
          gstin,
          period,
          source: 'FINAGG_MOCK_RAW_GSTR3B',
          outward_supplies: {
            taxable_value: 640000,
            igst_amount: 68400,
            cgst_amount: 23400,
            sgst_amount: 23400,
            cess_amount: 0
          },
          inward_supplies: {
            taxable_value: 420000,
            igst_amount: 43200,
            cgst_amount: 16200,
            sgst_amount: 16200,
            cess_amount: 0
          },
          eligible_itc: {
            total_itc_available: 75600,
            total_itc_claimed: 75600
          },
          tax_payable: 39600
        };

      default:
        throw ApiError.validationError(`Unsupported return type: ${type}`);
    }
  }

  /**
   * Save GSTR-1 payload (Mock)
   */
  static async saveGstr1(payload, options = {}) {
    const gstin = options.gstin || payload?.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    const mockRefId = `MOCK_GSTR1_SAVE_${Date.now()}`;
    return {
      success: true,
      reference_id: mockRefId,
      ref_id: mockRefId,
      data: { reference_id: mockRefId }
    };
  }

  /**
   * Submit GSTR-1 return (Mock)
   */
  static async submitGstr1(period, options = {}) {
    const gstin = options.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    const mockRefId = `MOCK_GSTR1_SUBMIT_${Date.now()}`;
    return {
      success: true,
      reference_id: mockRefId,
      ref_id: mockRefId,
      data: { reference_id: mockRefId }
    };
  }

  /**
   * Proceed to File / Generate summary (Mock)
   */
  static async proceedToFile(period, options = {}) {
    const gstin = options.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    const mockRefId = `MOCK_GSTR1_PROCEED_${Date.now()}`;
    return {
      success: true,
      isSync: 'Y',
      reference_id: mockRefId,
      ref_id: mockRefId,
      data: { reference_id: mockRefId, isSync: 'Y' }
    };
  }

  /**
   * Track filing processing status (Mock)
   */
  static async trackStatus(refId, options = {}) {
    return {
      status_cd: 'P',
      error_report: null,
      ref_id: refId,
      reference_id: refId
    };
  }

  /**
   * Fetch GSTR-1 Return Summary (RETSUM Mock)
   */
  static async getGstr1RetSum(gstin, period, username, token, isNil = false) {
    if (isNil) {
      return JSON.stringify({
        gstin,
        ret_period: period,
        isnil: 'Y',
        chksum: `MOCK_NIL_CHKSUM_${Date.now()}`
      });
    }
    return JSON.stringify({
      gstin,
      ret_period: period,
      b2b: [],
      b2cl: [],
      b2cs: [],
      cdnr: [],
      cdnur: [],
      exp: [],
      at: [],
      atadj: [],
      hsn: { data: [] },
      doc_issue: {},
      chksum: `MOCK_CHKSUM_${Date.now()}`
    });
  }

  /**
   * Fetch mock GSTR-1 individual table section (NIL / SUPECOM / ECOM / RETSUM)
   */
  static async getGstr1Section(gstin, period, sectionAction) {
    const action = String(sectionAction || '').toUpperCase();
    if (action === 'NIL') {
      return {
        nil: {
          inv: [
            { sply_ty: 'INTRAB2C', nil_amt: 12000, expt_amt: 8000, ngsup_amt: 2500 }
          ]
        }
      };
    }
    if (action === 'SUPECOM') {
      return {
        supeco: {
          clttx: [
            { etin: '29AABCU9603R1C1', suppval: 45000, igst: 0, cgst: 4050, sgst: 4050, cess: 0, flag: 'N' }
          ]
        }
      };
    }
    if (action === 'ECOM') {
      return {
        ecom: {
          urp2c: [
            { rt: 5, flag: 'N', pos: '27', sply_ty: 'INTRA', txval: 20000, iamt: 0, camt: 500, samt: 500, csamt: 0 }
          ]
        }
      };
    }
    return null;
  }

  /**
   * File GSTR-1 with EVC OTP (Mock)
   */
  static async fileGstr1(period, options = {}) {
    const gstin = options.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    const stateCd = gstin.slice(0, 2);
    const month = (period || '012026').slice(0, 2);
    const mockArn = `AA${stateCd}${month}2600${Math.floor(10000 + Math.random() * 90000)}`;
    return {
      success: true,
      arn: mockArn,
      ack_num: mockArn,
      data: { ack_num: mockArn }
    };
  }

  /**
   * Save GSTR-3B payload (Mock)
   */
  static async saveGstr3b(payload, options = {}) {
    const gstin = options.gstin || payload?.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    const mockRefId = `MOCK_GSTR3B_SAVE_${Date.now()}`;
    return {
      success: true,
      reference_id: mockRefId,
      ref_id: mockRefId,
      data: { reference_id: mockRefId }
    };
  }

  /**
   * Offset GSTR-3B tax liabilities (Mock)
   */
  static async offsetGstr3b(period, options = {}) {
    const gstin = options.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    if (options.body !== undefined && options.body !== null) {
      const Gstr3bService = require('./gstr3b.service');
      Gstr3bService.validateOffsetPayload(options.body, { requirePositiveAmounts: false });
    }
    return {
      success: true,
      message: 'Payment of tax successfully done',
      data: { message: 'Payment of tax successfully done' }
    };
  }

  /**
   * Fetch GSTR-3B Return Summary (RETSUM Mock)
   */
  static async getGstr3bRetSum(gstin, period, options = {}) {
    const summaryData = {
      gstin,
      ret_period: period,
      sup_details: {},
      itc_elg: {},
      inward_sup: {}
    };
    return {
      raw: JSON.stringify(summaryData),
      data: summaryData
    };
  }

  /**
   * File GSTR-3B with EVC OTP (Mock)
   */
  static async fileGstr3b(period, options = {}) {
    const gstin = options.gstin || '27AAAAA0000A1Z5';
    FinaggMock._checkProviderDown(gstin, options);
    const stateCd = gstin.slice(0, 2);
    const month = (period || '012026').slice(0, 2);
    const mockArn = `AA${stateCd}${month}2600${Math.floor(10000 + Math.random() * 90000)}`;
    return {
      success: true,
      arn: mockArn,
      ack_num: mockArn,
      data: { ack_num: mockArn }
    };
  }

  /**
   * Get File Details (Mock)
   */
  static async getFileDetails(period, options = {}) {
    return {
      success: true,
      data: {
        filing_status: 'Filed',
        arn: `AA27${(period || '012026').slice(0, 2)}260012345`
      }
    };
  }

  /**
   * Get Cash & ITC Balance (Mock)
   */
  static async getCashItcBalance(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        cash_bal: {
          cgst_tot_bal: 100,
          cgst: { tx: 50, intr: 0, pen: 0, fee: 0, oth: 0 },
          sgst_tot_bal: 100,
          sgst: { tx: 50, intr: 0, pen: 0, fee: 0, oth: 0 },
          igst_tot_bal: 0,
          igst: { tx: 0, intr: 0, pen: 0, fee: 0, oth: 0 },
          cess_tot_bal: 0,
          cess: { tx: 0, intr: 0, pen: 0, fee: 0, oth: 0 }
        },
        itc_bal: {
          cgst_bal: 0,
          sgst_bal: 0,
          igst_bal: 0,
          cess_bal: 0
        },
        gstin,
        dt: new Date().toLocaleDateString('en-GB').replace(/\//g, '-')
      }
    };
  }

  /**
   * Generate Challan (Mock)
   */
  static async generateChallan(payload = {}, options = {}) {
    const mockCpin = `2611${Math.floor(1000000000 + Math.random() * 9000000000)}`;
    const expDate = new Date(Date.now() + 15 * 86400000).toLocaleDateString('en-GB').replace(/\//g, '-');
    const tot = payload.total_amt || 100;
    return {
      success: true,
      cpin: mockCpin,
      chln_cre_dt: new Date().toLocaleDateString('en-GB').replace(/\//g, '-'),
      chln_exp_dt: expDate,
      status: 'CREATED',
      total_amt: tot,
      total_amt_word: 'One Hundred Rupees Only',
      data: {
        gstin: payload.gstin || '27AAAAA0000A1Z5',
        cpin: mockCpin,
        chln_cre_dt: new Date().toLocaleDateString('en-GB').replace(/\//g, '-'),
        chln_exp_dt: expDate,
        status: 'CREATED',
        total_amt: tot
      }
    };
  }

  static async getGstr3bAutoLiab(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        gstin,
        ret_period: period,
        sec_sum: []
      }
    };
  }

  static async getGstr3bRetInt(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        gstin,
        ret_period: period,
        intr_details: {}
      }
    };
  }

  static async validateGstr3bAutoCalculated(gstin, period, payload, options = {}) {
    return {
      success: true,
      data: {
        status_cd: '1',
        val_res: 'VALID'
      }
    };
  }

  static async recomputeGstr3bInterest(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        status_cd: '1',
        ret_period: period
      }
    };
  }

  static async getGstr3bItcReversalBalance(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        status_cd: '1',
        itc_bal: { igst: 0, cgst: 0, sgst: 0, cess: 0 }
      }
    };
  }

  static async getGstr3bOpeningBalance(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        status_cd: '1',
        open_bal: {}
      }
    };
  }

  static async saveGstr3bOpeningBalance(gstin, period, payload, options = {}) {
    const mockAck = 'MOCK-OB-' + Date.now();
    return {
      success: true,
      acknum: mockAck,
      reference_id: mockAck,
      ref_id: mockAck,
      data: { acknum: mockAck }
    };
  }

  static async getGstr3bLatestRcmBalance(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        status_cd: '1',
        clsbal: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
        rcm_bal: { igst: 0, cgst: 0, sgst: 0, cess: 0 }
      }
    };
  }

  static async getGstr3bRcmOpeningBalance(gstin, period, options = {}) {
    return {
      success: true,
      data: {
        status_cd: '1',
        tr: []
      }
    };
  }

  static async saveGstr3bPastLiabilityBreakup(gstin, period, payload, options = {}) {
    return {
      success: true,
      reference_id: 'MOCK-BKP-' + Date.now()
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Notices (NOTCELIST / NOTCEDETAILS) & Liability Ledger                  */
  /* ---------------------------------------------------------------------- */

  static async getNoticeList(gstin, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    return {
      success: true,
      data: {
        status_cd: '1',
        gstin,
        ...(options.date ? { date: options.date } : {}),
        notices: [
          {
            refid: 'REF-NTC-2026-001',
            ntcnum: 'ZD271126000123A',
            arn: 'AD271126000123A',
            form_typ: 'ASMT-10',
            section: 'Section 61',
            ret_period: '102026',
            ntc_dt: options.date || '15-11-2026',
            due_dt: '15-12-2026',
            status: 'OPEN',
            desc: 'Mock notice: Discrepancy noticed in GSTR-1 vs GSTR-3B return scrutiny'
          }
        ]
      }
    };
  }

  static async getNoticeDetails(gstin, refid, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    return {
      success: true,
      data: {
        status_cd: '1',
        gstin,
        refid,
        ntcnum: 'ZD271126000123A',
        arn: 'AD271126000123A',
        form_typ: 'ASMT-10',
        section: 'Section 61',
        ret_period: '102026',
        ntc_dt: '15-11-2026',
        due_dt: '15-12-2026',
        status: 'OPEN',
        subject: 'Scrutiny notice under Section 61 (Mock)',
        desc: 'Simulated TaxPro NOTCEDETAILS response for offline testing.',
        demand: { tax: 12500, interest: 1200, penalty: 0, fee: 0, total: 13700 },
        documents: []
      }
    };
  }

  static async getCashLedgerDetails(gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    return {
      success: true,
      data: {
        status_cd: '1',
        gstin,
        ret_period: period || '',
        fr_dt: options.frDt || '',
        to_dt: options.toDt || '',
        tr: []
      }
    };
  }

  static async getItcLedgerDetails(gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    return {
      success: true,
      data: {
        status_cd: '1',
        gstin,
        ret_period: period || '',
        fr_dt: options.frDt || '',
        to_dt: options.toDt || '',
        tr: []
      }
    };
  }

  static async getLiabilityLedgerDetails(gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    return {
      success: true,
      data: {
        status_cd: '1',
        gstin,
        ret_period: period || '',
        tr: []
      }
    };
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-2X (TDS & TCS Credit Received)                                    */
  /* ---------------------------------------------------------------------- */

  static async getGstr2xData(gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    const recType = String(options.recType || options.rec_type || '').trim().toUpperCase();
    const tcsList = recType === 'TDS'
      ? []
      : [
        {
          ctin: '29AAFCI1234C1Z1',
          pos: '06',
          month: period || '102026',
          supR: 12000,
          retsupR: 2000,
          supU: 45000,
          retsupU: 5000,
          amt: 50000,
          iamt: 500,
          camt: 0,
          samt: 0,
          chksum: 'MOCKCHKSUMTCS0001',
          flag: 'N'
        }
      ];

    return {
      success: true,
      empty: false,
      data: {
        req_time: '04-12-2026 20:45',
        tds: [],
        tdsa: [],
        tcs: tcsList,
        tcsa: [],
        summary: {
          chksum: 'MOCKCHKSUMGSTR2XSUM0001',
          gstin,
          ret_period: period || '102026',
          tds: {
            accepted: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 },
            rejected: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 }
          },
          tdsa: {
            accepted: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 },
            rejected: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 }
          },
          tcs: {
            totalRec: tcsList.length,
            accepted: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 },
            rejected: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 }
          },
          tcsa: {
            totalRec: 0,
            accepted: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 },
            rejected: { tot_count: 0, tot_amt: 0, tot_iamt: 0, tot_camt: 0, tot_samt: 0 }
          }
        }
      }
    };
  }

  static async saveGstr2x(payload, options = {}) {
    FinaggMock._checkProviderDown(payload?.gstin, options);
    return {
      success: true,
      reference_id: 'MOCK_2X_REF_001',
      ref_id: 'MOCK_2X_REF_001',
      data: { reference_id: 'MOCK_2X_REF_001' }
    };
  }

  static async fileGstr2x(gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    if (!options.pan || !options.otp) {
      throw ApiError.validationError('PAN and EVC OTP are required for GSTR-2X filing.');
    }
    const ack = `AA2X${String(gstin || '').slice(0, 2)}${String(period || '').slice(0, 4)}0001Z`;
    return {
      success: true,
      arn: ack,
      ack_num: ack,
      data: { ack_num: ack }
    };
  }

  static async generateGstr2bOnDemand(gstin, period, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    const refId = `MOCK2B${String(period || '').slice(0, 6)}001`;
    return {
      success: true,
      reference_id: refId,
      ref_id: refId,
      int_tran_id: refId,
      data: { reference_id: refId }
    };
  }

  static async getGstr2bGenStatus(gstin, _period, refId, options = {}) {
    FinaggMock._checkProviderDown(gstin, options);
    return {
      success: true,
      status_cd: 'P',
      status: 'P',
      err_cd: '',
      err_msg: '',
      int_tran_id: String(refId || 'MOCK2B001'),
      data: { status_cd: 'P', err_cd: '', err_msg: '' }
    };
  }
}

module.exports = FinaggMock;
