import { describe, expect, it, vi } from "vitest";
import { COMMANDS, HELP, main } from "../src/cli.js";
import { helpFor } from "../src/command-help.js";

describe("<command> --help", () => {
  it("prints that command's flags and runs nothing", async () => {
    let printed = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      printed += String(s);
      return true;
    });
    try {
      // It used to be read as a flag of `match`, which then complained about --run.
      expect(await main(["match", "--help"])).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(printed).toContain("--apply <file>");
    expect(printed).not.toContain("--osm-groups");
    expect(printed.length).toBeLessThan(HELP.length / 4);
  });

  it("has a section for every command that takes flags of its own", () => {
    const flagless = new Set(["check", "mcp", "version"]);
    for (const c of COMMANDS) {
      const text = helpFor(HELP, c);
      expect(text, c).toMatch(new RegExp(`^USAGE\\n  ultraprospect ${c} `));
      if (!flagless.has(c)) expect(text.match(/\n[A-Z][A-Z -]+\(/g), c).not.toBeNull();
    }
  });

  it("names the flags people reach for under the right command", () => {
    const expected: Record<string, string[]> = {
      scan: ["--where", "--bbox", "--category", "--section", "--max-results", "--no-people", "--include-opted-out", "--record"],
      resolve: ["--queries", "--web-results", "--skip", "--only"],
      enrich: ["--tier", "--terms", "--terms-on", "--roles", "--limit"],
      render: ["--min-fit", "--csv-raw", "--no-people", "--include-opted-out"],
      doctor: ["--country"],
      awards: ["--cpv", "--since", "--horizon", "--run"],
      tender: ["--id", "--documents"],
      bid: ["--id"],
      score: ["--apply", "--icp"],
      orchestrate: ["--phase", "--list"],
    };
    for (const [c, flags] of Object.entries(expected)) for (const f of flags) expect(helpFor(HELP, c), `${c} ${f}`).toContain(f);
  });
});
