#!/usr/bin/env node
/**
 * Marks dist/index.js and dist/http.js as executable on POSIX systems so the
 * published `bin` entries work right after `npm run build` (no-op on Windows,
 * where the executable bit does not apply and npm/npx handle it natively).
 */
import { chmod } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "..", "dist");

for (const file of ["index.js", "http.js"]) {
  const fullPath = path.join(distDir, file);
  try {
    await chmod(fullPath, 0o755);
  } catch {
    // Ignore on platforms/files where this isn't applicable (e.g. missing file, Windows).
  }
}
