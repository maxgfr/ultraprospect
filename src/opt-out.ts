// Companies that object to prospecting.
//
// A register can publish that a company does not want its data reused for
// prospecting. Such a company is not a prospect, so it is taken out of
// places.json, which every later stage reads: no search is spent on it, no page
// fetched, no row written. It is set aside in OPTED_OUT.json rather than
// deleted, so the run can say how many there were, a pair can still be
// adjudicated against its record, and `--include-opted-out` can show it marked.
//
// THREE STATES. Most registers have no such field, and an OSM-only place has no
// register record at all. Both are "unknown". Only a register that answered
// "no objection" gives "no".
import { join } from "node:path";
import { readJsonSafe } from "./engine.js";
import { writeJson } from "./run.js";
import type { Place, RunManifest } from "./types.js";

export const OPTED_OUT_FILE = "OPTED_OUT.json";
export const OPTED_OUT_MARK = " (objects to prospecting)";

export type OptOutStatus = "yes" | "no" | "unknown";

export function optOutOf(place: Pick<Place, "registry">): OptOutStatus {
  const said = place.registry?.prospectingOptOut;
  return said === true ? "yes" : said === false ? "no" : "unknown";
}

/** The company's name, marked when it objected. For every surface that shows it. */
export const markedName = (place: Place): string => (optOutOf(place) === "yes" ? `${place.name}${OPTED_OUT_MARK}` : place.name);

/** Whether the run was scanned with `--include-opted-out`, as its manifest records it. */
export function bindsOptedOut(manifest: Pick<RunManifest, "filters"> | undefined): boolean {
  return manifest?.filters?.includeOptedOut === true;
}

/** The places this run has set aside. Empty on a run that has none. */
export function readOptedOut(runDir: string): Place[] {
  const held = readJsonSafe(join(runDir, OPTED_OUT_FILE));
  return Array.isArray(held) ? (held as Place[]) : [];
}

export function splitOptedOut(places: readonly Place[]): { kept: Place[]; optedOut: Place[] } {
  return { kept: places.filter((p) => optOutOf(p) !== "yes"), optedOut: places.filter((p) => optOutOf(p) === "yes") };
}

/** "1 registered an objection to commercial prospecting; 2 …": why they are out. */
export function optOutReasons(optedOut: readonly Place[]): string {
  const partial = optedOut.filter((p) => p.registry?.prospectingOptOutBasis === "diffusion").length;
  const direct = optedOut.length - partial;
  return [
    direct ? `${direct} registered an objection to commercial prospecting (GDPR art. 21)` : "",
    partial ? `${partial} asked the register for partial publication only, which rules prospecting out` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * Set aside whatever a stage has just found to object, before it is written.
 *
 * `places` is the caller's array and is changed in place, because the caller
 * goes on to write it. `held` is what the run had already set aside.
 */
export function settleOptedOut(runDir: string, manifest: RunManifest, places: Place[], held: readonly Place[] = readOptedOut(runDir)): number {
  if (bindsOptedOut(manifest)) return 0;
  const { kept, optedOut } = splitOptedOut(places);
  const all = [...held, ...optedOut];
  if (optedOut.length) places.splice(0, places.length, ...kept);
  if (all.length || manifest.counts.optedOut) writeJson(runDir, OPTED_OUT_FILE, all);
  manifest.counts.optedOut = all.length;
  manifest.counts.places = places.length;
  manifest.counts.withWebsite = places.filter((p) => p.website?.url).length;
  return optedOut.length;
}

/** What a render did with the companies that object. */
export interface OptOutSummary {
  shown: boolean;
  count: number;
  reasons: string;
}

/** The sentence every deliverable carries about them. Undefined when there are none. */
export function optOutSentence(o: OptOutSummary | undefined): string | undefined {
  if (!o?.count) return undefined;
  const who = o.count === 1 ? "1 company" : `${o.count} companies`;
  return o.shown
    ? `${who} in these files object${o.count === 1 ? "s" : ""} to prospecting and ${o.count === 1 ? "is" : "are"} marked: do not contact ${o.count === 1 ? "it" : "them"} (${o.reasons}).`
    : `${who} left out: ${o.count === 1 ? "it objects" : "they object"} to prospecting (${o.reasons}).`;
}
