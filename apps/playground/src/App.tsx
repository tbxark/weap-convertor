import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompilationManifest, Diagnostic } from '@weapp-convertor/core';
import { PRESETS } from './presets';
import { createZipArchive } from './zip';

interface ApiGeneratedFile {
  path: string;
  kind: 'code' | 'asset' | 'report' | 'config';
  content: string;
}

interface ApiCompileResponse {
  status: 'success' | 'partial' | 'failed';
  diagnostics: Diagnostic[];
  manifest: CompilationManifest;
  files: ApiGeneratedFile[];
  error?: string;
}

export function App() {
  const [presetId, setPresetId] = useState(PRESETS[0]!.id);
  const [files, setFiles] = useState<Record<string, string>>(PRESETS[0]!.files);
  const [activeInputFile, setActiveInputFile] = useState(Object.keys(PRESETS[0]!.files)[1]!);
  const [activeOutputFile, setActiveOutputFile] = useState('');
  const [migration, setMigration] = useState<'view' | 'component' | 'project'>('component');
  const [target, setTarget] = useState<string>('react-native');
  const [mode, setMode] = useState<'strict' | 'best-effort'>('strict');
  const [stateMode, setStateMode] = useState<'auto' | 'hooks' | 'store'>('auto');
  const [emitIR, setEmitIR] = useState(false);
  const [tier1, setTier1] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ApiCompileResponse | null>(null);

  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const currentPreset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0]!;

  const runCompile = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError(null);
    try {
      const effectiveMigration = currentPreset.kind === 'project' ? 'project' : migration;
      const resp = await fetch('/api/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({
          kind: currentPreset.kind,
          componentName: currentPreset.componentName,
          files,
          options: {
            migration: effectiveMigration,
            target,
            mode,
            stateMode,
            emitIR,
            tier1,
          },
        }),
      });
      const data = (await resp.json()) as ApiCompileResponse;
      if (!resp.ok) {
        throw new Error(data.error ?? `HTTP ${resp.status}`);
      }
      setResult(data);
      setActiveOutputFile((prev) =>
        data.files.some((f) => f.path === prev)
          ? prev
          : (data.files.find((f) => f.path.endsWith('View.tsx'))?.path ??
            data.files[0]?.path ??
            ''),
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [currentPreset, files, migration, target, mode, stateMode, emitIR, tier1]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void runCompile();
    }, 250);
    return () => clearTimeout(timer);
  }, [runCompile]);

  const handlePresetChange = (nextId: string) => {
    const preset = PRESETS.find((p) => p.id === nextId);
    if (!preset) return;
    setPresetId(nextId);
    setFiles({ ...preset.files });
    setMigration(preset.kind === 'project' ? 'project' : 'component');
    setActiveInputFile(Object.keys(preset.files)[0]!);
  };

  const jumpToDiagnostic = (diag: Diagnostic) => {
    if (!diag.span) return;
    const targetFile = diag.span.file;
    if (targetFile in files) {
      setActiveInputFile(targetFile);
      requestAnimationFrame(() => {
        if (editorRef.current) {
          editorRef.current.focus();
          editorRef.current.setSelectionRange(diag.span!.start, diag.span!.end);
        }
      });
    }
  };

  const selectedOutput = result?.files.find((f) => f.path === activeOutputFile);

  const exportZip = () => {
    if (!result || result.files.length === 0) return;
    const bytes = createZipArchive(result.files);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${currentPreset.componentName.toLowerCase()}-rn.zip`;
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
            {PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Target
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="react-native">react-native</option>
          </select>
        </label>
        <label>
          Migration
          <select
            value={currentPreset.kind === 'project' ? 'project' : migration}
            disabled={currentPreset.kind === 'project'}
            onChange={(e) => setMigration(e.target.value as 'view' | 'component' | 'project')}
          >
            <option value="view">view</option>
            <option value="component">component</option>
            <option value="project">project</option>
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
        <label title="Enable Tier 1 native adapters (slider, picker, MMKV, location, media, clipboard, network)">
          <input type="checkbox" checked={tier1} onChange={(e) => setTier1(e.target.checked)} />
          Tier 1
        </label>
        <button className="primary" onClick={() => void runCompile()} disabled={loading}>
          {loading ? 'Compiling...' : 'Compile'}
        </button>
        <button
          onClick={exportZip}
          disabled={!result || result.files.length === 0}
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
            ref={editorRef}
            className="editor"
            spellCheck={false}
            value={files[activeInputFile] ?? ''}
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
              ? `Error: ${error}\n\nStart local compiler server with: pnpm --filter @weapp-convertor/cli dev`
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
            <div
              key={`${d.code}-${idx}`}
              className={`diag-item ${d.severity}`}
              onClick={() => jumpToDiagnostic(d)}
            >
              <strong>{d.code}</strong> [{d.severity}]{' '}
              {d.span ? `(${d.span.file}:${d.span.start}) ` : ''}
              {d.message}
            </div>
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
