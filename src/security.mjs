import { existsSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function parseWorkspaceArg(args) {
  const idx = args.indexOf('--workspace');
  if (idx < 0 || !args[idx + 1] || args[idx + 1].startsWith('--')) {
    throw new Error('Usage: npm start -- --workspace <path-to-a-local-git-repository>');
  }
  return path.resolve(args[idx + 1]);
}

export function git(workspace, args) {
  return execFileSync('git', ['-C', workspace, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 12_000,
    windowsHide: true,
  }).trim();
}

export function assertWorkspace(workspace) {
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
    throw new Error(`Workspace folder does not exist: ${workspace}`);
  }
  const actual = realpathSync(workspace);
  let root;
  try {
    root = git(actual, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error('Workspace must be a Git repository. Follow README demo Git setup first.');
  }
  if (path.normalize(realpathSync(root)).toLowerCase() !== path.normalize(actual).toLowerCase()) {
    throw new Error(`Open the Git repository root, not a subfolder: ${root}`);
  }
  return actual;
}

export function assertCleanFeatureBranch(workspace) {
  const currentBranch = git(workspace, ['branch', '--show-current']);
  if (!currentBranch || ['main', 'master', 'develop', 'development', 'production', 'release'].includes(currentBranch.toLowerCase())) {
    throw new Error(`Refusing writes on protected or detached branch: ${currentBranch || '(detached)'}. Create a feature branch first.`);
  }
  const changes = git(workspace, ['status', '--porcelain', '--untracked-files=normal']);
  if (changes) {
    throw new Error('Working tree has existing changes/untracked files. Commit, safely stash, or review them before /fix.');
  }
  return currentBranch;
}
