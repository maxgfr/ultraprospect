// A company that objected to prospecting is not a prospect.
//
// The French register publishes the objection. These tests hold the default (the
// company is left out of the results, and the run says how many and why), the
// flag that shows it marked, and the third state: a register that says nothing
// is "unknown", never "no objection".
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { persistConfirm } from "../src/confirm.js";
import { toCsv } from "../src/csv.js";
import { factSheet } from "../src/dossier.js";
import { expandRecord } from "../src/registry/fr-sirene.js";
import type { RegistryRecord } from "../src/registry/types.js";
import type { OsmPoi, Place, RunManifest } from "../src/types.js";
import { buildDelta, diffRuns } from "../src/watch.js";
import { rec } from "./factories.js";

let dir: string;
let stdout: string;
let stderr: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ultraprospect-optout-"));
  stdout = "";
  stderr = "";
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
  rmSync(dir, { recursive: true, force: true });
});

const json = <T>(...path: string[]): T => JSON.parse(readFileSync(join(...path), "utf8")) as T;
const names = (runDir: string) => json<Place[]>(runDir, "places.json").map((p) => p.name);

const poi = (id: number, name: string, lat: number): OsmPoi => ({
  id: `n${id}`,
  osmType: "node",
  osmId: id,
  name,
  lat,
  lon: 2.4397,
  tags: { name, shop: "bakery" },
});
const record = (n: number, legalName: string, lat: number, over: Partial<RegistryRecord> = {}): RegistryRecord =>
  rec({ id: `99900010${n}`, establishmentId: `99900010${n}00011`, legalName, lat, ...over });

/** Objecting (seen by both lanes), consenting, silent, and one the register only publishes in part. */
function fixture(): string {
  const at = join(dir, "fixture");
  mkdirSync(at);
  const target = { query: "Test", label: "Test", lat: 48.85, lon: 2.44, bbox: [48.8, 48.9, 2.4, 2.5], countryCode: "fr", source: "nominatim" };
  writeFileSync(join(at, "target.json"), JSON.stringify(target));
  writeFileSync(join(at, "osm.json"), JSON.stringify([poi(1, "Boulangerie Lorbeau", 48.841), poi(5, "Kiosque Sans Registre", 48.89)]));
  writeFileSync(
    join(at, "registry.json"),
    JSON.stringify([
      record(1, "BOULANGERIE LORBEAU", 48.841, { prospectingOptOut: true, prospectingOptOutBasis: "prospecting" }),
      record(2, "VAUCLAIR", 48.851, { prospectingOptOut: false }),
      record(3, "TELMONTE", 48.861),
      record(4, "GINESTET", 48.871, { prospectingOptOut: true, prospectingOptOutBasis: "diffusion" }),
    ]),
  );
  return at;
}

let runs = 0;

async function scan(...flags: string[]): Promise<string> {
  // An --out of its own: a run directory is named after the second it was made in.
  expect(await main(["scan", "--fixture", fixture(), "--out", join(dir, `out-${runs++}`), "--json", ...flags])).toBe(0);
  const run = (JSON.parse(stdout) as { run: string }).run;
  stdout = "";
  return run;
}

describe("what the French register says", () => {
  const entity = (over: object) => ({
    siren: "111111111",
    nature_juridique: "5710",
    nom_complet: "EXEMPLE",
    statut_diffusion: "O",
    matching_etablissements: [{ siret: "11111111100011", adresse: "1 RUE X 77630 BARBIZON", statut_diffusion_etablissement: "O" }],
    ...over,
  });

  it("keeps three states apart: objected, not objected, not said", () => {
    expect(expandRecord(entity({ opposition_diffusion_commerciale: true }))[0]).toMatchObject({
      prospectingOptOut: true,
      prospectingOptOutBasis: "prospecting",
    });
    expect(expandRecord(entity({ opposition_diffusion_commerciale: false }))[0]!.prospectingOptOut).toBe(false);
    // `null` is "absent from the RNE" in the API's own words, and a missing field says no more.
    expect(expandRecord(entity({ opposition_diffusion_commerciale: null }))[0]).not.toHaveProperty("prospectingOptOut");
    expect(expandRecord(entity({}))[0]).not.toHaveProperty("prospectingOptOut");
  });

  it("reads partial diffusion as an objection, whatever the RNE field says", () => {
    expect(expandRecord(entity({ opposition_diffusion_commerciale: false, statut_diffusion: "P" }))[0]).toMatchObject({
      prospectingOptOut: true,
      prospectingOptOutBasis: "diffusion",
    });
  });
});

describe("scan", () => {
  it("leaves objecting companies out, including the shopfront OSM saw, and says how many and why", async () => {
    const run = await scan();
    expect(names(run).sort()).toEqual(["Kiosque Sans Registre", "TELMONTE", "VAUCLAIR"]);
    const manifest = json<RunManifest>(run, "manifest.json");
    expect(manifest.counts.places).toBe(3);
    expect(manifest.counts.optedOut).toBe(2);
    expect(json<Place[]>(run, "OPTED_OUT.json").map((p) => p.name)).toContain("Boulangerie Lorbeau");
    expect(stderr).toMatch(/2 left out: they object to prospecting \(1 .*commercial prospecting.*; 1 .*partial publication/);
    expect(stderr).toContain("--include-opted-out");
  });

  it("shows them, marked, when asked", async () => {
    const run = await scan("--include-opted-out");
    expect(names(run)).toContain("Boulangerie Lorbeau");
    expect(json<RunManifest>(run, "manifest.json").filters.includeOptedOut).toBe(true);
    expect(await main(["render", "--run", run])).toBe(0);
    const csv = readFileSync(join(run, "PROSPECTS.csv"), "utf8");
    expect(csv.split("\n").find((l) => l.includes("Lorbeau"))).toMatch(/,yes$/);
    expect(readFileSync(join(run, "REPORT.md"), "utf8")).toMatch(/Boulangerie Lorbeau \(objects to prospecting\)/);
    expect(readFileSync(join(run, "index.html"), "utf8")).toMatch(/Boulangerie Lorbeau \(objects to prospecting\)/);
  });
});

describe("render", () => {
  it("states what was left out in the report and the page, and never names it", async () => {
    const run = await scan();
    await main(["render", "--run", run]);
    for (const file of ["REPORT.md", "index.html"]) {
      const text = readFileSync(join(run, file), "utf8");
      expect(text, file).toMatch(/2 companies (were )?left out/i);
      expect(text, file).not.toContain("Lorbeau");
    }
    expect(readFileSync(join(run, "PROSPECTS.csv"), "utf8")).not.toContain("Lorbeau");
    expect(readFileSync(join(run, "prospects.json"), "utf8")).not.toContain("Lorbeau");
  });

  it("can show them later without another sweep", async () => {
    const run = await scan();
    await main(["render", "--run", run, "--include-opted-out"]);
    expect(readFileSync(join(run, "PROSPECTS.csv"), "utf8")).toMatch(/Boulangerie Lorbeau.*,yes\n/);
    expect(names(run)).not.toContain("Boulangerie Lorbeau");
  });

  it("says they are in the files only when a filter left them there", async () => {
    const run = await scan();
    await main(["render", "--run", run, "--include-opted-out", "--min-score", "1"]);
    expect(readFileSync(join(run, "PROSPECTS.csv"), "utf8")).not.toContain("Lorbeau");
    for (const file of ["REPORT.md", "index.html"]) expect(readFileSync(join(run, file), "utf8"), file).not.toMatch(/in these files object/);
  });

  it("leaves them out of a run an older version scanned, which kept them in places.json", async () => {
    const run = await scan("--include-opted-out");
    const manifest = json<RunManifest>(run, "manifest.json");
    delete manifest.filters.includeOptedOut;
    writeFileSync(join(run, "manifest.json"), JSON.stringify(manifest));
    await main(["render", "--run", run]);
    expect(readFileSync(join(run, "PROSPECTS.csv"), "utf8")).not.toContain("Lorbeau");
  });

  it("writes unknown where no register said anything, and no only where one did", async () => {
    const run = await scan();
    const lines = toCsv(json<Place[]>(run, "places.json")).trim().split("\n");
    const cell = (name: string) =>
      lines
        .find((l) => l.includes(name))!
        .split(",")
        .at(-1);
    expect(cell("VAUCLAIR")).toBe("no");
    expect(cell("TELMONTE")).toBe("unknown");
    expect(cell("Kiosque Sans Registre")).toBe("unknown");
  });
});

describe("a later stage that attaches an objecting record", () => {
  const undecided = (run: string) => {
    const pair = {
      osmId: "n5",
      connectorId: "fr-sirene",
      registryId: "99900010100011",
      score: 0.5,
      parts: { distance: 0, name: 0.5, enseigne: 0, address: 0 },
      distanceM: 9,
    };
    writeFileSync(join(run, "MATCH.todo.json"), JSON.stringify({ version: 1, generatedAt: "", pairs: [pair] }));
  };

  it("match --apply takes the merged place out of the results", async () => {
    const run = await scan();
    // The objecting record alone, as an unmatched register row: the shopfront is still listed.
    const out = json<Place[]>(run, "OPTED_OUT.json").map((p) =>
      p.registry?.establishmentId === "99900010100011" ? { ...p, id: "fr-sirene:99900010100011", osm: undefined, sources: ["registry"] } : p,
    );
    writeFileSync(join(run, "OPTED_OUT.json"), JSON.stringify(out));
    undecided(run);
    writeFileSync(join(dir, "v.json"), JSON.stringify([{ osmId: "n5", registryId: "99900010100011", connectorId: "fr-sirene", merge: true, why: "same" }]));
    expect(await main(["match", "--run", run, "--apply", join(dir, "v.json")])).toBe(0);
    expect(names(run)).not.toContain("Kiosque Sans Registre");
    expect(json<Place[]>(run, "OPTED_OUT.json")).toHaveLength(2);
    expect(json<RunManifest>(run, "manifest.json").counts).toMatchObject({ places: 2, optedOut: 2 });
  });

  it("confirm does the same", async () => {
    const run = await scan();
    const places = json<Place[]>(run, "places.json");
    const place = places.find((p) => p.name === "Kiosque Sans Registre")!;
    place.registry = record(9, "KIOSQUE", 48.89, { prospectingOptOut: true, prospectingOptOutBasis: "prospecting" });
    persistConfirm(run, places, json<RunManifest>(run, "manifest.json"), {
      verified: 1,
      matched: 0,
      attested: 0,
      notFound: 0,
      notAsked: 0,
      undecided: [],
      records: [place.registry],
      notes: [],
      coverage: { lane: "registry", mode: "confirm", requested: 1, returned: 1, truncated: false },
    });
    expect(names(run)).not.toContain("Kiosque Sans Registre");
    expect(json<RunManifest>(run, "manifest.json").counts.optedOut).toBe(3);
  });
});

describe("watch", () => {
  it("reports a company that now objects as that, not as gone", async () => {
    const before = await scan("--include-opted-out");
    rmSync(join(dir, "fixture"), { recursive: true });
    const after = await scan();
    expect(await main(["watch", "--run", after, "--since", before])).toBe(0);
    const delta = readFileSync(join(after, "DELTA.md"), "utf8");
    expect(delta).toMatch(/## Object to prospecting[\s\S]*Boulangerie Lorbeau/);
    expect(delta).not.toContain("## Gone from the sweep");
  });

  const section = (delta: string, title: string) => delta.split("\n## ").find((part) => part.startsWith(title)) ?? "";

  it("never lists one as a prospect when the run keeps them", async () => {
    const before = await scan();
    writeFileSync(join(before, "places.json"), "[]");
    rmSync(join(before, "OPTED_OUT.json"));
    rmSync(join(dir, "fixture"), { recursive: true });
    const after = await scan("--include-opted-out");
    const places = json<Place[]>(after, "places.json");
    const shop = places.find((p) => p.name === "Boulangerie Lorbeau")!;
    shop.signals = { isHiring: true, openRoles: 2 } as Place["signals"];
    shop.jobs = [{ title: "Boulanger" }] as Place["jobs"];
    writeFileSync(join(after, "places.json"), JSON.stringify(places));
    expect(await main(["watch", "--run", after, "--since", before])).toBe(0);
    const delta = readFileSync(join(after, "DELTA.md"), "utf8");
    expect(section(delta, "New to the territory")).toContain("Kiosque Sans Registre");
    expect(section(delta, "Object to prospecting")).toContain("**Boulangerie Lorbeau (objects to prospecting)**");
    expect(delta.split("Boulangerie Lorbeau")).toHaveLength(2);
  });

  it("nor when it begins to hire after it objected", async () => {
    const before = await scan("--include-opted-out");
    const kept = json<Place[]>(before, "places.json");
    const shop = kept.find((p) => p.name === "Boulangerie Lorbeau")!;
    const hiring = kept.map((p) => (p === shop ? { ...p, signals: { isHiring: true, openRoles: 2 }, jobs: [{ title: "Boulanger" }] } : p)) as Place[];
    expect(diffRuns(kept, hiring)).toMatchObject({ startedHiring: [], newRoles: [], optedOut: [] });
    // It objects only now, and still has a site and a job.
    const earlier = kept.map((p) => (p === shop ? { ...p, registry: { ...p.registry!, prospectingOptOut: false } } : p)) as Place[];
    const delta = diffRuns(earlier, hiring);
    expect(delta.startedHiring).toEqual([]);
    expect(delta.optedOut.map((p) => p.name)).toEqual(["Boulangerie Lorbeau"]);
  });

  it("nor when this run lost the register record that says so", async () => {
    const before = await scan();
    const set = json<Place[]>(before, "OPTED_OUT.json");
    const shop = set.find((p) => p.name === "Boulangerie Lorbeau")!;
    const unmatched: Place = { ...shop, registry: undefined, sources: ["osm"] };
    const delta = diffRuns(json<Place[]>(before, "places.json"), [unmatched], [], set);
    expect(delta.appeared).toEqual([]);
    expect(delta.optedOut).toEqual([unmatched]);
    expect(buildDelta(delta, json<RunManifest>(before, "manifest.json"), json<RunManifest>(before, "manifest.json"))).toContain(
      "**Boulangerie Lorbeau (objects to prospecting)**",
    );
    // A register that answers "no objection" now is believed.
    const cleared: Place = { ...shop, registry: { ...shop.registry!, prospectingOptOut: false } };
    expect(diffRuns([], [cleared], [], set).appeared).toEqual([cleared]);
  });
});

describe("the fact sheet", () => {
  it("says which of the three states applies", () => {
    const place = (registry?: RegistryRecord): Place => ({
      id: "x",
      name: "X",
      sources: ["osm"],
      registry,
      address: {},
      contacts: { emails: [], phones: [], socials: [], people: [] },
      jobs: [],
      pages: [],
    });
    expect(factSheet(place(record(1, "A", 1, { prospectingOptOut: true })))).toContain("OBJECTS TO PROSPECTING");
    expect(factSheet(place(record(1, "A", 1, { prospectingOptOut: false })))).toMatch(/objection to prospecting: none recorded/);
    expect(factSheet(place(record(1, "A", 1)))).toMatch(/objection to prospecting: unknown/);
    expect(factSheet(place())).toMatch(/objection to prospecting: unknown/);
  });
});
