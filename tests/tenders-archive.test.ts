// A tender's documents, read with writing off.
//
// `--stdout` promises that nothing reaches the disk. The archive used to be put
// in the temporary directory first, whole, and stayed there if the run stopped.
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import type { Tender } from "../src/tenders/types.js";

/** Two members, one stored and one deflated. */
function archive(members: [name: string, text: string, deflate: boolean][]): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [name, text, deflate] of members) {
    const data = Buffer.from(text, "utf8");
    const body = deflate ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(at, 42);
    files.push(local, Buffer.from(name), body);
    directory.push(central, Buffer.from(name));
    at += local.length + name.length + body.length;
  }
  const dir = Buffer.concat(directory);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(at, 16);
  return Buffer.concat([...files, dir, eocd]);
}

const rules = "Cahier des clauses techniques: the supplier cleans every building of the town twice a week, windows included.";
const bytes = archive([
  ["cctp.txt", rules, true],
  ["rc.txt", `${rules} Offers are opened in public.`, false],
]);

vi.mock("../src/engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/engine.js")>()),
  httpGet: async () => ({ ok: true, status: 200, bytes }),
}));
const { setNoWrite } = await import("../src/engine.js");
const { readNotice } = await import("../src/tenders/notice.js");
const { newPageStore } = await import("../src/pages.js");

const TMP = process.env.TMPDIR;
afterEach(() => {
  setNoWrite(false);
  if (TMP === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = TMP;
});

it("reads an archive without writing it anywhere", async () => {
  const run = mkdtempSync(join(tmpdir(), "ultraprospect-dce-run-"));
  // A temporary directory that is not there: anything written to it fails.
  process.env.TMPDIR = join(run, "no-such-directory");
  setNoWrite(true);
  const notice = {
    id: "fr-boamp:1",
    connectorId: "fr-boamp",
    noticeId: "1",
    country: "fr",
    kind: "call",
    status: "open",
    title: "Cleaning",
    buyer: { name: "Town" },
    cpv: [],
    lots: [],
    places: [],
    criteria: [],
    awards: [],
    aliases: [],
    documentsAccess: "unknown",
    documentsUrl: "https://buyer.example/dce.zip",
    coverage: "all",
  } as unknown as Tender;
  const out = await readNotice(run, notice, newPageStore(), { documents: true });
  expect(out.documentsNote).toBeUndefined();
  expect(out.pages.filter((p) => p.role === "document").map((p) => p.title)).toEqual(["cctp.txt", "rc.txt"]);
  expect(readdirSync(run)).toEqual([]);
});
