import assert from "node:assert/strict";
import test from "node:test";

import { parseTableGen } from "../server/parser";
import {
  Declaration,
  ResolverIndex,
  findDefinition,
} from "../server/scopeResolver";
import { SymbolCollector, SymbolTable } from "../server/symbols";
import { TypeCollector, TypeSystem } from "../server/typeSystem";
import { MultiClassDef, ParsedFile, Symbol } from "../server/types";

const URI = "file:///test.td";

function indexFor(parsed: ParsedFile): ResolverIndex {
  const symbols = new SymbolTable();
  new SymbolCollector(symbols, parsed.uri).collect(parsed);
  const types = new TypeSystem();
  new TypeCollector(types, parsed.uri).collect(parsed);
  const multiclasses = new Map<string, MultiClassDef>();
  for (const statement of parsed.statements) {
    if (statement.type === "MultiClassDef") {
      multiclasses.set(statement.name.name, statement);
    }
  }
  const isGlobal = (s: Symbol) =>
    s.kind === "defvar"
      ? s.scope === undefined
      : ["def", "defset"].includes(s.kind) && !s.inMulticlass;

  return {
    findClass: (name) =>
      symbols.findFirstDefinition(name, (s) => s.kind === "class")?.location,
    findMulticlass: (name) => {
      const node = multiclasses.get(name);
      return node && { location: { uri: URI, range: node.name.range }, node };
    },
    findField: (className, fieldName) => {
      const field = types.findFieldDefinition(className, fieldName);
      return (
        field && {
          location: field.location,
          className: field.type.kind === "class" ? field.type.name : undefined,
        }
      );
    },
    findGlobal: (name) => {
      const symbol =
        symbols.findFirstDefinition(name, isGlobal) ??
        symbols.findFirstDefinition(
          name,
          (s) => s.kind === "defm" && !s.inMulticlass,
        );
      return symbol && { location: symbol.location, symbolKind: symbol.kind };
    },
  };
}

/** The declaration of the name at `@@`, and the source without the marker. */
function declarationAt(source: string): {
  declaration: Declaration | undefined;
  text: string;
} {
  const offset = source.indexOf("@@");
  const text = source.slice(0, offset) + source.slice(offset + 2);
  const before = text.slice(0, offset);
  const position = {
    line: before.split("\n").length - 1,
    character: offset - before.lastIndexOf("\n") - 1,
  };
  const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(offset))![0];

  const parsed = parseTableGen(text, URI);
  const declaration = findDefinition(parsed, position, word, indexFor(parsed));
  return { declaration, text };
}

/**
 * What the name at `@@` resolves to, as "kind line:text" with a 0-based line,
 * or undefined.
 */
function resolve(source: string): string | undefined {
  const { declaration, text } = declarationAt(source);
  if (!declaration) {
    return undefined;
  }
  const { start, end } = declaration.location.range;
  const line = text.split("\n")[start.line];
  return `${declaration.kind} ${start.line}:${line.slice(start.character, end.character)}`;
}

/** For a declaration at `@@`: "<what it declares> local|global". */
function declared(source: string): string | undefined {
  const { declaration } = declarationAt(source);
  return declaration?.kind === "declaration"
    ? `${declaration.declares} ${declaration.local ? "local" : "global"}`
    : undefined;
}

test("a template argument shadows a global def", () => {
  const source = `def P;
class C<int P> {
  int X = @@P;
}`;
  assert.equal(resolve(source), "templateArg 1:P");
});

test("a multiclass template argument is visible in its defs", () => {
  const source = `class Profile;
class VOP<Profile Pfl>;
def P : Profile;
multiclass M<Profile P> {
  def _e64 : VOP<@@P>;
}`;
  assert.equal(resolve(source), "templateArg 3:P");
});

test("a field of the record shadows an outer template argument", () => {
  const source = `class Base { int Size = 0; }
multiclass M<int Size> {
  def X : Base {
    int Other = @@Size;
  }
}`;
  assert.equal(resolve(source), "field 0:Size");
});

test("parent arguments only see the fields of earlier parents", () => {
  const prelude = `class A { int F = 1; }
class B<int V>;
`;
  assert.equal(resolve(prelude + "def X : B<@@F>, A;"), undefined);
  assert.equal(resolve(prelude + "def Y : A, B<@@F>;"), "field 0:F");
});

test("a template argument default only sees earlier arguments", () => {
  assert.equal(resolve("class C<int A = @@B, int B = 0>;"), undefined);
  assert.equal(resolve("class C<int A = 0, int B = @@A>;"), "templateArg 0:A");
});

test("defvars and foreach iterators are local", () => {
  const source = `def J;
foreach I = [1, 2] in {
  defvar J = I;
  def X#I { int V = @@J; }
}`;
  assert.equal(resolve(source), "defvar 2:J");
  assert.equal(
    resolve(`foreach I = [1, 2] in {
  def X#I { int V = @@I; }
}`),
    "iterator 0:I",
  );
});

test("a defvar is visible only after its declaration", () => {
  const source = `def J;
class C {
  int A = @@J;
  defvar J = 1;
}`;
  assert.equal(resolve(source), "global 0:J");
});

test("!foreach and !foldl bind variables in their bodies", () => {
  assert.equal(
    resolve("defvar L = !foreach(x, [1, 2], !add(@@x, 1));"),
    "iterator 0:x",
  );
  assert.equal(
    resolve("defvar S = !foldl(0, [1, 2], acc, x, !add(@@acc, x));"),
    "iterator 0:acc",
  );
});

test("bang operator variables in a foreach range resolve", () => {
  const source = "foreach B = !filter(v, [1, 2], !eq(v, 1)) in def X#B;";
  const at = (offset: number) =>
    resolve(source.slice(0, offset) + "@@" + source.slice(offset));
  assert.equal(at(source.indexOf("v,")), "declaration 0:v");
  assert.equal(at(source.indexOf("v, 1")), "iterator 0:v");
  assert.equal(at(source.lastIndexOf("B")), "iterator 0:B");
});

test("names in a pasted def name are local or literal", () => {
  assert.equal(resolve("foreach I = [1] in def sub#@@I;"), "iterator 0:I");
  // `sub` is a string here, even though a def of that name exists.
  assert.equal(resolve("def sub;\nforeach I = [1] in def @@sub#I;"), undefined);
  // Arguments of a bang operator in a name are ordinary values.
  assert.equal(
    resolve("def Foo;\nforeach I = [1] in def X#!cast<string>(@@Foo);"),
    "global 0:Foo",
  );
});

test("a name after # is local or literal", () => {
  assert.equal(resolve('def Foo;\nclass C<string S = "x"#@@Foo>;'), undefined);
  assert.equal(
    resolve('class C<string Foo, string S = "x"#@@Foo>;'),
    "templateArg 0:Foo",
  );
  assert.equal(
    resolve('class K<int I> { string N = ""; }\ndefvar S = "x"#@@K<1>.N;'),
    "class 0:K",
  );
});

test("NAME has no declaration", () => {
  assert.equal(
    resolve('multiclass M { def NAME#"_x" { string N = @@NAME; } }'),
    undefined,
  );
});

test("a let in a record body targets the record's field", () => {
  const source = `class Base { int F = 0; }
def : Base { let @@F = 1; }`;
  assert.equal(resolve(source), "field 0:F");
});

test("a let ... in targets fields of records a defm instantiates", () => {
  const source = `class Base { int F = 0; }
multiclass M { def _a : Base; }
let @@F = 1 in defm X : M;`;
  assert.equal(resolve(source), "field 0:F");
});

test("classes and multiclasses are separate namespaces", () => {
  const prelude = `class Foo;
multiclass Foo { def _a; }
`;
  assert.equal(resolve(prelude + "defm X : @@Foo;"), "multiclass 1:Foo");
  assert.equal(resolve(prelude + "def Y : @@Foo;"), "class 0:Foo");
});

test("a DAG operator is a global unless a local shadows it", () => {
  assert.equal(
    resolve("def ins;\nclass C { dag D = (@@ins); }"),
    "global 0:ins",
  );
  const source = `class SDNode;
def add : SDNode;
class Pat<SDNode add> { dag D = (@@add 1, 2); }`;
  assert.equal(resolve(source), "templateArg 2:add");
});

test("names in DAG arguments, casts and value suffixes resolve", () => {
  const prelude = `class Node;
class Pat<dag P>;
def VSrc;
defvar fmt = 0;
`;
  assert.equal(
    resolve(`${prelude}def : Pat<(Node @@VSrc:$src0, (Node $src1))>;`),
    "global 2:VSrc",
  );
  assert.equal(
    resolve(`${prelude}defvar N = !cast<@@Node>("V"#fmt);`),
    "class 0:Node",
  );
  assert.equal(resolve(`${prelude}defvar B = @@fmt{0};`), "defvar 3:fmt");
  assert.equal(
    resolve(`${prelude}class C<Node P> { bit A = @@P.X[0].Y; }`),
    "templateArg 4:P",
  );
});

test("a redeclared field resolves to the inherited field", () => {
  const source = `class Base { int F = 0; }
class D : Base { int @@F = 1; }`;
  assert.equal(resolve(source), "field 0:F");
});

test("a plain def name declares the def", () => {
  assert.equal(resolve("class C;\ndef @@X : C;"), "declaration 1:X");
});

test("declarations tell what they declare and whether they are local", () => {
  assert.equal(declared("class @@C;"), "class global");
  assert.equal(declared("multiclass @@M { def _a; }"), "multiclass global");
  assert.equal(declared("def @@R;"), "record global");
  assert.equal(declared("multiclass M { def @@_a; }"), "record local");
  assert.equal(
    declared("class F;\ndefset list<F> @@S = { def A : F; }"),
    "defset global",
  );
  assert.equal(declared("defvar @@V = 1;"), "defvar global");
  assert.equal(declared("let X = 1 in { defvar @@V = 1; }"), "defvar local");
  assert.equal(declared("class C { defvar @@V = 1; }"), "defvar local");
  assert.equal(declared("class C<int @@A>;"), "templateArg local");
  assert.equal(declared("foreach @@I = [1] in def X#I;"), "foreachVar local");
  assert.equal(declared("defvar L = !foreach(@@x, [1], x);"), "iterator local");
  assert.equal(declared("class C { int @@F = 0; }"), "field global");
});

test("if statements resolve names in the branch at the position", () => {
  const source = `def T;
multiclass M<bit B, int T> {
  if B then {
    def _a { int V = 0; }
  } else {
    def _b { int V = @@T; }
  }
}`;
  assert.equal(resolve(source), "templateArg 1:T");
});
