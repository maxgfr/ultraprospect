// `resolve` refuses to run without search results, because a sweep nobody
// searched reads as a town with no websites. It refused just as firmly when
// every selected company already HAD a site on record: 88 Hamburg firms, 88
// declared sites, nothing to search for, and `enrich` closed until it had run.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { emptyManifest } from "../src/run.js";
import type { Place } from "../src/types.js";

const place = (n: number, name: string, url?: string): Place => ({
  id: `osm:n${n}`,
  name,
  sources: ["osm"],
  osm: { id: `n${n}`, osmType: "node", osmId: n, name, lat: 53.55, lon: 10, tags: {} },
  address: {},
  ...(url ? { website: { url, confidence: "declared" as const, evidence: ["osm"] } } : {}),
  contacts: { emails: [], phones: [], socials: [], people: [] },
  jobs: [],
  pages: [],
});

function run(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "ultraprospect-resolve-")), "runs", "hamburg");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(emptyManifest("Hamburg")));
  writeFileSync(join(dir, "places.json"), JSON.stringify([place(1, "Holzhandel Muster", "https://holz.example/"), place(2, "Spedition Muster")]));
  return dir;
}

let said = "";
beforeEach(() => {
  said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    said += String(chunk);
    return true;
  });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolve without search results", () => {
  it("checks the sites on record when every selected place has one", async () => {
    const dir = run();
    // The suite forbids the network, so the site is asked for and not reached.
    // What matters is that it was tried instead of refused.
    await expect(main(["resolve", "--run", dir, "--only", "osm:n1"])).resolves.toBeDefined();
    expect(said).toContain("1/1 — Holzhandel Muster");
    const [first] = JSON.parse(readFileSync(join(dir, "places.json"), "utf8")) as Place[];
    expect(first?.website?.confidence).not.toBe("corroborated");
  });

  it("still refuses when a selected place has none, and says how many", async () => {
    await expect(main(["resolve", "--run", run()])).rejects.toMatchObject({ exitCode: 2 });
    expect(said).toContain("1 of 2 place(s) have no website on record");
    expect(said).toContain("--only");
  });
});
