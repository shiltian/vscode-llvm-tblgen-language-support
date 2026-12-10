import assert from "node:assert/strict";
import test from "node:test";

import { Lexer } from "../server/parser";

function tokenize(text: string) {
  const lexer = new Lexer(text, "file:///lexer_test.td");
  return lexer.tokenize();
}

test("tokenizes decimal, hex, binary, and negative numbers", () => {
  const tokens = tokenize("1 -42 0x1A 0b101");
  const numbers = tokens.filter((t) => t.type === "number").map((t) => t.value);
  assert.deepEqual(numbers, ["1", "-42", "0x1A", "0b101"]);
});

test("tokenizes bang operator and punctuation used by templates", () => {
  const tokens = tokenize("!cast<Foo<Bar>>(X)");
  const values = tokens.map((t) => t.value);

  assert.ok(values.includes("!cast"));
  assert.ok(values.includes("<"));
  assert.ok(values.includes(">"));
  assert.ok(values.includes("("));
  assert.ok(values.includes(")"));
});

test("skips line and block comments", () => {
  const tokens = tokenize(`
// line comment
class A /* block */ {
  int X;
}
`);
  const values = tokens.map((t) => t.value);
  assert.ok(values.includes("class"));
  assert.ok(values.includes("A"));
  assert.ok(values.includes("int"));
  assert.ok(!values.includes("line"));
  assert.ok(!values.includes("block"));
});

test("tokenizes string and code block literals", () => {
  const tokens = tokenize('"hello" [{ code body }]');
  const stringToken = tokens.find((t) => t.type === "string");
  const codeToken = tokens.find((t) => t.type === "code");
  assert.ok(stringToken);
  assert.equal(stringToken.value, "hello");
  assert.ok(codeToken);
  assert.equal(codeToken.value.trim(), "code body");
});

test("tokenizes DAG dollar variable names", () => {
  const tokens = tokenize("$src GPR:$dst");
  const identifiers = tokens
    .filter((t) => t.type === "identifier")
    .map((t) => t.value);

  assert.deepEqual(identifiers, ["$src", "GPR", "$dst"]);
});

function summarize(text: string) {
  return tokenize(text).map((t) => [
    t.type,
    t.value,
    t.range.start.line,
    t.range.start.character,
    t.range.end.line,
    t.range.end.character,
  ]);
}

test("tracks positions across multi-line comments, code blocks, and strings", () => {
  assert.deepEqual(summarize('a /* x\ny */ b\n[{ c\nd }] "e"\n$f'), [
    ["identifier", "a", 0, 0, 0, 1],
    ["identifier", "b", 1, 5, 1, 6],
    ["code", " c\nd ", 2, 0, 3, 4],
    ["string", "e", 3, 5, 3, 8],
    ["identifier", "$f", 4, 0, 4, 2],
    ["eof", "", 4, 2, 4, 2],
  ]);
});

test("drops the backslash of string escapes and keeps the escaped character", () => {
  const [token] = tokenize('"a\\"b\\\\c"');
  assert.equal(token.type, "string");
  assert.equal(token.value, 'a"b\\c');
  assert.equal(token.range.end.character, 9);
});

test("skips unknown characters and classifies keywords", () => {
  assert.deepEqual(summarize("class classy ? def@defm"), [
    ["keyword", "class", 0, 0, 0, 5],
    ["identifier", "classy", 0, 6, 0, 12],
    ["keyword", "def", 0, 15, 0, 18],
    ["keyword", "defm", 0, 19, 0, 23],
    ["eof", "", 0, 23, 0, 23],
  ]);
});

test("unterminated strings, code blocks, and comments end at end of input", () => {
  assert.deepEqual(summarize('"abc'), [
    ["string", "abc", 0, 0, 0, 5],
    ["eof", "", 0, 5, 0, 5],
  ]);
  assert.deepEqual(summarize("[{ abc"), [
    ["code", " abc", 0, 0, 0, 6],
    ["eof", "", 0, 6, 0, 6],
  ]);
  assert.deepEqual(summarize("x /* abc"), [
    ["identifier", "x", 0, 0, 0, 1],
    ["eof", "", 0, 8, 0, 8],
  ]);
});

test("distinguishes the minus operator from negative numbers", () => {
  assert.deepEqual(summarize("X -Y -1 ! 0abc"), [
    ["identifier", "X", 0, 0, 0, 1],
    ["operator", "-", 0, 2, 0, 3],
    ["identifier", "Y", 0, 3, 0, 4],
    ["number", "-1", 0, 5, 0, 7],
    ["operator", "!", 0, 8, 0, 9],
    ["number", "0", 0, 10, 0, 11],
    ["identifier", "abc", 0, 11, 0, 14],
    ["eof", "", 0, 14, 0, 14],
  ]);
});
