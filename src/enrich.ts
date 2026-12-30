// Reading a company's own website, in two tiers.
//
// The tiers exist because of arithmetic. A small French town has around a
// thousand mapped businesses, two hundred of them with a website. Fetching
// eight pages each, at the per-host pacing that keeps this tool welcome, is six
// thousand requests and several hours — to produce a file whose reader will
// look at twenty rows.
//
//   TIER 1 runs on everything with a corroborated site. robots, sitemap,
//   home, legal notice. Four requests, and it answers the questions that
//   decide whether a company is worth more attention: is the site alive, what
//   does it say it does, does it run a hiring pipeline, is its registration on it.
//
//   TIER 2 runs on the ones you chose. It walks the site by PAGE ROLE — about,
//   services, products, pricing, careers, team, contact, news, cases — and
//   reads the openings out of the ATS API rather than out of a JavaScript
//   shell. This is the pass that produces something worth writing a dossier
//   from.
//
// Both honour robots.txt, both pace per host, and both store every page they
// read under a citable id. Nothing is summarised in memory and then asserted:
// if a claim cannot point at a page on disk, it does not survive the gate.
import { fetchSitemap, isAllowed, mapLimit, fetchRobots } from "./engine.js";
import { detectBoards, fetchAllBoards, type AtsBoard } from "./ats.js";
import { publicUrlAuthorizer } from "./net.js";
import { fetchPage, type FetchedPage, type PageStore } from "./pages.js";
import { peopleFrom } from "./people.js";
import { buildSignals, extractEmails, extractPhones, extractSocials, roleOf, sameOriginLinks } from "./signals.js";
import type { JobPosting, PageRecord, PageRole, Place } from "./types.js";
import { requireManifest, writePlaces, writeRunManifest } from "./run.js";
import { uniqueBy } from "./util.js";

/** Tier 1: the pages every site is asked for. */
const TIER1_ROLES: PageRole[] = ["home", "legal"];

/** Tier 2: one page per role, in the order they earn their fetch. */
const TIER2_ROLES: PageRole[] = ["about", "services", "products", "pricing", "careers", "team", "contact", "cases", "news"];

/**
 * Common legal-notice paths, tried when the sitemap does not name one.
 *
 * Worth more than it looks: this page is where German and Spanish law puts the
 * registration number that `confirm` turns into a register record, and outside
 * France it is the only route to a legal identity without an API key. A guess
 * that misses costs one 404; a guess that is missing costs the whole company.
 */
const LEGAL_GUESSES = [
  "/mentions-legales",
  "/mentions-legales/",
  "/legal",
  "/legal-notice",
  "/cgv",
  // Germany — § 5 DDG makes this page mandatory and two clicks from anywhere.
  "/impressum",
  "/impressum/",
  "/imprint",
  // Spain — Ley 34/2002 art. 10.
  "/aviso-legal",
  "/aviso-legal/",
  "/informacion-legal",
  // Italy, and the English fallback a lot of European sites use.
  "/note-legali",
  "/legal-notices",
];

/** The guesses a country's own law makes likely, tried before the rest. */
const LEGAL_GUESSES_BY_COUNTRY: Record<string, string[]> = {
  fr: ["/mentions-legales", "/mentions-legales/"],
  de: ["/impressum", "/impressum/", "/imprint"],
  at: ["/impressum", "/impressum/", "/imprint"],
  ch: ["/impressum", "/impressum/", "/imprint"],
  es: ["/aviso-legal", "/aviso-legal/", "/informacion-legal"],
  it: ["/note-legali"],
};

/**
 * How many guessed paths one site is worth. Each miss is a 404 served by a
 * company that never asked to be probed, so the list is tried in the order the
 * country makes likely and abandoned quickly.
 */
const MAX_LEGAL_GUESSES = 3;

/** The guesses for a run's country: its own first, the general list after. */
export function legalGuessesFor(countryCode: string | undefined): string[] {
  const own = LEGAL_GUESSES_BY_COUNTRY[(countryCode ?? "").toLowerCase()] ?? [];
  return [...new Set([...own, ...LEGAL_GUESSES])];
}

/**
 * A legal NOTICE, as opposed to the other pages filed under the `legal` role.
 *
 * The role covers privacy policies and terms of sale too, because those are
 * legal pages. Only the notice carries what tier 1 goes there for: the
 * registration number, the VAT number and who represents the company.
 */
const LEGAL_NOTICE_RE =
  /(?:^|\/)(?:mentions-legales|mentions-légales|legal-notice|legal-notices|impressum|imprint|anbieterkennzeichnung|aviso-legal|informacion-legal|note-legali)(?:\/|$|\.)/i;

export function isLegalNotice(url: string): boolean {
  try {
    return LEGAL_NOTICE_RE.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Whether this notice is spelled the way the run's country spells it. */
export function isOwnCountryNotice(url: string, countryCode: string | undefined): boolean {
  const own = LEGAL_GUESSES_BY_COUNTRY[(countryCode ?? "").toLowerCase()];
  if (!own) return false;
  try {
    const path = new URL(url).pathname.toLowerCase();
    return own.some((guess) => path.includes(guess.replace(/\/$/, "")));
  } catch {
    return false;
  }
}

export interface EnrichOptions {
  tier: 1 | 2;
  /** Enrich at most this many places. */
  limit?: number;
  /** Only these place ids. */
  only?: string[];
  /**
   * Job-title terms the CALLER cares about, counted into `signals.matchedRoles`.
   *
   * The engine has no opinion about which roles matter: "Entwickler" for one
   * user is "Pflegefachkraft" for the next. Absent means nobody said, and the
   * count stays unset rather than becoming a zero somebody reads as a finding.
   */
  roleFilter?: readonly string[];
  /** Terms to look for verbatim in fetched pages. The engine ships none. */
  termLexicon?: readonly string[];
  /** Page roles the lexicon may be read on. Defaults to careers. */
  termRoles?: readonly PageRole[];
  /**
   * The run's country, which decides whose role labels name a person.
   *
   * "Geschäftsführer" marks the person beside it in Germany and nothing at all
   * in Spain. Same table shape as `legalNoticeTerms`.
   */
  countryCode?: string;
  /** The run's territory, so a district is never read as somebody's surname. */
  town?: string;
  /** How many pages a tier-2 walk may fetch per site. */
  maxPages?: number;
  /** Sites to work on concurrently. Per-HOST pacing is separate and always on. */
  concurrency?: number;
  onNote?: (note: string) => void;
  onProgress?: (done: number, total: number, name: string) => void;
}

export interface EnrichOutcome {
  enriched: number;
  skipped: number;
  unreachable: number;
  /**
   * Sites this tool declined to request because their address is not a public
   * one. Kept out of `unreachable`: nothing was asked, so nothing is known.
   */
  refused: number;
  /** Reachable, but served no text without a browser. Not the same as absent. */
  jsOnly: number;
  pagesFetched: number;
  jobsFound: number;
  notes: string[];
}

/** Places with a website we proved is theirs. */
export function enrichable(places: readonly Place[]): Place[] {
  return places.filter((p) => p.website?.confidence === "corroborated");
}

interface SiteMap {
  urls: string[];
  lastContentAt?: string;
  count: number;
}

async function readSitemap(homeUrl: string): Promise<SiteMap> {
  try {
    // The sitemap names its own children and robots.txt names the sitemap, so
    // both are followed under the public-host guard, redirects included.
    const sitemap = await fetchSitemap(homeUrl, { max: 3, authorizeUrl: publicUrlAuthorizer() });
    const entries = sitemap?.urls ?? [];
    const lastmods = entries.map((u: { lastmod?: string }) => u.lastmod).filter((d): d is string => Boolean(d));
    return {
      urls: entries.map((u: { loc: string }) => u.loc),
      // The newest lastmod is a freshness signal, not a guarantee: plenty of
      // generators stamp every page with the build date. Its ABSENCE is not
      // staleness either, which is why the caller reports it as a date rather
      // than as "active" or "dormant".
      lastContentAt: lastmods.sort().at(-1),
      count: entries.length,
    };
  } catch {
    return { urls: [], count: 0 };
  }
}

/**
 * Pick one URL per role from an inventory, nearest-to-root first.
 *
 * The `legal` role is ranked before depth is consulted, because it holds three
 * kinds of page and only one of them is worth the single fetch tier 1 has: a
 * notice beats a privacy policy, and a notice in the run's own language beats a
 * translation. Measured on a live Hamburg run, where depth alone decided: 9 of
 * 26 legal slots went to `/datenschutz` while the site's `/impressum` — the page
 * carrying the HRB number — was in the same inventory, and one German company
 * was read through its `/es/aviso-legal/`.
 */
export function pickByRole(urls: readonly string[], roles: readonly PageRole[], countryCode?: string): Map<PageRole, string> {
  const wanted = new Set(roles);
  const best = new Map<PageRole, string>();
  const depth = (u: string) => {
    try {
      return new URL(u).pathname.split("/").filter(Boolean).length;
    } catch {
      return 99;
    }
  };
  /** Lower is better. Only the legal role has anything but depth to say. */
  const rank = (role: PageRole, u: string): number => {
    if (role !== "legal") return depth(u);
    const kind = !isLegalNotice(u) ? 2 : isOwnCountryNotice(u, countryCode) ? 0 : 1;
    return kind * 100 + depth(u);
  };
  for (const url of urls) {
    const role = roleOf(url);
    if (!wanted.has(role)) continue;
    const current = best.get(role);
    // A section's landing page says more than one article inside it.
    if (!current || rank(role, url) < rank(role, current)) best.set(role, url);
  }
  return best;
}

async function enrichOne(
  runDir: string,
  place: Place,
  store: PageStore,
  opts: EnrichOptions,
): Promise<{ pages: PageRecord[]; jobs: number; reachable: boolean; why?: string; refusal?: string }> {
  const home = place.website!.url;
  const fetched: FetchedPage[] = [];
  const boards: AtsBoard[] = [];

  // robots.txt is honoured for the walk. `fetchPage` on a single cited URL is
  // following a citation rather than crawling, which is the distinction
  // webindex draws too — but everything we DISCOVER and then follow is a crawl,
  // and gets checked.
  const robots = await fetchRobots(home, { authorizeUrl: publicUrlAuthorizer() }).catch(() => undefined);
  const allowed = (url: string) => (robots ? isAllowed(robots, url) : true);

  const sitemap = await readSitemap(home);

  const homeOutcome = await fetchPage(runDir, place.id, home, "home", store, { keepHtml: true });
  if (!homeOutcome.ok) {
    // "Unreachable" and "answers, but is a JavaScript shell" are different
    // facts about a prospect, and the second one is actionable: the site is
    // there, a human can open it, only the machine could not read it.
    return {
      pages: [],
      jobs: 0,
      reachable: false,
      why: homeOutcome.reason,
      refusal: homeOutcome.reason === "not-public" ? homeOutcome.why : undefined,
    };
  }
  const homePage = homeOutcome.page;
  fetched.push(homePage);

  // Links off the homepage matter as much as the sitemap: plenty of small sites
  // have no sitemap at all, and a careers link is usually in the footer.
  const homeLinks = sameOriginLinks(homePage.html ?? "", homePage.record.url);
  const inventory = [...new Set([...sitemap.urls, ...homeLinks])];

  const roles = opts.tier === 1 ? TIER1_ROLES.filter((r) => r !== "home") : TIER2_ROLES;
  const picked = pickByRole(inventory, roles, opts.countryCode);

  // The legal notice is the highest-value page in tier 1: it carries the
  // registration number that corroborates the register match — and outside
  // France it is where the register identity comes from at all, since `confirm`
  // reads it there. It is also the one page a site reliably has at a
  // predictable path when the sitemap omits it.
  //
  // Guessed when the inventory names no NOTICE — which includes the case where
  // all it names is a privacy policy. Each guess is actually fetched, in the
  // order the run's country makes likely, until one answers: the loop used to
  // settle on the first path in the list without asking, so every German site
  // was asked for `/mentions-legales` and `/impressum` was never reached.
  const pickedLegal = picked.get("legal");
  if (opts.tier === 1 && (!pickedLegal || !isLegalNotice(pickedLegal))) {
    let tried = 0;
    for (const guess of legalGuessesFor(opts.countryCode)) {
      if (tried >= MAX_LEGAL_GUESSES) break;
      let url: string;
      try {
        url = new URL(guess, home).href;
      } catch {
        // A base URL that will not parse has bigger problems.
        break;
      }
      if (inventory.includes(url) || !allowed(url)) continue;
      tried++;
      const outcome = await fetchPage(runDir, place.id, url, "legal", store, { keepHtml: true });
      if (!outcome.ok) continue;
      // A site that answers every unknown path with its homepage has not
      // published a notice at this one, and will say the same of the next.
      if (roleOf(outcome.page.record.url) === "home") break;
      fetched.push(outcome.page);
      boards.push(...detectBoards(outcome.page.html ?? "", outcome.page.record.url));
      // The notice was the point of the legal slot; the privacy page is not read on top of it.
      picked.delete("legal");
      break;
    }
  }

  const budget = opts.tier === 1 ? 2 : (opts.maxPages ?? TIER2_ROLES.length);
  let spent = 0;
  for (const [role, url] of picked) {
    if (spent >= budget) break;
    if (!allowed(url)) continue;
    const outcome = await fetchPage(runDir, place.id, url, role, store, { keepHtml: true });
    spent++;
    if (outcome.ok) {
      fetched.push(outcome.page);
      boards.push(...detectBoards(outcome.page.html ?? "", outcome.page.record.url));
    }
  }
  boards.push(...detectBoards(homePage.html ?? "", homePage.record.url));

  const uniqueBoards = uniqueBy(boards, (b) => `${b.provider}:${b.token}`);
  const jobs: JobPosting[] = opts.tier === 2 ? await fetchAllBoards(uniqueBoards) : [];

  // ---- Fold everything onto the place ---------------------------------------
  for (const page of fetched) {
    place.contacts.emails.push(...extractEmails(page.text, page.html ?? "", page.record.id));
    place.contacts.phones.push(...extractPhones(page.html ?? "", page.record.id));
    place.contacts.socials.push(...extractSocials(page.html ?? "", page.record.id));
    // EVERY page, not a whitelist of page roles: the discipline is that a name
    // is only taken when a role label sits beside it, so the page does not have
    // to be trusted. The company and the town are passed in because both are
    // capitalised word pairs that a naive reading would file as people.
    place.contacts.people.push(...peopleFrom(page.text, page.record.id, { countryCode: opts.countryCode, companyName: place.name, town: opts.town }));
  }
  place.contacts.emails = uniqueBy(
    place.contacts.emails.sort((a, b) => Number(b.lane === "web") - Number(a.lane === "web")),
    (e) => e.value,
  );
  place.contacts.phones = uniqueBy(
    place.contacts.phones.sort((a, b) => Number(b.lane === "web") - Number(a.lane === "web")),
    (p) => p.value,
  );
  place.contacts.socials = uniqueBy(
    place.contacts.socials.sort((a, b) => Number(b.lane === "web") - Number(a.lane === "web")),
    (s) => s.value,
  );
  place.contacts.people = uniqueBy(place.contacts.people, (p) => p.value.toLowerCase());
  place.jobs = jobs;
  place.pages = [...new Set([...place.pages, ...fetched.map((f) => f.record.id)])];
  // Tier 2 reads no legal notice, so a number tier 1 found there is still true and
  // still cited by a stored page: rebuilding the signals must not lose it.
  const knownLegalId = place.signals?.legalIdOnSite;
  place.signals = buildSignals({
    pages: fetched.map((f) => ({ record: f.record, text: f.text, html: f.html })),
    jobs,
    atsProviders: uniqueBoards.map((b) => b.provider),
    sitemapUrls: sitemap.count || undefined,
    lastContentAt: sitemap.lastContentAt,
    siteReachable: true,
    roleFilter: opts.roleFilter,
    termLexicon: opts.termLexicon,
    termRoles: opts.termRoles,
    countryCode: opts.countryCode,
  });
  place.signals.legalIdOnSite ??= knownLegalId;

  return { pages: fetched.map((f) => f.record), jobs: jobs.length, reachable: true };
}

export async function runEnrich(runDir: string, places: Place[], store: PageStore, opts: EnrichOptions): Promise<EnrichOutcome> {
  const notes: string[] = [];
  const note = (n: string) => {
    notes.push(n);
    opts.onNote?.(n);
  };

  let targets = enrichable(places);
  if (opts.only?.length) {
    const wanted = new Set(opts.only);
    targets = targets.filter((p) => wanted.has(p.id));
  } else if (opts.tier === 2) {
    // Tier 2 without a selection follows the score, when there is one: the
    // whole point of the tier is to spend requests where they were earned.
    targets = [...targets].sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));
  }
  if (opts.limit) targets = targets.slice(0, opts.limit);

  const outcome: EnrichOutcome = {
    enriched: 0,
    skipped: places.length - targets.length,
    unreachable: 0,
    refused: 0,
    jsOnly: 0,
    pagesFetched: 0,
    jobsFound: 0,
    notes,
  };
  if (targets.length === 0) {
    note("enrich: no place has a corroborated website yet — run `resolve` first");
    return outcome;
  }
  note(`enrich: tier ${opts.tier} over ${targets.length} site(s)`);

  let done = 0;
  // Sites run concurrently; the engine's per-host token bucket still paces each
  // host on its own, so this parallelises ACROSS companies without ever putting
  // two simultaneous requests on one server.
  await mapLimit(targets, opts.concurrency ?? 4, async (place) => {
    // A throw from in here is a fault in READING the site, not a fact about the
    // site. It is named as such: the old catch-all filed it as "unreachable"
    // and wrote `siteReachable: false` onto a company whose pages had already
    // been fetched and stored.
    const result = await enrichOne(runDir, place, store, opts).catch((e: unknown) => ({
      pages: [] as PageRecord[],
      jobs: 0,
      reachable: false,
      why: "failed" as const,
      error: e instanceof Error ? e.message : String(e),
    }));
    done++;
    opts.onProgress?.(done, targets.length, place.name);
    if (!result.reachable && result.why === "failed") {
      outcome.unreachable++;
      note(
        `enrich: ${place.name} — reading ${place.website?.url} failed (${"error" in result ? result.error : "unknown error"}). This says nothing about whether the site is up.`,
      );
      return;
    }
    if (!result.reachable && result.why === "not-public") {
      // Our refusal, not the site's silence: no request left this machine, so
      // the place is neither counted as unreachable nor marked `siteReachable:
      // false`. Both would state something about a site nobody asked.
      outcome.refused++;
      note(
        `enrich: ${place.name} — ${place.website?.url} was not requested: ${"refusal" in result ? result.refusal : "its address is not a public one"}. Only public http(s) hosts are fetched.`,
      );
      return;
    }
    if (!result.reachable) {
      outcome.unreachable++;
      if (result.why === "no-readable-text") {
        outcome.jsOnly++;
        note(`enrich: ${place.name} — ${place.website?.url} answers but serves no readable text (a JavaScript-only page). The site exists; we cannot read it.`);
      } else if (result.why === "refused") {
        // A refusal and an empty page look the same from here — no text — and
        // they are different facts about a prospect. Say which.
        note(`enrich: ${place.name} — ${place.website?.url} turned the request away. Nothing was read, so nothing is known about the page.`);
      }
      place.signals = {
        ...(place.signals ?? {
          hasWebsite: true,
          pageCount: 0,
          openRoles: 0,
          // Nothing was readable, so nothing was counted — and `matchedRoles`
          // stays unset rather than zero, alongside `isHiring`.
          termMentions: [],
          atsProviders: [],
          analytics: [],
          techStack: [],
          hasPricingPage: false,
          hasEcommerce: false,
          languages: [],
          socialProfiles: [],
        }),
        siteReachable: false,
      };
      return;
    }
    outcome.enriched++;
    outcome.pagesFetched += result.pages.length;
    outcome.jobsFound += result.jobs;
  });

  note(
    `enrich: ${outcome.enriched} site(s) read, ${outcome.pagesFetched} page(s) stored, ${outcome.jobsFound} opening(s), ${outcome.unreachable} unreachable` +
      (outcome.jsOnly ? ` (of which ${outcome.jsOnly} answer but serve no text without a browser)` : "") +
      (outcome.refused ? `, ${outcome.refused} not requested because their address is not a public one` : ""),
  );
  return outcome;
}

/**
 * Fold an enrich outcome into the run on disk.
 *
 * Extracted so the CLI and the MCP adapter share it. Which tier ran decides which
 * count moves, and getting that wrong makes a tier-2 pass look like a tier-1 one
 * in the manifest — a difference of several thousand requests.
 */
export function persistEnrich(runDir: string, places: Place[], tier: 1 | 2, outcome: EnrichOutcome): void {
  writePlaces(runDir, places);
  const manifest = requireManifest(runDir);
  if (tier === 1) manifest.counts.enrichedTier1 = outcome.enriched;
  else manifest.counts.enrichedTier2 = outcome.enriched;
  manifest.notes.push(...outcome.notes);
  writeRunManifest(runDir, manifest);
}
