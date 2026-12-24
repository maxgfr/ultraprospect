// What a command says it will not do.
//
// Each of these was broken by a run that looked fine: a dry run that wrote, a
// partial answer reported as whole, a name or an objecting company in a file
// that promised neither, a check that passed a value nobody published. They go
// through the command line, because that is where the promise is made.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOOL_FLAGS, COMMANDS, HELP, main, VALUE_FLAGS } from "../src/cli.js";
import * as commandHelp from "../src/command-help.js";
import { resetNoWrite, takeArtifacts } from "../src/engine.js";
import type { RegistryRecord } from "../src/registry/types.js";
import { emptyManifest } from "../src/run.js";
import { runTenderCheck } from "../src/tenders/check.js";
import { emptyTenderManifest } from "../src/tenders/run.js";
import type { Tender } from "../src/tenders/types.js";
import type { OsmPoi, Place } from "../src/types.js";
import { rec } from "./factories.js";

const ROOT = join(import.meta.dirname, "..");
const SNAPSHOT = join(import.meta.dirname, "fixtures", "snapshot", "companies-house-sample.zip");

let dir: string;
let stdout: string;
let stderr: string;
const realFetch = global.fetch;
const env = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ultraprospect-promises-"));
  process.env.ULTRAPROSPECT_CACHE_DIR = join(dir, "cache");
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    stdout += String(s);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    stderr += String(s);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  global.fetch = realFetch;
  for (const k of ["ULTRAPROSPECT_CACHE_DIR", "ULTRAPROSPECT_NO_WRITE", "ULTRAPROSPECT_MAX_ATTEMPTS", "ULTRAPROSPECT_SAM_API_KEY"]) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  resetNoWrite();
  takeArtifacts();
  rmSync(dir, { recursive: true, force: true });
});

/** One command as the entry point runs it: what it threw becomes its exit code and its stderr. */
async function cli(...args: string[]): Promise<number> {
  stdout = "";
  stderr = "";
  resetNoWrite();
  try {
    return await main(args);
  } catch (e) {
    stderr += (e as Error).message;
    return (e as { exitCode?: number }).exitCode ?? 1;
  }
}

/** Every file under a folder with its content, so "nothing changed" can be compared. */
function tree(root: string): Record<string, string> {
  if (!existsSync(root)) return {};
  const out: Record<string, string> = {};
  for (const name of readdirSync(root, { recursive: true }) as string[]) {
    const path = join(root, name);
    out[name] = statSync(path).isDirectory() ? "dir" : readFileSync(path, "base64");
  }
  return out;
}

const read = <T>(...path: string[]): T => JSON.parse(readFileSync(join(...path), "utf8")) as T;
const poi = (n: number, name: string, lat: number, tags: Record<string, string> = {}): OsmPoi => ({
  id: `n${n}`,
  osmType: "node",
  osmId: n,
  name,
  lat,
  lon: 2.4397,
  tags: { name, shop: "bakery", ...tags },
});

function fixture(name: string, label: string, osm: OsmPoi[], registry: RegistryRecord[] = [], countryCode = "fr"): string {
  const at = join(dir, name);
  mkdirSync(at);
  const target = { query: label, label, lat: 48.85, lon: 2.44, bbox: [48.8, 48.9, 2.4, 2.5], countryCode, source: "nominatim" };
  for (const [file, value] of Object.entries({ target, osm, registry })) writeFileSync(join(at, `${file}.json`), JSON.stringify(value));
  return at;
}

async function scan(from: string, out: string, ...flags: string[]): Promise<string> {
  expect(await cli("scan", "--fixture", from, "--out", join(dir, out), "--json", ...flags)).toBe(0);
  return (JSON.parse(stdout) as { run: string }).run;
}

/** A run on disk that holds one company and the page it was read on. */
function runWithPage(page: string, over: Partial<Place> = {}): { run: string; dossier: string } {
  const run = join(dir, "runs", "one");
  mkdirSync(join(run, "pages", "osm_n1"), { recursive: true });
  mkdirSync(join(run, "dossiers"));
  const place: Place = {
    id: "osm:n1",
    name: "Boulangerie Lorbeau",
    sources: ["osm"],
    address: {},
    website: { url: "https://lorbeau.example/", confidence: "corroborated", evidence: ["P1"] },
    contacts: { emails: [], phones: [], socials: [], people: [] },
    jobs: [],
    pages: ["P1"],
    ...over,
  };
  writeFileSync(join(run, "manifest.json"), JSON.stringify(emptyManifest("one")));
  writeFileSync(join(run, "places.json"), JSON.stringify([place]));
  writeFileSync(join(run, "pages", "osm_n1", "P1.md"), page);
  return { run, dossier: join(run, "dossiers", "osm_n1.md") };
}

const tender = (over: Partial<Tender> = {}): Tender => ({
  id: "eu-ted:1-2027",
  connectorId: "eu-ted",
  noticeId: "1-2027",
  country: "fr",
  kind: "call",
  status: "open",
  title: "A web application",
  buyer: { name: "Ville de Test", country: "fr" },
  cpv: ["72200000"],
  nature: "services",
  lots: [],
  deadline: "2027-01-30T12:00:00Z",
  documentsAccess: "unknown",
  places: [],
  criteria: [],
  awards: [],
  coverage: "above-threshold",
  aliases: ["1-2027"],
  pages: [{ id: "P1", url: "record:x", role: "notice", fetchedAt: "2026-12-01T00:00:00Z", chars: 10, extract: "pages/x/P1.md" }],
  ...over,
});

function tenderRun(over: Partial<Tender> = {}): string {
  const run = join(dir, "runs", "tenders-one");
  mkdirSync(join(run, "pages", "x"), { recursive: true });
  writeFileSync(join(run, "pages", "x", "P1.md"), "# P1\n\nThe notice.\n");
  writeFileSync(join(run, "manifest.json"), JSON.stringify(emptyTenderManifest("fr", {})));
  writeFileSync(join(run, "tenders.json"), JSON.stringify([tender(over)]));
  return run;
}

describe("a company that objects to prospecting", () => {
  const objecting = (est: string, lat: number) =>
    rec({
      id: "999000101",
      establishmentId: `999000101${est}`,
      legalName: "LORBEAU HOLDING",
      lat,
      prospectingOptOut: true,
      prospectingOptOutBasis: "prospecting",
    });

  it("is left out when a shopfront only declares its number and two establishments answer to it", async () => {
    const records = [objecting("00011", 48.861), objecting("00029", 48.871)];
    const at = fixture("objects", "Vincennes", [poi(1, "Au Pain Doré", 48.841, { "ref:FR:SIREN": "999000101" }), poi(2, "Kiosque", 48.89)], records);
    const empty = await scan(fixture("before", "Vincennes", [poi(2, "Kiosque", 48.89)]), "before-out");
    const run = await scan(at, "out");
    expect(read<Place[]>(run, "places.json").map((p) => p.name)).toEqual(["Kiosque"]);

    expect(await cli("render", "--run", run)).toBe(0);
    for (const file of ["PROSPECTS.csv", "prospects.json", "REPORT.md", "index.html"])
      expect(readFileSync(join(run, file), "utf8"), file).not.toContain("Au Pain Doré");
    expect(await cli("watch", "--run", run, "--since", empty)).toBe(0);
    expect(readFileSync(join(run, "DELTA.md"), "utf8")).not.toMatch(/Au Pain Doré(?! \(objects)/);
  });

  it("is left out of a render of a run scanned before that was settled", async () => {
    const run = await scan(
      fixture("old", "Vincennes", [poi(1, "Au Pain Doré", 48.841, { "ref:FR:SIREN": "999000101" })], [objecting("00011", 48.861), objecting("00029", 48.871)]),
      "out",
      "--include-opted-out",
    );
    const places = read<(Place & { objectingCompany?: unknown })[]>(run, "places.json");
    const manifest = read<{ filters: Record<string, unknown> }>(run, "manifest.json");
    for (const p of places) delete p.objectingCompany;
    delete manifest.filters.includeOptedOut;
    writeFileSync(join(run, "places.json"), JSON.stringify(places));
    writeFileSync(join(run, "manifest.json"), JSON.stringify(manifest));
    expect(await cli("render", "--run", run)).toBe(0);
    expect(readFileSync(join(run, "PROSPECTS.csv"), "utf8")).not.toContain("Au Pain Doré");
  });
});

describe("--stdout writes nothing", () => {
  it("bid keeps the profile the run holds", async () => {
    const run = tenderRun();
    const profile = (name: string) => {
      const path = join(dir, `${name}.json`);
      writeFileSync(path, JSON.stringify({ company: { name }, offer: "software", cpv: ["72"], keywords: { fr: ["logiciel"] } }));
      return path;
    };
    const id = "eu-ted:1-2027";
    expect(await cli("bid", "--run", run, "--id", id, "--profile", profile("First SARL"))).toBe(0);
    const before = tree(run);
    expect(await cli("bid", "--run", run, "--id", id, "--profile", profile("Second SARL"), "--stdout")).toBe(0);
    expect(tree(run)).toEqual(before);
    // The packet itself is the preview, and it is about the profile that was given.
    expect(stdout).toContain("Second SARL");
  });

  it("ingest is refused, by the flag and by the variable, and so is --forget", async () => {
    const cache = join(dir, "cache");
    expect(await cli("ingest", "--country", "gb", "--from-file", SNAPSHOT, "--stdout")).toBe(2);
    expect(tree(cache)).toEqual({});
    expect(await cli("ingest", "--country", "gb", "--from-file", SNAPSHOT)).toBe(0);
    const before = tree(cache);
    expect(await cli("ingest", "--country", "gb", "--forget", "--stdout")).toBe(2);
    process.env.ULTRAPROSPECT_NO_WRITE = "1";
    expect(await cli("ingest", "--country", "gb", "--forget")).toBe(2);
    expect(tree(cache)).toEqual(before);
    // Reading the cache is not writing to it.
    expect(await cli("ingest", "--list")).toBe(0);
  });

  it("orchestrate --list reports the phases and emits nothing", async () => {
    const run = await scan(fixture("list", "Vincennes", [poi(1, "Kiosque", 48.89)]), "out");
    const before = tree(run);
    await cli("orchestrate", "--run", run, "--list");
    expect((JSON.parse(stdout) as { phases: unknown[] }).phases.length).toBe(3);
    expect(tree(run)).toEqual(before);
    const bids = tenderRun();
    const held = tree(bids);
    await cli("orchestrate", "--run", bids, "--list");
    expect(tree(bids)).toEqual(held);
  });
});

describe("a run directory", () => {
  it("is never shared by two runs started in the same second", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T10:00:00.100Z") });
    const first = await scan(fixture("a", "Vincennes", [poi(1, "First", 48.841)]), "out");
    const second = await scan(fixture("b", "Vincennes", [poi(2, "Second", 48.841)]), "out");
    expect(second).not.toBe(first);
    expect(read<Place[]>(first, "places.json").map((p) => p.name)).toEqual(["First"]);
    expect(read<Place[]>(second, "places.json").map((p) => p.name)).toEqual(["Second"]);
  });

  it("is the newest one when a root is given, whatever the places are called", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T10:00:00Z") });
    await scan(fixture("z", "Zurich", [poi(1, "Zurich shop", 48.841)], [], "ch"), "out");
    vi.setSystemTime(new Date("2026-12-01T11:00:00Z"));
    const agen = await scan(fixture("g", "Agen", [poi(2, "Agen shop", 48.841)]), "out");
    expect(await cli("render", "--run", join(dir, "out"), "--json")).toBe(0);
    expect((JSON.parse(stdout) as { run: string }).run).toBe(agen);
  });
});

describe("render --no-people", () => {
  it("lets no name through a dossier, a page quote, a verdict or the user's notes", async () => {
    const { run, dossier } = runWithPage("# P1\n\nGérante : Odile Tarbouriech. contact@lorbeau.example\n", {
      registry: rec({ officers: [{ nom: "TARBOURIECH", prenoms: "ODILE", qualite: "Gérante" }] }),
      contacts: {
        emails: [{ value: "contact@lorbeau.example", from: "P1", lane: "web" }],
        phones: [],
        socials: [],
        people: [{ value: "Odile Tarbouriech", role: "Gérante", from: "P1", lane: "web" }],
      },
      score: { total: 5, parts: {}, fit: "strong", why: "Odile Tarbouriech runs it alone", angle: "ask Odile Tarbouriech" },
    });
    writeFileSync(dossier, "# Boulangerie Lorbeau\n\nIt is run by Odile Tarbouriech [P1].\n");
    expect(await cli("render", "--run", run)).toBe(0);
    expect(readFileSync(join(run, "index.html"), "utf8")).toMatch(/run by Odile Tarbouriech/);

    expect(await cli("render", "--run", run, "--no-people")).toBe(0);
    for (const file of ["PROSPECTS.csv", "prospects.json", "REPORT.md", "index.html"])
      expect(readFileSync(join(run, file), "utf8"), file).not.toMatch(/tarbouriech/i);
    expect(stderr).toMatch(/1 dossier\(s\) left out/);
  });
});

describe("check compares whole values", () => {
  const page = "# P1\n\nWrite to marie.jean.dupont@example.org or call 01 43 28 30 07. Gérante : Marie-Anne Lorbeaux\n- tel: +33143283007\n";
  const web = (value: string) => [{ value, from: "P1", lane: "web" as const }];
  const rules = () => (JSON.parse(stdout) as { errors: { rule: string }[] }).errors.map((e) => e.rule);

  it.each([
    ["the end of an email address", { emails: web("jean.dupont@example.org") }],
    ["the start of an email domain", { emails: web("marie.jean.dupont@example.or") }],
    ["the end of a phone number", { phones: web("143283007") }],
    ["a part of a person's name", { people: web("Anne Lorbeau") }],
  ])("refuses %s", async (_, contacts) => {
    const { run, dossier } = runWithPage(page, { contacts: { emails: [], phones: [], socials: [], people: [], ...contacts } });
    writeFileSync(dossier, "# Boulangerie Lorbeau\n\nIt bakes bread [P1].\n");
    expect(await cli("check", "--run", run, "--json")).toBe(1);
    expect(rules()).toContain("contact-not-on-page");
  });

  it("accepts the values the page holds, as it writes them", async () => {
    const { run } = runWithPage(page, {
      contacts: {
        emails: web("marie.jean.dupont@example.org"),
        phones: [...web("+33143283007"), ...web("0143283007")],
        socials: [],
        people: web("Marie-Anne Lorbeaux"),
      },
    });
    expect(await cli("check", "--run", run, "--json")).toBe(0);
  });
});

describe("a replayed sweep", () => {
  it("says what the recorded one missed", async () => {
    process.env.ULTRAPROSPECT_MAX_ATTEMPTS = "1";
    const node = { type: "node", id: 1, lat: 48.8475, lon: 2.4397, tags: { name: "Kiosque", shop: "bakery" } };
    global.fetch = (async (input: any) => {
      const url = String(input?.url ?? input);
      if (url.includes("interpreter")) return new Response(JSON.stringify({ elements: [node] }), { headers: { "content-type": "application/json" } });
      return new Response("down", { status: 500 });
    }) as typeof fetch;
    const at = join(dir, "recorded");
    expect(
      await cli("scan", "--lat", "48.8475", "--long", "2.4397", "--radius", "300m", "--country", "fr", "--record", at, "--out", join(dir, "live"), "--json"),
    ).toBe(0);
    const live = JSON.parse(stdout) as { truncated: boolean; lanes: { lane: string; truncated: boolean }[] };
    expect(live.truncated).toBe(true);

    global.fetch = realFetch;
    expect(await cli("scan", "--fixture", at, "--out", join(dir, "replayed"), "--json")).toBe(0);
    const replayed = JSON.parse(stdout) as typeof live;
    expect(replayed.truncated).toBe(true);
    expect(replayed.lanes.map((l) => [l.lane, l.truncated])).toEqual(live.lanes.map((l) => [l.lane, l.truncated]));
  }, 30_000);

  it("asks nobody anything, not even who won", async () => {
    const at = join(dir, "awards");
    mkdirSync(join(at, "raw"), { recursive: true });
    const award = tender({
      kind: "award",
      status: "awarded",
      awards: [{ supplier: { name: "Lorbeau", legalId: "302474648", country: "fr" } }] as Tender["awards"],
    });
    for (const id of ["eu-ted", "fr-boamp"])
      writeFileSync(join(at, "raw", `${id}.json`), JSON.stringify({ tenders: id === "eu-ted" ? [award] : [], truncated: false }));
    const asked: string[] = [];
    global.fetch = (async (input: any) => {
      asked.push(String(input?.url ?? input));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    expect(await cli("awards", "--country", "fr", "--fixture", at, "--out", join(dir, "out"), "--json")).toBe(0);
    expect(JSON.parse(stdout) as object).toMatchObject({ truncated: false, suppliers: [{ name: "Lorbeau" }] });
    expect(asked).toEqual([]);
  });

  it("does not call a fixture complete when it holds no coverage", async () => {
    const run = await scan(fixture("blind", "Vincennes", [poi(1, "Kiosque", 48.89)]), "out");
    expect(read<{ lanes: { reason: string }[] }>(run, "manifest.json").lanes.every((l) => /does not say whether/.test(l.reason))).toBe(true);
  });
});

describe("a tenders search whose only source was not asked", () => {
  it("says so in the JSON, in the text and in the exit code", async () => {
    delete process.env.ULTRAPROSPECT_SAM_API_KEY;
    expect(await cli("tenders", "--country", "us", "--keywords", "software", "--out", dir, "--json")).toBe(1);
    const { truncated, gaps } = JSON.parse(stdout) as { truncated: boolean; gaps: { country: string; reason?: string }[] };
    expect(truncated).toBe(true);
    expect(gaps).toEqual([expect.objectContaining({ country: "us", reason: expect.stringContaining("ULTRAPROSPECT_SAM_API_KEY") })]);
    expect(stderr).toMatch(/not an empty market/);
    const run = (JSON.parse(stdout) as { run: string }).run;
    expect(await cli("render", "--run", run)).toBe(0);
    expect(readFileSync(join(run, "REPORT.md"), "utf8")).toMatch(/NOT ASKED|not asked/);
  });
});

describe("the deadline a bid states", () => {
  const verdict = (line: string, over: Partial<Tender> = {}) => {
    const run = tenderRun(over);
    mkdirSync(join(run, "bids", "eu-ted_1-2027"), { recursive: true });
    writeFileSync(join(run, "bids", "eu-ted_1-2027", "RESPONSE.md"), `# Response\n\n${line} [P1].\n`);
    const report = runTenderCheck({ runDir: run, tenders: [tender(over)], manifest: emptyTenderManifest("t", {}), now: new Date("2026-12-01T00:00:00Z") });
    return [...report.errors, ...report.warnings].map((f) => f.rule).filter((r) => /deadline/.test(r));
  };

  it.each([
    "Submission deadline 2027-01-30T20:00:00Z",
    "Submission deadline: 30/01/2027 à 20h00",
    "Submission deadline: 30/01/2027 at 8 pm",
    "Submission deadline: by 20:00 on 2027-01-30",
    "Submission deadline 2027-01-30T12:00:00+01:00",
  ])("is refused when the hour is wrong: %s", (line) => {
    expect(verdict(line)).toEqual(["deadline-mismatch"]);
  });

  it.each([
    "Submission deadline 2027-01-30T12:00:00Z",
    "Submission deadline 2027-01-30T13:00:00+01:00",
    "Submission deadline: 30/01/2027 à 12h00",
    "Submission deadline: 30/01/2027 at 1:00 pm (UTC+1)",
    "Submission deadline: 30/01/2027 13:00 CET",
    "Submission deadline: 2027-01-30",
    "Submission deadline: 2027-01-30. The 3 lots are priced apart",
    "Submission deadline: 2027-01-30, after the site visit of 15/01/2027 at 10:00",
  ])("is accepted when it is the notice's: %s", (line) => {
    expect(verdict(line)).toEqual([]);
  });

  it.each([
    "Submission deadline 2027-01-31 20:00 (clarifications 2027-01-30)",
    "Date limite : 31/01/2027, visite du site le 30/01/2027",
    "| Closing date | 2027-02-01 | site visit 2027-01-30 |",
  ])("is refused when the notice's day is on the line for something else: %s", (line) => {
    expect(verdict(line)).toEqual(["deadline-mismatch"]);
  });

  it.each([
    "Questions deadline 2027-01-15, submission deadline 2027-01-30",
    "Site visit deadline: 2027-01-15; bids are due on 2027-01-30",
    "Deadline 2027-01-15, extended to 2027-01-30",
    "Deadline for questions 2027-01-15; bids due 2027-01-30",
  ])("is accepted beside the date of something else: %s", (line) => {
    expect(verdict(line)).toEqual([]);
  });

  it("is compared in the compliance table too, where other dates are left alone", () => {
    const table = (row: string) => {
      const run = tenderRun();
      mkdirSync(join(run, "bids", "eu-ted_1-2027"), { recursive: true });
      writeFileSync(join(run, "bids", "eu-ted_1-2027", "COMPLIANCE.md"), `| Requirement | Asked | Source |\n|---|---|---|\n${row}\n`);
      const report = runTenderCheck({ runDir: run, tenders: [tender()], manifest: emptyTenderManifest("t", {}), now: new Date("2026-12-01T00:00:00Z") });
      return report.errors.map((f) => f.rule).filter((r) => /deadline/.test(r));
    };
    expect(table("| Submission deadline | 2027-01-31 12:00 | [P1] |")).toEqual(["deadline-mismatch"]);
    expect(table("| Date limite de remise des offres | 31/01/2027 | [P1] |")).toEqual(["deadline-mismatch"]);
    expect(table("| Submission deadline | 2027-01-30 12:00 | [P1] |")).toEqual([]);
    expect(table("| Bindefrist | 2027-04-30 | [P1] |")).toEqual([]);
    expect(table("| Deadline for questions | 2027-01-15 | [P1] |")).toEqual([]);
  });

  it("is not compared by hour when the notice publishes none", () => {
    expect(verdict("Submission deadline: 30/01/2027 at 17:00", { deadline: "2027-01-30+01:00" })).toEqual([]);
  });

  it("is flagged, not passed over, when it is written in words", () => {
    expect(verdict("The submission deadline is 14 March 2027")).toEqual(["deadline-unread"]);
  });
});

describe("the offline evaluation", () => {
  it("rejects a deadline no source record of that notice carries", async () => {
    // @ts-expect-error — plain ESM shared with evals/run.mjs, no declaration file.
    const { inventedDeadlines } = await import("../evals/deadlines.mjs");
    const records = [{ id: "a", deadline: "2027-01-30" }, { id: "b", deadline: "2027-02-01" }, { id: "c" }];
    expect(inventedDeadlines([{ id: "a", deadline: "2027-01-30" }, { id: "c" }], records)).toEqual([]);
    expect(inventedDeadlines([{ id: "c", aliases: ["b"], deadline: "2027-02-01" }], records)).toEqual([]);
    expect(inventedDeadlines([{ id: "a", deadline: "invented" }], records)).toEqual(["a"]);
    expect(inventedDeadlines([{ id: "a", deadline: "2027-02-01" }], records)).toEqual(["a"]);
    expect(inventedDeadlines([{ id: "a" }], records)).toEqual(["a"]);
  });
});

describe("the flags of a command", () => {
  // Read through the namespace: these exports are what this file asks for.
  const { COMMAND_FLAGS, unsupportedFlags } = commandHelp as typeof commandHelp & Record<string, any>;

  it("are refused by a command that does not read them, before it does anything", async () => {
    const before = tree(dir);
    for (const args of [
      ["scan", "--fixture", fixture("f", "Vincennes", [poi(1, "Kiosque", 48.89)]), "--out", join(dir, "o"), "--list"],
      ["ingest", "--country", "gb", "--forget", "--out", dir],
      ["check", "--run", dir, "--no-people"],
      ["tender", "--run", dir, "--min-value", "3"],
    ]) {
      expect(await cli(...args), args.join(" ")).toBe(2);
      expect(stderr).toMatch(/does not take --/);
    }
    rmSync(join(dir, "f"), { recursive: true });
    expect(tree(dir)).toEqual(before);
  });

  it("are refused by a tenders render that would ignore them", async () => {
    const run = tenderRun();
    const before = tree(run);
    expect(await cli("render", "--run", run, "--no-people")).toBe(2);
    expect(tree(run)).toEqual(before);
  });

  it("name every flag, and only flags, that exist", () => {
    expect(Object.keys(COMMAND_FLAGS).sort()).toEqual([...COMMANDS].sort());
    const declared = [...VALUE_FLAGS, ...BOOL_FLAGS].filter((f) => f !== "stdout");
    expect([...new Set(Object.values(COMMAND_FLAGS).flat())].sort()).toEqual([...declared].sort());
  });

  it("cover everything the command's own code reads", () => {
    const source = readFileSync(join(ROOT, "src", "cli.ts"), "utf8") + readFileSync(join(ROOT, "src", "tenders", "cli.ts"), "utf8");
    for (const command of COMMANDS) {
      const body = source.match(new RegExp(`async function cmd${command[0]!.toUpperCase()}${command.slice(1)}\\([\\s\\S]*?\\n}\\n`))?.[0];
      if (!body) continue;
      const reads = [...body.matchAll(/values\.(\w+)|values\["([\w-]+)"\]|bools\.has\("([\w-]+)"\)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
      expect(
        reads.filter((f) => !COMMAND_FLAGS[command]!.includes(f)),
        command,
      ).toEqual([]);
    }
  });

  it("are the ones every documented command line uses", () => {
    const skill = join(ROOT, "skills", "ultraprospect");
    const docs = [join(ROOT, "README.md"), join(skill, "SKILL.md"), ...readdirSync(join(skill, "references")).map((f) => join(skill, "references", f))];
    const flags = new Set<string>([...VALUE_FLAGS, ...BOOL_FLAGS]);
    let seen = 0;
    for (const text of [HELP, ...docs.map((f) => readFileSync(f, "utf8"))]) {
      for (const m of text.matchAll(/ultraprospect(?:\.mjs)?\s+([a-z]+)((?:[^\n`|&#)]|\\\n)*)/g)) {
        const command = m[1]!;
        if (!(COMMANDS as readonly string[]).includes(command)) continue;
        const given = [...m[2]!.matchAll(/--([a-z-]+)/g)].map((f) => f[1]!).filter((f) => flags.has(f));
        seen++;
        expect(unsupportedFlags(command, {}, new Set(given)), m[0]).toEqual([]);
      }
    }
    expect(seen).toBeGreaterThan(30);
  });
});

describe("the README", () => {
  it("gives every scan a place to look at", () => {
    const lines = readFileSync(join(ROOT, "README.md"), "utf8").match(/^.*ultraprospect scan .*$/gm) ?? [];
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines.filter((l) => /\s--/.test(l))) expect(line).toMatch(/--(where|lat|bbox|fixture) /);
  });
});
