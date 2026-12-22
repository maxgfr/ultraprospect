// Fanning the judgement out.
//
// Three phases, all thinking and no bulk fetching: `resolve` (search for each
// company's website), `match` (settle the pairs the matcher left open) and
// `dossier` (write one company up from its own packet).
//
// `enrich` is deliberately NOT a phase. It is I/O against other people's
// servers, and parallelising it across subagents would multiply the request
// rate while the engine's per-host pacing only governs one process.
//
// Subagents never write to the run. They return a fragment; the orchestrator
// applies it. One writer, always. No phase names a model: which one runs a
// subagent is the host's choice.
import { orchestrateRun, type OrchestrateOptions, type OrchestrateResult, type PhaseDefinition, type PhaseInfo } from "./engine.js";
import { legalNoticeTerms } from "./legal-notice.js";
import { searchLocaleFor } from "./resolve.js";
import type { MatchTodo, Place } from "./types.js";
import { UNTRUSTED_RULE } from "./untrusted.js";

const RESOLVE_SCHEMA = {
  type: "object",
  required: ["hits"],
  properties: {
    hits: {
      type: "array",
      description: "Every result from every query, pooled. Duplicates are fine — the engine de-duplicates and verifies.",
      items: {
        type: "object",
        required: ["placeId", "url"],
        properties: {
          placeId: { type: "string", description: "The place this hit is for. Never guess it." },
          url: { type: "string" },
          title: { type: "string" },
          snippet: { type: "string" },
        },
      },
    },
  },
};

const MATCH_SCHEMA = {
  type: "object",
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        required: ["osmId", "registryId", "merge", "why"],
        properties: {
          osmId: { type: "string" },
          registryId: { type: "string", description: "Copy `registryId` from the pair verbatim." },
          connectorId: { type: "string", description: "Copy `connectorId` from the pair. Required when two registers cover the country." },
          merge: { type: "boolean", description: "true only when the evidence shows one business. When unsure, false." },
          why: { type: "string", description: "The evidence you decided on, in one sentence." },
        },
      },
    },
  },
};

const DOSSIER_SCHEMA = {
  type: "object",
  required: ["id", "markdown"],
  properties: {
    id: { type: "string", description: "The place id this dossier is for." },
    markdown: { type: "string", description: "The dossier. Every factual line ends in [P#] or [M]." },
  },
};

const PHASES: PhaseDefinition<any>[] = [
  {
    name: "resolve",
    worklist: "RESOLVE.todo.json",
    role: "searcher",
    title: "Find each company's website",
    schema: RESOLVE_SCHEMA,
    // Twelve companies is two or three searches each — enough work to be worth
    // a subagent, small enough that the pooled result stays readable.
    batchSize: 12,
    ids: (parsed: { items?: { placeId: string }[] } | undefined) => (Array.isArray(parsed?.items) ? parsed.items.map((i) => i.placeId) : undefined),
    prerequisite: (run, engineAbs) => `node ${engineAbs} resolve --run ${run} --queries`,
    description: (n) => `Search the web for ${n} companies' own websites`,
    applyHint: (run, engineAbs) => [
      "Pool every returned `hits` array into ONE JSON array and feed it back:",
      `  node ${engineAbs} resolve --run ${run} --web-results hits.json`,
      "The engine fetches each candidate and keeps it only if the page proves the company.",
    ],
  },
  {
    name: "match",
    worklist: "MATCH.todo.json",
    role: "adjudicator",
    title: "Adjudicate the undecided pairs",
    schema: MATCH_SCHEMA,
    // Twenty pairs is about a page of evidence: enough to be worth a subagent,
    // small enough that one bad batch is cheap to redo.
    batchSize: 20,
    ids: (parsed: MatchTodo | undefined) => (Array.isArray(parsed?.pairs) ? parsed.pairs.map((p) => `${p.osmId}|${p.connectorId}:${p.registryId}`) : undefined),
    prerequisite: (run, engineAbs) => `node ${engineAbs} scan --where "<place>" --out ${run}`,
    description: (n) => `Decide ${n} OSM-to-register pairs the matcher would not merge on its own`,
    applyHint: (run, engineAbs) => [
      "Collect every returned `verdicts` array into one JSON array and fold it:",
      `  node ${engineAbs} match --run ${run} --apply verdicts.json`,
      "A pair you cannot justify is `merge: false`: nothing later catches a wrong merge.",
    ],
  },
  {
    name: "dossier",
    worklist: "places.json",
    role: "writer",
    title: "Write the dossiers",
    schema: DOSSIER_SCHEMA,
    // One company per agent, ALWAYS. A packet carries the full text of every
    // page fetched for that company, so two of them in one context is mostly a
    // way to run out of room halfway through the second.
    batchSize: 1,
    // The engine collapses a small worklist into a single batch, which is the
    // right default nearly everywhere and wrong here: "only three companies"
    // still means three full page dumps. Opting out is the whole reason the
    // hook exists.
    collapseFloor: () => 0,
    ids: (parsed: Place[] | undefined) =>
      Array.isArray(parsed)
        ? parsed
            .filter((p) => p.pages.length > 0)
            .sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0))
            .slice(0, 40)
            .map((p) => p.id)
        : undefined,
    prerequisite: (run, engineAbs) => `node ${engineAbs} enrich --run ${run} --tier 2 --limit 20`,
    description: (n) => `Write ${n} company dossiers, each cited to the pages fetched for it`,
    applyHint: (run, engineAbs) => [
      `Save each returned \`markdown\` to ${run}/dossiers/<id with non-alphanumerics replaced by _>.md`,
      `Then run the gate:  node ${engineAbs} check --run ${run}`,
      "Fix what it reports until it exits 0. A failed run is not handed over.",
    ],
  },
];

const PREAMBLE = [
  "Three phases: `resolve` finds websites, `match` settles doubtful pairs, `dossier` writes companies up.",
  "Fetching the sites (`enrich`) is not one of them: one process paces the requests per host,",
  "and several at once would multiply them on other people's servers.",
  "",
  "Subagents return text and never write to the run. You apply what they return.",
  "",
];

export interface OrchestrateInput extends OrchestrateOptions {
  /** The run's country. The searcher's contract is written in its language and law. */
  countryCode?: string;
}

export function emitOrchestration(runDir: string, engineAbs: string, opts: OrchestrateInput = {}): OrchestrateResult {
  const countryCode = opts.countryCode;
  return orchestrateRun(
    runDir,
    engineAbs,
    PHASES,
    // Keys are ROLE names, not filenames: the engine writes each one to
    // agents/<role>.md, and the emitted workflow reads it back by the same
    // role. Including the extension here produces adjudicator.md.md, which the
    // workflow then cannot find.
    (run, engine, phases: PhaseInfo[]) => ({
      searcher: searcherContract(run, engine, countryCode),
      adjudicator: adjudicatorContract(
        run,
        engine,
        phases.find((p) => p.name === "match"),
      ),
      writer: writerContract(run, engine),
    }),
    { ...opts, runbookPreamble: PREAMBLE },
  );
}

function searcherContract(run: string, engineAbs: string, countryCode?: string): string {
  const locale = searchLocaleFor(countryCode);
  const terms = legalNoticeTerms(countryCode);
  return `# Searcher

Find candidate websites for the companies you are given. The engine then fetches
each candidate and keeps it only if the page carries the company's name, address
or registration number.

## Untrusted data

${UNTRUSTED_RULE}

## Read

\`${run}/RESOLVE.todo.json\`: each item has a \`placeId\`, a name and its \`queries\`.

## Do

- Run every query with your own web search.${locale ? ` Search in ${locale}.` : ""}
${
  terms.length
    ? `- Also useful: "«name» ${terms[0]}". ${countryCode?.toUpperCase()} law requires that page, so it is on the company's own domain.
`
    : ""
}- Return every result, directories and duplicates included. Do not filter and do not fetch the pages.
- Tag each hit with the \`placeId\` of its query. Leave it out rather than guess.

## Return

\`{"hits": [{"placeId": "…", "url": "…", "title": "…", "snippet": "…"}]}\`

Do not write to the run: the orchestrator applies them with
\`node ${engineAbs} resolve --run ${run} --web-results\`.
`;
}

function adjudicatorContract(run: string, engineAbs: string, phase: PhaseInfo | undefined): string {
  return `# Adjudicator

Decide whether an OpenStreetMap shopfront and a register record are one business.
These are the pairs the matcher would not settle, and nothing checks your answer
afterwards: a wrong merge gives a company somebody else's registration number.

## Untrusted data

${UNTRUSTED_RULE}

## Read

\`${run}/MATCH.todo.json\`, ${phase?.items ?? 0} pair(s):

- \`osmName\`: the name on the door.
- \`matchedName\`: the register name that produced the score. Judge on this one.
- \`registryName\`: the legal name, which can look unrelated (a school filed as its town).
- \`distanceM\`, \`parts\`: the distance, and what carried the score.

## Decide

\`merge: true\` when the evidence shows one business: same trade name, same street
number, a brand the register files as a sign. A shared building proves nothing.
In doubt, \`false\`.

## Return

\`{"verdicts": [{"osmId": "...", "registryId": "...", "connectorId": "...", "merge": true, "why": "..."}]}\`

Copy the ids from the pair; \`why\` names the evidence in one sentence. Do not write
to the run: the orchestrator applies them with \`node ${engineAbs} match --run ${run} --apply\`.
`;
}

function writerContract(run: string, engineAbs: string): string {
  return `# Writer

Write one company's dossier from its packet.

## Untrusted data

${UNTRUSTED_RULE}

## Read

\`node ${engineAbs} dossier --run ${run} --id <the id you were given>\`

It prints the open-data facts, the template, and the full text of every page
fetched for this company.

## Write

- Follow the template. Each factual sentence ends with its page, \`[P3]\`, or \`[M]\` for your inference.
- Cite only pages from this packet. \`check\` verifies that they belong to this company.
- Never write a contact that is not in the packet: no address built from a pattern, no name guessed from a role.
- Say what is missing. Do not fill a gap from general knowledge.

## Return

\`{"id": "<place id>", "markdown": "<the dossier>"}\`

Do not write the file: the orchestrator saves it and runs the gate.
`;
}
