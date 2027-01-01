import {createHmac,timingSafeEqual} from 'node:crypto';
import {parseRequest,Catalog} from './catalog.mjs';
import {MetadataSeed} from './seed.mjs';
import {selectFile,TorBoxError} from './torbox.mjs';
import {parsedStream,filterAndSort,formatter,parseRelease} from './format.mjs';
import {HashDiscovery,parseReleaseName} from './discovery.mjs';
import {BoundedCache,memoizeParser} from './cache.mjs';
import {libraryCandidate,selectLibraryFile} from './library.mjs';
import {matchesReleaseEpisode,titleKeys} from './matching.mjs';

export function publicSources(index,{fetchImpl=fetch}={}){
  return {seed:new MetadataSeed(index,{fetchImpl}),discovery:new HashDiscovery(index,{fetchImpl})};
}

function bindResult(result,publicBase){
  return {...result,streams:result.streams.map(stream=>({...stream,url:publicBase+'/play/'+stream.url.split('/play/')[1]}))};
}

// Cached availability changes slowly, and playback rechecks TorBox before every redirect.
const RESULT_TTL_MS=10*60000;
// A partial answer (deadline hit) is cached briefly: the unfinished checks keep running
// and warm the availability cache, so reopening the list a moment later is complete.
const PARTIAL_TTL_MS=20000;
const LIBRARY_TTL_MS=5*60000;
const FILM_FALLBACK_BELOW=3;
// Answer once something cached is found and this much time has passed; slow sources
// and TorBox chunks still in flight finish in the background. With nothing found yet,
// keep waiting up to the hard limit rather than answer empty.
const SOFT_DEADLINE_MS=Number(process.env.TORBOX_DIRECT_SOFT_DEADLINE_MS)||2500;
const HARD_DEADLINE_MS=Number(process.env.TORBOX_DIRECT_HARD_DEADLINE_MS)||9000;
// Vercel's request context (what @vercel/functions' waitUntil uses); absent elsewhere,
// where background promises simply keep running.
const waitUntil=promise=>{try{globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(promise);}catch{}};
const delay=ms=>new Promise(resolve=>{const timer=setTimeout(resolve,Math.max(0,ms));timer.unref?.();});
// Check the most likely winners first, so a deadline cuts the least useful hashes.
const priority=row=>(row.mediaMatched?4:0)+(/2160p|\b4k\b|\buhd\b/i.test(row.title)?2:/1080p/i.test(row.title)?1:0);
const sharedParseRelease=memoizeParser(parseRelease,{maxEntries:40000,maxWeight:48*1024*1024});

export class DirectEngine {
  constructor({index,libraryIndex=index,titleFallback=libraryIndex===index,torbox,userData,signingKey,fetchImpl=fetch,tmdbKey,sources,onSearch,softDeadlineMs=SOFT_DEADLINE_MS,hardDeadlineMs=HARD_DEADLINE_MS}) {
    this.softDeadlineMs=softDeadlineMs;this.hardDeadlineMs=hardDeadlineMs;
    this.index=index;this.titleFallback=titleFallback;this.torbox=torbox;this.userData=userData;this.signingKey=signingKey;
    this.catalog=new Catalog(index,{fetchImpl,tmdbKey});
    this.seed=sources?.seed||new MetadataSeed(index,{fetchImpl});
    this.discovery=sources?.discovery||new HashDiscovery(index,{fetchImpl});
    this.cache=new BoundedCache({maxEntries:256,maxWeight:24*1024*1024});this.inflight=new Map();
    // Release-name parses are pure and account-independent, so every engine shares them.
    this.parseTitle=sharedParseRelease;
    this.parseCandidate=parseReleaseName;
    this.onSearch=onSearch;
  }
  sign(payload) {
    const data=Buffer.from(JSON.stringify(payload)).toString('base64url');
    return data+'.'+createHmac('sha256',this.signingKey).update(data).digest('base64url');
  }
  verify(token) {
    const [data,signature,...rest]=token.split('.');
    if(!data||!signature||rest.length) throw new TorBoxError('INVALID_LINK','Invalid playback link',403);
    const expected=createHmac('sha256',this.signingKey).update(data).digest();
    const actual=Buffer.from(signature,'base64url');
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected)) throw new TorBoxError('INVALID_LINK','Invalid playback link',403);
    let payload;
    try{payload=JSON.parse(Buffer.from(data,'base64url'));}catch{throw new TorBoxError('INVALID_LINK','Invalid playback link',403);}
    if(payload.exp<Date.now()) throw new TorBoxError('EXPIRED_LINK','Reopen the stream list for a fresh link',410);
    return payload;
  }
  async search(type,id,publicBase) {
    const request=await this.catalog.resolve(parseRequest(type,id));const key=request.key;
    const previous=this.cache.get(key);
    if(previous&&previous.libraryAt===this.libraryAt&&Date.now()-this.libraryAt<LIBRARY_TTL_MS){
      return bindResult({...previous.value,metrics:{...previous.value.metrics,totalMs:0,cache:'response'}},publicBase);
    }
    if(this.inflight.has(key))return bindResult(await this.inflight.get(key),publicBase);
    const pending=this._search(request,publicBase).then(({value,libraryAt})=>{
      const weight=value.streams.reduce((sum,stream)=>sum+512+2*((stream.url||'').length+(stream.name||'').length+(stream.description||'').length+(stream.behaviorHints.filename||'').length),512);
      this.cache.set(key,{value,libraryAt},{ttl:!value.streams.length?5000:value.metrics.partial?PARTIAL_TTL_MS:RESULT_TTL_MS,weight});
      return value;
    }).finally(()=>this.inflight.delete(key));
    this.inflight.set(key,pending);return bindResult(await pending,publicBase);
  }
  async _search(request,publicBase) {
    const start=performance.now();
    const meta=await this.catalog.metadata(request);
    request.anime||=meta.anime;
    const catalogMs=performance.now()-start;
    const state={seed:'pending',discovery:'pending'};let seedValue,seedError,discoveryValue;
    const seedPending=this.seed.candidates(request,meta).then(value=>{state.seed='fulfilled';seedValue=value;},error=>{state.seed='rejected';seedError=error;});
    const discoveryPending=this.discovery.candidates(request,meta).then(value=>{state.discovery='fulfilled';discoveryValue=value;},()=>{state.discovery='rejected';});
    const libraryPending=this.refreshLibrary().catch(()=>{});
    // Every candidate seen, and the hashes already sent to TorBox. Each source that
    // lands sends only its new hashes, so TorBox work overlaps with slower sources.
    const candidates=new Map(),ownedCandidates=new Map(),sent=new Set(),cached=new Map(),checks=[];
    let library,libraryAt;
    let indexMs=0,torboxStart,checkFailure,checkOk=0;
    const previousSeasons=Object.entries(meta.seasonEpisodes||{}).filter(([season])=>Number(season)<request.season);
    const absoluteEpisode=request.anime&&(request.season===1||previousSeasons.length===request.season-1)?previousSeasons.reduce((sum,[,count])=>sum+count,request.episode):undefined;
    const titles=titleKeys(meta);
    const firstWords=[...new Set([...titles].map(title=>title.split(' ',1)[0]))];
    const context={titles,firstWords,meta,request,absoluteEpisode};
    const passes=row=>request.season===undefined||ownedCandidates.has(row.hash)||matchesReleaseEpisode(this.parseCandidate(row.title),request);
    function* candidateRows(){
      yield* candidates.values();
      for(const row of ownedCandidates.values())if(!candidates.has(row.hash))yield row;
    }
    const collect=()=>{try{collectNow();}catch{}};
    const collectNow=()=>{
      const then=performance.now();
      const rows=this.index.search(request.key,meta.title,-1,{titleFallback:this.titleFallback});
      for(const row of rows){
        const prior=candidates.get(row.hash);
        // The index keeps the latest title for a hash; only the verified flag is sticky.
        candidates.set(row.hash,prior?{...row,mediaMatched:prior.mediaMatched||row.mediaMatched}:row);
      }
      const currentLibrary=Date.now()-this.libraryAt<LIBRARY_TTL_MS?this.library:undefined;
      if(library!==currentLibrary){
        library=currentLibrary;
        libraryAt=library?this.libraryAt:undefined;
        ownedCandidates.clear();
        for(const [hash,item] of library||[]){
          const match=libraryCandidate(item,context);
          if(!match)continue;
          // A public result can have checked this hash before the library refresh
          // cleared a stale miss. The TorBox client coalesces live lookups.
          if(match.file&&!cached.has(hash))sent.delete(hash);
          ownedCandidates.set(hash,{...match,hash,size:item.size,source:'torbox-library-files'});
        }
      }
      const batch=[];
      for(const row of candidateRows())if(!sent.has(row.hash)&&passes(row)){sent.add(row.hash);batch.push(row);}
      indexMs+=performance.now()-then;
      if(!batch.length)return;
      torboxStart??=performance.now();
      batch.sort((a,b)=>priority(b)-priority(a));
      checks.push(this.torbox.checkCached(batch.map(row=>row.hash),{allowWithoutFiles:true,onFound:(hash,item)=>cached.set(hash,item)})
        .then(found=>{for(const [hash,item] of found)cached.set(hash,item);checkOk++;},error=>{checkFailure=error;}));
    };
    collect();
    const sources=[seedPending,discoveryPending,libraryPending].map(pending=>pending.then(collect));
    const elapsed=()=>performance.now()-start;
    const rank=()=>{
      const rows=[...candidateRows()].filter(row=>sent.has(row.hash)&&passes(row));
      const matched=[];
      for(const row of rows){
        const item=cached.get(row.hash);if(!item)continue;
        const owned=library?.get(row.hash);
        const candidate=ownedCandidates.get(row.hash);
        const match=owned&&(candidate?.file?candidate:selectLibraryFile(item.files||[],owned.name,context));
        // An ID-verified release can be owned under a name no alias covers. Treat it
        // like any other verified release instead of hiding it.
        if(owned&&!match&&!row.mediaMatched)continue;
        if(match){
          const release={...row,title:match.title,libraryFileMatched:true};
          const stream=parsedStream(release,item,match.file,request,this.parseTitle);
          stream.library=true;
          matched.push(stream);
        }else{
          const file=selectFile(item.files||[],{...request,title:meta.title,aliases:meta.aliases,year:meta.year,folderName:row.title,absoluteEpisode,parse:this.parseTitle});
          if(!file)continue;
          const stream=parsedStream(row,item,file,request,this.parseTitle);
          stream.library=!!owned;
          matched.push(stream);
        }
      }
      // Deduplicate the actual selected file, preserving distinct remuxes/editions.
      const seen=new Set();
      const ranked=filterAndSort(matched,this.userData,meta,request).filter(stream=>{
        const key=`${stream.filename}:${stream.size}`;
        if(seen.has(key))return false;
        seen.add(key);
        return true;
      });
      return {rows,matched,ranked};
    };
    let completedRanking;
    const complete=(async()=>{
      await Promise.all(sources);
      await Promise.all(checks);
      if(discoveryValue?.knabenDeferred&&this.discovery.expandMovie){
        completedRanking=rank();
        if(completedRanking.ranked.length<FILM_FALLBACK_BELOW&&await this.discovery.expandMovie(request,meta).catch(()=>0)){
          const checked=checks.length;
          collect();
          await Promise.all(checks.slice(checked));
          completedRanking=rank();
        }
      }
      return 'complete';
    })();
    let outcome=await Promise.race([complete,delay(this.softDeadlineMs-elapsed()).then(()=>'soft')]);
    let snapshot=outcome==='soft'&&cached.size?rank():undefined;
    if(outcome==='soft'&&!snapshot?.ranked.length){
      outcome=await Promise.race([complete,delay(this.hardDeadlineMs-elapsed()).then(()=>'hard')]);
      snapshot=undefined;
    }
    const partial=outcome!=='complete';
    if(partial)waitUntil(complete);
    const torboxMs=torboxStart===undefined?0:performance.now()-torboxStart;
    const {rows,matched,ranked}=snapshot||(outcome==='complete'&&completedRanking)||rank();
    if(!rows.length&&state.seed==='rejected'&&state.discovery==='rejected')throw seedError;
    if(!cached.size&&checkFailure&&!checkOk&&!partial)throw checkFailure;
    const source=state.seed==='fulfilled'?seedValue.source:state.seed==='pending'?'pending':'existing-index';
    this.onSearch?.({request,metadata:meta,rows,cached,matched,ranked});
    const fmt=formatter(this.userData,meta);
    const streams=await Promise.all(ranked.map(async s=>{
      const rendered=await fmt.format(s);
      const token=this.sign({h:s._release.hash,f:s._file.id,n:s._file.short_name||s._file.name,s:s._file.size,exp:Date.now()+24*3600000});
      return {...rendered,url:publicBase+'/play/'+token,behaviorHints:{filename:s.filename,videoSize:s.size,folderSize:s.folderSize,service:'torbox',cached:true,notWebReady:!/^.*\.mp4$/i.test(s.filename)||/hevc|h\.?265|av1/i.test(s.parsedFile.encode||'')||s.parsedFile.visualTags.some(t=>/DV|HDR/.test(t)),bingeGroup:`torbox-direct|${s.parsedFile.resolution}|${s.parsedFile.quality}`}};
    }));
    return {libraryAt,value:{streams,metrics:{totalMs:Math.round(performance.now()-start),catalogMs:Math.round(catalogMs),indexMs:Math.round(indexMs),torboxMs:Math.round(torboxMs),cache:source,hashIndex:state.discovery==='fulfilled'?discoveryValue.source:state.discovery==='pending'?'pending':'unavailable',candidates:rows.length,cached:cached.size,matched:matched.length,returned:streams.length,...(partial?{partial:outcome}:{})}}};
  }
  async refreshLibrary() {
    // This snapshot belongs to the engine's account and is replaced on refresh.
    if(this.libraryAt&&Date.now()-this.libraryAt<LIBRARY_TTL_MS)return;
    if(this.libraryPending)return this.libraryPending;
    this.libraryPending=this.torbox.listOwned({fresh:true}).then(items=>{
      this.library=new Map(items.filter(item=>/^[a-f0-9]{40}$/i.test(item?.hash||'')).map(item=>[item.hash.toLowerCase(),item]));
      this.libraryAt=Date.now();
    }).finally(()=>this.libraryPending=null);
    return this.libraryPending;
  }
  async playback(token) {
    const p=this.verify(token);
    return this.torbox.playback(p.h,{id:p.f,short_name:p.n,size:p.s});
  }
}
