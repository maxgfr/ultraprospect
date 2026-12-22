# Territory: targeting, registers, matching

Read this when you choose filters, ingest a register, read the coverage, settle pairs, or when a run looks wrong.

## Which filter reaches what

| Filter | OpenStreetMap | Register |
|---|---|---|
| `--category` with OSM terms (`amenity=cafe`, `shop`) and register terms (`naf=56.30Z`, `sic-uk=56302`, `nace=I`) | yes | yes |
| `--osm-groups` | yes | no |
| `--section`, `--activity`, `--legal-form`, `--exclude-legal-form`, `--min-employees`, `--size-band` | no | yes |

- A place's `category` in `places.json` can be passed back to `--category` unchanged.
- A `--category` list that narrows only one lane is refused where the register can be swept. Add a term for the other lane, or say it is deliberate with `--category-lane osm|registry`.
- The register combines a section and an activity code with AND, so `nace=I,naf=10.71C` is refused: it would return nothing.
- `manifest.filters.narrowedLanes` tells when only one lane was narrowed. Do not present such a run as one trade.
- OpenStreetMap often tags an office only `office=company`: a software firm is not ruled out by its tag or its name. Look before you drop it, and say how many you dropped unread.
- In France `--exclude-legal-form 9110` drops condominium syndicates, `9220` associations. The UK and Estonian registers refuse size filters; Estonia's has no activity code either.
- French filters match the whole company, not the branch: `--section J` can return a phone shop owned by a telecom company. The row shows both codes.

## What each register can do

| Country | Territory list | One company at a time |
|---|---|---|
| France | by commune or radius, live, no key | name, SIREN, SIRET, VAT |
| United Kingdom | by post town, after `ingest --country gb` (monthly file) | name, number |
| Estonia | by administrative unit, after `ingest --country ee` (daily file) | name, code, VAT |
| Germany | no | after `ingest --country de`: name, HRB/HRA number, with the holder. **Data from 2017 to 2019**, so every record has `asOf` |
| Norway, Finland, Czechia | no | name, number |
| Poland | no | KRS number only |
| United States | no | listed companies only (SEC); no result says nothing |
| EU VAT (VIES) | no | says a VAT number is live. Germany and Spain never name the holder; small traders are often absent |
| Worldwide (GLEIF) | no | entities with an LEI: banks and groups, not the local shop |

- France: a query reports at most 10,000 results. The engine splits by activity to go past that. Beyond `--max-results` (default 3000) it takes a sample of each section: `sectionTotals` and `sectionReturned` show the loss. Name the trade to get all of it.
- UK: a registered office is often the accountant's address, so a company visible in the street can be missing from its town. UK records have no coordinates: `merged: 0` means matching could not run.
- Germany: the same HRB number exists at several courts. Give the court from the Impressum, or leave the number unattached.
- `ingest --list` shows what is cached and its size, `--check` whether a newer file exists, `--forget` deletes one.

## Objections to prospecting

Only the French register says anything. `prospectingOptOut` is `true` when the company registered an objection to commercial prospecting, or asked for partial publication (`prospectingOptOutBasis`), `false` when the register answers that it did not, and absent when nobody knows. The CSV writes `yes`, `no`, `unknown`.

- Set aside at `scan`, `match --apply` and `confirm`, in `OPTED_OUT.json`; count in `manifest.counts.optedOut`.
- A pair in `MATCH.todo.json` with `prospectingOptOut: true` names an objecting company: a merge takes the shopfront out too. Settle these pairs before anyone works from the list.
- The establishments of sole traders who had them withheld from publication are never listed, even with the flag. The notes count them. Their shopfront can still come from OpenStreetMap, as `unknown`.

## Matching

An OpenStreetMap tag that holds a SIRET or SIREN joins exactly. Otherwise the score rests on the name, the sign and the address; distance only confirms, and nothing matches beyond 150 m. From 0.72 the pair is merged, from 0.40 it goes to `MATCH.todo.json`, below it stays two companies.

- `matchedName` is the register name that scored, often a sign. `registryName` is the legal name, and can look unrelated: a school is filed as its town.
- A shared address is weak evidence: a bank branch and an audit firm share a building.
- Answered pairs leave the file. A verdict on a pair the run does not have exits 1: the file is from another run.

## Confirm

It reads the registration number on the site's legal notice, then asks the register. Without pages it refuses. By name alone, it attaches only a confident match in the same town. The counts differ in meaning: *not found* is the register's answer, *not asked* means no register replied. A number whose holder is not named is not an identity.

## When a run looks wrong

| Symptom | Cause |
|---|---|
| Few OpenStreetMap places, lane truncated | The public Overpass servers were busy. `doctor`, then run again later |
| Register lane `not swept` | No open list exists for that country, or `ingest` is needed. The `reason` says which |
| Many tiny or dormant companies | `--min-employees`, or a `--category` |
| Schools, banks, charging points | `--category` instead of `--osm-groups amenity` |
| Two companies in one place | A wrong merge. Look at `matchConfidence` and the raw lanes |

`scan --record <dir>` saves a sweep and `scan --fixture <dir>` replays it offline, with the coverage it had when it was recorded.
