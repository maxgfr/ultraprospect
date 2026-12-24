// `scan` — turn a resolved place into a list of companies.
//
// Runs the lanes, fuses them, and writes the run. The interesting decisions are
// all about honesty rather than about retrieval:
//
//   * Each lane reports its own coverage, and a truncation anywhere sets
//     `manifest.truncated`. Every renderer leads with that flag. A prospect file
//     that quietly covers 40% of a town is worse than no file, because nobody
//     downstream can tell.
//   * The register lane runs whatever register the country actually has. Exactly
//     one of them — France's — can enumerate a territory without a key, so
//     everywhere else this stage covers the ground with OSM alone and `confirm`
//     does the register work per company afterwards. The manifest records WHICH
//     of the two happened; a reader who cannot tell a swept territory from a
//     confirmed one will read every number here as complete.
//   * Fusion never invents. A pair the matcher is unsure about produces two
//     entities plus a to-do, not one entity and a shrug.
import { poiCategory, poiContacts, poiWebsite } from "./overpass.js";
import { fetchOsmPois } from "./overpass.js";
import { buildMatchTodo, type DeclaredIdentifier, matchLanes } from "./match.js";
import { connectorById, connectorsFor, noSweepReason, unknownConnectorIds } from "./registry/index.js";
import { recordKey } from "./registry/types.js";
import type { ConnectorContext, RegistryRecord } from "./registry/types.js";
import type { GeoTarget, LaneCoverage, MatchCandidate, OsmPoi, Place, RunManifest } from "./types.js";
import { emptyManifest, licencesFor, writeJson, writePlaces, writeRunManifest } from "./run.js";
import { loadFixture, type WithheldEstablishment } from "./fixture.js";
import { laneGateRefusal, legalFormGateRefusal, parseCategories, sizeGateRefusal } from "./category.js";
import { naceSection } from "./classification/nace.js";
import { markDeclaredObjectors, OPTED_OUT_FILE, optOutReasons, splitOptedOut } from "./opt-out.js";
import { firstText } from "./util.js";

const REPLAYED = "replayed from a fixture";
/** A fixture recorded before coverage was: a lane that had failed looks like one that found less. */
const REPLAYED_BLIND = `${REPLAYED} that does not say whether the lane was complete`;

export interface ScanFilters {
  /** OSM catalogue groups to keep. Empty means every group. */
  osmGroups?: string[];
  /**
   * One targeting vocabulary aimed at BOTH lanes: `amenity=cafe`, `shop`,
   * `naf=56.30Z`, `nace=I`. See `src/category.ts` for the grammar.
   */
  categories?: string[];
  /**
   * Which lanes a `--category` list is allowed to leave unfiltered.
   *
   * Undefined means "neither": a list that narrows only one lane is refused,
   * because a half-narrowed run is the failure `--category` exists to remove
   * and it is invisible in the output.
   */
  categoryLane?: "osm" | "registry" | "both";
  /** Activity codes in the register's own scheme: NAF in France, SIC in the UK. */
  activityCodes?: string[];
  /** Section letters, in the country's own vocabulary. NACE A-U in Europe. */
  sections?: string[];
  /** The register's own headcount band codes to keep. */
  sizeBands?: string[];
  /** Legal-form codes filed by the legal unit to include. */
  legalForms?: string[];
  /** Legal-form codes filed by the legal unit to exclude. */
  excludeLegalForms?: string[];
  /** Minimum headcount; expanded into the band list that satisfies it. */
  minEmployees?: number;
  /** Include companies the register marks as ceased. Off by default. */
  includeCeased?: boolean;
  /** Skip the OSM lane. */
  noOsm?: boolean;
  /** Skip the register lane entirely. */
  noRegistry?: boolean;
  /** Restrict the register lane to these connector ids. */
  registryIds?: string[];
  /** Cap on register rows before the lane declares itself partial. */
  maxResults?: number;
  /** Pin the Overpass endpoint instead of rotating the built-in mirrors. */
  overpass?: string;
  /** Replay a recorded sweep instead of calling the live lanes. */
  fixture?: string;
  /** Keep no named individuals in the run at all. */
  noPeople?: boolean;
  /** Keep the companies that object to prospecting, marked. They are left out by default. */
  includeOptedOut?: boolean;
  /** Credentials for the connectors that need one, by connector id. */
  keys?: Record<string, string | undefined>;
}

export interface ScanOptions extends ScanFilters {
  onNote?: (note: string) => void;
}

export interface ScanOutcome {
  places: Place[];
  /** Companies that object to prospecting, taken out of `places`. */
  optedOut: Place[];
  manifest: RunManifest;
  osm: OsmPoi[];
  registry: RegistryRecord[];
  /** Establishments the register withheld: none of them is in `places`. */
  withheld?: WithheldEstablishment[];
  /** Pairs the matcher scored into the middle band and refused to decide. */
  undecided: MatchCandidate[];
  notes: string[];
}

function placeFromPoi(poi: OsmPoi): Place {
  const website = poiWebsite(poi);
  return {
    id: `osm:${poi.id}`,
    name: poi.name ?? poiCategory(poi) ?? poi.id,
    sources: ["osm"],
    osm: poi,
    address: {
      numero: poi.tags["addr:housenumber"],
      libelleVoie: poi.tags["addr:street"],
      codePostal: poi.tags["addr:postcode"],
      commune: poi.tags["addr:city"],
    },
    lat: poi.lat,
    lon: poi.lon,
    category: poiCategory(poi),
    // A website tagged in OSM is DECLARED by a mapper, not corroborated by us.
    // `resolve` upgrades it to "corroborated" only after fetching the page and
    // finding the company on it.
    website: website ? { url: website, confidence: "declared", evidence: ["osm"] } : undefined,
    contacts: { ...poiContacts(poi), people: [] },
    jobs: [],
    pages: [],
  };
}

function placeFromRecord(rec: RegistryRecord): Place {
  return {
    id: recordKey(rec),
    name: firstText(...rec.names) ?? rec.id,
    sources: ["registry"],
    registry: rec,
    registryEvidence: { mode: "sweep", how: "sweep-match" },
    address: rec.address,
    lat: rec.lat,
    lon: rec.lon,
    // Namespaced by scheme, not by country: "naf=62.01Z" and "sic=62012" are
    // both activity codes and neither is comparable with "shop=bakery".
    category: rec.activityCode ? `${activityPrefix(rec)}=${rec.activityCode}` : undefined,
    contacts: { emails: [], phones: [], socials: [], people: [] },
    jobs: [],
    pages: [],
  };
}

/**
 * The namespace a record's activity code lives in: "naf=62.01Z", "sic=62012".
 *
 * Read off the connector, which declares it. Deriving it from the connector id
 * was tried and produced `sirene=62.01Z` — a namespace named after a service
 * rather than after a nomenclature, which is exactly the confusion the prefix
 * exists to prevent.
 */
function activityPrefix(rec: RegistryRecord): string {
  return connectorById(rec.connectorId)?.activityPrefix ?? "activity";
}

function mergeInto(poiPlace: Place, rec: RegistryRecord, confidence: number, by: string, identifier?: DeclaredIdentifier): void {
  poiPlace.registry = rec;
  poiPlace.registryEvidence =
    by === "identifier" && identifier
      ? { mode: "sweep", how: "osm-identifier", from: `osm:${identifier.poiId}`, legalId: identifier.value }
      : { mode: "sweep", how: "sweep-match" };
  poiPlace.sources = [...new Set([...poiPlace.sources, "registry" as const])];
  poiPlace.matchConfidence = Number(confidence.toFixed(3));
  poiPlace.matchedBy = by;
  // OSM's address is what is written on the street; the register's is what was
  // filed. Prefer the filed one for the parts OSM leaves blank, keep OSM's where
  // both exist — a mapper standing in front of the door is rarely wrong about
  // the house number.
  poiPlace.address = {
    ...rec.address,
    ...Object.fromEntries(Object.entries(poiPlace.address).filter(([, v]) => v !== undefined && v !== "")),
  };
}

export async function runScan(target: GeoTarget, opts: ScanOptions = {}): Promise<ScanOutcome> {
  const notes: string[] = [];
  const note = (n: string) => {
    notes.push(n);
    opts.onNote?.(n);
  };
  const lanes: LaneCoverage[] = [];
  const timings: Record<string, number> = {};

  const ctx: ConnectorContext = { keys: opts.keys, onNote: note };

  // ---- Replay ---------------------------------------------------------------
  // A recorded sweep short-circuits both lanes. Everything after this point —
  // fusion, coverage accounting, the manifest — runs exactly as it does live.
  const replay = opts.fixture ? loadFixture(opts.fixture) : undefined;
  const selection = connectorsFor(target.countryCode, { only: opts.registryIds, ctx });
  if (replay) {
    note(`fixture: replaying a recorded sweep from ${opts.fixture}`);
    if (replay.lanes) {
      // What each lane covered when it was recorded, an outage included.
      for (const lane of replay.lanes) {
        const reason = lane.reason?.includes(REPLAYED) ? lane.reason : [lane.reason, REPLAYED].filter(Boolean).join(" — ");
        lanes.push({ ...lane, returned: lane.lane === "osm" ? replay.osm.length : replay.registry.length, reason });
      }
    } else lanes.push({ lane: "osm", requested: 0, returned: replay.osm.length, truncated: false, reason: REPLAYED_BLIND, partitions: 1 });
    if (replay.lanes) {
      // Said above.
    } else if (replay.registry.length > 0 || selection.sweep) {
      lanes.push({
        lane: "registry",
        mode: "sweep",
        connectorId: replay.connectorId ?? selection.sweep?.id,
        requested: 0,
        returned: replay.registry.length,
        truncated: false,
        reason: REPLAYED_BLIND,
        partitions: 1,
      });
    } else {
      // A recording of a territory whose register cannot be enumerated holds no
      // register records, and replaying it must not turn that into a sweep that
      // found nothing. Replayed, a German run used to carry `mode: "sweep"` with
      // zero rows — the confirmed-presented-as-swept claim, made offline.
      lanes.push({
        lane: "registry",
        requested: 0,
        returned: 0,
        truncated: false,
        reason: `${noSweepReason(target.countryCode, selection)} (replayed from a fixture)`,
      });
    }
  }

  // ---- Cross-lane targeting -------------------------------------------------
  //
  // `--category` is the one filter that reaches both lanes. Parsing it here,
  // before either lane runs, is what makes the fail-closed rule enforceable:
  // once the OSM lane has swept, a register lane left wide open is just a
  // number in the manifest that nobody can tell was wrong.
  const category = opts.categories?.length ? parseCategories(opts.categories) : undefined;
  // A modifier with nothing to modify reads, to whoever typed it, as an
  // instruction that was honoured.
  if (opts.categoryLane && !category) {
    throw Object.assign(new Error("--category-lane only means something alongside --category, and this run has no --category."), { exitCode: 2 });
  }
  if (category?.unknown.length) {
    note(
      `--category: not a term in any vocabulary — ${category.unknown.join(", ")}. Use an OSM tag (amenity=cafe, shop) or a register code (naf=56.30Z, nace=I).`,
    );
  }
  // Which connector, if any, will enumerate this territory. Needed BEFORE the
  // OSM lane runs, because the gate's whole job is to refuse before either lane
  // has spent anything.
  const registrySweep = opts.noRegistry || replay ? undefined : selection.sweep;
  const filterSweep = opts.noRegistry ? undefined : replay?.connectorId ? connectorById(replay.connectorId) : selection.sweep;

  const legalFormRefusal = legalFormGateRefusal(opts, registrySweep);
  if (legalFormRefusal) throw Object.assign(new Error(legalFormRefusal), { exitCode: 2 });

  const sizeRefusal = sizeGateRefusal(opts, filterSweep);
  if (sizeRefusal) throw Object.assign(new Error(sizeRefusal), { exitCode: 2 });

  // A headcount threshold has meaning only through the connector that will
  // sweep: each register owns its band vocabulary, and some own none at all.
  const sizeBands = opts.sizeBands?.length ? opts.sizeBands : opts.minEmployees !== undefined ? filterSweep?.sizeBandsAtLeast?.(opts.minEmployees) : undefined;

  // A register that enumerates but cannot be NARROWED by activity would accept
  // the register terms and drop them, handing back the whole register beside a
  // filtered OSM lane. Estonia's export carries no activity code, so this is
  // not hypothetical — and a run that looks narrowed and is not is the one
  // failure nobody downstream can see.
  if (category?.targetsRegistry && registrySweep?.sweep && !registrySweep.sweepFiltersActivity) {
    throw Object.assign(
      new Error(
        `${registrySweep.id} enumerates this territory but cannot narrow a sweep by activity — its export carries no activity code — so the register terms in --category would be accepted and ignored, and the run would return the whole register beside a filtered OSM lane. Drop them and aim the OSM lane alone with --category-lane osm.`,
      ),
      { exitCode: 2 },
    );
  }

  if (category) {
    // The refusal itself lives in `laneGateRefusal`, pure and unit-tested: the
    // gate has more cases than the run does, and every one of them is a case
    // where a wrong answer is invisible in the output.
    const refusal = laneGateRefusal(category, {
      osmWillRun: !opts.noOsm && !replay,
      registryCanBeAimed: Boolean(registrySweep?.sweep && registrySweep.sweepFiltersActivity),
      aim: opts.categoryLane ?? "both",
    });
    // No `handled` flag: nothing has printed this yet, and a refusal whose
    // reason never reaches the user is just an exit code.
    if (refusal) throw Object.assign(new Error(refusal), { exitCode: 2 });
  }

  const categoryFilters = category?.osmFilters.length ? category.osmFilters : undefined;
  const activityCodes = [...(opts.activityCodes ?? []), ...(category?.activityCodes ?? [])];
  const sections = [...(opts.sections ?? []), ...(category?.sections ?? [])];

  // Sections and activity codes are separate query parameters, and every
  // register ANDs them. So `nace=I,naf=10.71C` is not "hospitality OR bakeries"
  // — it is "in section I AND coded 10.71C", and 10.71C is in section C, so the
  // register answers with nothing at all.
  //
  // Zero rows from a filter that looks reasonable is the worst failure shape
  // here: it reads as a territory with no such businesses. So the contradiction
  // is refused rather than swept.
  if (sections.length && activityCodes.length) {
    const covered = new Set(sections.map((x) => x.toUpperCase()));
    // A code whose section cannot be READ is not thereby safe: it is a code we
    // cannot prove belongs to the sections asked for, and the cost of being
    // wrong is the same silent zero. So the pair is refused unless every code
    // is demonstrably inside.
    const orphans = activityCodes.filter((code) => {
      const section = naceSection(code);
      return section === undefined || !covered.has(section);
    });
    if (orphans.length) {
      const where = (c: string) => `${c} (${naceSection(c) ? `section ${naceSection(c)}` : "section unreadable"})`;
      throw Object.assign(
        new Error(
          `the register ANDs sections with activity codes, so this pairing would return nothing: ${orphans.map(where).join(", ")} against section ${[...covered].join(", ")}. Ask for one or the other, not both.`,
        ),
        { exitCode: 2 },
      );
    }
  }

  // ---- OSM lane -----------------------------------------------------------
  let pois: OsmPoi[] = replay?.osm ?? [];
  if (!replay && !opts.noOsm) {
    const t0 = Date.now();
    const osm = await fetchOsmPois(target, {
      groups: opts.osmGroups,
      extraFilters: categoryFilters,
      mirrors: opts.overpass ? [opts.overpass] : undefined,
      onNote: note,
    });
    timings.osm = Date.now() - t0;
    pois = osm.pois;
    for (const n of osm.notes) notes.push(n);
    lanes.push({
      lane: "osm",
      requested: 0,
      returned: pois.length,
      truncated: osm.incomplete,
      // The coverage table is what a reader reads first, so a sweep of the
      // bounding box in place of the boundary is said HERE, not only in a note:
      // it reported "complete" with an empty note over a list that was 45% outside
      // the territory on a live Hamburg run.
      reason: osm.incomplete
        ? (osm.reason ?? "at least one Overpass tile could not be fetched after the split budget ran out")
        : osm.boundaryFallback
          ? "the boundary query was refused, so the territory's BOUNDING BOX was swept: the list includes places outside the territory, near its edges"
          : undefined,
      partitions: osm.partitions,
    });
    if (osm.mirrorsUsed.length) notes.push(`overpass: answered by ${osm.mirrorsUsed.join(", ")}`);
  } else if (!replay) {
    lanes.push({ lane: "osm", requested: 0, returned: 0, truncated: false, reason: "skipped (--no-osm)" });
  }

  // ---- Register lane ------------------------------------------------------
  //
  // Only a connector that declares `sweep` can run here, and today exactly one
  // does. Everywhere else this is not a failure and not an absence of data: it
  // is a different shape of answer, delivered later by `confirm`. The coverage
  // entry says so in words a report can print verbatim.
  let records: RegistryRecord[] = replay?.registry ?? [];
  let sweepConnectorId = replay?.connectorId;
  // Not in `records`, but a shopfront can declare the number of one.
  let withheld: WithheldEstablishment[] = replay?.withheld ?? [];
  const bogus = unknownConnectorIds(opts.registryIds);
  if (bogus.length) note(`--registry: no connector is called ${bogus.join(", ")} — run \`doctor\` for the list`);
  for (const { connector, availability } of selection.unavailable) {
    if (availability.available) continue;
    note(`registry: ${connector.id} covers this country but cannot run — ${availability.reason}${availability.how ? `. ${availability.how}` : ""}`);
  }

  if (!replay && !opts.noRegistry && selection.sweep?.sweep) {
    const connector = selection.sweep;
    const t0 = Date.now();
    const result = await connector.sweep!(
      target,
      {
        sections: sections.length ? sections : undefined,
        activityCodes: activityCodes.length ? activityCodes : undefined,
        sizeBands,
        legalForms: opts.legalForms,
        excludeLegalForms: opts.excludeLegalForms,
        includeCeased: opts.includeCeased,
        maxResults: opts.maxResults,
      },
      ctx,
    );
    timings.registry = Date.now() - t0;
    records = result.records;
    withheld = (result.withheld ?? []).map((siret) => ({ connectorId: connector.id, id: siret.slice(0, 9), establishmentId: siret }));
    sweepConnectorId = connector.id;
    for (const n of result.notes) notes.push(n);
    lanes.push(result.coverage);
  } else if (!replay) {
    lanes.push({
      lane: "registry",
      connectorId: selection.sweep?.id,
      requested: 0,
      returned: 0,
      truncated: false,
      // Skipped, not-sweepable and not-covered are three different facts and the
      // manifest must not blur them: one is a property of the run, one of the
      // world's open data, one of the territory.
      reason: opts.noRegistry ? "skipped (--no-registry)" : noSweepReason(target.countryCode, selection),
    });
    if (!opts.noRegistry && selection.confirm.length) {
      note(
        `registry: ${target.countryCode ?? "this country"} has no sweepable register — run \`confirm\` after \`enrich --tier 1\` to check each company against ${selection.confirm.map((c) => c.id).join(", ")}`,
      );
    }
  }

  // ---- Fusion -------------------------------------------------------------
  const t0 = Date.now();
  // A fixture with an empty register lane has no first record from which to
  // infer its connector. The country selection still tells us which OSM refs
  // to declare as unmatched; an empty lane must not erase identifiers.
  const refConnectorId = sweepConnectorId ?? selection.sweep?.id;
  const refKeys = refConnectorId ? (connectorById(refConnectorId)?.osmRefKeys ?? []) : [];
  const { merged, undecided, declared, alsoMatched, unlocated } = matchLanes(pois, records, refKeys);
  const registryWithCoordinates = records.length - unlocated.length;
  const registryLane = lanes.find((lane) => lane.lane === "registry");
  if (registryLane) registryLane.withCoordinates = registryWithCoordinates;
  if (registryLane && records.length > 0 && registryWithCoordinates === 0) {
    const explanation = `None of its ${records.length} records carries coordinates, so the scored fusion could not run: merged is 0 by construction, not because nothing matched.`;
    const existing = registryLane.reason?.trim();
    // A recorded lane already carries it.
    if (!existing?.includes(explanation)) registryLane.reason = existing ? `${existing}${/[.!?]$/.test(existing) ? "" : "."} ${explanation}` : explanation;
  }
  for (const [recordId, decision] of merged) {
    if (decision.note) note(`match: osm:${decision.osmId} ↔ ${recordId}: ${decision.note}`);
  }
  timings.match = Date.now() - t0;

  let places: Place[] = [];
  const poiPlaces = new Map<string, Place>();
  for (const poi of pois) {
    const p = placeFromPoi(poi);
    poiPlaces.set(poi.id, p);
    places.push(p);
  }
  const claimed = new Set<string>();
  for (const rec of records) {
    const key = recordKey(rec);
    const decision = merged.get(key);
    const host = decision ? poiPlaces.get(decision.osmId) : undefined;
    if (host && decision) {
      const identifier = decision.by === "identifier" ? declared.find((item) => item.poiId === decision.osmId && item.recordId === key) : undefined;
      mergeInto(host, rec, decision.score, decision.by, identifier);
      claimed.add(key);
    } else {
      places.push(placeFromRecord(rec));
    }
  }

  for (const identifier of declared) {
    const host = poiPlaces.get(identifier.poiId);
    if (!host) continue;
    host.legalIds ??= [];
    host.legalIds.push({
      kind: identifier.kind,
      value: identifier.value,
      from: `osm:${identifier.poiId}`,
      status: identifier.matched ? "verified" : "unverified",
      authority: host.registry?.connectorId ?? refConnectorId,
    });
  }

  // ---- Personal data --------------------------------------------------------
  // Stripping happens HERE, before anything is written, rather than at render
  // time. A run that never held the names cannot leak them through a stray
  // artifact, a cached page or someone reading places.json directly — and
  // `--no-people` is chosen precisely by people who do not want to have to
  // reason about which of five outputs remembered to filter.
  if (opts.noPeople) {
    let stripped = 0;
    for (const p of places) {
      if (p.registry?.officers.length) {
        stripped += p.registry.officers.length;
        p.registry = { ...p.registry, officers: [] };
      }
      p.contacts.people = [];
    }
    // The raw lane goes to disk too — `registry.json`, and the fixture under
    // `--record` — so the names have to leave the records themselves, not only
    // the places built from them. Copies, because a replayed fixture hands us
    // the caller's own objects.
    records = records.map((r) => (r.officers.length ? { ...r, officers: [] } : r));
    note(`--no-people: removed ${stripped} named individual(s); the run holds organisation data only`);
  }

  // ---- Objections to prospecting ------------------------------------------
  // After fusion, not before: dropping the register record alone would leave the
  // shopfront OSM saw in the list, with nothing to say its owner had objected.
  markDeclaredObjectors(places, [...records, ...withheld.map((w) => ({ ...w, prospectingOptOut: true, prospectingOptOutBasis: "diffusion" as const }))]);
  const byKey = new Map(records.map((r) => [recordKey(r), r]));
  for (const { osmId, recordId } of alsoMatched) {
    const place = poiPlaces.get(osmId);
    const record = byKey.get(recordId);
    if (!place || place.registry || record?.prospectingOptOut !== true) continue;
    place.objectingCompany ??= { connectorId: record.connectorId, id: record.id, basis: record.prospectingOptOutBasis, how: "same-shopfront" };
  }
  let optedOut: Place[] = [];
  if (!opts.includeOptedOut) {
    const split = splitOptedOut(places);
    places = split.kept;
    optedOut = split.optedOut;
  }
  if (optedOut.length) notes.push(`${optedOut.length} companies left out: they object to prospecting (${optOutReasons(optedOut)})`);
  const objecting = new Set(records.filter((r) => r.prospectingOptOut).map(recordKey));
  for (const pair of undecided) if (objecting.has(`${pair.connectorId}:${pair.registryId}`)) pair.prospectingOptOut = true;

  const registryOnlyFilterWasSet = Boolean(
    opts.sections?.length || opts.activityCodes?.length || opts.sizeBands?.length || opts.minEmployees !== undefined || opts.legalForms?.length,
  );
  const narrowedLanes = !category && registryOnlyFilterWasSet && (Boolean(replay) || !opts.noOsm) ? ["registry"] : undefined;
  if (narrowedLanes) {
    note(`these filters narrow only the register lane; the OSM lane swept the whole catalogue (${pois.length} rows) — pass --category to narrow both`);
  }

  const manifest = emptyManifest(target.label || target.query);
  manifest.target = target;
  manifest.filters = {
    // "all" would be a lie once --category has replaced the catalogue: the lane
    // swept the compiled filters below, not the eight groups.
    osmGroups: opts.osmGroups ?? (categoryFilters ? "replaced by --category" : "all"),
    categories: opts.categories ?? null,
    categoryOsmFilters: categoryFilters ?? null,
    activityCodes: activityCodes.length ? activityCodes : null,
    sections: sections.length ? sections : null,
    sizeBands: sizeBands ?? null,
    minEmployees: opts.minEmployees ?? null,
    legalForms: opts.legalForms ?? null,
    excludeLegalForms: opts.excludeLegalForms ?? null,
    includeCeased: Boolean(opts.includeCeased),
    maxResults: opts.maxResults ?? null,
    registryIds: opts.registryIds ?? null,
    ...(narrowedLanes ? { narrowedLanes } : {}),
    // Recorded, because the flag is given once and has to hold for the run:
    // without it a later `enrich` read people off a team page and `confirm`
    // attached a record with its directors, back into a run that had been
    // stripped. Every stage that can bring a person in reads this first.
    ...(opts.noPeople ? { noPeople: true } : {}),
    // Recorded for the same reason: `match` and `confirm` attach records too.
    ...(opts.includeOptedOut ? { includeOptedOut: true } : {}),
  };
  manifest.lanes = lanes;
  manifest.timings = timings;
  manifest.counts = {
    ...manifest.counts,
    osm: pois.length,
    registry: records.length,
    registryWithCoordinates,
    byConnector: sweepConnectorId && records.length ? { [sweepConnectorId]: records.length } : {},
    places: places.length,
    optedOut: optedOut.length,
    merged: claimed.size,
    mergedByIdentifier: [...merged.values()].filter((decision) => decision.by === "identifier").length,
    undecided: undecided.length,
    withWebsite: places.filter((p) => p.website?.url).length,
    corroboratedWebsites: places.filter((p) => p.website?.confidence === "corroborated").length,
  };
  manifest.licences = licencesFor(lanes);
  manifest.truncated = lanes.some((l) => l.truncated);
  manifest.notes = notes;

  return { places, optedOut, manifest, osm: pois, registry: records, withheld, undecided, notes };
}

/** Persist a scan outcome, raw lanes included. */
export function writeScan(runDir: string, outcome: ScanOutcome): void {
  writeJson(runDir, "osm.json", outcome.osm);
  writeJson(runDir, "registry.json", outcome.registry);
  writePlaces(runDir, outcome.places);
  if (outcome.optedOut.length) writeJson(runDir, OPTED_OUT_FILE, outcome.optedOut);
  writeJson(runDir, "MATCH.todo.json", buildMatchTodo(outcome.undecided));
  writeRunManifest(runDir, outcome.manifest);
}

export { buildMatchTodo };
