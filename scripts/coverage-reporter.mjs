import { readdirSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { Readable } from "node:stream";
import { spec } from "node:test/reporters";

function productionFiles(root) {
  const files = ["index.server.ts", "index.client.tsx"];
  for (const dir of ["server", "shared", "client"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".ts") || (dir === "client" && entry.name.endsWith(".tsx"))) {
        files.push(join(entry.parentPath, entry.name));
      }
    }
  }
  return files;
}

// Use counts, not the rounded percentages printed by the native reporter.
export function evaluateCoverageSummary(summary, expected, platform) {
  const errors = [];
  let lowest;
  if (!summary) return { errors: ["missing test:coverage event"] };
  if (!summary.files?.length) return { errors: ["empty coverage file list"] };

  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const root = summary.workingDirectory;
  function key(file) {
    const name = path.relative(root, path.resolve(root, file));
    return windows ? name.replaceAll("\\", "/").toLowerCase() : name;
  }
  const remaining = new Set(expected.map(key));
  const seen = new Set();
  for (const file of summary.files) {
    const name = key(file.path);
    if (seen.has(name)) {
      errors.push(`duplicate coverage: ${name}`);
      continue;
    }
    seen.add(name);
    if (!remaining.delete(name)) errors.push(`unexpected coverage: ${name}`);
    const { coveredLineCount: covered, totalLineCount: total } = file;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(covered) || total <= 0 || covered < 0 || covered > total) {
      errors.push(`invalid line counts: ${name} (${covered}/${total})`);
      continue;
    }
    const minimum = !windows && name === "server/windows-job.ts" ? 70 : 80;
    if (covered * 100 < minimum * total) {
      errors.push(`${name}: ${covered}/${total} lines below ${minimum}%`);
    }
    if (!lowest || covered * lowest.total < lowest.covered * total) {
      lowest = { name, covered, total };
    }
  }
  for (const name of remaining) errors.push(`missing coverage: ${name}`);
  return { errors, lowest };
}

export default async function* coverageReporter(source) {
  let summary;
  async function* observe() {
    for await (const event of source) {
      if (event.type === "test:coverage") summary = event.data.summary;
      yield event;
    }
  }
  // Stream events through spec unchanged, including failures and Node's coverage table.
  yield* Readable.from(observe()).compose(new spec());
  const expected = summary ? productionFiles(summary.workingDirectory) : [];
  const { errors, lowest } = evaluateCoverageSummary(summary, expected, process.platform);
  if (errors.length) {
    process.exitCode = 1;
    for (const error of errors) yield `[coverage] ${error}\n`;
  } else {
    const percent = (lowest.covered * 100 / lowest.total).toFixed(2);
    yield `[coverage] ${expected.length} files passed; lowest: ${lowest.name} (${percent}% lines)\n`;
  }
}
