const fs = require('fs');
const path = require('path');

const userDir = 'C:/Users/vk859/.gemini/antigravity/brain/f5188733-4787-48e8-8a88-4e75453f0c26/.user_uploaded';
const targetDir = path.join(__dirname, '../src/schemas');

const mapping = {
  'media_1795191533525_8d02187f.json': 'gstr3b.validate.request.schema.json',
  'media_1795191533528_140ae783.json': 'gstr3b.validate.response.schema.json',
  'media_1795191533528_51479920.json': 'gstr3b.liabilityBreakup.request.schema.json',
  'media_1795191533528_ed56296e.json': 'gstr3b.liabilityBreakup.response.schema.json',
  'media_1795191533525_f0c0e76e.json': 'gstr3b.openingBalance.request.schema.json',
  'media_1795191533528_92cb78a9.json': 'gstr3b.openingBalance.response.schema.json',
  'media_1795191533528_57e0328d.json': 'gstr3b.recomputeInterest.request.schema.json',
  'media_1795191533536_4c6cc276.json': 'gstr3b.recomputeInterest.response.schema.json',
  'media_1795191533537_aaf622b6.json': 'gstr3b.retInt.response.schema.json',
  'media_1795191533536_bb257808.json': 'gstr3b.getOpeningBalance.response.schema.json',
  'media_1795191533528_4ece98d9.json': 'gstr3b.itcReversalBalance.response.schema.json',
  'media_1795191533832_857ad1a2.json': 'gstr3b.autoliab.schema.json'
};

console.log('Syncing GSTR-3B official schemas into Backend/src/schemas...');

for (const [sourceFile, targetFile] of Object.entries(mapping)) {
  const src = path.join(userDir, sourceFile);
  const dest = path.join(targetDir, targetFile);

  if (!fs.existsSync(src)) {
    console.error(`Source not found: ${src}`);
    process.exit(1);
  }

  const raw = fs.readFileSync(src, 'utf8');
  // Validate JSON
  const parsed = JSON.parse(raw);
  fs.writeFileSync(dest, JSON.stringify(parsed, null, 2), 'utf8');
  console.log(`✓ Synchronized ${targetFile} (${raw.length} bytes, title: ${parsed.title || '(none)'})`);
}

console.log('All schemas synced successfully!');

