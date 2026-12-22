// What a failed canary means. The cases are the failures the weekly run really
// had between 2026-11-09 and 2026-12-21, while it stayed green and commented the
// same issue seven times.
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain ESM shared with evals/run.mjs, no declaration file.
import { fold, judge, observeFetch, PATIENCE } from "../evals/canary.mjs";

const failed = { name: "still answers", ok: false };
const passed = { name: "still answers", ok: true };
const result = (id: string, verdict: string) => ({
  id,
  verdict,
  failed: verdict === "ok" ? [] : ["still answers"],
  ...(/re/.test(verdict) ? { why: "host: HTTP 503" } : {}),
});

describe("judge", () => {
  it("calls it drift when every request was answered", () => {
    // 2026-11-30: Companies House answered 404 on all three snapshot URLs.
    expect(
      judge(
        [failed],
        [
          { host: "h", status: 404 },
          { host: "h", status: 200 },
        ],
      ).verdict,
    ).toBe("drift");
  });

  it("does not call an outage drift", () => {
    // 2026-12-07 and 2026-12-15: connect timeouts on PNCP and oeffentlichevergabe.de.
    expect(judge([failed], [{ host: "pncp.gov.br", error: "UND_ERR_CONNECT_TIMEOUT" }])).toMatchObject({
      verdict: "unreachable",
      why: "pncp.gov.br: UND_ERR_CONNECT_TIMEOUT",
    });
    for (const status of [429, 500, 503]) expect(judge([failed], [{ host: "h", status }]).verdict).toBe("unreachable");
  });

  it("tells a refusal from an outage, and from a check whose own answer was definitive", () => {
    expect(judge([failed], [{ host: "h", status: 403 }]).verdict).toBe("refused");
    expect(
      judge(
        [{ ...failed, answered: true }],
        [
          { host: "a", status: 504 },
          { host: "b", status: 403 },
        ],
      ).verdict,
    ).toBe("drift");
  });

  it("is not moved by an outage no check failed on, nor by an absent key", () => {
    expect(judge([passed], [{ host: "h", status: 503 }]).verdict).toBe("ok");
    expect(judge([{ name: "no key", ok: true, inconclusive: true }], []).verdict).toBe("inconclusive");
  });
});

describe("fold", () => {
  it("is red at once on drift, and names it", () => {
    const state = fold(undefined, [result("gb", "drift"), result("fr", "ok")]);
    expect(state).toMatchObject({ red: true, settled: false, findings: ["gb: still answers"] });
  });

  it("stays green through an outage, until it has lasted", () => {
    let state: any;
    for (let run = 1; run < PATIENCE.unreachable; run++) {
      state = fold(state, [result("br", "unreachable")]);
      expect(state.red, `run ${run}`).toBe(false);
    }
    state = fold(state, [result("br", "unreachable")]);
    expect(state.red).toBe(true);
    expect(state.findings[0]).toContain("4 runs in a row");
  });

  it("starts the count again once the source answers", () => {
    let state = fold(undefined, [result("br", "unreachable")]);
    state = fold(state, [result("br", "ok")]);
    expect(state.sources.br).toEqual({ missed: 0, open: false });
  });

  it("does not settle while a source that drifted is merely silent", () => {
    const drifted = fold(undefined, [result("gb", "drift")]);
    const silent = fold(drifted, [result("gb", "unreachable")]);
    expect(silent).toMatchObject({ red: false, settled: false });
    expect(fold(silent, [result("gb", "ok")])).toMatchObject({ red: false, settled: true });
  });

  it("with no history, settles only when everything answered", () => {
    expect(fold(undefined, [result("fr", "ok")]).settled).toBe(true);
    expect(fold(undefined, [result("fr", "ok"), result("br", "unreachable")]).settled).toBe(false);
  });
});

describe("observeFetch", () => {
  it("keeps the last outcome of a request, so a retried 503 is an answer", async () => {
    const answers = [503, 200];
    const seen = observeFetch(async () => new Response("", { status: answers.shift()! }));
    await seen.fetch("https://a.example/x");
    await seen.fetch("https://a.example/x");
    expect(seen.outcomes()).toEqual([{ host: "a.example", status: 200 }]);
  });

  it("records why a request failed, and still throws", async () => {
    const seen = observeFetch(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    });
    await expect(seen.fetch("https://a.example/x")).rejects.toThrow("fetch failed");
    expect(seen.outcomes()).toEqual([{ host: "a.example", error: "ECONNREFUSED" }]);
  });
});
