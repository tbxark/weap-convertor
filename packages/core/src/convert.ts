import type {
  CompilationManifest,
  GeneratedFile,
  MigrationReport,
  MigrationTask,
  VirtualFileSystem,
} from './contracts.js';
import type { Diagnostic } from './diagnostics.js';

/** Unit kinds accepted by `convert <kind> <input>`. */
export const CONVERT_KINDS = [
  'wxml',
  'wxss',
  'script',
  'wxs',
  'json',
  'module',
  'asset',
  'component',
  'page',
  'app',
  'routes',
  'project',
] as const;
export type ConvertKind = (typeof CONVERT_KINDS)[number];
export type ConvertEmit = 'file' | 'fragment' | 'ir';
export type ConvertDepsMode = 'report' | 'include';
export type ConvertJsonRole = 'app' | 'page' | 'component' | 'data';

export interface ConvertRequest {
  kind: ConvertKind;
  /**
   * Input relative to the MiniProgram source root (after miniprogramRoot), POSIX separators.
   * Page and component inputs may name the WXML file, the shared file prefix or the directory.
   * An http(s) URL is accepted for `asset` and is recorded without downloading.
   */
  input: string;
  /** Source filesystem. Its root may sit above the source root when miniprogramRoot is set. */
  fs: VirtualFileSystem;
  emit?: ConvertEmit;
  deps?: ConvertDepsMode;
  /** Template used to match a `wxss` input precisely, relative to the source root. */
  template?: string;
  /** Artifact path selecting one fragment from a multi-file unit. */
  part?: string;
  /** Explicit role for a `json` input. */
  role?: ConvertJsonRole;
}

export interface ConvertUnitRef {
  /** Stable identity: `kind:source-root-relative entry`, page and component without extension. */
  id: string;
  kind: ConvertKind;
  /** Source-root-relative entry file, or the source root (`.`) for app and project. */
  entry: string;
}

export interface FragmentImport {
  from: string;
  default?: string;
  namespace?: string;
  names: string[];
  typeOnly?: boolean;
}

export type FragmentInsertion =
  'jsx-element' | 'style-object' | 'module' | 'config' | 'asset-reference';

export type ConvertArtifact =
  | {
      emit: 'file';
      path: string;
      kind: GeneratedFile['kind'];
      encoding?: 'utf8' | 'base64';
      content?: string;
      sha256: string;
    }
  | {
      emit: 'fragment';
      /** Generated artifact the fragment was taken from. */
      part: string;
      syntax: 'jsx' | 'ts' | 'json';
      insertion: FragmentInsertion;
      content?: string;
      /** Set instead of `content` when the fragment was written with `-o`. */
      path?: string;
      sha256: string;
      imports: FragmentImport[];
      /** Member paths the fragment reads from its surrounding scope, such as `data.title`. */
      bindings: string[];
      /** Identifiers the host must provide where the fragment is inserted. */
      freeVariables: string[];
      exports?: string[];
      helpers?: string[];
    }
  | {
      emit: 'ir';
      irVersion: 2;
      unitKind: ConvertKind;
      content?: unknown;
      path?: string;
      sha256: string;
    };

export type ConvertDependencyKind =
  | 'component'
  | 'page'
  | 'template'
  | 'style'
  | 'script'
  | 'module'
  | 'wxs'
  | 'asset'
  | 'app'
  | 'route'
  | 'runtime'
  | 'custom'
  | 'package'
  | 'config';

export interface ConvertDependency {
  kind: ConvertDependencyKind;
  /** Unit identity when the dependency can be converted on its own. */
  unit?: string;
  /** Source-root-relative source path, URL or package name. */
  source?: string;
  /** Generated paths, relative to the candidate root, that implement the dependency. */
  targets: string[];
  /** True when the generated implementation is part of this result. */
  provided: boolean;
  version?: string;
  reason: string;
}

/** Files a conversion depended on, used to detect source changes after acceptance. */
export interface ConvertInputs {
  /** VFS path to SHA-256 of every file read. */
  files: Record<string, string>;
  /** Paths probed and absent. Creating one, such as a same-name stylesheet, changes the unit. */
  missing: string[];
  /** Subset of `files` that belongs to the unit itself rather than to a dependency. */
  own: string[];
  /** Project configuration among `files`, such as app.json. */
  config: string[];
}

export interface ConvertResult {
  status: 'success' | 'partial' | 'failed';
  unit: ConvertUnitRef;
  emit: ConvertEmit;
  deps: ConvertDepsMode;
  /** Files written for `-o`, including the manifest and reports. Empty when failed. */
  files: GeneratedFile[];
  artifacts: ConvertArtifact[];
  dependencies: ConvertDependency[];
  diagnostics: Diagnostic[];
  tasks: MigrationTask[];
  inputs: ConvertInputs;
  /** Hash of the options that affect generated code. */
  configHash: string;
  report: MigrationReport;
  manifest: CompilationManifest;
}

/** JSON envelope printed by `convert --format json`. */
export interface ConvertEnvelope {
  schemaVersion: 1;
  command: 'convert';
  status: ConvertResult['status'];
  unit: ConvertUnitRef | null;
  emit?: ConvertEmit;
  deps?: ConvertDepsMode;
  artifacts: ConvertArtifact[];
  dependencies: ConvertDependency[];
  diagnostics: Diagnostic[];
  tasks: MigrationTask[];
  writeSummary: unknown;
}

/** Raised for an input the user must change: ambiguous or missing entry, unknown role or part. */
export class ConvertInputError extends Error {
  readonly code: string;
  readonly options: string[];
  readonly unit: ConvertUnitRef | undefined;
  constructor(message: string, code = 'MP5006', options: string[] = [], unit?: ConvertUnitRef) {
    super(message);
    this.name = 'ConvertInputError';
    this.code = code;
    this.options = options;
    this.unit = unit;
  }
}
