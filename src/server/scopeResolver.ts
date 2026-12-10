/**
 * Name lookup at a position, following TableGen's scoping rules.
 *
 * A name in a value is searched from the innermost scope outwards: local
 * defvars, foreach and !foreach-style iterators, the fields and then the
 * template arguments of the enclosing record, the template arguments of the
 * enclosing multiclass, and finally the globals (defs, defsets and top-level
 * defvars). Class and multiclass names are separate namespaces, used in
 * parent lists, types and `Class<...>` instantiations.
 */
import {
  BangOperator,
  ClassRef,
  DefvarDef,
  Expression,
  FieldDef,
  Identifier,
  LetStatement,
  Location,
  MultiClassDef,
  ParsedFile,
  Position,
  Statement,
  SymbolKind,
  TemplateArg,
} from "./types";
import { parseTypeString } from "./typeSystem";

/** Index lookups, limited to the files visible from the resolved file. */
export interface ResolverIndex {
  /** A class definition (not a multiclass or def). */
  findClass(name: string): Location | undefined;
  findMulticlass(
    name: string,
  ): { location: Location; node: MultiClassDef } | undefined;
  /** A field declared by a class or record, or inherited by it. */
  findField(
    className: string,
    fieldName: string,
  ): { location: Location; className?: string } | undefined;
  /** A def, defm-generated record, defset or top-level defvar. */
  findGlobal(
    name: string,
  ): { location: Location; symbolKind: SymbolKind } | undefined;
}

/** What a declaration declares; `record` is a def or defm. */
export type DeclarationKind =
  | "class"
  | "multiclass"
  | "record"
  | "defset"
  | "defvar"
  | "field"
  | "templateArg"
  | "foreachVar"
  | "iterator";

/**
 * What a name refers to. `className` is the class type of a field or template
 * argument, when it has one. A `local` declaration can only be referenced in
 * its own file: template arguments, iterators, defvars inside a scope, and
 * defs in a multiclass (which are only named through the defm).
 */
export type Declaration =
  | {
      kind: "declaration";
      location: Location;
      declares: DeclarationKind;
      local: boolean;
    }
  | { kind: "defvar"; location: Location; value: Expression }
  | { kind: "iterator"; location: Location }
  | { kind: "field"; location: Location; className?: string }
  | { kind: "templateArg"; location: Location; className?: string }
  | { kind: "global"; location: Location; symbolKind: SymbolKind }
  | { kind: "class"; location: Location }
  | { kind: "multiclass"; location: Location };

type LocalsFrame = { kind: "locals"; defvars: DefvarDef[] };
type IteratorsFrame = { kind: "iterators"; variables: Identifier[] };
type RecordFrame = {
  kind: "record";
  templateArgs: TemplateArg[];
  parents: ClassRef[];
  fields: FieldDef[];
};
type MulticlassFrame = { kind: "multiclass"; templateArgs: TemplateArg[] };
type Frame = LocalsFrame | IteratorsFrame | RecordFrame | MulticlassFrame;

type Role =
  | { kind: "value" }
  /** Name mode, after `#` or in a def name: a string unless it is a local. */
  | { kind: "name" }
  | { kind: "class" }
  /** Parent lists of defm and multiclass: multiclasses, then classes. */
  | { kind: "multiclass" }
  | { kind: "letTarget"; statement: LetStatement; record?: RecordFrame }
  | {
      kind: "declaration";
      identifier: Identifier;
      declares: DeclarationKind;
      local: boolean;
    }
  | { kind: "fieldDeclaration"; field: FieldDef; record?: RecordFrame }
  | { kind: "fieldAccess" };

/**
 * Find what the name at `position` refers to. Returns undefined for the field
 * of a `x.f` access and for names without a definition.
 */
export function findDefinition(
  parsed: ParsedFile,
  position: Position,
  name: string,
  index: ResolverIndex,
): Declaration | undefined {
  const finder = new ContextFinder(position);
  const role = finder.find(parsed.statements) ?? { kind: "value" };
  const lookup = new Lookup(parsed.uri, finder.frames, index);

  switch (role.kind) {
    case "declaration":
      return {
        kind: "declaration",
        location: lookup.at(role.identifier),
        declares: role.declares,
        local: role.local,
      };
    case "fieldDeclaration":
      // A field declared again in a subclass is the inherited field.
      return (
        lookup.inheritedField(role.record, name) ?? {
          kind: "declaration",
          location: lookup.at(role.field.name),
          declares: "field",
          local: false,
        }
      );
    case "value":
      return name === "NAME"
        ? undefined
        : (lookup.value(name) ?? lookup.className(name));
    case "name":
      return name === "NAME" ? undefined : lookup.local(name);
    case "class":
      return lookup.className(name);
    case "multiclass":
      return lookup.multiclassName(name) ?? lookup.className(name);
    case "letTarget":
      return role.record
        ? lookup.recordField(role.record, name)
        : lookup.blockLetTarget(role.statement, name);
    case "fieldAccess":
      return undefined;
  }
}

/** The declaration of the value `name` at `position`, e.g. `x` in `x.f`. */
export function findValueDeclaration(
  parsed: ParsedFile,
  position: Position,
  name: string,
  index: ResolverIndex,
): Declaration | undefined {
  const finder = new ContextFinder(position);
  finder.find(parsed.statements);
  return new Lookup(parsed.uri, finder.frames, index).value(name);
}

function comparePositions(a: Position, b: Position): number {
  return a.line !== b.line ? a.line - b.line : a.character - b.character;
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Walks the statements down to the position, collecting the scopes that
 * enclose it (outermost first) and the role of the name at the position.
 */
class ContextFinder {
  readonly frames: Frame[] = [];

  constructor(private readonly position: Position) {}

  find(statements: Statement[]): Role | undefined {
    return this.body(statements, undefined);
  }

  /** Identifier ranges include their end: a cursor right after a name. */
  private on(identifier: Identifier): boolean {
    return (
      comparePositions(identifier.range.start, this.position) <= 0 &&
      comparePositions(this.position, identifier.range.end) <= 0
    );
  }

  private body(
    statements: Statement[],
    record: RecordFrame | undefined,
  ): Role | undefined {
    const locals: LocalsFrame = { kind: "locals", defvars: [] };
    this.frames.push(locals);
    return this.statements(statements, locals, record);
  }

  private statements(
    statements: Statement[],
    locals: LocalsFrame,
    record: RecordFrame | undefined,
  ): Role | undefined {
    for (const statement of statements) {
      // Statement ranges end where the next token starts.
      if (comparePositions(statement.range.end, this.position) <= 0) {
        if (statement.type === "DefvarDef") {
          locals.defvars.push(statement);
        } else if (statement.type === "FieldDef") {
          record?.fields.push(statement);
        }
        continue;
      }
      if (comparePositions(this.position, statement.range.start) < 0) {
        return undefined;
      }
      return this.statement(statement, locals, record);
    }
    return undefined;
  }

  private statement(
    statement: Statement,
    locals: LocalsFrame,
    record: RecordFrame | undefined,
  ): Role | undefined {
    switch (statement.type) {
      case "ClassDef": {
        if (this.on(statement.name)) {
          return this.declaration(statement.name, "class", false);
        }
        const frame = this.pushRecord();
        return (
          this.templateArgs(statement.templateArgs, frame) ??
          this.parentList(statement.parentClasses, frame, "class") ??
          this.body(statement.body, frame)
        );
      }
      case "RecordDef": {
        if (statement.name && this.on(statement.name)) {
          return this.objectName(statement.name, statement.nameParts);
        }
        const frame = this.pushRecord();
        return (
          this.parentList(statement.parentClasses, frame, "class") ??
          this.body(statement.body, frame)
        );
      }
      case "MultiClassDef": {
        if (this.on(statement.name)) {
          return this.declaration(statement.name, "multiclass", false);
        }
        const frame: MulticlassFrame = { kind: "multiclass", templateArgs: [] };
        this.frames.push(frame);
        return (
          this.templateArgs(statement.templateArgs, frame) ??
          this.parentList(statement.parentClasses, undefined, "multiclass") ??
          this.body(statement.body, undefined)
        );
      }
      case "DefmDef":
        if (statement.name && this.on(statement.name)) {
          return this.objectName(statement.name, statement.nameParts);
        }
        return this.parentList(
          statement.parentClasses,
          undefined,
          "multiclass",
        );
      case "DefsetDef":
        if (this.on(statement.name)) {
          return this.declaration(statement.name, "defset", false);
        }
        return this.statements(statement.body, locals, record);
      case "DefvarDef":
        if (this.on(statement.name)) {
          // Only the outermost body holds global defvars.
          return this.declaration(
            statement.name,
            "defvar",
            this.frames.length > 1,
          );
        }
        return this.expression(statement.value);
      case "FieldDef":
        if (this.on(statement.name)) {
          return { kind: "fieldDeclaration", field: statement, record };
        }
        if (comparePositions(this.position, statement.name.range.start) < 0) {
          return { kind: "class" };
        }
        // A field is declared before its initializer is parsed.
        record?.fields.push(statement);
        return this.expression(statement.value);
      case "LetStatement":
        for (const binding of statement.bindings) {
          if (this.on(binding.name)) {
            return { kind: "letTarget", statement, record };
          }
          const role = this.expression(binding.value);
          if (role) {
            return role;
          }
        }
        return this.body(statement.body, undefined);
      case "ForeachStatement": {
        if (this.on(statement.variable)) {
          return this.declaration(statement.variable, "foreachVar", true);
        }
        const role = this.expression(statement.iterRange);
        if (role) {
          return role;
        }
        this.frames.push({
          kind: "iterators",
          variables: [statement.variable],
        });
        return this.body(statement.body, undefined);
      }
      case "IfStatement": {
        const role = this.expression(statement.condition);
        if (role) {
          return role;
        }
        const inElse =
          statement.elseBody.length > 0 &&
          comparePositions(statement.elseBody[0].range.start, this.position) <=
            0;
        return this.body(
          inElse ? statement.elseBody : statement.thenBody,
          record,
        );
      }
      case "AssertStatement":
        return (
          this.expression(statement.condition) ??
          this.expression(statement.message)
        );
      default:
        return undefined;
    }
  }

  private pushRecord(): RecordFrame {
    const frame: RecordFrame = {
      kind: "record",
      templateArgs: [],
      parents: [],
      fields: [],
    };
    this.frames.push(frame);
    return frame;
  }

  private declaration(
    identifier: Identifier,
    declares: DeclarationKind,
    local: boolean,
  ): Role {
    return { kind: "declaration", identifier, declares, local };
  }

  /** A def/defm name: a plain name declares it, a pasted name uses values. */
  private objectName(name: Identifier, parts: Identifier[] | undefined): Role {
    if (PLAIN_NAME.test(name.name)) {
      const inMulticlass = this.frames.some((f) => f.kind === "multiclass");
      return this.declaration(name, "record", inMulticlass);
    }
    const part = parts?.find((identifier) => this.on(identifier));
    return part && !part.nameMode ? { kind: "value" } : { kind: "name" };
  }

  /** A template argument's default only sees the arguments before it. */
  private templateArgs(
    args: TemplateArg[],
    frame: RecordFrame | MulticlassFrame,
  ): Role | undefined {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (this.on(arg.name)) {
        return this.declaration(arg.name, "templateArg", true);
      }
      if (
        comparePositions(arg.range.start, this.position) <= 0 &&
        comparePositions(this.position, arg.name.range.start) < 0
      ) {
        return { kind: "class" };
      }
      frame.templateArgs = args.slice(0, i);
      const role = this.expression(arg.defaultValue);
      if (role) {
        return role;
      }
    }
    frame.templateArgs = args;
    return undefined;
  }

  /** Arguments of a parent class only see the fields of earlier parents. */
  private parentList(
    parents: ClassRef[],
    record: RecordFrame | undefined,
    kind: "class" | "multiclass",
  ): Role | undefined {
    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i];
      if (record) {
        record.parents = parents.slice(0, i);
      }
      if (this.on(parent.name)) {
        return { kind };
      }
      const role = this.expressions(parent.args);
      if (role) {
        return role;
      }
    }
    if (record) {
      record.parents = parents;
    }
    return undefined;
  }

  private expressions(expressions: Expression[]): Role | undefined {
    for (const expression of expressions) {
      const role = this.expression(expression);
      if (role) {
        return role;
      }
    }
    return undefined;
  }

  private expression(expression: Expression | undefined): Role | undefined {
    if (!expression) {
      return undefined;
    }
    switch (expression.type) {
      case "Identifier":
        return expression.name && this.on(expression)
          ? { kind: "value" }
          : undefined;
      case "ClassRef":
        return this.on(expression.name)
          ? { kind: "class" }
          : this.expressions(expression.args);
      case "FieldAccess":
        return this.on(expression.field)
          ? { kind: "fieldAccess" }
          : this.expression(expression.object);
      case "ListExpr":
        return this.expressions(expression.elements);
      case "DagExpr":
        return (
          this.expression(expression.operator) ??
          this.expressions(expression.args.map((arg) => arg.value))
        );
      case "BangOperator":
        return this.bangOperator(expression);
      case "BinaryExpr":
        return (
          this.expression(expression.left) ?? this.expression(expression.right)
        );
      case "TernaryExpr":
        return (
          this.expression(expression.condition) ??
          this.expression(expression.thenExpr) ??
          this.expression(expression.elseExpr)
        );
      case "RawExpr": {
        const identifier = expression.identifiers.find((id) => this.on(id));
        if (!identifier) {
          return undefined;
        }
        return identifier.nameMode ? { kind: "name" } : { kind: "value" };
      }
      default:
        return undefined;
    }
  }

  private bangOperator(expression: BangOperator): Role | undefined {
    if (expression.typeArgIdentifiers?.some((id) => this.on(id))) {
      return { kind: "class" };
    }
    const iterators = bangIterators(expression);
    if (!iterators) {
      return this.expressions(expression.args);
    }
    for (let i = 0; i < expression.args.length; i++) {
      const arg = expression.args[i];
      if (i >= iterators.bodyIndex) {
        this.frames.push({
          kind: "iterators",
          variables: iterators.variables,
        });
        const role = this.expression(arg);
        if (role) {
          return role;
        }
        this.frames.pop();
      } else if (
        arg.type === "Identifier" &&
        iterators.variables.includes(arg)
      ) {
        if (this.on(arg)) {
          return this.declaration(arg, "iterator", true);
        }
      } else {
        const role = this.expression(arg);
        if (role) {
          return role;
        }
      }
    }
    return undefined;
  }
}

/** The variables that !foreach, !filter and !foldl bind in their last args. */
function bangIterators(
  expression: BangOperator,
): { variables: Identifier[]; bodyIndex: number } | undefined {
  const identifiers = (indexes: number[]) =>
    indexes
      .map((i) => expression.args[i])
      .filter((arg): arg is Identifier => arg?.type === "Identifier");
  switch (expression.operator) {
    case "!foreach":
    case "!filter":
      return { variables: identifiers([0]), bodyIndex: 2 };
    case "!foldl":
      return { variables: identifiers([2, 3]), bodyIndex: 4 };
    default:
      return undefined;
  }
}

function classOfType(typeText: string): string | undefined {
  const type = parseTypeString(typeText);
  return type.kind === "class" ? type.name : undefined;
}

class Lookup {
  constructor(
    private readonly uri: string,
    private readonly frames: Frame[],
    private readonly index: ResolverIndex,
  ) {}

  at(identifier: Identifier): Location {
    return { uri: this.uri, range: identifier.range };
  }

  value(name: string): Declaration | undefined {
    const local = this.local(name);
    if (local) {
      return local;
    }
    const global = this.index.findGlobal(name);
    return global && { kind: "global", ...global };
  }

  /** Defvars, iterators, fields and template args in the enclosing scopes. */
  local(name: string): Declaration | undefined {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const frame = this.frames[i];
      switch (frame.kind) {
        case "locals": {
          const defvar = findLast(frame.defvars, (d) => d.name.name === name);
          if (defvar) {
            return {
              kind: "defvar",
              location: this.at(defvar.name),
              value: defvar.value,
            };
          }
          break;
        }
        case "iterators": {
          const variable = frame.variables.find((v) => v.name === name);
          if (variable) {
            return { kind: "iterator", location: this.at(variable) };
          }
          break;
        }
        case "record": {
          const field = this.recordField(frame, name);
          if (field) {
            return field;
          }
          const arg = this.templateArg(frame, name);
          if (arg) {
            return arg;
          }
          break;
        }
        case "multiclass": {
          const arg = this.templateArg(frame, name);
          if (arg) {
            return arg;
          }
          break;
        }
      }
    }
    return undefined;
  }

  className(name: string): Declaration | undefined {
    const location = this.index.findClass(name);
    return location && { kind: "class", location };
  }

  multiclassName(name: string): Declaration | undefined {
    const multiclass = this.index.findMulticlass(name);
    return multiclass && { kind: "multiclass", location: multiclass.location };
  }

  recordField(record: RecordFrame, name: string): Declaration | undefined {
    const own = findLast(record.fields, (f) => f.name.name === name);
    if (own) {
      return {
        kind: "field",
        location: this.at(own.name),
        className: classOfType(own.fieldType),
      };
    }
    return this.inheritedField(record, name);
  }

  inheritedField(
    record: RecordFrame | undefined,
    name: string,
  ): Declaration | undefined {
    return this.fieldOfClasses(
      (record?.parents ?? []).map((parent) => parent.name.name),
      name,
    );
  }

  /**
   * The target of `let name = ... in`: a field of the records defined in its
   * body, including those a defm instantiates.
   */
  blockLetTarget(
    statement: LetStatement,
    name: string,
  ): Declaration | undefined {
    const expanded = new Set<string>();
    const inStatements = (statements: Statement[]): Declaration | undefined => {
      for (const s of statements) {
        const found = inStatement(s);
        if (found) {
          return found;
        }
      }
      return undefined;
    };
    const inMulticlass = (node: MultiClassDef): Declaration | undefined => {
      if (expanded.has(node.name.name)) {
        return undefined;
      }
      expanded.add(node.name.name);
      return inParents(node.parentClasses) ?? inStatements(node.body);
    };
    const inParents = (parents: ClassRef[]): Declaration | undefined => {
      for (const parent of parents) {
        const multiclass = this.index.findMulticlass(parent.name.name);
        const found = multiclass
          ? inMulticlass(multiclass.node)
          : this.fieldOfClasses([parent.name.name], name);
        if (found) {
          return found;
        }
      }
      return undefined;
    };
    const inStatement = (s: Statement): Declaration | undefined => {
      switch (s.type) {
        case "RecordDef":
          return this.fieldOfClasses(
            s.parentClasses.map((parent) => parent.name.name),
            name,
          );
        case "ClassDef":
          return this.fieldOfClasses([s.name.name], name);
        case "DefmDef":
          return inParents(s.parentClasses);
        case "MultiClassDef":
          return inMulticlass(s);
        case "LetStatement":
        case "ForeachStatement":
        case "DefsetDef":
          return inStatements(s.body);
        case "IfStatement":
          return inStatements(s.thenBody) ?? inStatements(s.elseBody);
        default:
          return undefined;
      }
    };
    return inStatements(statement.body);
  }

  private fieldOfClasses(
    classNames: string[],
    name: string,
  ): Declaration | undefined {
    for (const className of classNames) {
      const field = this.index.findField(className, name);
      if (field) {
        return { kind: "field", ...field };
      }
    }
    return undefined;
  }

  private templateArg(
    frame: RecordFrame | MulticlassFrame,
    name: string,
  ): Declaration | undefined {
    const arg = frame.templateArgs.find((a) => a.name.name === name);
    return (
      arg && {
        kind: "templateArg",
        location: this.at(arg.name),
        className: classOfType(arg.argType),
      }
    );
  }
}

function findLast<T>(values: T[], predicate: (value: T) => boolean) {
  for (let i = values.length - 1; i >= 0; i--) {
    if (predicate(values[i])) {
      return values[i];
    }
  }
  return undefined;
}
