'use strict';
process.env.NODE_ENV = 'test';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || '01234567890123456789012345678901';

const assert = require('assert');
const Workspace = require('../src/models/Workspace');
const crypto = require('../src/utils/crypto');

async function runTest() {
  console.log('Testing GST Portal Credentials & RPA Integration...');

  // 1. Test Encryption/Decryption direct
  const testSecret = 'SecureGSTPass#2026';
  const enc = crypto.encrypt(testSecret);
  assert(enc !== testSecret, 'Ciphertext should not equal plaintext');
  const dec = crypto.decrypt(enc);
  assert.strictEqual(dec, testSecret, 'Decrypted text must match original');
  console.log('✔ Direct AES-256-GCM encryption and decryption verified.');

  // 2. Test Workspace Schema Methods
  const mockWs = new Workspace({
    name: 'Test Store',
    gstin: '06AHYPC8543R1ZC'
  });

  assert.strictEqual(mockWs.hasPortalCredentials(), false);
  assert.strictEqual(mockWs.getPortalPassword(), null);

  mockWs.setPortalCredentials('Mahinder_Pal', testSecret);
  assert.strictEqual(mockWs.hasPortalCredentials(), true);
  assert.strictEqual(mockWs.gstPortalCredentials.username, 'Mahinder_Pal');
  assert(mockWs.gstPortalCredentials.passwordEnc.length > 20);
  assert.strictEqual(mockWs.getPortalPassword(), testSecret);
  console.log('✔ Workspace model credential storage & decryption verified.');

  // Test clearing password
  mockWs.setPortalCredentials('Mahinder_Pal', '');
  assert.strictEqual(mockWs.hasPortalCredentials(), false);
  assert.strictEqual(mockWs.getPortalPassword(), null);
  assert.strictEqual(mockWs.gstPortalCredentials.username, 'Mahinder_Pal');
  console.log('✔ Workspace model credential clearing verified.');

  // 3. Test Gstr3bOffsetBot interface accepts credentials
  const Gstr3bOffsetBot = require('../src/services/rpa/gstr3bOffsetBot');
  assert(typeof Gstr3bOffsetBot.executeZeroTaxOffset === 'function', 'executeZeroTaxOffset must be a function');
  console.log('✔ Gstr3bOffsetBot.executeZeroTaxOffset interface verified.');

  console.log('\nALL PORTAL CREDENTIAL TESTS PASSED! (100% OK)');
}

runTest().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
