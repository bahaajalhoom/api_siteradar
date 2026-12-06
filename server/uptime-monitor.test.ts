import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SafeResponse } from "./safe-fetch.ts";
import { createUptimeMonitor, type UptimeControl } from "./uptime-monitor.ts";

const minute = 60_000;
const origin = "https://example.test";
const enabled = { enabled: true, consent: true, minutes: 15 } as const;
const response = (status = 200): SafeResponse => ({ url: origin + "/", status, headers: {}, body: "" });

describe("uptime monitor foundation", () => {
  let db: DatabaseSync;
  let now: number;
  function project(id: string, owner = "owner", authorized = true, url = origin + "/docs?q=ignored") {
    db.prepare("INSERT INTO projects VALUES(?,?,?,?)").run(id, owner, new URL(url).origin, JSON.stringify({ authorized, url }));
  }
  beforeEach(() => {
    now = Date.parse("2026-12-01T00:00:00Z");
    db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY, owner_id TEXT, origin TEXT, config TEXT)");
    project("p");
  });
  afterEach(() => db.close());

  it("requires project ownership, stored consent and explicit enabling; never polls an arbitrary URL", async () => {
    const request = vi.fn(async () => response());
    const monitor = createUptimeMonitor(db, { request, clock: () => now });
    expect(monitor.get("different-owner", "p")).toBeNull();
    expect(monitor.configure("different-owner", "p", enabled)).toBeNull();
    expect(monitor.configure("owner", "p", { ...enabled, consent: false } as unknown as UptimeControl)).toBeNull();
    expect(monitor.configure("owner", "p", { ...enabled, minutes: 1 } as unknown as UptimeControl)).toBeNull();
    project("not-authorized","owner",false);
    expect(monitor.configure("owner","not-authorized",enabled)).toBeNull();
    project("plain","owner",true,"http://example.test/");
    expect(monitor.configure("owner","plain",enabled)).toBeNull();

    const settings = monitor.configure("owner","p",enabled);
    expect(settings).toMatchObject({ enabled: true, minutes: 15, nextAt: "2026-12-01T00:15:00.000Z" });
    now += 5 * minute;
    expect(monitor.configure("owner","p",enabled)).toEqual(settings);
    expect(await monitor.tick()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    now += 10 * minute;
    expect(await monitor.tick()).toMatchObject({ sample:{ outcome:"up", httpStatus:200 } });
    expect(request).toHaveBeenCalledExactlyOnceWith(origin + "/", origin, 0, expect.any(Function));
  });

  it("distinguishes a real HTTP failure from unavailable and timed-out observations", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(response(503))
      .mockRejectedValueOnce(new Error("Could not connect"))
      .mockRejectedValueOnce(new Error("Request timed out after 12 seconds."));
    const monitor = createUptimeMonitor(db, { request, clock: () => now });
    monitor.configure("owner", "p", enabled);
    for (const [outcome,httpStatus] of [["http_error",503], ["unavailable",null], ["timeout",null]]) {
      now += 15 * minute;
      expect(await monitor.tick()).toMatchObject({ sample:{ outcome,httpStatus } });
    }
    expect(monitor.get("owner", "p")?.samples.map(item => item.outcome)).toEqual(["timeout","unavailable","http_error"]);
  });

  it("claims once, discards in-flight results after pause, and resumes a fresh schedule", async () => {
    const controlled: { resolve?: (value: SafeResponse) => void } = {};
    const request = vi.fn(() => new Promise<SafeResponse>(resolve => { controlled.resolve = resolve; }));
    const first = createUptimeMonitor(db,{ request, clock: () => now });
    const second = createUptimeMonitor(db,{ request, clock: () => now });
    first.configure("owner","p",enabled);
    now += 15 * minute;
    const pending = first.tick();
    expect(await second.tick()).toBeNull();
    expect(first.configure("owner","p",{ enabled:false })).toMatchObject({ enabled:false, nextAt:null });
    controlled.resolve?.(response());
    expect(await pending).toBeNull();
    expect(first.get("owner","p")?.samples).toEqual([]);
    expect(first.configure("owner","p",enabled)).toMatchObject({ enabled:true, nextAt:"2026-12-01T00:30:00.000Z" });
  });

  it("pauses silently when stored permission is revoked before running", async () => {
    const request = vi.fn(async () => response());
    const monitor = createUptimeMonitor(db,{ request,clock:() => now });
    monitor.configure("owner","p",enabled);
    db.prepare("UPDATE projects SET config=? WHERE id='p'").run(JSON.stringify({ authorized:false,url:origin }));
    now += 15 * minute;
    expect(await monitor.tick()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(monitor.get("owner","p")).toMatchObject({ enabled:false, nextAt:null, samples:[] });
  });

  it("records an outer timeout and blocks further dispatch until that network operation settles", async () => {
    const controlled: { resolve?: (value: SafeResponse) => void; allows?: (url: string) => boolean } = {};
    const request = vi.fn((url: string, origin: string, redirects?: number, allows?: (url: string) => boolean) =>
      new Promise<SafeResponse>(resolve => { controlled.resolve = resolve; controlled.allows = allows; }));
    const monitor = createUptimeMonitor(db,{ request, clock: () => now, deadlineMs:2 });
    monitor.configure("owner","p",enabled);
    now += 15 * minute;
    expect(await monitor.tick()).toMatchObject({ sample:{ outcome:"timeout", httpStatus:null } });
    expect(controlled.allows?.(origin)).toBe(false);
    now += 15 * minute;
    expect(await monitor.tick()).toBeNull();
    controlled.resolve?.(response());
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(request).toHaveBeenCalledTimes(1);
    expect(await monitor.tick()).toMatchObject({ sample:{ outcome:"timeout" } });
    controlled.resolve?.(response());
  });

  it("does not expand a past consent grant to a changed project origin", async () => {
    const request = vi.fn(async () => response());
    const monitor = createUptimeMonitor(db,{ request, clock:() => now });
    monitor.configure("owner","p",enabled);
    const next = "https://different.example";
    db.prepare("UPDATE projects SET origin=?, config=? WHERE id='p'").run(next, JSON.stringify({authorized:true,url:next}));
    now += 15 * minute;
    expect(await monitor.tick()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(monitor.get("owner","p")).toMatchObject({ enabled:false, nextAt:null });
  });

  it("caps registered monitors and retains only the latest 96 samples per authorized project", async () => {
    const request = vi.fn(async () => response());
    const monitor = createUptimeMonitor(db,{ request, clock:() => now });
    monitor.configure("owner","p",enabled);
    for (let i = 0; i < 9; i++) {
      project("c"+i);
      expect(monitor.configure("owner","c"+i,enabled)).not.toBeNull();
      monitor.configure("owner","c"+i,{ enabled:false });
    }
    for (let i = 0; i < 9; i++) monitor.configure("owner","c"+i,enabled);
    project("exceeds");
    expect(monitor.configure("owner","exceeds",enabled)).toBeNull();
    for (let i = 0; i < 9; i++) monitor.configure("owner","c"+i,{ enabled:false });
    for (let i = 0; i < 99; i++) {
      now += 15 * minute;
      await monitor.tick();
    }
    const settings = monitor.get("owner","p");
    expect(settings?.samples).toHaveLength(96);
    expect(settings?.samples[0].at).toBe(new Date(now).toISOString());
    expect(db.prepare("SELECT count(*) AS n FROM uptime_samples").get()).toMatchObject({ n:96 });
  });
});
