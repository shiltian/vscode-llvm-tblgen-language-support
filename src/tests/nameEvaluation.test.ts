import assert from "node:assert/strict";
import test from "node:test";

import {
  NAME_MARKER,
  evaluateForeachRange,
  evaluateName,
  evaluateNamePatterns,
} from "../server/nameEvaluation";

test("evaluateForeachRange expands ranges and literal lists", () => {
  assert.deepEqual(evaluateForeachRange("0...3"), ["0", "1", "2", "3"]);
  assert.deepEqual(evaluateForeachRange("1-2"), ["1", "2"]);
  assert.deepEqual(evaluateForeachRange("{2...4,8}"), ["2", "3", "4", "8"]);
  assert.deepEqual(evaluateForeachRange("!range(3)"), ["0", "1", "2"]);
  assert.deepEqual(evaluateForeachRange("!range(1,3)"), ["1", "2"]);
  assert.deepEqual(evaluateForeachRange("[64,96]"), ["64", "96"]);
  assert.deepEqual(evaluateForeachRange('["bf8","fp8"]'), ["bf8", "fp8"]);
  assert.deepEqual(evaluateForeachRange("[i32,f32]"), ["i32", "f32"]);
  assert.deepEqual(evaluateForeachRange("[]"), []);
});

test("evaluateForeachRange gives up on computed or huge ranges", () => {
  assert.equal(evaluateForeachRange("Profiles"), undefined);
  assert.equal(evaluateForeachRange("[[0,1],[2,3]]"), undefined);
  assert.equal(evaluateForeachRange("[!add(1,2)]"), undefined);
  assert.equal(evaluateForeachRange("!range(N)"), undefined);
  assert.equal(evaluateForeachRange("0...100000"), undefined);
});

test("evaluateForeachRange looks up names in the list", () => {
  const bindings = new Map([
    ["Arg", undefined],
    ["I", ["1", "2"]],
  ]);
  assert.equal(evaluateForeachRange("[i32,Arg]", bindings), undefined);
  assert.deepEqual(evaluateForeachRange("[I,-3]", bindings), ["1", "2", "-3"]);
  assert.equal(evaluateForeachRange("[NAME]", bindings), undefined);
});

test("evaluateName pastes literals, iterators and NAME", () => {
  const bindings = new Map([
    ["Index", ["0", "1"]],
    ["kind", ["a"]],
    ["Arg", undefined],
  ]);
  assert.deepEqual(evaluateName("sub#Index", bindings), ["sub0", "sub1"]);
  assert.deepEqual(evaluateName('NAME#"_"#kind', bindings), [
    `${NAME_MARKER}_a`,
  ]);
  assert.deepEqual(evaluateName("_e64", bindings), ["_e64"]);
  assert.deepEqual(evaluateName('"_x"', bindings), ["_x"]);
  assert.equal(evaluateName("Pre#Arg", bindings), undefined);
  assert.equal(evaluateName("X#Idx[0]", bindings), undefined);
  assert.equal(evaluateName("Gen.Suffix", bindings), undefined);
  assert.equal(evaluateName('X#"a#b"', bindings)?.[0], "Xa#b");
});

test("evaluateNamePatterns places the defm name", () => {
  const none = new Map();
  assert.deepEqual(evaluateNamePatterns("_e64", none), [
    { prefix: "", suffix: "_e64" },
  ]);
  assert.deepEqual(evaluateNamePatterns("NAME", none), [
    { prefix: "", suffix: "" },
  ]);
  assert.deepEqual(evaluateNamePatterns('Has#NAME#"_x"', none), [
    { prefix: "Has", suffix: "_x" },
  ]);
  assert.deepEqual(evaluateNamePatterns("NAME#NAME", none), []);
});
