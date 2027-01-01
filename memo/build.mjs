// Standalone, offline build. Only the explicitly listed assets reach the package.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, writeFileSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {Script} from 'node:vm';

const here = import.meta.dirname;
const read = file => {
  const path=join(here,file);
  assert(lstatSync(path).isFile(), file);
  return readFileSync(path,'utf8').replaceAll('\r\n','\n');
};
const sha256 = text => createHash('sha256').update(text).digest('hex');
const manifest = read('src/package.json');
const {name,version,dsh}=JSON.parse(manifest);
assert.equal(name,'@dsh-local/view-e2ff5d59-9551-4521-add2-dac37b57e782');
assert.match(version,/^\d+\.\d+\.\d+$/);
assert.equal(dsh.bundle.patch,'./cordis.patch.yml');
const patch = read('src/cordis.patch.yml');
assert.deepEqual(JSON.parse(patch),[{insert:[{id:name+':memo',name}]}]);
const outputs = new Map([['package.json',manifest],['cordis.patch.yml',patch],['index.js',read('src/index.js')],['icon.svg',read('src/icon.svg')]]);
const dictionaries = {};
for (const language of ['zh','en']) {
  const file=`locale/${language}.json`;
  const {ui,meta}=JSON.parse(read('src/'+file));
  assert(meta.title && meta.description && ui.title);
  dictionaries[language]=ui;
  outputs.set(file,JSON.stringify({meta},null,2)+'\n');
}
assert.deepEqual(Object.keys(dictionaries.zh).sort(),Object.keys(dictionaries.en).sort());
const engine=read('vendor/pm.js');
const notice=read('vendor/NOTICE.txt');
assert.equal(sha256(engine),'df1b07c662dde55f96c6472a99bdb8279f2526dfbb7ed25b92be3ea51c5fee1d');
assert.equal(notice.match(/Permission is hereby granted/g)?.length,10);
const client=notice+read('src/client.ts')
  .replace(/\/\* INSERT (attachments|notes|editor|composer) \*\//g,(_,module)=>read(`src/${module}.ts`))
  .replaceAll('PACKAGE_ID',JSON.stringify(name))
  .replace('DICTIONARIES',()=>JSON.stringify(dictionaries))
  .replace('/* EDITOR_ENGINE */',()=>engine);
assert.doesNotMatch(client,/\/\* INSERT |\/\* EDITOR_ENGINE |\b(?:PACKAGE_ID|DICTIONARIES)\b/);
new Script(client);
outputs.set('client.js',client);
const stage=join(here,'stage');
for(const dir of [stage,join(stage,'locale')]) {
  mkdirSync(dir,{recursive:true});
  assert(lstatSync(dir).isDirectory());
}
for (const [file,data] of outputs) {
  assert.doesNotMatch(data,/(?:\b[a-z]:[\\/]|file:\/\/|\/Users\/|\/home\/|\.dsh[\\/]|data:[^,\s;]+;base64,|BEGIN .*PRIVATE KEY|Bearer [\w.\-]{10,})/i,file);
  const dest=join(stage,file);
  const existing=lstatSync(dest,{throwIfNoEntry:false});
  if(existing) assert(existing.isFile() && existing.nlink===1, file);
  writeFileSync(dest,data,{mode:0o644});
}
assert.deepEqual(readdirSync(stage,{recursive:true}).map(x=>x.replaceAll('\\','/')).sort(),['locale',...outputs.keys()].sort());
console.log(`Built ${name}@${version}, ${outputs.size} files, client ${sha256(client)}`);
