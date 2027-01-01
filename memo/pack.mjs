import './build.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {create,list} from 'tar';

const cwd=import.meta.dirname;
const stage=join(cwd,'stage');
const dist=join(cwd,'dist');
const files=['client.js','cordis.patch.yml','icon.svg','index.js','locale/en.json','locale/zh.json','package.json'];
const {version}=JSON.parse(readFileSync(join(stage,'package.json')));
const asset=`dsh-session-memo-${version}.tgz`;
execFileSync(process.execPath,['--test','checks/composer.mjs','checks/memo.mjs'],{cwd,windowsHide:true,stdio:'inherit'});
async function archive(){
  const parts=[];
  for await(const part of create({cwd:stage,portable:true,noMtime:true,prefix:'package',gzip:{level:9}},files))parts.push(part);
  return Buffer.concat(parts);
}
const bytes=await archive();
assert(bytes.equals(await archive()),'non-reproducible package');
const seen=new Set();
const parser=list({strict:true,onReadEntry(entry){
  assert.equal(entry.type,'File');
  const file=entry.path.slice('package/'.length);
  assert(entry.path.startsWith('package/')&&files.includes(file)&&!seen.has(file),entry.path);
  const content=[];
  entry.on('data',chunk=>content.push(chunk));
  entry.on('end',()=>{
    assert(Buffer.concat(content).equals(readFileSync(join(stage,file))),file);
    seen.add(file);
  });
}});
await new Promise((resolve,reject)=>{parser.on('end',resolve).on('error',reject);parser.end(bytes)});
assert.equal(seen.size,files.length);
const sha256=createHash('sha256').update(bytes).digest('hex');
mkdirSync(dist,{recursive:true});
assert(lstatSync(dist).isDirectory());
for(const [file,content] of [[asset,bytes],[asset+'.sha256',Buffer.from(`${sha256}  ${asset}\n`)]]){
  const target=join(dist,file);
  if(existsSync(target))assert(lstatSync(target).isFile()&&readFileSync(target).equals(content),`Different release exists: ${file}`);
  else writeFileSync(target,content,{flag:'wx'});
}
console.log(JSON.stringify({asset,sha256,bytes:bytes.length,files:seen.size}));
