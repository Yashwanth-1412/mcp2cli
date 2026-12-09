import { chmodSync } from "node:fs";

// Ensure the built CLI entry is executable (tsc preserves the shebang but
// not necessarily the +x bit, so `node dist/cli/main.js` worked while
// direct invocation failed). Best effort: Windows has no +x concept.
try {
  chmodSync(new URL("../dist/cli/main.js", import.meta.url), 0o755);
} catch {
  // dist not built yet, or unsupported platform — ignore.
}
