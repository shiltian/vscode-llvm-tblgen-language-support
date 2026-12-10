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

  const classDef = table.findDefinition("C");
  assert.ok(classDef);
  assert.equal(classDef.kind, "class");

  const recordDef = table.findDefinition("R");
  assert.ok(recordDef);
  assert.equal(recordDef.kind, "def");

  const templateArg = table.findDefinition("N", "class:C");
  assert.ok(templateArg);
  assert.equal(templateArg.kind, "templateArg");

  const field = table.findDefinition("F", "class:C");
  assert.ok(field);
  assert.equal(field.kind, "field");

  const defvar = table.findDefinition("V", "class:C");
  assert.ok(defvar);
  assert.equal(defvar.kind, "defvar");

  assert.equal(table.findReferences("Base").length, 1);
  assert.ok(table.findReferences("N").length >= 2);
});

test("field access adds reference for object but not field name", () => {
  const table = collectSymbols(`
defvar P = Obj.Field;
`);

  assert.equal(table.findReferences("Obj").length, 1);
  assert.equal(table.findReferences("Field").length, 0);
});

test("let and foreach define scoped symbols", () => {
  const table = collectSymbols(`
let X = 1 in {
  defvar A = X;
}
foreach I = [1, 2] in {
  defvar B = I;
}
`);

  const xDefs = table.findAllDefinitions("X");
  assert.ok(xDefs.some((d) => d.kind === "letBinding"));

  const iDefs = table.findAllDefinitions("I");
  assert.ok(iDefs.some((d) => d.kind === "foreachVar"));

  const xRef = table
    .findReferences("X")
    .find((ref) => ref.scope?.startsWith("let:"));
  assert.ok(xRef);
  const xDef = table.findDefinition("X", xRef.scope);
  assert.equal(xDef?.kind, "letBinding");

  const iRef = table
    .findReferences("I")
    .find((ref) => ref.scope?.startsWith("foreach:"));
  assert.ok(iRef);
  const iDef = table.findDefinition("I", iRef.scope);
  assert.equal(iDef?.kind, "foreachVar");
});

test("clearFile removes only symbols and references from that file", () => {
  const table = new SymbolTable();
  const uriA = "file:///a.td";
  const uriB = "file:///b.td";

  table.addSymbol(makeSymbol("Foo", uriA));
  table.addSymbol(makeSymbol("Foo", uriB));
  table.addReference({
    name: "Foo",
    location: {
      uri: uriA,
      range: {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 3 },
      },
    },
  });

  assert.equal(table.findAllDefinitions("Foo").length, 2);
  assert.equal(table.findReferences("Foo").length, 1);

  table.clearFile(uriA);

  const defsAfter = table.findAllDefinitions("Foo");
  assert.equal(defsAfter.length, 1);
  assert.equal(defsAfter[0].location.uri, uriB);
  assert.equal(table.findReferences("Foo").length, 0);
});

test("findDefinition prefers non-forward declaration", () => {
  const table = new SymbolTable();
  const uri = "file:///forward.td";

  table.addSymbol(makeSymbol("Foo", uri, true));
  table.addSymbol(makeSymbol("Foo", uri, false));

  const def = table.findDefinition("Foo");
  assert.ok(def);
  assert.equal(def.isForwardDeclaration, false);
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
    const symbol = table.findDefinition(name);
    assert.ok(symbol, name);
    assert.equal(symbol.kind, "def");
    assert.equal(symbol.isSynthetic, true);
    assert.equal(symbol.location.range.start.line, 1);
  }
  for (const name of ["I0_8bit", "I1_8bit", "U0_8bit", "U1_8bit"]) {
    assert.ok(table.findDefinition(name), name);
  }
  // Suffix is a defvar, whose value is not evaluated.
  assert.equal(table.findDefinition("V1Suffix"), undefined);
  assert.equal(table.findDefinition("V1_x"), undefined);
});

test("defs in a multiclass are marked and get no generated names", () => {
  const table = collectSymbols(`multiclass M {
  foreach I = [1] in
    def _#I : Base;
  def _y : Base;
}
def Top : Base;
`);

  assert.equal(table.findDefinition("_1"), undefined);
  assert.equal(table.findDefinition("_y")?.inMulticlass, true);
  assert.equal(table.findDefinition("Top")?.inMulticlass, undefined);
});

test("defs in if statements are collected", () => {
  const table = collectSymbols(`if 1 then {
  def InThen : Base;
} else {
  def InElse : Base;
}
`);

  assert.ok(table.findDefinition("InThen"));
  assert.ok(table.findDefinition("InElse"));
});

test("getSymbolAtPosition prefers references over symbols", () => {
  const table = new SymbolTable();
  const uri = "file:///position.td";
  const range = {
    start: { line: 2, character: 1 },
    end: { line: 2, character: 4 },
  };

  table.addSymbol({
    name: "Sym",
    kind: "def",
    location: { uri, range },
  });
  table.addReference({
    name: "Ref",
    location: { uri, range },
  });

  const atPos = table.getSymbolAtPosition(uri, 2, 2);
  assert.ok(atPos);
  assert.equal(atPos.name, "Ref");
});

test("importData rebuilds name and position lookup indexes", () => {
  const source = new SymbolTable();
  const uri = "file:///imported.td";
  const symbolRange = {
    start: { line: 3, character: 2 },
    end: { line: 3, character: 8 },
  };
  const refRange = {
    start: { line: 5, character: 4 },
    end: { line: 5, character: 10 },
  };

  source.addSymbol({
    name: "Imported",
    kind: "def",
    location: { uri, range: symbolRange },
  });
  source.addReference({
    name: "Imported",
    location: { uri, range: refRange },
  });

  const restored = new SymbolTable();
  const exported = source.exportData();
  restored.importData(exported.symbols, exported.references);

  assert.equal(restored.findAllDefinitions("Imported").length, 1);
  assert.equal(restored.findReferences("Imported").length, 1);
  assert.equal(restored.getSymbolAtPosition(uri, 3, 3)?.name, "Imported");
  assert.equal(restored.getSymbolAtPosition(uri, 5, 5)?.name, "Imported");
});

test("complex pattern expressions collect useful references", () => {
  const table = collectSymbols(`
def : GCNPat<
  (ThreeOpFrag<frag, add> v2i64:$src0, v2i64:$src1, v2i64:$src2),
  (Inst VSrc:$src0, (i32 (EXTRACT_SUBREG $src1, sub0)), VSrc:$src2)
>;
`);

  for (const name of [
    "GCNPat",
    "ThreeOpFrag",
    "Inst",
    "VSrc",
    "EXTRACT_SUBREG",
  ]) {
    assert.ok(table.findReferences(name).length > 0, name);
  }
});

test("generated names and indexed bang args collect symbols and references", () => {
  const table = collectSymbols(`
foreach Type = ["I", "U"] in
  foreach Index = 0-3 in
    def Type#Index#"_8bit" : Extract<!shl(Index, 3), 255, !eq(Type, "U")>;
class Profile<VOPProfile P> {
  bit HasClamp = !if(!eq(P.ArgVT[0], v4bf16), 0, 1);
}
`);

  assert.ok(table.findDefinition('Type#Index#"_8bit"'));
  assert.ok(
    table.findAllDefinitions("Index").some((d) => d.kind === "foreachVar"),
  );
  assert.ok(table.findDefinition("HasClamp", "class:Profile"));
  assert.ok(table.findReferences("Extract").length > 0);
  assert.ok(table.findReferences("Index").length > 0);
  assert.ok(table.findReferences("Type").length > 0);
  assert.ok(table.findReferences("P").length > 0);
  assert.ok(table.findReferences("v4bf16").length > 0);
});

test("LLVM value suffix expressions collect useful references", () => {
  const table = collectSymbols(`
class C<Profile P> {
  bit A = P.ArgVT[0].IsFP;
  bit B = matrix_a_fmt{0};
  string S = "prefix" # P.Name # "_suffix";
}
let append Predicates = [HasFoo] in def D : Base;
`);

  assert.ok(table.findDefinition("A", "class:C"));
  assert.ok(table.findDefinition("B", "class:C"));
  assert.ok(table.findDefinition("S", "class:C"));
  assert.ok(
    table.findAllDefinitions("Predicates").some((d) => d.kind === "letBinding"),
  );
  for (const name of ["P", "ArgVT", "IsFP", "matrix_a_fmt", "HasFoo"]) {
    assert.ok(table.findReferences(name).length > 0, name);
  }
});

test("pasted generated names keep parent and value references", () => {
  const table = collectSymbols(`
foreach I = [0, 2] in {
  def R#I#_R#!add(I, 1)#_suffix : Tuple<"_suffix", I>;
}
def D : Base<"R"#Index,
             !cast<Node>("N"#Index),
             (op !cast<Node>("V"#Index):$src)>;
class C<int N = !cond(!eq(A, B) : !add(A, 1), true : !mul(B, 2))>;
`);

  assert.ok(table.findDefinition("R#I#_R#!add(I,1)#_suffix"));
  assert.ok(table.findDefinition("D"));
  for (const name of ["Tuple", "Base", "Node", "Index", "A", "B"]) {
    assert.ok(table.findReferences(name).length > 0, name);
  }
});
