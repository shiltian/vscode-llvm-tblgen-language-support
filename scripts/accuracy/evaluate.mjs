#!/usr/bin/env node
// Measures how often go-to-definition lands where llvm-tblgen says it should,
// for every identifier in one .td file.
//
//   npm run accuracy -- \
//     --compile-commands <build>/tablegen_compile_commands.yml \
//     --file <llvm>/lib/Target/AMDGPU/VOP3PInstructions.td
//
// The reference data comes from `llvm-tblgen --print-detailed-records` on the
// file's root in the compile commands. Generating it takes minutes, so it is
// cached; pass --rebuild-oracle after the .td sources change.
//
// Options:
//   --llvm-tblgen <path>  default: <dir of compile commands>/bin/llvm-tblgen
//   --oracle <json>       reference data cache (default: in the OS temp dir)
//   --rebuild-oracle      regenerate the cache even if it exists
//   --out <json>          write the per-identifier results
//   --examples <n>        print up to n examples of each kind of failure
//   --rename              also check find-references and rename against
//                         go-to-definition, for each declaration the file names
//   --rename-limit <n>    check at most n declarations of each kind
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { computeExpectations } from "./expectations.mjs";
import { buildOracle } from "./oracle.mjs";
import { checkRename } from "./renameCheck.mjs";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const compiled = (file) => {
  const fullPath = path.join(repoRoot, "out", file);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`${fullPath} not found; run \`npm run compile\` first`);
  }
  return require(fullPath);
};

const { values: args } = parseArgs({
  options: {
    "compile-commands": { type: "string" },
    file: { type: "string" },
    "llvm-tblgen": { type: "string" },
    oracle: { type: "string" },
    "rebuild-oracle": { type: "boolean", default: false },
    out: { type: "string" },
    examples: { type: "string", default: "0" },
    rename: { type: "boolean", default: false },
    "rename-limit": { type: "string" },
  },
});
if (!args["compile-commands"] || !args.file) {
  console.error(
    "usage: evaluate.mjs --compile-commands <yml> --file <td> [options]",
  );
  process.exit(2);
}
const compileCommandsPath = path.resolve(args["compile-commands"]);
const targetFile = path.resolve(args.file);
const targetName = path.basename(targetFile);

const { parseCompileCommands, buildRootFileMap } = compiled(
  "server/compileCommands.js",
);
const { IncludeGraph } = compiled("server/includeGraph.js");
const graph = new IncludeGraph();
graph.initialize(buildRootFileMap(parseCompileCommands(compileCommandsPath)));
const rootFile = graph.findRootFile(targetFile);
if (!rootFile) {
  throw new Error(`${targetFile} is not reachable from any compile command`);
}
const includePaths = graph.getIncludePaths(targetFile);
const visibleFiles = graph.getVisibleFiles(targetFile);
console.log(
  `${targetName}: root ${rootFile}, ${visibleFiles.length} visible files`,
);

const fileLines = new Map();
const lineText = (file, line) => {
  if (!fileLines.has(file)) {
    const fullPath = visibleFiles.find((f) => path.basename(f) === file);
    fileLines.set(
      file,
      fullPath ? fs.readFileSync(fullPath, "utf8").split("\n") : [],
    );
  }
  return fileLines.get(file)[line - 1] ?? "";
};

const oracle = await loadOracle();
const occurrences = computeExpectations({ targetFile, oracle, visibleFiles });
const named = occurrences.filter((o) => o.name !== "NAME");
const queries = named.filter((o) => !o.role.startsWith("decl-"));

const client = await openTargetFile();
try {
  // The rename check needs the definitions of declarations too.
  const queryMs = await queryDefinitions(args.rename ? named : queries);
  report(queryMs);
  if (args.rename) {
    await checkRename({
      client,
      targetFile,
      occurrences: named,
      limit: Number(args["rename-limit"] ?? Infinity),
      examples: Number(args.examples),
    });
  }
} finally {
  await client.shutdown();
}

function report(queryMs) {
  for (const o of queries) o.verdict = judge(o);
  printSummary(queries, queryMs);
  const exampleCount = Number(args.examples);
  if (exampleCount > 0) printExamples(queries, exampleCount);
  if (args.out) {
    fs.writeFileSync(
      args.out,
      JSON.stringify(queries.map(({ frame, location, ...o }) => o)),
    );
  }
}

async function loadOracle() {
  const source = { rootFile, targetFile, includePaths };
  const cachePath =
    args.oracle ??
    path.join(
      os.tmpdir(),
      "tblgen-accuracy",
      `${path.basename(targetName, ".td")}-${crypto
        .createHash("sha1")
        .update(JSON.stringify(source))
        .digest("hex")
        .slice(0, 8)}.json`,
    );
  if (!args["rebuild-oracle"] && fs.existsSync(cachePath)) {
    const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (JSON.stringify(cached.source) === JSON.stringify(source)) {
      console.log(`Reference data: ${cachePath}`);
      return cached;
    }
    console.log(`${cachePath} was generated for another file; rebuilding`);
  }

  const llvmTblgen =
    args["llvm-tblgen"] ??
    path.join(path.dirname(compileCommandsPath), "bin", "llvm-tblgen");
  if (!fs.existsSync(llvmTblgen)) {
    throw new Error(`${llvmTblgen} not found; pass --llvm-tblgen`);
  }
  console.log(`Running ${llvmTblgen} on ${rootFile} (takes a few minutes)`);
  const start = Date.now();
  const oracle = {
    source,
    ...(await buildOracle({ llvmTblgen, rootFile, includePaths, targetFile })),
  };
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(oracle));
  console.log(
    `Reference data: ${cachePath} (${((Date.now() - start) / 1000).toFixed(0)} s)`,
  );
  return oracle;
}

// Start the server and open the target file in it.
async function openTargetFile() {
  const { startServer } = compiled("tests/lspTestClient.js");
  const client = await startServer(
    path.dirname(targetFile),
    compileCommandsPath,
  );
  const indexed = client.waitForNotification(
    (m) => m.method === "tablegen/status" && m.params.type === "ready",
  );
  client.notify("textDocument/didOpen", {
    textDocument: {
      uri: pathToFileURL(targetFile).toString(),
      languageId: "tablegen",
      version: 1,
      text: fs.readFileSync(targetFile, "utf8"),
    },
  });
  await indexed;
  return client;
}

// Ask the server for the definition of each occurrence; sets `o.location`
// and `o.actual`.
async function queryDefinitions(occurrences) {
  const uri = pathToFileURL(targetFile).toString();
  const start = performance.now();
  const BATCH_SIZE = 200;
  for (let i = 0; i < occurrences.length; i += BATCH_SIZE) {
    const batch = occurrences.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((o) =>
        client.request("textDocument/definition", {
          textDocument: { uri },
          position: { line: o.line, character: o.col + 1 },
        }),
      ),
    );
    batch.forEach((o, k) => {
      const location = Array.isArray(results[k]) ? results[k][0] : results[k];
      o.location = location ?? null;
      o.actual = location
        ? {
            file: path.basename(fileURLToPath(location.uri)),
            line: location.range.start.line + 1,
          }
        : null;
    });
  }
  return performance.now() - start;
}

function judge(o) {
  if (!o.expected) return o.actual ? "unexpected" : "n/a";
  // A name-mode identifier without a local declaration is a string.
  if (o.expected.kind === "string") return o.actual ? "wrong" : "correct";
  if (!o.actual) return "missed";
  const same = (l) => o.actual.file === l.file && o.actual.line === l.line;
  if (same(o.expected.loc) || (o.expected.alt ?? []).some(same)) {
    return "correct";
  }
  if (o.expected.kind === "field" && isFieldRedeclaration(o)) return "correct";
  if (o.expected.kind === "record" && isDefmInstantiation(o)) return "correct";
  return "wrong";
}

// A subclass may redeclare an inherited field; TableGen treats it as the same
// field.
function isFieldRedeclaration(o) {
  const files = new Set(
    [o.expected.loc, ...(o.expected.alt ?? [])].map((l) => l.file),
  );
  for (const file of o.expected.files ?? []) files.add(file);
  const declaration = new RegExp(
    `^\\s*(field\\s+)?[A-Za-z_][\\w<>, ]*\\s+${o.name}\\s*(=|;)`,
  );
  return (
    files.has(o.actual.file) &&
    declaration.test(lineText(o.actual.file, o.actual.line))
  );
}

// llvm-tblgen does not always report the defm sequence of a record; the defm
// that instantiates it is a valid target, unless a def has that very name.
function isDefmInstantiation(o) {
  const m = lineText(o.actual.file, o.actual.line).match(
    /^\s*defm\s+([A-Za-z_]\w*)/,
  );
  if (m === null || !o.name.includes(m[1])) return false;
  const expected = lineText(o.expected.loc.file, o.expected.loc.line);
  return !new RegExp(`^\\s*def\\s+${o.name}\\b`).test(expected);
}

// "value->targ" -> "template arg", "parent-mc->multiclass" -> "parent
// multiclass", ...
function category(role) {
  const [use, kind] = role.split("->");
  const kindNames = {
    targ: "template arg",
    defvar: "defvar",
    foreach: "foreach variable",
    iterator: "!foreach/!foldl variable",
    field: "field",
    record: "record",
    class: "class",
    multiclass: "multiclass",
    "global-defvar": "global defvar",
  };
  if (!kind) {
    return (
      {
        "field-access": "field access (x.f)",
        "field-access(untyped)": "field access, untyped (x.f)",
        "let-target(body)": "let in a body",
        "let-target(block)": "let ... in",
        value: "unknown name",
        name: "string in a name (x#y)",
        type: "unknown type",
        "parent-class": "unknown parent",
        "parent-mc": "unknown parent",
      }[use] ?? role
    );
  }
  const kindName = kindNames[kind] ?? kind;
  if (use === "type") return `type: ${kindName}`;
  if (use === "parent-class" || use === "parent-mc") {
    return `parent ${kindName}`;
  }
  return kindName;
}

function printSummary(queries, queryMs) {
  const verdicts = ["correct", "wrong", "missed", "n/a", "unexpected"];
  const empty = () => Object.fromEntries(verdicts.map((v) => [v, 0]));
  const byCategory = new Map();
  const total = empty();
  for (const o of queries) {
    const name = category(o.role);
    if (!byCategory.has(name)) byCategory.set(name, empty());
    byCategory.get(name)[o.verdict]++;
    total[o.verdict]++;
  }
  const judged = (s) => s.correct + s.wrong + s.missed;
  const rows = [...byCategory].sort((a, b) => judged(b[1]) - judged(a[1]));
  const width = Math.max(...rows.map(([name]) => name.length), 8);

  console.log(
    `\nQueried ${queries.length} identifiers in ${queryMs.toFixed(0)} ms.\n`,
  );
  console.log(
    `${"Category".padEnd(width)}  correct  wrong  missed    n/a  unexpected`,
  );
  for (const [name, s] of rows) {
    console.log(
      `${name.padEnd(width)}  ${String(s.correct).padStart(7)}  ${String(
        s.wrong,
      ).padStart(5)}  ${String(s.missed).padStart(6)}  ${String(
        s["n/a"],
      ).padStart(5)}  ${String(s.unexpected).padStart(10)}`,
    );
  }
  const percent = ((100 * total.correct) / judged(total)).toFixed(2);
  console.log(
    `\nCorrect: ${total.correct} of ${judged(total)} (${percent}%); ` +
      `wrong: ${total.wrong}; missed: ${total.missed}.`,
  );
  console.log(
    `Not judged: ${total["n/a"] + total.unexpected} with no known target ` +
      `(the server resolved ${total.unexpected} of them anyway).`,
  );
}

function printExamples(queries, perGroup) {
  const source = fs.readFileSync(targetFile, "utf8").split("\n");
  const groups = new Map();
  for (const o of queries) {
    if (o.verdict !== "wrong" && o.verdict !== "missed") continue;
    const key = `${category(o.role)}: ${o.verdict}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(o);
  }
  const format = (l) => (l ? `${l.file}:${l.line}` : "nothing");
  for (const [key, list] of [...groups].sort(
    (a, b) => b[1].length - a[1].length,
  )) {
    console.log(`\n${key} (${list.length})`);
    // Prefer distinct names to show different kinds of failures.
    const shown = new Set();
    for (const o of list) {
      if (shown.size >= perGroup) break;
      if (shown.has(o.name)) continue;
      shown.add(o.name);
      console.log(
        `  ${targetName}:${o.line + 1}:${o.col + 1} ${o.name}: expected ` +
          `${format(o.expected.loc)}, got ${format(o.actual)}`,
      );
      console.log(`      ${source[o.line].trim().slice(0, 120)}`);
    }
  }
}
