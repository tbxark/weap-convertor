import type {
  ComponentIR,
  ComponentContract,
  Dependency,
  ProjectIR,
  SourceTsConfigFlags,
  StyleDeclarationIR,
  StyleRuleIR,
  UiNode,
} from './ir.js';
import type { CompilationContext } from './context.js';
import type { Diagnostic } from './diagnostics.js';
import type { ConvertArtifact } from './convert.js';

export type MigrationMode = 'view' | 'component' | 'project';
export type Strictness = 'strict' | 'best-effort';
export type StateMode = 'auto' | 'hooks' | 'store';
export type TargetPlatform = 'react-native' | (string & {});
export type RpxMode = 'responsive' | 'fixed' | 'prop';
export type EventMode = 'wxml-subset' | 'native';
export type MigrationStrategy = 'compat' | 'native';

export interface SourceFile {
  path: string;
  content: string;
}

export type TypeHintType =
  'string' | 'number' | 'boolean' | 'unknown' | 'object' | 'array' | string;

export interface TypeHints {
  data?: Record<string, TypeHintType>;
  props?: Record<string, TypeHintType>;
  handlers?: Record<string, string>;
}

export interface VirtualFileSystem {
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<Uint8Array>;
  list(dir?: string): Promise<string[]>;
  realpath?(path: string): Promise<string>;
}

export interface ComponentInput {
  componentName: string;
  filename: string;
  wxml: string;
  script?: SourceFile;
  styles?: SourceFile[];
  json?: SourceFile;
  typeHints?: TypeHints;
}

export interface ProjectInput {
  root: string;
  entry?: string;
  fs: VirtualFileSystem;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
}

export interface CompileOptions {
  migration: MigrationMode;
  mode: Strictness;
  stateMode: StateMode;
  target: TargetPlatform;
  designWidth: number;
  rpxMode: RpxMode;
  fixedWidth?: number;
  pxScale: number;
  eventMode: EventMode;
  /**
   * `compat` (default) lowers WeChat semantics onto the generated Runtime. `native` emits React
   * and React Navigation code where it is provably equivalent and keeps the Runtime elsewhere,
   * reporting each remaining module as a `strategy.compat` task.
   */
  strategy?: MigrationStrategy;
  fs?: VirtualFileSystem;
  plugins?: CompilerPlugin[];
  targets?: TargetBackend[];
  emitIR?: boolean;
  emitSourceMaps?: boolean;
  capabilities?: Record<string, boolean | { provider: string }>;
  cache?: StageCache;
  resolveAlias?: Record<string, string>;
  miniprogramRoot?: string;
  styles?: {
    entries?: Record<string, string>;
    allowExternalImports?: false;
  };
  ignore?: string[];
  signal?: AbortSignalLike;
}

export interface GeneratedFile {
  path: string;
  content: string | Uint8Array;
  kind: 'code' | 'asset' | 'report' | 'config';
}

export interface FeatureStats {
  detected: number;
  supported: number;
  partial: number;
  manual: number;
  unsupported: number;
}

export interface FeatureCoverage {
  template: FeatureStats;
  script: FeatureStats;
  style: FeatureStats;
  wxs: FeatureStats;
  config: FeatureStats;
  api: FeatureStats;
}

export interface ManifestFileRecord {
  path: string;
  kind: GeneratedFile['kind'];
  sha256: string;
  ownership: 'generated' | 'custom-seed';
  sources: string[];
}

export interface CompilationManifest {
  schemaVersion: 2;
  /** Entry relative to the compiler's virtual filesystem, absent in older v2 manifests. */
  entry?: string;
  /** Unit scope of a `convert` candidate. Absent for whole compilations. */
  unit?: { id: string; kind: string; emit: string; deps: string; part?: string };
  irVersion: 2;
  compilerVersion: string;
  upstreamRef: string;
  inputHash: string;
  configHash: string;
  migration: MigrationMode;
  mode: Strictness;
  target: TargetPlatform;
  sourceToTarget: Record<string, string[]>;
  generatedFiles: ManifestFileRecord[];
  contracts: Record<string, ComponentContract>;
  stateModes: Record<string, 'hooks' | 'store' | 'unresolved'>;
  routes: { routeId: string; pagePath: string; screenName: string; isTab: boolean }[];
  stylesOrigin: Record<string, string[]>;
  assets: { source: string; target: string; kind: 'local' | 'remote'; sha256?: string }[];
  apiCapabilities: { api: string; support: string; count: number; dependencies: string[] }[];
  dependencies: Record<string, string>;
  permissions: string[];
  diagnosticCounts: { error: number; warning: number; info: number; blocking: number };
  coverage: FeatureCoverage;
  manualTasks: string[];
}

export type CheckStatus = 'PASS' | 'FAIL' | 'NOT RUN';
export interface MigrationTask {
  id: string;
  priority: 'critical' | 'high' | 'normal';
  blocking: boolean;
  message: string;
  action: string;
  sources: string[];
  targets: string[];
  affected: string[];
}
export interface MigrationReport {
  diagnostics: readonly Diagnostic[];
  tasks: MigrationTask[];
  units: { name: string; kind: string; status: 'converted' | 'partial' | 'placeholder' }[];
  checks: Record<string, CheckStatus>;
  dependencies: Record<string, string>;
  permissions: string[];
  coverage: FeatureCoverage;
  apiCapabilities: CompilationManifest['apiCapabilities'];
}
export interface CompileResult {
  report: MigrationReport;
  status: 'success' | 'partial' | 'failed';
  files: GeneratedFile[];
  diagnostics: Diagnostic[];
  manifest: CompilationManifest;
}

export interface OverrideOptions {
  override?: boolean;
}

export interface ComponentRule {
  tag: string;
  rnComponent: string;
  importFrom?: string;
  dependencies?: Record<string, string>;
  propMap?: Record<string, string>;
  eventMap?: Record<string, string>;
  defaultProps?: Record<string, string | boolean | number>;
  wrapChildrenInText?: boolean;
  unsupportedAttrs?: string[];
}

export interface StylePropertyRule {
  property: string;
  rnProperty?: string;
  transform?: (rawValue: string) => StyleDeclarationIR['value'] | null;
}

export interface ApiRule {
  name: string;
  support: 'native' | 'adapter' | 'manual' | 'unsupported';
  capabilities: string[];
  dependencies: Record<string, string>;
  permissions?: {
    ios?: Record<string, string>;
    android?: string[];
  };
  adapterTemplate?: string;
  helperCall?: string;
  importFrom?: string;
  note?: string;
}

export interface PreprocessorRule {
  extension: string;
  compile: (
    source: string,
    filename: string,
  ) => Promise<{ css: string; map?: string; dependencies: string[] }>;
}

export type CompilerPass = (ctx: {
  components: ComponentIR[];
  project?: ProjectIR;
  dependencies: Dependency[];
  diagnostics: Diagnostic[];
}) => void | Promise<void>;

export interface TargetEmitComponentContext {
  component: ComponentIR;
  templatesMap: ReadonlyMap<string, UiNode[]>;
  appStyles: readonly StyleRuleIR[];
  outDir: string;
  ctx: CompilationContext;
  componentRules: ReadonlyMap<string, ComponentRule>;
  stylePropertyRules: ReadonlyMap<string, StylePropertyRule>;
  apiRules: ReadonlyMap<string, ApiRule>;
}

export interface TargetEmitProjectContext {
  project: ProjectIR;
  units: Array<{
    ir: ComponentIR;
    templatesMap: ReadonlyMap<string, UiNode[]>;
    outDir: string;
  }>;
  ctx: CompilationContext;
  componentRules: ReadonlyMap<string, ComponentRule>;
  stylePropertyRules: ReadonlyMap<string, StylePropertyRule>;
  apiRules: ReadonlyMap<string, ApiRule>;
  /** Emit the application shell when `project.appConfig` is set. Defaults to true. */
  scaffold?: boolean;
  /** Script modules to convert even when no unit imports them, relative to the VFS root. */
  moduleEntries?: string[];
}

export type TargetFragment = Omit<
  Extract<ConvertArtifact, { emit: 'fragment' }>,
  'emit' | 'part' | 'sha256' | 'path'
>;

export interface TargetApiCapability {
  support: string;
  count: number;
  dependencies: Record<string, string>;
  permissions?: {
    ios?: Record<string, string>;
    android?: string[];
  };
}

export interface TargetEmitResult {
  files: GeneratedFile[];
  sourceToTarget: Record<string, string[]>;
  apiCapabilities: Map<string, TargetApiCapability>;
  usedAssets: Set<string>;
}

export interface TargetBackend {
  readonly id: TargetPlatform;
  readonly displayName: string;
  emitComponent(input: TargetEmitComponentContext): Promise<TargetEmitResult>;
  emitProject?(input: TargetEmitProjectContext): Promise<TargetEmitResult>;
  validateGeneratedFile?(file: GeneratedFile, ctx: CompilationContext): void;
  /** Module specifiers a generated file imports, used to compute a unit's file closure. */
  listImports?(file: GeneratedFile): string[];
  /** Extracts an embeddable fragment from one generated file. */
  createFragment?(file: GeneratedFile): TargetFragment | undefined;
  /** Minimal empty host app for incremental migration into a new directory. */
  createHostShell?(input: {
    projectName: string;
    sourceTsConfig?: SourceTsConfigFlags;
  }): Promise<GeneratedFile[]>;
}

export interface StageCache {
  read(key: string): Promise<string | undefined>;
  write(key: string, value: string): Promise<void>;
}
export interface DependencyRule {
  source: string;
  target: string;
  version: string;
  transformImport?: (specifier: string) => string;
}
export interface PluginApi {
  registerDependency(rule: DependencyRule): void;
  registerTarget(backend: TargetBackend, opts?: OverrideOptions): void;
  registerComponent(rule: ComponentRule, opts?: OverrideOptions): void;
  registerStyleProperty(rule: StylePropertyRule): void;
  registerApi(rule: ApiRule, opts?: OverrideOptions): void;
  registerPreprocessor(rule: PreprocessorRule): void;
  addPass(stage: 'normalize' | 'analyze' | 'lower', pass: CompilerPass): void;
}

export interface CompilerPlugin {
  name: string;
  apiVersion: 2;
  cacheKey?: string;
  setup(api: PluginApi): void;
}
