// test-verify.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const manifestPath = path.join(__dirname, 'extension', 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

console.log('Validating Manifest V3:');
console.log('  Name:', manifest.name);
console.log('  Version:', manifest.version);
console.log('  Manifest Version:', manifest.manifest_version);

const filesToCheck = [
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  ...manifest.content_scripts.flatMap(c => c.js),
  ...Object.values(manifest.icons),
  'offscreen/offscreen.js',
  'lib/mux.min.js'
];

let allGood = true;
for (const f of filesToCheck) {
  const full = path.join(__dirname, 'extension', f);
  if (!fs.existsSync(full)) {
    console.error('  ❌ Missing referenced file:', full);
    allGood = false;
  } else {
    console.log('  ✓ Verified:', f);
  }
}

// Check offscreen HTML (not referenced directly by manifest, only by chrome.offscreen.createDocument)
const offscreenHtml = path.join(__dirname, 'extension', 'offscreen', 'offscreen.html');
if (!fs.existsSync(offscreenHtml)) {
  console.error('  ❌ Missing offscreen HTML:', offscreenHtml);
  allGood = false;
} else {
  console.log('  ✓ Verified: offscreen/offscreen.html');
}

// Parse every extension JS file: catches syntax errors that `node --check` catches,
// without executing any extension code.
const jsFiles = filesToCheck.filter((f) => f.endsWith('.js'));
for (const f of jsFiles) {
  const full = path.join(__dirname, 'extension', f);
  try {
    new vm.Script(fs.readFileSync(full, 'utf8'), { filename: full });
    console.log('  ✓ Syntax:', f);
  } catch (err) {
    console.error('  ❌ Syntax error:', f, err.message);
    allGood = false;
  }
}

if (!allGood) {
  process.exit(1);
} else {
  console.log('\n🎉 ALL INTEGRITY CHECKS PASSED! Chrome extension is ready to load.');
}
