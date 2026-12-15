import { writeSync } from "node:fs";
import { basename } from "node:path";
import { inspect } from "node:util";

// Text helpers for the CI guard scripts: repository-controlled text (a
// directory name, a file name, a package name, a version) must not be able
// to start a new output line, and so must not be able to start a GitHub
// workflow command (`::error::...`) at the start of a line.

// Control characters other than tab: C0, DEL, C1, and the Unicode line and
// paragraph separators. CR and LF are included.
const CONTROL_CHARS = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/g;

function visibleChar(ch) {
  if (ch === "\n") return "\\n";
  if (ch === "\r") return "\\r";
  const code = ch.charCodeAt(0);
  return code < 0x80
    ? `\\x${code.toString(16).padStart(2, "0")}`
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * For a plain output line: every control character, CR and LF included,
 * becomes a visible escape.
 */
export function visible(text) {
  // The runner also reads the legacy `##[command]` form anywhere in a line,
  // so that sequence is broken up as well.
  return String(text)
    .replace(CONTROL_CHARS, visibleChar)
    .replace(/##\[/g, "#\\x23[");
}

/**
 * For the data part of a `::error::` workflow command: `%`, CR and LF are
 * encoded the way GitHub defines it (`%25`, `%0D`, `%0A`); every other
 * control character becomes a visible escape.
 */
export function escapeAnnotationData(text) {
  return String(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/g, visibleChar)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

// Uncaught errors (none of the scripts is async, so there is no unhandled
// rejection to cover). Node's default handler prints the failing source line, the
// cause and any aggregated errors raw, and a source line can be repository
// text (a package.json that does not parse). Every script imports this
// module first, so the handler is in place before any of their code runs.
// It prints one `::error::` line (stack, cause and aggregated errors
// included) and exits 1, the same exit code Node gives. A failure inside the
// handler cannot recurse: it is guarded, and falls back to a fixed line.
// A syntax error in a script file itself is raised while Node loads the
// module, before this handler exists, and cannot be caught here.
let handling = false;
function onFatal(err) {
  if (!handling) {
    handling = true;
    try {
      const script = basename(process.argv[1] ?? "script");
      const text = inspect(err, { colors: false, depth: 4, breakLength: Infinity });
      writeSync(
        2,
        `::error::${escapeAnnotationData(`${script}: uncaught error: ${text}`)}\n`,
      );
      process.exit(1);
    } catch {
      // fall through to the fixed line below
    }
  }
  try {
    writeSync(2, "::error::uncaught error (details not printable)\n");
  } catch {
    // nothing left to report to
  }
  process.exit(1);
}
process.on("uncaughtException", onFatal);
