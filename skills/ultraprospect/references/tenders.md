# Public tenders: find, qualify, draft

`tenders` collects the notices of every source a country has and merges the copies. You judge which calls to answer and draft the answer. Claims about the buyer cite a page, claims about the bidder cite the profile.

## Rules, on top of those in SKILL.md

1. **Deadline.** Copy it exactly as published, hour and UTC offset included. No deadline in the record means "status unknown" until a page you cite gives one. It is never an estimate.
2. **Nothing about the bidder outside the profile.** No reference, certificate, turnover or headcount from memory or from habit. What the profile cannot meet is a **gap** in `COMPLIANCE.md`: a false declaration can exclude the bidder.
3. **Documents not read are not read.** Behind a registration wall, `tender` stops: registering is the user's act. The draft says in its first paragraph that it rests on the notice alone.
4. **Coverage.** The European source (TED) only has contracts above the EU thresholds. `manifest.gaps` names the countries seen only above them, not at all, or whose source was not asked for want of a key (`truncated` is then true, and a search that found nothing exits 1). Say so in the answer.
5. **Renewal dates** from `awards` are estimates. Keep the label "estimated from the notice's duration" on the same line.
6. **A draft is a draft.** The user signs and submits.

## The run

1. **Profile.** `tenders --template > profile.json`, filled from what the user said: offer, CPV prefixes, `keywords` per language, countries, `references` (`R1`…), `certifications` (`C1`…), staff, turnover. Leave out what you were not told. Use the words of each market: an English keyword on an Italian portal finds English pages.
2. **Search.** `tenders --profile profile.json --since 30d --out <dir>`, or `--country fr,be --cpv 72 --keywords …`. Read `truncated` and the `gap:` lines first.
3. **Countries with a gap.** `tenders --run <RUN> --queries` prints searches for the national portals. Run them with your own web search, tag each hit with its `country`, and give them back with `--web-results hits.json`. The engine keeps a page only if it is a call that matches the profile and is not past its deadline.
4. **Qualify.** `TENDERS.todo.json` lists the open calls, soonest deadline first, and look-alike `pairs`. Fold your answers with `tenders --run <RUN> --apply verdicts.json`:
   ```json
   [{"id": "eu-ted:746837-2026", "decision": "go", "fit": "strong", "why": "… [P2] [profile.offer]", "blockers": [], "cites": ["P2"]},
    {"pair": ["fr-boamp:26-1", "web:3f2a"], "same": true, "why": "same buyer, object and deadline"}]
   ```
   `decision`: `go`, `maybe`, `no-go`. `fit`: `strong`, `possible`, `weak`, `no`. When the summary is not enough, answer `maybe` and read the notice. A requirement you suspect but have not seen is a question in `blockers`, not a refusal.
5. **Read each go.** `tender --run <RUN> --id <id> --documents` stores the notice and its public documents as `[P#]`. When it stops at a wall, open the buyer's page yourself, without an account: the consultation rules (in France the *règlement de consultation*) are often free to read even when the full file is not, and they hold the conditions that decide a go.
6. **Draft.** `bid --run <RUN> --id <id>` prints the deadline, the profile, the administrative checklist, both templates and the pages. Write `RESPONSE.md` (one section per award criterion, in order) and `COMPLIANCE.md` where it says. The notice's own list of documents prevails over the checklist.
7. **Check and render.** `check --run <RUN>` until it exits 0, then `render --run <RUN>`: `TENDERS.csv`, `REPORT.md`, `index.html`.

`awards --country fr --cpv 72 --since 2y` shows who wins, who buys, at what price, and which contracts come back within `--horizon` months. It marks the winners that object to prospecting: do not propose to approach them. `watch --run <new> --since <old>` lists new calls and moved deadlines. `orchestrate` has the phases `web`, `qualify` and `bid`.

Citations: `[P#]` a page of this notice, `[R#]` and `[C#]` the profile's lists, `[profile.<field>]` any other field, `[M]` your reasoning.

## Sources

| Source | Covers |
|---|---|
| `eu-ted` | EU, EEA and candidate countries, above the thresholds |
| `fr-boamp` | France, all amounts |
| `de-oeffentlichevergabe` | Germany, all amounts |
| `gb-fts`, `gb-contracts-finder` | UK above the thresholds; England below |
| `us-sam`, `us-usaspending` | US federal calls (free key, `ULTRAPROSPECT_SAM_API_KEY`); awards only |
| `ca-canadabuys`, `br-pncp`, `ua-prozorro`, `co-secop` | Canada (federal), Brazil, Ukraine, Colombia |
| `au-austender` | Australia: signed contracts only, so use `awards` |
| `ww-worldbank` | projects the World Bank finances |
| `web` | what your searches found, confirmed on the page |

- **France:** a notice below the thresholds often has no CPV code, and a search by CPV alone drops it. Pass keywords too. A BOAMP hour marked `+00:00` is UTC on some notices and already Paris time on others, so read as UTC it can be an hour late: take the hour from the notice's own page. On many national awards the winner is only named in the notice's `description`.
- **Germany:** the daily export gives no submission deadline. The notice page or its TED copy may. A query reads at most 31 days.
- A CPV prefix includes everything under it. A very wide query is reported as truncated.

## What fails the check

| Rule | Meaning |
|---|---|
| `citation-unresolved`, `citation-foreign`, `page-missing` | a page that does not exist, belongs to another notice, or was deleted |
| `reference-unknown` | an `[R#]`, `[C#]` or `[profile.x]` the profile does not hold |
| `claim-uncited`, `bid-claim-unsourced` | a fact with no source, or a claim about the bidder without a profile id |
| `deadline-mismatch`, `deadline-passed` | a date or an hour that differs from the notice; a `go` on a closed call |
| `award-forecast-unlabelled` | a renewal date without "estimated" |
| `bid-orphan` | a draft for a notice that is not in the run |

The warnings `coverage-gap`, `deadline-unread` (a date in words, not compared), `documents-not-read`, `compliance-missing` and `run-truncated` go into your answer.
