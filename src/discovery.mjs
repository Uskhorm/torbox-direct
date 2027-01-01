import {parseTorrentTitle} from '@viren070/parse-torrent-title';
import {BoundedCache,memoizeParser} from './cache.mjs';
import {matchesReleaseEpisode,matchesYear,searchTitle,titleKey,titleKeys,uniqueReleases} from './matching.mjs';
// Public index listings are shared by all accounts and every episode of a show.
const torzListings=new BoundedCache({maxEntries:512,maxWeight:48*1024*1024});
const torzPending=new Map();
const TORZ_TTL_MS=30*60000;
// One parse cache for every release-name check: discovery's title match and the
// engine's season filter see the same names, so each is parsed once per instance.
// Sized for a full Torz show listing; a smaller cache churned and re-parsed every search.
export const parseReleaseName=memoizeParser(parseTorrentTitle,{maxEntries:60000,maxWeight:48*1024*1024});
const KNABEN_FALLBACK_BELOW=40;
export function matchesTitle(raw,metadata,request,titles=titleKeys(metadata)){
  const parsed=parseReleaseName(raw);
  if(!titles.has(titleKey(parsed.title))||!matchesYear(parsed.year,metadata,request))return false;
  if(request.season!==undefined&&parsed.seasons?.length&&!parsed.seasons.includes(request.season))return false;
  return true;
}

// Independent raw hash database. Never sends account credentials or resolves video.
export class HashDiscovery {
  constructor(index,{fetchImpl=fetch}={}){this.index=index;this.fetch=fetchImpl;this.inflight=new Map();}
  async candidates(request,metadata){
    const key='hash-index:v7:'+request.key;
    const cached=this.index.getMetadata(key);
    if(cached&&Date.now()-cached.cachedAt<(cached.count?3600000:60000))return {count:cached.count,knabenDeferred:cached.knabenDeferred,source:'hash-index-cache'};
    if(this.inflight.has(key))return this.inflight.get(key);
    const task=this.load(request,metadata,key).finally(()=>this.inflight.delete(key));this.inflight.set(key,task);return task;
  }
  knaben(request,metadata,titles=titleKeys(metadata)){
    const episode=`S${String(request.season).padStart(2,'0')}E${String(request.episode).padStart(2,'0')}`;
    const alternativeTitles=[searchTitle(metadata.title),...(metadata.aliases||[]).slice(0,2)];
    const queries=new Set([metadata.title,...(request.type==='movie'?[`${metadata.title} IMAX`,`${metadata.title} 2160p`]:[`${metadata.title} ${episode}`]),
      ...alternativeTitles.filter(title=>title&&title!==metadata.title).map(title=>request.type==='movie'?title:`${title} ${episode}`)]);
    return Promise.allSettled([...queries].map(async query=>{
      const url=new URL('https://api.knaben.org/v2/search');
      for(const [name,value] of Object.entries({q:query,c:request.type==='movie'?'3000000':'2000000,6000000',s:'300',o:'seeders',dead:''}))url.searchParams.set(name,value);
      const response=await this.fetch(url,{signal:AbortSignal.timeout(6500),redirect:'error'});
      if(!response.ok)throw new Error('Hash index unavailable');
      const data=await response.json();if(!Array.isArray(data.hits))throw new Error('Invalid hash index response');
      return data.hits.filter(row=>/^[a-f0-9]{40}$/i.test(row.hash||'')&&row.title&&matchesTitle(row.title,metadata,request,titles)).map(row=>({hash:row.hash.toLowerCase(),title:row.title,size:Number(row.bytes)||0,media:[request.key],mediaTrusted:false}));
    }));
  }
  async expandMovie(request,metadata){
    const key=`film-fallback:v1:${request.key}`;
    const cached=this.index.getMetadata(key);
    if(cached&&Date.now()-cached.cachedAt<(cached.count?3600000:60000))return cached.count;
    if(this.inflight.has(key))return this.inflight.get(key);
    const task=this.knaben(request,metadata).then(responses=>{
      const known=new Set(this.index.search(request.key,metadata.title,-1,{titleFallback:false}).map(row=>row.hash));
      const rows=uniqueReleases(responses.filter(response=>response.status==='fulfilled').flatMap(response=>response.value));
      this.index.import(rows.filter(row=>!known.has(row.hash)),'independent-hash-indexes');
      this.index.setMetadata(key,{count:rows.length});
      return rows.length;
    }).finally(()=>this.inflight.delete(key));
    this.inflight.set(key,task);
    return task;
  }
  async load(request,metadata,key){
    const titles=titleKeys(metadata);
    const torz=(async()=>{
      const rows=[];
      // This is the public raw metadata index, not its Stremio addon or store API.
      // No credentials, playback URLs, or debrid resolution go through this host.
      {
        const url=new URL('https://stremthru.13377001.xyz/v0/torznab/api');
        // The upstream API explicitly skips slicing when limit=0. Fetch the
        // complete ID result once; fixed page caps hid high-quality releases.
        // A show-level query also finds complete packs missing episode mappings.
        const params={t:request.type==='movie'?'movie':'tvsearch',imdbid:metadata.imdb.slice(2),o:'json',limit:'0'};
        for(const [name,value] of Object.entries(params))url.searchParams.set(name,value);
        // The show-level result is identical for every episode: fetch and slim it once.
        const listingKey=`${params.t}:${params.imdbid}`;
        let listing=torzListings.get(listingKey);
        if(!listing){
          listing=torzPending.get(listingKey)||(async()=>{
            const response=await this.fetch(url,{signal:AbortSignal.timeout(6500),redirect:'error'});
            if(!response.ok)throw new Error('Metadata index unavailable');
            const data=await response.json(),items=data.channel?.items;
            if(!Array.isArray(items))throw new Error('Invalid metadata index response');
            const slim=items.map(item=>{
              const attrs=Object.fromEntries((item.attr||[]).map(x=>[x['@attributes']?.name,x['@attributes']?.value]));
              return {hash:attrs.infohash||item.guid,title:item.title,imdb:attrs.imdb,size:attrs.size};
            });
            torzListings.set(listingKey,slim,{ttl:TORZ_TTL_MS,weight:256+slim.reduce((sum,x)=>sum+160+2*String(x.title||'').length,0)});
            return slim;
          })().finally(()=>torzPending.delete(listingKey));
          torzPending.set(listingKey,listing);
          listing=await listing;
        }
        for(const item of listing){
          const hash=item.hash;
          const id=String(item.imdb||'').replace(/^tt/,'');
          const attrs={size:item.size};
          if(!/^[a-f0-9]{40}$/i.test(hash||'')||!item.title)continue;
          const trusted=id===metadata.imdb.slice(2);
          if(id&&!trusted||!trusted&&!matchesTitle(item.title,metadata,request,titles))continue;
          rows.push({hash:hash.toLowerCase(),title:item.title,size:Number(attrs.size)||0,media:[request.key],mediaTrusted:trusted});
        }
      }
      return rows;
    })();
    // Use Knaben immediately on a thin Torz listing. For a thick film listing,
    // let the engine check whether it actually produced enough playable files.
    const torzResult=await Promise.allSettled([torz]);
    const torzHashes=new Set();
    if(torzResult[0].status==='fulfilled'){
      for(const row of torzResult[0].value){
        if(request.season===undefined||matchesReleaseEpisode(parseReleaseName(row.title),request))torzHashes.add(row.hash);
        if(torzHashes.size>=KNABEN_FALLBACK_BELOW)break;
      }
    }
    const thin=torzHashes.size<KNABEN_FALLBACK_BELOW;
    const responses=thin?[...torzResult,...await this.knaben(request,metadata,titles)]:torzResult;
    const rows=uniqueReleases(responses.filter(x=>x.status==='fulfilled').flatMap(x=>x.value));
    if(responses.every(x=>x.status==='rejected'))throw Object.assign(new Error('Independent hash index unavailable'),{code:'HASH_INDEX_UNAVAILABLE',status:503});
    const knabenDeferred=!thin&&request.type==='movie';
    this.index.import(rows,'independent-hash-indexes');this.index.setMetadata(key,{count:rows.length,knabenDeferred});
    return {count:rows.length,knabenDeferred,source:'hash-index'};
  }
}
