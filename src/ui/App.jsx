import { useEffect, useMemo, useState, useRef } from 'react';
import Editor from '@monaco-editor/react';

const icon = (name) => ({
  files: '▤', search: '⌕', git: '⑂', settings: '⚙', folder: '▰',
  chevron: '⌄', sparkle: '✳', shield: '⬡', play: '▷', close: '×',
  plus: '+', refresh: '↻', edit: '✎', trash: '🗑', save: '💾', terminal: '',
  check: '✓', alert: '⚠',
}[name] ?? '·');

function TreeNode({ item, depth = 0, selected, onSelect, onRename, onDelete }) {
  const [open, setOpen] = useState(depth === 0);
  const [children, setChildren] = useState(null);
  const [error, setError] = useState('');
  const isDir = item.type === 'directory';

  async function toggle() {
    if (!isDir) return onSelect(item.path);
    if (!children && !error) {
      try {
        const response = await fetch(`/api/tree?path=${encodeURIComponent(item.path)}`);
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'Could not load folder');
        setChildren(body);
      } catch (e) { setError(e.message); }
    }
    setOpen(!open);
  }

  return (
    <div className="tree-node-wrapper">
      <div className={`tree-row-container ${selected === item.path ? 'selected' : ''}`} style={{ '--depth': depth }}>
        <button className="tree-row" onClick={toggle} title={item.path}>
          <span className="tree-caret">{isDir ? (open ? '⌄' : '›') : ''}</span>
          <span className={isDir ? 'folder-icon' : 'file-icon'}>{isDir ? icon('folder') : '◦'}</span>
          <span className="tree-name">{item.name}</span>
          {!isDir && <span className="file-type">{item.name.split('.').at(-1)}</span>}
        </button>
        <div className="tree-item-actions">
          <button title="Rename" onClick={(e) => { e.stopPropagation(); onRename(item.path); }}>{icon('edit')}</button>
          <button title="Delete" onClick={(e) => { e.stopPropagation(); onDelete(item.path); }}>{icon('trash')}</button>
        </div>
      </div>
      {error && <div className="tree-error" style={{ paddingLeft: `${depth * 12 + 42}px` }}>{error}</div>}
      {isDir && open && children?.map((child) => (
        <TreeNode key={child.path} item={child} depth={depth + 1} selected={selected} onSelect={onSelect} onRename={onRename} onDelete={onDelete} />
      ))}
    </div>
  );
}

export default function App() {
  const [tree, setTree] = useState([]);
  const [git, setGit] = useState(null);
  const [workspace, setWorkspace] = useState(null);
  const [file, setFile] = useState(null);
  const [fileContent, setFileContent] = useState('');
  const [initialContent, setInitialContent] = useState('');
  const [openTabs, setOpenTabs] = useState([]); // [{ path }]
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [replaceWith, setReplaceWith] = useState('');
  const [instructions, setInstructions] = useState('');
  const [instructionsStatus, setInstructionsStatus] = useState('idle');
  const [saveStatus, setSaveStatus] = useState('saved'); // 'saved', 'dirty', 'saving', 'error'
  const [saveError, setSaveError] = useState('');
  const [diffView, setDiffView] = useState(null);
  const [scripts, setScripts] = useState({});
  const [selectedScript, setSelectedScript] = useState('test');
  const [scriptRunning, setScriptRunning] = useState(false);
  const [scriptOutput, setScriptOutput] = useState(null);
  const [aiStatus, setAiStatus] = useState({ current: 'ollama', available: [] });

  const [loading, setLoading] = useState({ tree: true, git: true, file: false });
  const [errors, setErrors] = useState({});
  const [chatTab, setChatTab] = useState('Ask');
  const [prompt, setPrompt] = useState('');
  const [messages, setMessages] = useState([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState('');
  const [chatAbort, setChatAbort] = useState(null);
  const [activePanel, setActivePanel] = useState('Explorer');

  // Modal dialog state for confirmations and prompts
  const [dialog, setDialog] = useState(null);

  const isDirty = useMemo(() => file && fileContent !== initialContent, [file, fileContent, initialContent]);

  useEffect(() => {
    loadTree();
    loadGit();
    loadWorkspace();
    loadScripts();
    loadAiStatus();
  }, []);

  async function loadTree() {
    setLoading((v) => ({ ...v, tree: true }));
    try {
      const r = await fetch('/api/tree');
      const b = await r.json();
      if (!r.ok) throw new Error(b.error);
      setTree(b);
    } catch (e) {
      setErrors((v) => ({ ...v, tree: e.message }));
    } finally {
      setLoading((v) => ({ ...v, tree: false }));
    }
  }

  async function loadGit() {
    setLoading((v) => ({ ...v, git: true }));
    try {
      const r = await fetch('/api/git');
      const b = await r.json();
      if (!r.ok) throw new Error(b.error);
      setGit(b);
    } catch (e) {
      setErrors((v) => ({ ...v, git: e.message }));
    } finally {
      setLoading((v) => ({ ...v, git: false }));
    }
  }

  async function loadWorkspace() {
    try {
      const r = await fetch('/api/workspace');
      if (r.ok) setWorkspace(await r.json());
    } catch {}
  }

  // Reload everything after the active workspace changes.
  async function refreshWorkspace(openFilePath = null) {
    setFile(null);
    setFileContent('');
    setDiffView(null);
    setMessages([]);
    setOpenTabs([]);
    setSearchResults(null);
    setInstructions('');
    await Promise.all([loadWorkspace(), loadTree(), loadGit(), loadScripts()]);
    if (openFilePath) openFile(openFilePath);
  }

  function closeTab(tabPath, e) {
    e?.stopPropagation();
    if (tabPath === file?.path && isDirty && !window.confirm('Discard unsaved changes?')) return;
    const remaining = openTabs.filter((t) => t.path !== tabPath);
    setOpenTabs(remaining);
    if (tabPath === file?.path) {
      const next = remaining.at(-1);
      if (next) openFile(next.path);
      else { setFile(null); setFileContent(''); }
    }
  }

  // --- PROJECT-WIDE SEARCH / REPLACE ---
  async function runProjectSearch() {
    if (searchQuery.trim().length < 2) return;
    setSearchBusy(true);
    try {
      const r = await fetch(`/api/search?q=${encodeURIComponent(searchQuery.trim())}`);
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Search failed');
      setSearchResults(b);
    } catch (err) {
      setSearchResults({ results: [], error: err.message });
    } finally {
      setSearchBusy(false);
    }
  }

  async function replaceInFile(targetPath) {
    if (!searchQuery.trim()) return;
    const ok = window.confirm(`Replace all "${searchQuery}" with "${replaceWith}" in ${targetPath}?`);
    if (!ok) return;
    try {
      const r = await fetch('/api/replace/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath, find: searchQuery, replace: replaceWith }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Replace failed');
      await runProjectSearch();
      if (file?.path === targetPath) openFile(targetPath);
      await loadGit();
    } catch (err) {
      alert(`Replace failed: ${err.message}`);
    }
  }

  // --- PROJECT INSTRUCTIONS (persistent memory / steering) ---
  async function loadInstructions() {
    try {
      const r = await fetch('/api/instructions');
      if (r.ok) { const b = await r.json(); setInstructions(b.content || ''); }
    } catch {}
  }

  async function saveInstructions() {
    setInstructionsStatus('saving');
    try {
      const r = await fetch('/api/instructions/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: instructions }),
      });
      if (!r.ok) throw new Error((await r.json()).error || 'Save failed');
      setInstructionsStatus('saved');
      setTimeout(() => setInstructionsStatus('idle'), 1500);
    } catch (err) {
      setInstructionsStatus('error');
      alert(`Save instructions failed: ${err.message}`);
    }
  }

  // Open a native OS picker to select any local project folder or a single file.
  async function pickWorkspace(mode) {
    try {
      const r = await fetch('/api/workspace/pick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Could not open picker');
      if (b.cancelled) return;
      await refreshWorkspace(b.openFile ?? null);
    } catch (err) {
      alert(`Open ${mode === 'file' ? 'File' : 'Folder'} failed: ${err.message}`);
    }
  }

  async function resetWorkspace() {
    try {
      const r = await fetch('/api/workspace/reset', { method: 'POST' });
      if (r.ok) await refreshWorkspace();
    } catch {}
  }

  async function loadScripts() {
    try {
      const r = await fetch('/api/scripts');
      if (r.ok) {
        const data = await r.json();
        setScripts(data.scripts || {});
        if (data.scripts && Object.keys(data.scripts).length > 0) {
          setSelectedScript(Object.keys(data.scripts)[0]);
        }
      }
    } catch {}
  }

  async function loadAiStatus() {
    try {
      const r = await fetch('/api/ai/status');
      if (r.ok) setAiStatus(await r.json());
    } catch {}
  }

  async function switchAiProvider(providerName) {
    try {
      const r = await fetch('/api/ai/provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: providerName }),
      });
      if (r.ok) {
        await loadAiStatus();
      }
    } catch {}
  }

  async function openFile(filePath) {
    if (isDirty) {
      const confirmDiscard = window.confirm(`You have unsaved changes in "${file.path}". Discard changes and open "${filePath}"?`);
      if (!confirmDiscard) return;
    }
    setDiffView(null);
    setLoading((v) => ({ ...v, file: true }));
    setErrors((v) => ({ ...v, file: '' }));
    try {
      const r = await fetch(`/api/file?path=${encodeURIComponent(filePath)}`);
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Could not open file');
      setFile(b);
      setFileContent(b.content);
      setInitialContent(b.content);
      setSaveStatus('saved');
      setOpenTabs((tabs) => tabs.some((t) => t.path === b.path) ? tabs : [...tabs, { path: b.path }]);
    } catch (e) {
      setErrors((v) => ({ ...v, file: e.message }));
    } finally {
      setLoading((v) => ({ ...v, file: false }));
    }
  }

  async function saveCurrentFile() {
    if (!file || saveStatus === 'saving') return;
    setSaveStatus('saving');
    setSaveError('');
    try {
      const r = await fetch('/api/file/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file.path, content: fileContent }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Failed to save file');
      setInitialContent(fileContent);
      setSaveStatus('saved');
      loadGit(); // Refresh git status after saving
    } catch (err) {
      setSaveStatus('error');
      setSaveError(err.message);
    }
  }

  // Ctrl+S / Cmd+S shortcut
  useEffect(() => {
    function handleKeyDown(e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentFile();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [file, fileContent, saveStatus]);

  function handleCreatePrompt(type) {
    const name = window.prompt(`Enter new ${type} name (relative to workspace):`);
    if (!name || !name.trim()) return;
    createItem(name.trim(), type);
  }

  async function createItem(relPath, type) {
    try {
      const r = await fetch('/api/file/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: relPath, type }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Could not create item');
      await loadTree();
      await loadGit();
      if (type === 'file') openFile(relPath);
    } catch (err) {
      alert(`Create failed: ${err.message}`);
    }
  }

  function handleRenamePrompt(oldPath) {
    const newName = window.prompt(`Rename "${oldPath}" to:`, oldPath);
    if (!newName || !newName.trim() || newName.trim() === oldPath) return;
    renameItem(oldPath, newName.trim());
  }

  async function renameItem(oldPath, newPath) {
    try {
      const r = await fetch('/api/file/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPath, newPath }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Could not rename');
      await loadTree();
      await loadGit();
      if (file?.path === oldPath) {
        setFile((prev) => prev ? { ...prev, path: newPath } : null);
      }
    } catch (err) {
      alert(`Rename failed: ${err.message}`);
    }
  }

  function handleDeletePrompt(filePath) {
    const ok = window.confirm(`Are you sure you want to delete "${filePath}"?\nThis permanently removes it from the selected project folder.`);
    if (!ok) return;
    deleteItem(filePath);
  }

  async function deleteItem(filePath) {
    try {
      const r = await fetch('/api/file/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Could not delete item');
      await loadTree();
      await loadGit();
      if (file?.path === filePath) {
        setFile(null);
        setFileContent('');
      }
    } catch (err) {
      alert(`Delete failed: ${err.message}`);
    }
  }

  async function viewGitDiff(filePath = '') {
    try {
      const r = await fetch(`/api/git/diff?file=${encodeURIComponent(filePath)}`);
      const b = await r.json();
      if (r.ok) {
        setDiffView(b.diff || '(No diff changes detected in tracked files)');
      }
    } catch (err) {
      setDiffView(`Failed to load diff: ${err.message}`);
    }
  }

  async function runScript(scriptName) {
    const ok = window.confirm(`Execute script: "npm ${scriptName === 'test' ? 'test' : `run ${scriptName}`}" inside the sandboxed workspace?`);
    if (!ok) return;
    setScriptRunning(true);
    setScriptOutput(null);
    try {
      const r = await fetch('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ script: scriptName }),
      });
      const b = await r.json();
      if (!r.ok) throw new Error(b.error || 'Script execution failed');
      setScriptOutput(b);
      loadGit();
    } catch (err) {
      setScriptOutput({ exitCode: 1, stderr: err.message, stdout: '', command: `npm run ${scriptName}`, durationMs: 0 });
    } finally {
      setScriptRunning(false);
    }
  }

  async function stopScript() {
    try {
      await fetch('/api/run/kill', { method: 'POST' });
    } catch {}
  }

  const language = useMemo(() => {
    const ext = file?.path.split('.').at(-1);
    return ({ js: 'javascript', mjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', json: 'json', css: 'css', html: 'html', md: 'markdown', yml: 'yaml', yaml: 'yaml' })[ext] ?? 'plaintext';
  }, [file]);

  async function submitDemo(e) {
    e.preventDefault();
    if (!prompt.trim() || chatLoading) return;
    const question = prompt.trim();
    const prior = messages.slice(-12);
    setPrompt('');
    setChatError('');
    setChatLoading(true);
    setMessages((items) => [...items, { role: 'user', text: question }, { role: 'assistant', text: '' }]);
    const controller = new AbortController();
    setChatAbort(controller);
    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: chatTab, prompt: question, filePath: file?.path, history: prior }),
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error || 'AI request failed');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const delta = decoder.decode(value, { stream: true });
        setMessages((items) => {
          const next = [...items];
          next[next.length - 1] = { ...next[next.length - 1], text: next[next.length - 1].text + delta };
          return next;
        });
      }
    } catch (error) {
      if (error.name !== 'AbortError') {
        setChatError(error.message);
        setMessages((items) => items.at(-1)?.text ? items : items.slice(0, -1));
      }
    } finally {
      setChatLoading(false);
      setChatAbort(null);
    }
  }

  return (
    <div className="studio">
      <header className="titlebar">
        <div className="brand">
          <div className="brand-mark">A<span>✳</span></div>
          <div><strong>AI Coding Studio</strong><small>LOCAL STUDIO</small></div>
        </div>

        <div className="workspace-pill" title={`Canonical: ${workspace?.path ?? 'demo-workspace'}`}>
          <span className="pulse-dot" />
          <span>{workspace?.name ?? 'demo-workspace'}</span>
          <span className="branch-badge">⑂ {git?.branch || 'feature/agent-demo'}</span>
        </div>
        <div className="workspace-open-actions">
          <button className="ws-open-btn" title="Open a local project folder" onClick={() => pickWorkspace('folder')}>{icon('folder')} Open Folder</button>
          <button className="ws-open-btn" title="Open a single file" onClick={() => pickWorkspace('file')}>{icon('files')} Open File</button>
          {workspace && !workspace.isDemo && (
            <button className="ws-open-btn ws-reset-btn" title="Return to the bundled demo workspace" onClick={resetWorkspace}>↩ Demo</button>
          )}
        </div>

        <div className="title-actions">
          <div className="ai-selector-pill">
            <span className="ai-pill-label">Provider:</span>
            <select
              value={aiStatus.current}
              onChange={(e) => switchAiProvider(e.target.value)}
              className="ai-select"
              title="Select AI Provider"
            >
              <option value="ollama">⬢ Local Ollama {aiStatus.ollamaReady ? '(Ready)' : '(Offline)'}</option>
              <option value="mock">✳ Mock AI (Simulated Offline)</option>
              {aiStatus.hasApiKey && <option value="openai">☁ OpenAI API (Cloud)</option>}
            </select>
          </div>
          <span className="security-label"><span>⬡</span> Local Sandbox</span>
          <button className="avatar">KS</button>
        </div>
      </header>

      <div className="main-layout">
        <nav className="activitybar" aria-label="Workspace panels">
          {[
            ['files', 'Explorer'],
            ['search', 'Search'],
            ['git', 'Source control'],
            ['play', 'Run & Test'],
            ['sparkle', 'Instructions'],
          ].map(([key, label]) => (
            <button
              key={key}
              className={`activity-button ${activePanel === label ? 'active' : ''}`}
              title={label}
              onClick={() => { setActivePanel(label); if (label === 'Instructions') loadInstructions(); }}
            >
              {icon(key)}
            </button>
          ))}
          <div className="activity-spacer" />
          <button className="activity-button" title="Settings" onClick={() => alert('Settings: Restricted local developer environment.')}>
            {icon('settings')}
          </button>
        </nav>

        <aside className="sidebar">
          {activePanel === 'Explorer' && (
            <>
              <div className="sidebar-heading">
                <span>EXPLORER</span>
                <div className="explorer-header-actions">
                  <button title="New File" onClick={() => handleCreatePrompt('file')}>{icon('plus')} File</button>
                  <button title="New Folder" onClick={() => handleCreatePrompt('directory')}>{icon('plus')} Folder</button>
                  <button title="Open Project Folder" onClick={() => pickWorkspace('folder')}>{icon('folder')} Open</button>
                  <button title="Refresh Explorer" onClick={loadTree}>{icon('refresh')}</button>
                </div>
              </div>
              <div className="workspace-root"><span>⌄</span> {workspace?.name?.toUpperCase() ?? 'DEMO-WORKSPACE'} <span className="root-lock">⌑</span></div>
              {loading.tree && <div className="side-state"><span className="spinner" /> Loading workspace…</div>}
              {errors.tree && <div className="error-card">{errors.tree}<button onClick={loadTree}>Retry</button></div>}
              {!loading.tree && !errors.tree && (
                <div className="tree-list">
                  {tree.map((item) => (
                    <TreeNode
                      key={item.path}
                      item={item}
                      selected={file?.path}
                      onSelect={openFile}
                      onRename={handleRenamePrompt}
                      onDelete={handleDeletePrompt}
                    />
                  ))}
                </div>
              )}
              <div className="workspace-note">
                <span>◈</span>
                <div>
                  <b>Sandboxed workspace</b>
                  <small>Editing and execution are confined strictly to the selected project folder.</small>
                </div>
              </div>
            </>
          )}

          {activePanel === 'Source control' && (
            <div className="git-panel-content">
              <div className="sidebar-heading">
                <span>SOURCE CONTROL</span>
                <button title="Refresh Git" onClick={loadGit}>{icon('refresh')}</button>
              </div>
              <div className="git-branch-info">
                <span>⑂ Branch:</span> <b>{git?.branch || 'feature/agent-demo'}</b>
              </div>
              <div className="git-actions-row">
                <button className="git-diff-btn" onClick={() => viewGitDiff()}>View Workspace Diff</button>
              </div>
              <div className="git-section-title">
                CHANGES ({git?.entries?.length ?? 0})
              </div>
              {git?.clean ? (
                <div className="git-clean-state">Working tree clean. No uncommitted modifications.</div>
              ) : (
                <div className="git-entries-list">
                  {git?.entries?.map((entry) => (
                    <div key={entry.file} className="git-entry-row" onClick={() => { openFile(entry.file); viewGitDiff(entry.file); }}>
                      <span className={`git-status-badge status-${entry.status.toLowerCase()}`}>{entry.status}</span>
                      <span className="git-file-name" title={entry.file}>{entry.file}</span>
                      <button className="git-row-diff" title="Diff">diff</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activePanel === 'Run & Test' && (
            <div className="run-panel-content">
              <div className="sidebar-heading">
                <span>RUN & TEST</span>
                <button title="Refresh Scripts" onClick={loadScripts}>{icon('refresh')}</button>
              </div>
              <div className="run-box">
                <label className="run-label">Allowed Workspace Script:</label>
                <select
                  className="script-select"
                  value={selectedScript}
                  onChange={(e) => setSelectedScript(e.target.value)}
                  disabled={scriptRunning}
                >
                  {Object.keys(scripts).map((s) => (
                    <option key={s} value={s}>{s} ({scripts[s]})</option>
                  ))}
                </select>
                <div className="command-preview">
                  <small>Command Preview:</small>
                  <code>npm {selectedScript === 'test' ? 'test' : `run ${selectedScript}`}</code>
                </div>
                <div className="run-btn-row">
                  <button
                    className="run-execute-btn"
                    onClick={() => runScript(selectedScript)}
                    disabled={scriptRunning || !selectedScript}
                  >
                    {scriptRunning ? 'Running…' : '▶ Execute Script'}
                  </button>
                  {scriptRunning && (
                    <button className="run-kill-btn" onClick={stopScript}>■ Stop</button>
                  )}
                </div>
              </div>

              {scriptOutput && (
                <div className="run-terminal-output">
                  <div className="terminal-header">
                    <span>STATUS: {scriptOutput.exitCode === 0 ? '✓ SUCCESS (Code 0)' : `✖ FAILED (Code ${scriptOutput.exitCode})`}</span>
                    <small>{scriptOutput.durationMs}ms</small>
                  </div>
                  <pre className="terminal-body">
                    {scriptOutput.stdout || ''}
                    {scriptOutput.stderr || ''}
                    {!scriptOutput.stdout && !scriptOutput.stderr && '(No console output produced)'}
                  </pre>
                </div>
              )}
            </div>
          )}

          {activePanel === 'Search' && (
            <div className="search-panel-content">
              <div className="sidebar-heading"><span>SEARCH</span></div>
              <div className="search-box">
                <input
                  className="search-input"
                  placeholder="Find in project…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') runProjectSearch(); }}
                />
                <input
                  className="search-input"
                  placeholder="Replace with… (optional)"
                  value={replaceWith}
                  onChange={(e) => setReplaceWith(e.target.value)}
                />
                <button className="search-run-btn" onClick={runProjectSearch} disabled={searchBusy || searchQuery.trim().length < 2}>
                  {searchBusy ? 'Searching…' : 'Search'}
                </button>
              </div>
              {searchResults?.error && <div className="error-card">{searchResults.error}</div>}
              {searchResults && !searchResults.error && (
                <div className="search-results">
                  <div className="search-summary">{searchResults.results.length} match{searchResults.results.length === 1 ? '' : 'es'} · {searchResults.filesScanned} files{searchResults.capped ? ' (capped)' : ''}</div>
                  {searchResults.results.map((m, i) => (
                    <div key={i} className="search-result-row" onClick={() => openFile(m.file)} title={`${m.file}:${m.line}`}>
                      <span className="search-file">{m.file}:{m.line}</span>
                      <code className="search-snippet">{m.text}</code>
                      {replaceWith !== '' && (
                        <button className="search-replace-btn" onClick={(e) => { e.stopPropagation(); replaceInFile(m.file); }}>replace in file</button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activePanel === 'Instructions' && (
            <div className="instructions-panel-content">
              <div className="sidebar-heading">
                <span>PROJECT INSTRUCTIONS</span>
                <button title="Reload" onClick={loadInstructions}>{icon('refresh')}</button>
              </div>
              <div className="instructions-help">
                Saved to <code>.studio/instructions.md</code> and sent to the AI as project conventions (chat + agent edits).
              </div>
              <textarea
                className="instructions-editor"
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="e.g. Use 2-space indentation. Prefer named exports. Keep functions pure where possible."
                rows={16}
              />
              <button className="instructions-save-btn" onClick={saveInstructions} disabled={instructionsStatus === 'saving'}>
                {instructionsStatus === 'saving' ? 'Saving…' : instructionsStatus === 'saved' ? '✓ Saved' : 'Save Instructions'}
              </button>
            </div>
          )}
        </aside>

        <main className="editor-area">
          <div className="tabbar">
            {diffView ? (
              <div className="file-tab">
                <span className="tab-dot">⑂</span>
                <span>Git Diff Preview</span>
                <button onClick={() => setDiffView(null)} title="Close Diff">×</button>
              </div>
            ) : openTabs.length ? (
              <div className="tab-strip">
                {openTabs.map((t) => {
                  const active = t.path === file?.path;
                  const dirty = active && isDirty;
                  return (
                    <div
                      key={t.path}
                      className={`file-tab ${active ? 'active-tab' : ''}`}
                      onClick={() => { if (!active) openFile(t.path); }}
                      title={t.path}
                    >
                      <span className={`tab-dot ${dirty ? 'dirty-dot' : ''}`}>{dirty ? '●' : '◦'}</span>
                      <span className="tab-label">{t.path.split('/').at(-1)}</span>
                      <button onClick={(e) => closeTab(t.path, e)} title="Close">×</button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty-tab">Welcome</div>
            )}
            <div className="editor-tab-actions">
              {file && !diffView && (
                <button
                  className={`save-button ${isDirty ? 'is-dirty' : ''}`}
                  onClick={saveCurrentFile}
                  title="Save (Ctrl+S)"
                >
                  {icon('save')} {saveStatus === 'saving' ? 'Saving…' : 'Save'}
                </button>
              )}
              {saveStatus === 'error' && <span className="save-err-text">{saveError}</span>}
            </div>
          </div>

          <div className="editor-content">
            {diffView ? (
              <div className="diff-container">
                <div className="diff-header">
                  <span>GIT DIFF VIEWER</span>
                  <button onClick={() => setDiffView(null)}>Close Diff</button>
                </div>
                <pre className="diff-content">{diffView}</pre>
              </div>
            ) : (
              <>
                {loading.file && <div className="center-state"><span className="spinner" /> Opening file…</div>}
                {errors.file && <div className="center-state error-text">{errors.file}</div>}
                {!loading.file && !errors.file && file && (
                  <Editor
                    height="100%"
                    path={file.path}
                    language={language}
                    value={fileContent}
                    onChange={(val) => setFileContent(val ?? '')}
                    theme="vs-dark"
                    options={{
                      readOnly: false,
                      minimap: { enabled: true },
                      fontSize: 13,
                      fontFamily: 'Cascadia Code, Consolas, monospace',
                      lineNumbers: 'on',
                      scrollBeyondLastLine: false,
                      automaticLayout: true,
                      renderLineHighlight: 'line',
                      padding: { top: 16 },
                    }}
                  />
                )}
                {!loading.file && !errors.file && !file && (
                  <div className="welcome">
                    <div className="welcome-orb"><span>✳</span><i /></div>
                    <div className="eyebrow">GENERAL-PURPOSE AI CODING STUDIO</div>
                    <h1>Build with clarity.</h1>
                    <p>Edit code, create files, inspect git changes, and run tests in a secure local workspace.</p>
                    <div className="quick-cards">
                      <div onClick={() => openFile('calculator.mjs')}>
                        <span className="quick-icon violet">⌘</span>
                        <b>Open & Edit Files</b>
                        <small>Click to open calculator.mjs and test inline code editing.</small>
                      </div>
                      <div onClick={() => setActivePanel('Run & Test')}>
                        <span className="quick-icon green">▷</span>
                        <b>Run Local Tests</b>
                        <small>Safely execute npm test in an approval-gated sandbox.</small>
                      </div>
                    </div>
                    <div className="welcome-foot">
                      <span className="shield-mini">⬡</span> Milestone 1 Active <span className="foot-sep">·</span> Local test workspace only
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <footer className="statusbar">
            <div className="status-left">
              <span className="branch-status">⑂ {loading.git ? 'Loading Git…' : git?.branch ?? 'Git unavailable'}</span>
              <span className="change-count">◉ {git ? git.entries?.length : '—'}</span>
              <span className="status-path">{git?.clean ? 'Clean' : `${git?.entries?.length} modified`}</span>
              {isDirty && <span className="dirty-indicator">● Unsaved Changes (Ctrl+S to save)</span>}
            </div>
            <div className="status-right">
              <span>{file ? language : 'Studio v0.3.0'}</span>
              <span>UTF-8</span>
              <span>AI: {aiStatus.current === 'mock' ? 'Mock (Simulated)' : aiStatus.current === 'ollama' ? `Ollama ${aiStatus.model || ''}`.trim() : 'OpenAI'}</span>
              <span className="status-security">⬡ Sandboxed Workspace</span>
            </div>
          </footer>
        </main>

        <aside className="chat-panel">
          <div className="chat-heading">
            <div className="chat-title-icon">✳</div>
            <div>
              <b>Studio Assistant</b>
              <small>{aiStatus.current === 'mock' ? 'Mock AI (Deterministic Offline)' : aiStatus.current === 'ollama' ? `Local Ollama · ${aiStatus.model || 'qwen2.5-coder:1.5b'}` : 'OpenAI Provider'}</small>
            </div>
          </div>
          <div className={`mode-banner ${aiStatus.current === 'mock' ? 'mock-mode' : ''}`}>
            <span>◈</span>
            <div>
              <b>{aiStatus.current === 'mock' ? 'Simulated AI Response (Mock)' : aiStatus.current === 'ollama' ? 'Local Offline AI (Ollama)' : 'Read-only Cloud AI'}</b>
              <small>
                {aiStatus.current === 'mock'
                  ? 'Zero-cost offline test provider. Deterministic output for UI validation.'
                  : aiStatus.current === 'ollama'
                  ? 'Runs fully on your machine. No cloud, no API keys. Only the selected file is shared with the model.'
                  : 'Tool-free model access. Only selected demo file is shared.'}
              </small>
            </div>
          </div>
          <div className="chat-tabs">
            <button className={chatTab === 'Ask' ? 'selected' : ''} onClick={() => setChatTab('Ask')}>Ask</button>
            <button className={chatTab === 'Audit' ? 'selected' : ''} onClick={() => setChatTab('Audit')}>Audit</button>
            <span className="read-only-chip">{aiStatus.current.toUpperCase()}</span>
          </div>
          <div className="chat-scroll">
            {messages.length === 0 ? (
              <div className="chat-empty">
                <div className="chat-spark">✳</div>
                <h2>{chatTab === 'Ask' ? 'Ask about your code' : 'Review your codebase'}</h2>
                <p>{chatTab === 'Ask' ? 'Get oriented with questions about code or structure.' : 'Select a file, then review it for correctness and edge cases.'}</p>
                {(chatTab === 'Ask' ? ['What does this project do?', 'Explain the calculator module'] : ['Look for reliability issues', 'Review input handling']).map((q) => (
                  <button className="suggestion" key={q} onClick={() => setPrompt(q)}>
                    <span>✧</span>{q}<span className="suggest-arrow">↗</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="messages">
                {messages.map((m, i) => (
                  <div key={i} className={`message ${m.role}`}>
                    <span className="message-avatar">{m.role === 'user' ? 'KS' : '✳'}</span>
                    <div>
                      <b>{m.role === 'user' ? 'You' : (aiStatus.current === 'mock' ? 'Studio Assistant (Mock)' : aiStatus.current === 'ollama' ? 'Studio Assistant (Local)' : 'Studio Assistant')}</b>
                      <p style={{ whiteSpace: 'pre-wrap' }}>{m.text}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          {chatError && <div className="error-card">{chatError}</div>}
          <form className="composer" onSubmit={submitDemo}>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={`Ask about ${file?.path ?? 'the demo workspace'}…`}
              rows={3}
              disabled={chatLoading}
            />
            <div className="composer-bottom">
              <span><span className="composer-lock">▣</span> {file ? file.path : 'No file selected'} · {chatTab}</span>
              {chatLoading ? (
                <button type="button" onClick={() => chatAbort?.abort()} title="Cancel response">×</button>
              ) : (
                <button type="submit" title="Send" disabled={!prompt.trim()}>{icon('play')}</button>
              )}
            </div>
          </form>
          <div className="chat-disclaimer">
            {aiStatus.current === 'mock' ? 'Mock provider active: No network calls or API costs.' : aiStatus.current === 'ollama' ? 'Local Ollama active: runs offline on your machine, no API costs.' : 'Responses API active.'}
          </div>
        </aside>
      </div>
    </div>
  );
}
