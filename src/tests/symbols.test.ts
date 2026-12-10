import assert from "node:assert/strict";
import test from "node:test";

import { parseTableGen } from "../server/parser";
import { SymbolCollector, SymbolTable } from "../server/symbols";
import { Symbol } from "../server/types";

function collectSymbols(
  text: string,
  uri = "file:///symbols_test.td",
): SymbolTable {
  const parsed = parseTableGen(text, uri);
  const table = new SymbolTable();
  const collector = new SymbolCollector(table, uri);
  collector.collect(parsed);
  return table;
}

/** The symbol `name` in `scope`, or a global one without a scope. */
function find(
  table: SymbolTable,
  name: string,
  scope?: string,
): Symbol | undefined {
  return table.findFirstDefinition(name, (s) => s.scope === scope);
}

function makeSymbol(
  name: string,
  uri: string,
  isForwardDeclaration = false,
): Symbol {
  return {
    name,
    kind: "class",
    location: {
      uri,
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 3 },
      },
    },
    isForwardDeclaration,
  };
}

test("collects global and scoped symbols across class and def scopes", () => {
  const table = collectSymbols(`
class Base;
class C<int N> : Base {
  int F = N;
  defvar V = N;
}
def R : C<N>;
`);

  assert.equal(find(table, "C")?.kind, "class");
  assert.equal(find(table, "R")?.kind, "def");
  assert.equal(find(table, "N", "class:C")?.kind, "templateArg");
  assert.equal(find(table, "F", "class:C")?.kind, "field");
  assert.equal(find(table, "V", "class:C")?.kind, "defvar");
});

test("let and foreach bodies scope their defvars", () => {
  const table = collectSymbols(`
let X = 1 in {
  defvar A = X;
}
foreach I = [1, 2] in {
  defvar B = I;
}
defvar G = 0;
`);

  const scopeOf = (name: string, kind: Symbol["kind"]) =>
    table.findFirstDefinition(name, (s) => s.kind === kind)?.scope;
  assert.match(scopeOf("I", "foreachVar") ?? "", /^foreach:/);
  assert.match(scopeOf("A", "defvar") ?? "", /^let:/);
  assert.match(scopeOf("B", "defvar") ?? "", /^foreach:/);
  assert.equal(scopeOf("G", "defvar"), undefined);
  assert.equal(
    table.findFirstDefinition("X", () => true),
    undefined,
  );
});

test("clearFile removes only the symbols of that file", () => {
  const table = new SymbolTable();
  const uriA = "file:///a.td";
  const uriB = "file:///b.td";

  table.addSymbol(makeSymbol("Foo", uriA));
  table.addSymbol(makeSymbol("Foo", uriB));
  table.clearFile(uriA);

  assert.deepEqual(table.getAllSymbolsInFile(uriA), []);
  assert.equal(
    table.findFirstDefinition("Foo", () => true)?.location.uri,
    uriB,
  );
});

test("findFirstDefinition filters by predicate and prefers definitions", () => {
  const table = new SymbolTable();
  const uri = "file:///first.td";

  table.addSymbol(makeSymbol("Foo", uri, true));
  table.addSymbol({ ...makeSymbol("Foo", uri), kind: "def" });
  table.addSymbol(makeSymbol("Foo", uri, false));
  table.addSymbol(makeSymbol("Bar", uri, true));

  const isClass = (s: Symbol) => s.kind === "class";
  assert.equal(table.findFirstDefinition("Foo", isClass)?.kind, "class");
  assert.equal(
    table.findFirstDefinition("Foo", isClass)?.isForwardDeclaration,
    false,
  );
  assert.equal(
    table.findFirstDefinition("Foo", (s) => s.kind === "def")?.kind,
    "def",
  );
  assert.equal(
    table.findFirstDefinition("Foo", (s) => s.kind === "multiclass"),
    undefined,
  );
  assert.equal(
    table.findFirstDefinition("Bar", isClass)?.isForwardDeclaration,
    true,
  );
});

test("foreach-generated def names are registered as synthetic defs", () => {
  const table = collectSymbols(`foreach Index = 0...2 in
  def sub#Index : SubRegIndex;
foreach Type = ["I", "U"] in
  foreach Index = 0-1 in
    def Type#Index#"_8bit" : Extract;
defvar Suffix = "_x";
foreach I = [1] in
  def V#I#Suffix : Base;
`);

  for (const name of ["sub0", "sub1", "sub2"]) {
    const symbol = find(table, name);
    assert.ok(symbol, name);
    assert.equal(symbol.kind, "def");
    assert.equal(symbol.isSynthetic, true);
    assert.equal(symbol.location.range.start.line, 1);
  }
  for (const name of ["I0_8bit", "I1_8bit", "U0_8bit", "U1_8bit"]) {
    assert.ok(find(table, name), name);
  }
  // Suffix is a defvar, whose value is not evaluated.
  assert.equal(find(table, "V1Suffix"), undefined);
  assert.equal(find(table, "V1_x"), undefined);
});

test("defs in a multiclass are marked and get no generated names", () => {
  const table = collectSymbols(`multiclass M {
  foreach I = [1] in
    def _#I : Base;
  def _y : Base;
}
def Top : Base;
`);

  assert.equal(find(table, "_1"), undefined);
  assert.equal(find(table, "_y")?.inMulticlass, true);
  assert.equal(find(table, "Top")?.inMulticlass, undefined);
});

test("defs in if statements are collected", () => {
  const table = collectSymbols(`if 1 then {
  def InThen : Base;
} else {
  def InElse : Base;
}
`);

  assert.ok(find(table, "InThen"));
  assert.ok(find(table, "InElse"));
});

test("pasted def names, foreach variables and fields with bang operators are collected", () => {
  const table = collectSymbols(`
foreach Type = ["I", "U"] in
  foreach Index = 0-3 in
    def Type#Index#"_8bit" : Extract<!shl(Index, 3), 255, !eq(Type, "U")>;
class Profile<VOPProfile P> {
  bit HasClamp = !if(!eq(P.ArgVT[0], v4bf16), 0, 1);
}
`);

  assert.ok(find(table, 'Type#Index#"_8bit"'));
  assert.ok(table.findFirstDefinition("Index", (s) => s.kind === "foreachVar"));
  assert.ok(find(table, "HasClamp", "class:Profile"));
});

test("fields whose values use value suffixes are collected", () => {
  const table = collectSymbols(`
class C<Profile P> {
  bit A = P.ArgVT[0].IsFP;
  bit B = matrix_a_fmt{0};
  string S = "prefix" # P.Name # "_suffix";
}
`);

  assert.ok(find(table, "A", "class:C"));
  assert.ok(find(table, "B", "class:C"));
  assert.ok(find(table, "S", "class:C"));
});

test("defs with pasted names and complex parent arguments are collected", () => {
  const table = collectSymbols(`
foreach I = [0, 2] in {
  def R#I#_R#!add(I, 1)#_suffix : Tuple<"_suffix", I>;
}
def D : Base<"R"#Index,
             !cast<Node>("N"#Index),
             (op !cast<Node>("V"#Index):$src)>;
class C<int N = !cond(!eq(A, B) : !add(A, 1), true : !mul(B, 2))>;
`);

  assert.ok(find(table, "R#I#_R#!add(I,1)#_suffix"));
  assert.ok(find(table, "D"));
  assert.ok(find(table, "N", "class:C"));
});
