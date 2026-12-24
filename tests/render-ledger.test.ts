// `render` beside a decision taken while it runs.
//
// It used to write FEEDBACK.json back as it had read it: an exclusion imported
// between the two was erased, and the next export listed the company again.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Place } from "../src/types.js";

let whileRendering: (() => void) | undefined;
vi.mock("../src/html.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/html.js")>();
  return {
    ...real,
    buildHtml: (...args: Parameters<typeof real.buildHtml>) => {
      whileRendering?.();
      return real.buildHtml(...args);
    },
  };
});

const { main } = await import("../src/cli.js");
const { createAdapter } = await import("../src/mcp/adapter.js");
const { feedbackSource, importFeedback } = await import("../src/feedback.js");
const { emptyManifest } = await import("../src/run.js");

const shop = (n: number): Place => ({
  id: `osm:n${n}`,
  name: `Shop ${n}`,
  sources: ["osm"],
  address: {},
  contacts: { emails: [], phones: [], socials: [], people: [] },
  jobs: [],
  pages: [],
});
const exclude = (place: Place) => ({
  schemaVersion: 1,
  entries: [
    { id: `no-${place.id}`, source: feedbackSource(place), kind: "exclude", reason: "Asked not to be called", by: "owner", at: "2026-12-01T00:00:00Z" },
  ],
});

beforeEach(() => {
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => {
  whileRendering = undefined;
  vi.restoreAllMocks();
});

it.each(["the command", "the MCP tool"])("keeps an exclusion imported while %s renders", async (via) => {
  const run = join(mkdtempSync(join(tmpdir(), "ultraprospect-ledger-")), "runs", "town");
  mkdirSync(run, { recursive: true });
  const places = [shop(1), shop(2)];
  writeFileSync(join(run, "manifest.json"), JSON.stringify(emptyManifest("Town")));
  writeFileSync(join(run, "places.json"), JSON.stringify(places));
  importFeedback(run, places, exclude(places[0]!));
  whileRendering = () => void importFeedback(run, places, exclude(places[1]!));

  if (via === "the command") expect(await main(["render", "--run", run])).toBe(0);
  else await createAdapter().callTool("ultraprospect_render", { run });

  const ledger = JSON.parse(readFileSync(join(run, "FEEDBACK.json"), "utf8")) as { entries: { id: string }[] };
  expect(ledger.entries.map((e) => e.id)).toEqual(["no-osm:n1", "no-osm:n2"]);
});
