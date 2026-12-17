import {
  createCompilationContext,
  cachedStage,
  DiagnosticCodes,
  hasBlockingDiagnostics,
  IR_VERSION,
  sha256,
  stableStringify,
  type CompilationContext,
  type CompilationManifest,
  type VirtualFileSystem,
  type CompileOptions,
  type CompileResult,
  type ComponentInput,
  type GeneratedFile,
  type ProjectIR,
  type TargetApiCapability,
  type TargetBackend,
} from '@weapp-convertor/core';
import { analyzeScript } from '@weapp-convertor/compiler-script';
import { parseStyleSource } from '@weapp-convertor/compiler-style';
import { nativeCapabilities, reactNativeTarget } from '@weapp-convertor/target-react-native';
import { linkComponent } from './linker.js';
import { PluginRegistry } from './plugins.js';
import type { ProjectSession } from './project-session.js';

export function resolveTargetBackend(
  registry: PluginRegistry,
  ctx: ReturnType<typeof createCompilationContext>,
): TargetBackend | undefined {
  const backend = registry.targetBackends.get(ctx.options.target);
  if (!backend) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
      severity: 'error',
      message: `Unknown or unregistered conversion target "${ctx.options.target}". Available targets: ${[...registry.targetBackends.keys()].join(', ')}`,
      feature: `target.${ctx.options.target}`,
      blocking: true,
    });
    return undefined;
  }
  return backend;
}

// Track the actual dependency graph, including transitive includes and binary assets.
// Unrelated files must not affect a compile or cause an extra full-directory read.
export async function analyzeCached(content: string, path: string, ctx: CompilationContext) {
  return cachedStage(ctx, 'script', [content, path], async (local) =>
    analyzeScript(content, path, local),
  );
}
export async function styleCached(
  content: string,
  path: string,
  ctx: CompilationContext,
  globalVariables?: Record<string, string>,
) {
  return cachedStage(ctx, 'style', [content, path, globalVariables ?? null], (local) =>
    parseStyleSource(content, path, local, undefined, undefined, globalVariables),
  );
}
export async function linkCached({ ctx, ...input }: Parameters<typeof linkComponent>[0]) {
  const result = await cachedStage(ctx, 'link', input, async (local) => {
    const { ir, templatesMap } = await linkComponent({ ...input, ctx: local });
    return { ir, templates: [...templatesMap] };
  });
  return { ir: result.ir, templatesMap: new Map(result.templates) };
}

export function startCompilation(options: CompileOptions, source?: VirtualFileSystem) {
  const hashes = new Map<string, string>();
  // Probed paths that did not exist, such as an optional same-name stylesheet.
  const missing = new Set<string>();
  const tracked: VirtualFileSystem | undefined = source && {
    async exists(path) {
      const found = await source.exists(path);
      if (!found) missing.add(path);
      return found;
    },
    list: (dir) => source.list(dir),
    ...(source.realpath ? { realpath: source.realpath.bind(source) } : {}),
    async readText(path) {
      const content = await source.readText(path);
      hashes.set(path, sha256(content));
      return content;
    },
    async readBinary(path) {
      const bytes = await source.readBinary(path);
      hashes.set(path, sha256(bytes));
      return bytes;
    },
  };
  const ctx = createCompilationContext(options, tracked);
  ctx.checkAborted();
  const registry = new PluginRegistry();
  registry.registerBuiltinTarget(reactNativeTarget);
  registry.loadTargets(options.targets, ctx);
  const plugins = [
    ...(options.target === 'react-native' ? [nativeCapabilities(options)] : []),
    ...(options.plugins ?? []),
  ];
  registry.loadPlugins(plugins, ctx);
  for (const [name, rule] of registry.apiRules) {
    const parts = rule.capabilities[0]?.split('.') ?? [];
    const choice =
      options.capabilities?.[name] ??
      options.capabilities?.[parts.join('.')] ??
      options.capabilities?.[parts.at(-1) ?? ''] ??
      options.capabilities?.[parts[0] ?? ''];
    if (choice === false)
      registry.apiRules.set(name, {
        name,
        capabilities: rule.capabilities,
        support: 'manual',
        dependencies: {},
        note: 'Disabled capability ' + name,
      });
    else if (typeof choice === 'object' && rule.helperCall) {
      registry.apiRules.set(name, {
        name,
        support: 'adapter',
        helperCall: rule.helperCall,
        capabilities: rule.capabilities,
        dependencies: {},
        importFrom: choice.provider,
      });
    }
  }

  const hashInputs = (entry: ComponentInput | string) =>
    sha256(stableStringify({ entry, files: Object.fromEntries(hashes) }));
  const readSet = () => ({
    files: Object.fromEntries([...hashes].sort(([a], [b]) => a.localeCompare(b))),
    missing: [...missing].filter((p) => !hashes.has(p)).sort(),
  });
  return { ctx, registry, hashInputs, readSet };
}

export function compilationStatus(
  options: CompileOptions,
  diagnostics: ReturnType<CompilationContext['getDiagnostics']>,
  targetBackend: boolean,
): CompileResult['status'] {
  const blocking = hasBlockingDiagnostics(diagnostics);
  return blocking
    ? options.mode === 'strict' ||
      !targetBackend ||
      diagnostics.some(
        (d) =>
          d.blocking &&
          (['MP7001', 'MP7003', 'MP5002', 'MP9001'].includes(d.code) ||
            d.feature?.startsWith('config.app') ||
            d.feature === 'config.pages' ||
            d.feature === 'config.tabBar' ||
            d.feature === 'config.subPackages'),
      )
      ? 'failed'
      : 'partial'
    : 'success';
}

export async function copyAssets(
  ctx: CompilationContext,
  usedAssets: Set<string>,
  codeFiles: GeneratedFile[],
  sourceToTarget: Record<string, string[]>,
): Promise<CompilationManifest['assets']> {
  // Copy local assets into target output
  const assetRecords: CompilationManifest['assets'] = [];
  for (const assetPath of [...usedAssets].sort()) {
    if (await ctx.fs.exists(assetPath)) {
      const bytes = await ctx.fs.readBinary(assetPath);
      const target = `src/generated/assets/${assetPath}`;
      sourceToTarget[assetPath] = [target];
      codeFiles.push({ path: target, kind: 'asset', content: bytes });
      assetRecords.push({ source: assetPath, target, kind: 'local', sha256: sha256(bytes) });
    } else {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNRESOLVED_IMPORT,
        severity: 'error',
        message: `Local asset not found: "${assetPath}"`,
        span: { file: assetPath, start: 0, end: 0 },
        feature: 'asset.local',
        blocking: true,
      });
    }
  }

  return assetRecords;
}

export interface EmittedProject {
  projectIR: ProjectIR;
  targetBackend: TargetBackend | undefined;
  codeFiles: GeneratedFile[];
  sourceToTarget: Record<string, string[]>;
  apiCaps: Map<string, TargetApiCapability>;
  usedAssets: Set<string>;
}

/** Runs plugin passes and target emission over the units linked in a session. */
export async function emitSession(
  session: ProjectSession,
  root: string,
  options: { scaffold?: boolean; moduleEntries?: string[] } = {},
): Promise<EmittedProject> {
  const { ctx, registry, linkedUnits, appConfig, appScript, appStyles, sourceTsConfig } = session;
  const components = linkedUnits.map((u) => u.ir);
  const projectIR: ProjectIR = {
    irVersion: IR_VERSION,
    root,
    ...(appConfig ? { appConfig } : {}),
    ...(appScript ? { appScript } : {}),
    appStyles,
    components,
    behaviors: new Map(),
    wxsModules: components.flatMap((c) => c.wxsModules),
    dependencies: components.flatMap((c) => c.dependencies),
    ...(sourceTsConfig ? { sourceTsConfig } : {}),
  };

  for (const stage of ['normalize', 'analyze', 'lower'] as const) {
    for (const entry of registry.passes[stage]) {
      const diags: ReturnType<typeof ctx.getDiagnostics> = [];
      await entry.pass({
        components,
        project: projectIR,
        dependencies: projectIR.dependencies,
        diagnostics: diags,
      });
      for (const d of diags) ctx.addDiagnostic(d);
    }
  }

  const targetBackend = resolveTargetBackend(registry, ctx);
  let codeFiles: GeneratedFile[] = [];
  const sourceToTarget: Record<string, string[]> = {};
  const apiCaps = new Map<string, TargetApiCapability>();
  const usedAssets = new Set<string>();

  if (targetBackend) {
    if (targetBackend.emitProject) {
      const emitted = await targetBackend.emitProject({
        project: projectIR,
        units: linkedUnits,
        ctx,
        componentRules: registry.componentRules,
        stylePropertyRules: ctx.stylePropertyRules,
        apiRules: registry.apiRules,
        ...(options.scaffold === false ? { scaffold: false } : {}),
        ...(options.moduleEntries?.length ? { moduleEntries: options.moduleEntries } : {}),
      });
      codeFiles = emitted.files;
      Object.assign(sourceToTarget, emitted.sourceToTarget);
      for (const [k, v] of emitted.apiCapabilities) apiCaps.set(k, v);
      for (const a of emitted.usedAssets) usedAssets.add(a);
    } else {
      for (const unit of linkedUnits) {
        const emitted = await targetBackend.emitComponent({
          component: unit.ir,
          templatesMap: unit.templatesMap,
          appStyles,
          outDir: unit.outDir,
          ctx,
          componentRules: registry.componentRules,
          stylePropertyRules: ctx.stylePropertyRules,
          apiRules: registry.apiRules,
        });
        codeFiles.push(...emitted.files);
        Object.assign(sourceToTarget, emitted.sourceToTarget);
        for (const [k, v] of emitted.apiCapabilities) apiCaps.set(k, v);
        for (const a of emitted.usedAssets) usedAssets.add(a);
      }
    }
  }
  return { projectIR, targetBackend, codeFiles, sourceToTarget, apiCaps, usedAssets };
}
