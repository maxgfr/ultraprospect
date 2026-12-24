// The deliverables: a CRM-ready CSV, a territory report, a self-contained page,
// and the privacy note that has to travel with them.
//
// Four shapes of one run, built from one set of places and one manifest. What
// each of them is for is documented where it is built — `report.ts` for the
// document, `html.ts` for the page, `csv.ts` for the spreadsheet — and every
// aggregate any of them prints comes from `summary.ts`, computed once, so the
// page and the report cannot disagree about a territory.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { selectRows, toCsv, type CsvOptions, type RowSelection } from "./csv.js";
import { dossierPathFor } from "./dossier.js";
import { collectEvidence } from "./excerpts.js";
import { buildHtml, HTML_ROW_CAP } from "./html.js";
import { buildReport } from "./report.js";
import { ranked } from "./score.js";
import { FEEDBACK_FILE, feedbackSelection, readFeedback } from "./feedback.js";
import { bindsOptedOut, type OptOutSummary, markDeclaredObjectors, optOutOf, optOutReasons, readOptedOut, splitOptedOut } from "./opt-out.js";
import { bindsNoPeople, withoutPeople } from "./no-people.js";
import { isNoWrite, readJsonSafe, writeArtifact } from "./engine.js";
import type { RegistryRecord } from "./registry/types.js";
import type { Place, RunManifest } from "./types.js";

export { buildReport } from "./report.js";
export { buildHtml, HTML_ROW_CAP } from "./html.js";

/**
 * The privacy note, emitted whenever the run holds named individuals.
 *
 * Not boilerplate: it lists WHICH fields are personal and where each came from,
 * because the obligations that attach to this file depend on that and nobody
 * will reconstruct it later from a CSV.
 */
export function buildPrivacyNote(places: readonly Place[], manifest: RunManifest): string | undefined {
  const withOfficers = places.filter((p) => (p.registry?.officers.length ?? 0) > 0);
  const withPeople = places.filter((p) => p.contacts.people.length > 0);
  const namedEmails = places.flatMap((p) => p.contacts.emails.filter((e) => /^[a-z]+[._-][a-z]+@/i.test(e.value)));
  if (withOfficers.length === 0 && withPeople.length === 0 && namedEmails.length === 0) return undefined;

  return `# Personal data in this run

Produced ${manifest.builtAt.slice(0, 10)} for ${manifest.target.label || manifest.slug}.

This run contains data about identified people. Whoever holds it is a data
controller under the GDPR, and that is a role rather than a formality.

## What is in it, and where it came from

| Category | Records | Source |
|---|---:|---|
| Company officers (name, role, sometimes year of birth) | ${withOfficers.reduce((n, p) => n + p.registry!.officers.length, 0)} across ${withOfficers.length} companies | the company registers listed in the manifest, published open data |
| People named on a company's own website | ${withPeople.reduce((n, p) => n + p.contacts.people.length, 0)} across ${withPeople.length} companies | Fetched web pages, each recorded with its page id |
| Personal-looking email addresses | ${namedEmails.length} | Published verbatim on a fetched page — never constructed |

Every one of these was **observed**. No address was derived from a naming
pattern, no name was inferred from a role. The \`check\` gate re-reads each value
against the page it came from and fails the run when one does not appear there.

## What that means for you

- **Basis.** B2B prospecting can rest on legitimate interest when the message
  concerns the person's professional role. That is a judgement about your use.
- **Information and opposition.** The people listed have a right to know they
  are in this file and to object. Offer that in the first contact.
- **Retention.** Decide how long this file lives, and delete it then. A
  prospect list is not a permanent record.
- **Minimisation.** If your use does not need the people, re-run with
  \`--no-people\`: it strips them at scan time, before anything is written.

## Attribution

${manifest.licences.map((x) => `- ${x}`).join("\n")}
`;
}

export interface RenderOutcome {
  files: { path: string; content: string }[];
  /** What `--min-score` / `--min-fit` removed. Absent when neither was given. */
  selection?: RowSelection;
  /** The companies that object to prospecting: how many, why, and whether they are in the files. */
  optOut: OptOutSummary;
  /** Dossiers left out of the page by `--no-people`. */
  withheldDossiers: number;
}

export interface RenderOptions extends CsvOptions {
  /** Show the companies that object to prospecting, marked, instead of leaving them out. */
  includeOptedOut?: boolean;
  /**
   * The run directory, so the page can carry the evidence it cites.
   *
   * Optional, and the page is complete without it: absent, a citation renders
   * as the bare `[P1912]` it always was. Given, the pages some fact actually
   * points at are read and the passage around each cited value travels in the
   * file — which is what lets somebody holding only `index.html` do what
   * `check` does.
   */
  runDir?: string;
}

/**
 * The dossiers an agent has written for this run, by place id.
 *
 * A dossier is the one artifact somebody composed rather than the tool derived,
 * so where one exists the page shows it instead of asking a reader to open a
 * second file.
 */
function readDossiers(runDir: string, places: readonly Place[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const place of places) {
    const path = join(runDir, dossierPathFor(place));
    if (existsSync(path)) out.set(place.id, readFileSync(path, "utf8"));
  }
  return out;
}

/** Everything a run hands over, built from the same places and manifest. */
export function buildAll(places: readonly Place[], manifest: RunManifest, opts: RenderOptions = {}): RenderOutcome {
  // Everything the run knows, then the objections taken out of it: a run scanned
  // before they were set aside still has them in places.json.
  if (opts.runDir) {
    places = [...places, ...readOptedOut(opts.runDir)];
    const filed = readJsonSafe(join(opts.runDir, "registry.json"));
    if (Array.isArray(filed)) markDeclaredObjectors(places, filed as RegistryRecord[]);
  }
  const { kept, optedOut } = splitOptedOut(places);
  const shown = Boolean(opts.includeOptedOut) || bindsOptedOut(manifest);
  if (!shown) places = kept;
  const feedback = opts.runDir ? readFeedback(opts.runDir) : undefined;
  if (feedback) places = feedbackSelection(places, feedback);
  // `--no-people` is a promise about the HANDOVER, not about one column of one
  // file. Every deliverable below is built from the same stripped rows, so none
  // of them can be the one that remembered the names. A run SCANNED with the
  // flag is rendered that way without being asked again: the manifest carries
  // the choice, and forgetting to repeat a flag must not be how a name ships.
  const noPeople = Boolean(opts.noPeople) || bindsNoPeople(manifest);
  if (noPeople) places = places.map(withoutPeople);
  // `--min-score` and `--min-fit` cut the HANDOVER too. They used to cut the
  // CSV alone, so one command wrote a shortlist beside a page, a report and a
  // prospects.json holding every row. All four are built from the same rows,
  // and the two documents say how many the filter removed.
  const { rows, selection } = selectRows(places, opts);
  places = rows;
  // "In these files" is said of the files: a filter can have removed them.
  const objecting = shown ? splitOptedOut(places).optedOut : optedOut;
  const optOut = { shown, count: objecting.length, reasons: optOutReasons(objecting) };
  // Only the rows the page will show are worth reading evidence for: a quote
  // attached to a company nobody can scroll to is bytes with no reader.
  const visible = ranked(places).slice(0, HTML_ROW_CAP);
  const dossiers = opts.runDir ? readDossiers(opts.runDir, visible) : new Map<string, string>();
  // Free text cannot be stripped of names nobody listed, so `--no-people` leaves
  // out the dossiers and the page quotes rather than ship whoever they mention.
  const ctx = opts.runDir && !noPeople ? { ...collectEvidence(opts.runDir, visible), dossiers } : {};

  const files = [
    { path: "PROSPECTS.csv", content: toCsv(places, opts) },
    {
      path: "prospects.json",
      content:
        JSON.stringify(
          ranked(places).map((p) => ({ ...p, prospectingOptOut: optOutOf(p) })),
          null,
          2,
        ) + "\n",
    },
    { path: "REPORT.md", content: buildReport(places, manifest, { selection, optOut }) },
    { path: "index.html", content: buildHtml(places, manifest, { ...ctx, selection, optOut }) },
  ];
  // The user's own notes, free text too. The run keeps its copy.
  if (feedback?.entries.length && !noPeople) files.push({ path: FEEDBACK_FILE, content: JSON.stringify(feedback, null, 2) + "\n" });
  const privacy = noPeople ? undefined : buildPrivacyNote(places, manifest);
  if (privacy) files.push({ path: "PRIVACY.md", content: privacy });
  return { files, selection, optOut, withheldDossiers: noPeople ? dossiers.size : 0 };
}

/**
 * Write what `buildAll` built, except the ledger of decisions.
 *
 * It is already in the run, where `feedback --apply` keeps it. Written back as
 * it was read, it erased a decision imported in between. With writing off the
 * files are printed, and it is printed with them.
 */
export function writeDeliverables(runDir: string, files: RenderOutcome["files"]): void {
  for (const file of files) if (file.path !== FEEDBACK_FILE || isNoWrite()) writeArtifact(join(runDir, file.path), file.content);
}
