// `ingestSnapshot` against downloads that go wrong.
//
// Nothing here reaches the network: `fetch` is replaced per test by a fake that
// answers each candidate URL with a scripted Response, and the one that succeeds
// serves the trimmed German fixture export from disk.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { companySnapshotLinks, companiesHouseSnapshot } from "../src/registry/gb-companies-house.js";
import { offeneRegisterSnapshot } from "../src/registry/de-offeneregister.js";
import { forgetSnapshot, ingestSnapshot, snapshotMeta, snapshotUrls, type SnapshotSource } from "../src/snapshot.js";

const FIXTURE = readFileSync(join(import.meta.dirname, "fixtures", "snapshot", "offeneregister-sample.jsonl.bz2"));
const CONNECTOR = "ingest-probe";

/** A body that delivers a first chunk, then fails the way a reset connection does. */
function cutOffBody(): ReadableStream<Uint8Array> {
  let pulls = 0;
  return new ReadableStream({
    pull(c) {
      if (pulls++ === 0) c.enqueue(new Uint8Array(64 * 1024).fill(0x42));
      else c.error(new Error("connection reset midway"));
    },
  });
}

let cache: string;
const realFetch = global.fetch;

beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "ultraprospect-ingest-"));
  process.env.ULTRAPROSPECT_CACHE_DIR = cache;
});

afterEach(() => {
  global.fetch = realFetch;
  forgetSnapshot(CONNECTOR);
});

const source = (urls: string[]): SnapshotSource => ({ ...offeneRegisterSnapshot, approxBytes: 1e6, approxDiskBytes: 1e6, urls: () => urls });
const downloadPath = () => join(cache, "snapshots", CONNECTOR, "download.jsonl-bz2");

describe("ingest — a candidate URL that fails", () => {
  it("tries the next candidate after one that is cut off midway, and cancels an unread error body", async () => {
    let cancelled = false;
    const errorBody = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const asked: string[] = [];
    global.fetch = (async (input: any) => {
      const url = String(input);
      asked.push(url);
      if (url.endsWith("/missing")) return new Response(errorBody, { status: 404 });
      if (url.endsWith("/cut")) return new Response(cutOffBody(), { status: 200 });
      return new Response(FIXTURE, { status: 200 });
    }) as typeof fetch;

    const meta = await ingestSnapshot(CONNECTOR, source(["https://x.invalid/missing", "https://x.invalid/cut", "https://x.invalid/good"]));
    expect(asked).toEqual(["https://x.invalid/missing", "https://x.invalid/cut", "https://x.invalid/good"]);
    expect(meta.sourceUrl).toBe("https://x.invalid/good");
    expect(meta.rows).toBeGreaterThan(0);
    expect(cancelled).toBe(true);
  });

  it("deletes the partial file when every candidate fails, and names each failure", async () => {
    global.fetch = (async () => new Response(cutOffBody(), { status: 200 })) as typeof fetch;
    await expect(ingestSnapshot(CONNECTOR, source(["https://x.invalid/a", "https://x.invalid/b"]))).rejects.toThrow(
      /a → connection reset midway; https:\/\/x\.invalid\/b → connection reset midway/,
    );
    expect(existsSync(downloadPath())).toBe(false);
    expect(snapshotMeta(CONNECTOR)).toBeUndefined();
  });
});

describe("ingest — the disk it takes", () => {
  const file = join(import.meta.dirname, "fixtures", "snapshot", "offeneregister-sample.jsonl.bz2");
  const real = { ...offeneRegisterSnapshot, urls: () => ["https://x.invalid/good"] };

  it("refuses before downloading when the index would not fit, and says how to make room", async () => {
    let asked = 0;
    global.fetch = (async () => {
      asked++;
      return new Response(FIXTURE, { status: 200 });
    }) as typeof fetch;
    await expect(ingestSnapshot(CONNECTOR, real, { freeBytes: 2e9 })).rejects.toThrow(/needs about 3\.7 GB .* 2\.0 GB is free.*--forget/);
    expect(asked).toBe(0);
    // Room for the download alone is enough for a sample.
    await expect(ingestSnapshot(CONNECTOR, real, { freeBytes: 2e9, limit: 2 })).resolves.toMatchObject({ rows: 2 });
  });

  // Node 18.0 to 18.14 have no `statfsSync`: a named import of it is a
  // SyntaxError before the first line runs, whatever the command.
  it("asks for the free space without stopping the older Node 18 the package accepts", () => {
    for (const bundle of ["scripts/ultraprospect.mjs", "skills/ultraprospect/scripts/ultraprospect.mjs"]) {
      const code = readFileSync(join(import.meta.dirname, "..", bundle), "utf8");
      expect(code).toContain("statfsSync");
      expect(code.match(/^import \{[^}]*\bstatfsSync\b[^}]*\} from/m), bundle).toBeNull();
    }
  });

  it("announces a small index as what it is, not as 0 GB", async () => {
    global.fetch = (async () => new Response(FIXTURE, { status: 200 })) as typeof fetch;
    const notes: string[] = [];
    await ingestSnapshot(CONNECTOR, { ...source(["https://x.invalid/good"]), approxDiskBytes: 650e6 }, { onNote: (n) => notes.push(n), freeBytes: 1e9 });
    expect(notes[0]).toContain("0.7 GB");
  });

  it("counts the index it replaces as room", async () => {
    await ingestSnapshot(CONNECTOR, source([]), { fromFile: file });
    const held = snapshotMeta(CONNECTOR)!.bytesOnDisk;
    const next = { ...source([]), approxDiskBytes: held + 10 };
    await expect(ingestSnapshot(CONNECTOR, next, { fromFile: file, freeBytes: 10 })).resolves.toBeDefined();
  });

  it("keeps the index it had when the new export cannot be read to its end", async () => {
    await ingestSnapshot(CONNECTOR, source([]), { fromFile: file });
    const before = snapshotMeta(CONNECTOR);
    const cut = join(cache, "cut.jsonl.bz2");
    writeFileSync(cut, FIXTURE.subarray(0, Math.floor(FIXTURE.length / 2)));
    await expect(ingestSnapshot(CONNECTOR, source([]), { fromFile: cut })).rejects.toThrow();
    expect(before).toBeDefined();
    expect(snapshotMeta(CONNECTOR)).toEqual(before);
    for (const sub of ["loc", "id"]) expect(existsSync(join(cache, "snapshots", CONNECTOR, sub)), sub).toBe(true);
    expect(existsSync(join(cache, "snapshots", CONNECTOR, "next"))).toBe(false);
  });

  it("leaves no half-written index behind when indexing fails, and says where a whole one stays", async () => {
    let seen = 0;
    const parse: SnapshotSource["parse"] = (row) => {
      if (++seen > 2) throw new Error("the export changed");
      return offeneRegisterSnapshot.parse(row);
    };
    await expect(ingestSnapshot(CONNECTOR, { ...source([]), parse }, { fromFile: file })).rejects.toThrow(/the export changed/);
    for (const sub of ["loc", "id"]) expect(existsSync(join(cache, "snapshots", CONNECTOR, sub)), sub).toBe(false);
    expect(existsSync(file)).toBe(true);

    const notes: string[] = [];
    await ingestSnapshot(CONNECTOR, source([]), { fromFile: file, onNote: (n) => notes.push(n) });
    expect(notes.at(-1)).toMatch(/MB on disk at .* --forget/);
  });
});

describe("ingest — two at once", () => {
  const fromFile = join(import.meta.dirname, "fixtures", "snapshot", "offeneregister-sample.jsonl.bz2");
  const lockPath = () => join(cache, "snapshots", CONNECTOR, "ingest.lock");

  it("refuses a second ingest of the same connector while the first runs, and releases the lock after", async () => {
    // Both would append into the same shard files, interleaving their records
    // and indexing every one twice under a meta.json that vouches for it.
    const [first, second] = await Promise.allSettled([
      ingestSnapshot(CONNECTOR, offeneRegisterSnapshot, { fromFile }),
      ingestSnapshot(CONNECTOR, offeneRegisterSnapshot, { fromFile }),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect(String((second as PromiseRejectedResult).reason)).toContain(`another ingest of ${CONNECTOR} is already running (pid ${process.pid}`);
    expect(existsSync(lockPath())).toBe(false);
    // Each record once: the second ingest wrote nothing into the first one's shards.
    const meta = (first as PromiseFulfilledResult<Awaited<ReturnType<typeof ingestSnapshot>>>).value;
    expect(snapshotMeta(CONNECTOR)?.rows).toBe(meta.rows);
    // And once the first is done, the next one is let in.
    await expect(ingestSnapshot(CONNECTOR, offeneRegisterSnapshot, { fromFile })).resolves.toMatchObject({ rows: meta.rows });
  });

  it("takes over a lock whose process is gone", async () => {
    mkdirSync(join(cache, "snapshots", CONNECTOR), { recursive: true });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lockPath(), JSON.stringify({ pid: gone, startedAt: new Date().toISOString() }));
    await expect(ingestSnapshot(CONNECTOR, offeneRegisterSnapshot, { fromFile })).resolves.toMatchObject({ connectorId: CONNECTOR });
    expect(existsSync(lockPath())).toBe(false);
  });

  it("takes over a lock older than any ingest takes, even if its pid is alive", async () => {
    // A pid outlives its process when the system reuses it; age is the backstop.
    mkdirSync(join(cache, "snapshots", CONNECTOR), { recursive: true });
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z" }));
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    utimesSync(lockPath(), yesterday, yesterday);
    await expect(ingestSnapshot(CONNECTOR, offeneRegisterSnapshot, { fromFile })).resolves.toMatchObject({ connectorId: CONNECTOR });
  });

  it("refuses while a fresh lock is held by a live process", async () => {
    mkdirSync(join(cache, "snapshots", CONNECTOR), { recursive: true });
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    await expect(ingestSnapshot(CONNECTOR, offeneRegisterSnapshot, { fromFile })).rejects.toThrow(/already running/);
    // Somebody else's lock is left where it is.
    expect(existsSync(lockPath())).toBe(true);
  });
});

describe("Companies House snapshot discovery", () => {
  const base = "https://download.companieshouse.gov.uk";
  const current = `${base}/BasicCompanyDataAsOneFile-2026-12-06.zip`;
  it("uses the advertised single-file snapshot, not part files or another host", () => {
    const html = `<a href="BasicCompanyDataAsOneFile-2026-12-06.zip">full</a>
      <a href="/BasicCompanyDataAsOneFile-2026-12-05.zip">older</a>
      <a href="BasicCompanyData-2026-12-06-part1_7.zip">part</a>
      <a href="https://example.invalid/BasicCompanyDataAsOneFile-2026-12-07.zip">other</a>`;
    expect(companySnapshotLinks(html)).toEqual([current, `${base}/BasicCompanyDataAsOneFile-2026-12-05.zip`]);
  });
  it("prefers discovery and falls back to the old dates if the index is unavailable", async () => {
    const now = new Date("2026-12-07T00:00:00Z");
    global.fetch = (async (input) => {
      expect(String(input)).toBe(`${base}/en_output.html`);
      return new Response('<a href="/BasicCompanyDataAsOneFile-2026-12-06.zip">full</a>');
    }) as typeof fetch;
    expect((await snapshotUrls(companiesHouseSnapshot, now))[0]).toBe(current);
    global.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    expect(await snapshotUrls(companiesHouseSnapshot, now)).toEqual(companiesHouseSnapshot.urls(now));
  });
});
