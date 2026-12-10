import {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  InitializeParams,
  InitializeResult,
  DefinitionParams,
  Location,
  ReferenceParams,
  RenameParams,
  WorkspaceEdit,
  DocumentSymbolParams,
  SymbolInformation,
  SymbolKind as LSPSymbolKind,
  Range as LSPRange,
  Position as LSPPosition,
  PrepareRenameParams,
  HoverParams,
  Hover,
  DidChangeWatchedFilesParams,
  FileChangeType,
  LSPErrorCodes,
  ResponseError,
} from "vscode-languageserver/node";

import { TextDocument } from "vscode-languageserver-textdocument";
import * as fs from "fs";
import * as path from "path";

import { parseTableGen } from "./parser";
import { SymbolTable, SymbolCollector } from "./symbols";
import { IncludeGraph } from "./includeGraph";
import { parseCompileCommands, buildRootFileMap } from "./compileCommands";
import {
  Expression,
  ParsedFile,
  SymbolKind,
  MultiClassDef,
  Statement,
  Symbol,
} from "./types";
import { TypeSystem, TypeCollector } from "./typeSystem";
import {
  computeCompositeDefmSymbols,
  findDefvarInStatements,
  inferTypeFromExpression,
  normalizeCastTypeName,
} from "./resolutionHelpers";
import {
  Declaration,
  ResolverIndex,
  findDefinition,
  findValueDeclaration,
} from "./scopeResolver";
import { filePathToUri, uriToFilePath } from "./pathUtils";
import {
  buildInitializeResult,
  parseErrorsToDiagnostics,
  shouldIncludeDocumentSymbol,
} from "./lspHelpers";
import {
  ReferenceFinder,
  ReferenceHost,
  Target,
  invalidName,
  isDeclaration,
  renameEdits,
  renameError,
} from "./references";

// Create connection and document manager
const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

// Global state
const symbolTable = new SymbolTable();
const typeSystem = new TypeSystem();
const includeGraph = new IncludeGraph();
const parsedFiles = new Map<string, ParsedFile>();
const indexedFiles = new Set<string>(); // Track which files have been indexed
const fileMulticlassNodes = new Map<string, MultiClassDef[]>();
const multiclassIndex = new Map<string, MultiClassDef[]>();

const DOCUMENT_PARSE_DEBOUNCE_MS = 150;
const INDEX_BATCH_SIZE = 25;
const SLOW_PARSE_LOG_MS = 25;

type PendingDocumentParse = {
  timer: NodeJS.Timeout;
  document: TextDocument;
};

const pendingDocumentParses = new Map<string, PendingDocumentParse>();
// Open document URI -> version whose text is currently indexed
const indexedDocumentVersions = new Map<string, number>();

// Workspace state
let workspaceFolders: string[] = [];
let compileCommandsPath: string = "";

// Track initialization state
let isGraphBuilt = false;
let isBuildingGraph = false;

// Helper functions for status and logging
function sendStatus(message: string, type: "progress" | "ready" | "error") {
  try {
    connection.sendNotification("tablegen/status", { message, type });
  } catch {
    // Ignore
  }
}

function sendLog(message: string) {
  const now = new Date();
  const timestamp = now.toISOString().replace("T", " ").slice(0, 23);
  connection.console.log(`[${timestamp}] ${message}`);
}

function formatElapsed(startTime: number): string {
  return `${Date.now() - startTime}ms`;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  workspaceFolders =
    params.workspaceFolders?.map((f) => uriToFilePath(f.uri)) || [];

  sendLog("TableGen Language Server initializing...");
  sendLog(`Workspace folders: ${workspaceFolders.join(", ")}`);

  return buildInitializeResult();
});

connection.onInitialized(async () => {
  sendLog("Server initialized, waiting for configuration...");
  // Request configuration from client
  try {
    const config = await connection.workspace.getConfiguration("tablegen");
    compileCommandsPath = config?.compileCommandsPath || "";
    sendLog(`Configuration: compileCommandsPath = "${compileCommandsPath}"`);
  } catch {
    sendLog("Could not get configuration, using defaults");
  }
  await buildIncludeGraph();
});

// Handle configuration changes
connection.onDidChangeConfiguration(async (change) => {
  const config = change.settings?.tablegen;
  if (config) {
    const newCompilePath = config.compileCommandsPath || "";
    if (newCompilePath !== compileCommandsPath) {
      compileCommandsPath = newCompilePath;
      sendLog(
        `Configuration changed: compileCommandsPath = "${compileCommandsPath}"`,
      );
      await forceReindex();
    }
  }
});

/**
 * Resolve VSCode-style variables in a path:
 * - ${env:VAR_NAME} -> environment variable
 * - ${workspaceFolder} -> first workspace folder
 */
function resolveVariables(inputPath: string): string {
  let resolved = inputPath;

  // Resolve ${env:VAR_NAME}
  resolved = resolved.replace(/\$\{env:([^}]+)\}/g, (_, varName) => {
    return process.env[varName] || "";
  });

  // Resolve ${workspaceFolder}
  if (workspaceFolders.length > 0) {
    resolved = resolved.replace(/\$\{workspaceFolder\}/g, workspaceFolders[0]);
  }

  return resolved;
}

function getCompileCommandsFullPath(): string {
  // First resolve any variables in the configured path
  const resolvedPath = resolveVariables(compileCommandsPath);

  if (resolvedPath && path.isAbsolute(resolvedPath)) {
    return resolvedPath;
  }

  // Use relative path from first workspace folder, or default name
  const fileName = resolvedPath || "tablegen_compile_commands.yml";
  if (workspaceFolders.length > 0) {
    return path.join(workspaceFolders[0], fileName);
  }

  return fileName;
}

/**
 * Build the include graph from compile commands.
 * This is fast - only parses include statements, not full files.
 */
async function buildIncludeGraph(): Promise<void> {
  if (isBuildingGraph) {
    return;
  }

  isBuildingGraph = true;
  isGraphBuilt = false;

  try {
    const ccPath = getCompileCommandsFullPath();
    sendLog(`Looking for compile commands at: ${ccPath}`);

    if (!fs.existsSync(ccPath)) {
      sendLog(
        "Compile commands file not found. Symbol resolution will not work.",
      );
      sendLog(
        "Please set tablegen.compileCommandsPath or create tablegen_compile_commands.yml",
      );
      sendStatus("No compile commands", "error");
      isGraphBuilt = true;
      return;
    }

    sendLog("Parsing compile commands...");
    sendStatus("Building include graph...", "progress");

    const compileCommandsStart = Date.now();
    const commands = parseCompileCommands(ccPath);
    sendLog(
      `Found ${commands.length} compilation units in ${formatElapsed(compileCommandsStart)}`,
    );

    if (commands.length === 0) {
      sendLog("No compilation units found in compile commands file");
      sendStatus("No compilation units", "error");
      isGraphBuilt = true;
      return;
    }

    // Build root file map
    const rootFileMap = buildRootFileMap(commands);

    // Build include graph (fast - only regex parsing for includes)
    const startTime = Date.now();
    includeGraph.setProgressCallback((msg) => sendLog(msg));
    includeGraph.initialize(rootFileMap);

    sendLog(`Include graph initialized in ${formatElapsed(startTime)}`);
    sendStatus("TableGen ready", "ready");

    isGraphBuilt = true;
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : String(e);
    sendLog(`Error building include graph: ${errorMsg}`);
    sendStatus("Graph build failed", "error");
  } finally {
    isBuildingGraph = false;
  }
}

// Indexing runs one at a time: files count as indexed before the composite
// defm symbols of their batch are registered.
let indexingQueue: Promise<unknown> = Promise.resolve();

/**
 * Ensure all files visible from a given file are indexed.
 * This is called lazily when we need to look up symbols.
 */
function ensureFilesIndexed(filePath: string): Promise<boolean> {
  const indexed = indexingQueue.then(() => indexVisibleFiles(filePath));
  indexingQueue = indexed.catch(() => undefined);
  return indexed;
}

async function indexVisibleFiles(filePath: string): Promise<boolean> {
  // Wait for graph to be built
  while (isBuildingGraph) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  if (!isGraphBuilt || !includeGraph.hasRootFiles()) {
    return false;
  }

  const normalizedPath = path.normalize(filePath);

  // Get visible files for this file
  const visibleFiles = includeGraph.getVisibleFiles(normalizedPath);
  if (visibleFiles.length === 0) {
    return false;
  }

  // Find files that need to be indexed
  const toIndex: string[] = [];
  for (const file of visibleFiles) {
    if (!indexedFiles.has(file)) {
      toIndex.push(file);
    }
  }

  if (toIndex.length === 0) {
    // All files already indexed
    return true;
  }

  sendLog(
    `Lazy indexing: ${toIndex.length} files for ${path.basename(filePath)}`,
  );
  sendStatus(`Indexing: ${toIndex.length} files...`, "progress");

  const startTime = Date.now();
  let indexed = 0;
  let errors = 0;
  let filesSinceYield = 0;

  for (const file of toIndex) {
    try {
      const uri = filePathToUri(file);
      parseAndIndexFile(uri);
      indexedFiles.add(file);
      indexed++;
    } catch (e) {
      errors++;
      sendLog(
        `Error indexing ${path.basename(file)}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    filesSinceYield++;
    if (filesSinceYield >= INDEX_BATCH_SIZE) {
      filesSinceYield = 0;
      await yieldToEventLoop();
    }
  }

  if (filesSinceYield > 0) {
    await yieldToEventLoop();
  }

  // Second pass: register composite defm symbols now that all multiclass
  // definitions are available in parsedFiles
  for (const file of toIndex) {
    const uri = filePathToUri(file);
    const parsed = parsedFiles.get(uri);
    if (parsed) {
      registerCompositeDefmSymbols(parsed, uri);
    }
  }

  sendLog(
    `Indexed ${indexed} files (${errors} errors) in ${formatElapsed(startTime)}`,
  );
  sendStatus("TableGen ready", "ready");

  return true;
}

/**
 * Parse and index a single file
 */
function parseAndIndexFile(uri: string): ParsedFile | undefined {
  let content: string;
  try {
    const openDocument = documents.get(uri);
    if (openDocument) {
      content = openDocument.getText();
      indexedDocumentVersions.set(uri, openDocument.version);
    } else {
      const filePath = uriToFilePath(uri);
      content = fs.readFileSync(filePath, "utf-8");
    }
  } catch {
    return undefined;
  }

  return parseAndIndexText(uri, content);
}

function parseAndIndexText(
  uri: string,
  content: string,
  options: { registerCompositeSymbols?: boolean } = {},
): ParsedFile {
  const startTime = Date.now();
  const parsed = parseTableGen(content, uri);
  parsedFiles.set(uri, parsed);
  updateMulticlassIndex(uri, parsed);
  publishDiagnostics(uri, parsed);

  // Collect symbols
  symbolTable.clearFile(uri);
  const symbolCollector = new SymbolCollector(symbolTable, uri);
  symbolCollector.collect(parsed);

  // Collect type information
  typeSystem.clearFile(uri);
  const typeCollector = new TypeCollector(typeSystem, uri);
  typeCollector.collect(parsed);

  if (options.registerCompositeSymbols) {
    registerCompositeDefmSymbols(parsed, uri);
  }

  const elapsedMs = Date.now() - startTime;
  if (elapsedMs >= SLOW_PARSE_LOG_MS) {
    sendLog(`Parsed and indexed ${path.basename(uri)} in ${elapsedMs}ms`);
  }

  return parsed;
}

function publishDiagnostics(uri: string, parsed: ParsedFile): void {
  if (!documents.get(uri)) {
    return;
  }
  connection.sendDiagnostics({
    uri,
    diagnostics: parseErrorsToDiagnostics(parsed.errors),
  });
}

/**
 * Update the multiclass lookup for one parsed file.
 */
function updateMulticlassIndex(uri: string, parsed: ParsedFile): void {
  const previousNodes = fileMulticlassNodes.get(uri) || [];
  for (const node of previousNodes) {
    const nodesByName = multiclassIndex.get(node.name.name);
    if (!nodesByName) {
      continue;
    }
    const idx = nodesByName.indexOf(node);
    if (idx >= 0) {
      nodesByName.splice(idx, 1);
    }
    if (nodesByName.length === 0) {
      multiclassIndex.delete(node.name.name);
    }
  }

  const nextNodes: MultiClassDef[] = [];
  const collect = (statements: Statement[]) => {
    for (const stmt of statements) {
      if (stmt.type === "MultiClassDef") {
        nextNodes.push(stmt);
        if (!multiclassIndex.has(stmt.name.name)) {
          multiclassIndex.set(stmt.name.name, []);
        }
        multiclassIndex.get(stmt.name.name)!.push(stmt);
      } else if (stmt.type === "LetStatement") {
        collect(stmt.body);
      } else if (stmt.type === "IfStatement") {
        collect(stmt.thenBody);
        collect(stmt.elseBody);
      }
    }
  };
  collect(parsed.statements);

  if (nextNodes.length > 0) {
    fileMulticlassNodes.set(uri, nextNodes);
  } else {
    fileMulticlassNodes.delete(uri);
  }
}

/**
 * Find a MultiClassDef node by name.
 */
function findMulticlassNode(name: string): MultiClassDef | undefined {
  return multiclassIndex.get(name)?.[0];
}

/**
 * Register composite defm symbols for a parsed file.
 * For each named defm that references a multiclass, register
 * defm_name + def_suffix as a global symbol pointing to the defm.
 */
function registerCompositeDefmSymbols(parsed: ParsedFile, uri: string): void {
  const symbols = computeCompositeDefmSymbols(
    parsed.statements,
    uri,
    findMulticlassNode,
  );
  for (const symbol of symbols) {
    symbolTable.addSymbol(symbol);
  }
}

async function ensureGraphBuilt(): Promise<void> {
  if (!isGraphBuilt && !isBuildingGraph) {
    await buildIncludeGraph();
  }

  while (isBuildingGraph) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function forceReindex(): Promise<void> {
  sendLog("Force reindex requested...");
  flushPendingDocumentParses();

  // Clear all in-memory state
  symbolTable.clear();
  typeSystem.clear();
  parsedFiles.clear();
  indexedFiles.clear();
  indexedDocumentVersions.clear();
  fileMulticlassNodes.clear();
  multiclassIndex.clear();
  includeGraph.clear();

  // Reset state
  isGraphBuilt = false;
  isBuildingGraph = false;

  // Rebuild the include graph (files will be indexed lazily)
  await buildIncludeGraph();
}

// Handle reindex request from client
connection.onRequest("tablegen/reindex", async () => {
  await forceReindex();
  return { success: true };
});

function clearIndexedFile(uri: string): void {
  indexedDocumentVersions.delete(uri);
  symbolTable.clearFile(uri);
  typeSystem.clearFile(uri);
  parsedFiles.delete(uri);
  updateMulticlassIndex(uri, {
    uri,
    statements: [],
    includes: [],
    errors: [],
  });
  indexedFiles.delete(path.normalize(uriToFilePath(uri)));
}

connection.onDidChangeWatchedFiles((params: DidChangeWatchedFilesParams) => {
  let shouldRebuildGraph = false;

  for (const change of params.changes) {
    const filePath = path.normalize(uriToFilePath(change.uri));
    includeGraph.clearFileContentOverride(filePath);
    includeGraph.invalidateFile(filePath);
    clearIndexedFile(change.uri);

    if (
      change.type === FileChangeType.Changed ||
      change.type === FileChangeType.Created ||
      change.type === FileChangeType.Deleted
    ) {
      shouldRebuildGraph = true;
    }
  }

  if (shouldRebuildGraph) {
    includeGraph.rebuild();
  }
});

function parseAndIndexDocument(
  document: TextDocument,
  options: { registerCompositeSymbols?: boolean } = {},
): ParsedFile {
  const parsed = parseAndIndexText(document.uri, document.getText(), options);
  indexedDocumentVersions.set(document.uri, document.version);
  const filePath = path.normalize(uriToFilePath(document.uri));
  indexedFiles.add(filePath);

  if (includeGraph.updateFileContent(filePath, document.getText())) {
    includeGraph.rebuild();
  }

  return parsed;
}

function scheduleDocumentParse(document: TextDocument): void {
  const existing = pendingDocumentParses.get(document.uri);
  if (existing) {
    clearTimeout(existing.timer);
  }

  const timer = setTimeout(() => {
    pendingDocumentParses.delete(document.uri);
    if (indexedDocumentVersions.get(document.uri) !== document.version) {
      parseAndIndexDocument(document, { registerCompositeSymbols: true });
    }
  }, DOCUMENT_PARSE_DEBOUNCE_MS);

  pendingDocumentParses.set(document.uri, { timer, document });
}

function flushPendingDocumentParse(uri: string): void {
  const pending = pendingDocumentParses.get(uri);
  if (!pending) {
    return;
  }

  clearTimeout(pending.timer);
  pendingDocumentParses.delete(uri);
  if (indexedDocumentVersions.get(uri) !== pending.document.version) {
    parseAndIndexDocument(pending.document, { registerCompositeSymbols: true });
  }
}

function flushPendingDocumentParses(): void {
  for (const uri of Array.from(pendingDocumentParses.keys())) {
    flushPendingDocumentParse(uri);
  }
}

// Document change handlers
documents.onDidOpen(async (event) => {
  const filePath = path.normalize(uriToFilePath(event.document.uri));
  if (includeGraph.updateFileContent(filePath, event.document.getText())) {
    includeGraph.rebuild();
  }
  // Re-index the open file: it may have been indexed from disk before.
  indexedFiles.delete(filePath);
  await ensureFilesIndexed(filePath);
});

documents.onDidChangeContent((event) => {
  scheduleDocumentParse(event.document);
});

documents.onDidClose((event) => {
  flushPendingDocumentParse(event.document.uri);
  indexedDocumentVersions.delete(event.document.uri);
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
  // Keep parsed data for cross-file references
});

// Go to Definition
connection.onDefinition(
  async (params: DefinitionParams): Promise<Location | null> => {
    await ensureGraphBuilt();
    flushPendingDocumentParses();

    const uri = params.textDocument.uri;
    const filePath = uriToFilePath(uri);

    // Check if we have compile commands
    if (!includeGraph.hasRootFiles()) {
      sendLog("No compile commands loaded, cannot resolve definitions");
      return null;
    }

    // Find the root file for this file
    const rootFile = includeGraph.findRootFile(filePath);
    if (!rootFile) {
      sendLog(`File not in any compilation unit: ${path.basename(filePath)}`);
      return null;
    }

    // Ensure all visible files are indexed
    const indexed = await ensureFilesIndexed(filePath);
    if (!indexed) {
      sendLog(`Could not index files for: ${path.basename(filePath)}`);
      return null;
    }

    // Get all files visible from this file
    const visibleFiles = includeGraph.getVisibleFiles(filePath);
    if (visibleFiles.length === 0) {
      sendLog(`No visible files for: ${path.basename(filePath)}`);
      return null;
    }

    const doc = documents.get(uri);
    const parsed = parsedFiles.get(uri);
    if (!doc || !parsed) return null;

    const word = getWordAtPosition(doc, params.position);
    if (!word) return null;

    const index = createResolverIndex(getVisibleUris(visibleFiles));
    const location = definitionAt(
      { document: doc, parsed, index },
      params.position,
      word,
    );
    if (!location) {
      sendLog(`Definition not found for '${word}'`);
      return null;
    }
    sendLog(
      `'${word}' resolved to ${path.basename(location.uri)}:${location.range.start.line + 1}`,
    );
    return location;
  },
);

/** What resolving a name in one file needs. */
interface FileContext {
  document: TextDocument;
  parsed: ParsedFile;
  index: ResolverIndex;
}

/** Where go-to-definition on `word` at `position` lands. */
function definitionAt(
  context: FileContext,
  position: LSPPosition,
  word: string,
): Location | null {
  const { document, parsed, index } = context;
  if (isFieldAccessContext(document, position)) {
    return resolveFieldAccessDefinition(document, position, parsed, index);
  }
  return findDefinition(parsed, position, word, index)?.location ?? null;
}

/** The context of an indexed file, with the text it was parsed from. */
function loadFileContext(uri: string): FileContext | undefined {
  const parsed = parsedFiles.get(uri);
  if (!parsed) {
    return undefined;
  }
  let document = documents.get(uri);
  if (!document) {
    try {
      const text = fs.readFileSync(uriToFilePath(uri), "utf-8");
      document = TextDocument.create(uri, "tablegen", 0, text);
    } catch {
      return undefined;
    }
  }
  const visibleFiles = includeGraph.getVisibleFiles(
    path.normalize(uriToFilePath(uri)),
  );
  return {
    document,
    parsed,
    index: createResolverIndex(getVisibleUris(visibleFiles)),
  };
}

/** The index as find-references sees it during one request. */
function createReferenceHost(): ReferenceHost {
  const contexts = new Map<string, FileContext | undefined>();
  const contextOf = (uri: string) => {
    if (!contexts.has(uri)) {
      contexts.set(uri, loadFileContext(uri));
    }
    return contexts.get(uri);
  };
  const visibleUrisOf = (uri: string) =>
    getVisibleUris(
      includeGraph.getVisibleFiles(path.normalize(uriToFilePath(uri))),
    );

  return {
    document: (uri) => contextOf(uri)?.document,
    definition: (uri, position, name) => {
      const context = contextOf(uri);
      return (context && definitionAt(context, position, name)) ?? undefined;
    },
    declaration: (location, name) => {
      const context = contextOf(location.uri);
      return (
        context &&
        findDefinition(
          context.parsed,
          location.range.start,
          name,
          context.index,
        )
      );
    },
    classDefinition: (name, location) => {
      const visible = visibleUrisOf(location.uri);
      return symbolTable.findFirstDefinition(
        name,
        (s) =>
          s.kind === "class" &&
          (visible.has(s.location.uri) ||
            visibleUrisOf(s.location.uri).has(location.uri)),
      )?.location;
    },
    generatedNames: (location) =>
      symbolTable
        .getAllSymbolsInFile(location.uri)
        .filter(
          (s) =>
            s.isSynthetic &&
            !isBefore(s.location.range.start, location.range.start) &&
            !isBefore(location.range.start, s.location.range.start) &&
            !isBefore(s.location.range.end, location.range.end) &&
            !isBefore(location.range.end, s.location.range.end),
        )
        .map((s) => s.name),
    pastedNameAt: (uri, position) =>
      symbolTable
        .getAllSymbolsInFile(uri)
        .find(
          (s) =>
            s.isSynthetic &&
            !isBefore(position, s.location.range.start) &&
            !isBefore(s.location.range.end, position),
        )?.location,
    filesSeeing: (uri) => {
      const files: string[] = [];
      for (const file of indexedFiles) {
        const fileUri = filePathToUri(file);
        if (
          fileUri === uri ||
          getVisibleUris(includeGraph.getVisibleFiles(file)).has(uri)
        ) {
          files.push(fileUri);
        }
      }
      return files;
    },
  };
}

function isBefore(a: LSPPosition, b: LSPPosition): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

/**
 * The declaration the identifier at `position` names, after indexing the
 * whole translation unit so that every file that can name it is searched.
 */
async function findReferenceTarget(
  uri: string,
  position: LSPPosition,
): Promise<{ finder: ReferenceFinder; target: Target } | undefined> {
  await ensureGraphBuilt();
  flushPendingDocumentParses();
  const filePath = path.normalize(uriToFilePath(uri));
  const rootFile = includeGraph.hasRootFiles()
    ? includeGraph.findRootFile(filePath)
    : undefined;
  if (
    !rootFile ||
    !(await ensureFilesIndexed(rootFile)) ||
    !(await ensureFilesIndexed(filePath))
  ) {
    return undefined;
  }
  // Indexing yields to the event loop, which may have queued edits.
  flushPendingDocumentParses();

  const finder = new ReferenceFinder(createReferenceHost());
  const target = finder.target(uri, position);
  return target && { finder, target };
}

connection.onReferences(
  async (params: ReferenceParams): Promise<Location[] | null> => {
    const startTime = Date.now();
    const found = await findReferenceTarget(
      params.textDocument.uri,
      params.position,
    );
    if (!found) {
      return null;
    }
    const { finder, target } = found;
    const references = finder
      .references(target)
      .filter(
        (r) => params.context.includeDeclaration || !isDeclaration(r, target),
      );
    sendLog(
      `${references.length} references to '${target.origin.name}' in ${formatElapsed(startTime)}`,
    );
    return references.map((r) => Location.create(r.uri, r.range));
  },
);

// Visible files -> their URIs. The include graph returns the same array until
// it is rebuilt.
const visibleUriSets = new WeakMap<string[], Set<string>>();

function getVisibleUris(visibleFiles: string[]): Set<string> {
  let uris = visibleUriSets.get(visibleFiles);
  if (!uris) {
    uris = new Set(visibleFiles.map((f) => filePathToUri(f)));
    visibleUriSets.set(visibleFiles, uris);
  }
  return uris;
}

/**
 * Defs, defm-generated records, defsets and top-level defvars. A defm's own
 * name is a record only if its multiclass defines NAME, which usually makes
 * it a generated name.
 */
function isGlobalValue(symbol: Symbol): boolean {
  switch (symbol.kind) {
    case "def":
    case "defset":
      return !symbol.inMulticlass;
    case "defvar":
      return symbol.scope === undefined;
    default:
      return false;
  }
}

function createResolverIndex(visibleUris: Set<string>): ResolverIndex {
  const findVisible = (name: string, predicate: (s: Symbol) => boolean) =>
    symbolTable.findFirstDefinition(
      name,
      (s) => visibleUris.has(s.location.uri) && predicate(s),
    );

  return {
    findClass: (name) => findVisible(name, (s) => s.kind === "class")?.location,
    findMulticlass: (name) => {
      const symbol = findVisible(name, (s) => s.kind === "multiclass");
      const node = symbol
        ? fileMulticlassNodes
            .get(symbol.location.uri)
            ?.find((n) => n.name.name === name)
        : undefined;
      return symbol && node ? { location: symbol.location, node } : undefined;
    },
    findField: (className, fieldName) => {
      const field = typeSystem.findFieldDefinition(className, fieldName);
      if (!field || !visibleUris.has(field.location.uri)) {
        return undefined;
      }
      return {
        location: field.location,
        className: field.type.kind === "class" ? field.type.name : undefined,
      };
    },
    findGlobal: (name) => {
      const symbol =
        findVisible(name, isGlobalValue) ??
        // The multiclass may define NAME with a suffix we can't evaluate,
        // such as a template argument that is "".
        findVisible(name, (s) => s.kind === "defm" && !s.inMulticlass);
      return symbol && { location: symbol.location, symbolKind: symbol.kind };
    },
  };
}

// Hover - placeholder for future type information display
connection.onHover(async (_params: HoverParams): Promise<Hover | null> => {
  // TODO: Implement hover with type information
  return null;
});

const IDENTIFIER_CHAR = /[a-zA-Z0-9_]/;

/**
 * Resolve the field of a field access to its declaration. The object can be
 * a name (`x.f`), a chain (`x.y.f`), `Class<...>.f` or `!cast<Class>(...).f`.
 */
function resolveFieldAccessDefinition(
  doc: TextDocument,
  position: LSPPosition,
  parsed: ParsedFile | undefined,
  index: ResolverIndex,
): Location | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);

  let fieldStart = offset;
  while (fieldStart > 0 && IDENTIFIER_CHAR.test(text[fieldStart - 1])) {
    fieldStart--;
  }
  let fieldEnd = offset;
  while (fieldEnd < text.length && IDENTIFIER_CHAR.test(text[fieldEnd])) {
    fieldEnd++;
  }
  const fieldName = text.substring(fieldStart, fieldEnd);
  const dot = skipWhitespaceBackward(text, fieldStart) - 1;
  if (!fieldName || text[dot] !== ".") {
    return null;
  }

  const owner = ownerClassBefore(text, dot, doc, parsed, index, 0);
  if (!owner) {
    sendLog(`Field access: could not resolve the object of '${fieldName}'`);
    return null;
  }
  const field = index.findField(owner, fieldName);
  if (!field) {
    sendLog(`Field access: field '${fieldName}' not found in '${owner}'`);
    return null;
  }
  return field.location;
}

function skipWhitespaceBackward(text: string, end: number): number {
  while (end > 0 && /\s/.test(text[end - 1])) {
    end--;
  }
  return end;
}

function identifierStart(text: string, end: number): number {
  let start = end;
  while (start > 0 && IDENTIFIER_CHAR.test(text[start - 1])) {
    start--;
  }
  return start;
}

/** Offset of the `<` or `(` matching the bracket at `close`, or -1. */
function matchingOpenBracket(text: string, close: number): number {
  const closing = text[close];
  const opening = closing === ">" ? "<" : "(";
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (text[i] === closing) {
      depth++;
    } else if (text[i] === opening && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * The class or record whose fields the expression ending before the `.` at
 * offset `dot` has.
 */
function ownerClassBefore(
  text: string,
  dot: number,
  doc: TextDocument,
  parsed: ParsedFile | undefined,
  index: ResolverIndex,
  depth: number,
): string | undefined {
  const end = skipWhitespaceBackward(text, dot);
  if (end === 0 || depth > 8) {
    return undefined;
  }
  const isClass = (name: string | undefined) =>
    name !== undefined && typeSystem.getClass(name) !== undefined;

  if (text[end - 1] === ">") {
    // Class<...>.field
    const open = matchingOpenBracket(text, end - 1);
    if (open < 0) {
      return undefined;
    }
    const nameEnd = skipWhitespaceBackward(text, open);
    const name = text.slice(identifierStart(text, nameEnd), nameEnd);
    return isClass(name) ? name : undefined;
  }

  if (text[end - 1] === ")") {
    // !cast<Class>(...).field
    const open = matchingOpenBracket(text, end - 1);
    const typeEnd = open < 0 ? 0 : skipWhitespaceBackward(text, open);
    if (text[typeEnd - 1] !== ">") {
      return undefined;
    }
    const typeOpen = matchingOpenBracket(text, typeEnd - 1);
    const castEnd = typeOpen < 0 ? 0 : skipWhitespaceBackward(text, typeOpen);
    if (text.slice(castEnd - 5, castEnd) !== "!cast") {
      return undefined;
    }
    const name = normalizeCastTypeName(text.slice(typeOpen + 1, typeEnd - 1));
    return isClass(name) ? name : undefined;
  }

  const start = identifierStart(text, end);
  const name = text.slice(start, end);
  if (!name || /^[0-9]/.test(name)) {
    return undefined;
  }

  const beforeName = skipWhitespaceBackward(text, start);
  if (text[beforeName - 1] === ".") {
    // owner.name.field
    const owner = ownerClassBefore(
      text,
      beforeName - 1,
      doc,
      parsed,
      index,
      depth + 1,
    );
    return owner ? index.findField(owner, name)?.className : undefined;
  }

  const declaration = parsed
    ? findValueDeclaration(parsed, doc.positionAt(start), name, index)
    : undefined;
  if (!declaration) {
    return isClass(name) ? name : undefined;
  }
  return classOfDeclaration(name, declaration);
}

/** The class or record whose fields the value `name` has. */
function classOfDeclaration(
  name: string,
  declaration: Declaration,
): string | undefined {
  switch (declaration.kind) {
    case "field":
    case "templateArg":
      return declaration.className;
    case "defvar":
      return classOfExpression(declaration.value);
    case "global": {
      if (declaration.symbolKind === "defset") {
        return undefined;
      }
      if (declaration.symbolKind !== "defvar") {
        // A record has its own fields and those of its classes.
        return name;
      }
      const parsed = parsedFiles.get(declaration.location.uri);
      const defvar = parsed
        ? findDefvarInStatements(
            parsed.statements,
            name,
            declaration.location.range,
          )
        : undefined;
      return defvar ? classOfExpression(defvar.value) : undefined;
    }
    default:
      return undefined;
  }
}

/** The class of `Class<...>` and `!cast<Class>(...)` values. */
function classOfExpression(expression: Expression): string | undefined {
  const hasClass = (name: string) => typeSystem.getClass(name) !== undefined;
  if (expression.type === "ClassRef") {
    return hasClass(expression.name.name) ? expression.name.name : undefined;
  }
  return inferTypeFromExpression(expression, hasClass)?.name;
}

function renameFailure(message: string): ResponseError<void> {
  return new ResponseError(LSPErrorCodes.RequestFailed, message);
}

connection.onPrepareRename(
  async (
    params: PrepareRenameParams,
  ): Promise<{ range: LSPRange; placeholder: string } | null> => {
    const found = await findReferenceTarget(
      params.textDocument.uri,
      params.position,
    );
    if (!found) {
      return null;
    }
    const error = renameError(found.target);
    if (error) {
      throw renameFailure(error);
    }
    return {
      range: found.target.origin.range,
      placeholder: found.target.origin.name,
    };
  },
);

connection.onRenameRequest(
  async (params: RenameParams): Promise<WorkspaceEdit | null> => {
    const startTime = Date.now();
    const invalid = invalidName(params.newName);
    if (invalid) {
      throw renameFailure(invalid);
    }
    const found = await findReferenceTarget(
      params.textDocument.uri,
      params.position,
    );
    if (!found) {
      return null;
    }
    const { finder, target } = found;
    const error = renameError(target);
    if (error) {
      throw renameFailure(error);
    }
    const result = renameEdits(
      target,
      finder.references(target),
      params.newName,
    );
    if ("error" in result) {
      throw renameFailure(result.error);
    }
    sendLog(
      `Renamed '${target.name}' in ${Object.keys(result.changes).length} files in ${formatElapsed(startTime)}`,
    );
    return { changes: result.changes };
  },
);

// Document Symbols (outline)
connection.onDocumentSymbol(
  async (params: DocumentSymbolParams): Promise<SymbolInformation[]> => {
    await ensureGraphBuilt();
    flushPendingDocumentParses();

    const uri = params.textDocument.uri;
    const filePath = uriToFilePath(uri);

    // Ensure this file is indexed
    await ensureFilesIndexed(filePath);

    const symbols = symbolTable.getAllSymbolsInFile(uri);

    return symbols.filter(shouldIncludeDocumentSymbol).map((s) => ({
      name: s.name,
      kind: symbolKindToLSP(s.kind),
      location: {
        uri: s.location.uri,
        range: s.location.range,
      },
    }));
  },
);

function symbolKindToLSP(kind: SymbolKind): LSPSymbolKind {
  switch (kind) {
    case "class":
      return LSPSymbolKind.Class;
    case "def":
      return LSPSymbolKind.Constant;
    case "defm":
      return LSPSymbolKind.Constant;
    case "multiclass":
      return LSPSymbolKind.Class;
    case "defset":
      return LSPSymbolKind.Variable;
    case "defvar":
      return LSPSymbolKind.Variable;
    case "field":
      return LSPSymbolKind.Field;
    case "templateArg":
      return LSPSymbolKind.TypeParameter;
    case "foreachVar":
      return LSPSymbolKind.Variable;
    default:
      return LSPSymbolKind.Variable;
  }
}

function getWordAtPosition(
  doc: TextDocument,
  position: LSPPosition,
): string | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);

  let start = offset;
  let end = offset;

  while (start > 0 && /[a-zA-Z0-9_]/.test(text[start - 1])) {
    start--;
  }

  while (end < text.length && /[a-zA-Z0-9_]/.test(text[end])) {
    end++;
  }

  if (start === end) {
    return null;
  }

  return text.substring(start, end);
}

function isFieldAccessContext(
  doc: TextDocument,
  position: LSPPosition,
): boolean {
  const text = doc.getText();
  const offset = doc.offsetAt(position);

  let start = offset;
  while (start > 0 && /[a-zA-Z0-9_]/.test(text[start - 1])) {
    start--;
  }

  if (start > 0 && text[start - 1] === ".") {
    return true;
  }

  return false;
}

// Listen
documents.listen(connection);
connection.listen();
