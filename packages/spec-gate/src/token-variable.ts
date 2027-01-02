/**
 * The environment variable the host token is read from, the one no git child
 * process is given (`gitEnv` in `src/git/runner.ts`), the checks and the
 * display form that keep the token out of an output, and the character class that masks a text
 * from a repository (here because {@link holdsToken} knows the masked form).
 * Kept apart from the host construction so the git runner can name the
 * variable and withhold the token without importing the host adapters;
 * `src/cli-host.ts` still exports the variable name, `readToken` and
 * `holdsToken` for the verbs that build an adapter.
 */
export const TOKEN_VARIABLE = "GITHUB_TOKEN";

/**
 * The token of `env`, and from nowhere else: there is no option for it.
 * Whitespace and line breaks around it are dropped (a token pasted with its
 * newline works), so an unset variable, an empty one and one that holds only
 * whitespace all read as no token (`""`). The trimmed text is what is sent and
 * what {@link holdsToken} looks for. Text that is still not a header value (a
 * space, a control or a non-ASCII character inside it) is refused by the
 * adapter, which names the variable and not the value.
 */
export function readToken(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (env[TOKEN_VARIABLE] ?? "").trim();
}

/** Control, format, line and paragraph separator characters: none is printed as is. */
export const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** The text with every character of the class, newline and tab too, as `?`. */
export function maskUnsafe(text: string): string {
  return text.replace(UNSAFE_RE, "?");
}

/**
 * Whether `text` holds `token`: as it is, as a JSON text holds it, or as
 * {@link maskUnsafe} leaves either of the two (both sides are compared
 * masked, which keeps every match of the unmasked text). The one comparison
 * with the token: a text from git is asked before it is cut or masked, and an
 * output before it is written or returned. `""` is no token, so nothing is
 * ever withheld for it (an unset variable must not swallow every output that
 * holds a quote).
 */
export function holdsToken(text: string, token: string): boolean {
  if (token === "") return false;
  const masked = maskUnsafe(text);
  return [token, JSON.stringify(token).slice(1, -1)].some((form) =>
    masked.includes(maskUnsafe(form)),
  );
}

/**
 * The display form of a text that was taken from git or from a path: fixed
 * words in its place when it holds the token of the environment (see
 * {@link holdsToken}), else the text as it is, neither masked nor cut. It is
 * asked about the text as it was read, before anything changes it.
 */
export function shownText(text: string): string {
  return holdsToken(text, readToken(process.env))
    ? `(withheld: it holds ${TOKEN_VARIABLE})`
    : text;
}
