# Personal data and licences

Not legal advice. Read this when the files will be shared or stored, or when they name people.

## Personal data

A registration number, an activity code or `contact@` describe an organisation. A director's name, an employee on a team page and `first.last@company.com` describe a person, and whoever holds them is a data controller under the GDPR. The engine records where each one came from. The user has to settle:

- **Purpose and lawful basis.** B2B prospecting can rest on legitimate interest when the message concerns the person's job. That is the user's assessment, not yours.
- **Information and opt-out.** People have a right to know they are in the file and to object. The first message must offer it.
- **Retention.** Decide how long the file is kept, then delete it.

`--no-people` on `scan` keeps directors and people named on websites out of every file and later stage. `render --no-people` does it for one export of a run that holds them. Either way the page leaves out the dossiers and the page quotes, because their text can name anybody; an address such as `first.last@company.com` stays, so check the email column. The fetched pages are stored as they were read, so a name can remain in `pages/`: hand over the exports, not the run directory. Use it whenever the user has no need for names, and first of all in Germany, whose export holds millions of officers, with roles that date from 2019 at the latest.

## Objections

In France a company can object to the reuse of its data for commercial prospecting (GDPR art. 21(2), art. R.123-320 of the Code de commerce) or ask for partial publication (art. A.123-96, R.123-232-1). Both are read, and the company is left out of the results by default, with the shopfronts that declare its number or match one of its records. An objection made elsewhere, or directly to the user, is not in the register: record it with [feedback](feedback.md). Other registers have no such field, so their companies are `unknown`, which is not consent.

## Never collected or produced

- A contact built from a pattern, completed or corrected.
- A name inferred from a role.
- Anything behind a login, a form or a registration.

## Licences

`manifest.licences` lists what this run owes, for the sources that answered. Put all of it in what you hand over, with the extraction date (`builtAt`, or the record's `asOf`). For OpenStreetMap (ODbL) and the German export (CC-BY 4.0, OpenCorporates) this is a condition of the licence.
