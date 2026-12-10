import {
  Range,
  Position,
  Identifier,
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
  IncludeStatement,
  AssertStatement,
  TemplateArg,
  ClassRef,
  Expression,
  ParsedFile,
  ParseError,
  LetBinding,
  RawExpr,
} from "./types";

// Token types
type TokenType =
  | "keyword"
  | "identifier"
  | "number"
  | "string"
  | "code"
  | "operator"
  | "punctuation"
  | "comment"
  | "eof";

export interface Token {
  type: TokenType;
  value: string;
  range: Range;
}

// Keywords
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
]);

// Bang operators
const BANG_OPERATORS = new Set([
  "if",
  "cond",
  "cast",
  "isa",
  "exists",
  "foreach",
  "filter",
  "foldl",
  "head",
  "tail",
  "size",
  "empty",
  "listconcat",
  "listsplat",
  "listremove",
  "range",
  "strconcat",
  "interleave",
  "substr",
  "find",
  "tolower",
  "toupper",
  "concat",
  "add",
  "sub",
  "mul",
  "div",
  "not",
  "and",
  "or",
  "xor",
  "sra",
  "srl",
  "shl",
  "eq",
  "ne",
  "lt",
  "le",
  "gt",
  "ge",
  "setdagop",
  "getdagop",
  "getdagarg",
  "getdagname",
  "setdagarg",
  "setdagname",
  "dag",
  "repr",
]);

const CH_TAB = 9;
const CH_LF = 10;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_BANG = 33;
const CH_QUOTE = 34;
const CH_HASH = 35;
const CH_DOLLAR = 36;
const CH_STAR = 42;
const CH_MINUS = 45;
const CH_SLASH = 47;
const CH_0 = 48;
const CH_1 = 49;
const CH_UPPER_B = 66;
const CH_UPPER_X = 88;
const CH_LBRACKET = 91;
const CH_BACKSLASH = 92;
const CH_UNDERSCORE = 95;
const CH_LOWER_B = 98;
const CH_LOWER_X = 120;
const CH_LBRACE = 123;

const PUNCTUATION_CODES = new Set(
  Array.from("{}[]()<>:;,=.", (ch) => ch.charCodeAt(0)),
);

// Character classes take char codes; NaN (past the end of text) never matches.
function isDigit(c: number): boolean {
  return c >= CH_0 && c <= 57;
}

function isLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isIdentifierStart(c: number): boolean {
  return isLetter(c) || c === CH_UNDERSCORE;
}

function isIdentifierChar(c: number): boolean {
  return isIdentifierStart(c) || isDigit(c);
}

function isHexDigit(c: number): boolean {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isPasteOperator(token: Token | undefined): boolean {
  return token?.type === "operator" && token.value === "#";
}

export class Lexer {
  private text: string;
  private pos: number = 0;
  private line: number = 0;
  private character: number = 0;
  private uri: string;

  constructor(text: string, uri: string) {
    this.text = text;
    this.uri = uri;
  }

  private currentPos(): Position {
    return { line: this.line, character: this.character };
  }

  private code(offset: number = 0): number {
    return this.text.charCodeAt(this.pos + offset);
  }

  private advance(): void {
    if (this.text.charCodeAt(this.pos++) === CH_LF) {
      this.line++;
      this.character = 0;
    } else {
      this.character++;
    }
  }

  /** Move to `end`; text[pos, end) must not contain newlines. */
  private advanceInLine(end: number): void {
    this.character += end - this.pos;
    this.pos = end;
  }

  /** Move to `end`, tracking newlines in text[pos, end). */
  private advanceTo(end: number): void {
    let newline = this.text.indexOf("\n", this.pos);
    while (newline >= 0 && newline < end) {
      this.line++;
      this.pos = newline + 1;
      this.character = 0;
      newline = this.text.indexOf("\n", this.pos);
    }
    this.advanceInLine(end);
  }

  private skipWhitespace(): void {
    const text = this.text;
    const length = text.length;
    while (this.pos < length) {
      const c = text.charCodeAt(this.pos);
      if (c === CH_SPACE || c === CH_TAB || c === CH_CR) {
        this.pos++;
        this.character++;
      } else if (c === CH_LF) {
        this.pos++;
        this.line++;
        this.character = 0;
      } else if (c === CH_SLASH && this.code(1) === CH_SLASH) {
        const newline = text.indexOf("\n", this.pos);
        this.advanceInLine(newline < 0 ? length : newline);
      } else if (c === CH_SLASH && this.code(1) === CH_STAR) {
        const close = text.indexOf("*/", this.pos + 2);
        this.advanceTo(close < 0 ? length : close + 2);
      } else {
        break;
      }
    }
  }

  private token(type: TokenType, value: string, start: Position): Token {
    return { type, value, range: { start, end: this.currentPos() } };
  }

  private readString(): Token {
    const start = this.currentPos();
    const text = this.text;
    this.advance(); // opening quote
    let value = "";
    let segmentStart = this.pos;
    while (this.pos < text.length) {
      const c = text.charCodeAt(this.pos);
      if (c === CH_QUOTE) {
        break;
      }
      if (c === CH_BACKSLASH) {
        // Drop the backslash and keep the escaped character verbatim.
        value += text.slice(segmentStart, this.pos);
        this.advance();
        segmentStart = this.pos;
      }
      this.advance();
    }
    value += text.slice(segmentStart, this.pos);
    this.advance(); // closing quote
    return this.token("string", value, start);
  }

  private readCode(): Token {
    const start = this.currentPos();
    const contentStart = this.pos + 2; // after [{
    const close = this.text.indexOf("}]", contentStart);
    const contentEnd = close < 0 ? this.text.length : close;
    const value = this.text.slice(contentStart, contentEnd);
    this.advanceTo(close < 0 ? contentEnd : close + 2);
    return this.token("code", value, start);
  }

  private readNumber(): Token {
    const start = this.currentPos();
    const text = this.text;
    let end = this.pos;
    if (text.charCodeAt(end) === CH_MINUS) {
      end++;
    }
    const first = text.charCodeAt(end);
    const second = text.charCodeAt(end + 1);
    if (first === CH_0 && (second === CH_LOWER_X || second === CH_UPPER_X)) {
      end += 2;
      while (isHexDigit(text.charCodeAt(end))) end++;
    } else if (
      first === CH_0 &&
      (second === CH_LOWER_B || second === CH_UPPER_B)
    ) {
      end += 2;
      while (text.charCodeAt(end) === CH_0 || text.charCodeAt(end) === CH_1) {
        end++;
      }
    } else {
      while (isDigit(text.charCodeAt(end))) end++;
    }
    const value = text.slice(this.pos, end);
    this.advanceInLine(end);
    return this.token("number", value, start);
  }

  /** Read identifier characters starting at `pos + skip`. */
  private readWord(type: TokenType, skip: number): Token {
    const start = this.currentPos();
    const text = this.text;
    let end = this.pos + skip;
    while (isIdentifierChar(text.charCodeAt(end))) end++;
    const value = text.slice(this.pos, end);
    this.advanceInLine(end);
    if (type === "identifier" && KEYWORDS.has(value)) {
      type = "keyword";
    }
    return this.token(type, value, start);
  }

  nextToken(): Token {
    for (;;) {
      this.skipWhitespace();

      if (this.pos >= this.text.length) {
        const position = this.currentPos();
        return {
          type: "eof",
          value: "",
          range: { start: position, end: this.currentPos() },
        };
      }

      const c = this.code();
      const next = this.code(1);

      if (c === CH_QUOTE) {
        return this.readString();
      }
      if (c === CH_LBRACKET && next === CH_LBRACE) {
        return this.readCode();
      }
      if (isDigit(c) || (c === CH_MINUS && isDigit(next))) {
        return this.readNumber();
      }
      if (isIdentifierStart(c)) {
        return this.readWord("identifier", 1);
      }
      // DAG variable name
      if (c === CH_DOLLAR && isIdentifierStart(next)) {
        return this.readWord("identifier", 2);
      }
      // Bang operator
      if (c === CH_BANG) {
        const start = this.currentPos();
        let end = this.pos + 1;
        while (isLetter(this.text.charCodeAt(end))) end++;
        const value = this.text.slice(this.pos, end);
        this.advanceInLine(end);
        return this.token("operator", value, start);
      }
      if (c === CH_HASH || c === CH_MINUS || PUNCTUATION_CODES.has(c)) {
        const start = this.currentPos();
        const value = this.text[this.pos];
        this.advanceInLine(this.pos + 1);
        return this.token(
          c === CH_HASH || c === CH_MINUS ? "operator" : "punctuation",
          value,
          start,
        );
      }

      // Unknown - skip
      this.advance();
    }
  }

  tokenize(): Token[] {
    const tokens: Token[] = [];
    let token: Token;
    do {
      token = this.nextToken();
      tokens.push(token);
    } while (token.type !== "eof");
    return tokens;
  }
}

export class Parser {
  private tokens: Token[];
  private pos: number = 0;
  private uri: string;
  private errors: ParseError[] = [];

  constructor(tokens: Token[], uri: string) {
    this.tokens = tokens;
    this.uri = uri;
  }

  private peek(offset: number = 0): Token {
    return (
      this.tokens[this.pos + offset] || this.tokens[this.tokens.length - 1]
    );
  }

  private advance(): Token {
    return this.tokens[this.pos++];
  }

  private expect(type: TokenType, value?: string): Token {
    const token = this.peek();
    if (token.type !== type || (value !== undefined && token.value !== value)) {
      this.errors.push({
        message: `Expected ${value || type}, got ${token.value}`,
        range: token.range,
      });
    }
    return this.advance();
  }

  private match(type: TokenType, value?: string): boolean {
    const token = this.peek();
    return (
      token.type === type && (value === undefined || token.value === value)
    );
  }

  private parseIdentifier(): Identifier {
    const token = this.advance();
    if (token.type !== "identifier") {
      this.errors.push({
        message: `Expected identifier, got ${token.value || token.type}`,
        range: token.range,
      });
    }
    return {
      type: "Identifier",
      name: token.value,
      range: token.range,
    };
  }

  private parsePasteName(): { name: Identifier; nameParts?: Identifier[] } {
    const token = this.peek();
    const next = this.tokens[this.pos + 1];
    if (
      token.type === "identifier" &&
      next !== undefined &&
      this.isObjectNameTerminator(next)
    ) {
      this.advance();
      return {
        name: { type: "Identifier", name: token.value, range: token.range },
      };
    }

    const start = token.range.start;
    const { text, identifiers } = this.collectObjectName();
    const end = this.previousTokenEnd();

    const name: Identifier = {
      type: "Identifier",
      name: text,
      range: { start, end },
    };
    const isPlain = identifiers.length === 1 && identifiers[0].name === text;
    return isPlain ? { name } : { name, nameParts: identifiers };
  }

  private collectObjectName(): { text: string; identifiers: Identifier[] } {
    const parts: string[] = [];
    const identifiers: Identifier[] = [];
    const state = {
      angleDepth: 0,
      parenDepth: 0,
      bracketDepth: 0,
      braceDepth: 0,
    };
    let previous: Token | undefined;

    while (!this.match("eof", "")) {
      const token = this.peek();
      const topLevel =
        state.angleDepth === 0 &&
        state.parenDepth === 0 &&
        state.bracketDepth === 0 &&
        state.braceDepth === 0;
      if (topLevel && this.isObjectNameTerminator(token)) {
        break;
      }

      const consumed = this.advance();
      parts.push(this.tokenText(consumed));
      if (consumed.type === "identifier") {
        const isField =
          previous?.type === "punctuation" && previous.value === ".";
        identifiers.push(
          this.identifierFrom(
            consumed,
            !isField && (topLevel || isPasteOperator(previous)),
          ),
        );
      }
      previous = consumed;

      if (consumed.type !== "punctuation") {
        continue;
      }

      switch (consumed.value) {
        case "<":
          state.angleDepth++;
          break;
        case ">":
          state.angleDepth = Math.max(0, state.angleDepth - 1);
          break;
        case "(":
          state.parenDepth++;
          break;
        case ")":
          state.parenDepth = Math.max(0, state.parenDepth - 1);
          break;
        case "[":
          state.bracketDepth++;
          break;
        case "]":
          state.bracketDepth = Math.max(0, state.bracketDepth - 1);
          break;
        case "{":
          state.braceDepth++;
          break;
        case "}":
          state.braceDepth = Math.max(0, state.braceDepth - 1);
          break;
      }
    }

    return { text: parts.join(""), identifiers };
  }

  /**
   * The identifier just consumed. A `Class<...>` is never in name mode, so
   * this must be called before consuming the next token.
   */
  private identifierFrom(token: Token, nameMode: boolean): Identifier {
    const identifier: Identifier = {
      type: "Identifier",
      name: token.value,
      range: token.range,
    };
    if (nameMode && !this.match("punctuation", "<")) {
      identifier.nameMode = true;
    }
    return identifier;
  }

  private isNamePartStart(token: Token): boolean {
    return (
      token.type === "identifier" ||
      token.type === "string" ||
      token.type === "number" ||
      (token.type === "operator" && token.value.startsWith("!")) ||
      (token.type === "punctuation" &&
        (token.value === "(" || token.value === "[" || token.value === "?"))
    );
  }

  private isObjectNameTerminator(token: Token): boolean {
    return (
      token.type === "eof" ||
      (token.type === "punctuation" &&
        (token.value === ":" || token.value === ";" || token.value === "{"))
    );
  }

  private parseNamePart(): Identifier {
    const token = this.advance();
    let name =
      token.type === "string"
        ? `"${token.value}"`
        : token.type === "number"
          ? token.value
          : token.value;
    let end = token.range.end;

    while (true) {
      if (this.match("punctuation", ".")) {
        this.advance();
        if (!this.match("identifier")) {
          break;
        }
        const field = this.parseIdentifier();
        name += "." + field.name;
        end = field.range.end;
        continue;
      }

      if (this.match("punctuation", "[")) {
        name += this.collectBalancedBracketText("[", "]");
        end = this.previousTokenEnd();
        continue;
      }

      if (this.match("punctuation", "{")) {
        name += this.collectBalancedBracketText("{", "}");
        end = this.previousTokenEnd();
        continue;
      }

      break;
    }

    return {
      type: "Identifier",
      name,
      range: { start: token.range.start, end },
    };
  }

  private previousTokenEnd(): Position {
    return this.tokens[Math.max(0, this.pos - 1)].range.end;
  }

  private collectBalancedBracketText(open: string, close: string): string {
    if (!this.match("punctuation", open)) {
      return "";
    }

    let text = "";
    let depth = 0;
    do {
      const token = this.advance();
      text += this.tokenText(token);
      if (token.type === "punctuation" && token.value === open) {
        depth++;
      } else if (token.type === "punctuation" && token.value === close) {
        depth--;
      }
    } while (depth > 0 && !this.match("eof", ""));

    return text;
  }

  private tokenText(token: Token): string {
    return token.type === "string" ? `"${token.value}"` : token.value;
  }

  private parseTypeTextUntilName(): string {
    if (!this.match("keyword") && !this.match("identifier")) {
      return "";
    }

    let typeText = this.advance().value;
    if (this.match("punctuation", "<")) {
      typeText += this.collectBalancedAngleText();
    }

    return typeText;
  }

  private collectBalancedAngleText(): string {
    if (!this.match("punctuation", "<")) {
      return "";
    }

    let text = "";
    let depth = 0;
    do {
      const token = this.advance();
      text += token.type === "string" ? `"${token.value}"` : token.value;
      if (token.type === "punctuation" && token.value === "<") {
        depth++;
      } else if (token.type === "punctuation" && token.value === ">") {
        depth--;
      }
    } while (depth > 0 && !this.match("eof", ""));

    return text;
  }

  private parseTemplateArgs(): TemplateArg[] {
    const args: TemplateArg[] = [];
    if (!this.match("punctuation", "<")) {
      return args;
    }
    this.advance(); // <

    while (!this.match("punctuation", ">") && !this.match("eof", "")) {
      const startPos = this.pos; // Track position to detect infinite loops
      const start = this.peek().range.start;

      const argType = this.parseTypeTextUntilName();

      // Parse name
      let name: Identifier | undefined;
      if (this.match("identifier")) {
        name = this.parseIdentifier();
      }

      // Parse default value
      let defaultValue: Expression | undefined;
      if (this.match("punctuation", "=")) {
        this.advance();
        defaultValue = this.parseDelimitedExpression(new Set([",", ">"]));
      }

      if (name) {
        args.push({
          type: "TemplateArg",
          argType,
          name,
          defaultValue,
          range: { start, end: this.peek().range.start },
        });
      }

      if (this.match("punctuation", ",")) {
        this.advance();
      } else if (this.pos === startPos) {
        // No progress made - skip token to avoid infinite loop
        this.advance();
      }
    }

    if (this.match("punctuation", ">")) {
      this.advance();
    }

    return args;
  }

  private parseClassRef(): ClassRef {
    const start = this.peek().range.start;
    const name = this.parseIdentifier();
    const args: Expression[] = [];

    if (this.match("punctuation", "<")) {
      this.advance();
      while (!this.match("punctuation", ">") && !this.match("eof", "")) {
        args.push(this.parseDelimitedExpression(new Set([",", ">"])));
        if (this.match("punctuation", ",")) {
          this.advance();
        }
      }
      if (this.match("punctuation", ">")) {
        this.advance();
      }
    }

    return {
      type: "ClassRef",
      name,
      args,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseParentClasses(): ClassRef[] {
    const parents: ClassRef[] = [];
    if (!this.match("punctuation", ":")) {
      return parents;
    }
    this.advance(); // :

    while (this.match("identifier")) {
      parents.push(this.parseClassRef());
      if (this.match("punctuation", ",")) {
        this.advance();
      } else {
        break;
      }
    }

    return parents;
  }

  private parseDelimitedExpression(delimiters: Set<string>): Expression {
    const startPos = this.pos;
    const expr = this.parseExpression();

    if (
      this.isExpressionDelimiter(this.peek(), delimiters) ||
      this.match("eof", "") ||
      this.pos === startPos
    ) {
      return expr;
    }

    this.pos = startPos;
    return this.parseRawExpressionUntil((token, state) => {
      return (
        state.angleDepth === 0 &&
        state.parenDepth === 0 &&
        state.bracketDepth === 0 &&
        state.braceDepth === 0 &&
        this.isExpressionDelimiter(token, delimiters)
      );
    });
  }

  private isExpressionDelimiter(
    token: Token,
    delimiters: Set<string>,
  ): boolean {
    if (token.type !== "punctuation" && token.type !== "keyword") {
      return false;
    }

    return delimiters.has(token.value);
  }

  private parseRawExpressionUntil(
    shouldStop: (
      token: Token,
      state: {
        angleDepth: number;
        parenDepth: number;
        bracketDepth: number;
        braceDepth: number;
      },
    ) => boolean,
  ): RawExpr {
    const start = this.peek().range.start;
    const identifiers: Identifier[] = [];
    const parts: string[] = [];
    const state = {
      angleDepth: 0,
      parenDepth: 0,
      bracketDepth: 0,
      braceDepth: 0,
    };

    let previous: Token | undefined;
    while (!this.match("eof", "")) {
      const token = this.peek();
      if (shouldStop(token, state)) {
        break;
      }

      const consumed = this.advance();
      parts.push(this.tokenText(consumed));
      if (consumed.type === "identifier") {
        identifiers.push(
          this.identifierFrom(consumed, isPasteOperator(previous)),
        );
      }
      previous = consumed;

      if (consumed.type !== "punctuation") {
        continue;
      }

      switch (consumed.value) {
        case "<":
          state.angleDepth++;
          break;
        case ">":
          state.angleDepth = Math.max(0, state.angleDepth - 1);
          break;
        case "(":
          state.parenDepth++;
          break;
        case ")":
          state.parenDepth = Math.max(0, state.parenDepth - 1);
          break;
        case "[":
          state.bracketDepth++;
          break;
        case "]":
          state.bracketDepth = Math.max(0, state.bracketDepth - 1);
          break;
        case "{":
          state.braceDepth++;
          break;
        case "}":
          state.braceDepth = Math.max(0, state.braceDepth - 1);
          break;
      }
    }

    return {
      type: "RawExpr",
      text: parts.join(""),
      identifiers,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseExpression(): Expression {
    return this.parsePrimaryExpression();
  }

  private parsePrimaryExpression(): Expression {
    const token = this.peek();

    // Bang operator
    if (token.type === "operator" && token.value.startsWith("!")) {
      return this.parseBangOperator();
    }

    // Number
    if (token.type === "number") {
      this.advance();
      return {
        type: "NumberLiteral",
        value: parseInt(token.value),
        rawValue: token.value,
        range: token.range,
      };
    }

    // String
    if (token.type === "string") {
      this.advance();
      return {
        type: "StringLiteral",
        value: token.value,
        range: token.range,
      };
    }

    // Code
    if (token.type === "code") {
      this.advance();
      return {
        type: "CodeLiteral",
        value: token.value,
        range: token.range,
      };
    }

    // List
    if (this.match("punctuation", "[")) {
      return this.parseList();
    }

    // Dag
    if (this.match("punctuation", "(")) {
      return this.parseDag();
    }

    // Identifier or class ref
    if (token.type === "identifier") {
      let expr: Expression = this.parseIdentifier();

      // Check for class instantiation (e.g., Bytecode<>)
      if (this.match("punctuation", "<")) {
        const args: Expression[] = [];
        this.advance(); // <
        while (!this.match("punctuation", ">") && !this.match("eof", "")) {
          args.push(this.parseDelimitedExpression(new Set([",", ">"])));
          if (this.match("punctuation", ",")) {
            this.advance();
          } else if (!this.match("punctuation", ">")) {
            // Avoid infinite loop - break if we can't make progress
            break;
          }
        }
        if (this.match("punctuation", ">")) {
          this.advance();
        }
        expr = {
          type: "ClassRef",
          name: expr as Identifier,
          args,
          range: { start: expr.range.start, end: this.peek().range.start },
        };
      }

      // Check for chained field access (e.g., t.cBuilder.name)
      while (this.match("punctuation", ".")) {
        this.advance();
        const field = this.parseIdentifier();
        expr = {
          type: "FieldAccess",
          object: expr,
          field,
          range: { start: expr.range.start, end: field.range.end },
        };
      }

      return expr;
    }

    // Skip unknown and return a placeholder
    this.advance();
    return {
      type: "Identifier",
      name: "",
      range: token.range,
    };
  }

  private parseBangOperator(): Expression {
    const start = this.peek().range.start;
    const opToken = this.advance();
    const operator = opToken.value;
    const typeArg = this.parseBangTypeArgument();
    const args: Expression[] = [];

    if (this.match("punctuation", "(")) {
      this.advance();
      while (!this.match("punctuation", ")") && !this.match("eof", "")) {
        args.push(this.parseDelimitedExpression(new Set([",", ")"])));
        if (this.match("punctuation", ",")) {
          this.advance();
        }
      }
      if (this.match("punctuation", ")")) {
        this.advance();
      }
    }

    return {
      type: "BangOperator",
      operator,
      typeArgText: typeArg.text,
      typeArgIdentifiers: typeArg.identifiers,
      args,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseBangTypeArgument(): {
    text?: string;
    identifiers?: Identifier[];
  } {
    if (!this.match("punctuation", "<")) {
      return {};
    }

    this.advance(); // <
    let angleDepth = 1;
    const typeTokens: string[] = [];
    const identifiers: Identifier[] = [];

    while (angleDepth > 0 && !this.match("eof", "")) {
      const token = this.advance();

      if (token.type === "punctuation" && token.value === "<") {
        angleDepth++;
        typeTokens.push(token.value);
        continue;
      }

      if (token.type === "punctuation" && token.value === ">") {
        angleDepth--;
        if (angleDepth === 0) {
          break;
        }
        typeTokens.push(token.value);
        continue;
      }

      // Tokens are pre-trimmed, so joining without separators keeps
      // canonical type spellings like Foo<Bar>.
      typeTokens.push(
        token.type === "string" ? `"${token.value}"` : token.value,
      );
      if (token.type === "identifier") {
        identifiers.push({
          type: "Identifier",
          name: token.value,
          range: token.range,
        });
      }
    }

    const typeArgText = typeTokens.join("").trim();
    return {
      text: typeArgText.length > 0 ? typeArgText : undefined,
      identifiers: identifiers.length > 0 ? identifiers : undefined,
    };
  }

  private parseList(): Expression {
    const start = this.peek().range.start;
    this.advance(); // [
    const elements: Expression[] = [];

    while (!this.match("punctuation", "]") && !this.match("eof", "")) {
      elements.push(this.parseDelimitedExpression(new Set([",", "]"])));
      if (this.match("punctuation", ",")) {
        this.advance();
      }
    }

    const end = this.peek().range.end;
    if (this.match("punctuation", "]")) {
      this.advance();
    }

    return {
      type: "ListExpr",
      elements,
      range: { start, end },
    };
  }

  private parseDag(): Expression {
    const start = this.peek().range.start;
    this.advance(); // (

    const operator = this.parseExpression();
    const args: { value: Expression; name?: Identifier }[] = [];

    while (!this.match("punctuation", ")") && !this.match("eof", "")) {
      const value = this.parseExpression();
      let name: Identifier | undefined;

      if (this.match("punctuation", ":")) {
        this.advance();
        // $name
        if (this.peek().value.startsWith("$")) {
          const token = this.advance();
          name = {
            type: "Identifier",
            name: token.value,
            range: token.range,
          };
        }
      }

      args.push({
        type: "DagArg",
        value,
        name,
        range: value.range,
      } as any);

      if (this.match("punctuation", ",")) {
        this.advance();
      }
    }

    const end = this.peek().range.end;
    if (this.match("punctuation", ")")) {
      this.advance();
    }

    return {
      type: "DagExpr",
      operator,
      args: args as any,
      range: { start, end },
    };
  }

  private parseBody(): Statement[] {
    const statements: Statement[] = [];

    if (!this.match("punctuation", "{")) {
      return statements;
    }
    this.advance(); // {

    while (!this.match("punctuation", "}") && !this.match("eof", "")) {
      const stmt = this.parseStatement();
      if (stmt) {
        statements.push(stmt);
      }
    }

    if (this.match("punctuation", "}")) {
      this.advance();
    }

    return statements;
  }

  private parseClass(): ClassDef {
    const start = this.peek().range.start;
    this.advance(); // class

    const name = this.parseIdentifier();
    const templateArgs = this.parseTemplateArgs();
    const parentClasses = this.parseParentClasses();

    // A forward declaration is ONLY "class Name;" with nothing else
    // If there are template args, parent classes, or a body, it's a definition
    // Examples:
    //   "class Foo;" - forward declaration
    //   "class Foo<int x>;" - definition (has template args)
    //   "class Foo : Parent;" - definition (has parent class)
    //   "class Foo {}" - definition (has body)
    const hasBody = this.match("punctuation", "{");
    const isForwardDeclaration =
      !hasBody && templateArgs.length === 0 && parentClasses.length === 0;

    const body = this.parseBody();

    // Skip trailing semicolon
    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "ClassDef",
      name,
      templateArgs,
      parentClasses,
      body,
      isForwardDeclaration,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseDef(): RecordDef {
    const start = this.peek().range.start;
    this.advance(); // def

    let name: Identifier | null = null;
    let nameParts: Identifier[] | undefined;
    if (this.isNamePartStart(this.peek())) {
      ({ name, nameParts } = this.parsePasteName());
    }

    const parentClasses = this.parseParentClasses();
    const body = this.parseBody();

    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "RecordDef",
      name,
      nameParts,
      parentClasses,
      body,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseMulticlass(): MultiClassDef {
    const start = this.peek().range.start;
    this.advance(); // multiclass

    const name = this.parseIdentifier();
    const templateArgs = this.parseTemplateArgs();
    const parentClasses = this.parseParentClasses();
    const body = this.parseBody();

    return {
      type: "MultiClassDef",
      name,
      templateArgs,
      parentClasses,
      body,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseDefm(): DefmDef {
    const start = this.peek().range.start;
    this.advance(); // defm

    let name: Identifier | null = null;
    let nameParts: Identifier[] | undefined;
    if (this.isNamePartStart(this.peek())) {
      ({ name, nameParts } = this.parsePasteName());
    }

    const parentClasses = this.parseParentClasses();

    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "DefmDef",
      name,
      nameParts,
      parentClasses,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseDefset(): DefsetDef {
    const start = this.peek().range.start;
    this.advance(); // defset

    // Parse type (e.g., "list<Intrinsic>")
    // Need to track bracket depth to properly parse nested types
    let valueType = "";
    let bracketDepth = 0;

    while (true) {
      if (this.match("punctuation", "<")) {
        bracketDepth++;
        valueType += this.advance().value;
      } else if (this.match("punctuation", ">")) {
        bracketDepth--;
        valueType += this.advance().value;
        // If we've closed all brackets, we're done with the type
        if (bracketDepth === 0) {
          break;
        }
      } else if (bracketDepth > 0) {
        // Inside brackets, consume everything
        if (
          this.match("keyword") ||
          this.match("identifier") ||
          this.match("punctuation", ",")
        ) {
          valueType += this.advance().value;
        } else {
          break;
        }
      } else if (this.match("keyword")) {
        // Keywords like 'list' are part of the type
        valueType += this.advance().value;
      } else {
        break;
      }
    }

    // Parse the defset name - must be an identifier
    let name: Identifier;
    if (this.match("identifier")) {
      name = this.parseIdentifier();
    } else {
      // Create a placeholder if no valid identifier found
      const token = this.peek();
      name = {
        type: "Identifier",
        name: "",
        range: token.range,
      };
    }

    if (this.match("punctuation", "=")) {
      this.advance();
    }

    const body = this.parseBody();

    return {
      type: "DefsetDef",
      valueType: valueType.trim(),
      name,
      body,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseDefvar(): DefvarDef {
    const start = this.peek().range.start;
    this.advance(); // defvar

    const name = this.parseIdentifier();

    if (this.match("punctuation", "=")) {
      this.advance();
    }

    const value = this.parseDelimitedExpression(new Set([";"]));

    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "DefvarDef",
      name,
      value,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseLet(): LetStatement {
    const start = this.peek().range.start;
    this.advance(); // let

    const bindings: LetBinding[] = [];

    while (this.match("identifier")) {
      const bindingStart = this.peek().range.start;
      const { name, mode } = this.parseLetBindingName();
      const bitRangeText = this.collectOptionalBitRangeText();

      if (this.match("punctuation", "=")) {
        this.advance();
      }

      const value = this.parseDelimitedExpression(new Set([",", ";", "in"]));

      bindings.push({
        type: "LetBinding",
        name,
        value,
        mode,
        bitRangeText,
        range: { start: bindingStart, end: this.peek().range.start },
      });

      if (this.match("punctuation", ",")) {
        this.advance();
      } else {
        break;
      }
    }

    let body: Statement[] = [];
    if (this.match("keyword", "in")) {
      this.advance();
      if (this.match("punctuation", "{")) {
        body = this.parseBody();
      } else {
        const stmt = this.parseStatement();
        if (stmt) {
          body = [stmt];
        }
      }
    }

    // Handle field assignment (let field = value;)
    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "LetStatement",
      bindings,
      body,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseLetBindingName(): {
    name: Identifier;
    mode?: "append" | "prepend";
  } {
    if (
      (this.peek().value === "append" || this.peek().value === "prepend") &&
      this.peek(1).type === "identifier"
    ) {
      const mode = this.advance().value as "append" | "prepend";
      return { name: this.parseIdentifier(), mode };
    }

    return { name: this.parseIdentifier() };
  }

  private collectOptionalBitRangeText(): string | undefined {
    if (!this.match("punctuation", "{")) {
      return undefined;
    }

    const text = this.collectBalancedBracketText("{", "}");
    return text.length > 0 ? text : undefined;
  }

  private parseForeach(): ForeachStatement {
    const start = this.peek().range.start;
    this.advance(); // foreach

    const variable = this.parseIdentifier();

    if (this.match("punctuation", "=")) {
      this.advance();
    }

    const rangeStart = this.pos;
    const raw = this.parseExpressionUntilKeyword("in");
    const rangeText = raw.type === "RawExpr" ? raw.text : "";
    const iterRange =
      raw.type === "RawExpr" ? this.reparseExpression(rangeStart, raw) : raw;

    let body: Statement[] = [];
    if (this.match("keyword", "in")) {
      this.advance();
      if (this.match("punctuation", "{")) {
        body = this.parseBody();
      } else {
        const stmt = this.parseStatement();
        if (stmt) {
          body = [stmt];
        }
      }
    }

    return {
      type: "ForeachStatement",
      variable,
      iterRange,
      rangeText,
      body,
      range: { start, end: this.peek().range.start },
    };
  }

  /**
   * The tokens from `start` to the current position as an expression, if
   * they parse as exactly one; otherwise `raw`.
   */
  private reparseExpression(start: number, raw: RawExpr): Expression {
    const end = this.pos;
    const errorCount = this.errors.length;
    this.pos = start;
    const expression = this.parseExpression();
    const parsed = this.pos === end && this.errors.length === errorCount;
    this.pos = end;
    this.errors.length = errorCount;
    return parsed ? expression : raw;
  }

  private parseExpressionUntilKeyword(keyword: string): Expression {
    const startPos = this.pos;
    const expr = this.parseRawExpressionUntil((token, state) => {
      return (
        state.angleDepth === 0 &&
        state.parenDepth === 0 &&
        state.bracketDepth === 0 &&
        state.braceDepth === 0 &&
        token.type === "keyword" &&
        token.value === keyword
      );
    });

    if (expr.text.length > 0) {
      return expr;
    }

    this.pos = startPos;
    return this.parseExpression();
  }

  private parseIf(): IfStatement {
    const start = this.peek().range.start;
    this.advance(); // if

    const condition = this.parseDelimitedExpression(new Set(["then"]));

    let thenBody: Statement[] = [];
    if (this.match("keyword", "then")) {
      this.advance();
      if (this.match("punctuation", "{")) {
        thenBody = this.parseBody();
      } else {
        const stmt = this.parseStatement();
        if (stmt) {
          thenBody = [stmt];
        }
      }
    }

    let elseBody: Statement[] = [];
    if (this.match("keyword", "else")) {
      this.advance();
      if (this.match("punctuation", "{")) {
        elseBody = this.parseBody();
      } else {
        const stmt = this.parseStatement();
        if (stmt) {
          elseBody = [stmt];
        }
      }
    }

    return {
      type: "IfStatement",
      condition,
      thenBody,
      elseBody,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseInclude(): IncludeStatement {
    const start = this.peek().range.start;
    this.advance(); // include

    let path = "";
    if (this.match("string")) {
      path = this.advance().value;
    }

    return {
      type: "IncludeStatement",
      path,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseAssert(): AssertStatement {
    const start = this.peek().range.start;
    this.advance(); // assert

    const condition = this.parseDelimitedExpression(new Set([","]));

    if (this.match("punctuation", ",")) {
      this.advance();
    }

    const message = this.parseDelimitedExpression(new Set([";"]));

    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "AssertStatement",
      condition,
      message,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseField(): FieldDef {
    const start = this.peek().range.start;

    // Check for 'field' keyword
    let hasFieldKeyword = false;
    if (this.match("keyword", "field")) {
      hasFieldKeyword = true;
      this.advance();
    }

    // Parse type
    let fieldType = "";
    while (
      this.match("keyword") ||
      this.match("identifier") ||
      this.match("punctuation", "<") ||
      this.match("punctuation", ">") ||
      this.match("number")
    ) {
      const token = this.peek();
      // Stop if we hit an identifier that looks like a name (followed by = or ;)
      if (token.type === "identifier") {
        const next = this.peek(1);
        if (next.value === "=" || next.value === ";") {
          break;
        }
      }
      fieldType += this.advance().value;
    }

    const name = this.parseIdentifier();

    let value: Expression | undefined;
    if (this.match("punctuation", "=")) {
      this.advance();
      value = this.parseDelimitedExpression(new Set([";"]));
    }

    if (this.match("punctuation", ";")) {
      this.advance();
    }

    return {
      type: "FieldDef",
      fieldType: fieldType.trim(),
      name,
      value,
      range: { start, end: this.peek().range.start },
    };
  }

  private parseStatement(): Statement | null {
    const token = this.peek();

    if (token.type === "eof") {
      return null;
    }

    if (token.type === "keyword") {
      switch (token.value) {
        case "class":
          return this.parseClass();
        case "def":
          return this.parseDef();
        case "multiclass":
          return this.parseMulticlass();
        case "defm":
          return this.parseDefm();
        case "defset":
          return this.parseDefset();
        case "defvar":
          return this.parseDefvar();
        case "let":
          return this.parseLet();
        case "foreach":
          return this.parseForeach();
        case "if":
          return this.parseIf();
        case "include":
          return this.parseInclude();
        case "assert":
          return this.parseAssert();
        case "field":
        case "bit":
        case "bits":
        case "int":
        case "string":
        case "list":
        case "dag":
        case "code":
          return this.parseField();
      }
    }

    // Try parsing as a field definition (type name = value;)
    if (token.type === "identifier") {
      return this.parseField();
    }

    // Skip unknown tokens
    this.advance();
    return null;
  }

  parse(): ParsedFile {
    const statements: Statement[] = [];
    const includes: IncludeStatement[] = [];

    while (!this.match("eof", "")) {
      const stmt = this.parseStatement();
      if (stmt) {
        statements.push(stmt);
        if (stmt.type === "IncludeStatement") {
          includes.push(stmt);
        }
      }
    }

    return {
      uri: this.uri,
      statements,
      includes,
      errors: this.errors,
    };
  }
}

export function parseTableGen(text: string, uri: string): ParsedFile {
  const lexer = new Lexer(text, uri);
  const tokens = lexer.tokenize();
  const parser = new Parser(tokens, uri);
  return parser.parse();
}
