import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  type Stats,
} from "node:fs";

/**
 * Open `path` for writing, without truncating it, so that no regular file is
 * changed through a symbolic link somebody put at `path`. The markdown sink
 * and `export --out` both open their target here.
 *
 * The first open does not follow a link in the last path component
 * (`O_NOFOLLOW`; the directories above it are followed as usual), so a link
 * there fails with ELOOP. The link is then followed without `O_CREAT`, so a
 * link to nothing creates nothing, and what was opened is checked on the
 * descriptor itself: a device or pipe is handed back, a regular file is
 * refused unless `mayFollowTo` accepts it. Windows has no `O_NOFOLLOW`, so
 * there the first open follows the link.
 *
 * With `nonBlocking` a FIFO that has no reader fails the open (ENXIO) instead
 * of blocking it.
 */
export function openWriteTarget(
  path: string,
  options: {
    nonBlocking?: boolean;
    mayFollowTo?: (stats: Stats, fd: number) => boolean;
  } = {},
): { fd: number; stats: Stats } {
  const flags =
    fsConstants.O_WRONLY |
    (options.nonBlocking ? (fsConstants.O_NONBLOCK ?? 0) : 0);
  let fd: number;
  let followed = false;
  try {
    fd = openSync(
      path,
      flags | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ELOOP") throw err;
    followed = true;
    try {
      fd = openSync(path, flags);
    } catch (followErr) {
      if ((followErr as NodeJS.ErrnoException).code !== "ENOENT") {
        throw followErr;
      }
      throw linkRefusal(path);
    }
  }
  try {
    const stats = fstatSync(fd);
    if (followed && stats.isFile() && !options.mayFollowTo?.(stats, fd)) {
      throw linkRefusal(path);
    }
    return { fd, stats };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function linkRefusal(path: string): Error {
  return new Error(
    `friction-log: refusing to write through the symbolic link ${path}: it points to a regular file or to nothing (remove the link or use another path)`,
  );
}
