import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { TextDocumentSyncKind } from "vscode-languageserver/node";

import {
  buildInitializeResult,
  parseErrorsToDiagnostics,
  shouldIncludeDocumentSymbol,
} from "../server/lspHelpers";
import { filePathToUri, uriToFilePath } from "../server/pathUtils";
import { Symbol } from "../server/types";

const range = {
  start: { line: 1, character: 2 },
  end: { line: 1, character: 5 },
};

test("parse errors become LSP diagnostics", () => {
  const diagnostics = parseErrorsToDiagnostics([
    {
      message: "Expected identifier",
      range,
    },
  ]);

  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].message, "Expected identifier");
  assert.equal(diagnostics[0].source, "tablegen");
  assert.deepEqual(parseErrorsToDiagnostics([]), []);
});

test("initialize capabilities only advertise implemented features", () => {
  const result = buildInitializeResult();

  assert.equal(
    result.capabilities.textDocumentSync,
    TextDocumentSyncKind.Incremental,
  );
  assert.equal(result.capabilities.definitionProvider, true);
  assert.equal(result.capabilities.referencesProvider, true);
  assert.equal(result.capabilities.hoverProvider, false);
});

test("file URI helpers round-trip encoded paths", () => {
  const filePath = path.join("/tmp", "tablegen path #1", "File.td");
  const uri = filePathToUri(filePath);

  assert.ok(uri.includes("tablegen%20path%20%231"));
  assert.equal(uriToFilePath(uri), filePath);
});

test("document symbol helper keeps only real top-level declarations", () => {
  const uri = "file:///outline.td";
  const make = (
    name: string,
    kind: Symbol["kind"],
    scope?: string,
  ): Symbol => ({
    name,
    kind,
    location: { uri, range },
    scope,
  });

  assert.equal(shouldIncludeDocumentSymbol(make("C", "class")), true);
  assert.equal(shouldIncludeDocumentSymbol(make("D", "def")), true);
  assert.equal(
    shouldIncludeDocumentSymbol(make("InnerField", "field", "class:C")),
    false,
  );
  assert.equal(
    shouldIncludeDocumentSymbol(make("I", "foreachVar", "foreach:0:8")),
    false,
  );
});
