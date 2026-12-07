import type { DatabaseSync } from "node:sqlite";
import type { Audit } from "../lib/types.ts";

export type CatalogPage = { url:string; title:string; description?:string; headings?:string; checkedAt:string };
const source = "SiteRadar public catalog";
const maxPages = 2000;
const dayMs = 86_400_000;
const stop = new Set(["and","the","for","with","your","from","more","into","about","www","com","this","that","our","you",
  "في","من","على","الى","إلى","عن","مع","كيف","لدى"]);
function tokenize(value:string) {
  return [...new Set((value.slice(0,1600).normalize("NFKC").toLowerCase().replace(/[\u064b-\u065f\u0670]/g,"")
    .match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter(term => !stop.has(term)))].slice(0,36);
}
export function catalogUrl(value:string) {
  if (value.length>1000 || !URL.canParse(value)) return null;
  const url=new URL(value);
  if (url.protocol!=="https:" || url.username || url.password || url.port || url.search ||
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(url.hostname) || /\.(test|local|localhost|internal|invalid|onion)$/i.test(url.hostname)) return null;
  url.hash="";
  return url;
}
function storage(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS siteradar_public_catalog (
    url TEXT PRIMARY KEY, domain TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
    headings TEXT NOT NULL, checked_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS siteradar_public_catalog_recent ON siteradar_public_catalog(checked_at DESC);`);
}
export function replaceCatalogPages(db:DatabaseSync,pages:CatalogPage[]) {
  storage(db);
  const put=db.prepare(`INSERT INTO siteradar_public_catalog VALUES(?,?,?,?,?,?)
    ON CONFLICT(url) DO UPDATE SET title=excluded.title,description=excluded.description,
      headings=excluded.headings,checked_at=excluded.checked_at`);
  const bound=(text:string|undefined,n:number)=>(text??"").replace(/[\u0000-\u001f\u007f]+/g," ").replace(/\s+/g," ").trim().slice(0,n);
  let count=0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for(const page of pages.slice(0,100)) {
      const url=catalogUrl(page.url), title=bound(page.title,160), date=Date.parse(page.checkedAt);
      if(!url || !title || !Number.isFinite(date)) continue;
      put.run(url.href,url.hostname.toLowerCase().replace(/^www\./,""),title,bound(page.description,280),bound(page.headings,220),new Date(date).toISOString());
      count++;
    }
    db.prepare("DELETE FROM siteradar_public_catalog WHERE url IN (SELECT url FROM siteradar_public_catalog ORDER BY checked_at DESC, url LIMIT -1 OFFSET ?)").run(maxPages);
    db.exec("COMMIT");
  } catch(error) { db.exec("ROLLBACK");throw error; }
  return count;
}
type Indexed = {url:string;domain:string;title:string;description:string;headings:string;checked_at:string};
export function comparePublicCatalog(db:DatabaseSync, audit: Pick<Audit,"url"|"config"|"pages">, now=Date.now()) {
  storage(db);
  const age=new Date(now-30*dayMs).toISOString();
  const own=new URL(audit.url).hostname.toLowerCase().replace(/^www\./,"");
  const rows=(db.prepare("SELECT * FROM siteradar_public_catalog WHERE checked_at >= ? ORDER BY checked_at DESC LIMIT ?")
    .all(age,maxPages) as Indexed[]).filter(row=>row.domain!==own && !row.domain.endsWith("."+own) && !own.endsWith("."+row.domain));
  const domainCount=new Set(rows.map(row=>row.domain)).size;
  const configured=audit.config.keywords.filter(k=>typeof k==="string" && k.trim() && tokenize(k).length).slice(0,4);
  const title=audit.pages.find(page=>page.url===audit.url)?.title ?? audit.pages[0]?.title ?? "";
  const phrases=(configured.length ? [...new Set(configured)] : (tokenize(title).length ? [title.slice(0,120)] : []));
  const candidates=new Map<string,{domain:string;url:string;title:string;checkedAt:string;signals:{query:string;terms:string[]}[];relevance:number}>();
  for(const page of rows) {
    const headingTerms=new Set(tokenize(page.title+" "+page.headings));
    const allTerms=new Set([...headingTerms,...tokenize(page.description)]);
    const signals=phrases.flatMap(phrase=>{
      const tokens=tokenize(phrase).slice(0,8);
      const terms=tokens.filter(term=>allTerms.has(term));
      if(terms.length<Math.min(tokens.length,2) || !terms.length || terms.length/tokens.length<.45) return [];
      return [{query:phrase,terms}];
    });
    if(!signals.length) continue;
    const relevance=signals.reduce((sum,signal)=>sum+signal.terms.reduce((score,term)=>score+(headingTerms.has(term)?3:1),0),0);
    const existing=candidates.get(page.domain);
    if(!existing||relevance>existing.relevance) candidates.set(page.domain,{domain:page.domain,url:page.url,title:page.title,checkedAt:page.checked_at,signals,relevance});
  }
  const results=[...candidates.values()].sort((a,b)=>b.relevance-a.relevance || a.domain.localeCompare(b.domain)).slice(0,12)
    .map(({relevance:_ignored,...item})=>item);
  return {source,pages:rows.length,domains:domainCount,querySource:configured.length?"saved_keywords":"page_title",
    status:(!rows.length?"catalog_empty":!phrases.length?"no_query_signals":!results.length?"no_catalog_matches":domainCount<10?"limited_coverage":"sample_matches"),results};
}
