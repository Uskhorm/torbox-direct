import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DirectEngine} from '../src/engine.mjs';
import {Catalog} from '../src/catalog.mjs';
import {HashDiscovery} from '../src/discovery.mjs';
import {ReleaseIndex} from '../src/index.mjs';
import {MetadataSeed} from '../src/seed.mjs';
import {TorBox} from '../src/torbox.mjs';

const prefs=JSON.parse(readFileSync(new URL('../deployment/preferences.json',import.meta.url),'utf8'));
const base='https://fixture.invalid/config';
const file=(id,name,size=id*1000)=>({id,name,size});
const hash=id=>id.toString(16).padStart(40,'0');
const item=(id,name,files)=>({id,hash:hash(id),name,files});
const reply=data=>Response.json(data);
const emptySource={candidates:async()=>({source:'fixture'})};

function fixture(t,{meta,aliases=[],items=[],index=new ReleaseIndex(),torbox,sources,deadlines}={}){
  t.after(()=>index.close());
  const engine=new DirectEngine({index,userData:prefs,signingKey:'fixture',...deadlines,
    sources:sources||{seed:emptySource,discovery:emptySource},
    torbox:torbox||{listOwned:async()=>items,checkCached:async hashes=>new Map(items.filter(row=>hashes.includes(row.hash)).map(row=>[row.hash,row]))},
    fetchImpl:async()=>reply({meta:{name:'Example',releaseInfo:'2024'}}),
  });
  engine.catalog.metadata=async()=>({imdb:'tt123',title:'Example',year:2024,...meta,aliases});
  return engine;
}

function selected(engine,result){
  return result.streams.map(stream=>engine.verify(stream.url.split('/play/')[1]).f);
}

for(const [description,title,name,aliases] of [
  ['accented names','Café des Étoiles','Cafe.des.Etoiles',[]],
  ['letters without a decomposed accent','Sølv Harbor','Solv.Harbor',[]],
  ['catalog aliases','Clockwork Harbor','The.Tidal.Clock',['The Tidal Clock']],
  ['apostrophes and punctuation',"Archivist’s Map: North & South",'Archivists.Map.North.and.South',[]],
  ['equivalent sequel numerals','The Map Room II','The.Map.Room.2',[]],
]){
  test(`library finds ${description} inside a collection`,async t=>{
    const engine=fixture(t,{meta:{title},aliases,items:[item(1,'Mixed Collection',[
      file(1,`Mixed Collection/${name}.2024.1080p.mkv`),file(2,`Mixed Collection/${name}.Returns.2024.1080p.mkv`),
    ])]});
    assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[1]);
  });
}

test('a library movie pack checks the year of each file before preferring a larger one',async t=>{
  const engine=fixture(t,{items:[item(1,'Mixed Collection',[
    file(1,'Mix/Example.2024.1080p.mkv'),file(2,'Mix/Example.2023.1080p.mkv'),
  ])]});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[1]);
});

test('a title named in the folder does not admit a sequel, remake or a different movie',async t=>{
  const engine=fixture(t,{items:[
    item(1,'Example (2024)',[file(1,'Example (2024)/Distant.Signal.2024.mkv')]),
    item(2,'Example (2024)',[file(2,'Example (2024)/Example.II.2024.mkv')]),
    item(3,'Example (2024)',[file(3,'Example (2023)/Example.mkv')]),
  ]});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[]);
});

test('a generic movie filename can inherit title and year from its own directory',async t=>{
  const engine=fixture(t,{items:[item(1,'Mixed Collection',[
    file(1,'Mix/Example (2024)/Movie.mkv'),file(2,'Mix/Example (2023)/Movie.mkv'),
  ])]});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[1]);
});

test('a mixed show pack selects the requested show and a multi-episode file',async t=>{
  const engine=fixture(t,{items:[item(1,'Mixed Shows',[
    file(1,'Mix/Example/Example.S02E02-E04.1080p.mkv'),
    file(2,'Mix/Other Show/Other.Show.S02E03.1080p.mkv'),
    file(3,'Mix/Example/Example.S01E03.1080p.mkv'),
  ])]});
  assert.deepEqual(selected(engine,await engine.search('series','tt123:2:3',base)),[1]);
  assert.deepEqual(selected(engine,await engine.search('series','tt123:2:5',base)),[]);
});

test('an episode-only filename can use the show and season on its path',async t=>{
  const engine=fixture(t,{items:[item(1,'Mixed Shows',[
    file(1,'Mix/Example/Season 2/Episode 03.mkv'),file(2,'Mix/Example/Season 1/Episode 03.mkv'),
    file(3,'Mix/Other Show/Season 2/Episode 03.mkv'),
  ])]});
  assert.deepEqual(selected(engine,await engine.search('series','tt123:2:3',base)),[1]);
});

test('a dated show directory identifies which version a later season belongs to',async t=>{
  const engine=fixture(t,{items:[item(1,'Mixed Shows',[
    file(1,'Mix/Example (2024)/Season 2/Episode 03.mkv'),
    file(2,'Mix/Example (2023)/Season 2/Episode 03.mkv'),
  ])]});
  assert.deepEqual(selected(engine,await engine.search('series','tt123:2:3',base)),[1]);
});

test('a second library page can supply files omitted by the cache check without treating uncached items as available',async t=>{
  const owned=item(1001,'Nested Collection',[file(7,'Collection/Example.2024.1080p.mkv')]);
  const uncached=item(1002,'Example.2024.2160p',[file(8,'Example.2024.2160p.mkv')]);
  const offsets=[];
  const torbox=new TorBox({apiKey:'fixture',fetchImpl:async(url,opts)=>{
    const u=new URL(url);
    if(u.pathname.endsWith('/mylist')){
      const offset=Number(u.searchParams.get('offset'));offsets.push(offset);
      return reply({success:true,data:offset?[owned,uncached]:Array.from({length:1000},(_,i)=>item(i+1,'Other Film',[]))});
    }
    assert.ok(u.pathname.endsWith('/checkcached'));
    const hashes=JSON.parse(opts.body).hashes;
    return reply({success:true,data:hashes.includes(owned.hash)?{[owned.hash]:{hash:owned.hash}}:{}});
  }});
  const engine=fixture(t,{torbox});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[7]);
  assert.deepEqual(offsets,[0,1000]);
});

test('a response can see a newly added library file after the library refresh interval',async t=>{
  t.mock.method(Date,'now',()=>now);
  let now=Date.parse('2024-09-01'),reads=0;
  const items=[item(1,'Example.2024',[file(1,'Example.2024.1080p.mkv')])];
  const engine=fixture(t,{torbox:{listOwned:async()=>{reads++;return items;},checkCached:async hashes=>new Map(items.filter(row=>hashes.includes(row.hash)).map(row=>[row.hash,row]))}});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[1]);
  items.splice(0,1,item(2,'Example.2024',[file(2,'Example.2024.2160p.mkv')]));
  now+=5*60_000+1;
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[2]);
  assert.equal(reads,2);
});

test('a newly completed library item is rechecked even after an earlier cache miss',async t=>{
  let now=Date.parse('2024-09-01'),ready=false,checks=0;
  t.mock.method(Date,'now',()=>now);
  const owned=item(2000,'Example.2024',[file(7,'Example.2024.1080p.mkv')]);
  const torbox=new TorBox({apiKey:'fixture',fetchImpl:async url=>{
    if(new URL(url).pathname.endsWith('/mylist'))return reply({success:true,data:[ready?owned:{...owned,files:null}]});
    checks++;
    return reply({success:true,data:ready?{[owned.hash]:owned}:{}});
  }});
  const engine=fixture(t,{torbox});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[]);
  ready=true;now+=5*60_000+1;
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[7]);
  assert.equal(checks,2);
});

test('playback opens the selected library file when two nested files have the same name and size',async t=>{
  const files=[{...file(5,'Mix/Other Film (2024)/Movie.mkv',1000),short_name:'Movie.mkv'},
    {...file(7,'Mix/Example (2024)/Movie.mkv',1000),short_name:'Movie.mkv'}];
  const owned=item(2001,'Mixed Collection',files);
  let cached=true;
  const calls=[];
  const torbox=new TorBox({apiKey:'fixture',fetchImpl:async url=>{
    const u=new URL(url);calls.push(u.pathname.split('/').pop());
    if(u.pathname.endsWith('/mylist'))return reply({success:true,data:[owned]});
    if(u.pathname.endsWith('/checkcached'))return reply({success:true,data:cached?{[owned.hash]:{hash:owned.hash}}:{}});
    assert.ok(u.pathname.endsWith('/requestdl'));
    assert.equal(u.searchParams.get('file_id'),'7');
    return reply({success:true,data:'https://fixture.tb-cdn.st/movie.mkv'});
  }});
  const engine=fixture(t,{torbox});
  const result=await engine.search('movie','tt123',base);
  assert.deepEqual(selected(engine,result),[7]);
  const token=result.streams[0].url.split('/play/')[1];
  assert.equal((await engine.playback(token)).fileId,7);
  cached=false;
  await assert.rejects(()=>engine.playback(token),{code:'NO_LONGER_CACHED'});
  assert.deepEqual(calls,['mylist','checkcached','checkcached','requestdl','checkcached']);
});

test('catalog metadata carries English-market alternative titles into search',async t=>{
  const index=new ReleaseIndex();t.after(()=>index.close());
  const catalog=new Catalog(index,{tmdbKey:'fixture',fetchImpl:async url=>reply(new URL(url).hostname==='api.themoviedb.org'?
    {original_title:'Original Title',alternative_titles:{titles:[{iso_3166_1:'GB',title:'Harbor Without Lights'}]}}:
    {meta:{name:'The Quiet Harbor',releaseInfo:'2024',moviedb_id:123}})});
  const meta=await catalog.metadata({type:'movie',id:'tt123'});
  assert.deepEqual(meta.aliases,['Original Title','Harbor Without Lights']);
});

test('Zilean also asks for the unaccented, unpunctuated title and rejects a sequel',async t=>{
  const index=new ReleaseIndex();t.after(()=>index.close());
  const seed=new MetadataSeed(index,{fetchImpl:async url=>reply(new URL(url).searchParams.get('Query')==='Cafe des Etoiles'?
    [{info_hash:hash(1),raw_title:'Cafe.des.Etoiles.2024.1080p'},
     {info_hash:hash(2),raw_title:'Cafe.des.Etoiles.II.2024.1080p'}]:[])});
  const result=await seed.candidates({type:'movie',key:'movie:tt123'},{imdb:'tt123',title:'Café des Étoiles!',year:2024});
  assert.deepEqual(result.rows.map(row=>row.hash),[hash(1)]);
});

test('Torz rows for other seasons do not suppress a Knaben search for an alias',async t=>{
  const index=new ReleaseIndex();t.after(()=>index.close());
  const discovery=new HashDiscovery(index,{fetchImpl:async url=>{
    const u=new URL(url);
    if(u.hostname==='api.knaben.org')return reply({hits:u.searchParams.get('q')?.includes('Glass Orrery')?
      [{hash:hash(100),title:'Glass.Orrery.S02E03.1080p'}]:[]});
    return reply({channel:{items:Array.from({length:40},(_,i)=>({guid:hash(i+1),title:`Paper Planet S01E01 1080p-G${i}`,attr:[{'@attributes':{name:'imdb',value:'56123000'}}]}))}});
  }});
  const request={type:'series',key:'series:tt56123000:2:3',season:2,episode:3};
  await discovery.candidates(request,{imdb:'tt56123000',title:'Paper Planet',aliases:['Glass Orrery'],year:2024});
  assert.ok(index.search(request.key,'Paper Planet',-1,{titleFallback:false}).some(row=>row.hash===hash(100)));
});

test('a duplicate in Knaben retains the verified Torz row for the same hash',async t=>{
  const index=new ReleaseIndex();t.after(()=>index.close());
  const discovery=new HashDiscovery(index,{fetchImpl:async url=>reply(new URL(url).hostname==='api.knaben.org'?
    {hits:[{hash:hash(1),title:'Example.2024.1080p'}]}:
    {channel:{items:[{guid:hash(1),title:'Example.2024.1080p',attr:[{'@attributes':{name:'imdb',value:'56123001'}}]}]}})});
  const request={type:'movie',key:'movie:tt56123001'};
  await discovery.candidates(request,{imdb:'tt56123001',title:'Example',year:2024});
  assert.equal(index.search(request.key,'Example',-1,{titleFallback:false})[0].mediaMatched,1);
});

test('a public movie pack selects an alias in the right year and keeps normal ranking',async t=>{
  const rows=[item(1,'Example 2024 pack',[file(1,'Tidal.Clock.2024.1080p.BluRay.mkv'),file(2,'Tidal.Clock.2023.2160p.BluRay.mkv')]),
    item(2,'Example 2024 remux',[file(3,'Example.2024.2160p.BluRay.REMUX.mkv')])];
  const index=new ReleaseIndex();
  index.import(rows.map(row=>({hash:row.hash,title:row.name,media:['movie:tt123']})),'fixture');
  const engine=fixture(t,{index,aliases:['Tidal Clock'],torbox:{listOwned:async()=>[],checkCached:async()=>new Map(rows.map(row=>[row.hash,row]))}});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[3,1]);
});

for(const [imdb,available,expected] of [['tt56123002',0,[9]],['tt56123003',1,[9,1]],['tt56123004',3,[3,2,1]]]){
  test(`wide film search with ${available} distinct playable results from the first index`,async t=>{
    const title='The Copper Orchard';
    const releases=Array.from({length:40},(_,i)=>item(3000+i,`The.Copper.Orchard.2024.1080p.WEB-DL-G${i}`,[]));
    const duplicate=available===1;
    const usable=releases.slice(0,duplicate?3:available).map((row,i)=>({
      ...row,files:[file(duplicate?1:i+1,`${duplicate?releases[0].name:row.name}.mkv`)],
    }));
    const extra=item(3100,'The Orchard of Copper',[file(9,'The.Orchard.of.Copper.2024.2160p.BluRay.REMUX.mkv')]);
    const remake=item(3101,title,[file(10,'The.Copper.Orchard.2023.2160p.mkv')]);
    const sequel=item(3102,title,[file(11,'The.Copper.Orchard.II.2024.2160p.mkv')]);
    const index=new ReleaseIndex(),knaben=[],checked=[];
    const discovery=new HashDiscovery(index,{fetchImpl:async url=>{
      const u=new URL(url);
      if(u.hostname==='api.knaben.org'){
        knaben.push(u.searchParams.get('q'));
        return reply({hits:[remake,sequel,...(u.searchParams.get('q')===extra.name?[extra]:[])].map(row=>({hash:row.hash,title:row.files[0].name}))});
      }
      return reply({channel:{items:releases.map(row=>({guid:row.hash,title:row.name,attr:[{'@attributes':{name:'imdb',value:imdb.slice(2)}}]}))}});
    }});
    const engine=fixture(t,{index,meta:{imdb,title},aliases:[extra.name],sources:{seed:emptySource,discovery},torbox:{listOwned:async()=>[],checkCached:async hashes=>{
      checked.push(...hashes);
      return new Map([...usable,extra,remake,sequel].filter(row=>hashes.includes(row.hash)).map(row=>[row.hash,row]));
    }}});
    assert.deepEqual(selected(engine,await engine.search('movie',imdb,base)),expected);
    assert.equal(knaben.includes(extra.name),available<3);
    assert.ok(!checked.includes(remake.hash)&&!checked.includes(sequel.hash));
    const queries=knaben.length;
    engine.cache.delete(`movie:${imdb}`);
    assert.deepEqual(selected(engine,await engine.search('movie',imdb,base)),expected);
    assert.equal(knaben.length,queries,'reopening the same film does not repeat the wider lookup');
  });
}

test('public season packs find short alternate episode numbers and episode ranges',async t=>{
  const rows=[item(1,'Example S02',[file(1,'Example.2x3.1080p.mkv'),file(2,'Example.2x4.1080p.mkv')]),
    item(2,'Example S02',[file(3,'Example.S02E02-E04.1080p.mkv'),file(4,'Example.S01E03.1080p.mkv')])];
  const index=new ReleaseIndex();
  index.import(rows.map(row=>({hash:row.hash,title:row.name,media:['series:tt123:2:3']})),'fixture');
  const engine=fixture(t,{index,torbox:{listOwned:async()=>[],checkCached:async()=>new Map(rows.map(row=>[row.hash,row]))}});
  assert.deepEqual(selected(engine,await engine.search('series','tt123:2:3',base)).sort(),[1,3]);
});

test('a cached pack without a usable file does not cut off a slower valid result',async t=>{
  const index=new ReleaseIndex();
  const request='series:tt123:1:2';
  const wrong=item(1,'Example S01',[file(1,'Example.S01E01.1080p.mkv')]);
  const right=item(2,'Example S01',[file(2,'Example.S01E02.1080p.mkv')]);
  index.import([{hash:wrong.hash,title:wrong.name,media:[request]}],'fixture');
  let release;
  const delayed=new Promise(resolve=>{release=setTimeout(()=>{
    index.import([{hash:right.hash,title:right.name,media:[request]}],'fixture');resolve({source:'fixture'});
  },180);});
  t.after(()=>clearTimeout(release));
  const engine=fixture(t,{index,deadlines:{softDeadlineMs:50,hardDeadlineMs:1000},sources:{seed:emptySource,discovery:{candidates:()=>delayed}},
    torbox:{listOwned:async()=>[],checkCached:async hashes=>new Map([wrong,right].filter(row=>hashes.includes(row.hash)).map(row=>[row.hash,row]))}});
  const result=await engine.search('series','tt123:1:2',base);
  await delayed;
  assert.deepEqual(selected(engine,result),[2]);
});

test('an owned release verified by ID stays listed when its file name is in another language',async t=>{
  const owned=item(1,'Другое имя',[file(1,'Другое.имя.2024.2160p.BluRay.REMUX.mkv')]);
  const unverified=item(2,'Чужое имя',[file(2,'Чужое.имя.2024.2160p.BluRay.REMUX.mkv')]);
  const index=new ReleaseIndex();
  index.import([{hash:owned.hash,title:owned.name,media:['movie:tt123']},{hash:unverified.hash,title:unverified.name,media:['movie:tt123'],mediaTrusted:false}],'fixture');
  const engine=fixture(t,{index,items:[owned,unverified]});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[1]);
});

test('a public movie pack tolerates a one-year catalog difference but not a remake',async t=>{
  const extra=id=>file(id,'Making.Of.mkv',10);
  const rows=[item(1,'Example 2023',[file(1,'Example.2023.1080p.BluRay.mkv'),extra(2)]),
    item(2,'Example 2019',[file(3,'Example.2019.1080p.BluRay.mkv'),extra(4)])];
  const index=new ReleaseIndex();
  index.import(rows.map(row=>({hash:row.hash,title:row.name,media:['movie:tt123']})),'fixture');
  const engine=fixture(t,{index,torbox:{listOwned:async()=>[],checkCached:async()=>new Map(rows.map(row=>[row.hash,row]))}});
  assert.deepEqual(selected(engine,await engine.search('movie','tt123',base)),[1]);
});

test('playback accepts each TorBox download host and refuses lookalikes',async()=>{
  const owned=item(1,'Example',[file(1,'Example.2024.mkv')]);
  const play=link=>{
    const torbox=new TorBox({apiKey:'fixture',fetchImpl:async()=>reply({success:true,data:link})});
    torbox.ensureOwned=async()=>owned;
    return torbox.playback(owned.hash,owned.files[0]);
  };
  for(const host of ['nexus-1.neur.tb-cdn.st','nexus.erth.tb-cdn.earth'])assert.equal((await play(`https://${host}/movie.mkv`)).url,`https://${host}/movie.mkv`);
  for(const link of ['https://tb-cdn.earth.invalid/movie.mkv','https://faketb-cdn.earth/movie.mkv','http://nexus.erth.tb-cdn.earth/movie.mkv'])await assert.rejects(play(link),{code:'BAD_PLAYBACK_LINK'});
});
