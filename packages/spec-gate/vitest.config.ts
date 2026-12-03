import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The suite spawns the built CLI and git as child processes; vitest's 5 s
    // default is too short on a loaded machine. Files that wait on a longer
    // child (npm pack, 60 s) set a higher limit of their own.
    testTimeout: 30_000,
    // Every test file runs with an empty HOME and XDG_CONFIG_HOME, so the
    // developer's global git ignore cannot change a verdict.
    setupFiles: ["test/setup/isolate-home.ts"],
    // The suite spawns the built CLI from dist/ as a child process, so
    // dist/ and any future fixture trees under test/fixtures/ must never
    // be picked up as this package's own test files. The worked example's toy
    // repository has a test of its own (for node --test), which is data here.
    exclude: [
      "**/node_modules/**",
      "dist/**",
      "test/fixtures/**",
      "examples/**",
    ],
  },
});
