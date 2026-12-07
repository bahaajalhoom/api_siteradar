import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { catalogUrl, comparePublicCatalog, replaceCatalogPages } from "./owned-organic-index.ts";
import type { Audit } from "../lib/types.ts";
const now = Date.parse("2026-12-07T12:00:00Z");
const inputs = (keywords:string[]=[])=>({ url:"https://siteradar.site/",config:{keywords},
  pages:[{url:"https://siteradar.site/",title:"SiteRadar website audit"}] } as Pick<Audit,"url"|"config"|"pages">);
const sample=(url:string,title:string,checkedAt="2026-12-06T12:00:00Z")=>({url,title,checkedAt});
it("lists matching domains with matched words and real source URLs, separately from search rank",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    replaceCatalogPages(db,[
      sample("https://a.dev/tools","Website Audit and Performance"),
      sample("https://www.a.dev/alternate","Website audit guide"),
      sample("https://b.dev/review","Website audit for developers"),
      sample("https://news.org/","Website accessories"),
      sample("https://stale.org/","Website Audit","2026-10-01T00:00:00Z"),
      sample("https://siteradar.site/","Website audit"),
      sample("https://help.siteradar.site/","Website audit"),
    ]);
    const result=comparePublicCatalog(db,inputs(["website audit"]),now);
    expect(result).toMatchObject({status:"limited_coverage",domains:3,pages:4,querySource:"saved_keywords"});
    expect(result.results.map(x=>x.domain)).toEqual(["a.dev","b.dev"]);
    expect(result.results[0].signals[0].terms).toEqual(["website","audit"]);
    expect(result.results[0]).not.toHaveProperty("position");
    expect(comparePublicCatalog(db,inputs(),now).querySource).toBe("page_title");
  } finally {db.close();}
});
it("distinguishes no catalog, no match and no query without fabricating candidates",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    expect(comparePublicCatalog(db,inputs(),now).status).toBe("catalog_empty");
    replaceCatalogPages(db,[sample("https://example.org/","Pencils and pens")]);
    expect(comparePublicCatalog(db,inputs(),now).status).toBe("no_catalog_matches");
    expect(comparePublicCatalog(db,{...inputs(),pages:[]},now).status).toBe("no_query_signals");
  } finally {db.close();}
});
it("rejects nonpublic and parameterized URLs instead of indexing private links",()=>{
  for(const url of ["https://127.0.0.1/","https://a.local/","https://a.dev/?token=q","https://user:pass@a.dev/","http://a.dev/"])
    expect(catalogUrl(url)).toBeNull();
});
it("matches normalized Arabic words with or without diacritics",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    replaceCatalogPages(db,[sample("https://a.org/","فَحص المواقع")]);
    expect(comparePublicCatalog(db,inputs(["فحص المواقع"]),now).results[0].signals[0].terms).toEqual(["فحص","المواقع"]);
  } finally {db.close();}
});
