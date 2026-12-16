import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompileResult, Diagnostic } from '@weapp-convertor/core';
import {
  createBrowserCompiler,
  exportZip as pack,
  importZip,
  decodeProject,
  type BrowserFiles,
} from '@weapp-convertor/host-browser';
import { PRESETS } from './presets';
export function App() {
  const [presetId, setPresetId] = useState(PRESETS[0]!.id);
  const [files, setFiles] = useState<BrowserFiles>(PRESETS[0]!.files);
  const [activeInputFile, setActiveInputFile] = useState('index.wxml');
  const [activeOutputFile, setActiveOutputFile] = useState('');
  const [migration, setMigration] = useState<'view' | 'component' | 'project'>('component');
  const [mode, setMode] = useState<'strict' | 'best-effort'>('best-effort');
  const [stateMode, setStateMode] = useState<'auto' | 'hooks' | 'store'>('auto');
  const [emitIR, setEmitIR] = useState(false);
  const [compiler] = useState(() => createBrowserCompiler());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CompileResult | null>(null);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const currentPreset = PRESETS.find((p) => p.id === presetId);
  const kind = currentPreset?.kind ?? 'project';
  const componentName = currentPreset?.componentName ?? 'ImportedProject';
  useEffect(() => () => compiler.close(), [compiler]);

  const runCompile = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError(null);
    try {
      const data = await compiler.compile(
        { kind, componentName, files, options: { migration, mode, stateMode, emitIR } },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      setResult(data);
      setActiveOutputFile((prev) =>
        data.files.some((f) => f.path === prev)
          ? prev
          : (data.files.find((f) => f.path.endsWith('View.tsx'))?.path ??
            data.files[0]?.path ??
            ''),
      );
    } catch (err) {
      if (ac.signal.aborted) return;
      setResult(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  }, [kind, componentName, compiler, files, migration, mode, stateMode, emitIR]);

  useEffect(() => {
    setLoading(true);
    const timer = setTimeout(() => {
      void runCompile();
    }, 250);
    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [runCompile]);

  const handlePresetChange = (nextId: string) => {
    const preset = PRESETS.find((p) => p.id === nextId);
    if (!preset) return;
    setPresetId(nextId);
    setFiles({ ...preset.files });
    setMigration(preset.kind === 'project' ? 'project' : 'component');
    setActiveInputFile(
      Object.keys(preset.files).find((path) => path.endsWith('.wxml')) ??
        Object.keys(preset.files)[0]!,
    );
  };

  const jumpToDiagnostic = (diag: Diagnostic) => {
    if (!diag.span) return;
    const targetFile = diag.span.file;
    if (Object.hasOwn(files, targetFile)) {
      setActiveInputFile(targetFile);
      requestAnimationFrame(() => {
        if (editorRef.current) {
          editorRef.current.focus();
          editorRef.current.setSelectionRange(diag.span!.start, diag.span!.end);
        }
      });
    }
  };

  const importFiles = async (list: FileList | null) => {
    if (!list?.length) return;
    try {
      const next =
        list.length === 1 && list[0]!.name.toLowerCase().endsWith('.zip')
          ? importZip(new Uint8Array(await list[0]!.arrayBuffer()))
          : decodeProject(
              Object.fromEntries(
                await Promise.all(
                  Array.from(list)
                    .filter(
                      (f) =>
                        !/(^|\/)(node_modules|\.git|miniprogram_npm|\.weapp-convertor)\//.test(
                          f.webkitRelativePath,
                        ),
                    )
                    .map(async (f) => [
                      f.webkitRelativePath || f.name,
                      new Uint8Array(await f.arrayBuffer()),
                    ]),
                ),
              ),
            );
      const entry = Object.keys(next).find((p) => p.endsWith('.wxml'));
      if (!entry) throw new Error('Missing WXML input');
      setFiles(next);
      setActiveInputFile(entry);
      setPresetId('import');
      setMigration('project');
    } catch (err) {
      setError(String(err));
    }
  };
  const selectedOutput = result?.files.find((f) => f.path === activeOutputFile);

  const exportZip = () => {
    try {
      downloadZip();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const downloadZip = () => {
    if (!result || result.files.length === 0) return;
    const bytes = pack(result.files);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${componentName.toLowerCase()}-rn.zip`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="layout">
      <header className="toolbar">
        <h1>weapp-convertor</h1>
        <label>
          Preset
          <select value={presetId} onChange={(e) => handlePresetChange(e.target.value)}>
            {!currentPreset && <option value="import">Imported project</option>}
            {PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <button onClick={() => document.getElementById('archive')?.click()}>Import ZIP</button>
        <input
          hidden
          id="archive"
          type="file"
          accept=".zip"
          onChange={(e) => void importFiles(e.target.files)}
        />
        <button onClick={() => document.getElementById('folder')?.click()}>Folder</button>
        <input
          hidden
          id="folder"
          type="file"
          multiple
          {...{ webkitdirectory: '' }}
          onChange={(e) => void importFiles(e.target.files)}
        />
        <label>
          Migration
          <select
            value={migration}
            disabled={kind === 'project'}
            onChange={(e) => setMigration(e.target.value as 'view' | 'component' | 'project')}
          >
            <option value="view">view</option>
            <option value="component">component</option>
            {kind === 'project' && <option value="project">project</option>}
          </select>
        </label>
        <label>
          Mode
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as 'strict' | 'best-effort')}
          >
            <option value="strict">strict</option>
            <option value="best-effort">best-effort</option>
          </select>
        </label>
        <label>
          State
          <select
            value={stateMode}
            onChange={(e) => setStateMode(e.target.value as 'auto' | 'hooks' | 'store')}
          >
            <option value="auto">auto</option>
            <option value="hooks">hooks</option>
            <option value="store">store</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={emitIR} onChange={(e) => setEmitIR(e.target.checked)} />
          IR
        </label>

        <button className="primary" onClick={() => void runCompile()} disabled={loading}>
          {loading ? 'Compiling...' : 'Compile'}
        </button>
        <button
          onClick={exportZip}
          disabled={loading || !result || result.files.length === 0}
          title="Download generated React Native files as a ZIP archive"
        >
          Export ZIP
        </button>
        {result && (
          <span className={`status-pill status-${result.status}`}>
            {result.status.toUpperCase()}
          </span>
        )}
      </header>

      <main className="panes">
        <section className="pane">
          <div className="tabs">
            {Object.keys(files).map((filePath) => (
              <button
                key={filePath}
                className={`tab ${activeInputFile === filePath ? 'active' : ''}`}
                onClick={() => setActiveInputFile(filePath)}
              >
                {filePath}
              </button>
            ))}
          </div>
          <textarea
            aria-label={activeInputFile}
            ref={editorRef}
            className="editor"
            spellCheck={false}
            value={String(
              typeof files[activeInputFile] === 'string' ? files[activeInputFile] : 'Binary asset',
            )}
            readOnly={typeof files[activeInputFile] !== 'string'}
            onChange={(e) => setFiles((prev) => ({ ...prev, [activeInputFile]: e.target.value }))}
          />
        </section>

        <section className="pane">
          <div className="tabs">
            {(result?.files ?? []).map((f) => (
              <button
                key={f.path}
                className={`tab ${activeOutputFile === f.path ? 'active' : ''}`}
                onClick={() => setActiveOutputFile(f.path)}
              >
                {f.path.replace(/^src\/generated\//, '')}
              </button>
            ))}
          </div>
          <pre className="code-view">
            {error
              ? 'Error: ' + error
              : selectedOutput?.content instanceof Uint8Array
                ? 'Binary asset'
                : (selectedOutput?.content ?? 'No output emitted.')}
          </pre>
        </section>
      </main>

      <footer className="bottom">
        <div className="bottom-panel">
          <h3>Diagnostics ({result?.diagnostics.length ?? 0})</h3>
          {result?.diagnostics.length === 0 && (
            <div style={{ fontSize: 12, color: '#3fb950' }}>No diagnostics.</div>
          )}
          {result?.diagnostics.map((d, idx) => (
            <button
              type="button"
              disabled={!d.span || !Object.hasOwn(files, d.span.file)}
              key={`${d.code}-${idx}`}
              className={`diag-item ${d.severity}`}
              onClick={() => jumpToDiagnostic(d)}
            >
              <strong>{d.code}</strong> [{d.severity}]{' '}
              {d.span ? `(${d.span.file}:${d.span.start}) ` : ''}
              {d.message}
            </button>
          ))}
        </div>

        <div className="bottom-panel">
          <h3>Feature Coverage</h3>
          {result && (
            <table className="cov-table">
              <thead>
                <tr>
                  <th>Area</th>
                  <th>Detected</th>
                  <th>Supported</th>
                  <th>Manual</th>
                  <th>Unsupported</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(result.manifest.coverage).map(([area, stats]) => (
                  <tr key={area}>
                    <td>{area}</td>
                    <td>{stats.detected}</td>
                    <td>{stats.supported}</td>
                    <td>{stats.partial}</td>
                    <td>{stats.manual}</td>
                    <td>{stats.unsupported}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </footer>
    </div>
  );
}
