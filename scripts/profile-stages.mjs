// Real discovery + real TorBox (read-only check), timing each CPU stage of a search.
// Usage: node scripts/profile-stages.mjs <key file> movie/tt1375666 ...
import {readFileSync} from 'node:fs';
import {ReleaseIndex} from '../src/index.mjs';
import {DirectEngine,publicSources} from '../src/engine.mjs';
import {TorBox} from '../src/torbox.mjs';
import * as format from '../src/format.mjs';
const key=readFileSync(process.argv[2],'utf8').trim();
const prefs=JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url)));
for(const target of process.argv.slice(3)){
  const [type,id]=target.split('/');
  const index=new ReleaseIndex();let snapshot;
  const engine=new DirectEngine({index,libraryIndex:new ReleaseIndex(),torbox:new TorBox({apiKey:key}),userData:prefs,signingKey:'k',sources:publicSources(index),onSearch:x=>snapshot=x});
  const s=performance.now();const r=await engine.search(type,id,'https://x');const total=performance.now()-s;
  // Re-run the CPU stages on the same data with cold parse caches to time each one.
  const {request,metadata,rows,cached}=snapshot;
  let t=performance.now();const matched=[];
  const {selectFile}=await import('../src/torbox.mjs');
  for(const release of rows){const item=cached.get(release.hash);if(!item)continue;const file=selectFile(item.files,{...request,title:metadata.title,folderName:release.title});if(!file)continue;matched.push(format.parsedStream(release,item,file,request));}
  const matchMs=performance.now()-t;t=performance.now();
  const ranked=format.filterAndSort(matched,prefs,metadata,request);const sortMs=performance.now()-t;t=performance.now();
  const fmt=format.formatter(prefs,metadata);await Promise.all(ranked.map(x=>fmt.format(x)));const formatMs=performance.now()-t;
  console.log(target,{totalMs:Math.round(total),...r.metrics,rerun:{matchMs:Math.round(matchMs),sortMs:Math.round(sortMs),formatMs:Math.round(formatMs),ranked:ranked.length}});
  index.close();
}
