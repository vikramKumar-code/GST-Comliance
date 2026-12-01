'use strict';
process.env.NODE_ENV = 'development';
require('dotenv').config({ path: './.env' });

const mongoose = require('mongoose');
const Workspace = require('../src/models/Workspace');
const FinaggService = require('../src/services/finagg.service');
const { decrypt } = require('../src/utils/crypto');

async function testVariations() {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/gstapp');

  const gstin = '06AFKPM0525P1Z6';
  const period = '102026';
  const ws = await Workspace.findOne({ gstin });
  const token = decrypt(ws.gstPortalSession.gstTokenEnc);
  const provider = FinaggService.getProvider();
  const options = {
    gstin,
    username: ws.gstPortalSession?.username || gstin,
    token,
    gstToken: token
  };

  const variations = [
    {
      name: 'Variation 1: Without nettaxpay (only pdcash + pditc)',
      body: {
        pdcash: [
          {
            liab_ldg_id: 30002,
            trans_typ: 30002,
            ipd: 0, cpd: 0, spd: 0, cspd: 0,
            i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0,
            c_lfeepd: 0, s_lfeepd: 0
          }
        ],
        pditc: {
          liab_ldg_id: 30002,
          trans_typ: 30002,
          i_pdi: 0, i_pdc: 0, i_pds: 0,
          c_pdi: 0, c_pdc: 25,
          s_pdi: 0, s_pds: 25,
          cs_pdcs: 0
        }
      }
    },
    {
      name: 'Variation 2: With nettaxpay having tx: 0 (since cash payable is 0)',
      body: {
        pdcash: [
          {
            liab_ldg_id: 30002,
            trans_typ: 30002,
            ipd: 0, cpd: 0, spd: 0, cspd: 0,
            i_intrpd: 0, c_intrpd: 0, s_intrpd: 0, cs_intrpd: 0,
            c_lfeepd: 0, s_lfeepd: 0
          }
        ],
        pditc: {
          liab_ldg_id: 30002,
          trans_typ: 30002,
          i_pdi: 0, i_pdc: 0, i_pds: 0,
          c_pdi: 0, c_pdc: 25,
          s_pdi: 0, s_pds: 25,
          cs_pdcs: 0
        },
        nettaxpay: [
          {
            trans_typ: 30002,
            trans_desc: 'Other than reverse charge',
            liab_ldg_id: 30002,
            igst: { tx: 0, intr: 0 },
            cgst: { tx: 0, intr: 0, fee: 0 },
            sgst: { tx: 0, intr: 0, fee: 0 },
            cess: { tx: 0, intr: 0 }
          }
        ]
      }
    },
    {
      name: 'Variation 3: Only pditc (no pdcash, no nettaxpay)',
      body: {
        pditc: {
          liab_ldg_id: 30002,
          trans_typ: 30002,
          i_pdi: 0, i_pdc: 0, i_pds: 0,
          c_pdi: 0, c_pdc: 25,
          s_pdi: 0, s_pds: 25,
          cs_pdcs: 0
        }
      }
    }
  ];

  for (const v of variations) {
    console.log(`\n========================================`);
    console.log(`Testing: ${v.name}`);
    try {
      const res = await provider.offsetGstr3b(period, { ...options, body: v.body });
      console.log('SUCCESS!!! Response:', JSON.stringify(res, null, 2));
      break; // Success! Stop here.
    } catch (err) {
      console.log('FAILED. status:', err.response?.status, 'errorCd:', err.errorCd || err.error_cd);
      console.log('data:', JSON.stringify(err.response?.data?.error || err.response?.data));
    }
    // Settle pause
    await new Promise(r => setTimeout(r, 2000));
  }

  await mongoose.disconnect();
}

testVariations().catch(console.error);

