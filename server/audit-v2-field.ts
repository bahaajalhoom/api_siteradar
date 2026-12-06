import { z } from "zod";
import type { AuditV2Report } from "../lib/audit-v2.ts";

const calendar = z.object({year:z.number().int(),month:z.number().int(),day:z.number().int()});
const response = z.object({record:z.object({
  key:z.object({origin:z.string(),formFactor:z.string()}),
  collectionPeriod:z.object({firstDate:calendar,lastDate:calendar}),
  metrics:z.record(z.string(),z.object({percentiles:z.object({p75:z.union([z.number(),z.string()])}).optional()})),
})});
const meters = ["largest_contentful_paint","interaction_to_next_paint","cumulative_layout_shift"];
function validDate(parts:z.infer<typeof calendar>) {
  const raw = [parts.year,String(parts.month).padStart(2,"0"),String(parts.day).padStart(2,"0")].join("-");
  const date=new Date(raw);
  return Number.isFinite(+date) && date.toISOString().slice(0,10)===raw ? raw : null;
}
export async function auditV2FieldData(origin:string, device:string, options: {key?:string; fetch?:typeof fetch} = {}):
Promise<AuditV2Report["fieldPerformance"]> {
  const key=options.key ?? process.env.AUDIT_V2_CRUX_API_KEY;
  if (!key) return undefined;
  const formFactor=device.toLowerCase()==="mobile" ? "PHONE" : device.toLowerCase()==="desktop" ? "DESKTOP" : null;
  if (!formFactor) return undefined;
  try {
    const endpoint=new URL("https://chromeuxreport.googleapis.com/v1/records:queryRecord");
    endpoint.searchParams.set("key",key);
    const result=await (options.fetch ?? fetch)(endpoint,{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(8000),headers:{"Content-Type":"application/json"},
      body:JSON.stringify({origin,formFactor,metrics:meters}),
    });
    if (!result.ok) return undefined;
    const {record}=response.parse(await result.json());
    if (record.key.origin.replace(/\/$/,"")!==origin || record.key.formFactor!==formFactor) return undefined;
    const from=validDate(record.collectionPeriod.firstDate), to=validDate(record.collectionPeriod.lastDate);
    if (!from || !to || from>to) return undefined;
    const value = (metric:string) => {
      const raw=record.metrics[metric]?.percentiles?.p75;
      const number = typeof raw==="string" && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
      return typeof number==="number" && Number.isFinite(number) && number>=0 ? number : null;
    };
    const [lcp,inp,cls]=meters.map(value);
    if (lcp===null && inp===null && cls===null) return undefined;
    return {source:"CrUX",kind:"field",origin,formFactor,from,to,lcp,inp,cls};
  } catch { return undefined; }
}
