// A page ABOUT a company is not the company's site.
//
// On a live Hamburg run, City BKK was filed under its entry on
// krankenkasseninfo.de as its own corroborated site: the entry carries the
// name, as every directory entry does, and that directory was on no list.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Place } from "../src/types.js";

const requested: string[] = [];
/** URL -> page text. Anything else answers 404. */
let web: Record<string, string> = {};
let disallowed: string[] = [];

vi.mock("../src/engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/engine.js")>();
  const answer = async (url: string) => {
    requested.push(url);
    const text = web[url];
    if (text === undefined) return { status: 404, text: "", html: "", finalUrl: url };
    return { status: 200, text: `${text} `.repeat(12), html: "", finalUrl: url };
  };
  return {
    ...real,
    fetchRobots: async () => (disallowed.length ? { disallowed } : undefined),
    isAllowed: (robots: { disallowed: string[] }, url: string) => !robots.disallowed.includes(new URL(url).pathname),
    fetchAndExtract: answer,
    cachedFetchAndExtract: answer,
    isNoWrite: () => true,
    writeArtifact: () => {},
  };
});

const { runResolve } = await import("../src/resolve.js");
const { newPageStore } = await import("../src/pages.js");

const ENTRY = "https://insurers.example/kassen/muster-kasse/hamburg";
const HOME = "https://insurers.example/";

function company(): Place {
  return {
    id: "osm:n1",
    name: "Muster Kasse",
    sources: ["osm"],
    osm: { id: "n1", osmType: "node", osmId: 1, name: "Muster Kasse", lat: 53.5, lon: 10, tags: {} },
    address: { libelleVoie: "Nagelsweg", codePostal: "20097", commune: "Hamburg" },
    contacts: { emails: [], phones: [], socials: [], people: [] },
    jobs: [],
    pages: [],
  } as Place;
}

const resolve = (p: Place, url = ENTRY) =>
  runResolve("/run", [p], newPageStore(), { countryCode: "de", town: "Hamburg", webResults: [{ placeId: p.id, url }] });

beforeEach(() => {
  requested.length = 0;
  web = {};
  disallowed = [];
});

describe("an entry about the company on somebody else's site", () => {
  it("is not the company's site when the home page does not name it", async () => {
    web = { [ENTRY]: "Muster Kasse, Nagelsweg, 20097 Hamburg", [HOME]: "Compare every insurer in Germany" };
    const p = company();
    const outcome = await resolve(p);
    expect(p.website?.confidence).toBe("unverified");
    expect(p.website?.evidence.join(" ")).toMatch(/directory/);
    expect(p.webPresence).toBe("none");
    expect(outcome.corroborated).toBe(0);
  });

  it("is kept when the home page names the company too, and cites both pages", async () => {
    web = { [ENTRY]: "Muster Kasse in Hamburg", [HOME]: "Our group: Muster Kasse and two others" };
    const p = company();
    await resolve(p);
    expect(p.website?.confidence).toBe("corroborated");
    expect(p.website?.evidence.filter((e) => /^P\d+$/.test(e))).toHaveLength(2);
  });

  it("does not read a home page that robots.txt closes", async () => {
    web = { [ENTRY]: "Muster Kasse in Hamburg", [HOME]: "Muster Kasse" };
    disallowed = ["/"];
    const p = company();
    await resolve(p);
    expect(requested).not.toContain(HOME);
    expect(p.website?.confidence).toBe("unverified");
  });

  it("costs no request when the domain carries the name", async () => {
    const own = "https://muster-kasse.example/standorte/muster-kasse";
    web = { [own]: "Muster Kasse in Hamburg" };
    const p = company();
    await resolve(p, own);
    expect(p.website?.confidence).toBe("corroborated");
    expect(requested).toEqual([own]);
  });

  it("costs no request when the path does not name the company", async () => {
    const short = "https://mk.example/start";
    web = { [short]: "Muster Kasse in Hamburg" };
    const p = company();
    await resolve(p, short);
    expect(p.website?.confidence).toBe("corroborated");
    expect(requested).toEqual([short]);
  });

  it("leaves a page the company declared itself alone", async () => {
    web = { [ENTRY]: "Muster Kasse in Hamburg", [HOME]: "Compare every insurer" };
    const p = company();
    p.website = { url: ENTRY, confidence: "declared", evidence: ["osm"] };
    await resolve(p);
    expect(p.website?.confidence).toBe("corroborated");
    expect(requested).not.toContain(HOME);
  });
});
