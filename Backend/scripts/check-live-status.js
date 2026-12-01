'use strict';
require('dotenv').config({ path: './Backend/.env' });
const mongoose = require('mongoose');

async function check() {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/gst_compliance');
  const Workspace = require('../src/models/Workspace');
  const ws = await Workspace.findOne({ gstin: '06AHYPC8543R1ZC' });
  console.log('Workspace:', ws?.name, 'gstin:', ws?.gstin);
  console.log('Has portal credentials:', ws?.hasPortalCredentials(), 'username:', ws?.gstPortalCredentials?.username);
  console.log('Has portal session cookies:', ws?.gstPortalSession?.cookies?.length || 0);

  const FinaggService = require('../src/services/finagg.service');
  const provider = FinaggService.getProvider();
  
  try {
    const sum = await provider.getGstr3bRetSum('06AHYPC8543R1ZC', '102026', {
      username: ws?.gstPortalCredentials?.username || ws?.gstin
    });
    console.log('Live Portal RETSUM Status:', sum?.data?.ret_status || sum?.ret_status);
    console.log('Live tx_pmt present:', Boolean(sum?.data?.tx_pmt || sum?.tx_pmt));
  } catch (err) {
    console.log('RETSUM check error:', err.message);
  }

  await mongoose.disconnect();
}

check().catch(e => { console.error(e); process.exit(1); });

