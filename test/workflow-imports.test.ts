import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

/**
 * `eve build` refuses a workflow bundle that reaches a Node built-in ("Workflow bundle cannot import Node.js builtin").
 * The workflow body ("use workflow") and every module it imports must stay free of them. eve replaces the body of each
 * "use step" function with a step proxy and drops an import only when no code outside those bodies still names one
 * of its bindings; every import that stays is bundled with the workflow, with everything it imports. So a plain helper
 * next to the steps that uses `gh` keeps the whole github.ts import, and github.ts reaches eve's GitHub channel
 * (lib/comment-gate.ts), which pulls in node:crypto, node:util, node:buffer and node:net. This walks that import graph
 * without a build.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
/** Bare specifiers that reach Node built-ins without being built-ins themselves. */
const NODE_ONLY_PACKAGES = [/^eve\/channels(\/|$)/];

type Import = { spec: string };

/** The first statement of a function body is a directive such as "use step". */
function directiveOf(fn: ts.FunctionDeclaration): string | null {
  const first = fn.body?.statements[0];
  return first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) ? first.expression.text : null;
}

/**
 * The value imports eve's workflow bundle keeps for one file. It replaces the body of each top-level async
 * "use step" function with a step proxy, then drops an import only when none of its bindings is still referenced.
 * What is kept is bundled with the workflow, so a leftover reference to one binding keeps the whole import.
 */
function keptImportsOf(file: string, source: string): Import[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const stepBodies = new Set<ts.Node>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.body && directiveOf(st) === "use step") stepBodies.add(st);
  }
  const referenced = new Set<string>();
  const visit = (node: ts.Node) => {
    if (stepBodies.has(node) || ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node)) referenced.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const out: Import[] = [];
  const add = (node: ts.Expression | undefined) => {
    if (node && ts.isStringLiteralLike(node)) out.push({ spec: node.text });
  };
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const clause = st.importClause;
      if (clause?.isTypeOnly) continue;
      const bindings: string[] = [];
      if (clause?.name) bindings.push(clause.name.text);
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) bindings.push(named.name.text);
      if (named && ts.isNamedImports(named)) for (const e of named.elements) if (!e.isTypeOnly) bindings.push(e.name.text);
      // A bare `import "x"` has no bindings and always stays; one whose bindings are all unused goes.
      if (clause === undefined || bindings.some((b) => referenced.has(b))) add(st.moduleSpecifier);
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && !st.isTypeOnly) {
      add(st.moduleSpecifier);
    }
  }
  return out;
}

function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.(?:[cm]?js|tsx?)$/, "");
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function forbidden(spec: string): boolean {
  return BUILTINS.has(spec) || NODE_ONLY_PACKAGES.some((re) => re.test(spec));
}

/** The first chain of files from `entry` that reaches a forbidden import, or null. */
export function findNodeOnlyChain(entry: string): string[] | null {
  const seen = new Set<string>();
  const walk = (file: string, chain: string[]): string[] | null => {
    if (seen.has(file)) return null;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const imp of keptImportsOf(file, source)) {
      const here = [...chain, relative(ROOT, file)];
      if (forbidden(imp.spec)) return [...here, imp.spec];
      if (imp.spec.startsWith(".")) {
        const next = resolveRelative(file, imp.spec);
        if (next !== null) {
          const found = walk(next, here);
          if (found) return found;
        }
      }
    }
    return null;
  };
  return walk(entry, []);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const workflowFiles = sourceFiles(join(ROOT, "agent")).filter((f) => /["']use workflow["']/.test(readFileSync(f, "utf8")));

test("workflow bodies exist to check", () => {
  assert.ok(workflowFiles.some((f) => f.endsWith("read_night.ts")), "agent/tools/read_night.ts is a workflow tool");
  assert.ok(workflowFiles.some((f) => f.endsWith("agent/tools/extract_paper.ts")), "agent/tools/extract_paper.ts is a workflow tool");
  assert.ok(workflowFiles.some((f) => f.endsWith("agent/subagents/extractor/tools/extract_pdf.ts")), "the extractor's extract_pdf is a workflow tool");
});

for (const file of workflowFiles) {
  test(`${relative(ROOT, file)}: no Node built-in or Node-only channel module is reachable from the workflow body`, () => {
    const chain = findNodeOnlyChain(file);
    assert.equal(
      chain,
      null,
      `eve build rejects this. ${chain?.join(" -> ")}. Keep Node-only code in a module made only of "use step" functions, and import types with "import type".`,
    );
  });
}
