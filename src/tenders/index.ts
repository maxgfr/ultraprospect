// The tender sources, and which of them answer for a country.
//
// Order matters, exactly as for registers: national portals first, because
// they are the only census below the EU thresholds; TED next; worldwide
// funders last. De-duplication keeps the FIRST copy of a notice it sees, so
// the order is also which copy survives — the national one, in the buyer's own
// language and with the national identifiers.
import { euTed } from "./eu-ted.js";
import { frBoamp } from "./fr-boamp.js";
import { auAustender, deOeffentlichevergabe, gbContractsFinder, gbFts } from "./ocds-sources.js";
import type { TenderConnector, TenderCoverage } from "./types.js";
import { brPncp, caCanadabuys, coSecop, uaProzorro, usSam, usUsaspending, wwWorldBank } from "./world-sources.js";

export const TENDER_CONNECTORS: readonly TenderConnector[] = [
  frBoamp,
  deOeffentlichevergabe,
  gbFts,
  gbContractsFinder,
  caCanadabuys,
  usSam,
  usUsaspending,
  auAustender,
  brPncp,
  uaProzorro,
  coSecop,
  euTed,
  wwWorldBank,
];

export function tenderConnectorById(id: string): TenderConnector | undefined {
  return TENDER_CONNECTORS.find((c) => c.id === id);
}

export function servesCountry(c: TenderConnector, country: string): boolean {
  return c.countries.includes("*") || c.countries.includes(country);
}

const nationalSources = (country: string, pool: readonly TenderConnector[]): TenderConnector[] =>
  pool.filter((c) => !c.countries.includes("*") && servesCountry(c, country));

/** The countries `pool` does not cover in full: nobody serves them, or only above the EU thresholds. */
export function coverageGaps(countries: readonly string[], pool: readonly TenderConnector[]): { country: string; coverage: TenderCoverage | "none" }[] {
  return countries.flatMap((country): { country: string; coverage: TenderCoverage | "none" }[] => {
    const coverages = new Set(nationalSources(country, pool).map((c) => c.coverage));
    if (coverages.size === 0) return [{ country, coverage: "none" }];
    if (coverages.has("all") || (coverages.has("above-threshold") && coverages.has("below-threshold"))) return [];
    return [{ country, coverage: "above-threshold" }];
  });
}

/**
 * The connectors for a set of countries, and — the part that matters — what
 * the run will NOT see because of it.
 *
 * `gaps` names every country whose only source is above-threshold (TED alone)
 * or which no source serves at all. Those are the countries where the web lane
 * (`tenders --queries`) is not an optimisation but the only way to see the
 * national market, and the report says so by name.
 */
export function tenderConnectorsFor(
  countries: readonly string[],
  opts: { only?: readonly string[]; includeWorldwide?: boolean } = {},
): { connectors: TenderConnector[]; gaps: { country: string; coverage: TenderCoverage | "none" }[] } {
  const pool = TENDER_CONNECTORS.filter((c) => !opts.only?.length || opts.only.includes(c.id));
  const connectors = new Set<TenderConnector>();
  const gaps = coverageGaps(countries, pool);
  for (const country of countries) for (const c of nationalSources(country, pool)) connectors.add(c);
  if (countries.length === 0) for (const c of pool) if (!c.countries.includes("*")) connectors.add(c);
  if (opts.includeWorldwide || countries.length === 0 || gaps.some((g) => g.coverage === "none")) {
    for (const c of pool) if (c.countries.includes("*")) connectors.add(c);
  }
  return { connectors: TENDER_CONNECTORS.filter((c) => connectors.has(c)), gaps };
}

export {
  euTed,
  frBoamp,
  gbFts,
  gbContractsFinder,
  auAustender,
  deOeffentlichevergabe,
  caCanadabuys,
  usSam,
  usUsaspending,
  brPncp,
  uaProzorro,
  coSecop,
  wwWorldBank,
};
