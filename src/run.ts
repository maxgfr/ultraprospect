// The run directory: where a territory sweep lives on disk.
//
// Layout (everything relative to <out>/runs/<slug>-<id>/):
//
//   manifest.json     what was asked, what each lane returned, what was capped
//   osm.json          raw OSM lane output, never overwritten by later stages
//   registry.json     raw register lane output, likewise
//   places.json       the fused entities — the ONLY input the rest of the run reads
//   MATCH.todo.json   pairs the matcher refused to decide alone
//   pages/<slug>/     one markdown extract per fetched page, cited as [P#]
//   dossiers/<slug>.md  the agent's write-up
//
// Raw lane output is kept beside the fused result on purpose. When a match
// looks wrong six weeks later, the question is always "what did the upstream
// actually say", and re-running the sweep answers a different question because
// the upstreams have moved.
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isNoWrite, readJsonSafe, readManifest, runId, slugify, writeArtifact, writeManifest } from "./engine.js";
import { connectorById } from "./registry/index.js";
import { shortLabel } from "./util.js";
import type { LaneCoverage, Place, RunManifest } from "./types.js";
import { VERSION } from "./version.js";

/** Default root, relative to the working directory. Overridden by `--out`. */
export const DEFAULT_OUT = ".ultraprospect";

export interface RunPaths {
  root: string;
  dir: string;
  slug: string;
  id: string;
}

// `shortLabel` lives in util.ts — a pure string function, and one the register
// connectors need. Importing it from here made registry/index -> gb-companies-house
// -> run -> registry/index a cycle, which left CONNECTORS half-undefined at module
// init: every connector read as `undefined` and the table's own tests crashed
// before asserting anything. Re-exported so the existing call sites are unchanged.
export { shortLabel } from "./util.js";

export function newRun(outRoot: string, label: string): RunPaths {
  const slug = slugify(shortLabel(label)) || "run";
  const id = runId();
  const root = resolve(outRoot);
  return { root, dir: claimRunDir(root, `${slug}-${id}`), slug, id };
}

/**
 * A run directory nobody else has: `<root>/runs/<name>`, or `<name>-2`, `-3`….
 *
 * A name is a label and the second it was made in, so two runs over the same
 * place within one second had the same one, and the later replaced the records
 * of the earlier. Creating the folder is the claim: `mkdir` fails when it exists,
 * for two processes started together too.
 */
export function claimRunDir(root: string, name: string): string {
  const runs = join(root, "runs");
  // `--stdout` promises to write nothing. Every artifact already honours it
  // through the engine's writeArtifact, and an empty runs/<slug>-<id>/ left
  // behind by this mkdir was the one thing on disk that did not.
  if (isNoWrite()) return join(runs, name);
  mkdirSync(runs, { recursive: true });
  for (let n = 1; ; n++) {
    const dir = join(runs, n === 1 ? name : `${name}-${n}`);
    try {
      mkdirSync(dir);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * The newest run under `runsDir` that `accept` takes, by the build time its
 * manifest records. The folder name leads with the place, so sorting names
 * picked by alphabet: Zurich, scanned first, over Agen, scanned last.
 */
export function newestRun(runsDir: string, accept: (m: RunManifest) => boolean = () => true): string | undefined {
  const runs = readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, m: readManifest<RunManifest>(join(runsDir, e.name)) }))
    .filter((c): c is { name: string; m: RunManifest } => Boolean(c.m && accept(c.m)))
    .sort((a, b) => (a.m.builtAt ?? "").localeCompare(b.m.builtAt ?? "") || a.name.localeCompare(b.name, "en", { numeric: true }));
  const newest = runs.at(-1);
  return newest && join(runsDir, newest.name);
}

/**
 * Resolve `--run` to a run directory.
 *
 * Accepts the directory itself, or an `--out` root whose newest run is taken.
 * The convenience matters: every command after `scan` needs the run, and making
 * a human paste a timestamped path each time is how a wrong path gets pasted.
 */
export function resolveRun(pathOrRoot: string): string {
  const p = resolve(pathOrRoot);
  if (existsSync(join(p, "manifest.json"))) return p;
  const runsDir = existsSync(join(p, "runs")) ? join(p, "runs") : p;
  if (!existsSync(runsDir)) throw new Error(`no run directory at ${p}`);
  const newest = newestRun(runsDir);
  if (!newest) throw new Error(`no run with a manifest.json under ${runsDir}`);
  return newest;
}

/**
 * The run's manifest, or a clear failure.
 *
 * Delegates the read to the engine's `readManifest` — which is tolerant by
 * design — and turns "not there" into a message naming the directory. Every
 * command after `scan` needs this file, and "cannot read property lanes of
 * undefined" is a worse thing to hand someone who pasted the wrong path.
 */
export function requireManifest(runDir: string): RunManifest {
  const m = readManifest<RunManifest>(runDir);
  if (!m) throw new Error(`${join(runDir, "manifest.json")} is missing or unreadable — is this a run directory?`);
  return m;
}

/**
 * Persist the manifest through the engine's writer.
 *
 * Not a plain write: `writeManifest` is atomic (this is the file most likely to
 * be read while it is written — an MCP server and a CLI both reach for it) and
 * it honours the no-write gate, so a `--stdout` run leaves the disk untouched.
 */
export function writeRunManifest(runDir: string, manifest: RunManifest): void {
  writeManifest(runDir, manifest);
}

export function readPlaces(runDir: string): Place[] {
  const places = readJsonSafe(join(runDir, "places.json")) as Place[] | undefined;
  if (!places) throw new Error(`${join(runDir, "places.json")} is missing — run \`ultraprospect scan\` first`);
  return places;
}

export function writePlaces(runDir: string, places: readonly Place[]): void {
  writeArtifact(join(runDir, "places.json"), JSON.stringify(places, null, 2) + "\n");
}

export function writeJson(runDir: string, file: string, value: unknown): void {
  writeArtifact(join(runDir, file), JSON.stringify(value, null, 2) + "\n");
}

export function readPageText(runDir: string, extractRelPath: string): string | undefined {
  const p = join(runDir, extractRelPath);
  if (!existsSync(p)) return undefined;
  return readFileSync(p, "utf8");
}

/**
 * The attributions that always apply, whatever the territory.
 *
 * OSM and the geocoders run on every run. Register attributions are NOT here:
 * they are per-connector and only travel when that connector actually answered,
 * which is what `licencesFor` assembles. Listing France's Licence Ouverte on a
 * German run would be a false claim about the provenance of the data.
 */
export const LICENCES = [
  "Places and tags: © OpenStreetMap contributors, ODbL (https://www.openstreetmap.org/copyright)",
  "Geocoding: Nominatim (ODbL) and Base Adresse Nationale (Licence Ouverte 2.0)",
];

/**
 * The attributions this run actually owes, given which connectors returned data.
 *
 * `connectorId` ON A CONFIRM LANE IS A LIST. `confirm` asks several authorities
 * about each company and records every one that answered, joined with commas
 * ("eu-vies,gleif"). Reading that as a single id resolved nothing, so a confirm
 * run that used more than one connector shipped with NO register attribution at
 * all — silently, and precisely on the runs where it matters: a German confirm
 * always uses more than one, and OffeneRegister is CC-BY 4.0, where attribution
 * is a licence CONDITION rather than a courtesy.
 *
 * A single-connector lane resolved fine, which is why this survived: the broken
 * case and the working case look identical in the manifest apart from a comma.
 */
export function licencesFor(lanes: readonly LaneCoverage[], held: readonly { connectorId: string }[] = []): string[] {
  const out = [...LICENCES];
  const owe = (id: string) => {
    const licence = connectorById(id.trim())?.licence;
    if (licence && !out.includes(licence)) out.push(licence);
  };
  for (const lane of lanes) {
    if (lane.lane !== "registry" || !lane.connectorId || lane.returned <= 0) continue;
    for (const id of lane.connectorId.split(",")) owe(id);
  }
  // …and for every record the run still holds, whichever pass wrote it.
  for (const id of new Set(held.map((record) => record.connectorId))) owe(id);
  return out;
}

export function emptyManifest(label: string): RunManifest {
  // The slug is the short place name, not the geocoder's full administrative
  // chain — it titles the report and the page.
  const slug = shortLabel(label);
  return {
    version: 1,
    tool: "ultraprospect",
    toolVersion: VERSION,
    builtAt: new Date().toISOString(),
    slug,
    target: { query: "", label: "", lat: 0, lon: 0, bbox: [0, 0, 0, 0], source: "nominatim" },
    filters: {},
    lanes: [],
    counts: {
      osm: 0,
      registry: 0,
      registryWithCoordinates: 0,
      byConnector: {},
      places: 0,
      merged: 0,
      mergedByIdentifier: 0,
      undecided: 0,
      withWebsite: 0,
      corroboratedWebsites: 0,
      enrichedTier1: 0,
      enrichedTier2: 0,
      confirmed: 0,
      dossiers: 0,
    },
    truncated: false,
    notes: [],
    licences: LICENCES,
    timings: {},
  };
}
