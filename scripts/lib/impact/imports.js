/**
 * Import / reference resolution for impact analysis.
 */
import fs from "fs";
import path from "path";
import { extractSymbols, languageForPath, adapterSupports } from "./adapters.js";
import {
  loadCache,
  saveCache,
  fileHash,
  getCachedSymbols,
  putCachedSymbols,
  pruneCache,
} from "./symbols.js";
import {
  DEFAULT_IGNORE_PATTERNS,
  filterPathEntries,
  isIgnoredPath,
  loadScopePolicy,
  PATH_FILTER_VERSION,
} from "../path-filter.js";

function walkSourceFiles(root, { maxFiles = 5000, ignoredPatterns, policy, coverage } = {}) {
  const out = [];
  let truncated = false;
  const patterns =
    ignoredPatterns || policy?.ignored_patterns || loadScopePolicy(root).ignored_patterns || DEFAULT_IGNORE_PATTERNS;
  const skip = new Set([
    "node_modules",
    ".git",
    "graphify-out",
    ".opencode",
    ".node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "coverage",
    ".cache",
    ".tmp",
    ".antigravity",
  ]);

  function walk(dir) {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      coverage?.unreadable_directories.push(path.relative(root, dir) || ".");
      return;
    }
    for (const ent of entries) {
      if (truncated) return;
      if (skip.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, "/");
      if (
        isIgnoredPath(rel, patterns) ||
        (ent.isDirectory() && isIgnoredPath(`${rel}/.nexus-filter-probe`, patterns))
      ) {
        continue;
      }
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const lang = languageForPath(rel);
        if (adapterSupports(lang) || lang !== "unknown") {
          if (out.length === maxFiles) truncated = true;
          else out.push(rel);
        }
      }
    }
  }
  walk(root);
  if (coverage) coverage.truncated = truncated;
  return out;
}

function resolveImportPath(fromFile, spec, worktree, options = {}) {
  if (!spec || spec.startsWith("node:") || (!spec.startsWith(".") && !spec.startsWith("/"))) {
    return null; // external package
  }
  const base = path.resolve(path.dirname(path.join(worktree, fromFile)), spec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.ts`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.tsx`,
    `${base}.jsx`,
    path.join(base, "index.js"),
    path.join(base, "index.ts"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      const rel = path.relative(worktree, c).replace(/\\/g, "/");
      if (isIgnoredPath(rel, options.ignoredPatterns)) return null;
      return rel;
    }
  }
  if (options.allowMissing) {
    const rel = path.relative(worktree, path.extname(base) ? base : `${base}.js`);
    const normalized = rel.replace(/\\/g, "/");
    if (isIgnoredPath(normalized, options.ignoredPatterns)) return null;
    return normalized;
  }
  return null;
}

export function buildImportIndex(worktree, options = {}) {
  const cache = loadCache(worktree);
  const policy = options.policy || (options.ignoredPatterns ? null : loadScopePolicy(worktree));
  const ignoredPatterns =
    options.ignoredPatterns || options.policy?.ignored_patterns || policy?.ignored_patterns || DEFAULT_IGNORE_PATTERNS;
  const coverage = { truncated: false, unreadable_directories: [], unreadable_files: [] };
  const walked = options.files || walkSourceFiles(worktree, { ignoredPatterns, policy, coverage });
  const rawFiles = [...(options.changedFiles || []), ...walked];
  const filtered = filterPathEntries(rawFiles, { ignoredPatterns, worktree });
  const files = [
    ...new Set(
      filtered.included
        .map((entry) => (typeof entry === "string" ? entry : entry.path))
        .filter((rel) => {
          const lang = languageForPath(rel);
          return adapterSupports(lang) || lang !== "unknown";
        }),
    ),
  ];
  const byFile = {};
  let unsupported = 0;
  let parsed = 0;
  let cacheHits = 0;

  pruneCache(cache, files);

  for (const rel of files) {
    const full = path.join(worktree, rel);
    if (!fs.existsSync(full)) {
      byFile[rel] = {
        file: rel,
        language: languageForPath(rel),
        parseError: true,
        error: "missing",
        supported: adapterSupports(languageForPath(rel)),
        coverage: 0,
        definitions: [],
        exports: [],
        imports: [],
        references: [],
      };
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(full, "utf8");
    } catch {
      coverage.unreadable_files.push(rel);
      byFile[rel] = {
        file: rel,
        language: languageForPath(rel),
        parseError: true,
        error: "unreadable",
        supported: adapterSupports(languageForPath(rel)),
        coverage: 0,
        definitions: [],
        exports: [],
        imports: [],
        references: [],
      };
      continue;
    }
    const hash = fileHash(content);
    let symbols = getCachedSymbols(cache, rel, hash);
    if (symbols) {
      cacheHits += 1;
    } else {
      symbols = extractSymbols(content, rel);
      putCachedSymbols(cache, rel, hash, symbols);
      parsed += 1;
    }
    if (!symbols.supported) unsupported += 1;
    byFile[rel] = symbols;
  }

  if (options.persistCache !== false) saveCache(worktree, cache);

  // Build reverse import map: file → importers
  const importers = {};
  for (const [file, symbols] of Object.entries(byFile)) {
    for (const imp of symbols.imports || []) {
      const resolved = resolveImportPath(file, imp.source, worktree, {
        ignoredPatterns,
      });
      if (!resolved) continue;
      if (!importers[resolved]) importers[resolved] = [];
      importers[resolved].push({ from: file, line: imp.line, spec: imp.source });
    }
  }

  return {
    byFile,
    importers,
    stats: {
      parsed,
      cacheHits,
      unsupported,
      files: files.length,
      ...coverage,
      complete: !coverage.truncated && !coverage.unreadable_directories.length &&
        !coverage.unreadable_files.length,
      ignored: filtered.ignored.length,
      ignored_files: filtered.ignored,
      cache_invalidated: cache.cache_invalidated === true,
      cache_invalidation_reason: cache.cache_invalidation_reason || null,
      path_filter_version: PATH_FILTER_VERSION,
    },
  };
}

export function findSymbolReferences(index, symbolName, definitionFile) {
  const refs = [];
  const re = new RegExp(`\\b${symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  for (const [file, symbols] of Object.entries(index.byFile || {})) {
    if (file === definitionFile) continue;
    // Prefer importers of the definition file
    const importsDef = (symbols.imports || []).some((imp) => {
      // loose: any relative import might pull the symbol
      return true;
    });
    if (!importsDef && !(index.importers?.[definitionFile] || []).some((i) => i.from === file)) {
      continue;
    }
    // Check if file text would need re-read — use export usage heuristic via definitions presence
    const uses = (symbols.definitions || []).some((d) => d.name === symbolName);
    if (uses) refs.push({ file, kind: "definition-collision" });
  }
  // Also list direct importers of the file
  for (const imp of index.importers?.[definitionFile] || []) {
    refs.push({ file: imp.from, kind: "importer", line: imp.line });
  }
  return refs;
}

export { walkSourceFiles, resolveImportPath };
