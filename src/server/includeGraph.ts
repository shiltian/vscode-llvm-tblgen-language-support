import * as fs from "fs";
import * as path from "path";

export type ProgressCallback = (message: string) => void;

/**
 * Manages the include graph for TableGen files.
 * Builds relationships between files based on include statements.
 */
export class IncludeGraph {
  // Root file -> include paths from compile commands
  private rootFiles: Map<string, string[]> = new Map();

  // File -> files it directly includes (in order)
  private forwardIncludes: Map<string, string[]> = new Map();

  // File -> files that directly include it
  private reverseIncludes: Map<string, string[]> = new Map();

  // File -> its root file (cached)
  private fileToRoot: Map<string, string> = new Map();

  // File -> all files visible from it (in include order, cached)
  private visibleFilesCache: Map<string, string[]> = new Map();

  // File -> raw include names. Shared includes are visited by many roots.
  private includeNamesCache: Map<string, string[]> = new Map();

  // Include lookup cache keyed by include name, including directory, and include paths.
  private includeResolutionCache: Map<string, string | undefined> = new Map();
  private includePathsKeys: WeakMap<string[], string> = new WeakMap();
  private fileContentOverrides: Map<string, string> = new Map();

  private includeNameCacheHits = 0;
  private includeNameCacheMisses = 0;
  private includeResolutionCacheHits = 0;
  private includeResolutionCacheMisses = 0;

  private progressCallback?: ProgressCallback;

  setProgressCallback(callback: ProgressCallback): void {
    this.progressCallback = callback;
  }

  private log(message: string): void {
    this.progressCallback?.(message);
  }

  /**
   * Initialize the include graph from compile commands
   */
  initialize(
    rootFileMap: Map<string, string[]>,
    options: { keepFileCaches?: boolean } = {},
  ): void {
    this.rootFiles = new Map(rootFileMap);
    this.forwardIncludes.clear();
    this.reverseIncludes.clear();
    this.fileToRoot.clear();
    this.visibleFilesCache.clear();
    if (!options.keepFileCaches) {
      this.includeNamesCache.clear();
      this.includeResolutionCache.clear();
    }
    this.includeNameCacheHits = 0;
    this.includeNameCacheMisses = 0;
    this.includeResolutionCacheHits = 0;
    this.includeResolutionCacheMisses = 0;

    const startTime = Date.now();
    this.log(`Building include graph for ${this.rootFiles.size} root files...`);

    // For each root file, recursively parse includes
    let processedCount = 0;
    for (const [rootFile, includePaths] of this.rootFiles) {
      this.log(`Processing root: ${path.basename(rootFile)}`);
      this.buildIncludeTree(rootFile, includePaths, new Set());
      processedCount++;
    }

    this.log(
      `Include graph built: ${this.forwardIncludes.size} files processed in ${Date.now() - startTime}ms ` +
        `(include cache hits/misses: ${this.includeNameCacheHits}/${this.includeNameCacheMisses}, ` +
        `resolution hits/misses: ${this.includeResolutionCacheHits}/${this.includeResolutionCacheMisses})`,
    );
  }

  /**
   * Rebuild the graph structure. Per-file include names and include
   * resolutions stay cached; stale entries are dropped by invalidateFile.
   */
  rebuild(): void {
    this.initialize(this.rootFiles, { keepFileCaches: true });
  }

  /**
   * Use an open document's text for its includes. Returns true if the graph
   * must be rebuilt because the includes of a file in the graph changed.
   */
  updateFileContent(filePath: string, content: string): boolean {
    const normalizedPath = path.normalize(filePath);
    this.fileContentOverrides.set(normalizedPath, content);
    const next = extractIncludeNames(content);
    const previous = this.includeNamesCache.get(normalizedPath);
    this.includeNamesCache.set(normalizedPath, next);
    if (previous) {
      return (
        previous.length !== next.length ||
        previous.some((name, i) => name !== next[i])
      );
    }
    return (
      this.rootFiles.has(normalizedPath) ||
      this.reverseIncludes.has(normalizedPath)
    );
  }

  setFileContentOverride(filePath: string, content: string): void {
    const normalizedPath = path.normalize(filePath);
    this.fileContentOverrides.set(normalizedPath, content);
    this.invalidateFile(normalizedPath);
  }

  clearFileContentOverride(filePath: string): void {
    const normalizedPath = path.normalize(filePath);
    this.fileContentOverrides.delete(normalizedPath);
    this.invalidateFile(normalizedPath);
  }

  invalidateFile(filePath: string): void {
    const normalizedPath = path.normalize(filePath);
    this.includeNamesCache.delete(normalizedPath);
    this.fileToRoot.clear();
    this.visibleFilesCache.clear();
    this.includeResolutionCache.clear();
  }

  /**
   * Recursively build the include tree starting from a file
   */
  private buildIncludeTree(
    filePath: string,
    includePaths: string[],
    visited: Set<string>,
  ): void {
    const normalizedPath = path.normalize(filePath);

    if (visited.has(normalizedPath)) {
      return; // Avoid cycles
    }
    visited.add(normalizedPath);

    // Parse includes from this file
    const includes = this.parseIncludes(normalizedPath, includePaths);

    if (includes.length > 0) {
      this.forwardIncludes.set(normalizedPath, includes);
    }

    // Build reverse map
    for (const includedFile of includes) {
      if (!this.reverseIncludes.has(includedFile)) {
        this.reverseIncludes.set(includedFile, []);
      }
      this.reverseIncludes.get(includedFile)!.push(normalizedPath);
    }

    // Recursively process included files
    for (const includedFile of includes) {
      this.buildIncludeTree(includedFile, includePaths, visited);
    }
  }

  /**
   * Parse include statements from a file and resolve them
   */
  private parseIncludes(filePath: string, includePaths: string[]): string[] {
    const includeNames = this.getIncludeNames(filePath);
    if (includeNames.length === 0) {
      return [];
    }

    const includes: string[] = [];
    for (const includeName of includeNames) {
      const resolved = this.resolveInclude(includeName, filePath, includePaths);
      if (resolved) {
        includes.push(resolved);
      }
    }

    return includes;
  }

  private getIncludeNames(filePath: string): string[] {
    const normalizedPath = path.normalize(filePath);
    const cached = this.includeNamesCache.get(normalizedPath);
    if (cached) {
      this.includeNameCacheHits++;
      return cached;
    }

    this.includeNameCacheMisses++;

    let content: string;
    const contentOverride = this.fileContentOverrides.get(normalizedPath);
    if (contentOverride !== undefined) {
      content = contentOverride;
    } else {
      if (!fs.existsSync(filePath)) {
        this.includeNamesCache.set(normalizedPath, []);
        return [];
      }

      try {
        content = fs.readFileSync(filePath, "utf-8");
      } catch {
        this.includeNamesCache.set(normalizedPath, []);
        return [];
      }
    }

    const includeNames = extractIncludeNames(content);

    this.includeNamesCache.set(normalizedPath, includeNames);
    return includeNames;
  }

  /**
   * Resolve an include path to an absolute file path
   */
  private resolveInclude(
    includeName: string,
    fromFile: string,
    includePaths: string[],
  ): string | undefined {
    const fromDir = path.dirname(fromFile);
    let includePathsKey = this.includePathsKeys.get(includePaths);
    if (includePathsKey === undefined) {
      includePathsKey = includePaths.map((p) => path.normalize(p)).join("\0");
      this.includePathsKeys.set(includePaths, includePathsKey);
    }
    const cacheKey = `${includeName}\0${fromDir}\0${includePathsKey}`;
    if (this.includeResolutionCache.has(cacheKey)) {
      this.includeResolutionCacheHits++;
      return this.includeResolutionCache.get(cacheKey);
    }

    this.includeResolutionCacheMisses++;

    // First try relative to the including file
    const relativePath = path.join(fromDir, includeName);
    if (fs.existsSync(relativePath)) {
      const resolved = path.normalize(relativePath);
      this.includeResolutionCache.set(cacheKey, resolved);
      return resolved;
    }

    // Then try each include path
    for (const incPath of includePaths) {
      const fullPath = path.join(incPath, includeName);
      if (fs.existsSync(fullPath)) {
        const resolved = path.normalize(fullPath);
        this.includeResolutionCache.set(cacheKey, resolved);
        return resolved;
      }
    }

    this.includeResolutionCache.set(cacheKey, undefined);
    return undefined;
  }

  getCacheStats(): {
    includeNameCacheHits: number;
    includeNameCacheMisses: number;
    includeResolutionCacheHits: number;
    includeResolutionCacheMisses: number;
  } {
    return {
      includeNameCacheHits: this.includeNameCacheHits,
      includeNameCacheMisses: this.includeNameCacheMisses,
      includeResolutionCacheHits: this.includeResolutionCacheHits,
      includeResolutionCacheMisses: this.includeResolutionCacheMisses,
    };
  }

  /**
   * Find the root file for a given file by walking up the include chain
   */
  findRootFile(filePath: string): string | undefined {
    const normalizedPath = path.normalize(filePath);

    // Check cache
    if (this.fileToRoot.has(normalizedPath)) {
      return this.fileToRoot.get(normalizedPath);
    }

    // If this file is a root file
    if (this.rootFiles.has(normalizedPath)) {
      this.fileToRoot.set(normalizedPath, normalizedPath);
      return normalizedPath;
    }

    // Walk up the reverse include chain
    const visited = new Set<string>();
    const queue = [normalizedPath];

    while (queue.length > 0) {
      const current = queue.shift()!;

      if (visited.has(current)) continue;
      visited.add(current);

      // Check if this is a root file
      if (this.rootFiles.has(current)) {
        // Cache the result for all visited files
        for (const file of visited) {
          this.fileToRoot.set(file, current);
        }
        return current;
      }

      // Add parents to queue
      const parents = this.reverseIncludes.get(current) || [];
      for (const parent of parents) {
        if (!visited.has(parent)) {
          queue.push(parent);
        }
      }
    }

    return undefined;
  }

  /**
   * Get all files visible from a given file (in include order).
   * This includes:
   * - All files that are included before this file in the compilation unit
   * - All files that this file includes (directly or transitively)
   */
  getVisibleFiles(filePath: string): string[] {
    const normalizedPath = path.normalize(filePath);

    // Check cache
    if (this.visibleFilesCache.has(normalizedPath)) {
      return this.visibleFilesCache.get(normalizedPath)!;
    }

    // Find the root file
    const rootFile = this.findRootFile(normalizedPath);
    if (!rootFile) {
      return [];
    }

    // Collect files in two phases:
    // 1. All files from root up to and including target (in include order)
    // 2. All files that target includes (transitively)

    const visibleFiles: string[] = [];
    const visited = new Set<string>();

    // Phase 1: Collect files from root to target
    const collectUpToTarget = (file: string): boolean => {
      if (visited.has(file)) return false;
      visited.add(file);
      visibleFiles.push(file);

      if (file === normalizedPath) {
        return true; // Found target
      }

      const includes = this.forwardIncludes.get(file) || [];
      for (const includedFile of includes) {
        if (collectUpToTarget(includedFile)) {
          return true; // Target found in this branch
        }
      }
      return false;
    };

    // Phase 2: Collect all includes from target (transitively)
    const collectAllIncludes = (file: string): void => {
      const includes = this.forwardIncludes.get(file) || [];
      for (const includedFile of includes) {
        if (visited.has(includedFile)) continue;
        visited.add(includedFile);
        visibleFiles.push(includedFile);
        collectAllIncludes(includedFile);
      }
    };

    collectUpToTarget(rootFile);
    collectAllIncludes(normalizedPath);

    // Cache the result
    this.visibleFilesCache.set(normalizedPath, visibleFiles);

    return visibleFiles;
  }

  /**
   * Get the include paths for a given file's compilation unit
   */
  getIncludePaths(filePath: string): string[] {
    const rootFile = this.findRootFile(path.normalize(filePath));
    if (!rootFile) {
      return [];
    }
    return this.rootFiles.get(rootFile) || [];
  }

  /**
   * Check if the graph has been initialized with any root files
   */
  hasRootFiles(): boolean {
    return this.rootFiles.size > 0;
  }

  /**
   * Get all root files
   */
  getRootFiles(): string[] {
    return Array.from(this.rootFiles.keys());
  }

  /**
   * Clear all cached data (for reindexing)
   */
  clear(): void {
    this.rootFiles.clear();
    this.forwardIncludes.clear();
    this.reverseIncludes.clear();
    this.fileToRoot.clear();
    this.visibleFilesCache.clear();
    this.includeNamesCache.clear();
    this.includeResolutionCache.clear();
    this.fileContentOverrides.clear();
    this.includeNameCacheHits = 0;
    this.includeNameCacheMisses = 0;
    this.includeResolutionCacheHits = 0;
    this.includeResolutionCacheMisses = 0;
  }

  /**
   * Get all files in the include graph
   */
  getAllFiles(): string[] {
    const allFiles = new Set<string>();

    // Add all root files
    for (const rootFile of this.rootFiles.keys()) {
      allFiles.add(rootFile);
    }

    // Add all files from forward includes
    for (const [file, includes] of this.forwardIncludes) {
      allFiles.add(file);
      for (const inc of includes) {
        allFiles.add(inc);
      }
    }

    return Array.from(allFiles);
  }
}

export function extractIncludeNames(content: string): string[] {
  const sanitized = stripComments(content);
  const includeNames: string[] = [];
  const includeRegex = /^\s*include\s+"([^"]+)"/gm;
  let match;

  while ((match = includeRegex.exec(sanitized)) !== null) {
    includeNames.push(match[1]);
  }

  return includeNames;
}

/**
 * Remove comments, keeping their newlines so line structure is preserved.
 * String literals are kept as-is (they may contain comment markers).
 */
function stripComments(content: string): string {
  const parts: string[] = [];
  let segmentStart = 0;
  let i = 0;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (ch === 34 /* " */) {
      i++;
      while (i < content.length) {
        const c = content.charCodeAt(i);
        if (c === 92 /* \ */) {
          i += 2;
        } else {
          i++;
          if (c === 34) {
            break;
          }
        }
      }
    } else if (ch === 47 /* / */ && content.charCodeAt(i + 1) === 47) {
      parts.push(content.slice(segmentStart, i));
      const newline = content.indexOf("\n", i);
      i = newline < 0 ? content.length : newline;
      segmentStart = i;
    } else if (ch === 47 && content.charCodeAt(i + 1) === 42 /* * */) {
      parts.push(content.slice(segmentStart, i));
      const close = content.indexOf("*/", i + 2);
      const end = close < 0 ? content.length : close + 2;
      parts.push(content.slice(i, end).replace(/[^\n]/g, ""));
      i = end;
      segmentStart = i;
    } else {
      i++;
    }
  }
  parts.push(content.slice(segmentStart));
  return parts.join("");
}
