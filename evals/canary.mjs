// What a failed canary means, decided from how the upstream answered.
//
// A canary asserts a response SHAPE. When the assertion fails there are three
// different reasons, and only the first is a defect somebody here can fix:
//
//   drift        it answered, twice, and the answer no longer has the shape
//   refused      401 or 403: the access policy changed, or this address is blocked
//   unreachable  no answer: a timeout, a refused connection, 408, 425, 429, 5xx
//
// Reporting all three as drift commented one issue seven weeks running, and one
// of those runs held a real drift: nobody could tell which. Reporting none of
// them kept that run green while the UK register had moved. So the last two are held back, not hidden: they are
// printed every time and turn red once they have lasted.

/** Consecutive runs a source may go without answering before it is a finding. The schedule is weekly. */
export const PATIENCE = { refused: 2, unreachable: 4 };

const NO_ANSWER = new Set([408, 425, 429]);

/** `refused`, `unreachable`, or undefined when the upstream really answered. */
export function outageOf(outcome) {
  if (outcome.error !== undefined) return "unreachable";
  if (outcome.status === 401 || outcome.status === 403) return "refused";
  if (outcome.status >= 500 || NO_ANSWER.has(outcome.status)) return "unreachable";
  return undefined;
}

/**
 * Wrap a `fetch` so the last outcome of every distinct request is kept.
 *
 * The last one, because clients retry: a 503 followed by a 200 is an answer.
 */
export function observeFetch(inner) {
  let seen = new Map();
  return {
    reset() {
      seen = new Map();
    },
    outcomes: () => [...seen.values()],
    async fetch(input, init) {
      const url = typeof input === "string" ? input : (input?.url ?? String(input));
      const key = `${init?.method ?? "GET"} ${url} ${typeof init?.body === "string" ? init.body : ""}`;
      try {
        const res = await inner(input, init);
        seen.set(key, { host: hostOf(url), status: res.status });
        return res;
      } catch (error) {
        seen.set(key, { host: hostOf(url), error: error?.cause?.code ?? error?.name ?? "error" });
        throw error;
      }
    },
  };
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One source, one verdict: `ok`, `inconclusive`, `drift`, `refused` or `unreachable`. */
export function judge(checks, outcomes) {
  const failed = checks.filter((c) => !c.ok && !c.inconclusive);
  if (failed.length === 0) {
    // Nothing was asserted: a missing key says nothing about the upstream.
    const verdict = checks.some((c) => !c.inconclusive) ? "ok" : "inconclusive";
    return { verdict, failed: [] };
  }
  const names = failed.map((c) => (c.detail ? `${c.name} — ${c.detail}` : c.name));
  const down = outcomes.map((o) => ({ ...o, outage: outageOf(o) })).filter((o) => o.outage);
  // `answered` is a check saying its own answer was definitive, whatever else failed.
  if (down.length === 0 || failed.some((c) => c.answered)) return { verdict: "drift", failed: names };
  const verdict = down.some((o) => o.outage === "unreachable") ? "unreachable" : "refused";
  const why = [...new Set(down.map((o) => `${o.host}: ${o.error ?? `HTTP ${o.status}`}`))].join(", ");
  return { verdict, failed: names, why };
}

/**
 * Fold this run into what the previous ones left.
 *
 * `red`      there is something to go and look at.
 * `settled`  every source once reported has since answered correctly, so the
 *            tracking issue may close. A source that drifted last week and is
 *            down this week has not been seen to recover.
 */
export function fold(previous, results) {
  const before = previous?.sources ?? {};
  const sources = {};
  const findings = [];
  let silent = false;
  for (const { id, verdict, failed, why } of results) {
    const prior = before[id] ?? { missed: 0, open: false };
    if (verdict === "ok") {
      sources[id] = { missed: 0, open: false };
    } else if (verdict === "inconclusive") {
      sources[id] = prior;
    } else if (verdict === "drift") {
      sources[id] = { missed: 0, open: true };
      findings.push(...failed.map((name) => `${id}: ${name}`));
    } else {
      silent = true;
      const missed = prior.missed + 1;
      const lasted = missed >= PATIENCE[verdict];
      sources[id] = { missed, open: prior.open || lasted };
      if (lasted) findings.push(`${id}: ${verdict} for ${missed} runs in a row (${why}) — moved, closed, or blocking this address`);
    }
  }
  const open = Object.values(sources).some((s) => s.open);
  // With no history, a silent source might be the very one the issue is about.
  return { version: 1, sources, findings, red: findings.length > 0, settled: !open && (previous !== undefined || !silent) };
}
