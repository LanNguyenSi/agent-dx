import fs from "node:fs";
import path from "node:path";

/**
 * Walks up from `startDir` looking for a `.git` entry (directory or
 * file, the latter for a linked worktree) and returns that directory;
 * `undefined` when none is found before the filesystem root. Mirrors
 * doctor's own `isInsideGitWorkTree` walk, but returns the root path
 * instead of a boolean, since containment needs the root itself.
 */
export function findGitRoot(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (dir === root) return undefined;
    dir = path.dirname(dir);
  }
}

/** The containment root for a probe run from `cwd`: the git work-tree
 * root when `cwd` is inside one, else `cwd` itself. */
export function containmentRoot(cwd: string): string {
  return findGitRoot(cwd) ?? path.resolve(cwd);
}

/** Whether a `path.relative(root, target)` result stays inside the root:
 * `""` (the root itself) or a path that neither is `..`, nor starts with
 * `..` plus the separator, nor is absolute. A name that merely starts
 * with two dots (`..foo`) is inside. */
export function isRelContained(rel: string): boolean {
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/** True when `absTarget` resolves to `root` itself or a path underneath
 * it. Both inputs must already be absolute, resolved paths. Only a `..`
 * path component leaves the root: an entry whose name merely starts with
 * two dots (`..foo`) is inside it. */
export function isPathContained(root: string, absTarget: string): boolean {
  return isRelContained(path.relative(root, absTarget));
}

/**
 * Thrown by `resolveDeepestExisting` when `realpath` fails for a reason
 * other than the path not existing (see `UNPLACED_PATH_CODES`), when
 * a `..` would have to climb from a component that does not resolve, or
 * when the kernel's own answer for the path contradicts the placement
 * (`assertKernelAgrees`): the kernel may still be able to follow the
 * path (`stat` and `open` succeed) even though the physical location
 * cannot be established, so no answer about where the path points is
 * available, and a caller that needs one must refuse instead of
 * guessing. `code` is the errno of the failed lookup, the kernel's own
 * included; it is `undefined` for the `..` case and for a path the
 * kernel reaches although the walk found it missing, or reaches
 * somewhere other than where the walk placed it.
 *
 * The refusal always names a cause, in `reason` and in the message:
 * the errno when the failed lookup carried one, else a fixed reason
 * (`UnplacedReason`). When both are given the errno wins, and a cause
 * that carries neither is named `lookup failed`, so no refusal text
 * ends at "cannot resolve <path> to a physical location" with nothing
 * said about why. Only a non-empty string counts as an errno: a `code`
 * property that is undefined or empty is no cause.
 */
export class UnresolvablePathError extends Error {
  /** The path handed to `resolveDeepestExisting`. */
  readonly path: string;
  /** The errno code of the failed lookup, e.g. `EACCES`. */
  readonly code: string | undefined;
  /** The cause the message names: `code` when there is one, else a
   * fixed reason. Never empty. */
  readonly reason: string;

  constructor(p: string, cause: unknown, fixedReason?: UnplacedReason) {
    // An errno is a non-empty string. A cause whose `code` is there but
    // undefined, empty or not a string names nothing, and must not beat
    // the fixed reason.
    const raw: unknown =
      cause instanceof Error && "code" in cause ? cause.code : undefined;
    const code = typeof raw === "string" && raw.length > 0 ? raw : undefined;
    const reason = code ?? fixedReason ?? "lookup failed";
    super(`cannot resolve ${p} to a physical location (${reason})`, {
      cause,
    });
    this.name = "UnresolvablePathError";
    this.path = p;
    this.code = code;
    this.reason = reason;
  }
}

/**
 * Why a path could not be placed, for a refusal no errno names. Every
 * refusal the resolvers in this file make carries a cause: the errno of
 * the failed lookup when there is one, else one of these.
 *
 * - `link loop`: a link source's chain is longer than
 *   `MAX_LINK_SOURCE_HOPS` links, or the OS answered `ELOOP` for it.
 * - `.. after an unplaced component`: a `..` would have to climb from a
 *   component that could not be placed (missing, dangling, unreadable,
 *   or below something that is not a directory).
 * - `proc magic link`: the path runs through a procfs, where the kernel
 *   may follow a link by handle rather than by the text `readlink`
 *   returns for it (`liesInProcfs`).
 * - `kernel disagrees`: the kernel reaches a path the walk found
 *   missing, or another file than the one the walk placed
 *   (`assertKernelAgrees`), and the walk followed no link of a procfs.
 * - `lookup failed`: a lookup failed without an errno.
 *
 * A path that IS placed and lies outside a containment root is not in
 * this list: the resolvers know no root, and the callers that do
 * (`firstLinkSourceRefusal`, `setup.ts`, the untracked sync) name that
 * cause in their own refusal or warning.
 */
export type UnplacedReason =
  | "link loop"
  | ".. after an unplaced component"
  | "proc magic link"
  | "kernel disagrees"
  | "lookup failed";

/** Where a procfs is conventionally mounted. */
const PROC_ROOT = "/proc";

/** The filesystem type `statfs` reports for a procfs on Linux
 * (`PROC_SUPER_MAGIC`). */
const PROC_SUPER_MAGIC = 0x9fa0;

/**
 * Whether the entry at `location` lies in a procfs. `location` must be
 * a physical placement (every directory component already followed),
 * the entry itself not followed.
 *
 * Two tests, either one enough:
 *
 * - by spelling: `location` is `/proc` or lies below it. This holds on
 *   every platform and for a path that does not exist or cannot be
 *   asked about, so the answer does not depend on what is mounted or
 *   on whether a process id named in the path is alive;
 * - by filesystem type: the directory HOLDING the entry is on a
 *   filesystem `statfs` reports as procfs. That covers a procfs mounted
 *   somewhere else and a bind mount of one. The directory is asked, not
 *   the entry, because `statfs` follows a link and would report the
 *   filesystem the link leads to. A directory that cannot be asked
 *   (missing, unreadable, no `statfs`) is not taken for a procfs.
 *
 * Only procfs is recognized. A link the kernel follows by handle on
 * some other filesystem is not.
 */
function liesInProcfs(location: string): boolean {
  if (location === PROC_ROOT || location.startsWith(`${PROC_ROOT}/`)) {
    return true;
  }
  try {
    return fs.statfsSync(path.dirname(location)).type === PROC_SUPER_MAGIC;
  } catch {
    return false;
  }
}

/** The failures `resolveDeepestExisting` walks up from: a name the walk
 * itself looked up under a placed directory and found missing (`ENOENT`),
 * or one that sits below something that is not a directory (`ENOTDIR`).
 * For an ordinary name the kernel gets the same answer from the same
 * directory and stops there too; the exceptions are named on
 * `resolveDeepestExisting`. Every other failure throws. `EACCES`,
 * `EPERM`, `EIO`, `ENAMETOOLONG` and the like say the path may well
 * exist and be reachable by the kernel while this process cannot place
 * it. `ELOOP` is on that side as well: the walk raises it itself once it
 * has followed `MAX_LINK_SOURCE_HOPS` links in one path, a count the
 * kernel does not share (it starts again at zero for the shorter
 * spelling a walk-up would return), so the walk cannot say that the
 * component it stopped at is dead for the kernel, and does not try to. */
const UNPLACED_PATH_CODES = new Set(["ENOENT", "ENOTDIR"]);

/**
 * `realpath`, walked physically: every symlinked component, the last one
 * included, is followed the way the kernel follows it, and each `..` is
 * applied to where the component before it physically points, never to
 * its spelling. Throws an errno error (`ENOENT`, `ENOTDIR`, `ELOOP`,
 * `EACCES`, ...) when the path does not fully resolve, as `realpath`
 * does.
 *
 * Not the JavaScript `fs.realpathSync`: it normalises its argument with
 * `path.resolve` before looking anything up and splices every link
 * target it follows with `path.resolve` too, so `dd.js -> odl/../two.js`
 * with `odl` a link to a directory outside the root comes back as
 * `<root>/two.js` while the kernel opens `<outside>/two.js`. Not
 * `fs.realpathSync.native` either: libc `realpath(3)` places `..`
 * physically, but on a case-insensitive volume it also re-spells every
 * component in the case the volume stores, and the link policy tells
 * case aliases apart by exactly that spelling (see `canonicalDestRelPath`
 * and `entryRelationTo` in `link-policy.ts`). This walk keeps the case it
 * is given, as the JavaScript one did, and differs from it only in where
 * a `..` climbs from.
 */
export function physicalRealpath(p: string): string {
  const { root, components } = splitPath(absoluteSpelling(p));
  return walkPhysical(root, components, { links: 0 }).location;
}

/** An errno-shaped error for a failure the walk detects itself. */
function errnoError(code: string, p: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`${code}: ${p}`);
  err.code = code;
  return err;
}

/** What one physical walk has used up and seen. */
interface WalkState {
  /** Symlinks followed so far, across the whole walk. */
  links: number;
  /** Whether the walk followed a symlink that sits in a procfs. Only a
   * walk handed `false` here looks; left `undefined`, it does not. */
  procfsLink?: boolean;
}

/** `components` walked from the physical directory `start`, every
 * symlink followed (see `physicalRealpath`); `isDir` says whether the
 * location reached is a directory, which a following `..` needs. */
function walkPhysical(
  start: string,
  components: readonly string[],
  budget: WalkState,
): { location: string; isDir: boolean } {
  let current = start;
  let isDir = true;
  for (const component of components) {
    if (component === "..") {
      if (!isDir) throw errnoError("ENOTDIR", current);
      current = path.dirname(current);
      continue;
    }
    const candidate = appendComponent(current, component);
    const lst = fs.lstatSync(candidate);
    if (!lst.isSymbolicLink()) {
      current = candidate;
      isDir = lst.isDirectory();
      continue;
    }
    if (budget.procfsLink === false && liesInProcfs(candidate)) {
      budget.procfsLink = true;
    }
    if (++budget.links > MAX_LINK_SOURCE_HOPS) {
      throw errnoError("ELOOP", candidate);
    }
    const rawTarget = fs.readlinkSync(candidate);
    const target = path.isAbsolute(rawTarget)
      ? splitPath(rawTarget)
      : { root: current, components: splitComponents(rawTarget) };
    const landed = walkPhysical(target.root, target.components, budget);
    current = landed.location;
    isDir = landed.isDir;
  }
  return { location: current, isDir };
}

/**
 * Resolves `p` to its physical location, the one the kernel itself
 * reaches (`physicalRealpath`). When `p` itself does not exist yet (a
 * missing `--file`, or a marker naming a target that has since been
 * deleted), the deepest prefix of `p` that does resolve is placed the
 * same way and the missing tail is re-appended verbatim, instead of
 * returning `p` unresolved: a symlinked ancestor (macOS's `/tmp` ->
 * `/private/tmp`, or any symlinked checkout path) would otherwise make
 * `isPathContained` compare a resolved root against an unresolved file
 * path, so the same file reads as inside the root under one spelling
 * and outside it under another.
 *
 * That walk-up keeps the rule `resolvePhysicalLocation` keeps: a `..`
 * is only ever applied to a prefix that resolved physically. A `..` in
 * the re-appended tail (`<root>/missing/../x`, or
 * `<root>/dangling-link/../x`) would climb from a component the
 * filesystem could not place, so `p` is not placed at all and
 * `UnresolvablePathError` is thrown. The JavaScript `fs.realpathSync`
 * this function used before collapsed every `..` lexically, so
 * `dd.js -> odl/../two.js` with `odl` a link to a directory outside the
 * root was placed at `<root>/two.js` while the kernel opens
 * `<outside>/two.js`.
 *
 * The walk-up is for a path that does not exist only: the walk reached
 * a name under a placed directory and the filesystem answered `ENOENT`
 * or `ENOTDIR` for it, which for an ordinary name is the answer the
 * kernel gets for the same name from the same directory (the names it
 * is not are listed below). Any other failure throws
 * `UnresolvablePathError`, and nothing is re-appended. That covers a
 * path the walk gives up on at its own budget of `MAX_LINK_SOURCE_HOPS`
 * links, a symlink cycle and a merely long path alike (64 `l -> .`
 * steps ahead of a symlinked `wt-<uuid>`, say): the kernel counts links
 * from zero for the shorter spelling a walk-up would return and may
 * well follow the component the walk stopped at, and whether it does is
 * not something this function predicts. It also covers a symlink whose
 * own mode is 000 (`lchmod`, macOS), which cannot be read (`EACCES`)
 * while the kernel still follows it for `stat` and `open`, and a
 * location whose absolute spelling is longer than `PATH_MAX`
 * (`ENAMETOOLONG`), which the kernel still reaches one relative link at
 * a time: falling back to "the parent's realpath plus the link's own
 * name" would place a link that points OUTSIDE the root inside it.
 *
 * The placement is a model of the kernel's lookup, built from `lstat`
 * and `readlink`, and the kernel is asked once whether it agrees
 * (`assertKernelAgrees`: one `stat` of the spelling that was walked,
 * which follows every link the kernel follows). A path the walk found
 * missing must be missing for the kernel too (`ENOENT` or `ENOTDIR`):
 * when the kernel reaches something, or fails any other way, the path
 * is refused with `UnresolvablePathError`. A path the walk placed in
 * full must be reached by the kernel, at the very file the placement
 * names (same device and inode): a failed `stat`, or another file, is
 * refused the same way. Nothing is modelled and no name is special:
 * the check is what refuses a link into `<file>/..namedfork/rsrc` on
 * macOS (the kernel opens that file's resource fork, when the file
 * carries one, while `lstat` of `<file>/..namedfork` answers `ENOTDIR`,
 * so the walk alone placed a link to the fork of a file OUTSIDE the
 * root inside it), a link into `/proc` on Linux that the kernel follows
 * by handle (`/proc/<pid>/fd/<n>` of a removed directory or an unlinked
 * file is live while the text `readlink` returns for it names nothing,
 * or names some other file), a chain of more links than the kernel
 * follows in one lookup, and `<file>/.`, which the walk places at the
 * file while the kernel answers `ENOTDIR`.
 *
 * Still placed where it sits, not where the kernel may take it: a
 * symlink the walk can read and whose target neither it nor the kernel
 * finds. A create through such a dangling link lands where the link
 * points, and that shape stays open. The kernel is asked at one moment:
 * a path that changes between that answer and the caller's own use of
 * it is not covered by it. And it is asked here only:
 * `resolveLinkSourceTarget` and `physicalRealpath` answer from the walk
 * alone. The link-source walk does not need the kernel's answer for
 * the one case this check exists for on Linux: it refuses a chain that
 * runs through a procfs outright (`placeLinkSource`), so a `link` value
 * named by repository content that is a symlink to
 * `/proc/<pid>/fd/<n>` of a removed directory is never judged on the
 * text `readlink` returns for it.
 *
 * Every caller that decides whether a run may read, write or delete
 * what the path names (`probe`, `probe --plan`, the link policy,
 * `init`'s target, the worktree cleanup gate) uses this function,
 * handles the error as a refusal or a skip, and then acts on the very
 * spelling it judged.
 * `resolveDeepestExistingLenient` is for the callers that only report
 * on, list or bookkeep a path (`doctor`, the registered-worktree
 * listings and the leftover dedupe, the ancestor-mode capture, `init`'s
 * directory root) and that never act on the answer alone: they must not
 * throw on a path they cannot place.
 *
 * Both consumers of `isPathContained` must pass paths through this
 * function on both sides, or the comparison is spelling-dependent again:
 * `probe`'s containment and lock/marker key, and `doctor`'s stale-marker
 * check.
 */
export function resolveDeepestExisting(p: string): string {
  return placeDeepestExisting(p, false);
}

/**
 * `resolveDeepestExisting` without the refusals: a failure of any code
 * (`EACCES` included) walks up to the next shorter prefix, a `..`
 * left in the re-appended tail is kept there verbatim rather than thrown
 * on, and the kernel is not asked whether it agrees with the placement.
 * Wherever `resolveDeepestExisting` answers at all, this answers the
 * same string (both run the one walk below and differ only in what they
 * do where the strict one throws). For a caller that only reports on a
 * path and must not throw on one it cannot place (`doctor`, the
 * registered-worktree listings, the leftover dedupe, the ancestor-mode
 * capture, init's target directory root); not the worktree removal
 * gate, which is strict. It must never decide whether a path is inside
 * the containment root or which file a run reads or writes: it places a
 * mode-000 symlink to an outside file at its own in-root spelling.
 */
export function resolveDeepestExistingLenient(p: string): string {
  return placeDeepestExisting(p, true);
}

/** `p` made absolute without touching any of its components: an
 * absolute `p` as it is, a relative one spliced onto the current
 * directory as a plain string. Unlike `path.resolve`, a `..` survives,
 * so the physical resolvers above still see it. */
export function absoluteSpelling(p: string): string {
  return path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
}

function placeDeepestExisting(p: string, lenient: boolean): string {
  const spelling = absoluteSpelling(p);
  const { root, components } = splitPath(spelling);
  for (let kept = components.length; kept >= 0; kept--) {
    let placed: string;
    try {
      placed = walkPhysical(root, components.slice(0, kept), {
        links: 0,
      }).location;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        !lenient &&
        !(typeof code === "string" && UNPLACED_PATH_CODES.has(code))
      ) {
        throw new UnresolvablePathError(p, err, "lookup failed");
      }
      continue;
    }
    const tail = components.slice(kept);
    if (!lenient && tail.includes("..")) {
      throw new UnresolvablePathError(
        p,
        new Error(
          `a ".." follows ${joinComponents(root, components.slice(0, kept + tail.indexOf("..")))}, which could not be placed`,
        ),
        ".. after an unplaced component",
      );
    }
    if (!lenient) {
      assertKernelAgrees(p, spelling, placed, tail.length > 0, () =>
        followsProcfsLink(root, components)
          ? "proc magic link"
          : "kernel disagrees",
      );
    }
    return joinComponents(placed, tail);
  }
  // Not reached: the walk of no components (`kept` 0) cannot fail, so
  // the loop always answers. Should it ever fall through, the strict
  // resolver refuses rather than hand back a spelling whose `..` nobody
  // checked.
  if (!lenient) {
    throw new UnresolvablePathError(
      p,
      new Error("no prefix of the path could be placed"),
      "lookup failed",
    );
  }
  return joinComponents(root, components);
}

/** Whether the walk of `components` from `root` follows a symlink that
 * sits in a procfs (`liesInProcfs`), wherever the walk itself ends or
 * fails. Asked only once a path has already been refused, to name the
 * cause; it decides nothing. */
function followsProcfsLink(
  root: string,
  components: readonly string[],
): boolean {
  const state: WalkState = { links: 0, procfsLink: false };
  try {
    walkPhysical(root, components, state);
  } catch {
    // Where the walk stops does not matter here, only what it followed.
  }
  return state.procfsLink === true;
}

/**
 * The strict resolver's last step: the kernel's own answer for
 * `spelling` (the absolute spelling of `p` the walk judged), held
 * against what the walk concluded. `fs.statSync` follows every link the
 * kernel follows, by whatever means the kernel follows it, so it needs
 * no model of any of them.
 *
 * `walkedUp` (the walk placed a prefix at `placed` and re-appended a
 * tail, that is, it found the path missing): the kernel must find it
 * missing too, with `ENOENT` or `ENOTDIR`. A `stat` that succeeds says
 * the kernel reaches something the walk could not place, and any other
 * failure says the kernel did not get as far as the walk did; both
 * throw.
 *
 * Otherwise (every component placed, at `placed`): the kernel must
 * reach the path, and reach the file that sits at `placed`, by device
 * and inode. A failed `stat` of either spelling, or two different
 * files, throws.
 *
 * A failed `stat` is named by its errno. The two refusals no errno
 * names (the kernel reaches what the walk found missing, or another
 * file than the one placed) are named by `disagreement`, asked only
 * then: `proc magic link` when the walk followed a link of a procfs,
 * `kernel disagrees` otherwise.
 */
function assertKernelAgrees(
  p: string,
  spelling: string,
  placed: string,
  walkedUp: boolean,
  disagreement: () => UnplacedReason,
): void {
  let reached: fs.BigIntStats;
  try {
    reached = fs.statSync(spelling, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (walkedUp && typeof code === "string" && UNPLACED_PATH_CODES.has(code)) {
      return;
    }
    throw new UnresolvablePathError(p, err, "kernel disagrees");
  }
  if (walkedUp) {
    throw new UnresolvablePathError(
      p,
      new Error(
        `the kernel reaches ${spelling}, which could not be placed below ${placed}`,
      ),
      disagreement(),
    );
  }
  let at: fs.BigIntStats;
  try {
    at = fs.statSync(placed, { bigint: true });
  } catch (err) {
    throw new UnresolvablePathError(p, err, "kernel disagrees");
  }
  if (reached.dev !== at.dev || reached.ino !== at.ino) {
    throw new UnresolvablePathError(
      p,
      new Error(`the kernel does not reach ${placed} through ${spelling}`),
      disagreement(),
    );
  }
}

/** `components` appended under `dir` as plain strings, never through
 * `path.join` (which would collapse a `..` lexically). */
function joinComponents(dir: string, components: readonly string[]): string {
  let joined = dir;
  for (const component of components)
    joined = appendComponent(joined, component);
  return joined;
}

/**
 * Hop cap for `resolveLinkSourceTarget` below (its docblock has the
 * rationale). Above every OS's own symlink-resolution limit, so the
 * walk's decision, not the OS's, is what always answers for a chain the
 * OS itself can still follow: macOS resolves at most 32 links in one
 * lookup (`MAXSYMLINKS`), Linux 40, Windows 63 reparse points. A chain
 * the OS cannot follow is refused by the caller either way, so the cap
 * only has to keep the walk from running forever on a cycle.
 */
export const MAX_LINK_SOURCE_HOPS = 64;

/** True when `err` is a Node errno exception carrying `ELOOP`: a genuine
 * symlink cycle encountered while the OS resolves an ancestor directory
 * component of the path handed to `lstatSync`/`readlinkSync`. */
function isELOOP(err: unknown): boolean {
  return (
    err instanceof Error &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === "ELOOP"
  );
}

/**
 * Where a link SOURCE's own containment is judged: the far end of `p`'s
 * own symlink chain, placed physically, or `undefined` when the chain
 * cannot be placed at all.
 *
 * `resolveDeepestExisting(p)` is the wrong tool for a link source, and the
 * JavaScript `fs.realpathSync` it once used doubly so. It throws with
 * no partial information when `p` ITSELF is a symlink whose chain does
 * not fully resolve (a dangling target, or one this process cannot
 * stat), so its fallback walks up from `p`'s OWN parent: right for an
 * ordinary missing path, but here it silently reports `p` itself (still
 * inside the repository, since `p` is one of the three explicit `link`
 * sources, already resolved against their own base) rather than the
 * directory the symlink actually names, which may sit anywhere. Two link
 * sources that both point outside the repository then read differently
 * by nothing but accident: one whose target happens to exist resolves
 * to that real, out-of-root path and is caught by the ordinary
 * containment check; one whose target is missing (or unreadable) falls
 * back to `p`'s own in-root spelling and reaches the existence check
 * instead, which then discloses -- via `link_source_not_found` vs. the
 * containment check's own `file_outside_root` -- whether something
 * happens to sit at an arbitrary path outside the repository (GitHub
 * issue #242's containment finding). And it is lexical about `..`: the
 * JavaScript `fs.realpathSync` normalises its argument with
 * `path.resolve` before looking anything up and splices every link
 * target it follows with `path.resolve` too, so `sub/../name` with `sub`
 * a link to somewhere outside the root collapses to `<root>/name`
 * before the filesystem is ever consulted (measured on Node 26: it and
 * libc `realpath(3)` differ on exactly that shape).
 *
 * This walks the chain itself, one `readlinkSync` hop at a time, and
 * places every hop -- and `p` itself, before the first hop -- with
 * `resolvePhysicalLocation` below, the ONE physical resolver every
 * readlink-derived path in this package goes through: a hop's directory
 * part is resolved component by component against the filesystem (a
 * `..` only ever climbs from a prefix that resolved physically, never
 * from one that could not be placed), and its last component is
 * re-appended verbatim, never followed, so this walk still sees every
 * link of the chain one hop at a time and its cap keeps counting links,
 * not lookups. A hop that is not itself a symlink ends the chain, and
 * because every hop is already placed physically the far end reported
 * is where the chain actually ends, dangling or not, however many links
 * sit in between and whether each target is spelled relative or
 * absolute. Nothing on this path goes through a lexical normalisation:
 * an earlier version handed an
 * absolute target back verbatim and ran the final hop through
 * `resolveDeepestExisting`, so `oracle -> <root>/sub/../name` (the same
 * shape as the relative one, spelled absolutely) was collapsed to
 * `<root>/name`, read as contained, and linked through; and its walk-up
 * on a failed lookup re-joined the popped components onto the deepest
 * existing prefix with `path.join`, so a `..` after a component that
 * could not be placed (a dangling link, an unreadable directory) was
 * collapsed lexically and the answer again differed by whether the
 * out-of-root path that component named happened to exist.
 *
 * The walk is capped at `MAX_LINK_SOURCE_HOPS` links, and the cap is
 * decided on the far side of the last link it follows: a chain of
 * exactly that many links is walked to its end and judged there, one
 * link more is refused. An earlier version followed the cap's worth of
 * links but never looked at where the last one landed, so a chain of
 * exactly cap length came back `undefined` while both its neighbours
 * resolved, and the caller's fallback for that one length re-opened the
 * existence disclosure this function closes. A cycle among the hops
 * (`a` -> `b` -> `a`) never terminates on its own, and neither
 * `lstatSync` nor `readlinkSync` -- unlike `fs.realpathSync` or
 * `fs.statSync`, both of which fully resolve a path and so surface the
 * OS's own `ELOOP` for a genuine cycle -- ever traverses far enough to
 * hit that error by itself, since each reads only its OWN argument
 * without following it. Hitting the cap, or a hop whose directory part
 * cannot be placed (`resolvePhysicalLocation` returns `undefined`),
 * returns `undefined` rather than a best-effort path: the caller must
 * refuse the link without ever running the containment check on a
 * half-resolved chain, since disclosing "contained" vs. "not" for an
 * unresolvable target would itself be a return of the same disclosure
 * this function exists to close (see `firstLinkSourceRefusal` in
 * `index.ts`, which refuses such a link outright, with the containment
 * refusal's own non-disclosing wording and without consulting the
 * existence check first). A chain that runs through a procfs is
 * `undefined` as well, whatever the text of its links says
 * (`placeLinkSource`, which is this walk with the cause kept, has the
 * reason).
 *
 * `p` itself, placed physically, when it is not a symlink at all (or
 * cannot be lstat'ed, i.e. does not exist under any spelling): there is
 * no separate "target" to lose track of, and the physical placement
 * only differs from `resolveDeepestExisting` on shapes a `link` value
 * (resolved against its own base, so carrying no `..` of its own) never
 * has.
 *
 * Deliberately narrow rather than folded into `resolveDeepestExisting`
 * itself: that function has other callers (a `--file` target, a link's
 * eventual on-disk destination inside `link-policy.ts`) whose own
 * fallback behaviour -- reporting a dangling final link where it sits
 * rather than where it points -- is what they rely on, and none of them is
 * ever handed a readlink-derived path.
 */
export function resolveLinkSourceTarget(p: string): string | undefined {
  const placement = placeLinkSource(p);
  return "refused" in placement ? undefined : placement.target;
}

/** What `placeLinkSource` answers: the far end of the chain, or why the
 * chain cannot be placed. */
export type LinkSourcePlacement =
  { target: string } | { refused: UnplacedReason };

/**
 * `resolveLinkSourceTarget` with the cause kept: the far end of `p`'s
 * own symlink chain, or the reason the chain cannot be placed
 * (`link loop`, `.. after an unplaced component`, `proc magic link`).
 * The walk and its rules are described on `resolveLinkSourceTarget`,
 * which is this function with the reason dropped.
 *
 * One refusal is decided here and not by the placement rule: a chain
 * that runs through a procfs (`liesInProcfs`). The walk places a link
 * by the text `readlink` returns for it, and for a link of a procfs
 * that text is not where the kernel goes: `/proc/<pid>/fd/<n>` is
 * followed by handle, so the descriptor of a removed directory is live
 * while its text names nothing, or names some other directory that was
 * created at the old path since, and `/proc/<pid>/root` and
 * `/proc/<pid>/cwd` are followed into another process's view of the
 * filesystem. A chain placed on such a text can read as inside a root
 * the kernel leaves through it. So the chain is refused, not placed,
 * as soon as one of its hops lies in a procfs (checked here, on every
 * hop's own location, the last one included) or the placement of a hop
 * would have to follow a link of a procfs as a directory component
 * (checked in `placeComponents`). The refusal does not depend on
 * whether the text and the kernel happen to agree at this moment, nor
 * on whether the path exists.
 *
 * The cause is for a caller that reports to the operator about the
 * operator's own tree (the untracked sync's warning). The refusal of a
 * `link` value named by repository content keeps its one wording for
 * every unplaceable chain (`firstLinkSourceRefusal`): which of these
 * reasons applies can depend on what exists outside the root.
 */
export function placeLinkSource(p: string): LinkSourcePlacement {
  let placed = placePhysical(p);
  // `hop` counts the links followed so far. Every iteration first
  // decides `current` itself (not a symlink: the chain ends here, and
  // the cap has nothing to say about it), so the cap is only ever
  // applied to a link that would be one more than `MAX_LINK_SOURCE_HOPS`
  // deep: a chain of exactly that many links is decided on its far end.
  for (let hop = 0; ; hop++) {
    if ("refused" in placed) return placed;
    const current = placed.location;
    if (liesInProcfs(current)) return { refused: "proc magic link" };
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(current);
    } catch (err) {
      if (isELOOP(err)) return { refused: "link loop" };
      return { target: current };
    }
    if (!lst.isSymbolicLink()) return { target: current };
    // The hop cap was reached without the chain ending: functionally
    // the same as a genuine `ELOOP`, and refused the same non-disclosing
    // way.
    if (hop >= MAX_LINK_SOURCE_HOPS) return { refused: "link loop" };
    let rawTarget: string;
    try {
      rawTarget = fs.readlinkSync(current);
    } catch (err) {
      if (isELOOP(err)) return { refused: "link loop" };
      return { target: current };
    }
    placed = placePhysical(linkHopSpelling(current, rawTarget));
  }
}

/** The path one symlink hop names, as a plain string: an absolute
 * target as it is, a relative one spliced onto the link's own directory
 * (never through `path.join`/`path.resolve`, which collapse a `..`
 * lexically; see `resolveLinkHop`). */
function linkHopSpelling(linkPath: string, rawTarget: string): string {
  return path.isAbsolute(rawTarget)
    ? rawTarget
    : `${path.dirname(linkPath)}${path.sep}${rawTarget}`;
}

/**
 * Where one symlink hop lands: `rawTarget` (what `readlinkSync` returned
 * for the link at `linkPath`) placed the way the filesystem itself would
 * follow it, rather than the way a lexical `path.resolve` would spell it.
 * The two differ exactly when the target's own path crosses a symlinked
 * directory component with `..`: `sub/../name` with `sub` -> `/outside/dir`
 * is `/outside/name` to the OS (`..` climbs from where `sub` POINTS), but
 * `path.resolve` collapses it to `<root>/name` before anything is ever
 * looked up, so a link naming an out-of-root target through that shape
 * was judged on an in-root spelling that does not exist: contained, and
 * then existence-checked on the real chain, which is the disclosure and
 * the containment escape the walk above exists to close. A relative
 * target is spliced onto the link's own directory as a plain string
 * (never through `path.join`/`path.resolve`, both of which collapse
 * `..` lexically first) and an absolute target is taken as it is; both
 * then go through the one physical resolver, `resolvePhysicalLocation`,
 * which places the directory part component by component and
 * re-appends the last component verbatim, so the walk above still sees
 * every link of the chain one hop at a time. An absolute target is NOT
 * exempt: `<root>/sub/../name` carries the same `..` through the same
 * symlinked component, and handing it back verbatim (as an earlier
 * version did) left the final placement to a lexical resolver.
 *
 * `undefined` when the directory part cannot be placed: a `..` that
 * would climb from a component the filesystem could not resolve, a
 * cycle among the ancestor components, or a link of a procfs among
 * them (`resolvePhysicalLocation`'s docblock has the rule). That is the
 * same unresolvable-chain answer the walk gives for a cycle among the
 * hops themselves, so the caller refuses without ever running a
 * containment check on a half-resolved path.
 */
export function resolveLinkHop(
  linkPath: string,
  rawTarget: string,
): string | undefined {
  return resolvePhysicalLocation(linkHopSpelling(linkPath, rawTarget));
}

/**
 * The one physical resolver for any path that came out of `readlinkSync`
 * (or was spliced from one): where the filesystem itself would take `p`,
 * with `p`'s last component re-appended verbatim and never followed.
 * `undefined` when `p` cannot be placed under the one rule this
 * function exists to enforce:
 *
 *   a `..` is only ever applied to a prefix that resolved physically.
 *
 * The directory part is walked component by component from the
 * filesystem root. A name is looked up with `lstatSync` under the
 * physical prefix so far; a symlink found there is read and its target
 * placed by this same walk (relative to the prefix it sits in, or from
 * the root when absolute), and the walk continues from wherever that
 * target ended up, exactly as the OS follows a symlinked directory
 * component. A `..` climbs one level from the physical prefix. A
 * component that cannot be looked up (`ENOENT`, `ENOTDIR`, `EACCES`,
 * anything else) marks the rest of the path as unplaced: the remaining
 * names are appended verbatim, so a dangling directory part still
 * reports where it would sit (`/outside/no-dir/missing` for a target
 * whose `no-dir` does not exist), but a `..` anywhere after that point
 * makes the whole placement `undefined`, since climbing from a
 * component the filesystem could not resolve would be exactly the
 * lexical collapse (`dang/../x` with `dang` a dangling link to
 * `/outside/gone`: `<root>/x` if collapsed, `/outside/x` to the OS once
 * `gone` exists) that lets the answer differ by whether an out-of-root
 * path happens to exist. A cycle among the symlinked components (more
 * than `MAX_LINK_SOURCE_HOPS` links followed inside one placement, or
 * the OS's own `ELOOP`) is `undefined` for the same reason. So is a
 * directory component that is a link of a procfs (`liesInProcfs`): its
 * `readlink` text is not where the kernel goes (`placeLinkSource`), so
 * it is not followed at all.
 *
 * Never `path.join`, `path.resolve`, or the JavaScript `fs.realpathSync`
 * (which normalises with `path.resolve` first and splices link targets
 * with it too): each of those collapses a `..` lexically before the
 * filesystem is consulted, which is the one thing this function exists
 * not to do. `fs.realpathSync.native` (libc `realpath(3)`) walks
 * physically but throws with no partial answer, so a dangling directory
 * part would have to be walked up from `p`'s own spelling anyway; this
 * walk simply does the whole placement itself with the same primitives
 * (`lstat`, `readlink`) the OS's own lookup uses.
 *
 * A relative `p` is walked from the process's current directory, whose
 * own components are placed by the same walk; every caller in this
 * package passes an absolute path.
 */
export function resolvePhysicalLocation(p: string): string | undefined {
  const placed = placePhysical(p);
  return "refused" in placed ? undefined : placed.location;
}

/** A placement the rule on `resolvePhysicalLocation` refuses, with the
 * reason. */
interface RefusedPlacement {
  refused: UnplacedReason;
}

/** `resolvePhysicalLocation` with the cause kept: the placement of `p`,
 * or why the rule refuses it. */
function placePhysical(p: string): { location: string } | RefusedPlacement {
  const { root, components } = splitPath(
    path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`,
  );
  if (components.length === 0) return { location: root };
  const last = components[components.length - 1];
  const budget = { links: 0 };
  if (last === "..") {
    const climbed = placeComponents(root, components, budget);
    if ("refused" in climbed) return climbed;
    return { location: climbed.location };
  }
  const placed = placeComponents(root, components.slice(0, -1), budget);
  if ("refused" in placed) return placed;
  return { location: appendComponent(placed.location, last) };
}

/** `p` split into its filesystem root and its components, with empty
 * components and `.` dropped and nothing else touched: `..` stays a
 * component, since only the physical walk may decide what it climbs
 * from. */
function splitPath(p: string): { root: string; components: string[] } {
  const root = path.parse(p).root;
  return { root, components: splitComponents(p.slice(root.length)) };
}

/** The components of a rootless path string, empty ones and `.` dropped
 * and nothing else touched. */
function splitComponents(p: string): string[] {
  return p
    .split(path.sep)
    .filter((component) => component !== "" && component !== ".");
}

/** `name` appended under `dir` as a plain string: `dir` is a physical
 * location and `name` a single component that is never `..` or `.`, so
 * there is nothing for a lexical join to collapse and none is used. */
function appendComponent(dir: string, name: string): string {
  return dir.endsWith(path.sep) ? `${dir}${name}` : `${dir}${path.sep}${name}`;
}

/** Where `components` land when walked from the physical directory
 * `start` (the rule is on `resolvePhysicalLocation`): `location` is the
 * placement, `placed` whether every component resolved physically
 * (`false` once a component could not be looked up, after which the
 * rest was appended verbatim). `budget` counts the symlinks followed
 * across the whole placement, recursion included, so a cycle among the
 * components cannot recurse forever. A placement the rule refuses comes
 * back as the reason instead: a `..` after an unplaced component, a
 * cycle, or a link of a procfs that would have to be followed as a
 * directory component (`placeLinkSource` says why that one is never
 * followed). */
function placeComponents(
  start: string,
  components: readonly string[],
  budget: { links: number },
): { location: string; placed: boolean } | RefusedPlacement {
  let current = start;
  let placed = true;
  for (const component of components) {
    if (component === "..") {
      // The rule: never climb from a prefix that did not resolve.
      if (!placed) return { refused: ".. after an unplaced component" };
      current = path.dirname(current);
      continue;
    }
    if (!placed) {
      current = appendComponent(current, component);
      continue;
    }
    const candidate = appendComponent(current, component);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      if (isELOOP(err)) return { refused: "link loop" };
      placed = false;
      current = candidate;
      continue;
    }
    if (!lst.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    if (liesInProcfs(candidate)) return { refused: "proc magic link" };
    if (++budget.links > MAX_LINK_SOURCE_HOPS) return { refused: "link loop" };
    let rawTarget: string;
    try {
      rawTarget = fs.readlinkSync(candidate);
    } catch (err) {
      if (isELOOP(err)) return { refused: "link loop" };
      placed = false;
      current = candidate;
      continue;
    }
    const target = path.isAbsolute(rawTarget)
      ? splitPath(rawTarget)
      : { root: current, components: splitComponents(rawTarget) };
    const landed = placeComponents(target.root, target.components, budget);
    if ("refused" in landed) return landed;
    current = landed.location;
    placed = landed.placed;
  }
  return { location: current, placed };
}

/**
 * Every spelling of `p` the isolation-escape scan (`escapingRootMentions`
 * below) recognizes as "the same path": `p` itself resolved
 * (`path.resolve`), its realpath (`resolveDeepestExisting`, in case `p`
 * is itself reached through a symlink or has a symlinked ancestor -- the
 * two can differ), and for each of those the variant with every space
 * backslash-escaped (`\ `), the shell's own way of embedding a space in
 * an unquoted token. A quoted spelling (`'/abs/my repo'`, `"/abs/my
 * repo"`) needs no entry of its own: quoting wraps a substring, it does
 * not change it, so the plain (unescaped) spelling with a real space
 * still occurs inside a quoted run built from it.
 */
function pathSpellings(p: string): string[] {
  const resolved = path.resolve(p);
  const real = resolveDeepestExisting(resolved);
  const spellings = new Set<string>();
  for (const spelling of [resolved, real]) {
    spellings.add(spelling);
    spellings.add(spelling.replace(/ /g, "\\ "));
  }
  return [...spellings];
}

/**
 * True when `ch` can continue the NAME of a path component: the POSIX
 * portable filename character set (`A-Z a-z 0-9 . _ -`, the characters
 * a portable filename is guaranteed to carry), plus every non-ASCII
 * character, since those are filename characters too and the shell's
 * word lexing gives none of them any meaning of its own.
 */
function continuesComponentName(ch: string): boolean {
  return /[A-Za-z0-9._-]/.test(ch) || ch.charCodeAt(0) > 0x7f;
}

/**
 * The index of the first character after the run of `\`+newline pairs
 * that starts at `index`. `sh` DELETES such a pair (a line
 * continuation) before it lexes the word, so a decision about what
 * follows a spelling is made on what follows the pair, not on the
 * pair itself.
 */
function skipLineContinuations(text: string, index: number): number {
  let i = index;
  while (text[i] === "\\" && text[i + 1] === "\n") i += 2;
  return i;
}

/**
 * True when `ch` starts an ANSI-C (`$'...'`) numeric escape that can
 * decode to a path separator: `x` (`\xHH`), `u`/`U`
 * (`\uHHHH`/`\UHHHHHHHH`) and an octal digit `0`-`7` (`\NNN`, one to
 * three digits) each name a byte or code point by its numeric value,
 * and `/` (0x2f) is reachable through any of them. A named escape like
 * `\n` or `\t` decodes to a fixed character that is never `/`, so it
 * is not included here and stays an in-word escape.
 */
function startsAnsiCNumericEscape(ch: string): boolean {
  return ch === "x" || ch === "u" || ch === "U" || (ch >= "0" && ch <= "7");
}

/**
 * True when a spelling that ends at `index` is a mention of the path
 * it spells. The rule enumerates what CONTINUES a path word, not what
 * terminates one: the match is a mention unless the text continues the
 * path word with a further NAME character there. Provenance: POSIX
 * shell word lexing, because the scanned string is handed to `sh -c`
 * (`exec.ts`) and the shell's own lexing is the contract this scan has
 * to match, plus the POSIX portable filename character set for what a
 * component name may carry.
 *
 * A path word is CONTINUED at `index` by:
 *
 * - a portable filename character (`[A-Za-z0-9._-]`), plus any
 *   non-ASCII character, since those are filename characters too --
 *   the spelling is then the prefix of a DIFFERENT path and NOT a
 *   mention;
 * - `/`, a further component: still a mention, since `<root>/pkg`
 *   names the root;
 * - `\` followed by any character other than `/`, a newline, or an
 *   ANSI-C numeric-escape starter (`x`, `u`, `U`, or an octal digit
 *   `0`-`7`, see below): an escaped character inside the SAME word,
 *   as in the sibling `<root>\ backup`, so NOT a mention;
 * - `\` followed by a newline followed by a continuation: the shell
 *   deletes the `\`+newline pair, so the decision is made on what
 *   follows the pair (`<root>\`+newline+`/pkg` is a mention,
 *   `<root>\`+newline+`-backup` is not).
 *
 * `\` followed by `/` is a SEPARATOR rather than an escaped character
 * inside the word: every POSIX shell reads `\/` as `/`, so
 * `<root>\/pkg` names `<root>/pkg` and is a mention.
 *
 * `\` followed by `x`, `u`, `U`, or an octal digit (`0`-`7`) ALSO ends
 * the word, over-refusing in the safe direction. Provenance: bash/dash
 * `$'...'` (ANSI-C) quoting decodes `\xHH` and `\uHHHH`/`\UHHHHHHHH`
 * (hex) and `\NNN` (one to three octal digits) by numeric value, and
 * `/` (0x2f) is reachable through any of the three (`\x2f`, `/`,
 * `\057`), so `$'<root>\x2fpkg'` reaches `<root>/pkg` exactly as
 * `<root>/pkg` itself does. The scan does not decode the escape --
 * that would mean modelling `$'...'` quoting in full -- so it treats
 * the whole class as a boundary instead: a spelling like
 * `$'<root>\x71pkg'` (`\x71` decodes to `q`, not a separator) is also
 * refused even though the shell reaches a SIBLING there, the same
 * over-refusal trade the rest of this rule already makes. A form this
 * does not model -- a `$'...'` escape that decodes a root CHARACTER
 * rather than the separator, e.g. `$'/x/re\x70o/pkg'`, or a
 * `\c`-style control escape, which cannot decode to a separator
 * either -- is a residual, named on `escapingRootMentions` below.
 *
 * Everything else terminates the word and therefore marks a boundary:
 * the end of the text, whitespace, either quote, every POSIX operator
 * character (`|`, `&`, `;`, `<`, `>`, `(`, `)` and a backtick), `$`,
 * and punctuation such as `,`, `=`, `:`, `#`, `!`, `*`, `?`, `{`, `}`,
 * `[`, `]` and `~`.
 *
 * Enumerating the continuations rather than the terminators is what
 * makes the decision total: a character nobody thought of lands in
 * "terminates the word", so an unforeseen spelling OVER-refuses (a
 * refusal that names itself and carries two remedies) instead of
 * silently reaching the real tree. The same trade costs a sibling
 * named with a character outside the portable set (`<root>~`, the
 * likeliest real hit -- an editor's own backup-directory convention --
 * and `<root>@2`) a false refusal. The scan also reads raw text rather
 * than shell semantics, so a mention sitting in a here-doc body, or
 * anywhere else the root's spelling occurs as DATA rather than as a
 * path the shell would actually resolve, is refused the same way; so
 * is a single-quoted `'<root>\`+newline+`/pkg'`, where the shell does
 * NOT delete the `\`+newline pair (single quotes suspend backslash
 * processing entirely) even though this scan's separator pattern
 * tolerates one there.
 *
 * The `\` rules come from the shell's lexing, and an `--env` VALUE is
 * NOT shell-processed (it reaches the child as an environment entry,
 * and a `\` inside an expanded parameter stays literal), so the same
 * widening over-refuses an env value naming a directory whose own name
 * carries a literal backslash (`<root>\/pkg` as a path, not as a
 * separator) by design; the remedies `ISOLATION_ESCAPE_ENV_FIX_HINT`
 * already names apply to it unchanged.
 *
 * This decision is ROOT-only. It used to also decide the SCRATCH-ROOT
 * spelling that the `--log-dir` exemption in `escapingRootMentions`
 * matches, gated by an `ansiCIsBoundary` parameter that widened only
 * the `\`+ANSI-C sub-rule above for the root and narrowed it for the
 * scratch match. That per-character carve-out closed
 * one shape (an ANSI-C starter right after a `--log-dir` spelling could
 * no longer manufacture an exempt region reaching past it) but left the
 * REST of this function's boundary decision wide for the scratch match
 * too: every character `continuesComponentName` does not recognize --
 * not only the true shell word enders, but also a filename-legal
 * character outside the POSIX-portable set (`@`, `~`, `,`, `=`, `{`,
 * `?`) and `$`, which starts an expansion this scan does not model --
 * still ended the scratch match there. A sibling of the log dir whose
 * name continues the log dir's own spelling with one of those
 * characters (`<root>/l@2/y.js` beside `--log-dir <root>/l`) then read
 * as ending the exemption's match at the same boundary, and the
 * exemption swallowed the sibling, and the root mention underneath it,
 * right along with the log dir itself. The scratch
 * match now has its own function, `isScratchPathBoundaryAt` below,
 * which owns the WHOLE boundary decision instead of sharing this one
 * through a parameter. That function has since been narrowed again,
 * past an enumerated "hard ender" set that still under-refused a
 * quoted sibling (see its own docblock for the current, closed rule).
 */
function isPathBoundaryAt(text: string, index: number): boolean {
  const i = skipLineContinuations(text, index);
  if (i >= text.length) return true;
  const ch = text[i];
  if (ch === "/") return true;
  if (ch === "\\") {
    // A `\`+newline pair is already skipped above, so a `\` here
    // either escapes the `/` of a separator, starts an ANSI-C numeric
    // escape that may decode to one, or escapes a character inside the
    // word. A trailing `\` escapes nothing, so the word ends.
    const next = text[i + 1];
    if (next === undefined || next === "/") return true;
    return startsAnsiCNumericEscape(next);
  }
  return !continuesComponentName(ch);
}

/**
 * The boundary decision for the SCRATCH-ROOT spelling only -- the
 * `--log-dir` value `escapingRootMentions` matches to decide its own
 * exemption -- replacing `isPathBoundaryAt`'s rule rather than sharing
 * it through a parameter (the parameter this function
 * replaces, and the shape closing it fixes, are on `isPathBoundaryAt`'s
 * own docblock). `isPathBoundaryAt`'s WIDE rule is right for the ROOT's
 * own over-refusing match: everything that is not a portable filename
 * character ends the word there, on purpose, so an unforeseen spelling
 * over-refuses instead of silently reaching the real tree. That same
 * width is wrong here, where ending the SCRATCH match validates an
 * EXEMPTION rather than a refusal, and the exemption exists for exactly
 * one shape: the isolation copy at `<log-dir>/wt-<uuid>/wt`, which
 * always continues with a FURTHER path component. The scratch match
 * therefore ends here ONLY at one of four terminators: a `/`; a
 * backslash-escaped `/` (`\/`, the same separator spelling
 * `isPathBoundaryAt` accepts); a backslash-newline pair (deleted by
 * `skipLineContinuations` before this function ever looks at `ch`)
 * followed by one of those two; or the end of the text.
 *
 * This is deliberately NOT a claim about where a shell word
 * terminates. An earlier version of this function accepted the
 * shell's own separator set (space, tab, newline, `|`, `&`, `;`, `<`,
 * `>`, `(`, `)`) on that theory, but every one of those characters is
 * also a legal filename character once quoted: a sibling directory
 * named `<log-dir> 2`, `<log-dir>&2`, `<log-dir>(2` or `<log-dir>;2`
 * reads as a complete shell word inside a double- or single-quoted
 * command (`"<log-dir> 2/y.js"`), so treating any of those characters
 * as ending the scratch match exempted the sibling -- and the root
 * mention underneath it -- right along with the log dir itself: the
 * halt this narrowing closes, `-l <root>/l` beside a test command
 * naming `node "<root>/l 2/y.js"`. No enumerable set of "hard" word
 * enders closes this, because a quote (or a bare, unquoted use of the
 * same character as a literal filename byte) makes every shell
 * separator character a legal filename character somewhere. Accepting
 * only `/`, `\/`, and end of text sidesteps the problem instead of
 * enumerating around it: none of those three spellings is ever itself
 * a filename character, so accepting them can never manufacture an
 * exempt region a sibling name rides through.
 *
 * Every other character rejects the match instead, protecting the
 * exemption with the same over-refusal trade `isPathBoundaryAt` makes
 * for the root's own direct scan: a bare `--log-dir` mention followed
 * by anything other than a further path component -- a space, an
 * operator, a quote (bare or around a continuing sibling name), or any
 * other character -- no longer validates the exemption, so the region
 * underneath it is scanned and reported like any other unexempted
 * mention. In general, a bare log-dir mention followed by ANYTHING
 * other than one of the four terminators above now over-refuses (the
 * general rule this narrowing adopts); the ANSI-C-escape and
 * bare-quoted-mention cases the previous, ender-based rule named as
 * residuals are two instances of this same general over-refusal, not
 * separate cases (docs/probe.md, `escapingRootMentions` below, CHANGELOG).
 */
function isScratchPathBoundaryAt(text: string, index: number): boolean {
  const i = skipLineContinuations(text, index);
  if (i >= text.length) return true;
  const ch = text[i];
  if (ch === "/") return true;
  return ch === "\\" && text[i + 1] === "/";
}

/**
 * The end index of the path word that starts before `start` and
 * continues from it, decided by the same continuation rule as
 * `isPathBoundaryAt`: name characters and `/` extend it, a `\` and the
 * character after it are one unit (a deleted `\`+newline pair, or an
 * escaped character inside the word, so the `\ ` of a space-escaped
 * path does not read as the end), and a trailing `\` escapes nothing
 * and ends it. A `\` followed by an ANSI-C numeric-escape starter
 * (`x`, `u`, `U`, or an octal digit `0`-`7`) is the same kind of
 * truncation as a trailing `\`: the reported region ends before the
 * `\`, not after the decoded byte the scan does not compute. Used to
 * report the ACTUAL region matched (the root spelling plus the path
 * text that follows it, e.g. `<root>/pkg`) instead of only the bare
 * root, which reads as if the command had named the root itself. A
 * component carrying a character outside the portable set truncates
 * the REPORTED region there; what is refused, and the remedies named
 * with it, are unaffected.
 */
function pathRegionEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined || startsAnsiCNumericEscape(next)) break;
      i += 2;
      continue;
    }
    if (ch !== "/" && !continuesComponentName(ch)) break;
    i++;
  }
  return i;
}

/**
 * `s` with every regular-expression metacharacter escaped, so a
 * spelling matches only itself: a repository root may contain any of
 * them (`/x/re.po`, `/x/a+b`, `/x/pkg (old)`, `/x/[wip]`), and an
 * unescaped `.` would match any character at that position (a sibling
 * `/x/reXpo` reading as a mention of `/x/re.po`), while an unescaped
 * `(` or `[` would not compile at all.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/**
 * A `\` immediately followed by a newline, zero or more times, as a
 * regex fragment: the shell DELETES such a pair (a line continuation)
 * before it lexes the word, so one may sit anywhere inside a separator
 * run without changing the directory the path reaches. Each repetition
 * is anchored on the `\`, so no two positions in the pattern can claim
 * the same pair.
 */
const LINE_CONTINUATIONS = String.raw`(?:\\\n)*`;

/** One separator plus any line continuations after it: a `/` that may
 * itself be backslash-escaped, since a shell reads `\/` as `/`. */
const SEPARATOR = String.raw`\\?/` + LINE_CONTINUATIONS;

/**
 * What one `/` in a spelling matches: a run of one or more separators,
 * each optionally backslash-escaped and each able to carry line
 * continuations around it, with any number of `.` ("this directory")
 * segments among them, so `<root>//pkg`, `<root>/./pkg`,
 * `<parent>\/<base>/pkg` and `<parent>\`+newline+`/<base>/pkg`, which
 * all reach the same directory as `<root>/pkg`, are matched as
 * mentions of it. A `..` segment is deliberately not in here: it names
 * a DIFFERENT directory, so accepting one would mean normalising the
 * path rather than matching its spelling (named as a residual on
 * `escapingRootMentions`).
 *
 * Matching this against a long run of separators that never completes
 * a spelling backtracks, so the scan's worst case is quadratic in the
 * length of the scanned text; the text is this run's own operator-
 * supplied `-t`/`--pre`/`--env` string, not attacker input, so no
 * length cap is imposed on it.
 */
const PATH_SEPARATOR_PATTERN =
  LINE_CONTINUATIONS +
  `(?:${SEPARATOR})+` +
  `(?:${String.raw`\.`}${LINE_CONTINUATIONS}(?:${SEPARATOR})+)*`;

/**
 * A matcher for one spelling: every character matched literally
 * (`escapeRegExp`) except the separators, which tolerate the noise
 * above. Global, so `matchedRegions` can walk every occurrence, and
 * case-insensitive when the root's filesystem resolves a miscased
 * spelling to the same directory -- which lets the scan run over the
 * ORIGINAL text, so every index it reports is an index into the
 * spelling the command actually used.
 */
function spellingMatcher(spelling: string, caseInsensitive: boolean): RegExp {
  const source = spelling
    .split("/")
    .map(escapeRegExp)
    .join(PATH_SEPARATOR_PATTERN);
  // Keep the flag as an independently observable input when a mutation
  // replaces the conditional below with a constant during a typechecked run.
  void caseInsensitive;
  return new RegExp(source, caseInsensitive ? "gi" : "g");
}

/** One occurrence of a spelling in the scanned text. */
interface SpellingMatch {
  start: number;
  end: number;
}

/**
 * Every occurrence of any of `spellings` in `text` that ends at a path
 * boundary, spelling by spelling and, within one spelling, left to
 * right. Each spelling is an absolute path, so its matcher always
 * consumes at least the leading separator and the walk always
 * advances. `isBoundaryAt` decides what ends a match: `escapingRootMentions`
 * passes `isPathBoundaryAt` for the ROOT spelling (the over-refusing
 * wide rule) and `isScratchPathBoundaryAt` for the SCRATCH-ROOT
 * spelling (the narrow rule that keeps an exempt region from being
 * manufactured past a filename-legal or expansion-starting character,
 * see that function's docblock) -- two whole, independent decisions
 * now rather than one shared rule gated by a flag.
 */
function matchedRegions(
  text: string,
  spellings: string[],
  caseInsensitive: boolean,
  isBoundaryAt: (text: string, index: number) => boolean,
): SpellingMatch[] {
  const found: SpellingMatch[] = [];
  for (const spelling of spellings) {
    if (spelling.length === 0) continue;
    const matcher = spellingMatcher(spelling, caseInsensitive);
    let match: RegExpExecArray | null;
    while ((match = matcher.exec(text)) !== null) {
      const end = match.index + match[0].length;
      if (isBoundaryAt(text, end)) {
        found.push({ start: match.index, end });
      }
    }
  }
  return found;
}

/** `s` with the case of every letter flipped, used to probe the
 * filesystem below; characters with no other case are kept. */
function swapCase(s: string): string {
  let out = "";
  for (const ch of s) {
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (ch !== upper && upper.length === ch.length) out += upper;
    else if (ch !== lower && lower.length === ch.length) out += lower;
    else out += ch;
  }
  return out;
}

const caseInsensitiveByDir = new Map<string, boolean>();

/**
 * True when `dir` can be reached through a differently-cased spelling
 * of its own path, measured rather than assumed: `dir` is stat'ed
 * again under the case-flipped spelling of its whole absolute path and
 * the two are compared by device and inode. macOS's default APFS
 * volume and Windows answer true here; a case-sensitive volume answers
 * false because the flipped spelling does not resolve at all (ENOENT),
 * and so does a path with no letter to flip and any other stat error
 * -- false meaning "match exactly", the conservative answer, which
 * never reports a mention the exact rule would not report anyway.
 * Memoized per resolved directory: the answer is a property of the
 * volume `dir` sits on, and the scan below asks once per channel.
 */
export function isCaseInsensitiveFilesystem(
  dir: string,
  statSync: (path: string) => Pick<fs.Stats, "dev" | "ino"> = fs.statSync,
): boolean {
  const key = path.resolve(dir);
  const cached = caseInsensitiveByDir.get(key);
  if (cached !== undefined) return cached;
  let insensitive = false;
  try {
    const swapped = swapCase(key);
    if (swapped !== key) {
      const own = statSync(key);
      const other = statSync(swapped);
      insensitive = own.dev === other.dev && own.ino === other.ino;
    }
  } catch {
    insensitive = false;
  }
  caseInsensitiveByDir.set(key, insensitive);
  return insensitive;
}

/**
 * Whether mentions of `scratchRoot` may be exempted from the scan for
 * `root`: only when the scratch root is a PROPER descendant of the
 * root, compared on both sides' realpaths the way every other consumer
 * of `isPathContained` compares.
 *
 * `isPathContained` alone is not the test, because it also answers
 * true for the root ITSELF (`path.relative` returns `""`): a
 * `--log-dir` pointed AT the repository root (or above it, which
 * `isPathContained` does reject) would then exempt every mention of
 * the root and pass a command that escapes as plainly as
 * `cd '<root>/pkg' && node t.js`. The exemption exists for the
 * isolation copy at `<log-dir>/wt-<uuid>/wt`; with `--log-dir` AT the
 * root the exemption would have to swallow the root itself, so it is
 * not granted at all and such a mention is refused, with the same two
 * remedies the message already names.
 */
function exemptsScratchRoot(root: string, scratchRoot: string): boolean {
  const realRoot = resolveDeepestExisting(path.resolve(root));
  const realScratch = resolveDeepestExisting(path.resolve(scratchRoot));
  return realScratch !== realRoot && isPathContained(realRoot, realScratch);
}

/**
 * Every mention of `root` in `text`: each region of `text` that spells
 * `root` literally (see `pathSpellings` for the spellings recognized
 * and `spellingMatcher` for the separator noise tolerated inside one),
 * ends at a path boundary, and does not sit inside a mention of
 * `scratchRoot`. The returned strings are the matched REGIONS as the
 * text spells them (the root spelling plus any deeper path text after
 * it, e.g. `<root>/pkg`), deduplicated, empty when `root` is not
 * mentioned at all.
 *
 * `setup.ts` refuses `-i worktree`'s test command, `--pre`, and the
 * VALUE half of every `--env NAME=VALUE` against this. The rule reads
 * the raw text instead of tokenising it or parsing a shell command: an
 * absolute path under `root` spells `root` out whatever quoting,
 * escaping, `=`-form or wrapper surrounds it, and a path outside
 * `root` never spells it, so nothing outside the root is flagged.
 * Five things shape the match itself:
 *
 * - the match needs a boundary only at its END, not at its START: a
 *   longer path that merely CONTAINS the root's spelling somewhere
 *   inside it (a bind mount or backup mirror at `/mnt/backup<root>/pkg`
 *   or `/mnt/host<root>/...`) is refused too, and the reported region
 *   begins at the root's own spelling, not at the start of the longer
 *   path;
 * - separator noise inside a spelling is tolerated, so `<root>//pkg`,
 *   `<root>/./pkg`, `<parent>\/<base>/pkg` and
 *   `<parent>\`+newline+`/<base>/pkg` are mentions of `root`
 *   (`spellingMatcher`);
 * - a match is a mention unless the text CONTINUES the path word with
 *   a further name character there (`isPathBoundaryAt`, which
 *   enumerates the continuations rather than the terminators): a
 *   further component (`<root>/pkg`, `<root>\/pkg`,
 *   `<root>\`+newline+`/pkg`) keeps it a mention, while a sibling
 *   whose name merely starts with the root (`<root>2`,
 *   `<root>-backup`, `<root>\ backup`, `<root>\`+newline+`-backup`)
 *   is NOT a mention of `root`;
 * - on a case-insensitive filesystem (measured, see
 *   `isCaseInsensitiveFilesystem`; `caseInsensitive` overrides the
 *   measurement, for tests) the match ignores case, so a miscased but
 *   literal spelling that the filesystem resolves to the same
 *   directory is matched too; on a case-sensitive filesystem the match
 *   stays exact, since a miscased spelling there names a different
 *   path;
 * - a match that starts inside a mention of `scratchRoot` is skipped,
 *   but ONLY when the scratch root is a proper descendant of `root`
 *   (`exemptsScratchRoot`) and only where that scratch mention itself
 *   ends at a path boundary -- so a `--log-dir` pointed inside the
 *   repository (the one case an absolute path under `root`
 *   legitimately names the isolation copy itself, at
 *   `<scratchRoot>/wt-<uuid>/wt`) does not read as an escape, while
 *   `<scratchRoot>rc/x.js`, an unrelated path that merely starts with
 *   those characters, is still reported.
 *
 * The scope is a root path spelled out LITERALLY, IN A FORM THE SCAN
 * MODELS, not "every way a command can reach the real tree". Quoting
 * and backslash escaping AROUND a spelling, `=`-forms, wrappers,
 * separator noise, an ANSI-C (`$'...'`) escape that decodes to a
 * separator AT OR AFTER the end of the root's own spelling
 * (`isPathBoundaryAt`) and, where the filesystem folds case, casing
 * are covered; anything that reaches the root without spelling it out
 * in a form this scan models is a residual. The residuals KNOWN
 * TODAY, which is not a claim that they are all of them (docs/probe.md's
 * `-i worktree` section carries the same list for callers): a path
 * built at run time from a shell variable this tool does not own
 * (`cd "$REPO" && ...`), a command substitution whose own text does
 * not spell the root out (`$(git rev-parse --show-toplevel)`,
 * `$(cat .repo-path)`) -- a substitution that DOES spell it, backticks
 * included, is refused like any other literal spelling, since the
 * backtick that closes it terminates the path word -- or `~`
 * expansion; a RELATIVE path that walks out of the isolation copy via
 * `..`; an absolute path that walks back INTO the root through `..`
 * (`/abs/x/../my repo`), which this scan does not normalise; a
 * spelling broken up from the INSIDE by quoting or backslash escaping
 * (`/x/re"p"o`, `/x/re\po`), or by an ANSI-C escape that decodes a
 * SEPARATOR sitting INSIDE the root's own spelling rather than at its
 * end (`$'<parent>\x2f<base>/pkg'`, where `<parent>/<base>` is the
 * root: the boundary rule only ever widens at the end of an
 * already-matched spelling, not while a match is still forming); for
 * the scratch-root EXEMPTION only, a general over-refusal
 * `isScratchPathBoundaryAt` names on its own docblock: a bare
 * `--log-dir` mention followed by anything other than the four
 * accepted terminators (`/`, `\/`, a backslash-newline pair followed
 * by one of those, or the end of the text) no longer validates the
 * scratch match as complete, so the exemption is refused rather than
 * granted, even where the shell would in fact still reach the
 * isolation copy. Practical shapes this covers: a `--log-dir` mention
 * immediately followed by a shell operator with legitimate isolation
 * traffic after it (`cd <log-dir> && node t.js`); any line ending
 * directly after the mention (LF or CRLF); a mention
 * immediately followed by a comment marker (`<log-dir>#note`); and a
 * mention used as an unquoted `PATH` segment (`PATH=<log-dir>:/usr/bin`,
 * where `:` is not a terminator either). Each of these reaches the
 * real isolation copy exactly as the shell would run it, but is
 * refused anyway, the same over-refusal trade this scan makes
 * everywhere else, applied here to protect the exemption; a spelling
 * broken up by an ANSI-C escape that decodes a root
 * CHARACTER rather than a separator (`$'/x/re\x70o/pkg'`, where
 * `\x70` decodes to `p`), or by a `\c`-style control escape, which
 * cannot decode to a separator either -- the shell reassembles each
 * of these into the root, but the scan does not model what the shell
 * decodes there; a spelling that differs only in unicode
 * normalisation (a decomposed spelling of a composed root, which a
 * filesystem may resolve to the same directory); a wrapper script
 * that itself `cd`s using a path not spelled out in the scanned
 * string; a path reaching `root` only through a symlink alias that is
 * neither `root`'s own as-given spelling nor its realpath; and a
 * repository root containing a character neither spelling represents
 * (e.g. a literal quote inside the path).
 */
export function escapingRootMentions(
  text: string,
  root: string,
  scratchRoot?: string,
  caseInsensitive?: boolean,
): string[] {
  const ignoresCase =
    caseInsensitive ?? isCaseInsensitiveFilesystem(path.resolve(root));

  // The scratch root is matched with the SAME construction as the root
  // and its matches are SKIPPED rather than removed from the text: the
  // scan runs over the original `text` throughout, so every index below
  // indexes the spelling the command actually used. It is matched with
  // its OWN boundary rule (`isScratchPathBoundaryAt`), narrower than the
  // root's wide one throughout, not only at the ANSI-C sub-rule: a
  // character the root's own rule would treat as ending the word but
  // that a filename may still legally carry, or that starts a shell
  // expansion this scan does not model, must not manufacture an exempt
  // region there either (see that function's docblock for the
  // regression this closes).
  const exempt =
    scratchRoot !== undefined && exemptsScratchRoot(root, scratchRoot)
      ? matchedRegions(
          text,
          pathSpellings(scratchRoot),
          ignoresCase,
          isScratchPathBoundaryAt,
        )
      : [];

  const regions: string[] = [];
  const seen = new Set<string>();
  for (const match of matchedRegions(
    text,
    pathSpellings(root),
    ignoresCase,
    isPathBoundaryAt,
  )) {
    if (exempt.some((e) => match.start >= e.start && match.start < e.end)) {
      continue;
    }
    const region = text.slice(match.start, pathRegionEnd(text, match.end));
    if (seen.has(region)) continue;
    seen.add(region);
    regions.push(region);
  }
  return regions;
}

/**
 * The three channels `setup.ts` scans with `escapingRootMentions`, and
 * the label each one's mention is reported under in the
 * `test_command_escapes_isolation` refusal message. Shared between the
 * message builder and its own pin (`test/probe-refusal-contract.test.ts`)
 * so the two cannot drift apart.
 */
export const ISOLATION_ESCAPE_CHANNEL_LABEL = {
  testCommand: "the test command (-t)",
  pre: "--pre",
  env: (name: string): string => `--env ${name}`,
} as const;

/**
 * The remedy text of the `test_command_escapes_isolation` refusal
 * message for the two COMMAND channels (`-t` and `--pre`), appended
 * after the offending channel(s) and matched region(s): the two fixes
 * (a relative invocation, or `--isolation inplace`) and the
 * runner-binary clause naming `--link`. Exported so its own
 * load-bearing fragments (`--isolation inplace`, `--link`) can be
 * pinned directly, rather than only indirectly through a probe
 * scenario that happens to trigger this message.
 */
export const ISOLATION_ESCAPE_FIX_HINT =
  "Run the command as a relative command from the package directory " +
  "(a relative invocation resolved inside the copy), or pass " +
  "--isolation inplace. An absolute path to a runner binary under the " +
  "root is refused for the same reason; name it relatively, or pass " +
  "its directory to --link so the copy carries it too.";

/**
 * The remedy text for an `--env NAME=VALUE` match, which the command
 * hint above does not fit: an env VALUE is not a command, so "run the
 * command as a relative command" names nothing the caller can do to
 * it, and `--link` is about a runner binary the value need not be.
 * A legitimate directory under the repository root (a cache or output
 * directory, `--env CACHE_DIR=<root>/.cache`) is refused by the same
 * rule, since the tool cannot tell it apart from a path that pulls the
 * run back into the real tree; both share the same two remedies, so
 * they are named here rather than left to the reader.
 */
export const ISOLATION_ESCAPE_ENV_FIX_HINT =
  "Pass the value as a path relative to the package directory (both " +
  "--pre and the test command run with the isolation copy's package " +
  "directory as their cwd, so a relative value resolves inside the " +
  "copy), or pass --isolation inplace. A cache or output directory " +
  "under the root (--env CACHE_DIR=<root>/.cache) is refused by the " +
  "same rule and takes the same two fixes.";

/** The remedy text of the leading-`cd` refusal for the two isolation
 * modes: what a caller does about a test command that starts by leaving
 * the tree the run mutates. Exported only because `setup.ts` builds the
 * refusal message from it; the CLI-level tests pin the message. */
export const TEST_CWD_FIX_HINT =
  "Keep the test command (and any `cd` it begins with) inside the tree " +
  "this run mutates: a `cd` into a subdirectory of it is unaffected. A " +
  "run that has to start elsewhere passes that directory as the " +
  "invocation cwd (--cwd), so the run and the mutation move together.";

/** What `testCommandCwdEscape` reports for one escaped command: the `cd`
 * target as one word with the command's own quotes and backslash escapes
 * removed (the directory the shell would change to, spelled as the
 * command spelled it), and where that directory physically lands. */
export interface TestCwdEscape {
  asSpelled: string;
  target: string;
}

/** `p` in the case the filesystem stores it (`realpath(3)`), or `p`
 * itself when it cannot be placed. */
function canonicalCase(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Characters that end an unquoted shell word. Provenance: the POSIX
 * shell's operator set (`|`, `&`, `;`, `<`, `>`, `(`, `)`) plus
 * whitespace; a backtick is included so an unbalanced command
 * substitution cannot contribute the token, and `$` is deliberately
 * NOT one (it starts an expansion INSIDE a word, which the target
 * reader below refuses on instead of splitting the word). */
const WORD_ENDERS = " \t\n\r|&;<>(`";

/** The only characters a backslash escapes INSIDE double quotes (POSIX):
 * `$`, backtick, `"` and `\`. In front of anything else the backslash
 * stays literal there. (A backslash+newline pair is deleted, handled
 * apart.) */
const DOUBLE_QUOTE_ESCAPABLE = '\\"`$';

/**
 * The `cd` target a test command begins with, as a plain string: `""`
 * for a command that does not begin with a `cd` into a target this
 * reader models, the target otherwise (quotes and backslash escapes
 * removed the way the shell removes them). No general shell parsing, by
 * decision: only the FIRST command of the string is looked at, so a `cd`
 * anywhere else (`npm ci && cd ../other && npm test`) is not seen, and
 * `--pre` is never handed to this reader at all (it runs in its own
 * invocation, so its own `cd` cannot move the test command's cwd).
 *
 * A target is read as one word, in exactly the two shapes a path is
 * written in: one unquoted run (backslashes removed before the
 * characters they escape, a `\`+newline pair deleted as the shell
 * deletes it) or one quoted run. `""` is what every other shape gives:
 * a word that splices a quote into a bare run (`/x/re"p"o`) or glues a
 * quoted run to further text, an unterminated quote, a bare `cd` (no
 * target: the shell's own `$PWD`, which nothing here can know), or `cd -`
 * (the shell's previous directory, same reason). Also undetected, by the same
 * "plain path only" decision: `cd -P <dir>`, `cd -L <dir>` and
 * `cd -- <dir>` (an option word is read as the target, which names no
 * directory), and a subshell `(cd <dir> && ...)` (the command does not
 * begin with `cd`). The caller adds the
 * `~`, `$` and backtick refusals. Each is a residual of this reader, and
 * the refusals it does make are made on targets a human typed as a plain
 * path -- which is the shape the wrong verdict is caused by.
 */
function leadingCdTarget(command: string): string {
  const start = command.search(/\S/);
  if (start === -1 || !command.startsWith("cd", start)) return "";
  const afterCd = command[start + 2];
  if (afterCd !== undefined && !WORD_ENDERS.includes(afterCd)) return "";
  const rest = command.slice(start + 2);
  const offset = rest.search(/\S/);
  if (offset === -1) return "";
  const at = start + 2 + offset;
  const opener = command[at];
  if (opener === "'" || opener === '"') return quotedWord(command, at, opener);
  return unquotedWord(command, at);
}

/** The word quoted by the `opener` at `index`: its contents, with a
 * backslash inside double quotes handled the way the shell handles it
 * there (removed before `$`, backtick, `"`, `\` and a newline, which it
 * escapes, and kept before anything else; a single quote suspends
 * backslash processing entirely). `""` when the quote never closes or
 * when non-whitespace text is glued onto the closing quote or onto a
 * further backslash escape: a word built from more than one quoted or
 * escaped run is not modelled. */
function quotedWord(command: string, index: number, opener: string): string {
  let body = "";
  let i = index + 1;
  while (i < command.length) {
    const ch = command[i];
    if (opener === '"' && ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) return "";
      if (next !== "\n") {
        body += DOUBLE_QUOTE_ESCAPABLE.includes(next) ? next : `\\${next}`;
      }
      i += 2;
      continue;
    }
    if (ch === opener) {
      const after = command[i + 1];
      return after === undefined || WORD_ENDERS.includes(after) ? body : "";
    }
    body += ch;
    i++;
  }
  return "";
}

/** The unquoted word starting at `index`, with every backslash removed
 * and the character after it kept literally (the POSIX rule outside
 * quotes: the backslash is dropped before ANY character, a
 * backslash+newline pair is deleted outright). `""` when a quote opens
 * inside the word (a spliced word, which the shell joins and this reader
 * does not), or `cd -`, which names the shell's previous directory. */
function unquotedWord(command: string, index: number): string {
  let word = "";
  let i = index;
  while (i < command.length) {
    const ch = command[i];
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) break;
      if (next !== "\n") word += next;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') return "";
    if (WORD_ENDERS.includes(ch)) break;
    word += ch;
    i++;
  }
  return word === "-" ? "" : word;
}

/**
 * Whether a test command would run OUTSIDE the tree the run mutates,
 * because it begins by `cd`-ing there (see `leadingCdTarget` for what
 * "begins with a `cd`" covers and what it leaves as a residual).
 * `undefined` when there is nothing to report: the command has no
 * leading `cd` the reader models, its target spells an expansion, the
 * target lands inside `realRoot` (the positive control: `cd` into a
 * subdirectory of the same repository, the invocation cwd itself and
 * `cd` to the root are all inside it), or the target is no directory
 * the tests could run in.
 *
 * That last case is a real branch, not an oversight. A target that is
 * not an existing directory cannot exercise a tree at all: the shell's
 * own `cd` fails, `&&` short-circuits, and the run ends in a red
 * baseline instead of a verdict. So a typoed or miscased path stays out
 * of this refusal (a miscased spelling of the root on a case-sensitive
 * volume names nothing, and the exact-spelling scan above deliberately
 * does not match one either), and only a directory that genuinely
 * exists outside the root -- the one shape that turns the mutation into
 * a no-op while a verdict is still issued -- is refused.
 *
 * The placement is physical (`resolveDeepestExisting`, the one resolver
 * every containment decision here goes through, so both sides of the
 * comparison are placed the same way), and the relative spelling is
 * spliced onto `cwd` as a plain string rather than put through
 * `path.resolve`, so a `..` is applied to where the components before it
 * physically point: `cd ..` from a subdirectory still inside the
 * repository stays in, `cd ../<sibling>` climbs out, and `cd` through a
 * symlinked subdirectory that points out of the repository is out. A
 * target that cannot be placed at all is `undefined`, not a refusal:
 * with no placement there is no containment answer, and the run's own
 * `cd` reaches the same dead end the resolver found.
 *
 * There is no scratch-root exemption here, unlike the `escapingRootMentions`
 * scan: under `-i worktree` the copy lies under a per-run
 * `wt-<uuid>` directory no caller can spell in a command written ahead
 * of the run, while every relative `cd` of such a run is already judged
 * against the source-tree directory the copy's own cwd is mapped from.
 * A command that names the scratch tree by absolute path is therefore
 * naming a directory the run never places its mutant in.
 */
export function testCommandCwdEscape(
  command: string,
  cwd: string,
  realRoot: string,
): TestCwdEscape | undefined {
  const asSpelled = leadingCdTarget(command);
  if (asSpelled === "") return undefined;
  if (asSpelled === "~" || asSpelled.startsWith("~/")) return undefined;
  if (asSpelled.includes("$") || asSpelled.includes("`")) return undefined;
  // Spliced, never joined through `path.resolve`/`path.join`: those
  // collapse every `..` lexically, which is the one thing the placement
  // below must not do (`link/sub/..` with `link` a symlink out of the
  // repository is OUT, not the repository's own `link` directory).
  const spelled = path.isAbsolute(asSpelled)
    ? asSpelled
    : `${cwd}${path.sep}${asSpelled}`;
  let target: string;
  try {
    target = resolveDeepestExisting(spelled);
  } catch {
    return undefined;
  }
  let isDirectory: boolean;
  try {
    isDirectory = fs.statSync(target).isDirectory();
  } catch {
    return undefined;
  }
  if (!isDirectory) return undefined;
  // On a case-insensitive volume `cd <parent>/REPO/pkg` names the same
  // directory as `<parent>/repo/pkg`, but the resolver keeps the spelling
  // it was given. Both sides are placed in the filesystem's own case
  // before the string comparison, so the same repository in another case
  // is inside, not an escape.
  target = canonicalCase(target);
  return isPathContained(canonicalCase(realRoot), target)
    ? undefined
    : { asSpelled, target };
}
