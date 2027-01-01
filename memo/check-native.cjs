// Run with the installed DSH runtime (ASAR-aware on Desktop). No profile writes.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
const boot = req('@deepseek-ai/dsh-app-boot');
const dir = path.join(__dirname, 'stage');
const pkg = require('./stage/package.json');
assert.equal(boot.evaluatePluginCompatibility(pkg), undefined);
boot.assertBundlePlatform(pkg.dsh.bundle.platforms, process.platform);
const paths = boot.bundlePatchPaths(dir, pkg.dsh.bundle);
assert.deepEqual(paths, [path.join(dir, 'cordis.patch.yml')]);
const entries = boot.composeEntries(paths.map(file => JSON.parse(fs.readFileSync(file, 'utf8'))), assert.fail);
assert.equal(entries.length, 1);
assert.equal(entries[0].id, pkg.name + ':memo');
assert.equal(entries[0].name, pkg.name);
for (const dep of pkg.dsh.client.inject) req.resolve(dep + '/client');
console.log(`PASS DSH ${boot.getDshRuntimeVersion()}: platform, requirements, four client providers, one patch row`);
