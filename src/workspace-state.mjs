/**
 * Active Workspace State
 * Holds the currently selected workspace root so any local coding project
 * (on C:, D:, E:, …) can be opened while keeping all path security scoped to it.
 * Also provides a native OS folder/file picker (Windows / macOS / Linux).
 */

import { realpath, lstat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const demoWorkspace = path.join(projectRoot, 'demo-workspace');

let activeRoot = demoWorkspace;

export function getActiveRoot() {
  return activeRoot;
}

/**
 * Point the studio at an absolute directory. Validates that the path exists,
 * is a real directory (not a symlink), and is not obviously a sensitive system
 * root. Returns the canonical path on success.
 */
export async function setActiveRoot(absPath) {
  if (typeof absPath !== 'string' || !absPath.trim() || !path.isAbsolute(absPath)) {
    throw Object.assign(new Error('An absolute folder path is required'), { status: 400 });
  }
  let info;
  try {
    info = await lstat(absPath);
  } catch {
    throw Object.assign(new Error('Selected folder does not exist'), { status: 404 });
  }
  if (info.isSymbolicLink()) throw Object.assign(new Error('Symlinked folders are not allowed as a workspace'), { status: 403 });
  if (!info.isDirectory()) throw Object.assign(new Error('Selected path is not a folder'), { status: 400 });

  const canonical = await realpath(absPath);
  const parsed = path.parse(canonical);
  // Refuse opening a bare drive root or filesystem root as a workspace.
  if (canonical === parsed.root) {
    throw Object.assign(new Error('Opening a drive/filesystem root is not allowed. Choose a project folder.'), { status: 403 });
  }
  activeRoot = canonical;
  return canonical;
}

export function resetToDemoWorkspace() {
  activeRoot = demoWorkspace;
  return activeRoot;
}

/**
 * Open a native OS picker. mode = 'folder' | 'file'.
 * Resolves to the selected absolute path, or null if the user cancelled.
 */
export function nativePick(mode = 'folder') {
  if (process.platform === 'win32') return pickWindows(mode);
  if (process.platform === 'darwin') return pickMac(mode);
  return pickLinux(mode);
}

function run(cmd, args, { timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 1024 * 64 }, (err, stdout) => {
      if (err) return resolve('');
      resolve(String(stdout || '').trim());
    });
  });
}

async function pickWindows(mode) {
  // Use a STA PowerShell dialog. Folder -> FolderBrowserDialog, File -> OpenFileDialog.
  const ps = mode === 'file'
    ? `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title='Open File'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.FileName) }`
    : `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Select Project Folder'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`;
  const out = await run('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', ps]);
  return out || null;
}

async function pickMac(mode) {
  const script = mode === 'file'
    ? 'POSIX path of (choose file with prompt "Open File")'
    : 'POSIX path of (choose folder with prompt "Select Project Folder")';
  const out = await run('osascript', ['-e', script]);
  return out || null;
}

async function pickLinux(mode) {
  const args = mode === 'file'
    ? ['--file-selection', '--title=Open File']
    : ['--file-selection', '--directory', '--title=Select Project Folder'];
  const out = await run('zenity', args);
  return out || null;
}
