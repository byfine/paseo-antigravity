import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix, relative, sep } from "node:path";
import test from "node:test";
import ts from "typescript";

const root = join(import.meta.dirname, "..");
const entries = ["index.client.tsx", "index.server.ts"];
const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const isSource = (name: string) => extensions.includes(posix.extname(name));
const isClient = (file: string) => file === "index.client.tsx" || file.startsWith("client/");
const isServer = (file: string) => file === "index.server.ts" || file.startsWith("server/");

type Sources = Map<string, string>;
type Graph = Map<string, Set<string>>;

function productionSources(): Sources {
  const files = [...entries];
  for (const dir of ["client", "server", "shared"]) {
    for (const item of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!item.isDirectory() && isSource(item.name)) {
        files.push(relative(root, join(item.parentPath, item.name)).split(sep).join("/"));
      }
    }
  }
  return new Map(files.map(file => [file, readFileSync(join(root, file), "utf8")]));
}

// Resolve against the production inventory, never against an arbitrary path on disk.
function resolveLocal(files: Sources, from: string, specifier: string): string | undefined {
  const path = posix.join(posix.dirname(from), specifier);
  if (files.has(path)) return path;
  const stem = path.replace(/\.[cm]?jsx?$/, "");
  for (const base of [stem, `${path}/index`]) {
    for (const ext of extensions) {
      if (files.has(base + ext)) return base + ext;
    }
  }
}

function forbidden(from: string, target: string, local: boolean): boolean {
  if (entries.includes(target)) return true;
  if (isClient(from)) {
    return isServer(target) || isBuiltin(target) || /^@getpaseo\/plugin\/server(?:\/|$)/.test(target);
  }
  if (isServer(from)) {
    return isClient(target) || /^(?:react|react-native|@getpaseo\/plugin\/client)(?:\/|$)/.test(target);
  }
  return local ? !target.startsWith("shared/") : target !== "@getpaseo/plugin" && target !== "zod";
}

function moduleReference(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
    return node.arguments[0] ?? node;
  }
}

const domGlobals = new Set(["window", "document", "localStorage", "navigator"]);

function checkNative(node: ts.Node, report: (message: string) => void) {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    const tag = node.tagName;
    if (ts.isJsxNamespacedName(tag) || (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text))) {
      report(`intrinsic JSX: ${tag.getText()}`);
    }
  }
  if (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    const name = node.name;
    if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && ["className", "onClick"].includes(name.text)) {
      report(`web attribute: ${name.text}`);
    }
  }
  if (ts.isIdentifier(node) && domGlobals.has(node.text)) {
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node && parent.expression.getText() !== "globalThis") return;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return;
    report(`DOM global: ${node.text}`);
  }
  if (ts.isElementAccessExpression(node) && node.expression.getText() === "globalThis" &&
      ts.isStringLiteralLike(node.argumentExpression) && domGlobals.has(node.argumentExpression.text)) {
    report(`DOM global: ${node.argumentExpression.text}`);
  }
}

function scan(files: Sources, mode: "source" | "runtime") {
  const graph: Graph = new Map();
  const violations: string[] = [];
  for (const [fileName, source] of files) {
    const edges = new Set<string>();
    graph.set(fileName, edges);
    // Parse the emitted JS separately: erased types disappear and JSX may introduce imports.
    const code = mode === "source" ? source : ts.transpileModule(source, {
      fileName,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const ast = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true,
      mode === "runtime" ? ts.ScriptKind.JS : undefined);
    function checkReference(ref: ts.Node, report: (message: string) => void) {
      if (!ts.isStringLiteralLike(ref)) return report("non-literal module reference");
      const spec = ref.text;
      const local = spec.startsWith(".");
      const target = local ? resolveLocal(files, fileName, spec) : spec;
      if (!target || /^(?:\/|file:|[A-Za-z]:|tests\/|scripts\/)/.test(spec) || spec.includes("\\")) {
        return report(`not a production module: ${spec}`);
      }
      if (forbidden(fileName, target, local)) report(`forbidden dependency: ${target}`);
      if (local) edges.add(target);
    }
    function visit(node: ts.Node) {
      const report = (message: string) => {
        const { line } = ast.getLineAndCharacterOfPosition(node.getStart());
        violations.push(`${fileName}:${line + 1}: ${message}`);
      };
      if (mode === "source" && isClient(fileName)) checkNative(node, report);
      const ref = moduleReference(node);
      if (ref) checkReference(ref, report);
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  return { graph, violations };
}

// Tarjan SCC: a singleton is cyclic only if it has a self-edge.
function cycles(graph: Graph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const found: string[][] = [];
  function visit(file: string) {
    low.set(file, index.size);
    index.set(file, index.size);
    stack.push(file);
    active.add(file);
    for (const dep of graph.get(file)!) {
      if (!index.has(dep)) {
        visit(dep);
        low.set(file, Math.min(low.get(file)!, low.get(dep)!));
      } else if (active.has(dep)) {
        low.set(file, Math.min(low.get(file)!, index.get(dep)!));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    const component: string[] = [];
    do {
      const member = stack.pop()!;
      active.delete(member);
      component.push(member);
    } while (component.at(-1) !== file);
    if (component.length > 1 || graph.get(file)!.has(file)) found.push(component.sort());
  }
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return found;
}

function unreachable(graph: Graph): string[] {
  const reached = new Set(entries);
  for (const file of reached) {
    for (const dep of graph.get(file)!) reached.add(dep);
  }
  return [...graph.keys()].filter(file => !reached.has(file));
}

test("only the two plugin entry points are source files at the repository root", () => {
  assert.deepEqual(readdirSync(root).filter(isSource).sort(), entries);
});

for (const mode of ["source", "runtime"] as const) {
  test(`${mode} graph respects plugin boundaries, is acyclic and has no orphan modules`, () => {
    const { graph, violations } = scan(productionSources(), mode);
    assert.deepEqual(violations, []);
    assert.deepEqual(cycles(graph), [], "cyclic components");
    assert.deepEqual(unreachable(graph), [], "unreachable from either entry point");
  });
}

test("client and server entry points resolve from the same injected SDK", () => {
  const sdk = new URL("./", import.meta.resolve("@getpaseo/plugin"));
  for (const suffix of ["client", "client/ui", "server", "server/acp", "server/provider", "server/usage"]) {
    assert.ok(import.meta.resolve(`@getpaseo/plugin/${suffix}`).startsWith(sdk.href), suffix);
  }
});

test("server and client explicitly exclude DOM libraries on both SDKs", () => {
  for (const name of [
    "tsconfig.json", "tsconfig.client.json", "tsconfig.sdk-current.json", "tsconfig.client.sdk-current.json",
  ]) {
    const config = ts.readConfigFile(join(root, name), ts.sys.readFile);
    assert.ifError(config.error);
    const { options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
    assert.deepEqual(errors, []);
    assert.ok(options.lib, `${name}: default libraries include DOM`);
    assert.deepEqual(options.lib.filter(lib => /^lib\.dom\./i.test(lib)), [], name);
  }
});

test("scanner catches lazy, re-export, require and self cycles while erasing type-only edges", () => {
  const files = new Map([
    ["server/a.ts", `export * from "./b";`],
    ["server/b.ts", `void import("./c");`],
    ["server/c/index.ts", `require("../a");`],
    ["server/self.ts", `import "./self";`],
    ["server/types.ts", `export type T = import("./types").T;`],
  ]);
  const runtimeCycles = [["server/a.ts", "server/b.ts", "server/c/index.ts"], ["server/self.ts"]];
  assert.deepEqual(cycles(scan(files, "source").graph), [...runtimeCycles, ["server/types.ts"]]);
  assert.deepEqual(cycles(scan(files, "runtime").graph), runtimeCycles);
});

test("scanner rejects type-only and indirect cross-layer dependencies", () => {
  const files = new Map([
    ["client/ui.tsx", `import type { T } from "../server/data";`],
    ["server/data.ts", `export * from "../client/ui";`],
    ["index.client.tsx", `void import("node:fs");\nrequire("path");`],
    ["shared/bad.ts", `export * from "@getpaseo/plugin/client";`],
  ]);
  const runtime = [
    "server/data.ts:1: forbidden dependency: client/ui.tsx",
    "index.client.tsx:1: forbidden dependency: node:fs",
    "index.client.tsx:2: forbidden dependency: path",
    "shared/bad.ts:1: forbidden dependency: @getpaseo/plugin/client",
  ];
  assert.deepEqual(scan(files, "source").violations, ["client/ui.tsx:1: forbidden dependency: server/data.ts", ...runtime]);
  assert.deepEqual(scan(files, "runtime").violations, runtime);
});

test("scanner rejects entry back-imports, test helpers and JSX runtime imports on the server", () => {
  const files = new Map([
    ["index.server.ts", `import "./server/view";`],
    ["server/view.tsx", `import "../index.server";\nimport "../tests/helpers";\nexport const view = <View />;`],
  ]);
  const source = [
    "server/view.tsx:1: forbidden dependency: index.server.ts",
    "server/view.tsx:2: not a production module: ../tests/helpers",
  ];
  assert.deepEqual(scan(files, "source").violations, source);
  assert.deepEqual(scan(files, "runtime").violations, [
    "server/view.tsx:1: forbidden dependency: react/jsx-runtime",
    "server/view.tsx:2: forbidden dependency: index.server.ts",
    "server/view.tsx:3: not a production module: ../tests/helpers",
  ]);
});

test("scanner rejects web JSX and DOM references, not text or native components", () => {
  const { violations } = scan(new Map([
    ["client/ui.tsx", `<div className="card" onClick={() => window.alert(document.title)} />;`],
    ["index.client.tsx", `globalThis.localStorage; navigator; <Text>window</Text>;`],
  ]), "source");
  assert.deepEqual(violations, [
    "client/ui.tsx:1: intrinsic JSX: div",
    "client/ui.tsx:1: web attribute: className",
    "client/ui.tsx:1: web attribute: onClick",
    "client/ui.tsx:1: DOM global: window",
    "client/ui.tsx:1: DOM global: document",
    "index.client.tsx:1: DOM global: localStorage",
    "index.client.tsx:1: DOM global: navigator",
  ]);
});
