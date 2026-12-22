#!/usr/bin/env node
// Two suites, answering two different questions.
//
//   --suite offline   Does the PIPELINE still work? Replays a recorded sweep
//                     through the committed bundle and asserts the invariants
//                     that matter downstream. Deterministic, no network, runs
//                     in CI on every push.
//
//   --suite network   Do the UPSTREAMS still speak the shape we parse? Public
//                     APIs, none of them ours, all free to change a field name
//                     without telling anyone. These are canaries, not gates:
//                     they are opt-in, and a red run means "go look at the
//                     API", not "the code is broken". An upstream that did not
//                     answer is reported apart from one that changed; see
//                     canary.mjs. `--state <file>` remembers between runs.
//
// Keeping them apart is the point. A network assertion inside the unit gate
// turns every Overpass outage into a failed build, and after the third false
// alarm nobody reads the gate any more.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fold, judge, observeFetch } from "./canary.mjs";
import { inventedDeadlines } from "./deadlines.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const engine = join(root, "scripts", "ultraprospect.mjs");
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const suite = option("--suite") ?? "offline";

let failures = 0;
let checks = 0;

function check(name, condition, detail = "") {
  checks++;
  if (condition) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function run(args) {
  return execFileSync(process.execPath, [engine, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function offline() {
  console.log("eval: offline pipeline (recorded sweep, no network)\n");
  const fixture = join(root, "assets", "fixtures", "vincennes");
  if (!existsSync(fixture)) {
    console.error(`eval: missing fixture ${fixture}`);
    process.exit(1);
  }

  const out = mkdtempSync(join(tmpdir(), "ultraprospect-eval-"));
  const stdout = run(["scan", "--fixture", fixture, "--out", out, "--json"]);
  const result = JSON.parse(stdout);
  const runDir = result.run;

  check("scan produced a run directory", existsSync(runDir), runDir);
  check("manifest.json exists", existsSync(join(runDir, "manifest.json")));
  check("places.json exists", existsSync(join(runDir, "places.json")));
  check("MATCH.todo.json exists", existsSync(join(runDir, "MATCH.todo.json")));

  const manifest = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8"));
  const places = JSON.parse(readFileSync(join(runDir, "places.json"), "utf8"));
  const registry = JSON.parse(readFileSync(join(runDir, "registry.json"), "utf8"));
  const todo = JSON.parse(readFileSync(join(runDir, "MATCH.todo.json"), "utf8"));

  check("the replayed run is not marked truncated", manifest.truncated === false);
  check("the manifest carries the upstream attributions", manifest.licences?.some((l) => l.includes("ODbL")), "ODbL attribution must travel with OSM data");
  check("every lane reported its coverage", manifest.lanes?.length === 2);

  // Fusion invariants — the ones a downstream consumer would be wrong without.
  check("fusion produced fewer entities than the two lanes summed", places.length < manifest.counts.osm + manifest.counts.registry, `${places.length} places`);
  check("at least one pair matched across both lanes", manifest.counts.merged > 0, `${manifest.counts.merged} merged`);
  check(
    "at least eight pairs matched by a declared identifier",
    manifest.counts.mergedByIdentifier >= 8,
    `${manifest.counts.mergedByIdentifier ?? 0} identifier merge(s)`,
  );
  check("place ids are unique", new Set(places.map((p) => p.id)).size === places.length);
  check(
    "every merged place carries both lane records",
    places.filter((p) => p.sources.length > 1).every((p) => p.osm && p.registry),
    "a place claiming two sources must hold both",
  );
  check(
    "no place claims a source it has no record for",
    places.every((p) => (!p.sources.includes("registry") || p.registry) && (!p.sources.includes("osm") || p.osm)),
  );
  check(
    "no register record was merged into two different places",
    (() => {
      const keys = places.filter((p) => p.registry).map((p) => `${p.registry.connectorId}:${p.registry.establishmentId ?? p.registry.id}`);
      return new Set(keys).size === keys.length;
    })(),
  );
  check(
    "every identifier merge cites its OSM feature",
    places
      .filter((p) => p.matchedBy === "identifier")
      .every((p) => /^osm:[nwr]\d+$/.test(p.registryEvidence?.from ?? "") && p.legalIds?.some((id) => /^osm:[nwr]\d+$/.test(id.from ?? ""))),
  );
  check(
    "no place fabricates a register record absent from registry.json",
    (() => {
      const recorded = new Set(registry.map((r) => `${r.connectorId}:${r.establishmentId ?? r.id}`));
      return places.filter((p) => p.registry).every((p) => recorded.has(`${p.registry.connectorId}:${p.registry.establishmentId ?? p.registry.id}`));
    })(),
  );
  check(
    "an OSM website is recorded as declared, never as corroborated",
    places.filter((p) => p.website).every((p) => p.website.confidence === "declared"),
    "only `resolve` may upgrade a website's confidence",
  );
  check(
    "at least one place carries an OSM-declared contact with a feature source",
    places.some((p) => [...p.contacts.emails, ...p.contacts.phones, ...p.contacts.socials].some((contact) => /^osm:[nwr]\d+$/.test(contact.from))),
  );

  let gate;
  try {
    gate = JSON.parse(run(["check", "--run", runDir, "--json"]));
  } catch (error) {
    gate = { ok: false, error: error?.stderr?.toString().trim() || error?.message || String(error) };
  }
  check(
    "check accepts the replayed scan with no failing findings",
    gate.ok === true && Array.isArray(gate.errors) && gate.errors.length === 0,
    gate.error || `${gate.errors?.length ?? "unknown"} error(s)`,
  );

  // The adjudication file is the matcher's refusal to guess. It must be usable.
  check("undecided pairs are sorted strongest first", todo.pairs.every((p, i, a) => i === 0 || a[i - 1].score >= p.score));
  check(
    "every undecided pair names the register name that actually scored",
    todo.pairs.filter((p) => p.parts.name > 0).every((p) => typeof p.matchedName === "string" && p.matchedName.length > 0),
    "showing the legal name instead makes a correct pair look wrong",
  );

  // Determinism: the same fixture must produce the same fusion, twice.
  const second = JSON.parse(run(["scan", "--fixture", fixture, "--out", out, "--json"]));
  const placesAgain = JSON.parse(readFileSync(join(second.run, "places.json"), "utf8"));
  check("a replayed sweep is deterministic", JSON.stringify(places.map((p) => p.id)) === JSON.stringify(placesAgain.map((p) => p.id)));

  await offlineTenders(out);
}

async function offlineTenders(out) {
  // A recorded French tenders run — TED and BOAMP — replayed through the
  // whole tenders pipeline: search, worklist, gate, render.
  const fixture = join(root, "assets", "fixtures", "tenders-fr");
  const args = ["tenders", "--country", "fr", "--cpv", "72", "--keywords", "logiciel,informatique", "--fixture", fixture, "--out", out, "--json"];
  const first = JSON.parse(run(args));
  const runDir = first.run;
  const manifest = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8"));
  const tenders = JSON.parse(readFileSync(join(runDir, "tenders.json"), "utf8"));
  const todo = JSON.parse(readFileSync(join(runDir, "TENDERS.todo.json"), "utf8"));
  check("tenders: the manifest is a tenders run", manifest.kind === "tenders");
  check("tenders: one lane per source that answered", manifest.lanes.some((l) => l.connectorId === "eu-ted") && manifest.lanes.some((l) => l.connectorId === "fr-boamp"));
  check("tenders: a partial source makes the run truncated", !manifest.lanes.some((l) => l.truncated) || manifest.truncated === true);
  check("tenders: TED's attribution travels with the run", manifest.licences.some((l) => l.includes("TED")));
  check("tenders: notice ids are unique", new Set(tenders.map((t) => t.id)).size === tenders.length);
  check("tenders: every notice declares its coverage", tenders.every((t) => typeof t.coverage === "string"));
  const published = readdirSync(join(fixture, "raw")).flatMap((f) => JSON.parse(readFileSync(join(fixture, "raw", f), "utf8")).tenders);
  const invented = inventedDeadlines(tenders, published);
  check("tenders: no deadline is invented — every one is what a source record publishes, or absent", invented.length === 0, invented.join(", "));
  check("tenders: the published deadlines reached the run", tenders.some((t) => t.deadline));
  check("tenders: the worklist holds only calls", todo.items.every((i) => i.kind === "call"));
  const gate = JSON.parse(run(["check", "--run", runDir, "--json"]));
  check("tenders: check passes a run with no bids yet", gate.ok === true, `${gate.errors?.length} error(s)`);
  const rendered = JSON.parse(run(["render", "--run", runDir, "--json"]));
  check("tenders: render writes the CSV, the report and the page", ["TENDERS.csv", "REPORT.md", "index.html"].every((f) => rendered.files.some((p) => p.endsWith(f))));
  const second = JSON.parse(run(args));
  const again = JSON.parse(readFileSync(join(second.run, "tenders.json"), "utf8"));
  check("tenders: a replayed search is deterministic", JSON.stringify(tenders.map((t) => t.id)) === JSON.stringify(again.map((t) => t.id)));
}

/** How long to wait before asking a source that failed a second time. */
const SECOND_LOOK_MS = 15_000;

async function network() {
  console.log("eval: network canaries (live upstreams — a red run means go look at the API)\n");
  // Every request of the shipped client goes through the global `fetch`, so this
  // is where "it did not answer" can be told from "it answered something else".
  // Installed before the bundle is imported.
  const transport = observeFetch(globalThis.fetch);
  globalThis.fetch = transport.fetch;

  // From the BUILT BUNDLE, so the canary probes the client this skill actually
  // ships rather than a second implementation that could drift from it.
  const bundle = await import(join(root, "scripts", "ultraprospect.mjs"));
  const connectors = bundle.CONNECTORS ?? [];
  const tenderSources = bundle.TENDER_CONNECTORS ?? [];
  if (connectors.length === 0 || tenderSources.length === 0) {
    throw new Error("the bundle exported no CONNECTORS or no TENDER_CONNECTORS — every canary would be skipped");
  }

  // Credentials come from the environment, read off each connector's own
  // `needsKey` declaration rather than a list written here — the same rule the
  // connector table already imposes on everything else that reads it. Without
  // this the canary passed `{}`, so a connector behind a key reported
  // INCONCLUSIVE even in a workflow that had been given the key.
  const keys = Object.fromEntries(connectors.filter((c) => c.needsKey?.env).map((c) => [c.id, process.env[c.needsKey.env]]));

  // NOT a hand-written list of countries. `CONNECTORS` is the single source of
  // truth for which register serves which country, and five things read it: the
  // sweep lane, `confirm`, `doctor`, `manifest.licences` and this. The tender
  // sources come from their own table by the same rule. Adding a country adds
  // its canary, with nothing to remember.
  const sources = [
    ...sharedUpstreams(typeof bundle.politeUa === "function" ? bundle.politeUa() : "ultraprospect-eval (+https://github.com/maxgfr/ultraprospect)"),
    ...connectors.map((c) => ({ id: c.id, canary: () => c.canary({ keys, onNote: () => {} }) })),
    ...tenderSources.map((c) => ({ id: `tenders:${c.id}`, canary: () => c.canary() })),
  ];

  const results = [];
  for (const source of sources) {
    let { checks, ...judged } = await probe(source, transport);
    if (judged.failed.length) {
      // One blip in some eighty requests is the normal case, not an event.
      await new Promise((done) => setTimeout(done, SECOND_LOOK_MS));
      ({ checks, ...judged } = await probe(source, transport));
    }
    results.push({ id: source.id, ...judged });
    for (const c of checks) {
      const mark = c.ok && !c.inconclusive ? "ok   " : c.inconclusive ? "--   " : judged.verdict === "drift" ? "FAIL " : "--   ";
      const say = c.detail && mark !== "ok   " ? ` — ${c.detail}` : "";
      console.log(`  ${mark} ${source.id}: ${c.name}${say}${mark === "--   " && !c.inconclusive ? ` [${judged.verdict}: ${judged.why}]` : ""}`);
      if (mark !== "--   ") tally(mark === "ok   ");
    }
  }

  // The streaks live in a file the caller keeps between runs. Without one, a
  // source that does not answer is reported and never escalated.
  const statePath = option("--state");
  const previous = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : undefined;
  const state = fold(previous, results);
  if (statePath) writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

  const silent = results.filter((r) => r.why);
  if (silent.length) console.log("\nnot answering (not drift):");
  for (const r of silent) console.log(`  ${r.id}: ${r.verdict} — ${r.why}; ${state.sources[r.id].missed} run(s) in a row`);
  if (state.red) console.log("\ngo look at:");
  for (const finding of state.findings) console.log(`  ${finding}`);
  // A source silent for too long is a finding with no failed assertion of its own.
  if (state.red && failures === 0) failures = state.findings.length;
}

function tally(ok) {
  checks++;
  if (!ok) failures++;
}

/** Run one source's canary and judge it. A canary that throws is a failed check, judged like any other. */
async function probe(source, transport) {
  transport.reset();
  let checks;
  try {
    checks = await source.canary();
  } catch (e) {
    checks = [{ name: "canary ran", ok: false, detail: `threw: ${e?.message ?? e}` }];
  }
  return { checks, ...judge(checks, transport.outcomes()) };
}

/**
 * The upstreams that belong to no country's register: geocoding, OpenStreetMap
 * and the job boards. Same shape as a connector's canary, so they are judged by
 * the same rules.
 */
function sharedUpstreams(ua) {
  const get = async (url) => {
    const res = await fetch(url, { headers: { "user-agent": ua }, signal: AbortSignal.timeout(60_000) });
    return { status: res.status, body: await res.text() };
  };
  const json = async (url) => {
    const { body } = await get(url);
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  };

  return [
    {
      id: "nominatim",
      async canary() {
        const [hit] = (await json("https://nominatim.openstreetmap.org/search?q=Vincennes&format=jsonv2&limit=1&addressdetails=1")) ?? [];
        return [
          { name: "still returns boundingbox + osm_type", ok: Boolean(hit?.boundingbox && hit?.osm_type) },
          { name: "still returns address.country_code", ok: Boolean(hit?.address?.country_code) },
        ];
      },
    },
    {
      id: "ban",
      async canary() {
        const hit = await json("https://api-adresse.data.gouv.fr/search/?q=8+bd+du+port+Amiens&limit=1");
        return [{ name: "still returns properties.citycode", ok: Boolean(hit?.features?.[0]?.properties?.citycode) }];
      },
    },
    {
      // What this canary is actually asking: does an identifying User-Agent still
      // get served? The reference instance answers 406 to a browser string, and if
      // that policy ever flipped the whole net.ts rationale would be stale.
      //
      // Busy does not answer that question either way, so mirrors are tried until
      // one gives a DEFINITIVE answer. An all-busy round is no answer at all.
      id: "overpass",
      async canary() {
        const ping = "[out:json][timeout:25];node[amenity=cafe](48.8550,2.3300,48.8680,2.3550);out count;";
        const name = "still serves an identifying User-Agent";
        for (const mirror of ["https://overpass-api.de", "https://overpass.private.coffee", "https://overpass.kumi.systems"]) {
          const res = await get(`${mirror}/api/interpreter?data=${encodeURIComponent(ping)}`).catch(() => undefined);
          if (res?.status === 200 && res.body.trimStart().startsWith("{")) return [{ name, ok: true }];
          if (res?.status === 406 || res?.status === 403) {
            // Judged on this answer alone: a mirror that was merely busy before it
            // does not make a refusal an outage.
            return [{ name, ok: false, answered: true, detail: `${new URL(mirror).host} REFUSED it (HTTP ${res.status}) — the policy changed` }];
          }
        }
        return [{ name, ok: false, detail: "every mirror was busy" }];
      },
    },
    // ---- The ATS boards ------------------------------------------------------
    //
    // They decide whether `isHiring` is a finding or an absence: a board that
    // changed shape makes every company look like it is not hiring, which is
    // precisely the failure the skill promises not to make.
    {
      id: "greenhouse",
      async canary() {
        const board = await json("https://boards-api.greenhouse.io/v1/boards/gitlab/jobs");
        return [
          {
            name: "still returns jobs[] with title and absolute_url",
            ok: Boolean(board?.jobs?.[0]?.title && board.jobs[0].absolute_url),
            detail: "if this drifts, every company on Greenhouse reads as not hiring",
          },
        ];
      },
    },
    {
      id: "lever",
      async canary() {
        const postings = await json("https://api.lever.co/v0/postings/leverdemo?mode=json");
        return [
          {
            name: "still returns an array of postings with text and hostedUrl",
            ok: Boolean(postings?.[0]?.text && postings[0].hostedUrl),
            detail: "if this drifts, every company on Lever reads as not hiring",
          },
        ];
      },
    },
    {
      // Personio is the ATS most German SMEs run, and the only upstream here that
      // answers XML. Two things are asserted, because the parser depends on both:
      // the <position> envelope, and the fact that <name> occurs INSIDE
      // <jobDescriptions> as well as as the title. If Personio ever flattened that
      // nesting, every German opening would ship titled after a description block.
      id: "personio",
      async canary() {
        const { body } = await get("https://personio-sog.jobs.personio.de/xml");
        const positions = [...body.matchAll(/<position>([\s\S]*?)<\/position>/gi)];
        // A well-formed, EMPTY feed is a company with no openings today, not a format
        // change: measured on 2026-11-02, this board answered `<workzag-jobs>` with no
        // position at all. Nothing can be asserted about a shape that is not there.
        if (positions.length === 0 && /<workzag-jobs>/.test(body)) {
          return [{ name: "shape not checkable: the probe company has no open position today", ok: true, inconclusive: true }];
        }
        return [
          {
            name: "still serves <position> blocks with <name> and <createdAt>",
            ok: positions.length > 0 && /<name>/.test(positions[0][1]) && /<createdAt>/.test(positions[0][1]),
            detail: "if this drifts, every company on Personio reads as not hiring — that is most of German SME hiring",
          },
          {
            name: "still nests a second <name> inside <jobDescriptions>",
            ok: /<jobDescriptions>[\s\S]*?<name>/i.test(positions[0]?.[1] ?? ""),
            detail: "the parser strips <jobDescriptions> before reading the title BECAUSE of this nesting; if it is gone the strip is dead code, not a bug",
          },
        ];
      },
    },
    {
      id: "smartrecruiters",
      async canary() {
        const board = await json("https://api.smartrecruiters.com/v1/companies/smartrecruiters/postings?limit=1");
        // The probe company lists one or two openings, and some weeks none.
        if (Array.isArray(board?.content) && board.content.length === 0 && board.totalFound === 0) {
          return [{ name: "shape not checkable: the probe company has no open position today", ok: true, inconclusive: true }];
        }
        return [
          {
            name: "still returns content[] with name and releasedDate",
            ok: Boolean(board?.content?.[0]?.name && board.content[0].releasedDate),
            detail: "if this drifts, every company on SmartRecruiters reads as not hiring",
          },
        ];
      },
    },
  ];
}

if (suite === "offline") await offline();
else if (suite === "network") await network();
else {
  console.error(`eval: unknown suite "${suite}" — expected offline or network`);
  process.exit(2);
}

console.log(`\neval: ${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
