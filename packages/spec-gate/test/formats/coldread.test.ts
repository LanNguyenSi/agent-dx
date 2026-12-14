import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  COLDREAD_DIGEST_RE,
  COLDREAD_FILE,
  COLDREAD_KEYS,
  MAX_INPUT_LENGTH,
  REFERENCE_STATES,
  parseColdRead,
} from "../../src/formats/index.js";

const DIGEST = `sha256:${"0123456789abcdef".repeat(4)}`;

const file = (frontmatter: string, body = "\nNo findings.\n") =>
  `---\n${frontmatter}---\n${body}`;
const ok = (extra = "") =>
  file(`digest: ${DIGEST}\nindependent: true\n${extra}`);

function codes(text: string): string[] {
  const r = parseColdRead(text);
  return r.ok ? [] : r.errors.map((e) => `${e.code} @ ${e.path}`);
}

describe("review/coldread.md", () => {
  it("lives at review/coldread.md and has the keys digest, independent, round and open", () => {
    expect(COLDREAD_FILE).toBe("review/coldread.md");
    expect([...COLDREAD_KEYS]).toEqual([
      "digest",
      "independent",
      "round",
      "open",
    ]);
  });

  it("parses the two keys; the body is free text that is never read", () => {
    expect(parseColdRead(ok())).toEqual({
      ok: true,
      value: { digest: DIGEST, independent: true },
    });
    expect(
      parseColdRead(file(`digest: ${DIGEST}\nindependent: false\n`)),
    ).toEqual({ ok: true, value: { digest: DIGEST, independent: false } });
    // a body that looks like frontmatter, YAML, a control character, nothing
    for (const body of [
      "",
      "\n---\nanother: block\n---\n",
      "\ndigest: sha256:nonsense\nindependent: maybe\n",
      `\nfindings${String.fromCodePoint(0x202e)} with a direction mark and a tab\t\n`,
      "\u0000",
    ]) {
      expect(
        parseColdRead(file(`digest: ${DIGEST}\nindependent: true\n`, body)),
      ).toEqual({
        ok: true,
        value: { digest: DIGEST, independent: true },
      });
    }
  });

  it("round and open are optional: both, either or neither, with their values read", () => {
    expect(
      parseColdRead(ok("round: 2\nopen:\n  high: 1\n  medium: 2\n")),
    ).toEqual({
      ok: true,
      value: {
        digest: DIGEST,
        independent: true,
        round: 2,
        open: { high: 1, medium: 2 },
      },
    });
    // zero counts are a value, not an absence
    expect(
      parseColdRead(ok("round: 1\nopen:\n  high: 0\n  medium: 0\n")),
    ).toEqual({
      ok: true,
      value: {
        digest: DIGEST,
        independent: true,
        round: 1,
        open: { high: 0, medium: 0 },
      },
    });
    // each key on its own
    expect(parseColdRead(ok("round: 3\n"))).toEqual({
      ok: true,
      value: { digest: DIGEST, independent: true, round: 3 },
    });
    expect(parseColdRead(ok("open:\n  high: 0\n  medium: 1\n"))).toEqual({
      ok: true,
      value: {
        digest: DIGEST,
        independent: true,
        open: { high: 0, medium: 1 },
      },
    });
  });

  it("round is a positive integer: 0, a negative and a non-integer are refused", () => {
    const refused: [string, string][] = [
      ["0", "invalid-value @ frontmatter.round"],
      ["-1", "invalid-value @ frontmatter.round"],
      ["1.5", "wrong-type @ frontmatter.round"],
      ["two", "wrong-type @ frontmatter.round"],
      ["true", "wrong-type @ frontmatter.round"],
      ["null", "wrong-type @ frontmatter.round"],
    ];
    for (const [round, expected] of refused) {
      expect(codes(ok(`round: ${round}\n`)), round).toEqual([expected]);
    }
  });

  it("open is a mapping of exactly high and medium, each a non-negative integer", () => {
    expect(codes(ok("open:\n  high: 1\n"))).toEqual([
      "missing-field @ frontmatter.open.medium",
    ]);
    expect(codes(ok("open:\n  medium: 1\n"))).toEqual([
      "missing-field @ frontmatter.open.high",
    ]);
    expect(codes(ok("open:\n  high: 1\n  medium: 0\n  low: 4\n"))).toEqual([
      "unknown-field @ frontmatter.open.low",
    ]);
    expect(codes(ok("open:\n  high: -1\n  medium: 0\n"))).toEqual([
      "invalid-value @ frontmatter.open.high",
    ]);
    expect(codes(ok("open:\n  high: 1\n  medium: 0.5\n"))).toEqual([
      "wrong-type @ frontmatter.open.medium",
    ]);
    expect(codes(ok("open: 5\n"))).toEqual(["wrong-type @ frontmatter.open"]);
    expect(codes(ok("open:\n"))).toEqual(["wrong-type @ frontmatter.open"]);
    // a flow mapping is a mapping like any other
    expect(parseColdRead(ok("open: { high: 1, medium: 2 }\n"))).toEqual({
      ok: true,
      value: {
        digest: DIGEST,
        independent: true,
        open: { high: 1, medium: 2 },
      },
    });
    expect(codes(ok("open:\n  high: 1\n  medium: yes\n"))).toEqual([
      "wrong-type @ frontmatter.open.medium",
    ]);
  });

  it("accepts a byte order mark and CRLF line ends, as every file of a spec directory", () => {
    const text = `\uFEFF${ok()}`.replace(/\n/g, "\r\n");
    expect(parseColdRead(text)).toEqual({
      ok: true,
      value: { digest: DIGEST, independent: true },
    });
  });

  it("the digest is sha256: and 64 lower-case hex digits, as spec-gate digest prints it", () => {
    expect(COLDREAD_DIGEST_RE.test(DIGEST)).toBe(true);
    for (const bad of [
      `sha256:${"A".repeat(64)}`,
      `sha256:${"0123456789abcdeF".repeat(4)}`,
      `sha256:${"0".repeat(63)}`,
      `sha256:${"0".repeat(65)}`,
      `SHA256:${"0".repeat(64)}`,
      "0".repeat(64),
      `sha256:${"g".repeat(64)}`,
      ` sha256:${"0".repeat(64)}`,
      "",
    ]) {
      expect(
        codes(file(`digest: "${bad}"\nindependent: true\n`)),
        JSON.stringify(bad),
      ).toEqual(["invalid-value @ frontmatter.digest"]);
    }
    expect(codes(file("digest: 12\nindependent: true\n"))).toEqual([
      "wrong-type @ frontmatter.digest",
    ]);
  });

  it("independent is a boolean, not text or a number", () => {
    for (const bad of ['"true"', "1", "yes", "null"]) {
      const result = codes(file(`digest: ${DIGEST}\nindependent: ${bad}\n`));
      expect(result.length, bad).toBeGreaterThan(0);
      expect(result[0], bad).toMatch(/@ frontmatter\.independent$/);
    }
  });

  it("refuses an unknown key and a missing key, each with its own code and path", () => {
    expect(codes(ok("reader: me\n"))).toEqual([
      "unknown-field @ frontmatter.reader",
    ]);
    expect(codes(file(`digest: ${DIGEST}\n`))).toEqual([
      "missing-field @ frontmatter.independent",
    ]);
    expect(codes(file("independent: true\n"))).toEqual([
      "missing-field @ frontmatter.digest",
    ]);
    expect(codes(file("other: 1\n")).sort()).toEqual([
      "missing-field @ frontmatter.digest",
      "missing-field @ frontmatter.independent",
      "unknown-field @ frontmatter.other",
    ]);
  });

  it("refuses a frontmatter that is missing, not closed, empty, not a mapping or not YAML", () => {
    expect(codes("No findings.\n")).toEqual([
      "missing-frontmatter @ frontmatter",
    ]);
    expect(codes("")).toEqual(["missing-frontmatter @ frontmatter"]);
    expect(codes(`---\ndigest: ${DIGEST}\n`)).toEqual([
      "unterminated-frontmatter @ frontmatter",
    ]);
    expect(codes("---\n---\n")).toEqual(["empty-document @ frontmatter"]);
    expect(codes("---\n- a\n- b\n---\n")).toEqual(["wrong-type @ frontmatter"]);
    expect(codes("---\n: : :\n  - [\n---\n")[0]).toMatch(
      /^invalid-yaml @ frontmatter/,
    );
  });

  it("the delimiter lines are exactly --- : trailing white space opens or closes nothing", () => {
    const body = `digest: ${DIGEST}\nindependent: true\n`;
    for (const tail of [" ", "\t", "  "]) {
      expect(codes(`---${tail}\n${body}---\nNo findings.\n`), "open").toEqual([
        "missing-frontmatter @ frontmatter",
      ]);
      // the closing line is not one, so the frontmatter is never closed
      expect(codes(`---\n${body}---${tail}\nNo findings.\n`), "close").toEqual([
        "unterminated-frontmatter @ frontmatter",
      ]);
    }
  });

  it("refuses what the hardened YAML path refuses: duplicate keys, aliases, tags", () => {
    expect(
      codes(
        file(`digest: ${DIGEST}\ndigest: ${DIGEST}\nindependent: true\n`),
      )[0],
    ).toMatch(/^duplicate-key/);
    expect(
      codes(file(`digest: &a ${DIGEST}\nindependent: true\nx: *a\n`))[0],
    ).toMatch(/^yaml-alias/);
    expect(
      codes(file(`digest: !!str ${DIGEST}\nindependent: true\n`))[0],
    ).toMatch(/^yaml-tag/);
  });

  it("refuses a forbidden character in the frontmatter, once per line, with the line of the file in its message", () => {
    const result = parseColdRead(
      file(`digest: ${DIGEST}\nindependent: true # a\u202ecomment\n`),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const forbidden = result.errors.filter(
      (e) => e.code === "forbidden-character",
    );
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]!.line).toBe(3);
    // The message the parser's own scan gives: the YAML path would number
    // the line inside the frontmatter text ("line 2"), not in the file.
    expect(forbidden[0]!.message).toMatch(/^the line contains /);
    expect(forbidden[0]!.message).not.toMatch(/line 2/);
  });

  it("refuses an input over the size limit and never throws", () => {
    const huge = `${ok()}${"x".repeat(MAX_INPUT_LENGTH)}`;
    const result = parseColdRead(huge);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]!.code).toBe("input-too-large");
    for (const text of ["---", "---\n", "---\n---", "\u0000", "---\r---\r"]) {
      expect(() => parseColdRead(text), JSON.stringify(text)).not.toThrow();
    }
  });
});

describe("docs/formats.md", () => {
  const doc = fs.readFileSync(
    fileURLToPath(new URL("../../docs/formats.md", import.meta.url)),
    "utf8",
  );

  it("lists the file in the layout and describes it, and it is no reference state", () => {
    expect(doc).toContain("`specs/<id>/review/coldread.md`");
    expect(doc).toContain("\n## review/coldread.md\n");
    for (const key of COLDREAD_KEYS) expect(doc).toContain(`\`${key}\``);
    expect(REFERENCE_STATES.map((state) => state.id).join(" ")).not.toMatch(
      /cold/i,
    );
  });
});
