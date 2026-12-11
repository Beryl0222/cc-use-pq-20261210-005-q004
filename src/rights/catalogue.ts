import { distinct,fields,id,integer,list,obj,order,words } from "./check.js";

export interface Room {
  id:string;
  district:string;
  capacity:number;
  tracks:string[];
}
export interface Edition {
  id:string;
  runtime:number;
  tracks:string[];
}
export interface Film {
  id:string;
  title:string;
  holders:string[];
  editions:Edition[];
}
export interface StaffPost {
  id:string;
  track:string;
  handover:number;
}
export interface StaffTravel {
  from:string;
  to:string;
  minutes:number;
}
export interface Staffing {
  posts:StaffPost[];
  travel:StaffTravel[];
}
export interface Policy {
  festival:string;
  partners:string[];
  rooms:Room[];
  films:Film[];
  staffing:Staffing|null;
}
export interface Interval { begin:number; end:number }

function keys(value:unknown,name:string,min:number,max:number) {
  const all=list(value,name,min,max,item=>id(item,name));
  distinct(all,name);
  return all.sort(order);
}

function edition(value:unknown):Edition {
  const source=obj(value,"edition");
  fields(source,["id","runtime","tracks"],"edition");
  return {id:id(source.id,"edition"),runtime:integer(source.runtime,"runtime",1,300),
    tracks:keys(source.tracks,"edition track",1,12)};
}

function film(value:unknown, partners:Set<string>):Film {
  const source=obj(value,"film");
  fields(source,["id","title","holders","editions"],"film");
  const holders=keys(source.holders,"holder",1,16);
  if (holders.some(holder=>!partners.has(holder))) throw new Error("film has unregistered holder");
  const editions=list(source.editions,"editions",1,24,edition);
  distinct(editions.map(row=>row.id),"edition");
  return {id:id(source.id,"film"),title:words(source.title,"title"),holders,
    editions:editions.sort((a,b)=>order(a.id,b.id))};
}

function room(value:unknown):Room {
  const source=obj(value,"room");
  fields(source,["id","district","capacity","tracks"],"room");
  return {id:id(source.id,"room"),district:id(source.district,"district"),
    capacity:integer(source.capacity,"capacity",1,10000),tracks:keys(source.tracks,"room track",1,16)};
}

export function readPolicy(value:unknown):Policy {
  const source=obj(value,"policy");
  fields(source,["festival","partners","rooms","films","staffing"],"policy");
  const partners=keys(source.partners,"partner",1,120);
  const known=new Set(partners);
  const rooms=list(source.rooms,"rooms",1,50,room);
  const films=list(source.films,"films",1,250,item=>film(item,known));
  distinct(rooms.map(row=>row.id),"room");
  distinct(films.map(row=>row.id),"film");
  return {festival:id(source.festival,"festival"),partners,rooms:rooms.sort((a,b)=>order(a.id,b.id)),
    films:films.sort((a,b)=>order(a.id,b.id)),staffing:readStaffing(source.staffing,
      new Set(rooms.map(row=>row.district)))};
}

function readStaffing(value:unknown,districts:Set<string>):Staffing|null {
  if (value===undefined) return null;
  const source=obj(value,"staffing");
  fields(source,["posts","travel"],"staffing");
  const posts=list(source.posts,"staffing posts",1,24,item=>{
    const row=obj(item,"staffing post");
    fields(row,["id","track","handover"],"staffing post");
    return {id:id(row.id,"staffing post"),track:id(row.track,"staffing track"),
      handover:integer(row.handover,"handover minutes",0,10000)};
  });
  distinct(posts.map(post=>post.id),"staffing post");
  distinct(posts.map(post=>post.track),"track served by a staffing post");
  const travel=list(source.travel,"staffing travel",0,200,item=>{
    const row=obj(item,"staffing travel");
    fields(row,["from","to","minutes"],"staffing travel");
    const from=id(row.from,"travel district");
    const to=id(row.to,"travel district");
    if (from===to) throw new Error("travel within a district is zero minutes");
    if (!districts.has(from)||!districts.has(to)) throw new Error("travel district is unregistered");
    return {from,to,minutes:integer(row.minutes,"travel minutes",1,10000)};
  });
  distinct(travel.map(leg=>[leg.from,leg.to].sort(order).join("/")),"travel leg");
  return {posts,travel};
}

export function interval(begin:unknown,end:unknown):Interval {
  const first=integer(begin,"begin minute",0,999999);
  return {begin:first,end:integer(end,"end minute",first+1)};
}

export function intersects(a:Interval,b:Interval) {
  return a.begin<b.end&&b.begin<a.end;
}

export function contains(outer:Interval,inner:Interval) {
  return outer.begin<=inner.begin&&outer.end>=inner.end;
}

export type Use="lesson"|"public";
export function use(value:unknown):Use {
  if (value!=="lesson"&&value!=="public") throw new Error("unrecognized screening use");
  return value;
}

export function findEdition(policy:Policy,work:string,variant:string) {
  const film=policy.films.find(row=>row.id===work);
  const edition=film?.editions.find(row=>row.id===variant);
  return film&&edition?{film,edition}:null;
}
