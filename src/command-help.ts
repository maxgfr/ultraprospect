// `ultraprospect <command> --help`: the part of HELP one command needs.
//
// HELP stays the single text and this only selects from it, so the two cannot
// disagree. It is 18 KB whole, which an agent asking for one command's flags
// should not have to read. A section names the commands it serves in the
// parentheses of its title: `ADJUDICATION (match)`.

const TARGETING = ["where", "lat", "long", "radius", "bbox", "country", "lang", "pick"];

/**
 * The flags each command reads. One given to a command that does not read it is
 * refused: ignored, it lets somebody believe a filter or a dry run applied.
 */
export const COMMAND_FLAGS: Record<string, readonly string[]> = {
  where: [...TARGETING, "json"],
  ingest: ["country", "list", "check", "forget", "from-file", "limit", "json"],
  scan: [
    ...TARGETING,
    "category",
    "category-lane",
    "osm-groups",
    "activity",
    "section",
    "size-band",
    "legal-form",
    "exclude-legal-form",
    "min-employees",
    "include-opted-out",
    "include-ceased",
    "max-results",
    "no-osm",
    "no-registry",
    "registry",
    "companies-house-key",
    "overpass",
    "fixture",
    "record",
    "no-people",
    "out",
    "json",
  ],
  match: ["run", "apply", "json"],
  confirm: ["run", "only", "limit", "registry", "companies-house-key", "json"],
  resolve: ["run", "queries", "web-results", "engine-search", "limit", "skip", "queries-per-place", "only", "lang", "json"],
  enrich: ["run", "tier", "only", "limit", "roles", "terms", "terms-on", "max-pages", "concurrency", "json"],
  score: ["run", "icp", "apply", "limit", "json"],
  feedback: ["run", "apply", "json"],
  dossier: ["run", "id", "json"],
  check: ["run", "json"],
  render: ["run", "min-score", "min-fit", "include-opted-out", "csv-raw", "no-people", "json"],
  watch: ["run", "since", "json"],
  orchestrate: ["run", "phase", "eco", "list", "json"],
  tenders: [
    "template",
    "out",
    "run",
    "country",
    "cpv",
    "keywords",
    "match",
    "profile",
    "status",
    "since",
    "source",
    "min-value",
    "limit",
    "fixture",
    "record",
    "queries",
    "web-results",
    "engine-search",
    "apply",
    "json",
  ],
  tender: ["run", "id", "documents", "max-pages", "json"],
  bid: ["run", "id", "profile", "json"],
  awards: ["out", "run", "country", "cpv", "keywords", "profile", "since", "source", "limit", "buyer", "horizon", "no-registry", "fixture", "record", "json"],
  mcp: ["transport", "port", "bind"],
  doctor: ["country", "companies-house-key", "json"],
  version: [],
};

/** Every command takes these: they are read before the command is. */
const EVERY_COMMAND = ["stdout", "help", "version"];

/** The flags given to a command that does not read them. */
export function unsupportedFlags(command: string, values: Record<string, string>, bools: ReadonlySet<string>): string[] {
  const read = COMMAND_FLAGS[command];
  if (!read) return [];
  return [...Object.keys(values), ...bools].filter((flag) => !read.includes(flag) && !EVERY_COMMAND.includes(flag));
}

/** A help section without the entries whose flags this command refuses. */
function withoutRefused(block: string, command: string): string {
  const read = [...(COMMAND_FLAGS[command] ?? []), ...EVERY_COMMAND];
  return block
    .split(/\n(?= {2}\S)/)
    .filter((entry) => {
      const flags = [...entry.split(/ {2,}/, 2)[entry.startsWith("  ") ? 1 : 0]!.matchAll(/--([a-z-]+)/g)].map((m) => m[1]!);
      return flags.length === 0 || flags.some((flag) => read.includes(flag));
    })
    .join("\n");
}

/** The usage line, the description and the flags of one command; all of HELP for no command. */
export function helpFor(help: string, command: string | undefined): string {
  if (!command) return help;
  const blocks = help.split(/\n(?=[A-Z][A-Z ,()a-z-]*\n {2}\S)/);
  const about = blocks
    .find((b) => b.startsWith("COMMANDS\n"))
    ?.split("\n")
    .find((line) => new RegExp(`^ {2}${command}(\\s|$)`).test(line));
  if (!about) return help;
  const serves = (title: string) =>
    /\(([^)]*)\)\s*$/
      .exec(title)?.[1]
      ?.split(",")
      .map((s) => s.trim())
      .includes(command);
  const mine = blocks.filter((b) => serves(b.split("\n", 1)[0]!) || b.startsWith("OUTPUT\n"));
  return `USAGE\n  ultraprospect ${command} [options]\n\n${about}\n\n${mine.map((b) => withoutRefused(b, command).trimEnd()).join("\n\n")}\n\nEvery command: ultraprospect --help\n`;
}
