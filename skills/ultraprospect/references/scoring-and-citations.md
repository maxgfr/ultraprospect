# Scores, citations and the check

## Score and fit

`score` adds what was measured: site proved (10), reachable (5), recent (15), pages read (5), hiring (15) and roles (2 each, up to 10), size (12), revenue (8), register record (8), a published contact (10), online shop (4), prices (4); with your own words, matching roles, term hits (12), and a role open for 90 days (8). A missing date or size counts as nothing, not as bad. The score says how active and reachable a company looks, not whether it suits the user.

`fit` is your verdict: `strong`, `possible`, `weak`, `no`. It ranks before the score and stays in its own column. An empty `fit` means not judged. `render --min-fit possible` cuts every file, and the report says so.

## Citations

- `[P3]`: page P3, fetched for this company. `[P1][P4]`: both. `[M]`: your inference.
- Every factual paragraph, list item and table row needs one, and a heading that contains a figure too. Titles, plain headings and table headers do not.
- In `places.json` a value's `from` is a page id, `osm:<id>`, a URL or `registry`. Only page ids go in brackets. For a fact from the register, name the register in the sentence and end with `[M]`.

## What fails the check

| Rule | Meaning |
|---|---|
| `citation-unresolved`, `citation-foreign` | the page does not exist, or belongs to another company |
| `claim-uncited` | a factual line with no `[P#]` and no `[M]` |
| `contact-not-on-page`, `contact-unsourced`, `contact-foreign`, `dossier-contact-not-observed` | a contact that is not where it is said to come from. Remove it |
| `legal-id-*`, `registry-evidence-unbacked` | the same, for a registration number |
| `dated-record-undated` | a record with `asOf` written without its date |
| `dossier-orphan` | a dossier with no place in the run, for instance a company that was since left out |

Warnings do not fail: truncated run, unreachable or unproved site, no dossier. Repeat in your answer those that change what the reader can conclude.

An address that appears only in a text written for AI agents passes this check, because it is on the page. Rule 1 of SKILL.md excludes it.
