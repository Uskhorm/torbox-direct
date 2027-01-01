import {parseReleaseName} from './discovery.mjs';
import {isVideoFile,videoFilename} from './torbox.mjs';
import {matchesYear,searchTitle,titleKey} from './matching.mjs';
import {memoizeParser} from './cache.mjs';

const genericName=/^(?:(?:movie|video|file|episode|season|part|disc|disk)(?:[ ._-]*\d+)?|\d+|)$/i;
const labelWords=memoizeParser(label=>new Set(searchTitle(label).toLowerCase().split(' ')),{maxEntries:12000,maxWeight:8*1024*1024});

function namedPart(raw){
  const parsed=parseReleaseName(raw);
  return {raw,parsed,key:titleKey(parsed.title),generic:genericName.test(parsed.title?.trim()||'')};
}

export function libraryCandidate(item,context){
  // A full title match must contain its first word somewhere in the filename or
  // its folder context. Use this cheap check before parsing unrelated releases.
  const plausible=label=>context.firstWords.some(word=>labelWords(label).has(word));
  const namedFolder=plausible(item.name);
  const files=Array.isArray(item.files)?item.files:[];
  const videos=files.filter(isVideoFile);
  if(!videos.length){
    if(!namedFolder)return null;
    const folder=namedPart(item.name);
    return context.titles.has(folder.key)&&matchesYear(folder.parsed.year,context.meta,context.request)?{title:folder.raw}:null;
  }
  const relevant=namedFolder?videos:videos.filter(file=>plausible(file.name)||file.short_name&&plausible(file.short_name));
  return relevant.length?selectLibraryFile(relevant,item.name,context):null;
}

export function selectLibraryFile(files,folderName,{titles,meta,request,absoluteEpisode}){
  const folder=namedPart(folderName);
  let best;
  for(const file of files){
    if(!isVideoFile(file))continue;
    const name=namedPart(videoFilename(file));
    const namedFile=titles.has(name.key);
    if(!namedFile&&!name.generic)continue;
    const parents=(file.name||'').split(/[\\/]+/).slice(0,-1).reverse().filter(Boolean).map(namedPart);
    const scope=parents.find(part=>!part.generic)||folder;
    const relatedScope=titles.has(scope.key)?scope:null;
    if(!namedFile&&!relatedScope)continue;
    const year=name.parsed.year||relatedScope?.parsed.year;
    if(!matchesYear(year,meta,request))continue;
    if(request.episode!==undefined){
      // A show directory's year identifies the series. A season's year can be later.
      const showYear=relatedScope?.parsed.seasons?.length?undefined:relatedScope?.parsed.year;
      if(showYear&&meta.year&&Number(showYear)!==meta.year)continue;
      const {seasons,episodes}=name.parsed;
      const pathSeason=parents.find(part=>part.parsed.seasons?.length)?.parsed.seasons;
      const inheritedSeasons=pathSeason||relatedScope?.parsed.seasons;
      const knownSeasons=seasons?.length?seasons:inheritedSeasons;
      const episode=knownSeasons?.length?request.episode:absoluteEpisode;
      if(knownSeasons?.length&&!knownSeasons.includes(request.season))continue;
      if(!Number.isInteger(episode)||!episodes?.includes(episode))continue;
    }
    if(!best||Number(file.size)>Number(best.file.size))best={file,title:relatedScope?.raw||name.raw};
  }
  return best||null;
}
