const ROMAN_SUFFIXES=['ii','iii','iv','v','vi','vii','viii','ix','x','xi','xii','xiii','xiv','xv','xvi','xvii','xviii','xix','xx'];
const LATIN_FOLD={ß:'ss',ẞ:'SS',ø:'o',Ø:'O',ł:'l',Ł:'L',đ:'d',Đ:'D',æ:'ae',Æ:'AE',œ:'oe',Œ:'OE',ð:'d',Ð:'D',þ:'th',Þ:'TH',ı:'i'};

export function searchTitle(value){
  return String(value||'').normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu,'$1').replace(/[ßẞøØłŁđĐæÆœŒðÐþÞı]/g,letter=>LATIN_FOLD[letter])
    .replace(/['’]/g,'').replace(/&/g,' and ')
    .replace(/[^\p{L}\p{M}\p{N}+]+/gu,' ').trim();
}

export function titleKey(value){
  const title=searchTitle(value).toLowerCase();
  // Only a standalone suffix can be a sequel number. Keep the rest of the title exact.
  const split=title.lastIndexOf(' ');
  if(split<0)return title;
  const roman=ROMAN_SUFFIXES.indexOf(title.slice(split+1));
  return roman<0?title:title.slice(0,split+1)+(roman+2);
}

export function titleKeys({title,aliases=[]}){
  return new Set([title,...aliases].map(titleKey).filter(Boolean));
}

export function matchesYear(year,metadata,request){
  return !year||!metadata.year||(request.type!=='movie'&&request.season!==1)||Number(year)===metadata.year;
}

export function matchesReleaseEpisode({seasons,episodes},{season,episode}){
  return season===undefined||!seasons?.length||seasons.includes(season)&&(!episodes?.length||episodes.includes(episode));
}

export function uniqueReleases(rows){
  const unique=new Map();
  for(const row of rows){
    const prior=unique.get(row.hash);
    if(!prior?.mediaTrusted||row.mediaTrusted)unique.set(row.hash,row);
  }
  return [...unique.values()];
}
