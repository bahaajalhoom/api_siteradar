import { expect, it, vi } from "vitest";
import { auditV2FieldData } from "./audit-v2-field.ts";

const origin="https://example.test";
const formFactor="PHONE";
const period={firstDate:{year:2026,month:11,day:3},lastDate:{year:2026,month:11,day:30}};
it("uses only origin-level device-specific field values and retains their period", async () => {
  const fetcher=vi.fn().mockResolvedValue(Response.json({record:{key:{origin,formFactor},collectionPeriod:period,
    metrics:{largest_contentful_paint:{percentiles:{p75:1710}},cumulative_layout_shift:{percentiles:{p75:"0.08"}}}}}));
  const report=await auditV2FieldData(origin,"Mobile",{key:"test-fixture",fetch:fetcher});
  expect(report).toEqual({source:"CrUX",kind:"field",origin,formFactor,from:"2026-11-03",to:"2026-11-30",lcp:1710,cls:0.08,inp:null});
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({origin,formFactor});
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("leaves missing or wrong-context data unknown and skips without a configured key", async () => {
  const fetcher=vi.fn().mockResolvedValue(Response.json({record:{key:{origin,formFactor:"DESKTOP"},collectionPeriod:period,
    metrics:{interaction_to_next_paint:{percentiles:{p75:185}}}}}));
  expect(await auditV2FieldData(origin,"Mobile",{key:"",fetch:fetcher})).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
  expect(await auditV2FieldData(origin,"Mobile",{key:"test-fixture",fetch:fetcher})).toBeUndefined();
});
