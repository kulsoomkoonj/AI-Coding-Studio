import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { lstat, readdir, realpath, readFile, writeFile, mkdir, rm, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProvider, setProvider, getAIStatus } from './ai-providers.mjs';
import { AgentOrchestrator } from './agent/orchestrator.mjs';
import { globalAuditLogger } from './agent/audit-logger.mjs';
import { getActiveRoot, setActiveRoot, resetToDemoWorkspace, nativePick, demoWorkspace } from './workspace-state.mjs';
export { demoWorkspace } from './workspace-state.mjs';
import { listWorkspaceTreeRecursive as listTreeRecursive } from './agent/workspace-tools.mjs';
import { projectSearch, previewReplaceInFile, applyReplaceInFile, symbolIndex } from './project-intel.mjs';
import { getProjectInstructions, saveProjectInstructions, readProjectInstructions } from './project-instructions.mjs';

export async function callModel(args) {
  const provider = getProvider('openai');
  return provider.streamResponse(args);
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ignoredNames = new Set(['.git', 'node_modules', '.env', '.env.local', '.env.development', '.env.production', '.secrets', '.aws', '.ssh']);
const protectedDeletions = new Set(['package.json', 'package-lock.json']);
const allowedScriptNames = new Set(['test', 'build', 'lint', 'check', 'typecheck']);
const dangerousCommandRegex = /(&|\||;|`|\$|>|<|\r|\n|powershell|cmd\.exe|certutil|bitsadmin|reg\.exe|format|shutdown|rmdir|del\s)/i;

const maxFileBytes = 256 * 1024;
const chatMaxBytes = 8 * 1024;
const chatMaxHistory = 12;
const chatMaxChars = 4000;

// Child test/build processes receive only the variables they need to start.
// Secrets such as OPENAI_API_KEY stay in the parent process.
const SCRIPT_ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_ADDRESS',
  'LC_IDENTIFICATION',
  'LC_MEASUREMENT',
  'LC_NAME',
  'LC_PAPER',
  'LC_TELEPHONE',
  'NODE_ENV',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramData',
];

export function getScriptEnvAllowlist(extra = process.env.STUDIO_SCRIPT_ENV_ALLOWLIST) {
  const names = new Set(SCRIPT_ENV_ALLOWLIST);
  if (typeof extra === 'string' && extra.trim()) {
    for (const name of extra.split(',').map((part) => part.trim()).filter(Boolean)) {
      names.add(name);
    }
  }
  return names;
}

export function buildScriptEnv(sourceEnv = process.env, extraAllowlist = sourceEnv.STUDIO_SCRIPT_ENV_ALLOWLIST) {
  const allowlist = getScriptEnvAllowlist(extraAllowlist);
  const env = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (allowlist.has(key) || key.startsWith('LC_')) env[key] = value;
  }
  env.CI = 'true';
  env.FORCE_COLOR = '0';
  return env;
}

let currentRunningChild = null;

export function originAllowed(req) {
  const hostHeader = req.headers.host ?? '';
  if (!['127.0.0.1:4174', 'localhost:4174', '127.0.0.1:5173', 'localhost:5173'].includes(hostHeader)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  return ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://127.0.0.1:4174', 'http://localhost:4174'].includes(origin);
}

function contained(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function validateRelativeString(relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) || relative.includes(':')) {
    throw Object.assign(new Error('Invalid workspace path'), { status: 400 });
  }
  const segments = relative.replaceAll('\\', '/').split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || ignoredNames.has(part.toLowerCase()) || part.startsWith('.'))) {
    throw Object.assign(new Error('Path is outside the demo workspace'), { status: 403 });
  }
  return segments;
}

export async function safePath(root, relative) {
  const segments = validateRelativeString(relative);
  const candidate = path.resolve(root, ...segments);
  if (!contained(root, candidate)) throw Object.assign(new Error('Path is outside the demo workspace'), { status: 403 });
  let info;
  try { info = await lstat(candidate); } catch { throw Object.assign(new Error('File not found'), { status: 404 }); }
  if (info.isSymbolicLink()) throw Object.assign(new Error('Symbolic links are not readable'), { status: 403 });
  const canonical = await realpath(candidate);
  if (!contained(root, canonical)) throw Object.assign(new Error('Path is outside the demo workspace'), { status: 403 });
  return { canonical, info, candidate };
}

export async function safeNewPath(root, relative) {
  const segments = validateRelativeString(relative);
  const candidate = path.resolve(root, ...segments);
  if (!contained(root, candidate)) throw Object.assign(new Error('Target is outside the workspace'), { status: 403 });
  
  // Parent directory must exist and be contained
  const parentDir = path.dirname(candidate);
  if (!contained(root, parentDir)) throw Object.assign(new Error('Parent is outside the workspace'), { status: 403 });
  const parentCanonical = await realpath(parentDir);
  if (!contained(root, parentCanonical)) throw Object.assign(new Error('Parent is outside the workspace'), { status: 403 });

  return candidate;
}

export async function listTree(root = demoWorkspace, relative = '') {
  const canonicalRoot = await realpath(root);
  const dir = relative ? (await safePath(canonicalRoot, relative)).canonical : canonicalRoot;
  const info = await lstat(dir);
  if (!info.isDirectory()) throw Object.assign(new Error('Not a directory'), { status: 400 });
  const entries = await readdir(dir, { withFileTypes: true });
  const output = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (ignoredNames.has(entry.name) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const rel = path.relative(canonicalRoot, path.join(dir, entry.name)).split(path.sep).join('/');
    output.push({ name: entry.name, path: rel, type: entry.isDirectory() ? 'directory' : 'file' });
  }
  return output;
}

export async function readWorkspaceFile(root = demoWorkspace, relative) {
  const canonicalRoot = await realpath(root);
  const { canonical, info } = await safePath(canonicalRoot, relative);
  if (!info.isFile()) throw Object.assign(new Error('Not a file'), { status: 400 });
  if (info.size > maxFileBytes) throw Object.assign(new Error('File exceeds the 256 KB viewer limit'), { status: 413 });
  const content = await readFile(canonical, 'utf8');
  if (content.includes('\u0000')) throw Object.assign(new Error('Binary files are not supported in the editor'), { status: 415 });
  return { path: relative, content };
}

export async function writeWorkspaceFile(root = demoWorkspace, relative, content) {
  if (typeof content !== 'string') throw Object.assign(new Error('Content must be a string'), { status: 400 });
  if (Buffer.byteLength(content, 'utf8') > maxFileBytes) throw Object.assign(new Error('Content exceeds 256 KB save limit'), { status: 413 });
  const canonicalRoot = await realpath(root);
  const { canonical, info } = await safePath(canonicalRoot, relative);
  if (!info.isFile()) throw Object.assign(new Error('Cannot write: target is not a file'), { status: 400 });
  await writeFile(canonical, content, 'utf8');
  return { path: relative, saved: true, bytes: Buffer.byteLength(content, 'utf8') };
}

export async function createWorkspaceItem(root = demoWorkspace, relative, type = 'file', initialContent = '') {
  if (!['file', 'directory'].includes(type)) throw Object.assign(new Error('Invalid item type: must be file or directory'), { status: 400 });
  const canonicalRoot = await realpath(root);
  const candidate = await safeNewPath(canonicalRoot, relative);
  if (existsSync(candidate)) throw Object.assign(new Error('An item with this name already exists'), { status: 409 });

  if (type === 'directory') {
    await mkdir(candidate, { recursive: true });
  } else {
    if (Buffer.byteLength(initialContent, 'utf8') > maxFileBytes) throw Object.assign(new Error('Initial content exceeds limit'), { status: 413 });
    await writeFile(candidate, initialContent, 'utf8');
  }
  return { path: relative, created: true, type };
}

export async function renameWorkspaceItem(root = demoWorkspace, oldRelative, newRelative) {
  const canonicalRoot = await realpath(root);
  const { canonical: oldCanonical } = await safePath(canonicalRoot, oldRelative);
  const newCandidate = await safeNewPath(canonicalRoot, newRelative);
  if (existsSync(newCandidate)) throw Object.assign(new Error('Target path already exists'), { status: 409 });
  await rename(oldCanonical, newCandidate);
  return { oldPath: oldRelative, newPath: newRelative, renamed: true };
}

export async function deleteWorkspaceItem(root = demoWorkspace, relative) {
  if (protectedDeletions.has(path.basename(relative).toLowerCase())) {
    throw Object.assign(new Error(`Protected file '${relative}' cannot be deleted`), { status: 403 });
  }
  const canonicalRoot = await realpath(root);
  const { canonical, info } = await safePath(canonicalRoot, relative);
  if (canonical === canonicalRoot) throw Object.assign(new Error('Cannot delete workspace root'), { status: 403 });
  if (info.isDirectory()) {
    await rm(canonical, { recursive: true, force: true });
  } else {
    await rm(canonical);
  }
  return { path: relative, deleted: true };
}

function runGit(root, args, timeout = 5000) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

export function isGitWorkTree(root = demoWorkspace) {
  return runGit(root, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

export function readGitStatus(root = demoWorkspace) {
  const run = (args) => runGit(root, args);

  const branch = run(['branch', '--show-current']) || '(detached)';
  const rawEntries = run(['status', '--short', '--untracked-files=normal']).split(/\r?\n/).filter(Boolean);
  
  const entries = rawEntries.map((line) => {
    const status = line.slice(0, 2).trim();
    const filePath = line.slice(3).trim();
    return { status, file: filePath };
  });

  return {
    branch,
    entries,
    clean: entries.length === 0,
    counts: {
      modified: entries.filter((e) => e.status.includes('M')).length,
      added: entries.filter((e) => e.status.includes('A') || e.status === '??').length,
      deleted: entries.filter((e) => e.status.includes('D')).length,
      untracked: entries.filter((e) => e.status === '??').length,
    },
  };
}

export function readGitDiff(root = demoWorkspace, filePath = '') {
  try {
    const args = ['-C', root, 'diff', '--no-ext-diff'];
    if (filePath) {
      args.push('--', filePath);
    }
    return execFileSync('git', args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, windowsHide: true,
    });
  } catch (err) {
    return `Error reading Git diff: ${err.message}`;
  }
}

export async function readWorkspaceScripts(root = demoWorkspace) {
  const canonicalRoot = await realpath(root);
  const pkgPath = path.join(canonicalRoot, 'package.json');
  if (!existsSync(pkgPath)) return { scripts: {} };
  try {
    const raw = await readFile(pkgPath, 'utf8');
    const parsed = JSON.parse(raw);
    const validScripts = {};
    for (const [k, v] of Object.entries(parsed.scripts || {})) {
      if (allowedScriptNames.has(k) && !dangerousCommandRegex.test(v)) {
        validScripts[k] = v;
      }
    }
    return { scripts: validScripts };
  } catch {
    return { scripts: {} };
  }
}

export async function executeWorkspaceScript(root = demoWorkspace, scriptName) {
  if (!scriptName || typeof scriptName !== 'string' || !/^[a-zA-Z0-9:_-]+$/.test(scriptName)) {
    throw Object.assign(new Error('Invalid script name'), { status: 400 });
  }

  if (!allowedScriptNames.has(scriptName)) {
    throw Object.assign(new Error(`Script '${scriptName}' is not in the safe development allowlist (allowed: ${Array.from(allowedScriptNames).join(', ')})`), { status: 403 });
  }

  const { scripts } = await readWorkspaceScripts(root);
  const scriptCommand = scripts[scriptName];
  if (!scriptCommand) {
    throw Object.assign(new Error(`Script '${scriptName}' is not defined in workspace package.json or failed safety inspection`), { status: 403 });
  }

  if (dangerousCommandRegex.test(scriptCommand)) {
    throw Object.assign(new Error(`Script command for '${scriptName}' contains disallowed operators or binaries`), { status: 403 });
  }

  if (currentRunningChild) {
    throw Object.assign(new Error('Another script is already running. Please wait or stop it first.'), { status: 409 });
  }

  const canonicalRoot = await realpath(root);
  const startTime = Date.now();
  const args = scriptName === 'test' ? ['test'] : ['run', scriptName];
  const execCmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const execArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm', ...args] : args;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';

    const child = execFile(execCmd, execArgs, {
      cwd: canonicalRoot,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env: buildScriptEnv(),
    }, (error, out, err) => {
      currentRunningChild = null;
      const durationMs = Date.now() - startTime;
      const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({
        command: `npm ${args.join(' ')}`,
        script: scriptName,
        exitCode,
        stdout: out || stdout,
        stderr: err || stderr,
        durationMs,
        killed: Boolean(error?.killed),
      });
    });

    currentRunningChild = child;
  });
}

export function killRunningScript() {
  if (currentRunningChild) {
    currentRunningChild.kill('SIGTERM');
    currentRunningChild = null;
    return { killed: true };
  }
  return { killed: false, message: 'No script currently running' };
}

async function readJson(req, limit = chatMaxBytes) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > limit) throw Object.assign(new Error('Request is too large'), { status: 413 });
  }
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Invalid JSON request'), { status: 400 }); }
}

export function createGuiServer({ root = null, logger = console, model = null } = {}) {
  // When a fixed root is provided (tests), use it. Otherwise follow the active
  // workspace selection so any opened local project becomes the sandbox root.
  const resolveRoot = root ? () => root : getActiveRoot;
  const agent = new AgentOrchestrator(resolveRoot);
  return createServer(async (req, res) => {
    const root = resolveRoot();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');

    if (!originAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Request origin is not allowed' }));
      return;
    }

    try {
      const url = new URL(req.url, 'http://127.0.0.1');

      // --- AGENT ENGINE API (MILESTONE 2A) ---
      if (req.method === 'GET' && url.pathname === '/api/agent/task') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(agent.getTaskSummary()));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/agent/audit') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ logs: globalAuditLogger.getAllLogs(100) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/task') {
        const body = await readJson(req);
        const result = await agent.startTask(body.taskDescription);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/approve') {
        const body = await readJson(req);
        const result = await agent.submitApproval(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/reject') {
        const body = await readJson(req);
        const result = agent.rejectProposal(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/cancel') {
        const body = await readJson(req);
        const result = agent.cancelTask(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/rollback') {
        const body = await readJson(req);
        const result = await agent.rollback(body.taskId);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/retry') {
        const body = await readJson(req);
        const result = await agent.retryTask(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }

      // --- CHAT API (STREAMING) ---
      if (req.method === 'POST' && url.pathname === '/api/chat') {
        const body = await readJson(req);
        if (!body || !['Ask', 'Audit'].includes(body.mode) || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 2000) {
          throw Object.assign(new Error('Provide an Ask or Audit prompt of up to 2,000 characters'), { status: 400 });
        }
        const history = body.history ?? [];
        if (!Array.isArray(history) || history.length > chatMaxHistory || history.some((m) => !['user', 'assistant'].includes(m.role) || typeof m.text !== 'string' || m.text.length > chatMaxChars)) {
          throw Object.assign(new Error('Conversation history is invalid or too long'), { status: 400 });
        }
        const file = body.filePath ? await readWorkspaceFile(root, body.filePath) : null;
        // Give the model lightweight awareness of the whole project structure.
        let projectFiles = [];
        try {
          projectFiles = (await listTreeRecursive(root)).filter((e) => e.type === 'file').map((e) => e.path);
        } catch {}
        const instructions = await readProjectInstructions(root).catch(() => '');
        const controller = new AbortController();
        req.on('aborted', () => controller.abort());
        res.on('close', () => { if (!res.writableEnded) controller.abort(); });

        let stream;
        if (model) {
          stream = await model({ prompt: body.prompt.trim(), mode: body.mode, history, file, projectFiles, instructions, signal: controller.signal });
        } else {
          const provider = getProvider();
          stream = await provider.streamResponse({ prompt: body.prompt.trim(), mode: body.mode, history, file, projectFiles, instructions, signal: controller.signal });
        }

        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Transfer-Encoding': 'chunked' });
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              if (line.startsWith('data: ') && line.slice(6) !== '[DONE]') {
                let event;
                try { event = JSON.parse(line.slice(6)); } catch { continue; }
                if (event.type === 'response.output_text.delta' && event.delta) res.write(event.delta);
                if (event.type === 'error') throw new Error('AI stream failed');
              }
            }
          }
          res.end();
        } catch (error) {
          if (!res.destroyed) res.destroy(error);
          else logger.error?.('AI stream failed:', error.message);
        }
        return;
      }

      // --- AI STATUS & SELECTION ---
      if (req.method === 'GET' && url.pathname === '/api/ai/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(await getAIStatus()));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/ai/provider') {
        const body = await readJson(req);
        const updated = setProvider(body.provider);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ current: updated }));
        return;
      }

      // --- WORKSPACE METADATA ---
      if (req.method === 'GET' && url.pathname === '/api/workspace') {
        const canonical = await realpath(root);
        const gitInfo = readGitStatus(root);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({
          path: canonical,
          name: path.basename(canonical),
          isGit: isGitWorkTree(root),
          branch: gitInfo.branch,
          isDemo: canonical === await realpath(demoWorkspace).catch(() => demoWorkspace),
        }));
        return;
      }

      // --- WORKSPACE SELECTION (OPEN FOLDER / OPEN FILE / NATIVE PICKER) ---
      if (req.method === 'POST' && url.pathname === '/api/workspace/pick') {
        const body = await readJson(req).catch(() => ({}));
        const mode = body.mode === 'file' ? 'file' : 'folder';
        const picked = await nativePick(mode);
        if (!picked) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ cancelled: true }));
          return;
        }
        // For a file selection, open its parent directory as the workspace and
        // return the file's path relative to that root so the UI can open it.
        if (mode === 'file') {
          const dir = path.dirname(picked);
          const canonical = await setActiveRoot(dir);
          agent.cancelActiveTask?.();
          const relative = path.relative(canonical, picked).split(path.sep).join('/');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ path: canonical, name: path.basename(canonical), openFile: relative }));
          return;
        }
        const canonical = await setActiveRoot(picked);
        agent.cancelActiveTask?.();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ path: canonical, name: path.basename(canonical) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/workspace/open') {
        const body = await readJson(req);
        const canonical = await setActiveRoot(body.path);
        agent.cancelActiveTask?.();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ path: canonical, name: path.basename(canonical) }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/workspace/reset') {
        const canonical = resetToDemoWorkspace();
        agent.cancelActiveTask?.();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ path: canonical, name: path.basename(canonical) }));
        return;
      }

      // --- FILE SYSTEM (READ) ---
      if (req.method === 'GET') {
        let data;
        if (url.pathname === '/api/tree') data = await listTree(root, url.searchParams.get('path') ?? '');
        else if (url.pathname === '/api/file') data = await readWorkspaceFile(root, url.searchParams.get('path'));
        else if (url.pathname === '/api/search') data = await projectSearch(root, url.searchParams.get('q') ?? '');
        else if (url.pathname === '/api/symbols') data = await symbolIndex(root);
        else if (url.pathname === '/api/instructions') data = await getProjectInstructions(root);
        else if (url.pathname === '/api/git') data = readGitStatus(root);
        else if (url.pathname === '/api/git/diff') data = { diff: readGitDiff(root, url.searchParams.get('file') ?? '') };
        else if (url.pathname === '/api/scripts') data = await readWorkspaceScripts(root);
        else {
          res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
        return;
      }

      // --- FILE SYSTEM (WRITE OPERATIONS) ---
      if (req.method === 'POST') {
        if (url.pathname === '/api/tree' || url.pathname === '/api/file') {
          res.writeHead(405, { Allow: 'GET', 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Only read-only API requests are supported' }));
          return;
        }
        let result;
        if (url.pathname === '/api/file/save') {
          const body = await readJson(req);
          result = await writeWorkspaceFile(root, body.path, body.content);
        } else if (url.pathname === '/api/file/create') {
          const body = await readJson(req);
          result = await createWorkspaceItem(root, body.path, body.type, body.content ?? '');
        } else if (url.pathname === '/api/file/rename') {
          const body = await readJson(req);
          result = await renameWorkspaceItem(root, body.oldPath, body.newPath);
        } else if (url.pathname === '/api/file/delete') {
          const body = await readJson(req);
          result = await deleteWorkspaceItem(root, body.path);
        } else if (url.pathname === '/api/instructions/save') {
          const body = await readJson(req, 32 * 1024);
          result = await saveProjectInstructions(root, body.content ?? '');
        } else if (url.pathname === '/api/replace/preview') {
          const body = await readJson(req);
          result = await previewReplaceInFile(root, body.path, body.find, body.replace);
        } else if (url.pathname === '/api/replace/apply') {
          const body = await readJson(req);
          result = await applyReplaceInFile(root, body.path, body.find, body.replace);
        } else if (url.pathname === '/api/run') {
          const body = await readJson(req);
          result = await executeWorkspaceScript(root, body.script);
        } else if (url.pathname === '/api/run/kill') {
          result = killRunningScript();
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Endpoint not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result));
        return;
      }

      res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Method not allowed' }));
    } catch (error) {
      logger.error?.('GUI API request error:', error.message);
      const status = error.status ?? 500;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: status === 500 ? 'Workspace request failed' : error.message }));
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createGuiServer();
  server.listen(4174, '127.0.0.1', () => console.log('GUI API server listening on http://127.0.0.1:4174'));
}
