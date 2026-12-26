// Verify the current Desktop's actual preset rows, not a pinned release number.
// Both generations use the same bundle patch. Never replace a declaration config.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, flag] = process.argv.slice(2);
if (!root || (flag !== undefined && flag !== '--check')) throw new Error('Usage: build-compaction.mjs <DSH root> [--check]');
const require = createRequire(join(resolve(root), 'package.json'));
const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')));
const load = path => boot.loadOverlayPatches('dsh', path);
const path = id => join(resolve(root), 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets', `${id}.patch.yml`);
const ids = ['standard', 'ptc', 'cordis', 'minimal'];
const base = ids.flatMap(id => load(path(id)));
const include = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis-plugin-include')));
const parse = include.parseEntryYaml ?? (text => require('js-yaml').load(text, { schema: include.entryListSchema }));
const patch = parse(await readFile(new URL('./cordis.patch.yml', import.meta.url), 'utf8'));
const originals = boot.composeEntries([base]);
const stable = parse(await readFile(new URL('./compaction/cordis.patch.yml', import.meta.url), 'utf8'));
const enhanced = boot.composeEntries([base, patch, stable]);
assert.deepEqual(enhanced.filter(row => row.id.startsWith('preset-')), originals);
assert.equal(enhanced.filter(row => row.name === '@local/dsh-harness-compaction').length, 1);
assert.ok(!boot.composeEntries([patch]).some(row => /compaction|preset-overlay/.test(row.name)));
for (const id of ids) {
  const entry = originals.find(row => row.id === `preset-${id}`);
  assert.equal(entry.name, '@deepseek-ai/dsh-agent-preset');
  assert.equal(entry.config.id, id);
  const group = entry.config.plugins.find(row => row.id === 'compaction');
  assert.equal(group.name, 'cordis:group');
  assert.equal(group.group, true);
  assert.equal(group.isolate.compaction, true);
  assert.equal(group.config.find(row => row.id === 'compaction-basic').name, '@deepseek-ai/dsh-compaction-basic');
  const goals = entry.config.plugins.filter(row => row.id === 'tool-goal');
  assert.equal(goals.length, id === 'minimal' ? 0 : 1);
  for (const goal of goals) assert.equal(goal.name, '@deepseek-ai/dsh-tool-goal');
}
console.log(`Verified ${ids.length} unmodified declarations on DSH ${boot.getDshRuntimeVersion()}`);
