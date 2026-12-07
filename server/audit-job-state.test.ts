import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import type { Audit } from "../lib/types.ts";
import { exampleAudit } from "./test-audit.ts";

it("keeps final audit states, partial evidence and ownership consistent", async () => {
  const dir=mkdtempSync(join(tmpdir(),"siteradar-job-state-"));
  vi.stubEnv("DATA_DIR", dir);
  const {db, saveAudit, getAudit, claimAudit, cancelOwnedAudit, recoverInterruptedAudit}=await import("./db.ts");
  const make=(id:string,status:Audit["status"]):Audit=>({...exampleAudit,id,status,ownerId:"owner-a", synthetic:false});
  try {
    saveAudit(make("cancel-running","queued"));
    saveAudit(make("complete-before-cancel","completed"));
    const running=claimAudit()!;
    expect(running.id).toBe("cancel-running");
    expect(running.startedAt).toBeTruthy();
    expect(cancelOwnedAudit(running.id,"owner-b")).toBeNull();
    expect(getAudit(running.id)?.status).toBe("running");
    expect(cancelOwnedAudit("complete-before-cancel","owner-a")?.status).toBe("completed");
    const cancelled=cancelOwnedAudit(running.id,"owner-a")!;
    expect(cancelled).toMatchObject({status:"cancelled", pages:running.pages, startedAt:running.startedAt, finishedAt:expect.any(String)});
    const repeated=cancelOwnedAudit(running.id,"owner-a");
    expect(repeated?.finishedAt).toBe(cancelled.finishedAt);
    expect(repeated?.events).toEqual(cancelled.events);
    saveAudit({...running,status:"completed"});
    expect(getAudit(running.id)?.status).toBe("cancelled");

    saveAudit(make("interrupt","running"));
    saveAudit(make("queue-stays","queued"));
    expect(recoverInterruptedAudit("interrupt")).toMatchObject({
      status:"failed",pages:exampleAudit.pages,finishedAt:expect.any(String),
      error:expect.stringContaining("Worker restarted"),
      events:[{time:expect.any(String),message:expect.stringContaining("Worker restarted")}],
    });
    saveAudit(make("interrupt","running"));
    expect(getAudit("interrupt")?.status).toBe("failed");
    expect(recoverInterruptedAudit("queue-stays")?.status).toBe("queued");
    expect(cancelOwnedAudit("queue-stays","owner-a")?.status).toBe("cancelled");
  } finally {
    db.close();
    delete (globalThis as typeof globalThis & {radarDb?:unknown}).radarDb;
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
});
