import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { LspTestClient, openDocument, withServer } from "./lspTestClient";

async function definition(
  client: LspTestClient,
  file: string,
  line: number,
  character: number,
): Promise<{ file: string; line: number } | null> {
  const location = await client.request("textDocument/definition", {
    textDocument: { uri: pathToFileURL(file).toString() },
    position: { line, character },
  });
  return location
    ? {
        file: path.basename(fileURLToPath(location.uri)),
        line: location.range.start.line,
      }
    : null;
}

function lazyIndexCounts(client: LspTestClient): number[] {
  return client.logs
    .map((message) => /Lazy indexing: (\d+) files/.exec(message))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]));
}

test("opening another file reuses the index and the include graph", async () => {
  await withServer(
    {
      "Root.td": 'include "Base.td"\ninclude "A.td"\ninclude "B.td"\n',
      "Base.td": "class Base;\n",
      "A.td": "def DefA : Base;\n",
      "B.td": "def DefB : Base;\n",
    },
    async (client, dir) => {
      const a = path.join(dir, "A.td");
      const b = path.join(dir, "B.td");

      openDocument(client, a);
      assert.deepEqual(await definition(client, a, 0, 12), {
        file: "Base.td",
        line: 0,
      });
      openDocument(client, b);
      assert.deepEqual(await definition(client, b, 0, 12), {
        file: "Base.td",
        line: 0,
      });

      assert.deepEqual(lazyIndexCounts(client), [3, 1]);
      const graphBuilds = client.logs.filter((message) =>
        message.includes("Include graph built"),
      );
      assert.equal(graphBuilds.length, 1);
    },
  );
});

test("editing a document's includes indexes the newly visible files", async () => {
  await withServer(
    {
      "Root.td": 'include "Main.td"\n',
      "Main.td": "def X;\n",
      "Extra.td": "class Extra;\n",
    },
    async (client, dir) => {
      const main = path.join(dir, "Main.td");
      openDocument(client, main);
      client.notify("textDocument/didChange", {
        textDocument: { uri: pathToFileURL(main).toString(), version: 2 },
        contentChanges: [{ text: 'include "Extra.td"\ndef Y : Extra;\n' }],
      });

      assert.deepEqual(await definition(client, main, 1, 9), {
        file: "Extra.td",
        line: 0,
      });
      assert.deepEqual(lazyIndexCounts(client), [2, 1]);
    },
  );
});

test("diagnostics are published only for open documents", async () => {
  await withServer(
    {
      "Root.td": 'include "Broken.td"\ninclude "Main.td"\n',
      "Broken.td": "class {\n",
      "Main.td": "def X;\n",
    },
    async (client, dir) => {
      const broken = path.join(dir, "Broken.td");
      const main = path.join(dir, "Main.td");
      const publishedFiles = () =>
        client.notifications
          .filter((m) => m.method === "textDocument/publishDiagnostics")
          .map((m) => path.basename(fileURLToPath(m.params.uri)));

      openDocument(client, main);
      await definition(client, main, 0, 4);
      assert.deepEqual(publishedFiles(), ["Main.td"]);

      const brokenDiagnostics = client.waitForNotification(
        (m) =>
          m.method === "textDocument/publishDiagnostics" &&
          m.params.uri === pathToFileURL(broken).toString(),
      );
      openDocument(client, broken);
      assert.ok((await brokenDiagnostics).params.diagnostics.length > 0);
    },
  );
});

test("definitions follow TableGen scoping and generated names", async () => {
  const main = `class Inst<Profile P> {
  int A = P.Num;
  int B = P.D.Size;
  int C = !cast<Profile>("P").Num;
}
defm FeatureX : AMDGPUFeature;
defvar L = [HasFeatureX, sub2];
def Y { string N = "pre"#P; }
`;
  await withServer(
    {
      "Root.td": 'include "Base.td"\ninclude "Main.td"\n',
      "Base.td": `class Desc { int Size = 0; }
class Profile { Desc D = ?; int Num = 1; }
def P : Profile;
multiclass AMDGPUFeature { def Has#NAME; }
foreach Index = 0...3 in def sub#Index;
`,
      "Main.td": main,
    },
    async (client, dir) => {
      const file = path.join(dir, "Main.td");
      const lines = main.split("\n");
      const at = (line: number, word: string) =>
        definition(client, file, line, lines[line].indexOf(word));
      openDocument(client, file);

      // The template argument, not the def of the same name.
      assert.deepEqual(await at(1, "P."), { file: "Main.td", line: 0 });
      assert.deepEqual(await at(2, "Size"), { file: "Base.td", line: 0 });
      assert.deepEqual(await at(3, "Num"), { file: "Base.td", line: 1 });
      assert.deepEqual(await at(6, "HasFeatureX"), {
        file: "Main.td",
        line: 5,
      });
      assert.deepEqual(await at(6, "sub2"), { file: "Base.td", line: 4 });
      // A name after # that is not a local is a string.
      assert.equal(await at(7, "P;"), null);
    },
  );
});

test("a def named like a defm wins over the defm", async () => {
  const main = "def Op;\ndefvar L = [Op, Full, Arg];\n";
  await withServer(
    {
      "Root.td": 'include "Base.td"\ninclude "Main.td"\n',
      "Base.td": `multiclass Feature { def Has#NAME; }
multiclass WithName { def NAME; }
multiclass WithSuffix<string S> { def NAME#S; }
defm Op : Feature;
defm Full : WithName;
defm Arg : WithSuffix<"">;
`,
      "Main.td": main,
    },
    async (client, dir) => {
      const file = path.join(dir, "Main.td");
      const line = main.split("\n")[1];
      const at = (word: string) =>
        definition(client, file, 1, line.indexOf(word));
      openDocument(client, file);
      // The def, not the defm, whose only record is HasOp.
      assert.deepEqual(await at("Op"), { file: "Main.td", line: 0 });
      assert.deepEqual(await at("Full"), { file: "Base.td", line: 4 });
      // Its multiclass may define Arg itself.
      assert.deepEqual(await at("Arg"), { file: "Base.td", line: 5 });
    },
  );
});

test("a request right after opening a file sees names generated by defms", async () => {
  await withServer(
    {
      "Root.td": 'include "Base.td"\ninclude "Main.td"\n',
      "Base.td": "multiclass M { def Has#NAME; }\n",
      "Main.td": "defm X : M;\ndefvar L = [HasX];\n",
    },
    async (client, dir) => {
      const main = path.join(dir, "Main.td");
      openDocument(client, main);
      assert.deepEqual(await definition(client, main, 1, 12), {
        file: "Main.td",
        line: 0,
      });
    },
  );
});

test("a watched file change re-indexes only that file", async () => {
  await withServer(
    {
      "Root.td": 'include "Base.td"\ninclude "Main.td"\n',
      "Base.td": "class Base;\n",
      "Main.td": "def X : Base;\ndef Y : Later;\n",
    },
    async (client, dir) => {
      const base = path.join(dir, "Base.td");
      const main = path.join(dir, "Main.td");
      openDocument(client, main);
      assert.equal(await definition(client, main, 1, 9), null);

      fs.writeFileSync(base, "class Base;\nclass Later;\n", "utf-8");
      client.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: pathToFileURL(base).toString(), type: 2 }],
      });

      assert.deepEqual(await definition(client, main, 1, 9), {
        file: "Base.td",
        line: 1,
      });
      assert.deepEqual(lazyIndexCounts(client), [3, 1]);
    },
  );
});
