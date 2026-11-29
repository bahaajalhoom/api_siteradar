import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { initArchiveBacklinks, queryArchiveBacklinks } from "../server/archive-backlinks.ts";
import { importArchiveBacklinks } from "./import-archive-backlinks.ts";

function warc(body: string | Buffer, type = "metadata") {
  const content = typeof body === "string" ? Buffer.from(body) : body;
  return Buffer.concat([
    Buffer.from(`WARC/1.0\r\nWARC-Type: ${type}\r\nContent-Type: application/json\r\nContent-Length: ${content.length}\r\n\r\n`),
    content,
    Buffer.from("\r\n\r\n"),
  ]);
}

function wat(date: string, source: string, urls: string[], id = date, base?: string) {
  return warc(JSON.stringify({
    Envelope: {
      "WARC-Header-Metadata": {
        "WARC-Type": "response", "WARC-Target-URI": source, "WARC-Date": date, "WARC-Record-ID": `<urn:test:${id}>`,
      },
      "Payload-Metadata": {
        "HTTP-Response-Metadata": {
          "HTML-Metadata": {
            Head: base ? { Base: base } : undefined,
            Links: [
              { path: "IMG@/src", url: "https://example.com/image" },
              { path: "LINK@/href", url: "https://example.com/canonical" },
              ...urls.map(url => ({ path: "A@/href", url, text: " Café ", rel: "nofollow" })),
              null,
            ],
          },
        },
      },
    },
  }, null, 2));
}

it("imports selected hosts from concatenated WAT members, preserving evidence across replays and out-of-order captures", async () => {
  const directory = mkdtempSync(join(tmpdir(), "archive-backlinks-"));
  const db = new DatabaseSync(":memory:");
  try {
    const first = join(directory, "earlier.warc.wat.gz");
    const last = join(directory, "later.warc.wat.gz");
    const source = "http://referrer.example/page";
    const target = "https://www.example.com/path";
    const feb = "2024-02-02T04:05:06Z";
    writeFileSync(first, gzipSync(wat("2024-01-01T03:00:00Z", source, [target], "first")));
    writeFileSync(last, Buffer.concat([
      gzipSync(warc("warcinfo", "warcinfo")),
      gzipSync(warc("invalid json")),
      gzipSync(warc(Buffer.alloc(8 * 1024 * 1024 + 1))),
      gzipSync(wat(feb, source, [
        target + "#section", target, "//www.example.com/path",
        "/path", "https://example.com.evil/path",
        "https://u:p@example.com/private", "https://example.com/?secret=abc",
      ], "last", "https://blog.example.com/subdir/")),
      gzipSync(wat(feb, "https://www.example.com/self", [target])),
      gzipSync(wat("2024-02-02T20:00:00Z", "https://elsewhere.example/", [target])),
      gzipSync(wat("2024-02-30T04:05:06Z", "https://invalid.example/", [target])),
      gzipSync(wat(feb, "https://referrer.example/private?q=x", [target])),
    ]));
    const stats = await importArchiveBacklinks(db, ["WWW.Example.com", "blog.example.com"], [last, first]);
    expect(stats).toMatchObject({ invalidJson: 1, oversizedRecords: 1 });
    await importArchiveBacklinks(db, ["example.com", "blog.example.com"], [last, first]);

    const report = queryArchiveBacklinks(db, "example.com");
    expect(report.summary).toEqual({
      observedLinks: 2, referringHosts: 2,
      firstObservedAt: "2024-01-01T03:00:00.000Z", lastObservedAt: "2024-02-02T20:00:00.000Z",
    });
    expect(report.history).toEqual([
      { date: "2024-02-02", observedLinks: 2 }, { date: "2024-01-01", observedLinks: 1 },
    ]);
    expect(report.links.find(link => link.source === source)).toEqual({
      source, sourceHost: "referrer.example", target, anchor: "Café", rel: "nofollow",
      firstObservedAt: "2024-01-01T03:00:00.000Z", lastObservedAt: "2024-02-02T04:05:06.000Z",
      firstObservation: { watFile: "earlier.warc.wat.gz", watRecord: 1, warcRecordId: "<urn:test:first>" },
      lastObservation: { watFile: "later.warc.wat.gz", watRecord: 4, warcRecordId: "<urn:test:last>" },
    });
    expect(queryArchiveBacklinks(db, "blog.example.com").summary.observedLinks).toBe(1);
    expect(queryArchiveBacklinks(db, "example.com.evil").summary.observedLinks).toBe(0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("bounds history and preserves the earliest capture when a pruned date is reimported", async () => {
  const directory = mkdtempSync(join(tmpdir(), "archive-backlinks-"));
  const db = new DatabaseSync(":memory:");
  try {
    const file = join(directory, "many.wat.gz");
    const source = "https://referrer.example/";
    const target = "https://example.com/";
    const dates = Array.from({ length: 110 }, (_, i) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString());
    writeFileSync(file, gzipSync(Buffer.concat([...dates].reverse().map(date => wat(date, source, [target])))));
    await importArchiveBacklinks(db, ["example.com"], [file, file]);
    expect(db.prepare("SELECT count(*) AS count FROM archive_backlink_dates").get()).toMatchObject({ count: 90 });
    const report = queryArchiveBacklinks(db, "example.com");
    expect(report.history).toHaveLength(90);
    expect(report.history.at(-1)?.date).toBe(dates[20].slice(0, 10));
    expect(report.links[0].firstObservedAt).toBe(dates[0]);
    expect(report.links[0].lastObservedAt).toBe(dates.at(-1));
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("counts all imported links while bounding returned rows", async () => {
  const directory = mkdtempSync(join(tmpdir(), "archive-backlinks-"));
  const db = new DatabaseSync(":memory:");
  try {
    const file = join(directory, "wide.wat.gz");
    const urls = Array.from({ length: 260 }, (_, i) => `https://example.com/page-${i}`);
    writeFileSync(file, gzipSync(wat("2024-01-01T00:00:00Z", "https://referrer.example/", urls)));
    await importArchiveBacklinks(db, ["example.com"], [file]);
    const report = queryArchiveBacklinks(db, "example.com");
    expect(report.summary).toMatchObject({ observedLinks: 260, referringHosts: 1 });
    expect(report.links).toHaveLength(100);
    expect(report.history).toEqual([{ date: "2024-01-01", observedLinks: 260 }]);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("rejects absent filters, remote paths, and broken WARC framing", async () => {
  const db = new DatabaseSync(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "archive-backlinks-"));
  try {
    const broken = join(directory, "broken.wat.gz");
    writeFileSync(broken, gzipSync(warc("payload").subarray(0, -8)));
    await expect(importArchiveBacklinks(db, [], [broken])).rejects.toThrow(/target/i);
    await expect(importArchiveBacklinks(db, ["example.com"], ["https://example.com/data.wat.gz"])).rejects.toThrow(/local/i);
    await expect(importArchiveBacklinks(db, ["example.com"], [broken])).rejects.toThrow(/truncated/i);
    initArchiveBacklinks(db);
    expect(queryArchiveBacklinks(db, "example.com")).toMatchObject({
      summary: { observedLinks: 0, referringHosts: 0, firstObservedAt: null, lastObservedAt: null },
      links: [], history: [],
    });
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("runs the CLI against the configured local backend database", () => {
  const directory = mkdtempSync(join(tmpdir(), "archive-backlinks-cli-"));
  try {
    const file = join(directory, "cli.wat.gz");
    writeFileSync(file, gzipSync(wat("2024-01-01T00:00:00Z", "https://referrer.example/", ["https://example.com/"])));
    const result = spawnSync(process.execPath, ["scripts/import-archive-backlinks.ts", "--target", "example.com", file], {
      env: { ...process.env, DATA_DIR: directory }, encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const db = new DatabaseSync(join(directory, "siteradar.sqlite"), { readOnly: true });
    try {
      expect(queryArchiveBacklinks(db, "example.com").summary.observedLinks).toBe(1);
      expect(db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='public_backlinks'").get())
        .toMatchObject({ count: 0 });
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
