import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { renameEdits } from "../server/references";
import { Range } from "../server/types";
import { LspTestClient, openDocument, withServer } from "./lspTestClient";

type Cursor = { file: string; position: { line: number; character: number } };

/**
 * Files from sources with `[[name]]` around the expected references and `@@`
 * before each name a request starts from.
 */
function unmark(sources: Record<string, string>) {
  const files: Record<string, string> = {};
  const marked: string[] = [];
  const cursors: Cursor[] = [];
  for (const [file, source] of Object.entries(sources)) {
    let text = "";
    let line = 0;
    let character = 0;
    let start = 0;
    for (let i = 0; i < source.length;) {
      if (source.startsWith("[[", i)) {
        start = character;
        i += 2;
      } else if (source.startsWith("]]", i)) {
        marked.push(`${file}:${line}:${start}-${character}`);
        i += 2;
      } else if (source.startsWith("@@", i)) {
        cursors.push({ file, position: { line, character } });
        i += 2;
      } else {
        const c = source[i++];
        text += c;
        [line, character] = c === "\n" ? [line + 1, 0] : [line, character + 1];
      }
    }
    files[file] = text;
  }
  return { files, marked: marked.sort(), cursors };
}

/** Run `body` with the files included by Root.td in order. */
function withFiles(
  files: Record<string, string>,
  body: (client: LspTestClient, dir: string) => Promise<void>,
): Promise<void> {
  const root = Object.keys(files)
    .map((file) => `include "${file}"\n`)
    .join("");
  return withServer({ "Root.td": root, ...files }, body);
}

function textDocument(dir: string, file: string) {
  return { uri: pathToFileURL(path.join(dir, file)).toString() };
}

/** Locations as "File.td:line:start-end". */
function describe(locations: { uri: string; range: Range }[]): string[] {
  return locations
    .map(({ uri, range }) => {
      const file = path.basename(fileURLToPath(uri));
      return `${file}:${range.start.line}:${range.start.character}-${range.end.character}`;
    })
    .sort();
}

/** Check that references from every `@@` are exactly the marked names. */
async function expectReferences(
  sources: Record<string, string>,
  includeDeclaration = true,
): Promise<void> {
  const { files, marked, cursors } = unmark(sources);
  await withFiles(files, async (client, dir) => {
    for (const cursor of cursors) {
      openDocument(client, path.join(dir, cursor.file));
      const locations = await client.request("textDocument/references", {
        textDocument: textDocument(dir, cursor.file),
        position: cursor.position,
        context: { includeDeclaration },
      });
      const { line, character } = cursor.position;
      assert.deepEqual(
        describe(locations ?? []),
        marked,
        `from ${cursor.file}:${line}:${character}`,
      );
    }
  });
}

/** The files after renaming the name at `@@` to `newName`. */
async function renamed(
  sources: Record<string, string>,
  newName: string,
): Promise<Record<string, string>> {
  const { files, cursors } = unmark(sources);
  const result = { ...files };
  await withFiles(files, async (client, dir) => {
    const [{ file, position }] = cursors;
    openDocument(client, path.join(dir, file));
    const edit = await client.request("textDocument/rename", {
      textDocument: textDocument(dir, file),
      position,
      newName,
    });
    for (const [uri, edits] of Object.entries(edit.changes)) {
      const name = path.basename(fileURLToPath(uri));
      const lines = result[name].split("\n");
      const sorted = (edits as { range: Range; newText: string }[]).sort(
        (a, b) =>
          b.range.start.line - a.range.start.line ||
          b.range.start.character - a.range.start.character,
      );
      for (const { range, newText } of sorted) {
        const text = lines[range.start.line];
        lines[range.start.line] =
          text.slice(0, range.start.character) +
          newText +
          text.slice(range.end.character);
      }
      result[name] = lines.join("\n");
    }
  });
  return result;
}

test("references to a template argument stay in its class or multiclass", async () => {
  await expectReferences({
    "Main.td": `class C<int W> { int A = W; }
multiclass M<int [[@@W]]> {
  def _a : C<[[W]]>;
  def _b { int F = [[@@W]]; }
}
multiclass N<int W> { def _a : C<W>; }
def W;
def X : C<W>;
`,
  });
});

test("references to a class cover forward declarations and every file but not a def of the same name", async () => {
  await expectReferences({
    "Base.td": `class [[@@Inst]];
class Uses<[[Inst]] I>;
class [[Inst]] { int Size = 0; }
`,
    "Main.td": `def Inst : [[@@Inst]];
def Y { [[Inst]] I = Inst; }
defvar V = !cast<[[Inst]]>("Inst");
`,
  });
});

test("references to a field cover lets, field accesses and redeclarations", async () => {
  await expectReferences({
    "Main.td": `class A { int [[@@F]] = 0; }
class B : A { let [[F]] = 1; }
class C : B { int [[F]] = 2; }
def X : C { let [[@@F]] = 3; }
def Y { int G = X.[[F]]; }
let [[F]] = 4 in def Z : A;
class D { int F = 5; }
def W : D { let F = 6; }
`,
  });
});

test("references to a defm include the names it generates", async () => {
  await expectReferences({
    "Base.td": "multiclass Feature { def Has#NAME; def NAME#_On; }\n",
    "Main.td": `defm [[@@Foo]] : Feature;
defvar L = [ [[HasFoo]], [[Foo_On]] ];
defm Bar : Feature;
defvar M = [HasBar, [[HasFoo]]];
`,
  });
});

test("references to a generated name find only that name", async () => {
  await expectReferences({
    "Base.td": "multiclass Feature { def Has#NAME; def NAME#_On; }\n",
    "Main.td": `defm [[Foo]] : Feature;
defvar L = [ [[@@HasFoo]], Foo_On ];
`,
  });
});

test("references from a pasted def name find the names it generates", async () => {
  await expectReferences({
    "Main.td": `foreach I = [0, 1] in def [[@@sub#I]];
defvar L = [ [[sub0]], [[sub1]] ];
def sub;
defvar M = [sub];
`,
  });
});

test("references to locals of a multiclass stay in it", async () => {
  await expectReferences({
    "Main.td": `multiclass M { defvar [[@@x]] = 1; def _a { int F = [[x]]; } }
multiclass N { defvar x = 2; def _a { int F = x; } }
defvar x = 3;
`,
  });
  await expectReferences({
    "Main.td": `multiclass M { defvar x = 1; def [[@@_a]] { int F = x; } }
multiclass N { defvar x = 2; def _a { int F = x; } }
`,
  });
});

test("references to a top-level defvar cross files except where a local hides it", async () => {
  await expectReferences({
    "Base.td": "defvar [[@@Width]] = 32;\n",
    "Main.td": `def X { int W = [[Width]]; }
class C<int Width> { int V = Width; }
foreach Width = [1] in def Y#Width;
`,
  });
});

test("references can leave out the declaration", async () => {
  await expectReferences(
    { "Main.td": "class C<int @@W> { int A = [[W]]; int B = [[W]]; }\n" },
    false,
  );
});

test("renaming a defm renames its part of the generated names", async () => {
  const base = "multiclass Feature { def Has#NAME; def NAME#_On; }\n";
  const files = await renamed(
    {
      "Base.td": base,
      "Main.td": "defm @@Foo : Feature;\ndefvar L = [HasFoo, Foo_On];\n",
    },
    "Baz",
  );
  assert.equal(files["Base.td"], base);
  assert.equal(
    files["Main.td"],
    "defm Baz : Feature;\ndefvar L = [HasBaz, Baz_On];\n",
  );
});

test("renaming a class from a use renames it in every file", async () => {
  const files = await renamed(
    {
      "Base.td": "class Inst;\nclass Inst { int Size = 0; }\n",
      "Main.td": "def Inst : @@Inst;\ndef Y { Inst I = Inst; }\n",
    },
    "Instr",
  );
  assert.equal(
    files["Base.td"],
    "class Instr;\nclass Instr { int Size = 0; }\n",
  );
  assert.equal(
    files["Main.td"],
    "def Inst : Instr;\ndef Y { Instr I = Inst; }\n",
  );
});

test("renaming a template argument leaves other classes alone", async () => {
  const files = await renamed(
    {
      "Main.td":
        "class C<int @@W> { int A = W; }\nclass D<int W> { int A = W; }\n",
    },
    "Width",
  );
  assert.equal(
    files["Main.td"],
    "class C<int Width> { int A = Width; }\nclass D<int W> { int A = W; }\n",
  );
});

test("rename refuses generated names, keywords and invalid new names", async () => {
  const main = `defm Foo : Feature;
defvar L = [HasFoo];
defvar S = "Foo";
foreach I = [0] in def sub#I;
`;
  await withFiles(
    {
      "Base.td": "multiclass Feature { def Has#NAME; }\n",
      "Main.td": main,
    },
    async (client, dir) => {
      openDocument(client, path.join(dir, "Main.td"));
      const lines = main.split("\n");
      const at = (line: number, word: string) => ({
        textDocument: textDocument(dir, "Main.td"),
        position: { line, character: lines[line].indexOf(word) },
      });
      const prepare = (line: number, word: string) =>
        client.request("textDocument/prepareRename", at(line, word));
      const rename = (newName: string) =>
        client.request("textDocument/rename", { ...at(0, "Foo"), newName });

      assert.deepEqual(await prepare(0, "Foo"), {
        range: {
          start: { line: 0, character: 5 },
          end: { line: 0, character: 8 },
        },
        placeholder: "Foo",
      });
      await assert.rejects(prepare(1, "HasFoo"), /generated from 'Foo'/);
      await assert.rejects(prepare(3, "sub"), /named by pasting/);
      assert.equal(await prepare(0, "defm"), null);
      assert.equal(await prepare(2, "Foo"), null);
      await assert.rejects(rename("1Foo"), /not a valid TableGen identifier/);
      await assert.rejects(rename("class"), /keyword/);
    },
  );
});

test("rename refuses a generated name holding the old name twice", () => {
  const range = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 3 },
  };
  const target = {
    origin: { uri: "file:///a.td", range, name: "A" },
    declaration: { uri: "file:///a.td", range },
    name: "A",
    local: false,
  };
  assert.deepEqual(
    renameEdits(target, [{ uri: "file:///a.td", range, name: "A_A" }], "B"),
    { error: "can't tell which part of 'A_A' is 'A'" },
  );
});
