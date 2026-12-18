import { createRequire } from "node:module";
import type { TSESTree } from "@typescript-eslint/types";
import type { FileTarget } from "../types.js";
import {
  ParseRefusedError,
  parseBoundMs,
  parseFailureRefusal,
  parseTimeoutRefusal,
  runParseBounded,
} from "./bounded-parse.js";

const CODE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".cts",
  ".mts",
  ".js",
  ".jsx",
  ".cjs",
  ".mjs",
];

export type ParsedTsFile = TSESTree.Program & {
  comments?: TSESTree.Comment[];
  tokens?: TSESTree.Token[];
};

export interface ParseResult {
  ok: true;
  ast: ParsedTsFile;
}

export interface ParseFailure {
  ok: false;
  error: string;
}

export function isTypeScriptOrJavaScript(file: FileTarget): boolean {
  if (file.kind !== "code") return false;
  const lower = file.path.toLowerCase();
  return CODE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// ─────────────────────── the parser instance ───────────────────────
//
// A parse that runs out of time is interrupted where it stands (see
// `bounded-parse.ts`), and the TypeScript parser keeps state in module
// variables that only the end of a parse resets (a counter in its scanner,
// the set of positions it has ruled out as arrow functions). The same holds
// for a parse that ends in a throw from inside the parser, such as a stack
// overflow on deeply nested code. An instance that did not finish its parse
// may therefore misread the next file, so it is never used again: the next
// parse loads a new one.
//
// For that to be safe the instance has to be this module's own. Loaded the
// usual way it would be the one in Node's module cache, shared with any other
// code in the process that uses TypeScript, and an interruption here would
// leave that code with the damaged instance. So the parser and everything it
// loads, the TypeScript it runs on included, are loaded outside the cache:
// every cache entry is set aside for the load and put back after it, and
// every entry the load added is removed again.

type ParserModule = typeof import("@typescript-eslint/parser");

const PARSE_OPTIONS = {
  loc: true,
  range: true,
  comment: true,
  tokens: false,
  ecmaVersion: "latest",
  sourceType: "module",
} as const;

let parser: ParserModule | undefined;

function loadPrivateParser(): ParserModule {
  // A `require` of its own for every load: the module object behind it lists
  // what it loaded, so a shared one would keep every discarded instance alive.
  const load = createRequire(import.meta.url);
  const cache = load.cache;
  const setAside = new Map<string, NodeJS.Module | undefined>();
  for (const id of Object.keys(cache)) {
    setAside.set(id, cache[id]);
    delete cache[id];
  }
  try {
    const loaded = load("@typescript-eslint/parser") as ParserModule;
    // One parse outside any bound, so that whatever the parser loads or sets
    // up on first use is complete before a parse can be interrupted.
    loaded.parse("", PARSE_OPTIONS);
    return loaded;
  } finally {
    // The cache was empty when the load began, so every entry is the load's.
    for (const id of Object.keys(cache)) delete cache[id];
    for (const [id, mod] of setAside) cache[id] = mod;
  }
}

/**
 * Whether a throw from the parser is its verdict on the text: a syntax error
 * it reports after the TypeScript parse itself has finished. Anything else
 * (a stack overflow, an internal error) left the parse unfinished.
 */
function isSyntaxError(err: unknown): err is Error {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: unknown }).name === "TSError" &&
    typeof (err as { message?: unknown }).message === "string"
  );
}

// One parse per file across the rule loop. The engine runs every rule of a
// pack against the same FileTarget object reference, so a WeakMap keyed by
// the target is sufficient — no need to plumb a parsed AST through
// RuleContext. A refused parse is kept too, so the file waits for the bound
// once and not once per rule.
const parseCache = new WeakMap<
  FileTarget,
  ParseResult | ParseFailure | ParseRefusedError
>();

/**
 * The syntax tree of a TypeScript or JavaScript file, or the parser's error
 * for a file it rejects. Throws `ParseRefusedError` when the parse did not
 * finish within the parse bound or failed with anything but a syntax error:
 * the engine reports that as a failed run, a direct caller of a rule sees the
 * error.
 */
export function parseTsFile(file: FileTarget): ParseResult | ParseFailure {
  const cached = parseCache.get(file);
  if (cached instanceof ParseRefusedError) throw cached;
  if (cached) return cached;
  const isTsx =
    file.path.toLowerCase().endsWith(".tsx") ||
    file.path.toLowerCase().endsWith(".jsx");
  let result: ParseResult | ParseFailure;
  try {
    const bounded = runParseBounded(
      parseBoundMs(file.text.length),
      () => {
        // Loaded here, outside the bound, and again after an interruption.
        const instance = (parser ??= loadPrivateParser());
        return () =>
          instance.parse(file.text, {
            ...PARSE_OPTIONS,
            ecmaFeatures: { jsx: isTsx },
          });
      },
      {
        interrupted: () => {
          parser = undefined;
        },
      },
    );
    if (!bounded.finished) {
      const refused = parseTimeoutRefusal(
        file.path,
        "TypeScript",
        file.text.length,
      );
      parseCache.set(file, refused);
      throw refused;
    }
    result = { ok: true, ast: bounded.value as ParsedTsFile };
  } catch (err) {
    if (err instanceof ParseRefusedError) throw err;
    if (!isSyntaxError(err)) {
      // Not the parser's verdict on the text: the parse stopped part-way,
      // which says nothing about the file and leaves the instance unusable.
      parser = undefined;
      const refused = parseFailureRefusal(file.path, "TypeScript", err);
      parseCache.set(file, refused);
      throw refused;
    }
    result = { ok: false, error: err.message };
  }
  parseCache.set(file, result);
  return result;
}

export type AnyNode = TSESTree.Node;

/** Violation location (1-indexed line/column) derived from an AST node's `loc`. */
export function nodeLoc(node: TSESTree.Node): {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
} {
  return {
    line: node.loc.start.line,
    column: node.loc.start.column + 1,
    endLine: node.loc.end.line,
    endColumn: node.loc.end.column + 1,
  };
}

/** Short, whitespace-collapsed source snippet for a node's `matched` field. */
export function snippet(
  file: FileTarget,
  node: TSESTree.Node,
  max = 80,
): string {
  if (!node.range) return "";
  const raw = file.text.slice(
    node.range[0],
    Math.min(node.range[1], node.range[0] + max),
  );
  return raw.replace(/\s+/g, " ");
}

/**
 * Extract declared identifier names from an export declaration subtree.
 *
 * Handles FunctionDeclaration, TSDeclareFunction, ClassDeclaration,
 * VariableDeclaration, TSTypeAliasDeclaration, TSInterfaceDeclaration,
 * and TSEnumDeclaration.  Returns an empty array for unknown node types.
 */
export function extractDeclaredNames(decl: AnyNode): string[] {
  const names: string[] = [];
  switch (decl.type) {
    case "FunctionDeclaration":
    case "TSDeclareFunction": {
      const id = (decl as TSESTree.FunctionDeclaration).id;
      if (id) names.push(id.name);
      break;
    }
    case "ClassDeclaration": {
      const id = (decl as TSESTree.ClassDeclaration).id;
      if (id) names.push(id.name);
      break;
    }
    case "VariableDeclaration": {
      for (const d of (decl as TSESTree.VariableDeclaration).declarations) {
        if (d.id.type === "Identifier") names.push(d.id.name);
      }
      break;
    }
    case "TSTypeAliasDeclaration":
      names.push((decl as TSESTree.TSTypeAliasDeclaration).id.name);
      break;
    case "TSInterfaceDeclaration":
      names.push((decl as TSESTree.TSInterfaceDeclaration).id.name);
      break;
    case "TSEnumDeclaration":
      names.push((decl as TSESTree.TSEnumDeclaration).id.name);
      break;
  }
  return names;
}

export function walk(
  node: AnyNode,
  visit: (node: AnyNode, parent: AnyNode | null) => void,
): void {
  function recurse(current: AnyNode, parent: AnyNode | null): void {
    visit(current, parent);
    for (const key of Object.keys(current)) {
      if (key === "parent" || key === "loc" || key === "range") continue;
      const value = (current as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { type?: unknown }).type === "string"
          ) {
            recurse(item as AnyNode, current);
          }
        }
      } else if (
        value &&
        typeof value === "object" &&
        typeof (value as { type?: unknown }).type === "string"
      ) {
        recurse(value as AnyNode, current);
      }
    }
  }
  recurse(node, null);
}
