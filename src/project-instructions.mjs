/**
 * Persistent project instructions ("steering" / agent memory).
 * Stored at <workspace>/.studio/instructions.md and injected into AI context
 * so the model follows project-specific conventions across sessions.
 */

import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';

const DIR = '.studio';
const FILE = 'instructions.md';
const MAX_BYTES = 16 * 1024;

function locate(root) {
  return path.join(root, DIR, FILE);
}

export async function readProjectInstructions(root) {
  try {
    const canonicalRoot = await realpath(root);
    const content = await readFile(path.join(canonicalRoot, DIR, FILE), 'utf8');
    return content.slice(0, MAX_BYTES);
  } catch {
    return '';
  }
}

export async function getProjectInstructions(root) {
  return { path: `${DIR}/${FILE}`, content: await readProjectInstructions(root) };
}

export async function saveProjectInstructions(root, content) {
  if (typeof content !== 'string') throw Object.assign(new Error('Instructions must be a string'), { status: 400 });
  if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw Object.assign(new Error('Instructions exceed 16 KB limit'), { status: 413 });
  const canonicalRoot = await realpath(root);
  await mkdir(path.join(canonicalRoot, DIR), { recursive: true });
  await writeFile(locate(canonicalRoot), content, 'utf8');
  return { path: `${DIR}/${FILE}`, saved: true, bytes: Buffer.byteLength(content, 'utf8') };
}
