import type {
  CompileOptions,
  DependencyRule,
  VirtualFileSystem,
  PreprocessorRule,
  StylePropertyRule,
} from './contracts.js';
import { createDiagnostic, sortDiagnostics, type Diagnostic } from './diagnostics.js';
import { resolveProjectPath } from './path.js';
import { SymbolAllocator } from './symbols.js';
import { MemoryVirtualFileSystem } from './vfs.js';

export const COMPILER_VERSION = '0.0.1';
export const UPSTREAM_REF = 'nervjs/taro@c2f66b7678ab8bfe46c00fda70626fc8ae75aadc';

export interface CompilationContext {
  readonly options: CompileOptions;
  readonly fs: VirtualFileSystem;
  readonly dependencyRules: Map<string, DependencyRule>;
  readonly allocator: SymbolAllocator;
  readonly preprocessors: Map<string, PreprocessorRule>;
  readonly stylePropertyRules: Map<string, StylePropertyRule>;
  readonly aliases: Readonly<Record<string, string>> | undefined;
  readonly miniprogramRoot: string | undefined;
  addDiagnostic(diag: Diagnostic): void;
  getDiagnostics(): Diagnostic[];
  checkAborted(): void;
  configurePathResolution(
    aliases?: Readonly<Record<string, string>>,
    miniprogramRoot?: string,
  ): void;
  resolvePath(fromFile: string, rawRef: string, relativeByDefault?: boolean): string;
}

export function createCompilationContext(
  options: CompileOptions,
  fs?: VirtualFileSystem,
): CompilationContext {
  const effectiveFs = fs ?? options.fs ?? new MemoryVirtualFileSystem();
  const allocator = new SymbolAllocator();

  const diagnostics: Diagnostic[] = [];
  let activeAliases: Readonly<Record<string, string>> | undefined = options.resolveAlias;
  let activeMiniprogramRoot: string | undefined = options.miniprogramRoot;

  return {
    options,
    fs: effectiveFs,
    allocator,
    dependencyRules: new Map(),
    preprocessors: new Map(),
    stylePropertyRules: new Map(),
    get aliases() {
      return activeAliases;
    },
    get miniprogramRoot() {
      return activeMiniprogramRoot;
    },
    addDiagnostic(diag: Diagnostic) {
      diagnostics.push(createDiagnostic(diag));
    },
    getDiagnostics() {
      return sortDiagnostics(diagnostics);
    },
    checkAborted() {
      if (options.signal?.aborted) {
        throw new Error('Compilation aborted by AbortSignal');
      }
    },
    configurePathResolution(aliases, miniprogramRoot) {
      activeAliases = aliases ? { ...aliases, ...options.resolveAlias } : options.resolveAlias;
      activeMiniprogramRoot = miniprogramRoot ?? activeMiniprogramRoot;
    },
    resolvePath(fromFile: string, rawRef: string, relativeByDefault = false) {
      return resolveProjectPath(fromFile, rawRef, {
        ...(activeAliases ? { aliases: activeAliases } : {}),
        ...(activeMiniprogramRoot ? { miniprogramRoot: activeMiniprogramRoot } : {}),
        relativeByDefault,
      });
    },
  };
}
