import fs from "node:fs";

/** The version the package.json of this package names: what every report carries. */
export const GATE_VERSION = (
  JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;
