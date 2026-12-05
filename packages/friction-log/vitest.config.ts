import { defineConfig } from "vitest/config";

// The only purpose of this config is the hermetic setup file below. `include`
// is deliberately left at vitest's default so no test file is dropped.
export default defineConfig({
  test: {
    setupFiles: ["./test/setup/hermetic-env.ts"],
  },
});
