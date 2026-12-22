// `ultraprospect <command> --help`: the part of HELP one command needs.
//
// HELP stays the single text and this only selects from it, so the two cannot
// disagree. It is 18 KB whole, which an agent asking for one command's flags
// should not have to read. A section names the commands it serves in the
// parentheses of its title: `ADJUDICATION (match)`.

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
  return `USAGE\n  ultraprospect ${command} [options]\n\n${about}\n\n${mine.map((b) => b.trimEnd()).join("\n\n")}\n\nEvery command: ultraprospect --help\n`;
}
