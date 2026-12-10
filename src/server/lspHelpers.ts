import {
  Diagnostic,
  DiagnosticSeverity,
  InitializeResult,
  TextDocumentSyncKind,
} from "vscode-languageserver/node";

import { ParseError, Symbol } from "./types";

export function buildInitializeResult(): InitializeResult {
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      definitionProvider: true,
      referencesProvider: true,
      renameProvider: {
        prepareProvider: true,
      },
      documentSymbolProvider: true,
      hoverProvider: false,
    },
  };
}

export function parseErrorsToDiagnostics(errors: ParseError[]): Diagnostic[] {
  return errors.map((error) => ({
    severity: DiagnosticSeverity.Error,
    range: error.range,
    message: error.message,
    source: "tablegen",
  }));
}

export function shouldIncludeDocumentSymbol(symbol: Symbol): boolean {
  if (symbol.scope || !symbol.name || symbol.isSynthetic) {
    return false;
  }

  return (
    symbol.kind === "class" ||
    symbol.kind === "def" ||
    symbol.kind === "defm" ||
    symbol.kind === "multiclass" ||
    symbol.kind === "defset" ||
    symbol.kind === "defvar"
  );
}
