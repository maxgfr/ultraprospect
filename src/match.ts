// Fusing the two discovery lanes into one entity per company.
//
// OSM sees shopfronts; a register sees legal units at postal addresses. The
// same bakery is a `shop=bakery` node with an awning and a filed establishment
// at the building — and the whole value of the join is that neither half is a
// prospect on its own.
//
// This file is deliberately connector-agnostic. It scores an OSM POI against a
// `RegistryRecord`, whichever register produced it, which is what lets the same
// identity-dominant rules adjudicate a French sweep and a German confirmation
// without a second set of thresholds nobody would keep in sync.
//
// The scoring is deliberately IDENTITY-DOMINANT. Proximity alone means nothing:
// a Paris office block holds fifty registered companies inside twenty metres,
// so distance can only ever confirm a name, never substitute for one. A pair
// with no name, brand or street-address agreement is not a match at any
// distance, and the code says so as a hard gate rather than as a low weight.
//
// And where the evidence is real but thin, the matcher DOES NOT DECIDE. Pairs in
// the middle band go to MATCH.todo.json for the agent to adjudicate. A wrong
// merge is invisible downstream — it produces one plausible company with
// someone else's SIREN — so the cost of guessing is much higher here than the
// cost of asking.
import type { MatchCandidate, MatchTodo, OsmPoi, Place, PostalAddress } from "./types.js";
import type { RegistryConnector, RegistryRecord } from "./registry/types.js";
import { recordKey } from "./registry/types.js";
import { bestPreparedMatch, foldAccents, haversineM, type PreparedName, prepareName, preparedSimilarity } from "./util.js";

/** Beyond this, two records are not the same shopfront whatever they are called. */
export const MAX_DISTANCE_M = 150;
/** At or above: merge. */
export const MERGE_HIGH = 0.72;
/** Below: two distinct entities. Between the two: the agent decides. */
export const MERGE_LOW = 0.4;
/** Below this identity agreement, proximity cannot rescue the pair. */
const MIN_IDENTITY = 0.25;

/** Grid cell for the candidate index. ~0.002° is roughly 220 m of latitude. */
const CELL = 0.002;

function cellKey(lat: number, lon: number): string {
  return `${Math.floor(lat / CELL)}:${Math.floor(lon / CELL)}`;
}

/** Every register record within one grid cell of a point, plus its neighbours. */
function buildIndex(records: readonly RegistryRecord[]): Map<string, RegistryRecord[]> {
  const index = new Map<string, RegistryRecord[]>();
  for (const r of records) {
    if (typeof r.lat !== "number" || typeof r.lon !== "number") continue;
    const key = cellKey(r.lat, r.lon);
    const bucket = index.get(key);
    if (bucket) bucket.push(r);
    else index.set(key, [r]);
  }
  return index;
}

/** Metres in one degree of latitude, on the sphere `haversineM` measures with. */
const M_PER_DEGREE = (6371008.8 * Math.PI) / 180;

/**
 * How many cells either side, east-west, still hold a point `MAX_DISTANCE_M` away.
 *
 * A cell is 0.002° on both axes, but a degree of longitude shrinks with the
 * cosine of the latitude: 0.002° is 222 m east-west at the equator, 150 m at
 * 47.6° and 113 m in Tallinn (59.4°). One neighbour each side was therefore
 * narrower than the distance gate north of Lyon, and an exact-name pair 130 m
 * apart east-west in Tallinn was never even scored. The span is measured at
 * the latitude one cell further from the equator, so the record's own latitude
 * can never be the one that falls outside it.
 */
function lonSpan(lat: number): number {
  const farLat = Math.min(89, Math.abs(lat) + CELL);
  const cellM = CELL * M_PER_DEGREE * Math.cos((farLat * Math.PI) / 180);
  return Math.max(1, Math.ceil(MAX_DISTANCE_M / cellM));
}

function nearby(index: Map<string, RegistryRecord[]>, lat: number, lon: number): RegistryRecord[] {
  const out: RegistryRecord[] = [];
  const baseLat = Math.floor(lat / CELL);
  const baseLon = Math.floor(lon / CELL);
  const span = lonSpan(lat);
  // Latitude needs no widening: 0.002° of it is 222 m everywhere, past the gate.
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -span; dx <= span; dx++) {
      const bucket = index.get(`${baseLat + dy}:${baseLon + dx}`);
      if (bucket) out.push(...bucket);
    }
  }
  return out;
}

/** Every name the register knows this establishment by. */
function registerNames(r: RegistryRecord): string[] {
  return r.names.filter((n) => Boolean(n?.trim()));
}

/** The street address an OSM POI declares, when the mapper filled it in. */
function poiAddress(poi: OsmPoi): PostalAddress {
  return {
    numero: poi.tags["addr:housenumber"],
    libelleVoie: poi.tags["addr:street"],
    codePostal: poi.tags["addr:postcode"],
    commune: poi.tags["addr:city"],
  };
}

/** Street names agree when their significant words do, type word aside. */
function sameStreet(a: string | undefined, b: string | undefined, bType?: string): boolean {
  if (!a || !b) return false;
  const norm = (s: string) =>
    foldAccents(s)
      .toLowerCase()
      .replace(/^(rue|avenue|av|boulevard|bd|quai|place|pl|impasse|allee|chemin|route|rte|cours|square|passage)\s+/i, "")
      .replace(/\bde\s+la\b|\bdes\b|\bdu\b|\bde\b|\ble\b|\bla\b|\bl\b/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const na = norm(a);
  const nb = norm(bType ? `${bType} ${b}` : b);
  return na.length > 2 && na === nb;
}

export interface PairScore {
  score: number;
  parts: { distance: number; name: number; enseigne: number; address: number };
  distanceM: number;
  /** Which of the register's names produced `parts.name`. */
  matchedName?: string;
}

/** The names of a POI, prepared once however many records it is scored against. */
interface PoiNames {
  name?: PreparedName;
  brand?: PreparedName;
}

/** The names of a register record, prepared once however many POIs it is scored against. */
interface RecordNames {
  names: PreparedName[];
  trading: PreparedName[];
}

function poiNames(poi: OsmPoi): PoiNames {
  const brand = poi.tags.brand ?? poi.tags.operator ?? "";
  return { name: poi.name ? prepareName(poi.name) : undefined, brand: brand ? prepareName(brand) : undefined };
}

function recordNames(rec: RegistryRecord): RecordNames {
  return { names: registerNames(rec).map(prepareName), trading: (rec.tradingNames ?? []).map(prepareName) };
}

/**
 * Score one OSM POI against one register establishment.
 *
 * Returns score 0 when the pair fails the identity gate — which is the common
 * case, and the reason a dense area does not collapse into nonsense.
 */
export function scorePair(poi: OsmPoi, rec: RegistryRecord): PairScore {
  return scorePrepared(
    poi,
    rec,
    () => poiNames(poi),
    () => recordNames(rec),
  );
}

/**
 * `scorePair`, with each side's names supplied by the caller.
 *
 * Lazily, because most pairs in a dense area fail the distance gate and never
 * need a name at all.
 */
function scorePrepared(poi: OsmPoi, rec: RegistryRecord, poiSide: () => PoiNames, recSide: () => RecordNames): PairScore {
  const distanceM = typeof rec.lat === "number" && typeof rec.lon === "number" ? haversineM(poi.lat, poi.lon, rec.lat, rec.lon) : Number.POSITIVE_INFINITY;
  const zero: PairScore = { score: 0, parts: { distance: 0, name: 0, enseigne: 0, address: 0 }, distanceM };
  if (!Number.isFinite(distanceM) || distanceM > MAX_DISTANCE_M) return zero;

  const pn = poiSide();
  const rn = recSide();
  // Which of the register's names actually matched is carried out of here, not
  // just how well. The adjudication file used to print `nomComplet` whatever
  // scored — so "Crèche Jean Burgeat <-> COMMUNE DE VINCENNES" appeared as an
  // obvious no, when the 0.67 had come from the enseigne "CRECHE BURGEAT" and
  // the pair was an obvious yes. The agent was being shown the wrong evidence.
  const best = pn.name ? bestPreparedMatch(pn.name, rn.names) : { name: undefined, score: 0 };
  const nameScore = best.score;
  // The brand tag is a separate signal from the name: a franchise is mapped as
  // `brand=Carrefour` with `name=Carrefour City Vincennes`, and the register
  // files it under an enseigne rather than a denomination.
  const brand = pn.brand;
  const enseigneScore = brand && rn.trading.length ? Math.max(0, ...rn.trading.map((e) => preparedSimilarity(brand, e))) : 0;

  const pa = poiAddress(poi);
  const numberAgrees = Boolean(
    pa.numero && rec.address.numero && pa.numero.replace(/\s/g, "").toLowerCase() === rec.address.numero.replace(/\s/g, "").toLowerCase(),
  );
  const streetAgrees = sameStreet(pa.libelleVoie, rec.address.libelleVoie, rec.address.typeVoie);
  const addressScore = numberAgrees && streetAgrees ? 1 : streetAgrees ? 0.6 : 0;

  // An exact street address CONFIRMS a name; it does not replace one.
  //
  // This started as "a full address is near-proof of identity", and a real
  // Vincennes run showed what that buys: seven pairs auto-merged on an address
  // with no name agreement whatever — "Aux Papilles" ↔ "BRUNO ENCAOUA" and
  // "Synotis" ↔ "SYNALTIC" (both right, a trade name and a stale one), and
  // "Société Générale" ↔ "PAREX AUDIT S.A.S" (plainly wrong, one bank branch
  // and one audit firm in the same building). They are the same shape. The
  // matcher cannot tell them apart, and neither could any rule available here.
  //
  // Occupancy was tried as the discriminator — an address one company occupies
  // versus one several share — and abandoned: it can only be counted over the
  // records this run FETCHED, and any `--section`/`--min-employees` filter makes
  // every address look like a sole occupancy. A signal that is wrong precisely
  // when a filter is used is worse than no signal.
  //
  // So address-only lands in the undecided band, which is what the band is for:
  // real evidence, too thin to decide, adjudicated rather than guessed. With
  // even weak name support (>= 0.4) the two signals agree and it merges.
  const nameSupported = nameScore >= 0.4 || enseigneScore >= 0.4;
  const addressIdentity = addressScore === 1 ? (nameSupported ? 0.9 : 0.6) : addressScore * 0.5;
  const identity = Math.max(nameScore, enseigneScore, addressIdentity);
  if (identity < MIN_IDENTITY) return zero;

  const proximity = 1 - Math.min(1, distanceM / MAX_DISTANCE_M);
  const score = 0.8 * identity + 0.2 * proximity;
  return { score, parts: { distance: proximity, name: nameScore, enseigne: enseigneScore, address: addressScore }, distanceM, matchedName: best.name };
}

/** A merge the matcher made on its own, with the score it made it on. */
export interface MergeDecision {
  osmId: string;
  /** The pair's score, 0.72-1. Carried through so a row can be re-judged later. */
  score: number;
  /** Which signal carried it — an exact identifier, name, enseigne or address. */
  by: "identifier" | "name" | "enseigne" | "address";
  /** A material caveat about the decision, such as coordinates disagreeing. */
  note?: string;
}

export interface DeclaredIdentifier {
  poiId: string;
  kind: string;
  value: string;
  matched: boolean;
  /** Fully-qualified `recordKey` when this declaration produced the join. */
  recordId?: string;
}

export interface MatchOutcome {
  /** `recordKey(rec)` -> the merge, for pairs confident enough. */
  merged: Map<string, MergeDecision>;
  /** Pairs in the middle band, for the agent. */
  undecided: MatchCandidate[];
  /** Every valid OSM identifier read, including ones absent or ambiguous in this run. */
  declared: DeclaredIdentifier[];
  /** Shopfronts that match, as surely as a merge, a record already attached to another one. */
  alsoMatched: { osmId: string; recordId: string }[];
  /** Register records that scored fusion cannot consider because they carry no coordinates. */
  unlocated: RegistryRecord[];
}

type OsmRefKey = NonNullable<RegistryConnector["osmRefKeys"]>[number];

/** Join identifiers before any name, address or distance scoring is attempted. */
export function identifierJoins(
  pois: readonly OsmPoi[],
  records: readonly RegistryRecord[],
  refKeys: readonly OsmRefKey[],
): { merged: Map<string, MergeDecision>; declared: DeclaredIdentifier[] } {
  const byEstablishment = new Map<string, RegistryRecord[]>();
  const byLegalUnit = new Map<string, RegistryRecord[]>();
  for (const rec of records) {
    if (rec.establishmentId) {
      const matches = byEstablishment.get(rec.establishmentId) ?? [];
      matches.push(rec);
      byEstablishment.set(rec.establishmentId, matches);
    }
    const matches = byLegalUnit.get(rec.id) ?? [];
    matches.push(rec);
    byLegalUnit.set(rec.id, matches);
  }

  const merged = new Map<string, MergeDecision>();
  const declared: DeclaredIdentifier[] = [];
  const usedRecords = new Set<string>();
  const matchedByPoi = new Map<string, RegistryRecord>();
  const readByPoi = pois.flatMap((poi) => {
    const identifiers = refKeys.flatMap((refKey) => {
      const raw = poi.tags[refKey.tag];
      if (raw === undefined) return [];
      const value = refKey.normalise(raw);
      return value ? [{ refKey, value }] : [];
    });
    return identifiers.length ? [{ poi, identifiers }] : [];
  });

  const attach = (poi: OsmPoi, rec: RegistryRecord) => {
    const key = recordKey(rec);
    const distanceM = typeof rec.lat === "number" && typeof rec.lon === "number" ? haversineM(poi.lat, poi.lon, rec.lat, rec.lon) : undefined;
    merged.set(key, {
      osmId: poi.id,
      score: 1,
      by: "identifier",
      note:
        distanceM !== undefined && distanceM > MAX_DISTANCE_M
          ? `Declared identifier overrides ${Math.round(distanceM)} m distance (above the ${MAX_DISTANCE_M} m scoring gate).`
          : undefined,
    });
    usedRecords.add(key);
    matchedByPoi.set(poi.id, rec);
  };

  // Establishments are exact physical identities, so resolve every one before
  // a legal-unit identifier is allowed to consume one of its records.
  for (const { poi, identifiers } of readByPoi) {
    for (const item of identifiers.filter((candidate) => candidate.refKey.level === "establishment")) {
      const rec = (byEstablishment.get(item.value) ?? []).find((candidate) => !usedRecords.has(recordKey(candidate)));
      if (rec) {
        attach(poi, rec);
        break;
      }
    }
  }

  for (const { poi, identifiers } of readByPoi) {
    if (!matchedByPoi.has(poi.id)) {
      for (const item of identifiers.filter((candidate) => candidate.refKey.level === "legal-unit")) {
        const candidates = byLegalUnit.get(item.value) ?? [];
        if (candidates.length === 1 && !usedRecords.has(recordKey(candidates[0]!))) {
          attach(poi, candidates[0]!);
          break;
        }
      }
    }
  }

  for (const { poi, identifiers } of readByPoi) {
    const rec = matchedByPoi.get(poi.id);
    const key = rec ? recordKey(rec) : undefined;
    for (const item of identifiers) {
      const matchesRecord = Boolean(rec && (item.refKey.level === "establishment" ? rec.establishmentId === item.value : rec.id === item.value));
      declared.push({
        poiId: poi.id,
        kind: item.refKey.kind,
        value: item.value,
        matched: matchesRecord,
        recordId: matchesRecord ? key : undefined,
      });
    }
  }

  return { merged, declared };
}

function toCandidate(poi: OsmPoi, rec: RegistryRecord, scored: PairScore): MatchCandidate {
  return {
    osmId: poi.id,
    connectorId: rec.connectorId,
    registryId: rec.establishmentId ?? rec.id,
    legalId: rec.establishmentId ? rec.id : undefined,
    registryName: rec.legalName ?? rec.names[0],
    // The name the score came from, which is often NOT nomComplet.
    matchedName: scored.matchedName,
    osmName: poi.name,
    score: Number(scored.score.toFixed(4)),
    parts: {
      distance: Number(scored.parts.distance.toFixed(4)),
      name: Number(scored.parts.name.toFixed(4)),
      enseigne: Number(scored.parts.enseigne.toFixed(4)),
      address: Number(scored.parts.address.toFixed(4)),
    },
    distanceM: Math.round(scored.distanceM),
  };
}

/**
 * Pair the two lanes, one-to-one, best pairs first.
 *
 * Greedy on a descending score list rather than a global optimum: the
 * assignment problem here is tiny per neighbourhood and the scores are
 * well-separated, so the optimal matching and the greedy one agree except in
 * cases that belong in the undecided band anyway.
 */
export function matchLanes(pois: readonly OsmPoi[], records: readonly RegistryRecord[], refKeys: readonly OsmRefKey[] = []): MatchOutcome {
  const identifiers = identifierJoins(pois, records, refKeys);
  const unlocated = records.filter((record) => typeof record.lat !== "number" || typeof record.lon !== "number");
  const index = buildIndex(records);
  const scored: { poi: OsmPoi; rec: RegistryRecord; s: PairScore }[] = [];
  // A valid declared identifier is stronger than every scored signal. When it
  // is absent or ambiguous in this run, offering the POI to name scoring could
  // attach a different legal identity and turn "unmatched" into fabrication.
  const usedPoi = new Set(identifiers.declared.map((identifier) => identifier.poiId));
  const usedRec = new Set(identifiers.merged.keys());

  // Each record's names are prepared the first time a POI within reach needs
  // them, then reused by every other POI near it.
  const recNames = new Map<RegistryRecord, RecordNames>();
  const namesOf = (rec: RegistryRecord): RecordNames => {
    let names = recNames.get(rec);
    if (!names) recNames.set(rec, (names = recordNames(rec)));
    return names;
  };
  for (const poi of pois) {
    if (usedPoi.has(poi.id)) continue;
    let mine: PoiNames | undefined;
    const poiSide = () => (mine ??= poiNames(poi));
    for (const rec of nearby(index, poi.lat, poi.lon)) {
      const s = scorePrepared(poi, rec, poiSide, () => namesOf(rec));
      if (s.score >= MERGE_LOW) scored.push({ poi, rec, s });
    }
  }
  scored.sort((a, b) => b.s.score - a.s.score);

  const merged = new Map(identifiers.merged);
  const undecided: MatchCandidate[] = [];
  const alsoMatched: MatchOutcome["alsoMatched"] = [];

  for (const { poi, rec, s } of scored) {
    const key = recordKey(rec);
    if (usedPoi.has(poi.id)) continue;
    if (usedRec.has(key)) {
      if (s.score >= MERGE_HIGH) alsoMatched.push({ osmId: poi.id, recordId: key });
      continue;
    }
    if (s.score >= MERGE_HIGH) {
      // The score is recorded, never flattened to 1. A merge at 0.74 carried by
      // a street number alone and a merge at 0.98 on an exact name are both
      // "merged", and only one of them is worth re-reading when a row looks
      // wrong: Synotis(OSM) was merged with SYNALTIC(register) on the address,
      // with a name similarity of 0.21. Correct — the shopfront name is stale —
      // but a confidence of 1 would have hidden that entirely.
      const by = s.parts.address >= 1 && s.parts.name < 0.5 && s.parts.enseigne < 0.5 ? "address" : s.parts.enseigne > s.parts.name ? "enseigne" : "name";
      merged.set(key, { osmId: poi.id, score: Number(s.score.toFixed(3)), by });
      usedPoi.add(poi.id);
      usedRec.add(key);
    } else {
      undecided.push(toCandidate(poi, rec, s));
    }
  }

  return { merged, undecided, declared: identifiers.declared, alsoMatched, unlocated };
}

export function buildMatchTodo(undecided: readonly MatchCandidate[]): MatchTodo {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    // Strongest first: the agent works down a list that gets easier to reject,
    // and can stop when the evidence thins out.
    pairs: [...undecided].sort((a, b) => b.score - a.score),
  };
}

/** An adjudication the agent hands back: merge this pair, or keep them apart. */
export interface MatchVerdict {
  osmId: string;
  /**
   * The register side of the pair, copied from `MATCH.todo.json`.
   *
   * Either the bare identifier (`"12345678900012"`) or the fully-qualified key
   * (`"fr-sirene:12345678900012"`). Both are accepted because the todo file
   * shows both, and rejecting the one the agent happened to copy would turn a
   * correct adjudication into an "unknown pair" line nobody can act on.
   */
  registryId?: string;
  connectorId?: string;
  merge: boolean;
  why?: string;
}

/** Resolve whatever the agent copied back into the key `applyVerdicts` indexes on. */
export function verdictKey(v: MatchVerdict, known: ReadonlySet<string>): string | undefined {
  const raw = v.registryId?.trim();
  if (!raw) return undefined;
  if (known.has(raw)) return raw;
  if (v.connectorId) {
    const qualified = `${v.connectorId}:${raw}`;
    if (known.has(qualified)) return qualified;
  }
  // The agent gave a bare id and no connector. Unambiguous only if exactly one
  // connector in this run carries it; two matches is a real ambiguity and must
  // not be resolved by picking the first.
  const suffixed = [...known].filter((k) => k.endsWith(`:${raw}`));
  return suffixed.length === 1 ? suffixed[0] : undefined;
}

export interface VerdictOutcome {
  merged: number;
  skipped: number;
  unknown: string[];
  /** Entries that are not a verdict: no pair named, or a `merge` that is neither true nor false. Nothing was changed for them. */
  invalid: string[];
  /**
   * The pairs of the worklist nobody has answered yet: the ones handed in,
   * minus those a verdict settled either way, minus those a merge made moot by
   * taking their shopfront or their record.
   */
  remaining: MatchCandidate[];
  /** Records a verdict attached from the worklist itself, for the run's registry.json. */
  attached: RegistryRecord[];
}

/**
 * Fold the agent's verdicts into an existing place list.
 *
 * Only merges are acted on — a "keep apart" verdict is already the state of the
 * world, and recording it as a change would make the run non-idempotent.
 *
 * `todo` is the worklist the verdicts answer (`MATCH.todo.json`'s pairs). It is
 * what an adjudicated merge takes its confidence from, and what comes back in
 * `remaining` with the answered pairs removed. Without it a merge carries no
 * confidence at all, which is the honest value for a score nobody has.
 */
export function applyVerdicts(places: Place[], verdicts: readonly MatchVerdict[], todo: readonly MatchCandidate[] = []): VerdictOutcome {
  const byOsm = new Map<string, Place>();
  const byRecord = new Map<string, Place>();
  for (const p of places) {
    if (p.osm) byOsm.set(p.osm.id, p);
    if (p.registry) byRecord.set(recordKey(p.registry), p);
  }
  const known = new Set(byRecord.keys());

  // The worklist, indexed the way a verdict names a pair. An OSM id holds no
  // space, so one is a safe separator.
  const candidateKey = (c: MatchCandidate) => `${c.connectorId}:${c.registryId}`;
  const pairKey = (osmId: string, key: string) => `${osmId} ${key}`;
  const scores = new Map(todo.map((c) => [pairKey(c.osmId, candidateKey(c)), c.score]));
  const listed = new Set([...known, ...todo.map(candidateKey)]);
  const answered = new Set<string>();
  const takenOsm = new Set<string>();
  const takenRecords = new Set<string>();

  let mergedCount = 0;
  let skipped = 0;
  const unknown: string[] = [];
  const invalid: string[] = [];
  const attached: RegistryRecord[] = [];

  for (const v of verdicts) {
    // `"false"` is a string, and every string but the empty one is true: it
    // merged the two companies it said to keep apart.
    if (typeof v?.merge !== "boolean" || typeof v.osmId !== "string") {
      invalid.push(`${v?.osmId ?? "?"} <-> ${v?.registryId ?? "?"}: merge is ${JSON.stringify(v?.merge)}`);
      continue;
    }
    if (!v.merge) {
      skipped++;
      // Kept apart is an answer too: the pair leaves the worklist.
      const apart = verdictKey(v, listed);
      if (apart) answered.add(pairKey(v.osmId, apart));
      continue;
    }
    const key = verdictKey(v, known);
    // A pair from `confirm` names its place by place id ("osm:n1"), one from the
    // sweep by OSM id ("n1"). Both are this place.
    const osmPlace = byOsm.get(v.osmId) ?? byOsm.get(v.osmId.replace(/^osm:/, ""));
    const recPlace = key ? byRecord.get(key) : undefined;

    // A `confirm` pair: the record travels in the worklist and is not a place.
    // It is attached to the place the pair names, under the same one-to-one rule
    // as a sweep pair.
    const carried = !recPlace ? lookupCarried(todo, v) : undefined;
    if (carried && osmPlace && !osmPlace.registry && !takenRecords.has(carried.key)) {
      osmPlace.registry = carried.record;
      osmPlace.registryEvidence = { mode: "confirm", how: "agent-adjudicated" };
      osmPlace.matchedBy = "agent";
      osmPlace.sources = [...new Set([...osmPlace.sources, "registry" as const])];
      osmPlace.matchConfidence = Number(carried.score.toFixed(3));
      osmPlace.address = { ...carried.record.address, ...osmPlace.address };
      attached.push(carried.record);
      mergedCount++;
      answered.add(pairKey(carried.osmId, carried.key));
      takenRecords.add(carried.key);
      takenOsm.add(carried.osmId);
      continue;
    }
    // A verdict joins ONE unmatched shopfront to ONE unmatched register record.
    // Each of the three refusals below was a way to lose a company without a
    // line of output:
    //   - a record already folded into a place by this very file would be
    //     attached a second time (two verdicts naming the same record);
    //   - an OSM place that already carries a register identity would have it
    //     overwritten, and the record it replaced would vanish from the run;
    //   - a "register" side that is itself an OSM place, merged by the scorer,
    //     would be deleted with its website and contacts.
    // The same verdict applied twice lands in the last case, which is also what
    // makes re-applying a file safe.
    if (!osmPlace || !recPlace || osmPlace === recPlace || recPlace.id === "" || recPlace.osm || osmPlace.registry) {
      unknown.push(`${v.osmId} <-> ${key ?? v.registryId ?? "?"}`);
      continue;
    }
    // Keep the OSM entity as the survivor: it carries the physical identity
    // (name on the door, coordinates, category) the rest of the run keys on.
    osmPlace.registry = recPlace.registry;
    // Said to be what it is. A register-only place always carries the evidence
    // of how its RECORD was found ("sweep-match"), so falling back to
    // "agent-adjudicated" only when that was absent never fired, and every
    // adjudicated merge was reported as one the scorer had made on its own.
    osmPlace.registryEvidence = { ...(recPlace.registryEvidence ?? { mode: "sweep" as const }), how: "agent-adjudicated" };
    osmPlace.matchedBy = "agent";
    osmPlace.sources = [...new Set([...osmPlace.sources, "registry" as const])];
    // The pair's own score, as the worklist printed it. This was a flat 1: the
    // pairs sent to adjudication are exactly the ones the scorer put between
    // 0.40 and 0.72, so every one of them came back more certain than an exact
    // name on the same doorstep. The agent's answer says the pair is one
    // company; it does not change how much the evidence weighed, and that
    // number is what somebody re-reads when a row looks wrong. A verdict whose
    // pair has no recorded score carries none rather than an invented one.
    const score = key ? scores.get(pairKey(v.osmId, key)) : undefined;
    osmPlace.matchConfidence = typeof score === "number" ? Number(score.toFixed(3)) : undefined;
    osmPlace.address = { ...recPlace.address, ...osmPlace.address };
    recPlace.id = "";
    mergedCount++;
    if (key) {
      answered.add(pairKey(v.osmId, key));
      takenRecords.add(key);
    }
    takenOsm.add(v.osmId);
  }

  // Dropping the absorbed entries in place keeps the caller's array identity,
  // which matters because it is the same array the run writes back out.
  for (let i = places.length - 1; i >= 0; i--) if (places[i]!.id === "") places.splice(i, 1);

  // One record onto one shopfront: a merge also closes every other pair that
  // named either side, since a verdict on it could only be refused now.
  const remaining = todo.filter((c) => !answered.has(pairKey(c.osmId, candidateKey(c))) && !takenOsm.has(c.osmId) && !takenRecords.has(candidateKey(c)));

  return { merged: mergedCount, skipped, unknown, invalid, remaining, attached };
}

/** The worklist pair a verdict names, when it carries its own record. */
function lookupCarried(todo: readonly MatchCandidate[], v: MatchVerdict): { record: RegistryRecord; key: string; osmId: string; score: number } | undefined {
  const raw = v.registryId?.trim();
  if (!raw) return undefined;
  const sameOsm = (id: string) => id === v.osmId || id.replace(/^osm:/, "") === v.osmId.replace(/^osm:/, "");
  const hit = todo.find(
    (c) =>
      c.record &&
      sameOsm(c.osmId) &&
      (c.registryId === raw || `${c.connectorId}:${c.registryId}` === raw) &&
      (!v.connectorId || v.connectorId === c.connectorId),
  );
  return hit?.record ? { record: hit.record, key: `${hit.connectorId}:${hit.registryId}`, osmId: hit.osmId, score: hit.score } : undefined;
}
