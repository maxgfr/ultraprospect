// The deadlines of a run, against the source records it was built from.
//
// A deadline is only published if a record of THAT notice carries it: one of the
// same shape, or of another notice, is invented. A notice published twice is
// merged, and may hold the deadline of the copy it names in `aliases`.

/** The ids of the notices whose deadline, or missing deadline, no source record of theirs backs. */
export function inventedDeadlines(tenders, records) {
  return tenders
    .filter((t) => {
      const own = records.filter((r) => r.id === t.id || (t.aliases ?? []).includes(r.id)).map((r) => r.deadline);
      return t.deadline === undefined ? own.some((d) => d !== undefined) : !own.includes(t.deadline);
    })
    .map((t) => t.id);
}
