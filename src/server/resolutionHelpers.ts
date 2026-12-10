import {
  DefvarDef,
  Expression,
  MultiClassDef,
  Range,
  Statement,
  Symbol,
} from "./types";
import { TypeInfo } from "./typeSystem";
import {
  NAME_MARKER,
  NamePattern,
  evaluateName,
  evaluateNamePatterns,
  withIterator,
} from "./nameEvaluation";

export function isSameRange(a: Range, b: Range): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

export function findDefvarInStatements(
  statements: Statement[],
  defvarName: string,
  targetRange?: Range,
): DefvarDef | undefined {
  for (const stmt of statements) {
    switch (stmt.type) {
      case "DefvarDef": {
        if (stmt.name.name !== defvarName) {
          break;
        }
        if (!targetRange || isSameRange(stmt.name.range, targetRange)) {
          return stmt;
        }
        break;
      }
      case "ClassDef":
      case "RecordDef":
      case "MultiClassDef":
      case "DefsetDef":
      case "LetStatement":
      case "ForeachStatement": {
        const nested = findDefvarInStatements(
          stmt.body,
          defvarName,
          targetRange,
        );
        if (nested) {
          return nested;
        }
        break;
      }
      case "IfStatement": {
        const nestedThen = findDefvarInStatements(
          stmt.thenBody,
          defvarName,
          targetRange,
        );
        if (nestedThen) {
          return nestedThen;
        }
        const nestedElse = findDefvarInStatements(
          stmt.elseBody,
          defvarName,
          targetRange,
        );
        if (nestedElse) {
          return nestedElse;
        }
        break;
      }
    }
  }

  return undefined;
}

export function normalizeCastTypeName(typeArgText: string): string | undefined {
  const trimmed = typeArgText.trim();
  if (!trimmed) {
    return undefined;
  }

  // For !cast<Foo<Bar>>(...) we need the outer type name "Foo".
  const withoutTemplates = trimmed.split("<")[0].trim();
  const match = withoutTemplates.match(/[A-Za-z_][A-Za-z0-9_]*/);
  if (!match) {
    return undefined;
  }

  return match[0];
}

export function inferTypeFromExpression(
  expr: Expression,
  hasClass: (className: string) => boolean,
): TypeInfo | undefined {
  if (expr.type !== "BangOperator") {
    return undefined;
  }

  if (expr.operator !== "!cast" || !expr.typeArgText) {
    return undefined;
  }

  const castTypeName = normalizeCastTypeName(expr.typeArgText);
  if (!castTypeName) {
    return undefined;
  }

  if (!hasClass(castTypeName)) {
    return undefined;
  }

  return { kind: "class", name: castTypeName };
}

type FindMulticlass = (name: string) => MultiClassDef | undefined;
type Bindings = Map<string, readonly string[] | undefined>;

/** The record names a multiclass generates, relative to the defm name. */
function multiclassNamePatterns(
  mc: MultiClassDef,
  findMulticlassNode: FindMulticlass,
  cache: Map<string, NamePattern[]>,
  visiting: Set<string> = new Set(),
): NamePattern[] {
  const cacheKey = mc.name.name;
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  if (visiting.has(cacheKey)) {
    // Cycle guard for malformed recursive multiclass graphs.
    return [];
  }

  visiting.add(cacheKey);

  const patterns = new Map<string, NamePattern>();
  const add = (pattern: NamePattern) =>
    patterns.set(`${pattern.prefix}\0${pattern.suffix}`, pattern);

  // Inherit names from parent multiclasses first.
  for (const parent of mc.parentClasses) {
    const parentMc = findMulticlassNode(parent.name.name);
    if (parentMc) {
      multiclassNamePatterns(
        parentMc,
        findMulticlassNode,
        cache,
        visiting,
      ).forEach(add);
    }
  }

  // Template arguments have unknown values in names.
  const bindings: Bindings = new Map(
    mc.templateArgs.map((arg) => [arg.name.name, undefined]),
  );
  collectBodyNamePatterns(
    mc.body,
    bindings,
    findMulticlassNode,
    add,
    cache,
    visiting,
  );

  visiting.delete(cacheKey);

  // Normalize order for deterministic behavior and cache the result.
  const sorted = Array.from(patterns.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, pattern]) => pattern);
  cache.set(cacheKey, sorted);
  return sorted;
}

function collectBodyNamePatterns(
  body: Statement[],
  outerBindings: Bindings,
  findMulticlassNode: FindMulticlass,
  add: (pattern: NamePattern) => void,
  cache: Map<string, NamePattern[]>,
  visiting: Set<string>,
): void {
  const bindings: Bindings = new Map(outerBindings);
  for (const stmt of body) {
    if (stmt.type === "DefvarDef") {
      bindings.set(stmt.name.name, undefined);
    } else if (stmt.type === "RecordDef" && stmt.name) {
      evaluateNamePatterns(stmt.name.name, bindings)?.forEach(add);
    } else if (stmt.type === "DefmDef" && stmt.name) {
      // Nested defm: its own name around the names of its multiclasses.
      const outer = evaluateNamePatterns(stmt.name.name, bindings) ?? [];
      for (const parent of stmt.parentClasses) {
        const nestedMc = findMulticlassNode(parent.name.name);
        if (!nestedMc) {
          continue;
        }
        for (const inner of multiclassNamePatterns(
          nestedMc,
          findMulticlassNode,
          cache,
          visiting,
        )) {
          for (const pattern of outer) {
            add({
              prefix: inner.prefix + pattern.prefix,
              suffix: pattern.suffix + inner.suffix,
            });
          }
        }
      }
    } else if (stmt.type === "ForeachStatement") {
      collectBodyNamePatterns(
        stmt.body,
        withIterator(bindings, stmt),
        findMulticlassNode,
        add,
        cache,
        visiting,
      );
    } else if (stmt.type === "DefsetDef" || stmt.type === "LetStatement") {
      collectBodyNamePatterns(
        stmt.body,
        bindings,
        findMulticlassNode,
        add,
        cache,
        visiting,
      );
    } else if (stmt.type === "IfStatement") {
      for (const branch of [stmt.thenBody, stmt.elseBody]) {
        collectBodyNamePatterns(
          branch,
          bindings,
          findMulticlassNode,
          add,
          cache,
          visiting,
        );
      }
    }
  }
}

function collectCompositeDefmSymbolsFromStatements(
  statements: Statement[],
  outerBindings: Bindings,
  uri: string,
  findMulticlassNode: FindMulticlass,
  cache: Map<string, NamePattern[]>,
  collected: Symbol[],
): void {
  const bindings: Bindings = new Map(outerBindings);
  for (const stmt of statements) {
    if (stmt.type === "DefvarDef") {
      bindings.set(stmt.name.name, undefined);
    } else if (stmt.type === "DefmDef" && stmt.name) {
      const defmNames = (evaluateName(stmt.name.name, bindings) ?? []).filter(
        (name) => !name.includes(NAME_MARKER),
      );
      const defmLocation = { uri, range: stmt.name.range };
      const compositeNames = new Set<string>();
      for (const parent of stmt.parentClasses) {
        const mcDef = findMulticlassNode(parent.name.name);
        if (!mcDef) {
          continue;
        }
        for (const pattern of multiclassNamePatterns(
          mcDef,
          findMulticlassNode,
          cache,
        )) {
          for (const defmName of defmNames) {
            compositeNames.add(pattern.prefix + defmName + pattern.suffix);
          }
        }
      }

      for (const compositeName of Array.from(compositeNames).sort()) {
        collected.push({
          name: compositeName,
          kind: "def",
          location: defmLocation,
          isSynthetic: true,
        });
      }
    } else if (stmt.type === "ForeachStatement") {
      collectCompositeDefmSymbolsFromStatements(
        stmt.body,
        withIterator(bindings, stmt),
        uri,
        findMulticlassNode,
        cache,
        collected,
      );
    } else if (stmt.type === "DefsetDef" || stmt.type === "LetStatement") {
      collectCompositeDefmSymbolsFromStatements(
        stmt.body,
        bindings,
        uri,
        findMulticlassNode,
        cache,
        collected,
      );
    } else if (stmt.type === "IfStatement") {
      for (const branch of [stmt.thenBody, stmt.elseBody]) {
        collectCompositeDefmSymbolsFromStatements(
          branch,
          bindings,
          uri,
          findMulticlassNode,
          cache,
          collected,
        );
      }
    }
  }
}

export function computeCompositeDefmSymbols(
  statements: Statement[],
  uri: string,
  findMulticlassNode: FindMulticlass,
): Symbol[] {
  const symbols: Symbol[] = [];
  collectCompositeDefmSymbolsFromStatements(
    statements,
    new Map(),
    uri,
    findMulticlassNode,
    new Map(),
    symbols,
  );
  return symbols;
}
