import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const reporter = new URL("../scripts/coverage-reporter.mjs", import.meta.url).href;
const { evaluateCoverageSummary } = await import(reporter);

function file(path: string, coveredLineCount: number, totalLineCount = 100) {
  return { path, coveredLineCount, totalLineCount, totalFunctionCount: 0, coveredFunctionCount: 0 };
}

function evaluate(files: ReturnType<typeof file>[], expected: string[], platform = "linux") {
  const workingDirectory = platform === "win32" ? "C:\\Repo" : "/repo";
  return evaluateCoverageSummary({ files, workingDirectory }, expected, platform);
}

test("per-file gate accepts exact thresholds and zero functions, and reports the lowest file", () => {
  const result = evaluate([
    file("/repo/client/messages.ts", 8, 10),
    file("/repo/index.server.ts", 95),
  ], ["index.server.ts", "client/messages.ts"]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.lowest, { name: "client/messages.ts", covered: 8, total: 10 });
});

test("per-file gate rejects missing events, empty reports and invalid line counts", () => {
  assert.deepEqual(evaluateCoverageSummary(undefined, [], "linux").errors, ["missing test:coverage event"]);
  assert.deepEqual(evaluate([], ["index.server.ts"]).errors, ["empty coverage file list"]);
  assert.deepEqual(evaluate([file("index.server.ts", 0, 0)], ["index.server.ts"]).errors,
    ["invalid line counts: index.server.ts (0/0)"]);
});

test("per-file gate reports all missing, unexpected, duplicate and sub-threshold files", () => {
  const result = evaluate([
    file("/repo/client/a.tsx", 79),
    file("client/./a.tsx", 100),
    file("server/b.ts", 79_999, 100_000), // displays as 80.00%, but still fails
    file("tests/helper.ts", 100),
  ], ["client/a.tsx", "server/b.ts", "shared/new.ts"]);
  assert.deepEqual(result.errors, [
    "client/a.tsx: 79/100 lines below 80%",
    "duplicate coverage: client/a.tsx",
    "server/b.ts: 79999/100000 lines below 80%",
    "unexpected coverage: tests/helper.ts",
    "missing coverage: shared/new.ts",
  ]);
});

test("only server/windows-job.ts gets the POSIX exception; Windows matches case and separators", () => {
  const job = "server/windows-job.ts";
  const winPath = "c:\\REPO\\SERVER\\Windows-Job.ts";
  assert.deepEqual(evaluate([file(job, 70)], [job], "darwin").errors, []);
  assert.deepEqual(evaluate([file(job, 69)], [job]).errors, [`${job}: 69/100 lines below 70%`]);
  assert.deepEqual(evaluate([file("shared/windows-job.ts", 70)], ["shared/windows-job.ts"]).errors,
    ["shared/windows-job.ts: 70/100 lines below 80%"]);
  assert.deepEqual(evaluate([file(winPath, 80)], [job], "win32").errors, []);
  assert.deepEqual(evaluate([file(winPath, 79)], [job], "win32").errors, [`${job}: 79/100 lines below 80%`]);
  assert.deepEqual(evaluate([file(winPath, 80), file(job, 80)], [job], "win32").errors,
    [`duplicate coverage: ${job}`]);
});

test("Node's reporter hook fails a passing suite solely for an under-covered source file", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "coverage-reporter-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["client", "server", "shared"]) mkdirSync(join(cwd, dir));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(join(cwd, "index.client.tsx"), "export const client = true;\n");
  writeFileSync(join(cwd, "index.server.ts"), `export function add(x: number) {
    let total = x;
    total += 1;
    total += 1;
    total += 1;
    if (total > 0) {
      total += 1;
      total += 1;
    }
    return total;
  }
`);
  writeFileSync(join(cwd, "fixture.test.mjs"), `
    import test from "node:test";
    import assert from "node:assert/strict";
    import { client } from "./index.client.tsx";
    import { add } from "./index.server.ts";
    test("fixture passes", () => {
      assert.equal(client, true);
      if (process.env.CALL_ADD) assert.equal(add(1), 6);
    });
  `);

  // Do not join the parent test runner or write into its coverage directory.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  for (const call of [true, false]) {
    const child = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), "--test", "--experimental-test-coverage",
      `--test-reporter=${reporter}`, "--test-coverage-include=index.*", "fixture.test.mjs",
    ], { cwd, env: { ...env, CALL_ADD: call ? "1" : "" }, encoding: "utf8", timeout: 30_000 });
    assert.ifError(child.error);
    const output = child.stdout + child.stderr;
    assert.equal(child.status, call ? 0 : 1, output);
    assert.match(output, /fixture passes/);
    assert.match(output, /end of coverage report/);
    assert.match(output, call ? /\[coverage\] 2 files passed/ : /\[coverage\] index\.server\.ts: \d+\/\d+ lines below 80%/);
    assert.equal(output.match(/\[coverage\]/g)?.length, 1, output);
  }
});
