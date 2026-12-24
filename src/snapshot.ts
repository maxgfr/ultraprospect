// Bulk open data, ingested once and read locally.
//
// Two of the registers this tool needs publish everything they have as one large
// file and nothing at all as a queryable API:
//
//   * Companies House's Free Company Data Product — 470 MB of zipped CSV, a new
//     snapshot every month, no key and no registration. It is the reason the
//     United Kingdom can be enumerated at all without a credential.
//   * OffeneRegister's German export — 260 MB of bzip2'd JSON Lines. Its SQL API
//     is gone (the Datasette answers 502), and the file is what remains.
//
// Neither belongs on a per-run path, so neither is on one. `ingest` fetches and
// indexes once into the cache; every query after that is local. The command says
// what it is about to download BEFORE downloading it, because a tool that quietly
// pulls half a gigabyte has misled somebody about what running it costs.
//
// THE LAYOUT IS TWO BUCKET SETS, NOT AN OFFSET INDEX.
//
// A locality index and an identifier index, each 256 shards of JSON Lines, keyed
// by a hash of the normalised key. A query reads exactly one shard — a few
// megabytes, one linear scan, no seeking. The obvious alternative, one data file
// plus a map of byte offsets, needs an index holding an entry per record: five
// million of them for Germany, tens of megabytes of JSON to parse before
// answering anything, and a seek per hit. Two flat passes over a small file beat
// that, and the code is short enough to be obviously correct.
//
// EACH STORED RECORD CARRIES ITS OWN KEYS. The identifiers a record is findable
// by are known at ingest time, so they are written beside it rather than
// re-derived at read time from a guessed list of `national` field names. The
// first version guessed, and the guess held for exactly as long as two connectors
// happened to use the same field names: Estonia files a `vatNumber` and a
// `registerCode`, neither of which was on the list, so its VAT numbers resolved to
// nothing at all while every lookup looked healthy.
//
// ONLY THE LOCALITY INDEX HOLDS RECORDS. The identifier index holds pointers —
// `{k: idKey, l: localityKey}` — and that asymmetry is not a micro-optimisation.
// The first version stored the full record in both, and because the German export
// is findable under two identifiers (court-qualified and bare), it wrote every
// record three times: MEASURED at 10.7 GB for one country. Pointers bring that to
// about a quarter of it, at the cost of a second small scan per lookup.
//
// Records are mapped to `RegistryRecord` AT INGEST TIME rather than stored raw,
// and stored WITHOUT fields derivable from the ones beside them. Both matter at
// five million rows: the mapper runs once per snapshot instead of once per query,
// and a record that repeats its own register number four times costs a gigabyte
// to say the same thing.
import * as fs from "node:fs";
import { createReadStream, createWriteStream, linkSync } from "node:fs";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { cacheDir, fnv1a64, isNoWrite, slugify } from "./engine.js";
import { bunzip2Blocks } from "./bunzip2.js";
import { openZipMember, zipEntries } from "./zip.js";
import { politeUa } from "./net.js";
import { VERSION } from "./version.js";
import type { RegistryRecord } from "./registry/types.js";

/** 256 shards: small enough that one scan is cheap, few enough to list at a glance. */
const BUCKETS = 256;

/**
 * The version of the ON-DISK LAYOUT, bumped whenever a stored line changes shape.
 *
 * Separate from the package version, and that separation is the whole point. A
 * cache is stale the moment the code that would have written it differs — but the
 * package version does not move between commits, so two mapper changes inside one
 * unreleased version left caches that a `toolVersion` comparison called current.
 * Found by verifying the real indexes: two of three held lines written before
 * identifier keys were stored beside each record, so `verifyId` could not have
 * found anything in them, and nothing said so.
 *
 * Bump this when the stored line changes: a new field, a renamed one, a different
 * nesting. Not for a mapper that only changes a VALUE — that is what re-ingesting
 * on a fresh source handles.
 *
 *   1  { l, r }            the first layout
 *   2  { l, k[], r }       identifier keys stored beside the record
 */
const LAYOUT_VERSION = 2;

export type SnapshotFormat = "jsonl.bz2" | "csv.zip";

/** One ingested row: the mapped record, plus every key it must be findable under. */
export interface SnapshotRow {
  record: RegistryRecord;
  /**
   * Every locality this record should be findable under. Absent means it is only
   * findable by id.
   *
   * A LIST because administrative geography is a hierarchy in some registers and
   * a flat name in others. Estonia files a company under "Pirita linnaosa,
   * Tallinn, Harju maakond" — district, city, county — so a sweep of "Tallinn"
   * finds nothing unless every level is indexed. The UK's post town is one name
   * and passes a single-element list.
   */
  localities?: string[];
  /** Identifiers a legal notice might publish. Normalised on the way in and out. */
  ids: string[];
}

export interface SnapshotSource {
  format: SnapshotFormat;
  /**
   * Candidate URLs, best first.
   *
   * A list rather than a string because a monthly product is not published on the
   * first of the month: Companies House says "within 5 working days of the
   * previous month end", so the current month's file 404s for up to a week and
   * the previous one is the right answer during it.
   */
  urls(now: Date): string[];
  /** Optional authoritative listing for sources whose file names change. */
  discoverUrls?(now: Date): Promise<string[]>;
  /** The attribution that must travel with any record from this snapshot. */
  licence: string;
  /** The data's own vintage, where the export has one. A per-record `asOf` wins. */
  vintage?: string;
  /**
   * Should records from this source be DATED?
   *
   * Default true, and off only for a source rebuilt often enough that its records
   * are simply current. `asOf` makes the gate demand the date in every write-up and
   * makes the report open on a banner — worth it for a German record from 2018,
   * noise for an Estonian one rebuilt this morning. And noise is not harmless: a
   * banner that fires on data one day old is a banner readers learn to skip, which
   * is exactly what must not happen to the German one.
   */
  datesRecords?: boolean;
  /** Field separator, for the registers that do not use a comma. Estonia uses ";". */
  delimiter?: string;
  /** Roughly what a download costs, for the sentence printed before it starts. */
  approxBytes: number;
  /** Roughly what the INDEX costs on disk, which is the larger of the two numbers. */
  approxDiskBytes?: number;
  /** Map one row — a parsed JSON object, or a CSV record keyed by column name. */
  parse(row: any): SnapshotRow | undefined;
}

/** Prefer currently advertised files, retaining deterministic fallback candidates. */
export async function snapshotUrls(source: SnapshotSource, now = new Date()): Promise<string[]> {
  const discovered = (await source.discoverUrls?.(now).catch(() => [])) ?? [];
  return [...new Set([...discovered, ...source.urls(now)])];
}

export interface SnapshotMeta {
  connectorId: string;
  /**
   * The tool version that INDEXED this snapshot.
   *
   * Records are mapped at ingest time, so a fix to a connector's mapper does not
   * reach a cache that was built before it — the cache keeps answering with the
   * old mapping, silently and indefinitely. That is not hypothetical: a UK
   * administrative SIC code was being filed as a NACE section, and correcting the
   * mapper changed nothing for anyone who had already ingested. So the version is
   * stamped and `staleSnapshots()` names the ones that need re-ingesting.
   */
  toolVersion: string;
  /**
   * The on-disk layout the shards were written in.
   *
   * Compared rather than the tool version, because a cache written by a different
   * LAYOUT cannot be read correctly at all, while one written by a different
   * mapper is merely out of date. Absent means layout 1, from before this was
   * recorded.
   */
  layoutVersion?: number;
  sourceUrl: string;
  /** The upstream's own Last-Modified, which is the closest thing to a real vintage. */
  lastModified?: string;
  vintage?: string;
  licence: string;
  ingestedAt: string;
  rows: number;
  /** Rows the connector's own mapper rejected. A high number means the shape moved. */
  skipped: number;
  bytesOnDisk: number;
  /**
   * Set when the ingest was stopped by `--limit` before the end of the file.
   *
   * Such an index is a SAMPLE of the register. Without this a lane sweeping it
   * said "every company the register files there" over the first thousand rows.
   */
  limited?: number;
}

/** What a lane must say about a snapshot that does not hold the whole register. */
export function partialIngestNote(meta: SnapshotMeta | undefined): string | undefined {
  if (meta?.limited === undefined) return undefined;
  return `PARTIAL INGEST: this snapshot was indexed with --limit ${meta.limited}, so it holds the first ${meta.rows} records of the export and not the register. Re-run \`ingest\` without --limit before reading anything as complete.`;
}

const root = () => join(cacheDir(), "snapshots");
const dir = (connectorId: string) => join(root(), connectorId);

/**
 * The key a locality or an identifier is filed under.
 *
 * `slugify` comes from the engine, so "Düsseldorf", "Duesseldorf " and
 * "DÜSSELDORF" land in one place, and a second normaliser cannot drift from the
 * first. Identifiers go through the same function on purpose: "HRB 150148" and
 * "hrb-150148" are one number written twice.
 */
export function snapshotKey(raw: string): string {
  return slugify(raw, { max: 120 });
}

function bucketOf(key: string): string {
  return (Number(fnv1a64(key) % BigInt(BUCKETS)) | 0).toString(16).padStart(2, "0");
}

export function snapshotMeta(connectorId: string): SnapshotMeta | undefined {
  const path = join(dir(connectorId), "meta.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SnapshotMeta;
  } catch {
    return undefined;
  }
}

export function hasSnapshot(connectorId: string): boolean {
  return snapshotMeta(connectorId) !== undefined;
}

/** Every ingested snapshot, for `ingest --list`. */
export function listSnapshots(): SnapshotMeta[] {
  if (!existsSync(root())) return [];
  return readdirSync(root())
    .map((id) => snapshotMeta(id))
    .filter((m): m is SnapshotMeta => Boolean(m))
    .sort((a, b) => a.connectorId.localeCompare(b.connectorId));
}

function directorySize(path: string): number {
  if (!existsSync(path)) return 0;
  let total = 0;
  const walk = (p: string) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const child = join(p, e.name);
      if (e.isDirectory()) walk(child);
      else total += statSync(child).size;
    }
  };
  walk(path);
  return total;
}

/**
 * Lines of a stream, decoded as UTF-8 and split on newlines.
 *
 * The stream is destroyed when the caller stops early. Closing the readline
 * interface — which is all a `break` out of `for await` does — only pauses its
 * input, so a lookup that hit its limit left the shard's ReadStream paused and
 * its file descriptor open: one leaked fd per capped lookup, for the life of
 * the process.
 */
async function* linesOf(stream: Readable): AsyncGenerator<string> {
  const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * A CSV row splitter that honours quotes, doubled quotes and embedded newlines.
 *
 * Companies House's CSV carries commas inside company names and quotes inside
 * addresses, so `split(",")` produces shifted columns — the failure that puts a
 * postcode in the SIC field on a few thousand rows out of five million and is
 * invisible in a spot check. Embedded newlines mean a RECORD can span lines,
 * which is why this yields records rather than mapping lines.
 */
export async function* csvRecords(stream: Readable, delimiter = ","): AsyncGenerator<string[]> {
  let field = "";
  let row: string[] = [];
  let quoted = false;
  let pending = false;
  let atStart = true;

  // A chunk boundary falls on an arbitrary BYTE, and decoding each chunk on its
  // own turns a character split across one into two U+FFFD. An inflate stream
  // hands over about 16 KB at a time, so that is one corrupted name every few
  // hundred rows of an Estonian or German export ("Jõgeva", "Düsseldorf") —
  // still valid text, so nothing downstream could tell. The decoder carries the
  // partial character over instead.
  const decoder = new StringDecoder("utf8");
  // Likewise a `"` that ends a chunk: whether it closes the field or opens a
  // doubled quote depends on a character that has not arrived yet.
  let held = "";

  for await (const chunk of stream) {
    let text = held + (typeof chunk === "string" ? chunk : decoder.write(chunk));
    held = "";
    // A UTF-8 BOM would otherwise become part of the first column's NAME, so every
    // lookup of that column silently returns undefined. Estonia's export has one.
    if (atStart && text.length > 0) {
      text = text.replace(/^\uFEFF/, "");
      atStart = false;
    }
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (quoted) {
        if (c !== '"') {
          field += c;
          continue;
        }
        if (i === text.length - 1) {
          held = c;
          break;
        }
        // A doubled quote is one literal quote; a lone one closes the field.
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
        continue;
      }
      if (c === '"') {
        quoted = true;
        pending = true;
        continue;
      }
      if (c === delimiter) {
        row.push(field);
        field = "";
        pending = true;
        continue;
      }
      if (c === "\n" || c === "\r") {
        if (field.length || row.length || pending) {
          row.push(field);
          yield row;
          row = [];
          field = "";
          pending = false;
        }
        continue;
      }
      field += c;
      pending = true;
    }
  }
  // A quote held back at the very end closed its field; nothing came after it.
  if (field.length || row.length || held) {
    row.push(field);
    yield row;
  }
}

/**
 * The non-empty lines of a byte stream that arrives in arbitrary pieces.
 *
 * One decoder across every piece, for the reason given in `csvRecords`: a bzip2
 * block ends on a byte, not on a character, and a name split across two blocks
 * would otherwise be indexed with two U+FFFD in the middle of it.
 */
export function* decodedLines(chunks: Iterable<Uint8Array>): Generator<string> {
  const decoder = new StringDecoder("utf8");
  let tail = "";
  for (const chunk of chunks) {
    const parts = (tail + decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))).split("\n");
    tail = parts.pop() ?? "";
    for (const line of parts) if (line) yield line;
  }
  tail += decoder.end();
  if (tail.trim()) yield tail;
}

/** Rows of the source, whatever it is packed in. */
async function* rowsOf(source: SnapshotSource, path: string): AsyncGenerator<any> {
  if (source.format === "jsonl.bz2") {
    // Read the compressed file whole (260 MB) and yield decompressed blocks: the
    // OUTPUT is the part that does not fit in memory, not the input.
    const compressed = readFileSync(path);
    for (const line of decodedLines(bunzip2Blocks(compressed))) {
      try {
        yield JSON.parse(line);
      } catch {
        // A single unparseable line is counted as skipped by the caller's
        // mapper, never allowed to end the ingest.
        yield undefined;
      }
    }
    return;
  }

  const entries = await zipEntries(path);
  const csv = entries.find((e) => e.name.toLowerCase().endsWith(".csv"));
  if (!csv) throw new Error(`no CSV member in ${path} (found: ${entries.map((e) => e.name).join(", ") || "nothing"})`);
  let header: string[] | undefined;
  for await (const row of csvRecords(await openZipMember(path, csv), source.delimiter)) {
    if (!header) {
      // Companies House pads its header with spaces after the commas.
      header = row.map((h) => h.trim());
      continue;
    }
    const obj: Record<string, string> = {};
    for (const [i, key] of header.entries()) obj[key] = (row[i] ?? "").trim();
    yield obj;
  }
}

export interface IngestOptions {
  onNote?: (note: string) => void;
  onProgress?: (rows: number) => void;
  /** Stop after this many rows. For tests and for a quick look at a new source. */
  limit?: number;
  /**
   * Index a file already on disk instead of downloading one.
   *
   * Two real uses, not a test hook that leaked: somebody who already has the
   * export (they are large, and mirrored), and the unit suite, which is forbidden
   * from touching the network at all.
   */
  fromFile?: string;
  /** Bytes free where the cache lives. Measured when absent; tests set it. */
  freeBytes?: number;
}

const GB = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;

/**
 * Undefined where it cannot be read: some mounts refuse `statfsSync`, which came
 * in Node 18.15. Hence `fs.`: importing it by name stops every command on 18.14.
 */
function freeBytesAt(path: string): number | undefined {
  try {
    const disk = fs.statfsSync(path);
    return disk.bavail * disk.bsize;
  } catch {
    return undefined;
  }
}

/**
 * Refuse an ingest the disk cannot hold, before it spends the download.
 *
 * Answers whether the new index can be built beside the one already there. When
 * only one of the two fits, the old one has to go first, as its room is counted.
 */
function requireRoom(connectorId: string, source: SnapshotSource, target: string, opts: IngestOptions): boolean {
  const free = opts.freeBytes ?? freeBytesAt(target);
  if (free === undefined) return true;
  // With --limit the index is a sample whose size nobody knows; it is not counted.
  const index = opts.limit ? 0 : (source.approxDiskBytes ?? source.approxBytes * 4);
  const download = opts.fromFile ? 0 : source.approxBytes;
  if (free >= download + index) return true;
  const needed = download + Math.max(0, index - (snapshotMeta(connectorId)?.bytesOnDisk ?? 0));
  if (free >= needed) return false;
  throw new Error(
    `ingest: ${connectorId} needs about ${GB(needed)} under ${cacheDir()} and ${GB(free)} is free. Nothing was downloaded. Free some space (\`ingest --list\` shows what is cached, \`ingest --country <cc> --forget\` deletes one), or point ULTRAPROSPECT_CACHE_DIR at another disk.`,
  );
}

/**
 * Stream a large file to disk.
 *
 * Deliberately `fetch` rather than the engine's `httpGet`. `httpGet` returns the
 * whole body as a Buffer and may cache it — right for an API response, wrong for
 * 470 MB: it would spike memory by half a gigabyte and put the same half gigabyte
 * a second time into a cache meant for pages. The politeness that matters here is
 * the identifying User-Agent, and that is passed explicitly.
 */
async function downloadTo(url: string, path: string): Promise<{ ok: boolean; status: number; lastModified?: string }> {
  const res = await fetch(url, { headers: { "user-agent": politeUa() } });
  if (!res.ok || !res.body) {
    // An error page nobody reads still holds its connection open until it is
    // collected. Cancelled, so trying the next candidate does not leave one
    // dangling per refused URL.
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status };
  }
  try {
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(path));
  } catch (e) {
    // A transfer cut off midway has already written up to hundreds of MB. The
    // file is useless — nothing can index half a bzip2 stream — so it goes.
    rmSync(path, { force: true });
    throw e;
  }
  return { ok: true, status: res.status, lastModified: res.headers.get("last-modified") ?? undefined };
}

/**
 * How old an ingest lock may be before it is presumed abandoned.
 *
 * The German export, the largest, indexes in minutes, not hours. A lock older
 * than this belongs to a run that died without its `finally` — a killed
 * terminal, a power cut — or to a pid that has since been reused.
 */
const INGEST_LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists, it just belongs to somebody else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the connector's ingest lock, or refuse.
 *
 * Two ingests of one connector append into the same 512 shard files, so their
 * records interleave, every one is indexed twice, and whichever finishes last
 * writes a meta.json vouching for the mixture. The lock is created with "wx" —
 * exclusive, so of two racing processes exactly one gets it. Returns the
 * release function.
 */
function takeIngestLock(connectorId: string, target: string): () => void {
  const path = join(target, "ingest.lock");
  const mine = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      return () => {
        // Only ever remove our own lock: one taken over as stale belongs to
        // whoever took it over.
        try {
          if (readFileSync(path, "utf8") === mine) rmSync(path, { force: true });
        } catch {
          // Already gone.
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let holder: { pid?: number; startedAt?: string } = {};
    let age = 0;
    let seen = "";
    try {
      age = Date.now() - statSync(path).mtimeMs;
      seen = readFileSync(path, "utf8");
      holder = JSON.parse(seen);
    } catch {
      // Unreadable or empty: possibly another process between creating the lock
      // and writing it. Not stale on that alone — only by age.
    }
    const dead = typeof holder.pid === "number" && !pidAlive(holder.pid);
    if (dead || age > INGEST_LOCK_MAX_AGE_MS) {
      // TAKEN OVER BY RENAME, and only if it is still the lock judged stale.
      // Removing the path outright let two processes that both saw the same
      // dead holder each delete it — the second deleting the FIRST one's fresh
      // lock — and both go on to ingest. A rename moves one particular file;
      // if what was moved is not what was read, somebody took the lock in
      // between, and it is put back.
      const aside = `${path}.stale-${process.pid}-${Date.now()}`;
      try {
        renameSync(path, aside);
      } catch {
        continue; // Gone already: try to take it.
      }
      let moved = "";
      try {
        moved = readFileSync(aside, "utf8");
      } catch {
        // Unreadable: treated as not the one judged stale.
      }
      if (moved !== seen) {
        try {
          linkSync(aside, path);
        } catch {
          // Somebody holds the path already; theirs stands.
        }
      }
      rmSync(aside, { force: true });
      continue;
    }
    throw new Error(
      `ingest: another ingest of ${connectorId} is already running${holder.pid ? ` (pid ${holder.pid}${holder.startedAt ? `, started ${holder.startedAt}` : ""})` : ""}. Two at once would interleave their shards; wait for it to finish, or delete ${path} if no ingest is running.`,
    );
  }
  throw new Error(`ingest: could not take the ingest lock at ${path}; another ingest of ${connectorId} keeps taking it.`);
}

/** The index IS what `ingest` produces, so with writing off there is nothing it could do, or show. */
export function refuseUnderNoWrite(command: string): void {
  if (!isNoWrite()) return;
  throw Object.assign(
    new Error(`${command} only changes the register cache, so it has no --stdout form (or ULTRAPROSPECT_NO_WRITE=1). Nothing was read, written or deleted.`),
    { exitCode: 2 },
  );
}

/** Where a new index is built while the one it replaces goes on answering. */
const NEXT_INDEX = "next";

/**
 * Fetch a bulk export and index it into the cache.
 *
 * Replaces any previous snapshot for the connector wholesale rather than merging.
 * A monthly product is a new census, not a patch: keeping last month's rows for
 * companies that have since been struck off would make the cache say something
 * neither snapshot ever said.
 */
export async function ingestSnapshot(connectorId: string, source: SnapshotSource, opts: IngestOptions = {}): Promise<SnapshotMeta> {
  refuseUnderNoWrite("ingest");
  const target = dir(connectorId);
  mkdirSync(target, { recursive: true });
  const release = takeIngestLock(connectorId, target);
  try {
    return await ingestLocked(connectorId, source, opts);
  } catch (e) {
    // An index with no meta.json is unusable and `ingest --list` does not see it,
    // so up to several gigabytes would stay on disk with nothing to say so. The
    // download goes in every case: no later run reads it.
    if (!hasSnapshot(connectorId)) for (const sub of ["loc", "id"]) rmSync(join(target, sub), { recursive: true, force: true });
    rmSync(join(target, `download.${source.format.replace(/\./g, "-")}`), { force: true });
    throw e;
  } finally {
    rmSync(join(target, NEXT_INDEX), { recursive: true, force: true });
    release();
  }
}

async function ingestLocked(connectorId: string, source: SnapshotSource, opts: IngestOptions): Promise<SnapshotMeta> {
  const note = opts.onNote ?? (() => {});
  const target = dir(connectorId);
  const download = join(target, `download.${source.format.replace(/\./g, "-")}`);

  const beside = requireRoom(connectorId, source, target, opts);

  // ---- Fetch ----------------------------------------------------------------
  let used: { url: string; lastModified?: string };
  let source_file: string;
  if (opts.fromFile) {
    if (!existsSync(opts.fromFile)) throw new Error(`ingest: ${opts.fromFile} does not exist`);
    used = { url: `file://${opts.fromFile}` };
    source_file = opts.fromFile;
  } else {
    // Both numbers, because the download is the smaller surprise: an index of the
    // whole German register is several gigabytes, and finding that out afterwards
    // is not the same as being told.
    note(
      `ingest: ${connectorId} — about to download roughly ${Math.round(source.approxBytes / 1e6)} MB and index it into about ${GB(source.approxDiskBytes ?? source.approxBytes * 4)} under ${cacheDir()}. This runs once; every query afterwards is local.`,
    );
    const failures: string[] = [];
    let got: { url: string; lastModified?: string } | undefined;
    // The candidate list is tried in order, and a 404 on the first is EXPECTED for
    // a monthly product in the first week of a month rather than a failure.
    for (const url of await snapshotUrls(source)) {
      // A download that fails MIDWAY rejects rather than answering !ok. Uncaught,
      // it escaped this loop: the next candidate — the previous month's file,
      // which is the right answer in the first week of one — was never tried.
      let res: Awaited<ReturnType<typeof downloadTo>>;
      try {
        res = await downloadTo(url, download);
      } catch (e) {
        rmSync(download, { force: true });
        failures.push(`${url} → ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (!res.ok) {
        failures.push(`${url} → HTTP ${res.status}`);
        continue;
      }
      got = { url, lastModified: res.lastModified };
      break;
    }
    if (!got) throw new Error(`ingest: could not download a snapshot for ${connectorId}. Tried: ${failures.join("; ")}`);
    used = got;
    source_file = download;
    note(`ingest: ${used.url} (${(statSync(download).size / 1e6).toFixed(0)} MB${used.lastModified ? `, last modified ${used.lastModified}` : ""})`);
  }

  // ---- Index ----------------------------------------------------------------
  //
  // One open handle per shard per index. 512 handles is well inside every default
  // ulimit, and it is what makes this a single pass over a multi-gigabyte
  // decompressed stream instead of one pass per shard.
  //
  // THE NEW SHARDS ARE BUILT BESIDE THE OLD ONES, which are only replaced by an
  // index that finished: a truncated export used to cost the register that was
  // working. Where the disk holds one of the two, the old one goes first, and
  // that is said.
  //
  // `meta.json` GOES BEFORE ANY SHARD IT DESCRIBES. It is what `hasSnapshot`
  // reads, so it is the claim that an index exists and is whole. Left in place
  // beside half-written shards, every lane went on sweeping them as "every
  // company the register files there". It is written back last.
  const metaPath = join(target, "meta.json");
  const dropOld = () => {
    rmSync(metaPath, { force: true });
    for (const sub of ["loc", "id"]) rmSync(join(target, sub), { recursive: true, force: true });
  };
  const next = join(target, NEXT_INDEX);
  rmSync(next, { recursive: true, force: true });
  if (!beside && hasSnapshot(connectorId)) {
    note(`ingest: ${connectorId} — the disk does not hold two indexes, so the current one is deleted before the new one is built.`);
    dropOld();
  }
  for (const sub of ["loc", "id"]) mkdirSync(join(next, sub), { recursive: true });

  const handles = new Map<string, ReturnType<typeof createWriteStream>>();
  // A write stream reports a full disk as an 'error' event. With no listener
  // that is an uncaught exception; with one that only logs, the `drain` below
  // never comes and the ingest hangs. So the first error is kept and rethrown.
  let writeError: Error | undefined;
  const streamFor = (index: "loc" | "id", bucket: string) => {
    const key = `${index}/${bucket}`;
    let s = handles.get(key);
    if (!s) {
      s = createWriteStream(join(next, index, `${bucket}.jsonl`), { flags: "a" });
      s.on("error", (e) => {
        writeError ??= e;
      });
      handles.set(key, s);
    }
    return s;
  };
  /** Backpressure: a write that returns false means the buffer is full. */
  const writeLine = async (index: "loc" | "id", bucket: string, line: string) => {
    if (writeError) throw writeError;
    const s = streamFor(index, bucket);
    if (!s.write(line)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          s.off("error", onError);
          resolve();
        };
        const onError = (e: Error) => {
          s.off("drain", onDrain);
          reject(e);
        };
        s.once("drain", onDrain);
        s.once("error", onError);
      });
    }
  };

  // Every record from a snapshot is dated, and the date is filled in HERE rather
  // than by each connector's parser. A parser sees one row and cannot know which
  // month's file it came out of; the ingest does. A per-record date the source
  // itself carries — OffeneRegister stamps `retrieved_at` on each entry — is left
  // alone, because it is more precise than the file's.
  const fallbackAsOf =
    source.datesRecords === false ? undefined : (source.vintage ?? (used.lastModified ? new Date(used.lastModified).toISOString().slice(0, 10) : undefined));

  let rows = 0;
  let skipped = 0;
  let limited = false;
  try {
    for await (const raw of rowsOf(source, source_file)) {
      if (opts.limit && rows >= opts.limit) {
        limited = true;
        break;
      }
      const mapped = raw === undefined ? undefined : source.parse(raw);
      if (!mapped) {
        skipped++;
        continue;
      }
      if (!mapped.record.asOf && fallbackAsOf) mapped.record.asOf = fallbackAsOf;
      rows++;
      const localityKeys = [...new Set((mapped.localities ?? []).map(snapshotKey).filter(Boolean))];

      // The locality key is stored WITH the record, not merely used to choose its
      // shard. A shard is a hash bucket, so it holds every town that collided:
      // without this field a lookup in Berlin returned a bakery in Ulm — a
      // plausible-looking company in a report about somewhere else. ~20 bytes a
      // row against a wrong answer nobody would catch.
      //
      // One copy per locality it is findable under. For most registers that is
      // one; where the register files a hierarchy it is its depth, so a sweep of
      // "Tallinn" reaches a company filed under "Pirita linnaosa, Tallinn, Harju
      // maakond" instead of returning nothing.
      const idKeys = [...new Set(mapped.ids.map(snapshotKey).filter(Boolean))];
      for (const key of localityKeys) {
        await writeLine("loc", bucketOf(key), `${JSON.stringify({ l: key, k: idKeys, r: mapped.record })}\n`);
      }

      const reachable = localityKeys[0];
      for (const id of idKeys) {
        // A pointer when the record is reachable through a locality, the record
        // itself when it is not — a row with no town would otherwise be findable
        // by nothing at all.
        const line = reachable ? `${JSON.stringify({ k: id, l: reachable })}\n` : `${JSON.stringify({ k: idKeys, r: mapped.record })}\n`;
        await writeLine("id", bucketOf(id), line);
      }
      if (rows % 250_000 === 0) opts.onProgress?.(rows);
    }
  } finally {
    await Promise.all(
      [...handles.values()].map(
        (s) =>
          new Promise<void>((resolve) => {
            // A stream that already failed will never call back from `end`.
            if (s.destroyed) return resolve();
            s.once("error", () => resolve());
            s.end(() => resolve());
          }),
      ),
    );
  }
  if (writeError) throw new Error(`ingest: writing the ${connectorId} index failed — ${writeError.message}. The partial index was not marked as usable.`);

  if (rows === 0) {
    throw new Error(`ingest: ${connectorId} mapped 0 of ${skipped} rows. The export's shape has moved — do not trust the cache, fix the parser.`);
  }
  // A mapper rejecting most of what it was given is drift, not data. Said out
  // loud rather than left in a ratio nobody computes.
  if (skipped > rows) note(`ingest: ${connectorId} skipped ${skipped} rows and kept ${rows}. That ratio is worth a look — the export's shape may have moved.`);

  dropOld();
  for (const sub of ["loc", "id"]) renameSync(join(next, sub), join(target, sub));
  rmSync(next, { recursive: true, force: true });

  // Only ever delete what we downloaded. A file the caller pointed us at is
  // theirs, and removing it would be an unpleasant surprise.
  if (!opts.fromFile) rmSync(download, { force: true });

  const meta: SnapshotMeta = {
    connectorId,
    toolVersion: VERSION,
    layoutVersion: LAYOUT_VERSION,
    sourceUrl: used.url,
    lastModified: used.lastModified,
    vintage: source.vintage,
    licence: source.licence,
    ingestedAt: new Date().toISOString(),
    rows,
    skipped,
    bytesOnDisk: directorySize(target),
    ...(limited && opts.limit ? { limited: opts.limit } : {}),
  };
  // Written beside its final name and renamed into it, so a reader never finds
  // half a meta file and a crash here leaves no meta at all.
  writeFileSync(`${metaPath}.tmp`, `${JSON.stringify(meta, null, 2)}\n`);
  renameSync(`${metaPath}.tmp`, metaPath);
  if (limited) note(`ingest: ${connectorId} — stopped at --limit ${opts.limit}. This index is a sample, and every lane reading it will say so.`);
  note(
    `ingest: ${connectorId} — ${rows} records indexed, ${(meta.bytesOnDisk / 1e6).toFixed(0)} MB on disk at ${target}. It stays there until \`ingest --country <cc> --forget\`.`,
  );
  return meta;
}

/** Read one locality shard, keeping records whose locality is EXACTLY the one asked for. */
async function scanLocality(connectorId: string, key: string, keep: (r: RegistryRecord, ids: string[]) => boolean, limit: number): Promise<RegistryRecord[]> {
  const path = join(dir(connectorId), "loc", `${bucketOf(key)}.jsonl`);
  if (!existsSync(path)) return [];
  const out: RegistryRecord[] = [];
  // A shard is a hash bucket holding every town that collided into it, and the
  // lines of the one being asked for are a small share of it. Each line is
  // written by `ingestSnapshot` as `{"l":<key>,…` with the key first, so the
  // lines of other towns can be told apart WITHOUT parsing them — and parsing
  // was nearly all of what a lookup spent.
  const ownLine = `{"l":${JSON.stringify(key)},`;
  for await (const line of linesOf(createReadStream(path, { encoding: "utf8" }))) {
    if (!line?.startsWith(ownLine)) continue;
    let parsed: { l?: string; k?: string[]; r?: RegistryRecord };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    // The exact-key check is NOT redundant with having chosen the shard. 256
    // buckets over thousands of towns collide constantly, and the first version
    // trusted the bucket: a lookup in Berlin came back holding a bakery in Ulm —
    // a real company, correctly transcribed, in a report about another city.
    if (parsed.l !== key || !parsed.r) continue;
    if (!keep(parsed.r, parsed.k ?? [])) continue;
    out.push(parsed.r);
    if (out.length >= limit) break;
  }
  return out;
}

/** Every record filed under a locality, filtered by the caller. */
export function snapshotByLocality(connectorId: string, locality: string, keep: (r: RegistryRecord) => boolean, limit = 5000): Promise<RegistryRecord[]> {
  const key = snapshotKey(locality);
  if (!key) return Promise.resolve([]);
  return scanLocality(connectorId, key, keep, limit);
}

/**
 * Every record filed under an identifier.
 *
 * Two scans. The identifier shard holds pointers to a locality plus, for the rare
 * record that has no town, the record itself; then each named locality shard is
 * read and filtered on the exact key. The shard is a HASH bucket, so it holds
 * every identifier that collided — matching the exact key here rather than
 * trusting the bucket is what keeps a lookup from returning a stranger.
 */
export async function snapshotById(connectorId: string, id: string, limit = 20): Promise<RegistryRecord[]> {
  const key = snapshotKey(id);
  if (!key) return [];

  const path = join(dir(connectorId), "id", `${bucketOf(key)}.jsonl`);
  if (!existsSync(path)) return [];

  const localities = new Set<string>();
  const inline: RegistryRecord[] = [];
  for await (const line of linesOf(createReadStream(path, { encoding: "utf8" }))) {
    if (!line) continue;
    let parsed: { k?: string | string[]; l?: string; r?: RegistryRecord };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed.k === "string" && typeof parsed.l === "string") {
      if (parsed.k === key) localities.add(parsed.l);
      continue;
    }
    // A record stored inline: it had no locality to be reached through.
    if (Array.isArray(parsed.k) && parsed.r && parsed.k.includes(key)) inline.push(parsed.r);
  }

  const out = [...inline];
  for (const locality of localities) {
    if (out.length >= limit) break;
    const found = await scanLocality(connectorId, locality, (_r, ids) => ids.includes(key), limit - out.length);
    out.push(...found);
  }
  return out.slice(0, limit);
}

/**
 * Is an ingested snapshot still the newest the register publishes?
 *
 * One HEAD per source, comparing the upstream `Last-Modified` with the one recorded
 * at ingest. The other half of keeping a cache honest: `staleSnapshots()` catches a
 * cache older than the MAPPER, this catches one older than the DATA.
 *
 * Both matter and neither implies the other. A monthly product means a cache is out
 * of date within weeks of being built, and nothing about querying it locally would
 * ever say so — the answers just quietly describe last month.
 */
export async function snapshotFreshness(
  connectorId: string,
  source: SnapshotSource,
): Promise<{ connectorId: string; ingested?: string; upstream?: string; behind: boolean; detail: string }> {
  const meta = snapshotMeta(connectorId);
  if (!meta) return { connectorId, behind: false, detail: "not ingested" };

  for (const url of await snapshotUrls(source)) {
    const res = await fetch(url, { method: "HEAD", headers: { "user-agent": politeUa() } }).catch(() => undefined);
    if (!res?.ok) continue;
    const upstream = res.headers.get("last-modified") ?? undefined;
    // No Last-Modified either side means there is nothing to compare, which is not
    // the same as being current — said as unknown rather than as fresh.
    if (!upstream || !meta.lastModified) {
      return {
        connectorId,
        ingested: meta.lastModified,
        upstream,
        behind: false,
        detail: "the source publishes no Last-Modified, so freshness cannot be compared",
      };
    }
    const behind = new Date(upstream).getTime() > new Date(meta.lastModified).getTime();
    return {
      connectorId,
      ingested: meta.lastModified,
      upstream,
      behind,
      detail: behind ? `the register published ${upstream}; this cache holds ${meta.lastModified}` : `current as of ${upstream}`,
    };
  }
  return { connectorId, ingested: meta.lastModified, behind: false, detail: "no candidate URL answered — cannot tell" };
}

/**
 * Snapshots indexed by an older version of this tool.
 *
 * Reported rather than auto-rebuilt: re-ingesting is a large download and several
 * minutes, and deciding to spend that is the operator's call. Saying nothing would
 * be the worse half of the choice — records are mapped at ingest, so a connector
 * fix never reaches a cache built before it.
 */
export function staleSnapshots(): SnapshotMeta[] {
  return listSnapshots().filter((m) => m.toolVersion !== VERSION || (m.layoutVersion ?? 1) !== LAYOUT_VERSION);
}

/**
 * Snapshots whose shards cannot be read correctly by this code at all.
 *
 * A stricter class than `staleSnapshots()`: a different MAPPER means the answers
 * are out of date, a different LAYOUT means they are wrong. A layout-1 cache holds
 * no identifier keys beside its records, so `verifyId` finds nothing in it and the
 * only symptom is silence.
 */
export function unreadableSnapshots(): SnapshotMeta[] {
  return listSnapshots().filter((m) => (m.layoutVersion ?? 1) !== LAYOUT_VERSION);
}

/** Drop a snapshot, for `ingest --forget`. */
export function forgetSnapshot(connectorId: string): boolean {
  refuseUnderNoWrite("ingest --forget");
  const target = dir(connectorId);
  if (!existsSync(target)) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}
