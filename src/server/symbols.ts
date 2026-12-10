import {
  Symbol,
  ParsedFile,
  Statement,
  ClassDef,
  RecordDef,
  MultiClassDef,
  DefmDef,
  DefsetDef,
  DefvarDef,
  FieldDef,
  LetStatement,
  ForeachStatement,
  IfStatement,
  TemplateArg,
  Identifier,
} from "./types";
import {
  NAME_MARKER,
  NameBindings,
  evaluateName,
  withIterator,
} from "./nameEvaluation";

export class SymbolTable {
  // Symbols by name, for definition lookups
  private symbolsByName: Map<string, Symbol[]> = new Map();

  // File -> symbols mapping for incremental updates
  private fileSymbols: Map<string, Symbol[]> = new Map();

  clear(): void {
    this.symbolsByName.clear();
    this.fileSymbols.clear();
  }

  clearFile(uri: string): void {
    for (const sym of this.fileSymbols.get(uri) || []) {
      const byName = this.symbolsByName.get(sym.name);
      if (byName) {
        this.removeFromArray(byName, sym);
        if (byName.length === 0) {
          this.symbolsByName.delete(sym.name);
        }
      }
    }
    this.fileSymbols.delete(uri);
  }

  addSymbol(symbol: Symbol): void {
    // Skip symbols with empty names
    if (!symbol.name) {
      return;
    }

    const uri = symbol.location.uri;
    if (!this.fileSymbols.has(uri)) {
      this.fileSymbols.set(uri, []);
    }
    this.fileSymbols.get(uri)!.push(symbol);
    if (!this.symbolsByName.has(symbol.name)) {
      this.symbolsByName.set(symbol.name, []);
    }
    this.symbolsByName.get(symbol.name)!.push(symbol);
  }

  /**
   * The first symbol with this name that matches the predicate, preferring
   * definitions over forward declarations.
   */
  findFirstDefinition(
    name: string,
    predicate: (symbol: Symbol) => boolean,
  ): Symbol | undefined {
    let forwardDeclaration: Symbol | undefined;
    for (const symbol of this.symbolsByName.get(name) || []) {
      if (!predicate(symbol)) {
        continue;
      }
      if (!symbol.isForwardDeclaration) {
        return symbol;
      }
      forwardDeclaration ??= symbol;
    }
    return forwardDeclaration;
  }

  getAllSymbolsInFile(uri: string): Symbol[] {
    return this.fileSymbols.get(uri) || [];
  }

  private removeFromArray<T>(values: T[], value: T): void {
    const idx = values.indexOf(value);
    if (idx >= 0) {
      values.splice(idx, 1);
    }
  }
}

export class SymbolCollector {
  private symbolTable: SymbolTable;
  private uri: string;
  private currentScope: string | undefined;
  private multiclassDepth = 0;
  private nameBindings: NameBindings = new Map();
  // Defvars of the current body go into a copy of the enclosing bindings.
  private bodyBindings: Map<string, readonly string[] | undefined> | undefined;

  constructor(symbolTable: SymbolTable, uri: string) {
    this.symbolTable = symbolTable;
    this.uri = uri;
  }

  collect(file: ParsedFile): void {
    this.collectBody(file.statements);
  }

  private collectBody(body: Statement[]): void {
    const nameBindings = this.nameBindings;
    const bodyBindings = this.bodyBindings;
    this.bodyBindings = undefined;
    for (const stmt of body) {
      this.collectStatement(stmt);
    }
    this.nameBindings = nameBindings;
    this.bodyBindings = bodyBindings;
  }

  private collectStatement(stmt: Statement): void {
    switch (stmt.type) {
      case "ClassDef":
        this.collectClass(stmt);
        break;
      case "RecordDef":
        this.collectRecord(stmt);
        break;
      case "MultiClassDef":
        this.collectMulticlass(stmt);
        break;
      case "DefmDef":
        this.collectDefm(stmt);
        break;
      case "DefsetDef":
        this.collectDefset(stmt);
        break;
      case "DefvarDef":
        this.collectDefvar(stmt);
        break;
      case "FieldDef":
        this.collectField(stmt);
        break;
      case "LetStatement":
        this.collectLet(stmt);
        break;
      case "ForeachStatement":
        this.collectForeach(stmt);
        break;
      case "IfStatement":
        this.collectIf(stmt);
        break;
    }
  }

  private collectClass(stmt: ClassDef): void {
    // Add class symbol
    this.symbolTable.addSymbol({
      name: stmt.name.name,
      kind: "class",
      location: { uri: this.uri, range: stmt.name.range },
      isForwardDeclaration: stmt.isForwardDeclaration,
    });

    // Set scope for template args and body
    const previousScope = this.currentScope;
    this.currentScope = `class:${stmt.name.name}`;

    this.collectTemplateArgs(stmt.templateArgs);
    this.collectBody(stmt.body);

    this.currentScope = previousScope;
  }

  private collectTemplateArgs(args: TemplateArg[]): void {
    for (const arg of args) {
      this.symbolTable.addSymbol({
        name: arg.name.name,
        kind: "templateArg",
        location: { uri: this.uri, range: arg.name.range },
        scope: this.currentScope,
      });
    }
  }

  private collectRecord(stmt: RecordDef): void {
    if (stmt.name) {
      this.symbolTable.addSymbol({
        name: stmt.name.name,
        kind: "def",
        location: { uri: this.uri, range: stmt.name.range },
        ...this.multiclassMembership(),
      });
      this.collectGeneratedNames(stmt.name);

      const previousScope = this.currentScope;
      this.currentScope = `def:${stmt.name.name}`;
      this.collectBody(stmt.body);
      this.currentScope = previousScope;
    } else {
      // Anonymous def
      this.collectBody(stmt.body);
    }
  }

  /** The records a pasted def name such as `sub#Index` in a foreach generates. */
  private collectGeneratedNames(name: Identifier): void {
    if (
      this.multiclassDepth > 0 ||
      (!name.name.includes("#") && !this.nameBindings.has(name.name))
    ) {
      return;
    }
    for (const generated of evaluateName(name.name, this.nameBindings) ?? []) {
      if (generated !== name.name && !generated.includes(NAME_MARKER)) {
        this.symbolTable.addSymbol({
          name: generated,
          kind: "def",
          location: { uri: this.uri, range: name.range },
          isSynthetic: true,
        });
      }
    }
  }

  private collectMulticlass(stmt: MultiClassDef): void {
    this.symbolTable.addSymbol({
      name: stmt.name.name,
      kind: "multiclass",
      location: { uri: this.uri, range: stmt.name.range },
    });

    const previousScope = this.currentScope;
    this.currentScope = `multiclass:${stmt.name.name}`;

    this.collectTemplateArgs(stmt.templateArgs);

    this.multiclassDepth++;
    this.collectBody(stmt.body);
    this.multiclassDepth--;

    this.currentScope = previousScope;
  }

  private multiclassMembership(): { inMulticlass?: boolean } {
    return this.multiclassDepth > 0 ? { inMulticlass: true } : {};
  }

  private collectDefm(stmt: DefmDef): void {
    if (stmt.name) {
      this.symbolTable.addSymbol({
        name: stmt.name.name,
        kind: "defm",
        location: { uri: this.uri, range: stmt.name.range },
        ...this.multiclassMembership(),
      });
    }
  }

  private collectDefset(stmt: DefsetDef): void {
    this.symbolTable.addSymbol({
      name: stmt.name.name,
      kind: "defset",
      location: { uri: this.uri, range: stmt.name.range },
    });

    const previousScope = this.currentScope;
    this.currentScope = `defset:${stmt.name.name}`;

    this.collectBody(stmt.body);

    this.currentScope = previousScope;
  }

  private collectDefvar(stmt: DefvarDef): void {
    this.symbolTable.addSymbol({
      name: stmt.name.name,
      kind: "defvar",
      location: { uri: this.uri, range: stmt.name.range },
      scope: this.currentScope,
    });
    if (!this.bodyBindings) {
      this.bodyBindings = new Map(this.nameBindings);
      this.nameBindings = this.bodyBindings;
    }
    this.bodyBindings.set(stmt.name.name, undefined);
  }

  private collectField(stmt: FieldDef): void {
    this.symbolTable.addSymbol({
      name: stmt.name.name,
      kind: "field",
      location: { uri: this.uri, range: stmt.name.range },
      scope: this.currentScope,
    });
  }

  private collectLet(stmt: LetStatement): void {
    // Let bindings override fields; the body is a scope of its own.
    const previousScope = this.currentScope;
    this.currentScope = `let:${stmt.range.start.line}:${stmt.range.start.character}`;
    this.collectBody(stmt.body);
    this.currentScope = previousScope;
  }

  private collectForeach(stmt: ForeachStatement): void {
    const previousScope = this.currentScope;
    const foreachScope = `foreach:${stmt.variable.range.start.line}:${stmt.variable.range.start.character}`;

    this.symbolTable.addSymbol({
      name: stmt.variable.name,
      kind: "foreachVar",
      location: { uri: this.uri, range: stmt.variable.range },
      scope: foreachScope,
    });

    const previousBindings = this.nameBindings;
    this.nameBindings = withIterator(previousBindings, stmt);
    this.currentScope = foreachScope;
    this.collectBody(stmt.body);

    this.currentScope = previousScope;
    this.nameBindings = previousBindings;
  }

  private collectIf(stmt: IfStatement): void {
    this.collectBody(stmt.thenBody);
    this.collectBody(stmt.elseBody);
  }
}
