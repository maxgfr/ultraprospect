# Websites: finding and reading them

## Finding (`resolve`)

- It exits 2 without search results when a place has no website on record, because an empty run would look like a town with no websites. With `--only` on places whose site OpenStreetMap already gives, it needs no search: it checks those sites. `--engine-search` uses free search engines instead, which are usually blocked. *Blocked* means nothing was searched.
- `--skip` spares the searches on rows that are a chain, unnamed, public or vacant, from tags only. The rows stay, listed under `skipped` in `RESOLVE.todo.json`. They were not searched: never report them as having no website.
- `--limit` takes the first rows, `--only` the ones you name. `--queries-per-place` defaults to 3.
- Search in the language of the place. The street address finds a shop better than its legal notice does; in Germany, `<name> Impressum` works well.
- `unverified` often means a site that only works with JavaScript. The company has a site; a person must open it.
- `web_presence`: `own-site`, `social-only`, `none` (searched, nothing found), empty (not searched).

## Reading (`enrich`)

Tier 1 makes about four requests per site, tier 2 up to nine pages plus the job board. Tier 2 without `--only` follows the score, so run `score` first. `robots.txt` is respected and each host is paced.

Hiring has three states. `isHiring: true`: openings were read, `openRoles` counts them. `false`: the pages read show no careers page and no job board. It is a weak sign, wrong for a branch whose group recruits on another site: for a company that matters, search for its openings. Unset: a careers page or a board exists and gave no opening the engine could read, or the site was not read. Never write "not hiring" for that one.

A missing `lastContentAt` does not mean an old site.

## Looking for words (`--terms`, `--roles`)

`--terms` finds your words verbatim, `--roles` counts matching job titles. The engine has no word list, so the choice is yours, and `check` reads every hit again on its page.

- Use the terms of that market, not a translation. "Works with contractors" is `portage salarial` or `auto-entrepreneur` in France, `Freiberufler` or `Werkvertrag` in Germany, `ZZP` in the Netherlands, `autónomo` in Spain. Look at how companies there word it before you choose.
- Avoid words with two meanings: `selbstständig`, `autonome` and `independent` also describe an employee; `B2B` means contractor only in Polish job ads.
- A few trailing letters are accepted. Where the ending changes instead (Polish, Czech), give a stem. Capital acronyms match in capitals only.
- They are read on the careers page. `--terms-on` widens this, and costs accuracy: on a legal page `externe Dienstleister` are data processors, on a services page `Freiberufler` are clients. Read the passage before you conclude.

## Contacts

Emails come from `mailto:` links and page text, phones from `tel:` links, and both from OpenStreetMap tags (`osm:<id>`), which nobody checked. Each value keeps its source.
