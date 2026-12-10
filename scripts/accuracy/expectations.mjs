// Computes the expected go-to-definition target of every identifier in a .td
// file: the file is scanned with TableGen's scoping rules, and declarations
// are looked up in the llvm-tblgen oracle (see oracle.mjs).
//
// Each occurrence gets a role (how the identifier is used) and, when it can be
// determined, `expected = { kind, loc, alt?, files? }` where `alt` lists other
// acceptable locations and `files` the files of classes in the hierarchy.
import fs from "node:fs";
import path from "node:path";

const KEYWORDS = new Set([
  "class",
  "def",
  "defm",
  "defset",
  "defvar",
  "multiclass",
  "let",
  "in",
  "foreach",
  "if",
  "then",
  "else",
  "include",
  "field",
  "bit",
  "bits",
  "int",
  "string",
  "list",
  "dag",
  "code",
  "assert",
  "dump",
  "true",
  "false",
]);
const TYPE_KEYWORDS = new Set([
  "bit",
  "bits",
  "int",
  "string",
  "list",
  "dag",
  "code",
]);

// Argument indexes of the variables a bang operator binds, and of the first
// argument they are visible in.
const BANG_ITERATORS = {
  "!foreach": { variables: [0], body: 2 },
  "!filter": { variables: [0], body: 2 },
  "!foldl": { variables: [2, 3], body: 4 },
};

/** Tokens with 0-based line/col. Strings and code blocks are opaque. */
export function tokenize(text) {
  const tokens = [];
  const n = text.length;
  let i = 0;
  let line = 0;
  let col = 0;
  let atLineStart = true;
  const advance = () => {
    if (text[i] === "\n") {
      line++;
      col = 0;
    } else {
      col++;
    }
    i++;
  };

  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      advance();
      atLineStart = true;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      advance();
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") advance();
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      let depth = 0;
      do {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth++;
          advance();
          advance();
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth--;
          advance();
          advance();
        } else {
          advance();
        }
      } while (i < n && depth > 0);
      continue;
    }
    if (
      c === "#" &&
      atLineStart &&
      /^#\s*(ifdef|ifndef|else|endif|define)\b/.test(text.slice(i, i + 12))
    ) {
      while (i < n && text[i] !== "\n") advance();
      continue;
    }
    atLineStart = false;

    const startLine = line;
    const startCol = col;
    const push = (t, v) =>
      tokens.push({ t, v, line: startLine, col: startCol });
    if (c === '"') {
      advance();
      while (i < n && text[i] !== '"') {
        if (text[i] === "\\") advance();
        advance();
      }
      advance();
      push("str", "");
    } else if (c === "[" && text[i + 1] === "{") {
      while (i < n && !(text[i] === "}" && text[i + 1] === "]")) advance();
      advance();
      advance();
      push("code", "");
    } else if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(text[i])) advance();
      const word = text.slice(start, i);
      push(KEYWORDS.has(word) ? "kw" : "id", word);
    } else if (/[0-9]/.test(c)) {
      const start = i;
      while (i < n && /[0-9A-Za-z_]/.test(text[i])) advance();
      push("num", text.slice(start, i));
    } else if (c === "$") {
      const start = i;
      advance();
      while (i < n && /[A-Za-z0-9_]/.test(text[i])) advance();
      push("dagvar", text.slice(start, i));
    } else if (c === "!") {
      const start = i;
      advance();
      while (i < n && /[a-z_]/.test(text[i])) advance();
      push("bang", text.slice(start, i));
    } else {
      advance();
      push("p", c);
    }
  }
  tokens.push({ t: "eof", v: "", line, col });
  return tokens;
}

/**
 * Walk the tokens, building scope frames and recording every identifier
 * occurrence with its role and enclosing frame.
 */
export function scan(tokens) {
  const occurrences = [];
  let pos = 0;
  const peek = (offset = 0) =>
    tokens[Math.min(pos + offset, tokens.length - 1)];
  const is = (v, offset = 0) =>
    peek(offset).v === v && peek(offset).t !== "str";
  const next = () => tokens[pos++];
  const newFrame = (kind, parent, extra = {}) => ({
    kind,
    parent,
    defvars: [],
    templateArgs: new Map(),
    ...extra,
  });

  // Index of the parent class whose argument list is being scanned (0 for
  // template-arg defaults and def names): only earlier parents' fields exist.
  let headerParent = undefined;
  const withHeaderParent = (index, fn) => {
    const saved = headerParent;
    headerParent = index;
    fn();
    headerParent = saved;
  };

  const addOccurrence = (token, role, frame, extra = {}) => {
    occurrences.push({
      name: token.v,
      line: token.line,
      col: token.col,
      role,
      frame,
      headerParent,
      tokenIndex: tokens.indexOf(token),
      ...extra,
    });
  };

  // Skip a value up to a depth-0 delimiter, recording identifiers in it.
  // Identifiers after `#`, and at depth 0 of a def name (`nameMode`), are
  // parsed in name mode: unless local, they are strings.
  const value = (frame, stopSet, nameMode = false) => {
    let depth = 0;
    while (peek().t !== "eof") {
      const token = peek();
      if (depth === 0 && token.t !== "str" && stopSet.has(token.v)) return;
      if (token.t === "bang" && BANG_ITERATORS[token.v] && is("(", 1)) {
        bangWithIterators(frame, BANG_ITERATORS[token.v]);
        continue;
      }
      if (token.t === "p") {
        if ("<([{".includes(token.v)) {
          depth++;
        } else if (">)]}".includes(token.v)) {
          if (depth === 0) return;
          depth--;
        }
      }
      if (token.t === "id") {
        const previous = tokens[pos - 1];
        const after = (v) => previous?.t === "p" && previous.v === v;
        const isName = (after("#") || (nameMode && depth === 0)) && !is("<", 1);
        const role = after(".") ? "field-access" : isName ? "name" : "value";
        addOccurrence(token, role, frame);
      }
      next();
    }
  };

  // `!foldl(init, list, acc, x, body)` and the like: the variables are only
  // visible in the body.
  const bangWithIterators = (frame, { variables, body }) => {
    next();
    next();
    const iterators = [];
    for (let i = 0; !is(")") && peek().t !== "eof"; i++) {
      if (variables.includes(i) && peek().t === "id") {
        const token = next();
        addOccurrence(token, "decl-iterator", frame);
        iterators.push({ name: token.v, line: token.line, col: token.col });
      } else {
        const f = i >= body ? newFrame("bang", frame, { iterators }) : frame;
        value(f, new Set([",", ")"]));
      }
      if (is(",")) next();
    }
    next();
  };

  // `Type Name`, where Type is a keyword or class, optionally with <...>.
  const typeAndName = (frame, declarationRole) => {
    if (peek().t === "id") addOccurrence(peek(), "type", frame);
    next();
    if (is("<")) {
      let depth = 0;
      do {
        const token = next();
        if (token.v === "<") depth++;
        else if (token.v === ">") depth--;
        else if (token.t === "id") addOccurrence(token, "type", frame);
      } while (depth > 0 && peek().t !== "eof");
    }
    const nameToken = peek();
    if (nameToken.t === "id") {
      next();
      addOccurrence(nameToken, declarationRole, frame);
    }
    return nameToken;
  };

  const templateArgs = (frame) => {
    if (!is("<")) return;
    next();
    while (!is(">") && peek().t !== "eof") {
      const nameToken = typeAndName(frame, "decl-targ");
      const typeToken = tokens[tokens.indexOf(nameToken) - 1];
      frame.templateArgs.set(nameToken.v, {
        line: nameToken.line,
        col: nameToken.col,
        type: typeToken.v === ">" ? null : typeToken.v,
      });
      if (is("=")) {
        next();
        withHeaderParent(0, () => value(frame, new Set([",", ">"])));
      }
      if (is(",")) next();
      else if (!is(">")) next();
    }
    next();
  };

  const parentList = (frame, role) => {
    const parents = [];
    if (!is(":")) return parents;
    next();
    while (peek().t === "id") {
      const token = next();
      addOccurrence(token, role, frame);
      const index = parents.length;
      parents.push(token.v);
      if (is("<")) {
        next();
        withHeaderParent(index, () => value(frame, new Set([">"])));
        next();
      }
      if (!is(",")) break;
      next();
    }
    return parents;
  };

  // A def/defm name: a lone identifier declares it; otherwise the name is an
  // expression whose identifiers are references.
  const nameExpression = (frame) => {
    if (peek().t === "id" && (is(":", 1) || is("{", 1) || is(";", 1))) {
      const token = next();
      addOccurrence(token, token.v === "NAME" ? "value" : "decl-def", frame);
      return token.v;
    }
    withHeaderParent(0, () => value(frame, new Set([":", "{", ";"]), true));
    return null;
  };

  const bodyOrStatement = (frame) => {
    if (is("{")) {
      next();
      statements(frame, true);
      next();
    } else {
      statement(frame);
    }
  };

  const statements = (frame, untilBrace) => {
    while (peek().t !== "eof" && !(untilBrace && is("}"))) statement(frame);
  };

  const fieldDeclaration = (frame) => {
    typeAndName(frame, "decl-field");
    if (is("=")) {
      next();
      value(frame, new Set([";"]));
    }
    if (is(";")) next();
  };

  const statement = (frame) => {
    const token = peek();
    if (token.t === "id") {
      fieldDeclaration(frame);
      return;
    }
    if (token.t !== "kw") {
      next();
      return;
    }
    switch (token.v) {
      case "class":
      case "multiclass": {
        next();
        const nameToken = next();
        addOccurrence(nameToken, `decl-${token.v}`, frame);
        const f = newFrame(token.v, frame, {
          name: nameToken.v,
          line: nameToken.line,
        });
        templateArgs(f);
        f.parents = parentList(
          f,
          token.v === "class" ? "parent-class" : "parent-mc",
        );
        if (is("{")) {
          next();
          statements(f, true);
          next();
        }
        if (is(";")) next();
        return;
      }
      case "def": {
        next();
        const f = newFrame("def", frame);
        f.name = nameExpression(f);
        f.parents = parentList(f, "parent-class");
        if (is("{")) {
          next();
          statements(f, true);
          next();
        }
        if (is(";")) next();
        return;
      }
      case "defm": {
        next();
        const f = newFrame("defm", frame);
        f.name = nameExpression(f);
        f.parents = parentList(f, "parent-mc");
        if (is(";")) next();
        return;
      }
      case "defset": {
        next();
        while (!is("=") && peek().t !== "eof") next();
        next();
        bodyOrStatement(newFrame("defset", frame));
        return;
      }
      case "defvar": {
        next();
        const nameToken = next();
        addOccurrence(nameToken, "decl-defvar", frame);
        const declaration = {
          name: nameToken.v,
          line: nameToken.line,
          col: nameToken.col,
          valueStart: pos + 1,
        };
        if (is("=")) next();
        value(frame, new Set([";"]));
        declaration.valueEnd = pos;
        frame.defvars.push(declaration);
        if (is(";")) next();
        return;
      }
      case "let": {
        next();
        for (;;) {
          if (peek().v === "append" || peek().v === "prepend") next();
          if (peek().t !== "id") break;
          addOccurrence(next(), "let-target", frame);
          if (is("{")) {
            while (!is("}") && peek().t !== "eof") next();
            next();
          }
          if (is("=")) next();
          value(frame, new Set([",", ";", "in"]));
          if (!is(",")) break;
          next();
        }
        if (is("in")) {
          next();
          bodyOrStatement(newFrame("let", frame));
        } else if (is(";")) {
          next();
        }
        return;
      }
      case "foreach": {
        next();
        const variable = next();
        addOccurrence(variable, "decl-foreach", frame);
        const f = newFrame("foreach", frame, {
          foreachVar: {
            name: variable.v,
            line: variable.line,
            col: variable.col,
          },
        });
        if (is("=")) next();
        value(frame, new Set(["in"]));
        next();
        bodyOrStatement(f);
        return;
      }
      case "if": {
        next();
        value(frame, new Set(["then"]));
        next();
        bodyOrStatement(newFrame("if", frame));
        if (is("else")) {
          next();
          bodyOrStatement(newFrame("if", frame));
        }
        return;
      }
      case "include":
        next();
        next();
        return;
      case "assert":
      case "dump":
        next();
        value(frame, new Set([";"]));
        next();
        return;
      case "field":
        next();
        if (TYPE_KEYWORDS.has(peek().v) || peek().t === "id") {
          fieldDeclaration(frame);
        } else {
          next();
        }
        return;
      default:
        if (TYPE_KEYWORDS.has(peek().v)) fieldDeclaration(frame);
        else next();
    }
  };

  statements(newFrame("file", null), false);
  return occurrences;
}

/**
 * Attach `expected` to each occurrence of `targetFile` and refine its role
 * (e.g. "value" becomes "value->targ").
 */
export function computeExpectations({ targetFile, oracle, visibleFiles }) {
  const targetName = path.basename(targetFile);
  const tokens = tokenize(fs.readFileSync(targetFile, "utf8"));
  const occurrences = scan(tokens);
  const { classes, records, letLines } = oracle;

  // Multiclasses and global defvars are not in the oracle; find them by text.
  const multiclasses = new Map();
  const globalDefvars = new Map();
  for (const file of visibleFiles) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, i) => {
      const location = { file: path.basename(file), line: i + 1 };
      let m = text.match(/^\s*multiclass\s+([A-Za-z_]\w*)/);
      if (m && !multiclasses.has(m[1])) multiclasses.set(m[1], location);
      m = text.match(/^defvar\s+([A-Za-z_]\w*)/);
      if (m) globalDefvars.set(m[1], location);
    });
  }

  const loc = (file, line) => ({ file, line });
  const inTarget = (line0) => loc(targetName, line0 + 1);
  const declaredBefore = (declaration, o) =>
    declaration.line < o.line ||
    (declaration.line === o.line && declaration.col < o.col);

  const classHierarchy = (names) => {
    const out = [];
    for (const name of names) {
      if (!classes[name]) continue;
      out.push(name, ...classes[name].supers.map((s) => s.name));
    }
    return [...new Set(out)];
  };
  const recordHierarchy = (name) =>
    (records[name]?.supers ?? []).map((s) => s.name);

  // The class in `hierarchy` that originally declares `field`. Subclasses may
  // redeclare it; their declarations are acceptable alternatives.
  const declaringField = (hierarchy, field) => {
    const declaring = hierarchy.filter((c) => classes[c]?.fields[field]);
    const alt = declaring.map((c) =>
      loc(classes[c].fields[field].file, classes[c].fields[field].line),
    );
    const files = [...new Set(declaring.map((c) => classes[c].file))];
    for (const c of declaring) {
      const supers = classes[c].supers.map((s) => s.name);
      if (!supers.some((s) => classes[s]?.fields[field])) {
        const f = classes[c].fields[field];
        return { loc: loc(f.file, f.line), type: f.type, alt, files };
      }
    }
    return null;
  };

  const frameHierarchy = (frame) => {
    if (frame.kind === "class") return classHierarchy([frame.name]);
    if (frame.kind === "def") {
      if (frame.name && records[frame.name]) return recordHierarchy(frame.name);
      return classHierarchy(frame.parents ?? []);
    }
    return [];
  };

  const fieldInFrame = (frame, name, headerParent) => {
    const hierarchy =
      headerParent === undefined
        ? frameHierarchy(frame)
        : classHierarchy((frame.parents ?? []).slice(0, headerParent));
    const declaration = declaringField(hierarchy, name);
    if (declaration) return { kind: "field", ...declaration };
    const recordField =
      headerParent === undefined &&
      frame.kind === "def" &&
      frame.name &&
      records[frame.name]?.fields?.[name];
    if (recordField) {
      return {
        kind: "field",
        loc: loc(recordField.file, recordField.line),
        type: recordField.type,
      };
    }
    return null;
  };

  // Resolve a bare identifier: local defvars and foreach variables, record
  // fields, template args, enclosing frames, then (unless `localsOnly`)
  // globals.
  const resolveName = (
    name,
    o,
    frame,
    { multiclassContext = false, localsOnly = false } = {},
  ) => {
    // Only the innermost record can be in its header.
    let headerParent = o.headerParent;
    for (let f = frame; f; f = f.parent) {
      const defvar = [...f.defvars]
        .reverse()
        .find((d) => d.name === name && declaredBefore(d, o));
      if (defvar) return { kind: "defvar", loc: inTarget(defvar.line), defvar };
      if (f.foreachVar?.name === name) {
        return { kind: "foreach", loc: inTarget(f.foreachVar.line) };
      }
      const iterator = f.iterators?.find((v) => v.name === name);
      if (iterator) return { kind: "iterator", loc: inTarget(iterator.line) };
      if (f.kind === "class" || f.kind === "def") {
        const field = fieldInFrame(f, name, headerParent);
        headerParent = undefined;
        if (field) return field;
      }
      const arg = f.templateArgs.get(name);
      if (arg) return { kind: "targ", loc: inTarget(arg.line), type: arg.type };
    }
    if (localsOnly) return null;
    if (multiclassContext && multiclasses.has(name)) {
      return { kind: "multiclass", loc: multiclasses.get(name) };
    }
    if (classes[name]) {
      return {
        kind: "class",
        loc: loc(classes[name].file, classes[name].line),
      };
    }
    if (records[name]) {
      const r = records[name];
      const locs = [
        loc(r.file, r.line),
        ...(r.defmSeq ?? []).map((l) => loc(l.file, l.line)),
      ];
      return {
        kind: "record",
        loc: locs[locs.length > 1 ? 1 : 0],
        alt: locs,
        recordName: name,
      };
    }
    if (multiclasses.has(name)) {
      return { kind: "multiclass", loc: multiclasses.get(name) };
    }
    if (globalDefvars.has(name)) {
      return { kind: "global-defvar", loc: globalDefvars.get(name) };
    }
    return null;
  };

  // Class hierarchy of the expression ending right before the '.' at
  // `dotIndex`, or null if it cannot be typed.
  const typeOfFieldOwner = (dotIndex, frame, o) => {
    const owner = tokens[dotIndex - 1];
    if (!owner) return null;
    const matchingOpen = (close, open) => {
      let depth = 0;
      let k = dotIndex - 1;
      for (; k >= 0; k--) {
        if (tokens[k].v === close) {
          depth++;
        } else if (tokens[k].v === open) {
          depth--;
          if (depth === 0) break;
        }
      }
      return k;
    };
    if (owner.t === "p" && owner.v === ">") {
      // Class<...>.field
      const cls = tokens[matchingOpen(">", "<") - 1];
      return cls && classes[cls.v] ? classHierarchy([cls.v]) : null;
    }
    if (owner.t === "p" && owner.v === ")") {
      // !cast<Type>(...).field
      const k = matchingOpen(")", "(");
      if (
        tokens[k - 1]?.v === ">" &&
        tokens[k - 3]?.v === "<" &&
        tokens[k - 4]?.v === "!cast"
      ) {
        return classHierarchy([tokens[k - 2].v]);
      }
      return null;
    }
    if (owner.t !== "id") return null;
    if (tokens[dotIndex - 2]?.v === ".") {
      const inner = typeOfFieldOwner(dotIndex - 2, frame, o);
      if (!inner) return null;
      const declaration = declaringField(inner, owner.v);
      return declaration && classes[declaration.type]
        ? classHierarchy([declaration.type])
        : null;
    }
    const r = resolveName(
      owner.v,
      {
        line: owner.line,
        col: owner.col,
        headerParent: o.headerParent,
        frame: o.frame,
      },
      frame,
    );
    if (!r) return null;
    if (r.kind === "targ" || r.kind === "field") {
      return r.type && classes[r.type] ? classHierarchy([r.type]) : null;
    }
    if (r.kind === "record") {
      return recordHierarchy(r.recordName).concat([`@record:${r.recordName}`]);
    }
    if (r.kind === "defvar") {
      const value = tokens.slice(r.defvar.valueStart, r.defvar.valueEnd);
      if (
        value[0]?.v === "!cast" &&
        value[1]?.v === "<" &&
        value[3]?.v === ">"
      ) {
        return classHierarchy([value[2].v]);
      }
    }
    return null;
  };

  for (const o of occurrences) {
    o.expected = null;
    if (o.role.startsWith("decl-") || o.name === "NAME") continue;
    const frame = o.frame;

    if (o.role === "field-access") {
      const hierarchy = typeOfFieldOwner(o.tokenIndex - 1, frame, o);
      if (!hierarchy) {
        o.role = "field-access(untyped)";
        continue;
      }
      const recordTag = hierarchy.find((c) => c.startsWith("@record:"));
      const declaration = declaringField(
        hierarchy.filter((c) => !c.startsWith("@")),
        o.name,
      );
      if (declaration) {
        o.expected = { kind: "field", ...declaration };
      } else if (recordTag) {
        const f = records[recordTag.slice("@record:".length)]?.fields?.[o.name];
        if (f) o.expected = { kind: "field", loc: loc(f.file, f.line) };
      }
      continue;
    }

    if (o.role === "let-target") {
      if (frame.kind === "class" || frame.kind === "def") {
        o.role = "let-target(body)";
        const declaration = fieldInFrame(frame, o.name);
        if (declaration) o.expected = declaration;
        continue;
      }
      // A `let ... in` can set the field of records of unrelated classes;
      // the declaration in any of them is a valid target.
      o.role = "let-target(block)";
      const declarations = new Map();
      for (const record of letLines[`${o.name}@${o.line + 1}`] ?? []) {
        const declaration = declaringField(recordHierarchy(record), o.name);
        if (declaration) {
          const { file, line } = declaration.loc;
          declarations.set(`${file}:${line}`, declaration);
        }
      }
      const [first, ...others] = declarations.values();
      if (first) {
        o.expected = {
          kind: "field",
          ...first,
          alt: [first, ...others].flatMap((d) => [d.loc, ...d.alt]),
          files: [...new Set([first, ...others].flatMap((d) => d.files))],
        };
      }
      continue;
    }

    const r = resolveName(o.name, o, frame, {
      multiclassContext: o.role === "parent-mc",
      localsOnly: o.role === "name",
    });
    if (r) {
      o.expected = r;
      o.role = `${o.role}->${r.kind}`;
    } else if (o.role === "name") {
      o.expected = { kind: "string" };
    }
  }
  return occurrences;
}
