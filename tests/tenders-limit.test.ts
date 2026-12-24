// What a source holds past --limit is never dropped in silence: the lane says it is partial.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const asked: string[] = [];
let answer: (url: string, body: any) => unknown = () => ({});

vi.mock("../src/engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/engine.js")>()),
  awaitHostSlot: async () => {},
  httpJson: async (_method: string, url: string, body: unknown) => {
    asked.push(url);
    const data = answer(url, body);
    return data === undefined ? { ok: false, status: 502, error: "HTTP 502" } : { ok: true, status: 200, data };
  },
}));

const { brPncp, coSecop, uaProzorro, usSam, usUsaspending, wwWorldBank } = await import("../src/tenders/world-sources.js");
const { gbFts } = await import("../src/tenders/ocds-sources.js");

const fx = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", "tenders", name), "utf8"));
const all = { countries: [], cpv: [], keywords: [] };
const three = <T>(make: (i: number) => T): T[] => [0, 1, 2].map(make);

afterEach(() => {
  asked.length = 0;
  vi.unstubAllEnvs();
});

describe("a source whose last page holds more than --limit", () => {
  it.each([
    ["us-sam", usSam, "call", () => ({ totalRecords: 3, opportunitiesData: three((i) => ({ noticeId: `n${i}`, title: "Road" })) })],
    [
      "us-usaspending",
      usUsaspending,
      "award",
      () => ({ results: three((i) => ({ "Award ID": `a${i}`, "Recipient Name": "Acme" })), page_metadata: { hasNext: false } }),
    ],
    ["br-pncp", brPncp, "call", () => ({ totalPaginas: 1, data: three((i) => ({ numeroControlePNCP: `1-1-${i}/2026`, objetoCompra: "Obra" })) })],
    ["co-secop", coSecop, "call", () => three((i) => ({ id_del_proceso: `p${i}`, nombre_del_procedimiento: "Aseo" }))],
    ["ww-worldbank", wwWorldBank, "call", () => ({ total: 3, procnotices: three((i) => ({ id: `w${i}`, notice_type: "Invitation for Bids" })) })],
    ["gb-fts", gbFts, "call", () => ({ releases: three((i) => ({ ...fx("fts.json").releases[0], id: `r${i}`, ocid: `ocds-${i}` })) })],
  ] as const)("says the lane is partial: %s", async (_id, source, kind, page) => {
    vi.stubEnv("ULTRAPROSPECT_SAM_API_KEY", "k");
    answer = page;
    const out = await source.search({ ...all, kinds: [kind], limit: 2 });
    expect(out.tenders).toHaveLength(2);
    expect(out.truncated).toBe(true);
    expect(out.reason).toMatch(/3 matched; kept --limit 2/);
  });

  it("says so when the limit left no room to ask for the next country", async () => {
    answer = () => ({ total: 2, procnotices: [0, 1].map((i) => ({ id: `w${i}`, notice_type: "Invitation for Bids" })) });
    const out = await wwWorldBank.search({ ...all, countries: ["ke", "tz"], kinds: ["call"], limit: 2 });
    expect(asked).toHaveLength(1);
    expect(out.truncated).toBe(true);
  });
});

describe("a source that reads several keywords as all of them", () => {
  it.each([
    ["us-sam", usSam, "title", (word: string) => ({ totalRecords: 1, opportunitiesData: [{ noticeId: word, title: word }] })],
    ["co-secop", coSecop, "$q", (word: string) => [{ id_del_proceso: word, nombre_del_procedimiento: word }]],
    [
      "ww-worldbank",
      wwWorldBank,
      "qterm",
      (word: string) => ({ total: 1, procnotices: [{ id: word, notice_type: "Invitation for Bids", bid_description: word }] }),
    ],
  ] as const)("is asked for each of them: %s", async (_id, source, param, page) => {
    vi.stubEnv("ULTRAPROSPECT_SAM_API_KEY", "k");
    answer = (url) => page(new URL(url).searchParams.get(param) ?? "");
    const out = await source.search({ ...all, keywords: ["software", "aseo"], kinds: ["call"], limit: 10 });
    expect(out.tenders.map((t) => t.noticeId)).toEqual(["software", "aseo"]);
    expect(out.truncated).toBe(false);
  });
});

describe("Prozorro, whose tenders are opened one by one", () => {
  it("says the lane is partial when one of them could not be opened", async () => {
    answer = (url) => {
      if (url.includes("?")) return { data: url.includes("offset") ? [] : [{ id: "a" }, { id: "b" }], next_page: { uri: `${url}&offset=1` } };
      return url.endsWith("/a") ? { data: { tenderID: "UA-1", title: "Road", status: "active.tendering" } } : undefined;
    };
    const out = await uaProzorro.search({ ...all, kinds: ["call"], limit: 5 });
    expect(out.tenders).toHaveLength(1);
    expect(out.truncated).toBe(true);
    expect(out.reason).toBe("1 listed tender(s) could not be opened");
  });
});
