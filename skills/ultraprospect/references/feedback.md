# User feedback

For decisions the user made, not for your opinion of the fit. Nothing is sent anywhere.

1. `feedback --run <RUN>` prints the `subjects`, each with a `source` (`placeId`, `identity`, `digest`).
2. Write a file with the `source` copied unchanged:

```json
{
  "schemaVersion": 1,
  "entries": [{
    "id": "review-2026-09-07-001",
    "source": {"placeId": "…", "identity": "…", "digest": "…"},
    "kind": "exclude",
    "reason": "Already served by our team",
    "by": "Territory owner",
    "at": "2026-09-07T12:00:00Z"
  }]
}
```

3. `feedback --run <RUN> --apply <file>` checks the whole file, then writes `FEEDBACK.json`. It refuses an unknown or outdated `source`, a missing `by` or `reason`, and a reused `id`.
4. `render --run <RUN>` again. Older exports do not change by themselves.

| Kind | `subject` | Effect |
|---|---|---|
| `wrong-company`, `exclude` | none | the company leaves every later render |
| `wrong-site` | `field: "website"`, its exact URL as `value`, one evidence item as `from` | same |
| `wrong-contact` | `field` (`emails`, `phones`, `socials`, `people`), and `value`, `from`, `lane` copied from the contact | same |
| `useful` | none | recorded only; it changes no score and lifts no exclusion |

There is no undo. A new run starts without this feedback. `FEEDBACK.json` and the raw run still contain the excluded companies, so share the rendered files only.
