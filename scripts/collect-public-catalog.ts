import { load } from "cheerio";
import robotsParser from "robots-parser";
import { catalogUrl, replaceCatalogPages, type CatalogPage } from "../server/owned-organic-index.ts";
import { safeFetch } from "../server/safe-fetch.ts";

const args=process.argv.slice(2);
if(args.shift()!=="--confirm-public-sources" || !args.length || args.length>20) {
  console.error("Use --confirm-public-sources followed by 1–20 operator-approved, public HTTPS page URLs.");
  process.exit(2);
}
const urls=[...new Set(args)].map(catalogUrl);
if(urls.some(url=>!url)) { console.error("Invalid seed. No requests made."); process.exit(2); }
const {db}=await import("../server/db.ts");
const pages:CatalogPage[]=[];
const policies=new Map<string,{isAllowed(url:string,agent:string):boolean|undefined}|null>();
for(const url of urls) {
  if(!url) continue;
  try {
    if(!policies.has(url.origin)) {
      policies.set(url.origin,null);
      const robotsUrl=url.origin+"/robots.txt";
      const robots=await safeFetch(robotsUrl,url.origin);
      if(robots.status===404 || (robots.status>=200&&robots.status<300))
        policies.set(url.origin,robotsParser(robotsUrl,robots.status===404?"":robots.body));
    }
    const rules=policies.get(url.origin);
    const allowed=(href:string)=>!!rules && rules.isAllowed(href,"SiteRadar")!==false;
    if(!allowed(url.href)) continue;
    const response=await safeFetch(url.href,url.origin,0,allowed);
    if(response.status!==200 || !String(response.headers["content-type"]).includes("text/html")) continue;
    const $=load(response.body,{});
    const directives=[response.headers["x-robots-tag"],$('meta[name="robots" i],meta[name="siteradar" i]').map((_,el)=>$(el).attr("content")).get().join(",")].join(",");
    if(/\b(noindex|none|noarchive|nosnippet)\b/i.test(directives)) continue;
    const canonical=$('link[rel="canonical" i]').first().attr("href");
    if(canonical && new URL(canonical,response.url).origin!==url.origin) continue;
    pages.push({url:response.url,title:$("title").first().text(),description:$('meta[name="description" i]').first().attr("content"),
      headings:$("h1").first().text(),checkedAt:new Date().toISOString()});
  } catch { /* Unavailable or disallowed entries are never guessed. */ }
}
console.log(JSON.stringify({requested:urls.length,indexed:replaceCatalogPages(db,pages),
  scope:"Operator-selected public HTTPS pages only; not Google or a whole-web index."}));
