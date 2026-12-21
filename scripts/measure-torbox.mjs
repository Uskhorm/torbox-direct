// Times TorBox's cache check on real candidate lists: one big request (the old way)
// versus 250-hash chunks six at a time (the new way). Read-only: checkcached only.
// Usage: node scripts/measure-torbox.mjs <file containing a TorBox API key>
import {readFileSync} from 'node:fs';
import {ReleaseIndex} from '../src/index.mjs';
import {publicSources} from '../src/engine.mjs';
import {Catalog,parseRequest} from '../src/catalog.mjs';
const key=readFileSync(process.argv[2],'utf8').trim();
const check=async(hashes,listFiles)=>{
  const s=performance.now();
  const r=await fetch(`https://api.torbox.app/v1/api/torrents/checkcached?format=object&list_files=${listFiles}`,{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({hashes}),signal:AbortSignal.timeout(60000)});
  const body=await r.text();const data=JSON.parse(body);
  if(!data.success)throw new Error('TorBox: '+data.error);
  return {ms:performance.now()-s,kb:body.length/1024,found:Object.keys(data.data||{}).length};
};
const chunked=async(hashes,listFiles,size=250,conc=6)=>{
  const s=performance.now(),chunks=[];for(let i=0;i<hashes.length;i+=size)chunks.push(hashes.slice(i,i+size));
  let next=0,found=0,first;const worker=async()=>{while(next<chunks.length){const r=await check(chunks[next++],listFiles);found+=r.found;first??=performance.now()-s;}};
  await Promise.all(Array.from({length:Math.min(conc,chunks.length)},worker));
  return {ms:performance.now()-s,firstChunkMs:first,found};
};
for(const [type,id] of [['movie','tt1375666'],['series','tt0903747:1:1'],['movie','tt15398776']]){
  const index=new ReleaseIndex(),request=parseRequest(type,id),catalog=new Catalog(index),meta=await catalog.metadata(request),{seed,discovery}=publicSources(index);
  await Promise.allSettled([seed.candidates(request,meta),discovery.candidates(request,meta)]);
  const hashes=index.search(request.key,meta.title,-1).map(r=>r.hash);
  const fmt=x=>Object.fromEntries(Object.entries(x).map(([k,v])=>[k,typeof v==='number'?Math.round(v):v]));
  console.log(`\n${meta.title} (${id}): ${hashes.length} candidate hashes`);
  console.log(' old: one request, file lists     ',fmt(await check(hashes,true)));
  console.log(' new: 250x6 parallel, file lists  ',fmt(await chunked(hashes,true)));
  console.log(' new: 250x6 parallel, no file list',fmt(await chunked(hashes,false)));
  index.close();
}
