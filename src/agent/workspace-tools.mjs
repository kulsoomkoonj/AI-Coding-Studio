/**
 * Safe Workspace Inspection Tools (Phase C)
 * Bounded, read-only tools enforcing strict context budgets, symlink protection,
 * and canonical boundary checks.
 */

import { readdir, readFile, lstat, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const IGNORED_NAMES = new Set(['.git', 'node_modules', '.env', '.env.local', '.env.development', '.env.production', '.secrets', '.aws', '.ssh']);
const MAX_FILE_BYTES = 256 * 1024;
const MAX_SEARCH_RESULTS = 50;
const MAX_INSPECTION_BUDGET_BYTES = 32 * 1024; // 32 KB maximum context budget

function contained(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function validateRelativeString(relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) || relative.includes(':')) {
    throw Object.assign(new Error('Invalid workspace path'), { status: 400 });
  }
  const segments = relative.replaceAll('\\', '/').split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || IGNORED_NAMES.has(part.toLowerCase()) || part.startsWith('.'))) {
    throw Object.assign(new Error('Path refers to a restricted or hidden item'), { status: 403 });
  }
  return segments;
}

export async function resolveSafePath(root, relative) {
  const canonicalRoot = await realpath(root);
  const segments = validateRelativeString(relative);
  const candidate = path.resolve(canonicalRoot, ...segments);
  if (!contained(canonicalRoot, candidate)) throw Object.assign(new Error('Path is outside workspace'), { status: 403 });
  
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    throw Object.assign(new Error('File not found'), { status: 404 });
  }

  if (info.isSymbolicLink()) throw Object.assign(new Error('Symbolic links/junctions are not allowed'), { status: 403 });
  const canonical = await realpath(candidate);
  if (!contained(canonicalRoot, canonical)) throw Object.assign(new Error('Path is outside workspace'), { status: 403 });

  return { canonical, info, canonicalRoot };
}

export async function listWorkspaceTree(root, relative = '') {
  const canonicalRoot = await realpath(root);
  const targetDir = relative ? (await resolveSafePath(canonicalRoot, relative)).canonical : canonicalRoot;
  const entries = await readdir(targetDir, { withFileTypes: true });

  const results = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORED_NAMES.has(entry.name.toLowerCase()) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const rel = path.relative(canonicalRoot, path.join(targetDir, entry.name)).split(path.sep).join('/');
    results.push({ name: entry.name, path: rel, type: entry.isDirectory() ? 'directory' : 'file' });
  }
  return results;
}

/**
 * Recursively list files/directories under the workspace, bounded to protect
 * against very large projects. Returns relative paths with POSIX separators.
 */
export async function listWorkspaceTreeRecursive(root, { maxEntries = 2000, maxDepth = 12 } = {}) {
  const canonicalRoot = await realpath(root);
  const results = [];

  async function walk(dir, depth) {
    if (results.length >= maxEntries || depth > maxDepth) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (results.length >= maxEntries) break;
      if (IGNORED_NAMES.has(entry.name.toLowerCase()) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(canonicalRoot, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        results.push({ name: entry.name, path: rel, type: 'directory' });
        await walk(full, depth + 1);
      } else {
        results.push({ name: entry.name, path: rel, type: 'file' });
      }
    }
  }

  await walk(canonicalRoot, 0);
  return results;
}

export async function readWorkspaceFileSafe(root, relative) {
  const { canonical, info } = await resolveSafePath(root, relative);
  if (!info.isFile()) throw Object.assign(new Error('Target is not a file'), { status: 400 });
  if (info.size > MAX_FILE_BYTES) throw Object.assign(new Error('File exceeds maximum inspection size (256 KB)'), { status: 413 });
  const content = await readFile(canonical, 'utf8');
  if (content.includes('\0')) throw Object.assign(new Error('Binary files are not readable'), { status: 415 });
  return { path: relative, content, bytes: Buffer.byteLength(content, 'utf8') };
}

export async function searchWorkspaceText(root, query, { maxResults = MAX_SEARCH_RESULTS, maxFiles = 10 } = {}) {
  if (!query || typeof query !== 'string' || query.trim().length < 2) {
    throw Object.assign(new Error('Query must be at least 2 characters'), { status: 400 });
  }

  const canonicalRoot = await realpath(root);
  const matches = [];
  let filesScanned = 0;
  let totalBytesInspected = 0;

  async function walk(dir) {
    if (matches.length >= maxResults || filesScanned >= maxFiles) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (matches.length >= maxResults || filesScanned >= maxFiles) break;
      if (IGNORED_NAMES.has(entry.name.toLowerCase()) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;

      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(canonicalRoot, fullPath).split(path.sep).join('/');
        try {
          const { content, bytes } = await readWorkspaceFileSafe(canonicalRoot, rel);
          totalBytesInspected += bytes;
          filesScanned++;

          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(query.toLowerCase())) {
              matches.push({
                file: rel,
                line: i + 1,
                text: lines[i].trim().slice(0, 160),
              });
              if (matches.length >= maxResults) break;
            }
          }
        } catch {}
      }
    }
  }

  await walk(canonicalRoot);
  return {
    query,
    matches,
    filesScanned,
    totalBytesInspected,
    capped: matches.length >= maxResults || filesScanned >= maxFiles,
  };
}

export function readGitStatusAndDiff(root) {
  const run = (args) => {
    try {
      return execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, windowsHide: true,
      }).trim();
    } catch {
      return '';
    }
  };

  const branch = run(['branch', '--show-current']) || '(detached)';
  const statusLines = run(['status', '--short', '--untracked-files=normal']).split(/\r?\n/).filter(Boolean);
  const diff = run(['diff', '--no-ext-diff']);

  return {
    branch,
    changes: statusLines,
    diff: diff.slice(0, 8000), // Bounded diff preview
  };
}
