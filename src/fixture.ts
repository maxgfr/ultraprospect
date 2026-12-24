// Replaying a recorded sweep instead of calling five live services.
//
// Every upstream this skill uses is public infrastructure that changes hourly
// and goes down weekly. That makes a live end-to-end test useless as a gate: it
// fails on a plane, it fails when Overpass is busy, and its failures say
// nothing about the code. So the discovery lanes can be fed from a recorded
// run — the real bytes those APIs actually returned, committed under
// assets/fixtures/ — and everything downstream of retrieval (fusion, scoring,
// gating, rendering) is then exercised deterministically and offline.
//
// This is the fixture side of the same coin as evals/: the unit suite proves
// the parts, the fixture proves the pipeline, and the network suite (opt-in)
// proves the upstreams still speak the shape we recorded.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isNoWrite, readJsonSafe, writeArtifact } from "./engine.js";
import type { GeoTarget, LaneCoverage, OsmPoi } from "./types.js";
import type { RegistryRecord } from "./registry/types.js";

/** An establishment the register keeps back: its identifiers, and nothing about the person. */
export interface WithheldEstablishment {
  connectorId: string;
  id: string;
  establishmentId: string;
}

export interface Fixture {
  target: GeoTarget;
  osm: OsmPoi[];
  registry: RegistryRecord[];
  /**
   * What each lane covered when it was recorded. Absent from a fixture recorded
   * before `lanes.json`, whose replay cannot say whether a lane had failed.
   */
  lanes?: LaneCoverage[];
  /** Establishments whose owner opposed their publication: a replay has to leave them out too. */
  withheld?: WithheldEstablishment[];
  /** Which connector recorded the register side. Read off the records themselves. */
  connectorId?: string;
}

/** The coverage of a recorded sweep: without it a replay reports a lane that failed as complete. */
const LANES_FILE = "lanes.json";
/** Written only when there is one. Without it a replay lists the shop of a person who opposed. */
const WITHHELD_FILE = "withheld.json";

/**
 * Load a recorded sweep.
 *
 * Throws rather than degrading: a fixture run that silently falls back to an
 * empty lane would turn a broken gate into a green one.
 */
export function loadFixture(dir: string): Fixture {
  const target = readJsonSafe(join(dir, "target.json")) as GeoTarget | undefined;
  if (!target) throw new Error(`${join(dir, "target.json")} is missing — a fixture needs the geocoded target it was recorded for`);
  for (const file of ["osm.json", "registry.json"]) {
    if (!existsSync(join(dir, file))) throw new Error(`${join(dir, file)} is missing — record it with \`ultraprospect scan --record <dir>\``);
  }
  const lane = <T>(file: string): T[] => {
    const value = readJsonSafe(join(dir, file));
    if (!Array.isArray(value)) throw new Error(`${join(dir, file)} must contain a JSON array — repair or re-record the fixture`);
    return value as T[];
  };
  const registry = lane<RegistryRecord>("registry.json");
  const lanes = existsSync(join(dir, LANES_FILE)) ? lane<LaneCoverage>(LANES_FILE) : undefined;
  return {
    target,
    osm: lane<OsmPoi>("osm.json"),
    registry,
    lanes,
    withheld: existsSync(join(dir, WITHHELD_FILE)) ? lane<WithheldEstablishment>(WITHHELD_FILE) : undefined,
    connectorId: registry[0]?.connectorId ?? lanes?.find((l) => l.lane === "registry" && l.mode === "sweep")?.connectorId,
  };
}

/**
 * Write this run's raw lane output as a fixture someone else can replay.
 *
 * Deliberately records the LANE output rather than HTTP bodies. What must stay
 * stable for the pipeline tests is the shape this code turns responses into;
 * recording raw Overpass JSON would also pin the tag catalogue and the query
 * builder, so any catalogue edit would look like a regression.
 */
export function recordFixture(
  dir: string,
  outcome: { osm: OsmPoi[]; registry: RegistryRecord[]; withheld?: readonly WithheldEstablishment[]; manifest?: { lanes: LaneCoverage[] } },
  target: GeoTarget,
): void {
  // Under `--stdout` the three files are collected, not written, so the
  // directory would be the only thing left on disk.
  if (!isNoWrite()) mkdirSync(dir, { recursive: true });
  writeArtifact(join(dir, "target.json"), JSON.stringify(target, null, 2) + "\n");
  writeArtifact(join(dir, "osm.json"), JSON.stringify(outcome.osm, null, 2) + "\n");
  writeArtifact(join(dir, "registry.json"), JSON.stringify(outcome.registry, null, 2) + "\n");
  if (outcome.withheld?.length) writeArtifact(join(dir, WITHHELD_FILE), JSON.stringify(outcome.withheld, null, 2) + "\n");
  if (outcome.manifest) writeArtifact(join(dir, LANES_FILE), JSON.stringify(outcome.manifest.lanes, null, 2) + "\n");
}
