// Small pure helpers. Nothing here touches the network or the disk.
//
// Names are deliberately distinct from the engine's (`slugify`, `sleep`,
// `mapLimit`, `canonicalizeUrl`… all come from ./engine.js): a local helper that
// shadows an engine export is exactly the drift `verify:engine` refuses.
import type { PostalAddress } from "./types.js";

/** Metres between two WGS84 points. */
export function haversineM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371008.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// Letters Unicode does not decompose: "Cœur" is filed as "COEUR" by a register,
// and "Groß" as "GROSS".
const WHOLE_LETTERS: Record<string, string> = {
  œ: "oe",
  æ: "ae",
  ß: "ss",
  ø: "o",
  ł: "l",
  đ: "d",
  ı: "i",
  Œ: "OE",
  Æ: "AE",
  ẞ: "SS",
  Ø: "O",
  Ł: "L",
  Đ: "D",
};

/** Strip diacritics so "Boulangerie Rêve" and "BOULANGERIE REVE" compare equal. */
export function foldAccents(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[œæßøłđıŒÆẞØŁĐ]/g, (c) => WHOLE_LETTERS[c]!);
}

// Legal forms and their punctuation carry no identifying signal — every third
// French company is a SAS — but they dominate a token overlap if left in.
const LEGAL_FORMS =
  /\b(?:sarl|sas|sasu|eurl|sa|sci|scp|scm|selarl|snc|gie|eirl|earl|scop|scic|asso(?:ciation)?|societe|ste|ets|etablissements?|entreprise|cie|compagnie|groupe|holding|france|international|gmbh|ltd|llc|inc|bv|nv|spa|srl|plc|ag)\b/g;

/**
 * Canonical form for name comparison: accent-folded, lowercased, legal forms
 * and punctuation removed, whitespace collapsed.
 *
 * Returns "" when a name is nothing but legal boilerplate. Callers must treat
 * an empty result as "no name signal", never as a match — two companies called
 * only "SARL" are not the same company.
 */
export function normalizeName(raw: string): string {
  return foldAccents(raw)
    .toLowerCase()
    .replace(/[’']/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(LEGAL_FORMS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenSet(s: string): Set<string> {
  return new Set(s.split(" ").filter((t) => t.length > 1));
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

export function trigrams(s: string): Set<string> {
  const padded = `  ${s} `;
  const out = new Set<string>();
  for (let i = 0; i < padded.length - 2; i++) out.add(padded.slice(i, i + 3));
  return out;
}

/**
 * Generic trade nouns that identify a KIND of business, not a business.
 *
 * These exist because containment scoring is otherwise dangerous: `{creche}` is
 * a subset of `{creche, burgeat}`, and treating that as identity would merge
 * every nursery in a town with every other one. A word on this list can never
 * carry a containment match on its own.
 */
const GENERIC_TRADE_WORDS = new Set([
  "creche",
  "ecole",
  "college",
  "lycee",
  "boulangerie",
  "patisserie",
  "boucherie",
  "pharmacie",
  "restaurant",
  "brasserie",
  "cafe",
  "bar",
  "tabac",
  "presse",
  "garage",
  "hotel",
  "salon",
  "coiffure",
  "agence",
  "cabinet",
  "centre",
  "maison",
  "clinique",
  "institut",
  "bureau",
  "magasin",
  "boutique",
  "atelier",
  "banque",
  "immobilier",
  "opticien",
  "pressing",
  "fleuriste",
  "librairie",
  "supermarche",
  "epicerie",
  "traiteur",
  "primeur",
  "poissonnerie",
  "fromagerie",
  "caviste",
  "auto",
  "ecole",
  "taxi",
  "clinic",
  "shop",
  "store",
  "market",
  "school",
  "office",
  // Liberal professions: a sole practitioner's register sign is often just the
  // job title, "MASSEUR-KINESITHERAPEUTE" over the door of a named person.
  "kine",
  "kinesitherapie",
  "kinesitherapeute",
  "kinesitherapeutes",
  "masseur",
  "masseurs",
  "physiotherapie",
  "reeducation",
  "infirmier",
  "infirmiere",
  "infirmiers",
  "soins",
  "medical",
  "medicale",
  "paramedical",
  "sante",
  "osteopathe",
  "osteopathie",
  "orthophonie",
  "orthophoniste",
  "pedicure",
  "podologue",
  "podologie",
  "dentaire",
  "dentiste",
  "psychologue",
  "avocat",
  "notaire",
]);

const CONNECTIVES = new Set(["de", "du", "des", "la", "le", "les", "et", "of", "the", "and"]);

/**
 * True when a name is nothing but trade nouns — "Cabinet de kinésithérapie" —
 * and so says what a business does without saying which one it is.
 */
export function isGenericTradeName(raw: string): boolean {
  const tokens = [...tokenSet(normalizeName(raw))].filter((t) => !CONNECTIVES.has(t));
  return tokens.length > 0 && tokens.every((t) => GENERIC_TRADE_WORDS.has(t));
}

/**
 * True when one name is the other plus qualifiers: "Marionnaud" inside
 * "Marionnaud Lafayette", "Crèche Burgeat" inside "Crèche Jean Burgeat".
 *
 * This is the single most common shape of a real match between a shopfront and
 * a register entry, and neither Jaccard measure sees it: both punish the extra
 * tokens the longer name carries, so a certain match scores 0.5 and lands in
 * the undecided pile.
 *
 * Guarded twice, because unguarded containment is how a matcher starts merging
 * unrelated neighbours: a single shared token only counts if it is long enough
 * to be a name and is not a generic trade noun.
 */
export function isNameContained(a: string, b: string): boolean {
  return areTokensContained(tokenSet(a), tokenSet(b));
}

/** `isNameContained` on token sets already built. */
function areTokensContained(ta: ReadonlySet<string>, tb: ReadonlySet<string>): boolean {
  if (ta.size === 0 || tb.size === 0) return false;
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  for (const t of small) if (!large.has(t)) return false;
  if (small.size >= 2) return true;
  const only = [...small][0]!;
  return only.length >= 6 && !GENERIC_TRADE_WORDS.has(only);
}

/**
 * The register packs trade names into the legal one:
 * `"KID'HOME SERVICES (KLEEN'HOME SERVICES)"`, `"CREDIT LYONNAIS (LCL)"`.
 *
 * Compared whole, the parenthesised alternates are noise that drags every
 * measure down. Split out, each is a name the business actually goes by — and
 * usually the one on the shopfront OSM recorded.
 */
export function nameVariants(raw: string): string[] {
  const variants = [raw];
  const outside = raw.replace(/\([^)]*\)/g, " ").trim();
  if (outside && outside !== raw) variants.push(outside);
  for (const m of raw.matchAll(/\(([^)]+)\)/g)) {
    for (const part of m[1]!.split(/[,;]/)) {
      const v = part.trim();
      if (v) variants.push(v);
    }
  }
  return [...new Set(variants.filter(Boolean))];
}

/**
 * 0-1 name similarity: the best of containment, token overlap and trigram
 * overlap, across every parenthesised variant of both names.
 *
 * Three measures rather than one because they fail on different inputs. Token
 * overlap misses reordering and qualifiers; trigrams handle spelling drift but
 * score short names generously; containment catches the shopfront-versus-
 * register shape that the other two both punish. Taking the max lets each cover
 * the others' blind spot, and the matcher's thresholds are calibrated against
 * that combined measure.
 */
export function nameSimilarity(a: string, b: string): number {
  return preparedSimilarity(prepareName(a), prepareName(b));
}

/**
 * A name with everything `nameSimilarity` derives from it computed once: its
 * variants, each normalised, tokenised and cut into trigrams.
 *
 * The matcher compares one POI with every register name within 150 m and each
 * of those names with every POI near it, so deriving these per PAIR repeated
 * the same regex passes hundreds of times per name in a dense centre.
 */
export interface PreparedName {
  raw: string;
  /** Non-empty normal forms only: a variant that is pure boilerplate carries no signal. */
  variants: readonly { norm: string; tokens: ReadonlySet<string>; grams: ReadonlySet<string> }[];
}

export function prepareName(raw: string): PreparedName {
  const variants = [];
  for (const v of nameVariants(raw)) {
    const norm = normalizeName(v);
    if (norm) variants.push({ norm, tokens: tokenSet(norm), grams: trigrams(norm) });
  }
  return { raw, variants };
}

/** `nameSimilarity` on two prepared names. The same measure, step for step. */
export function preparedSimilarity(a: PreparedName, b: PreparedName): number {
  let best = 0;
  for (const va of a.variants) {
    for (const vb of b.variants) {
      if (va.norm === vb.norm) return 1;
      // Just below an exact match: the qualifier could still be a different
      // branch of the same brand, which is a distinction the address decides.
      const contained = areTokensContained(va.tokens, vb.tokens) ? 0.88 : 0;
      const tok = jaccard(va.tokens, vb.tokens);
      const tri = jaccard(va.grams, vb.grams);
      best = Math.max(best, contained, tok, tri);
      if (best >= 1) return 1;
    }
  }
  return best;
}

/** The variant of `candidates` that best matches `probe`, with its score. */
export function bestNameMatch(probe: string, candidates: readonly string[]): { name?: string; score: number } {
  return bestPreparedMatch(prepareName(probe), candidates.map(prepareName));
}

/** `bestNameMatch` on prepared names. */
export function bestPreparedMatch(probe: PreparedName, candidates: readonly PreparedName[]): { name?: string; score: number } {
  let best = { name: undefined as string | undefined, score: 0 };
  for (const c of candidates) {
    const score = preparedSimilarity(probe, c);
    if (score > best.score) best = { name: c.raw, score };
  }
  return best;
}

/** Split a bbox into four equal quadrants. Used to get under an upstream cap. */
export function bboxQuadrants(bbox: [number, number, number, number]): [number, number, number, number][] {
  const [s, n, w, e] = bbox;
  const midLat = (s + n) / 2;
  const midLon = (w + e) / 2;
  return [
    [s, midLat, w, midLon],
    [s, midLat, midLon, e],
    [midLat, n, w, midLon],
    [midLat, n, midLon, e],
  ];
}

/** Rough metres-per-degree box around a point, for radius searches. */
export function bboxAround(lat: number, lon: number, radiusM: number): [number, number, number, number] {
  const dLat = radiusM / 111320;
  const dLon = radiusM / (111320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  return [lat - dLat, lat + dLat, lon - dLon, lon + dLon];
}

/**
 * The disc that just covers a [south, north, west, east] box: its centre, and
 * the distance from there to the farthest corner.
 *
 * For the lanes that can only search around a point. The centre is the BOX's,
 * not a geocoder's centroid: a commune's label node can sit well off the middle
 * of its outline, and a disc drawn around it would leave a corner out.
 */
export function bboxHalfDiagonalM(bbox: readonly [number, number, number, number]): { lat: number; lon: number; radiusM: number } {
  const [s, n, w, e] = bbox;
  const lat = (s + n) / 2;
  const lon = (w + e) / 2;
  // The two east corners are not equally far: a degree of longitude is longer
  // on the side nearer the equator.
  return { lat, lon, radiusM: Math.max(haversineM(lat, lon, s, e), haversineM(lat, lon, n, e)) };
}

/** Whether a point lies inside a [south, north, west, east] box, edges included. */
export function insideBbox(bbox: readonly [number, number, number, number], lat: number, lon: number): boolean {
  return lat >= bbox[0] && lat <= bbox[1] && lon >= bbox[2] && lon <= bbox[3];
}

/**
 * The street line, without saying the street type twice.
 *
 * The register keeps `type_voie` and `libelle_voie` apart ("AVENUE" / "DE
 * NOGENT"); OSM's `addr:street` is the whole thing ("Avenue de Nogent"). A
 * merged place can hold one of each, and joining them blindly produces
 * "3 AVENUE Avenue de Nogent".
 *
 * Lives here because four renderers need it — the CSV, the fact sheet, the
 * report and the page — and three of them had grown their own copy.
 */
export function streetLine(a: PostalAddress): string {
  const type = a.typeVoie?.trim();
  const name = a.libelleVoie?.trim();
  // A house number with no street is not an address — OSM nodes often carry
  // `addr:housenumber` alone, and rendering it produces the line "address: 20".
  if (!name) return type ? [a.numero, type].filter(Boolean).join(" ") : "";
  const prefixed = type ? new RegExp(`^${type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(name) : false;
  return [a.numero, prefixed ? undefined : type, name].filter(Boolean).join(" ");
}

/**
 * An id made safe to use as ONE path segment: anything but letters, digits,
 * dot, underscore and hyphen becomes "_". `osm:n123` is `osm_n123`, and an id
 * carrying a slash cannot reach outside the directory it is filed under.
 * Every directory named after an id goes through this, so a reader and the
 * writer can never disagree about where a file is.
 */
export function idSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Percent-decode a value read off somebody else's page, or hand it back as it was.
 *
 * `decodeURIComponent` THROWS on a malformed escape, and a page is under no
 * obligation to be well formed: one `mailto:contact%zz@…` used to abort the
 * whole site's enrichment and file a live website as unreachable.
 */
export function decodeLoose(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Whether a spreadsheet would EXECUTE this cell instead of displaying it.
 *
 * Excel, LibreOffice and Sheets treat a cell that opens with `=`, `@`, `+` or
 * `-` as a formula, and a tab or carriage return in front does not stop them.
 * Every text column here is written by someone else — an OSM name anyone can
 * edit, a page title, a verdict — so `=HYPERLINK(...)` in a shop's name would
 * otherwise run on whoever opens the prospect file.
 *
 * A sign followed only by digits and phone punctuation is left alone: that is
 * a coordinate (`-1.5`) or an international number (`+49 40 393933`), it can
 * call nothing, and quoting it would corrupt the two columns people sort by.
 */
function isSpreadsheetFormula(s: string): boolean {
  const first = s[0];
  if (first === "=" || first === "@" || first === "\t" || first === "\r") return true;
  // `" | "` is how this file joins several values in one cell, so a list of
  // phone numbers is still nothing but digits and punctuation.
  if (first === "+" || first === "-") return !/^[+-][\d\s().,/-]*(?: \| \+?[\d\s().,/-]+)*$/.test(s);
  return false;
}

export interface CsvFieldOptions {
  /**
   * Write formula-looking text unchanged. For a machine consumer — a CRM
   * import, a script — the apostrophe is not a defence but a corrupted value:
   * `-Acme-` arrives as `'-Acme-`. Off by default, because the file is far more
   * often opened in a spreadsheet than parsed.
   */
  raw?: boolean;
}

/**
 * RFC 4180 field: quote when the value contains a delimiter, quote or newline.
 * A string a spreadsheet would run as a formula is defused with a leading
 * apostrophe first, the form every spreadsheet reads back as plain text —
 * unless `raw` asks for the value as it is.
 */
export function csvField(value: unknown, opts: CsvFieldOptions = {}): string {
  let s = value === undefined || value === null ? "" : String(value);
  if (!opts.raw && typeof value === "string" && isSpreadsheetFormula(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values: readonly unknown[], opts: CsvFieldOptions = {}): string {
  return values.map((v) => csvField(v, opts)).join(",");
}

/** First non-empty, non-whitespace string in the list. */
export function firstText(...values: (string | undefined | null)[]): string | undefined {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return undefined;
}

export function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/** Clamp to a range, tolerating NaN by falling back to the minimum. */
export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Parse a human distance into metres: `800`, `800m`, `2km`, `1.5 km`.
 *
 * A bare number is metres. Getting this backwards would turn a 2 km sweep into
 * a 2 m one and return an empty run that looks like an empty territory.
 */
export function parseDistanceM(raw: string): number | undefined {
  const m = /^\s*([0-9]+(?:[.,][0-9]+)?)\s*(m|km)?\s*$/i.exec(raw);
  if (!m) return undefined;
  const value = Number.parseFloat(m[1]!.replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return (m[2] ?? "m").toLowerCase() === "km" ? Math.round(value * 1000) : Math.round(value);
}

/** `48.81,2.22,48.90,2.47` (south,west,north,east) -> [s,n,w,e]. */
export function parseBbox(raw: string): [number, number, number, number] | undefined {
  const parts = raw.split(",").map((p) => Number.parseFloat(p.trim()));
  if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p))) return undefined;
  const [s, w, n, e] = parts as [number, number, number, number];
  if (s >= n || w >= e) return undefined;
  // Coordinates that are not on the planet. Overpass answers them with a parse
  // error, which the lane then reports as a territory it could not fetch.
  if (s < -90 || n > 90 || w < -180 || e > 180) return undefined;
  return [s, n, w, e];
}

/**
 * A short, human-usable slug from a geocoder label.
 *
 * Nominatim's `display_name` is the full administrative chain — "Vincennes,
 * Nogent-sur-Marne, Val-de-Marne, Île-de-France, France métropolitaine, 94300,
 * France" — and slugifying it whole produces a 90-character directory name that
 * every later command has to be pasted with. The first component is the place;
 * the rest is where the place is.
 *
 * Here rather than in run.ts because the register connectors need it too, and
 * reaching into run.ts for it made the connector table a circular import.
 */
export function shortLabel(label: string): string {
  const first = label.split(",")[0]?.trim();
  return first && first.length > 1 ? first : label;
}
