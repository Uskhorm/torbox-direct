// Live discovery + simulated TorBox: shows where a search spends its time.
// Usage: node scripts/profile-live.mjs movie tt1375666   |   series tt0903747:1:1
import {readFileSync} from 'node:fs';
import {ReleaseIndex} from '../src/index.mjs';
import {DirectEngine,publicSources} from '../src/engine.mjs';
import {TorBox} from '../src/torbox.mjs';
const [type='movie',id='tt1375666']=process.argv.slice(2);
const timings=[];
const realFetch=globalThis.fetch;
const fetchImpl=async(url,options={})=>{
  const u=new URL(url),s=performance.now();
  if(u.hostname==='api.torbox.app'){
    if(u.pathname.endsWith('/mylist'))return new Response(JSON.stringify({success:true,data:[]}));
    const hashes=JSON.parse(options.body).hashes,list=u.searchParams.get('list_files')==='true';
    await new Promise(r=>setTimeout(r,300));
    const data=Object.fromEntries(hashes.filter((_,i)=>i%4===0).map(h=>[h,{hash:h,size:1e10,files:list?Array.from({length:type==='movie'?2:10},(_,e)=>({id:e,name:`Some.Show.S01E${String(e+1).padStart(2,'0')}.2160p.WEB-DL.DDP5.1.DV.HDR.H.265-GRP.mkv`,short_name:`Some.Show.S01E${String(e+1).padStart(2,'0')}.2160p.WEB-DL.DDP5.1.DV.HDR.H.265-GRP.mkv`,size:5e9+e})):undefined}]));
    timings.push({host:'torbox(sim)',ms:Math.round(performance.now()-s),hashes:hashes.length});
    return new Response(JSON.stringify({success:true,data}));
  }
  const r=await realFetch(url,options);
  timings.push({host:u.hostname+u.pathname.slice(0,20),ms:Math.round(performance.now()-s)});
  return r;
};
const index=new ReleaseIndex();
const engine=new DirectEngine({index,libraryIndex:new ReleaseIndex(),torbox:new TorBox({apiKey:'sim',fetchImpl}),userData:JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url))),signingKey:'k',sources:publicSources(index,{fetchImpl}),fetchImpl});
for(const run of ['cold','repeat']){
  const s=performance.now();const r=await engine.search(type,id,'https://x');
  console.log(run,Math.round(performance.now()-s)+'ms',JSON.stringify(r.metrics));
  engine.cache=new (engine.cache.constructor)({maxEntries:1,maxWeight:1});
}
console.log(timings.sort((a,b)=>b.ms-a.ms).slice(0,12));
