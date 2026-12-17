import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  COMPILER_VERSION,
  DiagnosticCodes,
  hasPathTraversal,
  MemoryVirtualFileSystem,
  normalizePosixPath,
  sha256,
  stableStringify,
  type CheckStatus,
  type CompileOptions,
  type ConvertDependency,
  type ConvertDepsMode,
  type ConvertEmit,
  type ConvertInputs,
  type ConvertJsonRole,
  type ConvertKind,
  type GeneratedFile,
  type MigrationStrategy,
  type MigrationTask,
  type SourceTsConfigFlags,
} from '@weapp-convertor/core';
import { convertUnit, createHostShell } from '@weapp-convertor/compiler';
import { convertPath, findProject, miniprogramRootOf, type ConvertPathResult } from './convert.js';
import { unifiedDiff } from './text-diff.js';

const execFileAsync = promisify(execFile);

export const WORKSPACE_DIR = 'migration/workspace';

export class WorkspaceError extends Error {
  readonly code: string;
  readonly options: string[];
  constructor(
    message: string,
    code: string = DiagnosticCodes.WORKSPACE_STATE,
    options: string[] = [],
  ) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
    this.options = options;
  }
}

export type UnitProgress = 'pending' | 'generated' | 'integrated' | 'verified';

export interface WorkspaceConfig {
  schemaVersion: 1;
  id: string;
  /** VFS root of the MiniProgram, relative to the target root. `local.json` may override it. */
  sourceRoot: string;
  host: 'existing' | 'expo';
  /** Serializable compile options used for every conversion. */
  options: Partial<CompileOptions>;
  defaults: { emit: ConvertEmit; deps: ConvertDepsMode };
}

export interface UnitRecord {
  schemaVersion: 1;
  id: string;
  kind: ConvertKind;
  entry: string;
  /** Earlier entries of a renamed unit. */
  aliases: string[];
  progress: UnitProgress;
  /** Strategy of the accepted version. Later conversions keep it unless overridden. */
  strategy?: MigrationStrategy;
  /** Accepted history version, or null before the first acceptance. */
  accepted: string | null;
  candidates: string[];
}

export interface StoredFile {
  path: string;
  sha256: string;
  kind: GeneratedFile['kind'];
}

export interface ConvertRequestRecord {
  kind: ConvertKind;
  input: string;
  emit: ConvertEmit;
  deps: ConvertDepsMode;
  part?: string;
  role?: ConvertJsonRole;
  template?: string;
  strategy?: MigrationStrategy;
}

export interface CandidateRecord {
  schemaVersion: 1;
  id: string;
  unitId: string;
  entry: string;
  request: ConvertRequestRecord;
  /** History version the candidate was generated against. */
  parent: string | null;
  status: 'success' | 'partial';
  compilerVersion: string;
  configHash: string;
  options: Partial<CompileOptions>;
  miniprogramRoot?: string;
  inputs: ConvertInputs;
  dependencies: ConvertDependency[];
  tasks: MigrationTask[];
  files: StoredFile[];
  /** Hashes of mapped host targets when the candidate was generated. */
  targetFingerprint: Record<string, string | null>;
  createdAt: string;
}

export interface MappingFile {
  unitId: string;
  files: {
    generated: string;
    targets?: string[];
    disposition?: 'omitted';
    reason?: string;
  }[];
}

export interface ChecksFile {
  checks?: Record<string, CheckStatus>;
  evidence?: string[];
  resolved?: { task: string; evidence: string }[];
  /** Target hashes observed when the checks ran. Acceptance fails if targets changed since. */
  targetHashes?: Record<string, string>;
}

export interface HistoryRecord {
  schemaVersion: 1;
  id: string;
  unitId: string;
  parent: string | null;
  candidateId: string;
  entry: string;
  request: ConvertRequestRecord;
  compilerVersion: string;
  configHash: string;
  options: Partial<CompileOptions>;
  miniprogramRoot?: string;
  inputs: ConvertInputs;
  dependencies: ConvertDependency[];
  files: StoredFile[];
  mapping: MappingFile;
  /** Host target hashes right after integration. */
  targets: Record<string, string>;
  checks: ChecksFile;
  unresolvedBlocking: string[];
  acceptedAt: string;
}

const NON_SERIALIZABLE = ['cache', 'fs', 'plugins', 'targets', 'signal'] as const;

export function serializableOptions(options: Partial<CompileOptions>): Partial<CompileOptions> {
  const copy: Record<string, unknown> = { ...options };
  for (const key of NON_SERIALIZABLE) delete copy[key];
  for (const [key, value] of Object.entries(copy)) if (value === undefined) delete copy[key];
  return JSON.parse(JSON.stringify(copy)) as Partial<CompileOptions>;
}

const shortHash = (value: unknown) => sha256(stableStringify(value)).slice(0, 16);
const unitKey = (id: string) => sha256(id).slice(0, 16);
const now = () => new Date().toISOString();

async function exists(file: string): Promise<boolean> {
  return fs
    .lstat(file)
    .then(() => true)
    .catch(() => false);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new WorkspaceError('Invalid workspace record ' + file + ': ' + String(error));
  }
}

/** Writes through a temporary file and rename so readers never see partial records. */
async function writeAtomic(file: string, content: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmp, content);
  await fs.rename(tmp, file);
}

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export class Workspace {
  readonly targetRoot: string;
  readonly dir: string;
  readonly config: WorkspaceConfig;
  readonly sourceRoot: string;
  /** Directory unit entries are relative to: the source root plus `miniprogramRoot`. */
  readonly sourceDir: string;

  private constructor(
    targetRoot: string,
    config: WorkspaceConfig,
    sourceRoot: string,
    sourceDir: string,
  ) {
    this.targetRoot = targetRoot;
    this.dir = path.join(targetRoot, WORKSPACE_DIR);
    this.config = config;
    this.sourceRoot = sourceRoot;
    this.sourceDir = sourceDir;
  }

  static async open(target: string): Promise<Workspace> {
    // workspace.json stores the source root relative to the real target path.
    const targetRoot = await fs.realpath(path.resolve(target)).catch(() => path.resolve(target));
    const config = await readJson<WorkspaceConfig>(
      path.join(targetRoot, WORKSPACE_DIR, 'workspace.json'),
    );
    if (!config || config.schemaVersion !== 1)
      throw new WorkspaceError('No migration workspace at ' + targetRoot + '. Run init first');
    const local = await readJson<{ sourceRoot?: string }>(
      path.join(targetRoot, WORKSPACE_DIR, 'local.json'),
    );
    const configured = path.resolve(targetRoot, local?.sourceRoot ?? config.sourceRoot);
    const sourceRoot = await fs.realpath(configured).catch(() => configured);
    if (!(await fs.stat(sourceRoot).catch(() => undefined))?.isDirectory())
      throw new WorkspaceError(
        'Workspace source root is missing: ' +
          sourceRoot +
          '. Set "sourceRoot" in ' +
          path.join(WORKSPACE_DIR, 'local.json'),
      );
    const mp = config.options.miniprogramRoot ?? (await miniprogramRootOf(sourceRoot));
    if (mp) {
      const normMp = normalizePosixPath(mp);
      if (hasPathTraversal(normMp) || path.isAbsolute(mp)) {
        throw new WorkspaceError(
          'Workspace miniprogramRoot must stay inside sourceRoot: ' + mp,
          'MP7001',
        );
      }
      const joined = path.resolve(sourceRoot, normMp);
      if (!inside(sourceRoot, joined)) {
        throw new WorkspaceError(
          'Workspace miniprogramRoot escapes sourceRoot: ' + mp,
          'MP7001',
        );
      }
      return new Workspace(targetRoot, config, sourceRoot, joined);
    }
    return new Workspace(targetRoot, config, sourceRoot, sourceRoot);
  }

  // --- storage ---------------------------------------------------------------------------------

  private objectPath(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new WorkspaceError('Invalid object hash: ' + hash, 'MP7001');
    }
    return path.join(this.dir, 'objects', hash.slice(0, 2), hash);
  }

  async putObject(content: string | Uint8Array): Promise<string> {
    const hash = sha256(content);
    const file = this.objectPath(hash);
    // A corrupted object is rewritten rather than trusted.
    if (!(await this.getObject(hash))) await writeAtomic(file, content);
    return hash;
  }

  /** Returns the object bytes, or undefined when missing or corrupted. */
  async getObject(hash: string): Promise<Uint8Array | undefined> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
    const bytes = await fs.readFile(this.objectPath(hash)).catch(() => undefined);
    return bytes && sha256(new Uint8Array(bytes)) === hash ? new Uint8Array(bytes) : undefined;
  }

  private unitFile(id: string) {
    return path.join(this.dir, 'units', unitKey(id) + '.json');
  }

  async units(): Promise<UnitRecord[]> {
    const dir = path.join(this.dir, 'units');
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const records: UnitRecord[] = [];
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const record = await readJson<UnitRecord>(path.join(dir, name));
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.id.localeCompare(b.id));
  }

  async unit(idOrAlias: string): Promise<UnitRecord | undefined> {
    const direct = await readJson<UnitRecord>(this.unitFile(idOrAlias));
    if (direct) return direct;
    // A renamed unit keeps its ID but answers to its current and earlier entries.
    const names = (u: UnitRecord, entry: string) => [
      `${u.kind}:${entry}`,
      `${u.kind}:${entry.replace(/\.wxml$/, '')}`,
    ];
    return (await this.units()).find((u) =>
      [u.entry, ...u.aliases].some((entry) => names(u, entry).includes(idOrAlias)),
    );
  }

  private async saveUnit(record: UnitRecord) {
    await writeAtomic(this.unitFile(record.id), JSON.stringify(record, null, 2) + '\n');
  }

  async candidate(id: string): Promise<CandidateRecord | undefined> {
    if (!/^c[0-9a-f]{16}$/.test(id)) return undefined;
    return readJson<CandidateRecord>(path.join(this.dir, 'candidates', id + '.json'));
  }

  async history(unitId: string, id: string | null): Promise<HistoryRecord | undefined> {
    if (!id || !/^h[0-9a-f]{16}$/.test(id)) return undefined;
    return readJson<HistoryRecord>(path.join(this.dir, 'history', unitKey(unitId), id + '.json'));
  }

  /**
   * Serializes writers across processes. A lock left by a process that no longer runs on this
   * host is recovered; other locks are waited for and then reported.
   */
  async withLock<T>(task: () => Promise<T>, timeoutMs = 10_000): Promise<T> {
    const lock = path.join(this.dir, 'lock');
    const owner = path.join(lock, 'owner.json');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // The owner record is complete before the lock directory appears under its final name.
      const staging = `${lock}.new-${process.pid}-${randomBytes(4).toString('hex')}`;
      await fs.mkdir(staging, { recursive: true });
      try {
        await fs.writeFile(
          path.join(staging, 'owner.json'),
          JSON.stringify({ pid: process.pid, host: os.hostname() }),
        );
        await fs.rename(staging, lock);
        break;
      } catch (error) {
        await fs.rm(staging, { recursive: true, force: true });
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
        const info = await readJson<{ pid?: number; host?: string }>(owner).catch(() => undefined);
        const age = Date.now() - ((await fs.stat(lock).catch(() => undefined))?.mtimeMs ?? 0);
        const dead = info?.pid
          ? info.host === os.hostname() && !processAlive(info.pid)
          : age > 5_000;
        if (dead) {
          // Renaming is atomic, so only one waiter takes over a stale lock.
          const stale = `${lock}.stale-${randomBytes(4).toString('hex')}`;
          if (
            await fs.rename(lock, stale).then(
              () => true,
              () => false,
            )
          )
            await fs.rm(stale, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline)
          throw new WorkspaceError(
            `Workspace is locked by process ${info?.pid ?? 'unknown'} on ${info?.host ?? 'unknown host'}: ${lock}`,
          );
        await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 50));
      }
    }
    try {
      return await task();
    } finally {
      // Move the lock away before deleting it. Removing it in place would briefly leave an empty
      // directory that a waiter's rename can replace, and the removal would then delete that lock.
      const released = `${lock}.released-${randomBytes(4).toString('hex')}`;
      await fs.rename(lock, released).catch(() => undefined);
      await fs.rm(released, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // --- helpers ---------------------------------------------------------------------------------

  private sourcePath(vfsPath: string) {
    const norm = normalizePosixPath(vfsPath);
    if (!norm || hasPathTraversal(norm) || path.isAbsolute(vfsPath)) {
      throw new WorkspaceError('Source path escapes source root: ' + vfsPath, 'MP7001');
    }
    const abs = path.resolve(this.sourceRoot, norm);
    if (!inside(this.sourceRoot, abs)) {
      throw new WorkspaceError('Source path escapes source root: ' + vfsPath, 'MP7001');
    }
    return abs;
  }

  private async readSourceBytes(vfsPath: string): Promise<Buffer | undefined> {
    let abs: string;
    try {
      abs = this.sourcePath(vfsPath);
    } catch {
      return undefined;
    }
    const real = await fs.realpath(abs).catch(() => undefined);
    if (!real || !inside(this.sourceRoot, real)) return undefined;
    return fs.readFile(real).catch(() => undefined);
  }

  private async currentSourceHash(vfsPath: string): Promise<string | null> {
    const bytes = await this.readSourceBytes(vfsPath);
    return bytes ? sha256(new Uint8Array(bytes)) : null;
  }

  private targetPath(rel: string) {
    const norm = normalizePosixPath(rel);
    const abs = path.resolve(this.targetRoot, norm);
    if (
      !norm ||
      norm.startsWith('../') ||
      norm === '..' ||
      path.isAbsolute(rel) ||
      !inside(this.targetRoot, abs) ||
      inside(this.dir, abs)
    )
      throw new WorkspaceError(
        'Target path escapes the host or enters the workspace: ' + rel,
        'MP7001',
      );
    return abs;
  }

  async targetHash(rel: string): Promise<string | null> {
    const abs = this.targetPath(rel);
    // Follow symlinks so a linked target is hashed, then require it to resolve inside the host.
    const stat = await fs.stat(abs).catch(() => undefined);
    if (!stat?.isFile()) return null;
    const real = await fs.realpath(abs);
    if (!inside(await fs.realpath(this.targetRoot), real))
      throw new WorkspaceError('Target symlink escapes the host: ' + rel, 'MP7001');
    return sha256(new Uint8Array(await fs.readFile(real)));
  }

  /** Like targetHash, but reports an invalid target instead of failing the whole command. */
  async targetState(rel: string): Promise<{ sha256: string | null; error?: string }> {
    try {
      return { sha256: await this.targetHash(rel) };
    } catch (error) {
      if (!(error instanceof WorkspaceError)) throw error;
      return { sha256: null, error: error.message };
    }
  }

  /** Files whose recorded hash or absence no longer matches the source tree. */
  async inputChanges(
    inputs: ConvertInputs,
  ): Promise<{ path: string; change: 'modified' | 'deleted' | 'added' }[]> {
    const changes: { path: string; change: 'modified' | 'deleted' | 'added' }[] = [];
    for (const [file, hash] of Object.entries(inputs.files)) {
      const current = await this.currentSourceHash(file);
      if (current === null) changes.push({ path: file, change: 'deleted' });
      else if (current !== hash) changes.push({ path: file, change: 'modified' });
    }
    for (const file of inputs.missing)
      if ((await this.currentSourceHash(file)) !== null)
        changes.push({ path: file, change: 'added' });
    return changes;
  }

  effectiveOptions(overrides: Partial<CompileOptions> = {}): Partial<CompileOptions> {
    return { ...this.config.options, ...overrides };
  }

  // --- operations ------------------------------------------------------------------------------

  /** Converts a unit into an isolated candidate. Never writes host files. */
  async convert(
    kind: ConvertKind,
    input: string,
    overrides: Partial<CompileOptions> = {},
    request: {
      emit?: ConvertEmit;
      deps?: ConvertDepsMode;
      part?: string;
      role?: ConvertJsonRole;
      template?: string;
      unit?: string;
    } = {},
  ): Promise<{
    result: ConvertPathResult;
    candidate?: CandidateRecord;
    unit?: UnitRecord;
    reused: boolean;
  }> {
    const emit = request.emit ?? this.config.defaults.emit;
    const deps =
      request.deps ??
      (kind === 'module' || kind === 'project' ? 'include' : this.config.defaults.deps);
    const run = (strategy: MigrationStrategy) =>
      convertPath(
        kind,
        input,
        { ...this.effectiveOptions(overrides), strategy },
        {
          root: this.sourceRoot,
          emit,
          deps,
          ...(request.part ? { part: request.part } : {}),
          ...(request.role ? { role: request.role } : {}),
          ...(request.template ? { template: request.template } : {}),
        },
      );
    // An explicit --strategy wins. Otherwise a unit keeps the strategy it was accepted with, so
    // syncing a unit refactored to native never brings the compat Runtime back.
    let strategy: MigrationStrategy =
      overrides.strategy ?? this.config.options.strategy ?? 'compat';
    const guess = request.unit ? await this.unit(request.unit) : undefined;
    if (!overrides.strategy && guess?.accepted) strategy = acceptedStrategy(guess);
    let result = await run(strategy);
    if (!overrides.strategy && !guess && result.status !== 'failed') {
      const unit = await this.unit(result.unit.id);
      const recorded = unit?.accepted ? acceptedStrategy(unit) : undefined;
      if (recorded && recorded !== strategy) result = await run((strategy = recorded));
    }
    const options = { ...this.effectiveOptions(overrides), strategy };
    if (result.status === 'failed') return { result, reused: false };
    if (result.rootDir !== this.sourceRoot)
      throw new WorkspaceError('Conversion resolved a different source root: ' + result.rootDir);
    const unitId = request.unit ?? result.unit.id;
    const files = result.files.filter(
      (f) => !/^migration\/(?:manifest\.json|report\.(?:json|md))$/.test(f.path),
    );
    const record: ConvertRequestRecord = {
      kind,
      input: kind === 'project' ? '.' : result.unit.entry,
      emit,
      deps,
      ...(request.part ? { part: request.part } : {}),
      ...(request.role ? { role: request.role } : {}),
      ...(request.template ? { template: request.template } : {}),
      strategy,
    };
    // Store the exact inputs so the baseline can be rebuilt and source diffs shown later.
    for (const [file, hash] of Object.entries(result.inputs.files)) {
      const bytes = await this.readSourceBytes(file);
      if (!bytes || sha256(new Uint8Array(bytes)) !== hash)
        throw new WorkspaceError(
          'Source changed during conversion: ' + file + '. Convert again',
          DiagnosticCodes.STALE_CANDIDATE,
        );
      await this.putObject(new Uint8Array(bytes));
    }
    const stored: StoredFile[] = [];
    for (const file of files)
      stored.push({ path: file.path, kind: file.kind, sha256: await this.putObject(file.content) });
    const miniprogramRoot = normalizePosixPath(path.relative(result.rootDir, result.sourceDir));

    return this.withLock(async () => {
      let unit = await this.unit(unitId);
      if (request.unit && !unit)
        throw new WorkspaceError('Unknown unit ' + request.unit, DiagnosticCodes.WORKSPACE_STATE);
      if (unit && unit.kind !== kind)
        throw new WorkspaceError(`Unit ${unit.id} is a ${unit.kind}, not a ${kind}`);
      unit ??= {
        schemaVersion: 1,
        id: unitId,
        kind,
        entry: result.unit.entry,
        aliases: [],
        progress: 'pending',
        accepted: null,
        candidates: [],
      };
      const accepted = await this.history(unit.id, unit.accepted);
      const targetFingerprint: Record<string, string | null> = {};
      for (const entry of accepted?.mapping.files ?? [])
        for (const target of entry.targets ?? [])
          targetFingerprint[target] = (await this.targetState(target)).sha256;
      const body = {
        unitId: unit.id,
        entry: result.unit.entry,
        request: record,
        parent: unit.accepted,
        status: result.status as 'success' | 'partial',
        compilerVersion: COMPILER_VERSION,
        configHash: result.configHash,
        options: serializableOptions(options),
        ...(miniprogramRoot && miniprogramRoot !== '.' ? { miniprogramRoot } : {}),
        inputs: result.inputs,
        dependencies: result.dependencies,
        tasks: result.tasks,
        files: stored,
      };
      const id = 'c' + shortHash(body);
      const existing = await this.candidate(id);
      const candidate: CandidateRecord = existing ?? {
        schemaVersion: 1,
        id,
        ...body,
        targetFingerprint,
        createdAt: now(),
      };
      if (!existing)
        await writeAtomic(
          path.join(this.dir, 'candidates', id + '.json'),
          JSON.stringify(candidate, null, 2) + '\n',
        );
      if (!unit.candidates.includes(id)) unit.candidates.push(id);
      if (unit.progress === 'pending') unit.progress = 'generated';
      await this.saveUnit(unit);
      return { result, candidate, unit, reused: Boolean(existing) };
    });
  }

  /** Candidates of a unit that are not the accepted version, with staleness. */
  async pendingCandidates(unit: UnitRecord) {
    const accepted = await this.history(unit.id, unit.accepted);
    const list: { candidate: CandidateRecord; stale: string | null }[] = [];
    for (const id of unit.candidates) {
      if (accepted?.candidateId === id) continue;
      const candidate = await this.candidate(id);
      if (!candidate) continue;
      const changes = await this.inputChanges(candidate.inputs);
      const stale =
        candidate.parent !== unit.accepted
          ? 'generated against an older baseline'
          : changes.length
            ? 'source changed since generation: ' + changes.map((c) => c.path).join(', ')
            : null;
      list.push({ candidate, stale });
    }
    return list.sort((a, b) => a.candidate.createdAt.localeCompare(b.candidate.createdAt));
  }

  /** A source snapshot, restored from the current tree when it still has the same content. */
  private async sourceObject(file: string, hash: string): Promise<Uint8Array | undefined> {
    const stored = await this.getObject(hash);
    if (stored) return stored;
    const current = await this.readSourceBytes(file);
    if (!current || sha256(new Uint8Array(current)) !== hash) return undefined;
    await this.putObject(new Uint8Array(current));
    return new Uint8Array(current);
  }

  /** Baseline file contents, rebuilding them from the recorded inputs when objects are gone. */
  async baselineFiles(history: HistoryRecord): Promise<Map<string, Uint8Array> | undefined> {
    const files = new Map<string, Uint8Array>();
    for (const file of history.files) {
      const bytes = await this.getObject(file.sha256);
      if (!bytes) return this.rebuild(history);
      files.set(file.path, bytes);
    }
    return files;
  }

  private async rebuild(history: HistoryRecord): Promise<Map<string, Uint8Array> | undefined> {
    if (history.compilerVersion !== COMPILER_VERSION) return undefined;
    const sources: Record<string, Uint8Array> = {};
    for (const [file, hash] of Object.entries(history.inputs.files)) {
      let bytes = await this.getObject(hash);
      if (!bytes) {
        const current = await this.readSourceBytes(file);
        if (!current || sha256(new Uint8Array(current)) !== hash) return undefined;
        bytes = new Uint8Array(current);
      }
      sources[file] = bytes;
    }
    const { request } = history;
    const result = await convertUnit(
      {
        kind: request.kind,
        input: request.input,
        fs: new MemoryVirtualFileSystem(sources),
        emit: request.emit,
        deps: request.deps,
        ...(request.part ? { part: request.part } : {}),
        ...(request.role ? { role: request.role } : {}),
        ...(request.template ? { template: request.template } : {}),
      },
      {
        ...history.options,
        ...(history.miniprogramRoot ? { miniprogramRoot: history.miniprogramRoot } : {}),
      },
    ).catch(() => undefined);
    if (!result) return undefined;
    const produced = new Map(result.files.map((f) => [f.path, f.content]));
    const files = new Map<string, Uint8Array>();
    for (const file of history.files) {
      const content = produced.get(file.path);
      if (content === undefined || sha256(content) !== file.sha256) return undefined;
      files.set(
        file.path,
        typeof content === 'string' ? new TextEncoder().encode(content) : content,
      );
      await this.putObject(content);
    }
    return files;
  }

  /** Omitting `checks` keeps the evidence already recorded for the same candidate. */
  async accept(candidateId: string, mapping: MappingFile, checksInput?: ChecksFile) {
    return this.withLock(async () => {
      const candidate = await this.candidate(candidateId);
      if (!candidate) throw new WorkspaceError('Unknown candidate ' + candidateId);
      const unit = await this.unit(candidate.unitId);
      if (!unit) throw new WorkspaceError('Unknown unit ' + candidate.unitId);
      if (
        mapping.unitId !== unit.id &&
        !unit.aliases.some(
          (a) =>
            `${unit.kind}:${a}` === mapping.unitId ||
            `${unit.kind}:${a.replace(/\.wxml$/, '')}` === mapping.unitId,
        )
      )
        throw new WorkspaceError(
          `Mapping is for ${mapping.unitId}, candidate belongs to ${unit.id}`,
          DiagnosticCodes.INCOMPLETE_MAPPING,
        );

      const current = await this.history(unit.id, unit.accepted);
      // Accepting the current version again is a no-op; new mapping or checks amend it.
      const amends = current?.candidateId === candidateId;
      const checks: ChecksFile = checksInput ?? (amends ? current.checks : {});
      if (
        amends &&
        stableStringify({ mapping, checks }) ===
          stableStringify({ mapping: current.mapping, checks: current.checks })
      )
        return { unit, history: current, idempotent: true };
      if (candidate.parent !== unit.accepted && !amends) {
        throw new WorkspaceError(
          `Candidate ${candidateId} was generated against ${candidate.parent ?? 'no baseline'}, but ${unit.id} is now at ${unit.accepted}. Convert again`,
          DiagnosticCodes.STALE_CANDIDATE,
        );
      }
      if (
        current &&
        (current.request.emit !== candidate.request.emit ||
          current.request.deps !== candidate.request.deps)
      )
        throw new WorkspaceError(
          `Candidate uses --emit ${candidate.request.emit} --deps ${candidate.request.deps}, but the baseline of ${unit.id} uses --emit ${current.request.emit} --deps ${current.request.deps}`,
          DiagnosticCodes.WORKSPACE_STATE,
        );
      // An amendment records new evidence for the version already integrated, so later source
      // edits do not block it.
      const changed = amends ? [] : await this.inputChanges(candidate.inputs);
      if (changed.length)
        throw new WorkspaceError(
          'Source changed since the candidate was generated. Convert again',
          DiagnosticCodes.STALE_CANDIDATE,
          changed.map((c) => `${c.change} ${c.path}`),
        );

      // Every generated file needs a destination or an explicit reason for omitting it.
      const problems: string[] = [];
      const generated = new Set(candidate.files.map((f) => f.path));
      const byGenerated = new Map<string, MappingFile['files'][number]>();
      for (const entry of mapping.files) {
        if (byGenerated.has(entry.generated)) {
          problems.push('duplicate generated file ' + entry.generated);
        } else {
          byGenerated.set(entry.generated, entry);
        }
      }
      for (const file of candidate.files) {
        const entry = byGenerated.get(file.path);
        if (!entry) problems.push('unmapped ' + file.path);
        else if (entry.disposition === 'omitted') {
          if (!entry.reason?.trim()) problems.push('omitted without reason ' + file.path);
        } else if (!entry.targets?.length) problems.push('no targets for ' + file.path);
      }
      for (const entry of mapping.files)
        if (!generated.has(entry.generated))
          problems.push('unknown generated file ' + entry.generated);
      const targets: Record<string, string> = {};
      for (const entry of mapping.files) {
        if (entry.disposition === 'omitted') continue;
        for (const target of entry.targets ?? []) {
          const hash = await this.targetHash(target);
          if (hash === null) problems.push('missing target ' + target);
          else targets[normalizePosixPath(target)] = hash;
        }
      }
      if (problems.length)
        throw new WorkspaceError(
          'Mapping is incomplete',
          DiagnosticCodes.INCOMPLETE_MAPPING,
          problems,
        );
      for (const [target, hash] of Object.entries(checks.targetHashes ?? {}))
        if (targets[normalizePosixPath(target)] !== hash)
          throw new WorkspaceError(
            'Target changed after verification: ' + target + '. Run the checks again',
            DiagnosticCodes.STALE_CANDIDATE,
          );

      const resolved = new Set((checks.resolved ?? []).map((r) => r.task));
      const unresolvedBlocking = candidate.tasks
        .filter((t) => t.blocking && !resolved.has(t.id))
        .map((t) => t.id);
      const results = Object.values(checks.checks ?? {});
      const verified =
        results.length > 0 && results.every((r) => r === 'PASS') && !unresolvedBlocking.length;

      const body = {
        unitId: unit.id,
        parent: unit.accepted,
        candidateId,
        mapping,
        targets,
        checks,
      };
      const id = 'h' + shortHash(body);
      const history: HistoryRecord = {
        schemaVersion: 1,
        id,
        unitId: unit.id,
        parent: unit.accepted,
        candidateId,
        entry: candidate.entry,
        request: candidate.request,
        compilerVersion: candidate.compilerVersion,
        configHash: candidate.configHash,
        options: candidate.options,
        ...(candidate.miniprogramRoot ? { miniprogramRoot: candidate.miniprogramRoot } : {}),
        inputs: candidate.inputs,
        dependencies: candidate.dependencies,
        files: candidate.files,
        mapping,
        targets,
        checks,
        unresolvedBlocking,
        acceptedAt: now(),
      };
      // Immutable history first, then the pointer. A crash in between leaves the old pointer.
      const historyFile = path.join(this.dir, 'history', unitKey(unit.id), id + '.json');
      if (!(await exists(historyFile)))
        await writeAtomic(historyFile, JSON.stringify(history, null, 2) + '\n');
      const renamed = unit.entry !== candidate.entry;
      const next: UnitRecord = {
        ...unit,
        entry: candidate.entry,
        aliases: renamed ? [...new Set([...unit.aliases, unit.entry])] : unit.aliases,
        progress: verified ? 'verified' : 'integrated',
        strategy: candidate.request.strategy ?? 'compat',
        accepted: id,
      };
      await this.saveUnit(next);
      return { unit: next, history, idempotent: false };
    });
  }

  async diff(unitId: string, candidateId?: string) {
    const unit = await this.unit(unitId);
    if (!unit) throw new WorkspaceError('Unknown unit ' + unitId);
    const baseline = await this.history(unit.id, unit.accepted);
    const pending = await this.pendingCandidates(unit);
    let chosen: { candidate: CandidateRecord; stale: string | null } | undefined;
    if (candidateId) {
      const candidate = await this.candidate(candidateId);
      if (!candidate || candidate.unitId !== unit.id)
        throw new WorkspaceError('Unknown candidate for ' + unit.id + ': ' + candidateId);
      chosen = pending.find((p) => p.candidate.id === candidateId) ?? {
        candidate,
        stale: candidate.id === baseline?.candidateId ? 'already accepted' : null,
      };
    } else {
      const fresh = pending.filter((p) => !p.stale);
      if (fresh.length > 1)
        throw new WorkspaceError(
          'Several candidates exist for ' + unit.id + '. Choose one with --candidate',
          DiagnosticCodes.AMBIGUOUS_INPUT,
          fresh.map((p) => p.candidate.id),
        );
      chosen = fresh[0];
    }
    const candidate = chosen?.candidate;
    const baseFiles = baseline ? await this.baselineFiles(baseline) : undefined;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    /** undefined for binary content; null when a recorded object is no longer available. */
    const text = (hash: string | undefined, bytes: Uint8Array | undefined) => {
      if (!hash) return '';
      if (!bytes) return null;
      try {
        return decoder.decode(bytes);
      } catch {
        return undefined;
      }
    };
    const baseHashes = new Map(baseline?.files.map((f) => [f.path, f.sha256]));
    const candHashes = new Map(candidate?.files.map((f) => [f.path, f.sha256]));
    const mappingBy = new Map(baseline?.mapping.files.map((f) => [f.generated, f]));
    // Without a candidate there is nothing to compare; list the baseline and its targets only.
    const paths = [...new Set([...baseHashes.keys(), ...candHashes.keys()])].sort();
    const files = [];
    for (const generated of paths) {
      const b = baseHashes.get(generated);
      const n = candHashes.get(generated);
      const map = mappingBy.get(generated);
      const targets = [];
      for (const target of map?.targets ?? []) {
        const { sha256: current, error } = await this.targetState(target);
        targets.push({
          path: target,
          exists: current !== null,
          sha256: current,
          ...(error ? { error } : {}),
          integratedSha256: baseline?.targets[normalizePosixPath(target)] ?? null,
          changedSinceAccept: current !== (baseline?.targets[normalizePosixPath(target)] ?? null),
        });
      }
      let action: string;
      if (!candidate) action = 'baseline';
      else if (!baseline) action = 'new';
      else if (!n) action = 'removed';
      else if (!b) action = 'added';
      else if (b === n) action = 'unchanged';
      else if (map?.disposition === 'omitted') action = 'omitted';
      else if (targets.length && targets.every((t) => t.sha256 === n)) action = 'applied';
      else if (targets.length === 1 && targets[0]!.sha256 === b) action = 'apply';
      else action = 'port';
      const nBytes = n ? await this.getObject(n) : undefined;
      const bBytes = b ? baseFiles?.get(generated) : undefined;
      const before = text(b, bBytes);
      const after = text(n, nBytes);
      const binary = before === undefined || after === undefined;
      const unavailable = before === null || after === null;
      const hostCollision =
        !baseline && n ? (await this.targetState(generated)).sha256 !== null : false;
      files.push({
        generated,
        action,
        baselineSha256: b ?? null,
        candidateSha256: n ?? null,
        targets,
        ...(map?.disposition ? { disposition: map.disposition, reason: map.reason } : {}),
        ...(hostCollision ? { hostCollision: true } : {}),
        binary,
        ...(unavailable ? { unavailable: true } : {}),
        patch:
          binary || unavailable || action === 'unchanged' || action === 'baseline'
            ? null
            : unifiedDiff(before ?? '', after ?? '', {
                from: b ? 'baseline/' + generated : '/dev/null',
                to: n ? 'candidate/' + generated : '/dev/null',
              }),
      });
    }
    const sourceChanges = [];
    if (baseline && candidate) {
      const all = new Set([
        ...Object.keys(baseline.inputs.files),
        ...Object.keys(candidate.inputs.files),
      ]);
      for (const file of [...all].sort()) {
        const before = baseline.inputs.files[file];
        const after = candidate.inputs.files[file];
        if (before === after) continue;
        const bText = text(before, before ? await this.sourceObject(file, before) : undefined);
        const aText = text(after, after ? await this.sourceObject(file, after) : undefined);
        const unavailable = bText === null || aText === null;
        sourceChanges.push({
          path: file,
          change: !before ? 'added' : !after ? 'deleted' : 'modified',
          ...(unavailable ? { unavailable: true } : {}),
          patch:
            bText === undefined || aText === undefined || unavailable
              ? null
              : unifiedDiff(bText, aText, { from: 'baseline/' + file, to: 'candidate/' + file }),
        });
      }
    }
    const baseDeps = new Set(baseline?.dependencies.flatMap((d) => (d.unit ? [d.unit] : [])));
    const candDeps = new Set(candidate?.dependencies.flatMap((d) => (d.unit ? [d.unit] : [])));
    // Fragments and IR are JSON, so their Runtime use is unknown (null) rather than empty.
    const generatedRuntime = async (
      record: { request: ConvertRequestRecord; files: StoredFile[] } | undefined,
      contents?: Map<string, Uint8Array>,
      include: (path: string) => boolean = () => true,
    ) => {
      if (!record || record.request.emit !== 'file') return null;
      const files: { path: string; content: string }[] = [];
      for (const file of record.files) {
        if (!CODE_FILE.test(file.path) || !include(file.path)) continue;
        const bytes = contents?.get(file.path) ?? (await this.getObject(file.sha256));
        if (!bytes) return null;
        files.push({ path: file.path, content: new TextDecoder().decode(bytes) });
      }
      return runtimeImports(files);
    };
    // Only generated files that are integrated into host files that still exist can show what
    // the host removed; omitted files and moved targets say nothing about it.
    const live = new Set<string>();
    for (const entry of baseline?.mapping.files ?? []) {
      const targets = entry.targets ?? [];
      if (!targets.length) continue;
      let present = true;
      for (const target of targets)
        if ((await this.targetState(target)).sha256 === null) present = false;
      if (present) live.add(entry.generated);
    }
    const runtime = {
      strategy: {
        baseline: baseline?.request.strategy ?? (baseline ? 'compat' : null),
        candidate: candidate?.request.strategy ?? (candidate ? 'compat' : null),
      },
      baseline: await generatedRuntime(baseline, baseFiles),
      candidate: await generatedRuntime(candidate),
      host: baseline ? await this.hostRuntime(baseline) : null,
    };
    // Modules the agent already removed from the host but the candidate imports again.
    const integrated = await generatedRuntime(baseline, baseFiles, (p) => live.has(p));
    const removedInHost =
      integrated && runtime.host ? integrated.filter((m) => !runtime.host!.includes(m)) : [];
    const reintroduced = (runtime.candidate ?? []).filter((m) => removedInHost.includes(m));
    return {
      unit,
      baseline: baseline
        ? {
            id: baseline.id,
            candidateId: baseline.candidateId,
            available: Boolean(baseFiles),
          }
        : null,
      candidate: candidate ? { id: candidate.id, stale: chosen?.stale ?? null } : null,
      files,
      sourceChanges,
      dependencyChanges: {
        added: [...candDeps].filter((d) => !baseDeps.has(d)).sort(),
        removed: [...baseDeps].filter((d) => !candDeps.has(d)).sort(),
      },
      runtime: { ...runtime, removedInHost, reintroduced },
    };
  }

  /** Runtime modules imported directly by the host files a unit was integrated into. */
  async hostRuntime(history: HistoryRecord): Promise<string[]> {
    const runtimeTargets = new Map<string, string>();
    const unitTargets: string[] = [];
    for (const entry of history.mapping.files) {
      const module = runtimeModule(entry.generated);
      for (const target of entry.targets ?? []) {
        if (module) runtimeTargets.set(stripExtension(normalizePosixPath(target)), module);
        else unitTargets.push(normalizePosixPath(target));
      }
    }
    const files: { path: string; content: string }[] = [];
    for (const target of [...new Set(unitTargets)]) {
      if (!CODE_FILE.test(target) || (await this.targetState(target)).sha256 === null) continue;
      files.push({ path: target, content: await fs.readFile(this.targetPath(target), 'utf8') });
    }
    return runtimeImports(files, runtimeTargets);
  }

  async status() {
    const result = [];
    for (const unit of await this.units()) {
      const history = await this.history(unit.id, unit.accepted);
      const sourceChanges = history ? await this.inputChanges(history.inputs) : [];
      const targetChanges = [];
      for (const [target, hash] of Object.entries(history?.targets ?? {})) {
        const { sha256: current, error } = await this.targetState(target);
        if (current !== hash)
          targetChanges.push({
            path: target,
            deleted: current === null,
            ...(error ? { error } : {}),
          });
      }
      const pending = await this.pendingCandidates(unit);
      result.push({
        id: unit.id,
        kind: unit.kind,
        entry: unit.entry,
        aliases: unit.aliases,
        progress: unit.progress,
        accepted: history
          ? {
              id: history.id,
              candidateId: history.candidateId,
              acceptedAt: history.acceptedAt,
              baselineAvailable: (await this.baselineFiles(history)) !== undefined,
            }
          : null,
        sourceChanged: sourceChanges.length > 0,
        sourceChanges,
        targetChanges,
        pendingCandidates: pending.map((p) => ({ id: p.candidate.id, stale: p.stale })),
        unresolvedBlocking: history?.unresolvedBlocking ?? [],
        strategy: unit.strategy ?? (history ? 'compat' : null),
        // Compat modules still imported by the integrated host files.
        runtime: history ? await this.hostRuntime(history) : [],
        checks: history
          ? {
              ...(history.checks.checks ?? {}),
              // Evidence describes the targets as accepted. Later edits make it stale.
              stale: targetChanges.length > 0,
            }
          : null,
      });
    }
    return result;
  }

  async changes(options: { since?: string; overrides?: Partial<CompileOptions> } = {}) {
    const units = await this.units();
    const git = options.since ? await gitChanges(this.sourceRoot, options.since) : undefined;
    // Each unit is compared with the options it would be converted with now, including its strategy.
    const currentOptions = (unit: UnitRecord): Partial<CompileOptions> => ({
      ...this.effectiveOptions(options.overrides),
      strategy: options.overrides?.strategy ?? acceptedStrategy(unit),
    });
    const read = new Set<string>();
    const report = [];
    for (const unit of units) {
      const history = await this.history(unit.id, unit.accepted);
      if (!history) {
        report.push({ id: unit.id, kind: unit.kind, entry: unit.entry, state: 'no-baseline' });
        continue;
      }
      for (const file of Object.keys(history.inputs.files)) read.add(file);
      const own = new Set(history.inputs.own);
      const mp = history.miniprogramRoot ?? '';
      const config = new Set(history.inputs.config);
      const changes = (await this.inputChanges(history.inputs)).filter(
        (c) => !git || git.paths.has(c.path),
      );
      const direct = [];
      const configChanges = [];
      const indirect = [];
      const shared = [];
      for (const change of changes) {
        if (own.has(change.path) || (change.change === 'added' && ownsProbe(history, change.path)))
          direct.push(change);
        else if (config.has(change.path)) configChanges.push(change);
        else {
          const via = history.dependencies.find((d) => dependencyOwns(d, change.path, mp));
          if (via?.unit) indirect.push({ ...change, via: via.unit, chain: [unit.id, via.unit] });
          else shared.push(change);
        }
      }
      const entryPath = normalizePosixPath(path.posix.join(mp, history.entry));
      const deleted = changes.some((c) => c.path === entryPath && c.change === 'deleted');
      const renameHints = deleted
        ? await renameCandidates(this, history, entryPath, git?.renames)
        : [];
      const compiler = {
        versionChanged: history.compilerVersion !== COMPILER_VERSION,
        optionsChanged: outputOptions(history.options) !== outputOptions(currentOptions(unit)),
      };
      // Dependencies are re-read only for units whose own files changed.
      let dependencyChanges: { added: string[]; removed: string[] } | undefined;
      if (direct.length && !deleted) {
        const fresh = await convertPath(
          history.request.kind,
          history.request.input,
          currentOptions(unit),
          {
            root: this.sourceRoot,
            cwd: this.sourceDir,
            emit: 'ir',
            deps: 'report',
            ...(history.request.role ? { role: history.request.role } : {}),
            ...(history.request.template ? { template: history.request.template } : {}),
          },
        ).catch(() => undefined);
        if (fresh) {
          const before = new Set(history.dependencies.flatMap((d) => (d.unit ? [d.unit] : [])));
          const after = new Set(fresh.dependencies.flatMap((d) => (d.unit ? [d.unit] : [])));
          dependencyChanges = {
            added: [...after].filter((d) => !before.has(d)).sort(),
            removed: [...before].filter((d) => !after.has(d)).sort(),
          };
        }
      }
      const state = deleted
        ? 'deleted'
        : direct.length ||
            configChanges.length ||
            compiler.versionChanged ||
            compiler.optionsChanged
          ? 'changed'
          : indirect.length || shared.length
            ? 'affected'
            : 'unchanged';
      report.push({
        id: unit.id,
        kind: unit.kind,
        entry: unit.entry,
        state,
        baseline: history.id,
        direct,
        config: configChanges,
        indirect,
        shared,
        compiler,
        ...(dependencyChanges ? { dependencyChanges } : {}),
        ...(deleted
          ? {
              action:
                'The entry was deleted. Review the integrated targets and their callers; do not delete them automatically',
              renameHints,
            }
          : {}),
      });
    }
    // Units that transitively depend on a changed workspace unit, beyond what their own read set shows.
    const propagated = new Map<string, string[]>();
    for (const r of report) {
      if (r.state === 'changed' || r.state === 'deleted') {
        propagated.set(r.id, [r.id]);
      }
    }
    const histories = new Map<string, Awaited<ReturnType<Workspace['history']>>>();
    for (const entry of report) {
      if ('baseline' in entry && entry.state === 'unchanged') {
        histories.set(entry.id, await this.history(entry.id, entry.baseline as string));
      }
    }
    let progress = true;
    while (progress) {
      progress = false;
      for (const entry of report) {
        if (!('baseline' in entry) || entry.state !== 'unchanged') continue;
        const history = histories.get(entry.id);
        const via = history?.dependencies.find(
          (d) => d.unit && d.kind !== 'route' && propagated.has(d.unit),
        );
        if (via?.unit) {
          const chain = [entry.id, ...propagated.get(via.unit)!];
          entry.state = 'affected';
          (entry.indirect as unknown[]).push({ via: via.unit, chain });
          propagated.set(entry.id, chain);
          progress = true;
        }
      }
    }
    const uncovered = git ? [...git.paths].filter((p) => !read.has(p)).sort() : [];
    return {
      since: options.since ?? null,
      units: report,
      uncovered,
      renames: git?.renames ?? [],
    };
  }
}

const RUNTIME_DIR = 'src/generated/runtime/';
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const stripExtension = (p: string) => p.replace(/\.(?:[cm]?[jt]sx?)$/, '');

/** Module ID of a generated Runtime file, such as `wxml` or `adapters/navigation`. */
function runtimeModule(generated: string): string | undefined {
  return generated.startsWith(RUNTIME_DIR)
    ? stripExtension(generated.slice(RUNTIME_DIR.length))
    : undefined;
}

/**
 * Runtime modules imported by code outside the Runtime directory. Relative imports resolve to
 * the generated Runtime or to host files the Runtime was mapped to. Bare specifiers count when
 * they point into `generated/runtime/` or alias a mapped Runtime target.
 */
function runtimeImports(
  files: readonly { path: string; content: string }[],
  hostTargets: ReadonlyMap<string, string> = new Map(),
): string[] {
  const modules = new Set<string>();
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const file of files) {
    if (!CODE_FILE.test(file.path) || runtimeModule(file.path)) continue;
    for (const match of file.content.matchAll(pattern)) {
      const spec = match[1]!;
      const resolved = spec.startsWith('.')
        ? stripExtension(path.posix.normalize(path.posix.join(path.posix.dirname(file.path), spec)))
        : undefined;
      const module = resolved
        ? (runtimeModule(resolved + '.ts') ?? hostTargets.get(resolved))
        : (/(?:^|\/)generated\/runtime\/(.+)$/.exec(spec)?.[1] ?? aliasedTarget(spec, hostTargets));
      if (module) modules.add(stripExtension(module));
    }
  }
  return [...modules].sort();
}

/** A path-alias import (`@/lib/wxml`) of a host file the Runtime was mapped to. */
function aliasedTarget(spec: string, hostTargets: ReadonlyMap<string, string>): string | undefined {
  const rest = /^[@~#]\//.test(spec) ? spec.slice(2) : undefined;
  if (!rest) return undefined;
  for (const [target, module] of hostTargets)
    if (target === rest || target.endsWith('/' + rest)) return module;
  return undefined;
}

/** Units accepted before strategies were recorded were converted with compat. */
function acceptedStrategy(unit: UnitRecord): MigrationStrategy {
  return unit.strategy ?? 'compat';
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function ownsProbe(history: HistoryRecord, probe: string): boolean {
  const stem = (p: string) => p.replace(/\.[^./]+$/, '');
  return history.inputs.own.some((own) => stem(own) === stem(probe));
}

/** Dependency sources are relative to the miniprogram directory, read files to the root. */
function dependencyOwns(dep: ConvertDependency, file: string, mp: string): boolean {
  if (!dep.source) return false;
  const stem = (p: string) => p.replace(/\.[^./]+$/, '');
  return stem(normalizePosixPath(path.posix.join(mp, dep.source))) === stem(file);
}

/** Options that change generated output; `mode` only decides whether blockers fail. */
function outputOptions(options: Partial<CompileOptions>): string {
  const { mode: _mode, strategy, ...rest } = serializableOptions(options);
  return stableStringify(strategy && strategy !== 'compat' ? { ...rest, strategy } : rest);
}

async function renameCandidates(
  workspace: Workspace,
  history: HistoryRecord,
  entryPath: string,
  gitRenames?: { from: string; to: string }[],
) {
  // Hints are relative to the miniprogram directory so they can be passed to convert.
  const mp = history.miniprogramRoot ? history.miniprogramRoot + '/' : '';
  const local = (p: string) => (p.startsWith(mp) ? p.slice(mp.length) : undefined);
  const fromGit = (gitRenames ?? []).flatMap((r) => {
    const to = r.from === entryPath ? local(r.to) : undefined;
    return to ? [{ to, source: 'git' }] : [];
  });
  if (fromGit.length) return fromGit;
  // Without Git, look for an identical file with the same extension.
  const hash = history.inputs.files[entryPath];
  const ext = path.extname(entryPath);
  const hints: { to: string; source: string }[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (['node_modules', '.git', 'dist', 'miniprogram_npm'].includes(entry.name)) continue;
      const child = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), child);
      else if (
        entry.isFile() &&
        entry.name.endsWith(ext) &&
        sha256(new Uint8Array(await fs.readFile(path.join(dir, entry.name)))) === hash
      )
        hints.push({ to: child, source: 'content' });
    }
  };
  await walk(workspace.sourceDir, '');
  return hints;
}

async function gitChanges(root: string, since: string) {
  if (since.startsWith('-') || /\s/.test(since))
    throw new WorkspaceError('Invalid --since reference: ' + since, 'MP5004');
  const run = async (args: string[]) => {
    try {
      return (await execFileAsync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 }))
        .stdout;
    } catch (error) {
      throw new WorkspaceError(
        '--since needs a Git repository and a valid reference: ' +
          ((error as { stderr?: string }).stderr?.trim() || String(error)),
        'MP5004',
      );
    }
  };
  await run(['rev-parse', '--verify', '--quiet', since + '^{commit}']);
  // NUL-separated output keeps non-ASCII and unusual file names unquoted.
  const diff = await run(['diff', '-z', '--relative', '--name-status', '-M', since, '--']);
  const untracked = await run(['ls-files', '-z', '--others', '--exclude-standard']);
  const paths = new Set<string>();
  const renames: { from: string; to: string }[] = [];
  const fields = diff.split('\0');
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (!status) continue;
    if (/^[RC]/.test(status)) {
      const from = fields[i++]!;
      const to = fields[i++]!;
      if (status.startsWith('R')) renames.push({ from, to });
      paths.add(from).add(to);
    } else paths.add(fields[i++]!);
  }
  for (const file of untracked.split('\0').filter(Boolean)) paths.add(file);
  return { paths, renames };
}

async function readSourceTsConfigFlags(
  sourceRoot: string,
  miniRoot?: string,
): Promise<SourceTsConfigFlags | undefined> {
  const candidates = [
    path.join(sourceRoot, 'tsconfig.json'),
    ...(miniRoot ? [path.join(sourceRoot, miniRoot, 'tsconfig.json')] : []),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await fs.readFile(candidate, 'utf8')) as {
        compilerOptions?: SourceTsConfigFlags;
      };
      if (parsed.compilerOptions) {
        const opts = parsed.compilerOptions;
        return {
          ...(typeof opts.strict === 'boolean' ? { strict: opts.strict } : {}),
          ...(typeof opts.strictNullChecks === 'boolean'
            ? { strictNullChecks: opts.strictNullChecks }
            : {}),
          ...(typeof opts.noImplicitAny === 'boolean'
            ? { noImplicitAny: opts.noImplicitAny }
            : {}),
          ...(typeof opts.noUncheckedIndexedAccess === 'boolean'
            ? { noUncheckedIndexedAccess: opts.noUncheckedIndexedAccess }
            : {}),
        };
      }
    } catch {
      // ignore missing or malformed tsconfig.json
    }
  }
  return undefined;
}

/** Creates workspace metadata. `expo` also creates a minimal Expo shell in a new directory. */
export async function initWorkspace(
  source: string,
  target: string,
  options: {
    host?: 'existing' | 'expo';
    compileOptions?: Partial<CompileOptions>;
    cwd?: string;
  } = {},
): Promise<{ workspace: Workspace; created: boolean; files: string[] }> {
  const cwd = options.cwd ?? process.cwd();
  const host = options.host ?? 'existing';
  const sourceAbs = path.resolve(cwd, source);
  if (!(await fs.stat(sourceAbs).catch(() => undefined))?.isDirectory())
    throw new WorkspaceError('Source must be a directory: ' + source, 'MP5004');
  const miniRoot = await miniprogramRootOf(sourceAbs);
  const found = miniRoot
    ? { rootDir: sourceAbs }
    : ((await findProject(sourceAbs)) ?? { rootDir: sourceAbs });
  const sourceRoot = await fs.realpath(found.rootDir);
  const targetRoot = path.resolve(cwd, target);
  const targetStat = await fs.stat(targetRoot).catch(() => undefined);
  if (host === 'existing' && !targetStat?.isDirectory())
    throw new WorkspaceError(
      '--host existing needs an existing target directory: ' + target,
      'MP5004',
    );
  if (targetStat && !targetStat.isDirectory())
    throw new WorkspaceError('Target is not a directory: ' + target, 'MP5004');
  const resolveCanonical = async (targetPath: string): Promise<string> => {
    const tail: string[] = [];
    let cur = path.resolve(targetPath);
    while (true) {
      const real = await fs.realpath(cur).catch(() => undefined);
      if (real) return path.join(real, ...tail.reverse());
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  };
  const targetReal = targetStat ? await fs.realpath(targetRoot) : await resolveCanonical(targetRoot);
  if (inside(sourceRoot, targetReal) || inside(targetReal, sourceRoot))
    throw new WorkspaceError('Target and source directories must not overlap', 'MP7001');

  const configFile = path.join(targetRoot, WORKSPACE_DIR, 'workspace.json');
  const existing = await readJson<WorkspaceConfig>(configFile);
  // Both sides are real paths so the committed relative path works on other machines.
  const relSource = path.relative(targetReal, sourceRoot).split(path.sep).join('/') || '.';
  if (existing) {
    const current = await Workspace.open(targetRoot);
    if (current.sourceRoot !== sourceRoot)
      throw new WorkspaceError(
        'Target already has a workspace for ' + current.sourceRoot,
        DiagnosticCodes.WORKSPACE_STATE,
      );
    return { workspace: current, created: false, files: [] };
  }

  const files: string[] = [];
  if (host === 'expo') {
    const entries = targetStat ? await fs.readdir(targetRoot) : [];
    if (entries.length)
      throw new WorkspaceError('--host expo needs a new or empty target directory', 'MP5004');
    const sourceTsConfig = await readSourceTsConfigFlags(sourceRoot, miniRoot ?? undefined);
    const shell = await createHostShell(
      path.basename(targetRoot),
      options.compileOptions,
      sourceTsConfig,
    );
    for (const file of shell) {
      await writeAtomic(path.join(targetRoot, ...file.path.split('/')), file.content);
      files.push(file.path);
    }
  }
  const config: WorkspaceConfig = {
    schemaVersion: 1,
    id: 'w' + randomBytes(8).toString('hex'),
    sourceRoot: relSource,
    host,
    options: serializableOptions(options.compileOptions ?? {}),
    defaults: { emit: 'file', deps: 'report' },
  };
  const dir = path.join(targetRoot, WORKSPACE_DIR);
  await writeAtomic(
    path.join(dir, '.gitignore'),
    '# Local snapshots may contain business source code.\nobjects/\ncandidates/\nlocal.json\nlock/\n*.tmp-*\n',
  );
  for (const sub of ['units', 'history', 'objects', 'candidates'])
    await fs.mkdir(path.join(dir, sub), { recursive: true });
  await writeAtomic(configFile, JSON.stringify(config, null, 2) + '\n');
  files.push(WORKSPACE_DIR + '/workspace.json', WORKSPACE_DIR + '/.gitignore');
  return { workspace: await Workspace.open(targetRoot), created: true, files };
}

export interface PlannedUnit {
  id: string;
  kind: 'page' | 'component';
  entry: string;
  status: string;
  progress?: UnitProgress;
  error?: string;
  dependsOn: string[];
  routes: string[];
  blockers: { code: string; message: string; file: string | null }[];
}

/** Read-only plan: every page and component with dependencies, blockers and batch layers. */
export async function planWorkspace(workspace: Workspace, overrides: Partial<CompileOptions> = {}) {
  const options = workspace.effectiveOptions(overrides);
  const allRecorded = await workspace.units();
  const recorded = new Map<string, UnitRecord>();
  for (const u of allRecorded) {
    recorded.set(u.id, u);
    for (const alias of u.aliases) {
      recorded.set(`${u.kind}:${alias}`, u);
      recorded.set(`${u.kind}:${alias.replace(/\.wxml$/, '')}`, u);
    }
  }
  const at = { root: workspace.sourceRoot, cwd: workspace.sourceDir };
  const routes = await convertPath('routes', '.', options, at).catch(() => undefined);
  const queue = (routes?.dependencies ?? [])
    .filter((d) => d.kind === 'page' && d.source)
    .map((d) => ({ kind: 'page' as 'page' | 'component', input: d.source! }));
  const seen = new Set<string>();
  const units: PlannedUnit[] = [];
  while (queue.length) {
    const next = queue.shift()!;
    const id = `${next.kind}:${next.input}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const result = await convertPath(next.kind, next.input, options, { ...at, emit: 'ir' }).catch(
      (error: Error) => error,
    );
    if (result instanceof Error) {
      units.push({
        id,
        kind: next.kind,
        entry: next.input,
        status: 'unreadable',
        error: result.message,
        dependsOn: [],
        routes: [],
        blockers: [],
      });
      continue;
    }
    const dependsOn = result.dependencies
      .filter((d) => d.unit && ['component', 'module', 'app', 'wxs', 'style'].includes(d.kind))
      .map((d) => d.unit!);
    for (const dep of result.dependencies)
      if (dep.kind === 'component' && dep.source)
        queue.push({ kind: 'component', input: dep.source.replace(/\.wxml$/, '') });
    units.push({
      id: result.unit.id,
      kind: next.kind,
      entry: result.unit.entry,
      status: result.status,
      progress: recorded.get(result.unit.id)?.progress ?? 'pending',
      dependsOn: [...new Set(dependsOn)].sort(),
      routes: result.dependencies.filter((d) => d.kind === 'route').map((d) => d.unit!),
      blockers: result.diagnostics
        .filter((d) => d.blocking)
        .map((d) => ({ code: d.code, message: d.message, file: d.span?.file ?? null })),
    });
  }
  // Layer units so every dependency that is itself a planned unit comes first.
  const planned = new Map(units.map((u) => [u.id, u]));
  const layer = new Map<string, number>();
  const depth = (id: string, stack: Set<string>): number => {
    if (layer.has(id)) return layer.get(id)!;
    if (stack.has(id)) return 0;
    stack.add(id);
    const deps = planned.get(id)?.dependsOn.filter((d) => planned.has(d)) ?? [];
    const value = deps.length ? Math.max(...deps.map((d) => depth(d, stack))) + 1 : 0;
    stack.delete(id);
    layer.set(id, value);
    return value;
  };
  for (const unit of units) depth(unit.id, new Set());
  const batches: string[][] = [];
  for (const [id, value] of [...layer].sort(([a], [b]) => a.localeCompare(b)))
    (batches[value] ??= []).push(id);
  const shared = [...new Set(units.flatMap((u) => u.dependsOn))]
    .map((id) => ({ id, usedBy: units.filter((u) => u.dependsOn.includes(id)).map((u) => u.id) }))
    .filter((s) => s.usedBy.length > 1);
  return { units, batches: batches.filter(Boolean), shared };
}
