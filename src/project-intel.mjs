/**
 * Project Intelligence: project-wide text search, scoped search/replace, and a
 * lightweight symbol index. All operations are bounded and strictly confined to
 * the active workspace via the existing safe-path helpers.
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  resolveSafePath,
  listWorkspaceTreeRecursive,
  readWorkspaceFileSafe,
} from './agent/workspace-tools.mjs';

const TEXT_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'java', 'go', 'rb', 'rs', 'php',
  'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'swift', 'kt', 'scala', 'vue', 'svelte',
  'css', 'scss', 'less', 'html', 'json', 'yml', 'yaml', 'md', 'sql', 'sh', 'txt',
  'xml', 'toml', 'ini', 'env',
]);

const isText = (name) => TEXT_EXT.has(name.split('.').at(-1).toLowerCase());

/** Case-insensitive substring search across the project. Bounded. */
export async function projectSearch(root, query, { maxResults = 200, maxFiles = 400 } = {}) {
  if (typeof query !== 'string' || query.length < 2) {
    throw Object.assign(new Error('Search query must be at least 2 characters'), { status: 400 });
  }
  const files = (await listWorkspaceTreeRecursive(root, { maxEntries: maxFiles * 3 }))
    .filter((e) => e.type === 'file' && isText(e.name));

  const needle = query.toLowerCase();
  const results = [];
  let scanned = 0;
  for (const f of files) {
    if (results.length >= maxResults || scanned >= maxFiles) break;
    let content;
    try { ({ content } = await readWorkspaceFileSafe(root, f.path)); } catch { continue; }
    scanned++;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        results.push({ file: f.path, line: i + 1, text: lines[i].trim().slice(0, 200) });
        if (results.length >= maxResults) break;
      }
    }
  }
  return { query, results, filesScanned: scanned, capped: results.length >= maxResults };
}

/**
 * Replace all occurrences of `find` with `replace` in a single file.
 * Returns the proposed new content and a count WITHOUT writing, so the UI can
 * preview a diff and the caller can confirm before persisting.
 */
export async function previewReplaceInFile(root, relative, find, replace) {
  if (typeof find !== 'string' || !find) throw Object.assign(new Error('find text is required'), { status: 400 });
  if (typeof replace !== 'string') throw Object.assign(new Error('replace text is required'), { status: 400 });
  const { canonical, info } = await resolveSafePath(root, relative);
  if (!info.isFile()) throw Object.assign(new Error('Target is not a file'), { status: 400 });
  const original = await readFile(canonical, 'utf8');
  const count = original.split(find).length - 1;
  const updated = count ? original.split(find).join(replace) : original;
  return { path: relative, count, original, updated };
}

/** Apply a confirmed single-file replace (writes to disk). */
export async function applyReplaceInFile(root, relative, find, replace) {
  const preview = await previewReplaceInFile(root, relative, find, replace);
  if (preview.count === 0) return { path: relative, count: 0, saved: false };
  const { canonical } = await resolveSafePath(root, relative);
  await writeFile(canonical, preview.updated, 'utf8');
  return { path: relative, count: preview.count, saved: true };
}

// Language-agnostic-ish symbol patterns (JS/TS/Py plus generic class/def).
const SYMBOL_PATTERNS = [
  { kind: 'function', re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/ },
  { kind: 'arrow', re: /^\s*(?:export\s+)?(?:default\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\(?[^=]*?\)?\s*=>/ },
  { kind: 'class', re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/ },
  { kind: 'method', re: /^\s*(?:public|private|protected|static|async|\*)?\s*([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{/ },
  { kind: 'def', re: /^\s*def\s+([A-Za-z0-9_]+)\s*\(/ },          // Python
  { kind: 'pyclass', re: /^\s*class\s+([A-Za-z0-9_]+)\s*[:(]/ },  // Python
];

const RESERVED = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor']);

/** Build a bounded symbol index across the project. */
export async function symbolIndex(root, { maxFiles = 300, maxSymbols = 1500 } = {}) {
  const files = (await listWorkspaceTreeRecursive(root, { maxEntries: maxFiles * 3 }))
    .filter((e) => e.type === 'file' && isText(e.name));

  const symbols = [];
  let scanned = 0;
  for (const f of files) {
    if (symbols.length >= maxSymbols || scanned >= maxFiles) break;
    let content;
    try { ({ content } = await readWorkspaceFileSafe(root, f.path)); } catch { continue; }
    scanned++;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length && symbols.length < maxSymbols; i++) {
      for (const { kind, re } of SYMBOL_PATTERNS) {
        const m = re.exec(lines[i]);
        if (m && m[1] && !RESERVED.has(m[1])) {
          symbols.push({ name: m[1], kind, file: f.path, line: i + 1 });
          break;
        }
      }
    }
  }
  return { symbols, filesScanned: scanned, capped: symbols.length >= maxSymbols };
}
