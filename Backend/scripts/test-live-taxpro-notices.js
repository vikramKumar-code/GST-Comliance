'use strict';

/**
 * Live TaxPro Notice, Rule 86A ITC Block & Ledger API Probe Script
 * Usage:
 *   node scripts/test-live-taxpro-notices.js --gstin=27XXXXX --username=xxx --token=xxx --period=102026 --fr-dt=01-10-2026 --to-dt=27-11-2026
 */

require('dotenv').config();
const NoticeService = require('../src/services/notice.service');
const FinaggService = require('../src/services/finagg.service');

function parseArgs(argv) {
  const out = {};
  for (const arg of argv.slice(2)) {
    const match = arg.match(/^--([^=]+)=(.*)$/);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const gstin = (args.gstin || process.env.LIVE_GSTIN || '').trim().toUpperCase();
  const username = (args.username || process.env.LIVE_USERNAME || '').trim();
  const token = (args.token || process.env.LIVE_GST_TOKEN || '').trim();
  const period = (args.period || process.env.LIVE_PERIOD || '').trim();
  const frDt = (args['fr-dt'] || process.env.LIVE_FR_DT || '').trim() || undefined;
  const toDt = (args['to-dt'] || process.env.LIVE_TO_DT || '').trim() || undefined;

  if (!gstin || !token) {
    console.error(
      'Missing --gstin or --token (or LIVE_GSTIN / LIVE_GST_TOKEN env vars).\n' +
      'Example:\n' +
      '  node scripts/test-live-taxpro-notices.js --gstin=27AAAAA0000A1Z5 --username=PORTAL_USER --token=AUTH_TOKEN --period=102026'
    );
    process.exit(1);
  }

  console.log(`Provider: ${FinaggService.getProviderNameSafe()} | GSTIN: ${gstin} | Period: ${period || 'auto'}`);
  const result = await NoticeService.runLiveRiskCheck(null, gstin, period, {
    gstin,
    username,
    token,
    gstToken: token,
    fr_dt: frDt,
    to_dt: toDt
  });

  console.log('\n=== Live TaxPro Notice & Risk API Probes ===');
  for (const probe of result.probes) {
    console.log(`[${probe.ok ? 'PASS' : 'WARN'}] ${probe.name}`);
    if (!probe.ok) {
      console.log(`       -> ${probe.error}`);
    }
  }
  console.log('\nLive Simulation:', result.liveSimulation);
  console.log(`Rule 86A ITC Block Entries: ${result.itcBlockTransactions.length}`);
}

main().catch((err) => {
  console.error('Live test failed:', err.message);
  process.exit(1);
});

