#!/usr/bin/env node
/**
 * Runs all TypeScript unit test suites via `tsx --test` and Python unit tests via `unittest`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

function discoverTsTestFiles() {
  const found = [];
  for (const baseDir of ["packages", "apps"]) {
    const absBase = path.join(repoRoot, baseDir);
    if (!fs.existsSync(absBase)) continue;
    for (const entry of fs.readdirSync(absBase, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const testsDir = path.join(absBase, entry.name, "tests");
      if (!fs.existsSync(testsDir)) continue;
      for (const file of fs.readdirSync(testsDir, { withFileTypes: true })) {
        if (file.isFile() && file.name.endsWith(".test.ts")) {
          found.push(path.join(baseDir, entry.name, "tests", file.name));
        }
      }
    }
  }
  return found.sort();
}

function runStep(label, command, args) {
  console.log(`\n==> ${label}`);
  const res = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) {
    console.error(`[unit-tests] Failed to run ${command}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[unit-tests] ${label} exited with code ${res.status ?? 1}`);
    process.exit(res.status ?? 1);
  }
}

const tsxBin = path.join(
  repoRoot,
  "apps/api/node_modules/.bin",
  process.platform === "win32" ? "tsx.cmd" : "tsx",
);
if (!fs.existsSync(tsxBin)) {
  console.error(`[unit-tests] tsx binary not found at ${tsxBin}`);
  process.exit(1);
}

const tsTestFiles = discoverTsTestFiles();
if (tsTestFiles.length === 0) {
  console.error("[unit-tests] No TypeScript *.test.ts files discovered under packages/*/tests or apps/*/tests");
  process.exit(1);
}

console.log(`[unit-tests] Discovered ${tsTestFiles.length} TypeScript test files:`);
for (const file of tsTestFiles) {
  console.log(`  - ${file}`);
}

runStep("TypeScript Unit Tests (tsx --test)", tsxBin, ["--test", ...tsTestFiles]);

const pythonBin = process.env.PYTHON_BIN || "python3";
runStep("Python STT Worker Unit Tests (unittest)", pythonBin, [
  "-m",
  "unittest",
  "-v",
  "apps/ai-agent/scripts/test_stt_worker.py",
]);

console.log("\n[unit-tests] All unit test suites passed.");
