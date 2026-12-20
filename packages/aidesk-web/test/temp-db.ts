// A temporary SQLite database file for one test (or one test file), removed with its directory afterwards.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function tempDatabase() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "n2n-aidesk-test-"));
  return {
    path: path.join(dir, "chat.db"),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
