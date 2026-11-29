import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import {
  archiveBacklinkWriter, archiveHost, archiveTargetHost, type ArchiveObservation,
} from "../server/archive-backlinks.ts";

const maxHeaderBytes = 32 * 1024;
const maxRecordBytes = 8 * 1024 * 1024;
const maxUrlLength = 2048;
const batchSize = 250;

type WatRecord = { ordinal: number; oversized: boolean; body: Buffer | null };

function warcHeader(header: string) {
  const [version, ...lines] = header.split(/\r?\n/);
  if (!/^WARC\/1\.[01]$/.test(version)) throw new Error("Invalid WARC version or record boundary.");
  const fields = new Map<string, string>();
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator < 1) continue;
    const name = line.slice(0, separator).toLowerCase();
    if (name === "content-length" && fields.has(name)) throw new Error("Duplicate WARC Content-Length.");
    fields.set(name, line.slice(separator + 1).trim());
  }
  const size = fields.get("content-length") ?? "";
  if (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size))) throw new Error("Invalid WARC Content-Length.");
  return {
    size: Number(size),
    json: fields.get("warc-type")?.toLowerCase() === "metadata"
      && /^application\/json(?:\s*;|$)/i.test(fields.get("content-type") ?? ""),
  };
}

async function* watRecords(chunks: AsyncIterable<Buffer>): AsyncGenerator<WatRecord> {
  let header: Buffer = Buffer.alloc(0);
  let remaining = 0;
  let body: Buffer | null = null;
  let oversized = false;
  let ordinal = 0;
  for await (const chunk of chunks) {
    let bytes = chunk;
    while (bytes.length > 0) {
      if (remaining === 0) {
        // Drop WARC separators, including separators split across gunzip chunks.
        if (header.length === 0) {
          let start = 0;
          while (bytes[start] === 13 || bytes[start] === 10) start++;
          bytes = bytes.subarray(start);
          if (bytes.length === 0) break;
        }
        const buffered = header.length ? Buffer.concat([header, bytes]) : bytes;
        const prefix = buffered.subarray(0, maxHeaderBytes + 4);
        const crlf = prefix.indexOf("\r\n\r\n");
        const lf = prefix.indexOf("\n\n");
        const useLf = lf !== -1 && (crlf === -1 || lf < crlf);
        const boundary = useLf ? lf : crlf;
        if (boundary === -1) {
          if (buffered.length > maxHeaderBytes + 3) throw new Error("WARC header exceeds 32 KiB.");
          header = buffered;
          break;
        }
        if (boundary > maxHeaderBytes) throw new Error("WARC header exceeds 32 KiB.");
        const record = warcHeader(buffered.subarray(0, boundary).toString("latin1"));
        bytes = buffered.subarray(boundary + (useLf ? 2 : 4));
        header = Buffer.alloc(0);
        ordinal++;
        remaining = record.size;
        oversized = record.json && record.size > maxRecordBytes;
        body = record.json && !oversized ? Buffer.allocUnsafe(record.size) : null;
      }

      const take = Math.min(remaining, bytes.length);
      if (body) bytes.copy(body, body.length - remaining, 0, take);
      remaining -= take;
      bytes = bytes.subarray(take);
      if (remaining === 0) yield { ordinal, oversized, body };
    }
  }
  if (header.length || remaining) throw new Error("Truncated WARC record.");
  if (ordinal === 0) throw new Error("Input contains no WARC records.");
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function archiveUrl(value: unknown, base?: URL) {
  if (typeof value !== "string" || value.length > maxUrlLength || !value.trim()) return null;
  const url = URL.parse(value, base);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
  return url;
}

function linkUrl(url: URL | null) {
  if (!url || url.search) return null;
  url.hash = "";
  url.search = "";
  return url.href.length <= maxUrlLength ? url : null;
}

function observedAt(value: unknown) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return null;
  const iso = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
  const milliseconds = Date.parse(iso);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === iso ? iso : null;
}

function linkText(value: unknown, limit: number) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : null;
}

function* observations(json: unknown, targets: Set<string>, watFile: string, watRecord: number): Generator<ArchiveObservation> {
  const envelope = object(object(json)?.Envelope);
  const warc = object(envelope?.["WARC-Header-Metadata"]);
  if (warc?.["WARC-Type"] !== "response") return;
  const source = linkUrl(archiveUrl(warc["WARC-Target-URI"]));
  const at = observedAt(warc["WARC-Date"]);
  if (!source || !at) return;

  const payload = object(envelope?.["Payload-Metadata"]);
  const response = object(payload?.["HTTP-Response-Metadata"]);
  const html = object(response?.["HTML-Metadata"]);
  const links = html?.Links;
  if (!Array.isArray(links)) return;
  const base = archiveUrl(object(html?.Head)?.Base, source) ?? source;
  const sourceHost = archiveHost(source.hostname);
  const recordId = warc["WARC-Record-ID"];
  const warcRecordId = typeof recordId === "string" && recordId.length > 0 && recordId.length <= 256 ? recordId : null;
  const provenance = { watFile, watRecord, warcRecordId };
  const seen = new Set<string>();

  for (const value of links) {
    const link = object(value);
    if (link?.path !== "A@/href" && link?.path !== "A@href") continue;
    const target = linkUrl(archiveUrl(link.url, base));
    if (!target) continue;
    const targetHost = archiveHost(target.hostname);
    if (targetHost === sourceHost || !targets.has(targetHost) || seen.has(target.href)) continue;
    seen.add(target.href);
    yield {
      source: source.href, sourceHost, target: target.href, targetHost,
      anchor: linkText(link.text, 200), rel: linkText(link.rel, 120), observedAt: at, provenance,
    };
  }
}

function selectInputs(hostnames: string[], files: string[]) {
  if (hostnames.length === 0) throw new Error("Specify at least one --target hostname.");
  const targets = new Set(hostnames.map(archiveTargetHost));
  if (files.length === 0 || files.some(file => !/\.wat\.gz$/i.test(file) || /^[a-z][a-z\d+.-]*:\/\//i.test(file))) {
    throw new Error("Select one or more local .wat.gz files.");
  }
  return targets;
}

export async function importArchiveBacklinks(db: DatabaseSync, hostnames: string[], files: string[]) {
  const targets = selectInputs(hostnames, files);
  const write = archiveBacklinkWriter(db);
  const stats = { files: 0, records: 0, oversizedRecords: 0, invalidJson: 0, matchedObservations: 0 };
  for (const file of files) {
    const watFile = basename(file);
    const batch: ArchiveObservation[] = [];
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Input must be a regular file.");
      await pipeline(handle.createReadStream({ autoClose: false }), createGunzip(), async chunks => {
        for await (const record of watRecords(chunks)) {
          stats.records++;
          if (record.oversized) stats.oversizedRecords++;
          if (!record.body) continue;
          let json: unknown;
          try {
            json = JSON.parse(record.body.toString("utf8"));
          } catch {
            stats.invalidJson++;
            continue;
          }
          for (const row of observations(json, targets, watFile, record.ordinal)) {
            batch.push(row);
            stats.matchedObservations++;
            if (batch.length === batchSize) {
              write(batch);
              batch.length = 0;
            }
          }
        }
      });
      write(batch);
      stats.files++;
    } catch (error) {
      throw new Error(`${watFile}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      await handle.close();
    }
  }
  return stats;
}

const usage = "Usage: node scripts/import-archive-backlinks.ts --target example.com [--target other.example] file.wat.gz [more.wat.gz ...]";

async function main(args: string[]) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(usage);
    return;
  }
  const hosts: string[] = [];
  const files: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--target") hosts.push(args[++index] ?? "");
    else if (args[index].startsWith("-")) throw new Error(usage);
    else files.push(args[index]);
  }
  selectInputs(hosts, files);
  const { db } = await import("../server/db.ts");
  try {
    console.log(JSON.stringify(await importArchiveBacklinks(db, hosts, files)));
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
