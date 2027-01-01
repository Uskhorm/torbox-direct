import {parseTorrentTitle} from '@viren070/parse-torrent-title';
import {BoundedCache} from './cache.mjs';
import {titleKey,titleKeys} from './matching.mjs';
const HASH = /^[a-f0-9]{40}$/i;
// A torrent's file list never changes, so it is shared across accounts and kept for
// a day. Availability is still asked of TorBox on every uncached search; only the
// (often multi-megabyte) file listings are skipped for torrents seen before.
const torrentFiles=new BoundedCache({maxEntries:20000,maxWeight:64*1024*1024});
const FILE_LIST_TTL_MS=24*3600000;
// Playback always rechecks availability, so search-time answers can be reused across
// episodes of the same show: season packs are the bulk of every episode's candidates.
const AVAILABLE_TTL_MS=15*60000,UNAVAILABLE_TTL_MS=10*60000;
const NO_FILE_LIST_TTL_MS=8000;
// Small chunks run in parallel: one multi-thousand-hash request with file lists is
// TorBox's slowest path. Six in flight stays well inside its 300 requests/minute.
const CHECK_BATCH=250,CHECK_CONCURRENCY=6;
const fileListWeight=item=>512+(item.files||[]).reduce((sum,file)=>sum+256+2*((file.name||'').length+(file.short_name||'').length),0);

export class TorBoxError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class TorBox {
  constructor({ apiKey, fetchImpl = fetch, baseUrl = 'https://api.torbox.app/v1/api' }) {
    if (!apiKey) throw new Error('A TorBox API key is required');
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.baseUrl = baseUrl;
    this.owned = null;
    this.ownedAt = 0;
    this.inflight = new Map();
    this.availability=new BoundedCache({maxEntries:8192,maxWeight:12*1024*1024});
    this.negativeAvailability=new BoundedCache({maxEntries:65536,maxWeight:4*1024*1024});
    this.availabilityPending=new Map();
  }

  async request(path, { method = 'GET', body, query = {}, timeoutMs = 30000 } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    let response;
    try {
      response = await this.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${this.apiKey}`, 'User-Agent': 'TorBoxDirect/0.4', ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new TorBoxError('TORBOX_UNREACHABLE', 'TorBox could not be reached');
    }
    let data;
    try { data = await response.json(); } catch {
      throw new TorBoxError('TORBOX_INVALID_RESPONSE', 'TorBox returned a non-JSON response');
    }
    if (!response.ok || data.success !== true) {
      const code = typeof data.error === 'string' && /^[A-Z0-9_]+$/.test(data.error) ? data.error : 'TORBOX_ERROR';
      throw new TorBoxError(code, `TorBox rejected the request (${code})`, response.status === 429 ? 429 : 502);
    }
    return data.data;
  }

  async account() { return this.request('/user/me', { query: { settings: false } }); }

  // onFound(hash,item) fires as each chunk answers, so a caller can use early results
  // while slower chunks are still in flight. The returned map is the complete answer.
  async checkCached(hashes,{fresh=false,onFound,allowWithoutFiles=false}={}) {
    hashes = [...new Set(hashes.map(h => String(h).toLowerCase()))];
    if (hashes.some(h => !HASH.test(h))) throw new TorBoxError('BAD_HASH', 'Invalid torrent hash', 400);
    const found=new Map(),missing=[],waiting=[];
    const report=(hash,item)=>{
      if(item&&(allowWithoutFiles||item.files?.length)){found.set(hash,item);onFound?.(hash,item);}
    };
    for(const hash of hashes){
      const hit=fresh?undefined:this.availability.get(hash)??this.negativeAvailability.get(hash);
      if(hit!==undefined){report(hash,hit);continue;}
      const pending=fresh?undefined:this.availabilityPending.get(hash);
      if(pending)waiting.push({hash,pending});else missing.push(hash);
    }
    if(missing.length){
      const deferred=new Map(missing.map(hash=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return [hash,{promise,resolve,reject}];}));
      for(const [hash,{promise}] of deferred){
        if(!fresh){
          this.availabilityPending.set(hash,promise);
          const clear=()=>{if(this.availabilityPending.get(hash)===promise)this.availabilityPending.delete(hash);};
          promise.then(clear,clear);
        }
        waiting.push({hash,pending:promise});
      }
      this._requestCached(missing,(chunk,result)=>{
        for(const hash of chunk){
          const item=result.get(hash)||null;
          if(item){this.availability.set(hash,item,{ttl:item.files?.length?AVAILABLE_TTL_MS:NO_FILE_LIST_TTL_MS,weight:fileListWeight(item)});this.negativeAvailability.delete(hash);}
          else{this.availability.delete(hash);this.negativeAvailability.set(hash,null,{ttl:UNAVAILABLE_TTL_MS,weight:64});}
          deferred.get(hash).resolve(item);
        }
      }).then(failure=>failure||new TorBoxError('TORBOX_ERROR','TorBox did not answer for every hash'),error=>error)
        // Settling twice is a no-op, so this only rejects hashes whose chunk failed.
        .then(error=>{for(const {reject} of deferred.values())reject(error);});
    }
    const results=await Promise.allSettled(waiting.map(async({hash,pending})=>{
      const item=await pending;
      report(hash,item);
    }));
    let failure,succeeded=hashes.length-waiting.length;
    for(const result of results){
      if(result.status==='fulfilled')succeeded++;
      else{if(['BAD_TOKEN','AUTH_ERROR','NO_AUTH'].includes(result.reason.code))throw result.reason;failure=result.reason;}
    }
    if(failure&&!succeeded)throw failure;
    return found;
  }

  // Calls onChunk(hashes,found) per answered chunk; resolves to the last chunk failure, if any.
  async _requestCached(hashes,onChunk) {
    // Batch size is a transport boundary, never a candidate cap; every hash is checked.
    const chunks=[];
    const known=hashes.filter(hash=>torrentFiles.get(hash)),unknown=hashes.filter(hash=>!torrentFiles.get(hash));
    // File lists are only fetched for torrents never seen before; known ones ask for availability alone.
    for(const [group,listFiles] of [[unknown,true],[known,false]])
      for(let offset=0;offset<group.length;offset+=CHECK_BATCH)chunks.push({hashes:group.slice(offset,offset+CHECK_BATCH),listFiles});
    let failure,auth,next=0;
    const worker=async()=>{
      while(next<chunks.length&&!auth){
        const {hashes:chunk,listFiles}=chunks[next++];
        let data;
        try{data=await this.request('/torrents/checkcached',{method:'POST',body:{hashes:chunk},query:{format:'object',list_files:listFiles},timeoutMs:12000});}
        catch(error){if(['BAD_TOKEN','AUTH_ERROR','NO_AUTH'].includes(error.code))auth=error;failure=error;continue;}
        const found=new Map(),requested=new Set(chunk);
        for (const [key, item] of Object.entries(data || {})) {
          if (!item || typeof item !== 'object' || Array.isArray(item) || item.cached===false) continue;
          const hash = String(item.hash||key).toLowerCase();
          if (!requested.has(hash)) continue;
          if(Array.isArray(item.files)&&item.files.length){
            found.set(hash,item);
            torrentFiles.set(hash,item,{ttl:FILE_LIST_TTL_MS,weight:fileListWeight(item)});
          }else found.set(hash,torrentFiles.get(hash)||{hash,files:[]});
        }
        onChunk(chunk,found);
      }
    };
    await Promise.all(Array.from({length:Math.min(CHECK_CONCURRENCY,chunks.length)},worker));
    if(auth)throw auth;
    return failure;
  }

  async listOwned({ fresh = false } = {}) {
    if (!fresh && this.owned && Date.now() - this.ownedAt < 5*60000) return this.owned;
    const items = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await this.request('/torrents/mylist', { query: { limit: 1000, offset, bypass_cache: fresh } });
      if (!Array.isArray(page)) throw new TorBoxError('TORBOX_INVALID_LIST', 'TorBox returned an invalid account list');
      items.push(...page);
      if (page.length < 1000) break;
    }
    // A file listing appears when an account item finishes. An earlier cache miss
    // may predate that transition, so ask TorBox again when the title is opened.
    const previouslyListed=new Set((this.owned||[]).filter(item=>item?.files?.length).map(item=>String(item.hash||'').toLowerCase()));
    for(const item of items){
      if(!item?.files?.length||!HASH.test(item.hash||''))continue;
      const hash=item.hash.toLowerCase();
      if(!previouslyListed.has(hash))this.negativeAvailability.delete(hash);
    }
    this.owned = items;
    this.ownedAt = Date.now();
    return items;
  }

  async ensureOwned(hash) {
    if (!HASH.test(hash)) throw new TorBoxError('BAD_HASH', 'Invalid torrent hash', 400);
    hash = hash.toLowerCase();
    if (this.inflight.has(hash)) return this.inflight.get(hash);
    const pending = this._ensureOwned(hash).finally(() => this.inflight.delete(hash));
    this.inflight.set(hash, pending);
    return pending;
  }

  async _ensureOwned(hash) {
    // Recheck at playback time. A stale positive search result must never start a download.
    if (!(await this.checkCached([hash],{fresh:true,allowWithoutFiles:true})).has(hash)) throw new TorBoxError('NO_LONGER_CACHED', 'This release is no longer cached on TorBox', 409);
    const existing = (await this.listOwned()).find(t => t.hash?.toLowerCase() === hash);
    if (existing) return existing;
    const form = new FormData();
    form.set('magnet', `magnet:?xt=urn:btih:${hash}`);
    form.set('add_only_if_cached', 'true');
    form.set('seed', '3');
    form.set('allow_zip', 'false');
    let result;
    try {result = await this.request('/torrents/createtorrent', { method: 'POST', body: form });}
    catch(error){
      if(error.code!=='DUPLICATE_ITEM')throw error;
      const appeared=(await this.listOwned({fresh:true})).find(t=>t.hash?.toLowerCase()===hash);
      if(!appeared)throw error;
      return appeared;
    }
    const id = result?.torrent_id;
    if (!Number.isInteger(id)) throw new TorBoxError('TORBOX_INVALID_ITEM', 'TorBox did not return an account item ID');
    const item = await this.request('/torrents/mylist', { query: { id, bypass_cache: true } });
    if (item?.hash?.toLowerCase() !== hash) throw new TorBoxError('TORBOX_ITEM_MISMATCH', 'TorBox returned a different account item');
    this.owned = null;
    return item;
  }

  async playback(hash, chosenFile) {
    const item = await this.ensureOwned(hash);
    const matches = (item.files || []).filter(f => (f.short_name || f.name) === (chosenFile.short_name || chosenFile.name) && Number(f.size) === Number(chosenFile.size));
    const file=matches.length===1?matches[0]:matches.find(f=>f.id===chosenFile.id);
    if (!file || !Number.isInteger(file.id)) throw new TorBoxError('FILE_NOT_FOUND', 'The selected file is no longer in this TorBox item', 409);
    const link = await this.request('/torrents/requestdl', { query: { token: this.apiKey, torrent_id: item.id, file_id: file.id, redirect: false } });
    let url;
    try { url = new URL(link); } catch { throw new TorBoxError('BAD_PLAYBACK_LINK', 'TorBox returned an invalid playback link'); }
    if (url.protocol !== 'https:' || !/(^|\.)tb-cdn\.(st|app|earth)$/.test(url.hostname)) throw new TorBoxError('BAD_PLAYBACK_LINK', 'TorBox returned an unexpected playback host');
    return { url: url.href, torrentId: item.id, fileId: file.id };
  }
}

export const videoFilename=file=>(file.short_name||file.name||'').split(/[\\/]/).pop();
export function isVideoFile(file){
  const path=file?.name||file?.short_name||'';
  return Number.isInteger(file?.id)&&/\.(mkv|mp4|m4v|avi|webm|mov|m2ts|ts)$/i.test(path)&&!/(?:^|[ /\\._-])(sample|trailer|featurette)(?:[ /\\._-]|$)/i.test(path);
}

export function selectFile(files, { season, episode, title, aliases, year, anime, absoluteEpisode, folderName,parse=parseTorrentTitle } = {}) {
  const videos = files.filter(isVideoFile);
  if (season !== undefined && episode !== undefined) {
    const matched = videos.filter(f => {
      const name = f.name || '';
      const filename=videoFilename(f);
      const explicit=[...filename.matchAll(/S(\d{1,2})[ ._-]*E(\d{1,3})(?!\d)/gi)];
      if(explicit.some(m=>Number(m[1])===season&&Number(m[2])===episode))return true;
      if(explicit.length){
        // Repeated E markers and ranges live in the same filename as the season.
        const [first]=explicit;
        const tail=filename.slice(first.index+first[0].length);
        return explicit.length===1&&Number(first[1])===season&&/^(?:E\d|[ ._]*-[ ._]*E?\d)/i.test(tail)&&!!parse(filename).episodes?.includes(episode);
      }
      const alternate = filename.match(/(?:^|[^\p{L}\p{N}])(\d{1,2})x(\d{1,3})(?=$|[^\p{L}\p{N}])/iu);
      if(alternate)return Number(alternate[1])===season&&Number(alternate[2])===episode;
      const directory=name.slice(0,Math.max(name.lastIndexOf('/'),name.lastIndexOf('\\'))+1);
      const pathEpisode=[...directory.matchAll(/(?:S(\d{1,2})E(\d{1,3})|(?:^|[^\d])(\d{1,2})x(\d{2,3}))(?!\d)/gi)];
      if(pathEpisode.length)return pathEpisode.some(m=>Number(m[1]??m[3])===season&&Number(m[2]??m[4])===episode);
      if(!anime||!Number.isInteger(absoluteEpisode))return false;
      const parsed=parse(filename);
      const folder=parse(folderName||'');
      if(folder.seasons?.length&&!folder.seasons.includes(season))return false;
      const target=folder.seasons?.length?episode:absoluteEpisode;
      return !parsed.seasons?.length&&parsed.episodes?.length===1&&parsed.episodes[0]===target;
    });
    return matched.sort((a,b) => b.size - a.size)[0] || null;
  }
  if(videos.length>1&&title){
    const titles=titleKeys({title,aliases});
    const named=videos.map(file=>({file,parsed:parse(videoFilename(file))})).filter(({parsed})=>titles.has(titleKey(parsed.title)));
    // Catalogs and releases can disagree by a year (festival or regional release).
    // Accept that only when no file carries the catalog's own year.
    const within=gap=>named.filter(({parsed})=>!year||!parsed.year||Math.abs(Number(parsed.year)-year)<=gap).map(({file})=>file);
    const exact=within(0);
    return (exact.length?exact:within(1)).sort((a,b)=>b.size-a.size)[0]||null;
  }
  return videos.sort((a,b) => b.size - a.size)[0] || null;
}
