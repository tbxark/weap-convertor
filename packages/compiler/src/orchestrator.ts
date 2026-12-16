import {
  createCompilationContext,
  cachedStage,
  DiagnosticCodes,
  hasBlockingDiagnostics,
  IR_VERSION,
  normalizeCompileOptions,
  normalizePosixPath,
  sha256,
  stableStringify,
  toPascalCase,
  type CompilationContext,
  type CompilationManifest,
  type VirtualFileSystem,
  type CompileOptions,
  type CompileResult,
  type ComponentConfigIR,
  type ComponentInput,
  type ComponentIR,
  type Dependency,
  type GeneratedFile,
  type ProjectInput,
  type ProjectIR,
  type ScriptIR,
  type StyleRuleIR,
  type TargetApiCapability,
  type TargetBackend,
} from '@weapp-convertor/core';
import { analyzeScript } from '@weapp-convertor/compiler-script';
import { discoverStyleEntry, parseStyleSource } from '@weapp-convertor/compiler-style';
import {
  defaultComponentConfig,
  extractMiniprogramRoot,
  parseAppConfig,
  parseComponentConfig,
} from '@weapp-convertor/compiler-config';
import {
  BUILTIN_COMPONENT_RULES,
  nativeCapabilities,
  reactNativeTarget,
} from '@weapp-convertor/target-react-native';
import { linkComponent } from './linker.js';
import { PluginRegistry } from './plugins.js';
import { buildManifestAndReports } from './report.js';
import { validateGeneratedFiles } from './validator.js';

function resolveTargetBackend(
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
async function analyzeCached(content: string, path: string, ctx: CompilationContext) {
  return cachedStage(ctx, 'script', [content, path], async (local) =>
    analyzeScript(content, path, local),
  );
}
async function styleCached(content: string, path: string, ctx: CompilationContext) {
  return cachedStage(ctx, 'style', [content, path], (local) =>
    parseStyleSource(content, path, local),
  );
}
async function linkCached({ ctx, ...input }: Parameters<typeof linkComponent>[0]) {
  const result = await cachedStage(ctx, 'link', input, async (local) => {
    const { ir, templatesMap } = await linkComponent({ ...input, ctx: local });
    return { ir, templates: [...templatesMap] };
  });
  return { ir: result.ir, templatesMap: new Map(result.templates) };
}

function startCompilation(options: CompileOptions, source?: VirtualFileSystem) {
  const hashes = new Map<string, string>();
  const tracked: VirtualFileSystem | undefined = source && {
    exists: (path) => source.exists(path),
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
  return { ctx, registry, hashInputs };
}

function compilationStatus(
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

async function copyAssets(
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

export async function compileEntry(
  fs: VirtualFileSystem,
  filename: string,
  componentName: string,
  options: Partial<CompileOptions>,
): Promise<CompileResult> {
  if (!/\.wxml$/i.test(filename)) throw new Error('Expected a .wxml entry file');
  const base = filename.slice(0, -5);
  const input: ComponentInput = { componentName, filename, wxml: await fs.readText(filename) };
  if (options.migration === 'component') {
    for (const path of [base + '.ts', base + '.js']) {
      if (await fs.exists(path)) {
        input.script = { path, content: await fs.readText(path) };
        break;
      }
    }
  }
  const json = base + '.json';
  if (await fs.exists(json)) input.json = { path: json, content: await fs.readText(json) };
  return compile(input, { ...options, fs });
}

export async function compile(
  input: ComponentInput,
  partialOptions?: Partial<CompileOptions>,
): Promise<CompileResult> {
  const options = normalizeCompileOptions(partialOptions, 'view');
  if (options.migration === 'project') {
    throw new Error('compile() does not support migration="project"; use compileProject() instead');
  }

  const { ctx, registry, hashInputs } = startCompilation(options, options.fs);

  const normWxml = normalizePosixPath(input.filename);
  const config: ComponentConfigIR = input.json
    ? parseComponentConfig(input.json.content, input.json.path, ctx)
    : defaultComponentConfig();

  let script: ScriptIR | undefined;
  if (input.script && options.migration !== 'view') {
    script = await analyzeCached(input.script.content, input.script.path, ctx);
  }

  const styleRules: StyleRuleIR[] = [];
  const styleDeps: string[] = [];
  let styleEntry = input.styles?.[0];
  const base = normWxml.replace(/\.wxml$/i, '');
  const explicit = options.styles?.entries?.[base];
  if (explicit || (!input.styles && options.fs)) {
    styleEntry =
      input.styles?.find((s) => s.path === explicit) ??
      (await discoverStyleEntry(base, ctx)) ??
      undefined;
  } else if (input.styles && input.styles.length > 1) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.STYLE_MULTI_ENTRY_CONFLICT,
      severity: 'error',
      message:
        'Multiple style inputs provided for "' +
        input.componentName +
        '" without explicit entry selection',
      span: { file: input.styles[0]!.path, start: 0, end: 0 },
      feature: 'style.entry',
      blocking: true,
    });
    styleEntry = undefined;
  }
  if (styleEntry) {
    const parsed = await styleCached(styleEntry.content, styleEntry.path, ctx);
    styleRules.push(...parsed.rules);
    styleDeps.push(styleEntry.path, ...parsed.dependencies);
  }

  const linked = await linkCached({
    id: toPascalCase(input.componentName),
    name: input.componentName,
    kind: options.migration === 'view' ? 'view' : 'component',
    wxmlSource: input.wxml,
    wxmlFile: normWxml,
    ...(script ? { script } : {}),
    styles: styleRules,
    styleDeps,
    config,
    ...(input.typeHints ? { typeHints: input.typeHints } : {}),
    ctx,
  });

  const components = [linked.ir];
  const dependencies: Dependency[] = [...linked.ir.dependencies];
  for (const stage of ['normalize', 'analyze', 'lower'] as const) {
    for (const entry of registry.passes[stage]) {
      const diags: ReturnType<typeof ctx.getDiagnostics> = [];
      await entry.pass({ components, dependencies, diagnostics: diags });
      for (const d of diags) ctx.addDiagnostic(d);
    }
  }

  const targetBackend = resolveTargetBackend(registry, ctx);
  const pascal = toPascalCase(input.componentName);
  const outDir = `src/generated/components/${pascal}`;

  let codeFiles: GeneratedFile[] = [];
  let sourceToTarget: Record<string, string[]> = {};
  let apiCaps = new Map<string, TargetApiCapability>();
  let usedAssets = new Set<string>();

  if (targetBackend) {
    const emitted = await targetBackend.emitComponent({
      component: linked.ir,
      templatesMap: linked.templatesMap,
      appStyles: [],
      outDir,
      ctx,
      componentRules: registry.componentRules,
      stylePropertyRules: ctx.stylePropertyRules,
      apiRules: registry.apiRules,
    });
    codeFiles = emitted.files;
    sourceToTarget = emitted.sourceToTarget;
    apiCaps = emitted.apiCapabilities;
    usedAssets = emitted.usedAssets;
  }
  const assetRecords = await copyAssets(ctx, usedAssets, codeFiles, sourceToTarget);
  validateGeneratedFiles(codeFiles, ctx, targetBackend);
  const inputHash = hashInputs(input);

  ctx.checkAborted();
  const diagnostics = ctx.getDiagnostics();
  const status = compilationStatus(options, diagnostics, Boolean(targetBackend));
  const finalCodeFiles = status === 'failed' ? [] : codeFiles;
  const { manifest, reportFiles, report } = buildManifestAndReports({
    inputHash,
    configFiles: input.json ? [normalizePosixPath(input.json.path)] : [],
    options,
    components,
    codeFiles: finalCodeFiles,
    diagnostics,
    sourceToTarget,
    assets: assetRecords,
    apiCaps,
  });

  return {
    status,
    report,
    files: [...finalCodeFiles, ...reportFiles].sort((a, b) => a.path.localeCompare(b.path)),
    diagnostics,
    manifest,
  };
}

export async function compileProject(
  input: ProjectInput,
  partialOptions?: Partial<CompileOptions>,
): Promise<CompileResult> {
  const options = normalizeCompileOptions(partialOptions, 'project');
  if (options.migration !== 'project')
    throw new Error('compileProject() requires project migration');
  const { ctx, registry, hashInputs } = startCompilation(options, input.fs);
  const fs = ctx.fs;
  let projectRoot = options.miniprogramRoot ? normalizePosixPath(options.miniprogramRoot) : '';
  if (!projectRoot && (await fs.exists('project.config.json'))) {
    const projCfg = await fs.readText('project.config.json');
    const mpRoot = extractMiniprogramRoot(projCfg);
    if (mpRoot && mpRoot !== '.' && (await fs.exists(`${mpRoot}/app.json`))) {
      projectRoot = mpRoot;
    }
  }
  const joinRoot = (rel: string): string => {
    const clean = normalizePosixPath(rel);
    if (
      !projectRoot ||
      projectRoot === '.' ||
      clean === projectRoot ||
      clean.startsWith(`${projectRoot}/`)
    ) {
      return clean;
    }
    return normalizePosixPath(`${projectRoot}/${clean}`);
  };

  const appJsonPath = joinRoot('app.json');
  const configFiles = [appJsonPath];
  if (!(await fs.exists(appJsonPath))) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      message: `Missing required "${appJsonPath}" for project migration`,
      span: { file: appJsonPath, start: 0, end: 0 },
      feature: 'project.entry',
      blocking: true,
    });
    const diagnostics = ctx.getDiagnostics();
    const { manifest, reportFiles, report } = buildManifestAndReports({
      inputHash: hashInputs(input.root),
      configFiles,
      options,
      components: [],
      codeFiles: [],
      diagnostics,
      sourceToTarget: {},
      assets: [],
      apiCaps: new Map(),
    });
    return { status: 'failed', report, files: reportFiles, diagnostics, manifest };
  }

  const appJsonContent = await fs.readText(appJsonPath);
  ctx.configurePathResolution(undefined, projectRoot || undefined);
  const appConfig = parseAppConfig(appJsonContent, appJsonPath, ctx);
  ctx.configurePathResolution(appConfig.resolveAlias, projectRoot || undefined);

  let appScript: ScriptIR | undefined;
  for (const cand of [joinRoot('app.ts'), joinRoot('app.js')]) {
    if (await fs.exists(cand)) {
      appScript = await analyzeCached(await fs.readText(cand), cand, ctx);
      break;
    }
  }

  const appStyleEntry = await discoverStyleEntry(joinRoot('app'), ctx);
  const appStyles: StyleRuleIR[] = [];
  if (appStyleEntry) {
    const parsedAppStyle = await styleCached(appStyleEntry.content, appStyleEntry.path, ctx);
    appStyles.push(...parsedAppStyle.rules);
  }

  const linkedUnits: Array<{
    ir: ComponentIR;
    templatesMap: Map<string, ComponentIR['template']>;
    outDir: string;
  }> = [];

  const owners = new Map<string, string>();
  const visitedUnits = new Map<string, 'visiting' | 'done'>();

  async function processUnit(
    unitRelPath: string,
    kind: 'page' | 'component',
    stack: string[],
  ): Promise<void> {
    ctx.checkAborted();
    const normUnit = normalizePosixPath(unitRelPath);
    const state = visitedUnits.get(normUnit);
    if (state === 'visiting') {
      ctx.addDiagnostic({
        code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
        severity: 'error',
        message: `Recursive component cycle detected: ${[...stack, normUnit].join(' -> ')}`,
        span: { file: `${normUnit}.json`, start: 0, end: 0 },
        feature: 'project.usingComponents',
        blocking: true,
      });
      return;
    }
    if (state === 'done') return;
    visitedUnits.set(normUnit, 'visiting');

    const wxmlPath = joinRoot(`${normUnit}.wxml`);
    if (!(await fs.exists(wxmlPath))) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNRESOLVED_IMPORT,
        severity: 'error',
        message: `Missing WXML file for ${kind}: "${wxmlPath}"`,
        span: { file: wxmlPath, start: 0, end: 0 },
        feature: 'project.discovery',
        blocking: true,
      });
    }
    const wxmlSource = (await fs.exists(wxmlPath))
      ? await fs.readText(wxmlPath)
      : '<view><text>Missing template ' + toPascalCase(normUnit) + '</text></view>';
    const jsonPath = joinRoot(`${normUnit}.json`);
    const hasConfig = await fs.exists(jsonPath);
    if (hasConfig) configFiles.push(jsonPath);
    const rawConfig = hasConfig
      ? parseComponentConfig(await fs.readText(jsonPath), jsonPath, ctx)
      : defaultComponentConfig();
    const mergedUsingComponents: Record<string, string> = {};
    for (const [tag, ref] of Object.entries(appConfig.usingComponents)) {
      if (joinRoot(ref) !== joinRoot(normUnit)) {
        mergedUsingComponents[tag] = ref;
      }
    }
    Object.assign(mergedUsingComponents, rawConfig.usingComponents);
    const config: ComponentConfigIR = {
      ...rawConfig,
      usingComponents: mergedUsingComponents,
    };

    let script: ScriptIR | undefined;
    for (const sCand of [joinRoot(`${normUnit}.ts`), joinRoot(`${normUnit}.js`)]) {
      if (await fs.exists(sCand)) {
        script = await analyzeCached(await fs.readText(sCand), sCand, ctx);
        break;
      }
    }

    // Static pages still need a container that supplies data and handlers.
    script ??= await analyzeCached(kind === 'page' ? 'Page({})' : 'Component({})', wxmlPath, ctx);

    const styleEntry = await discoverStyleEntry(joinRoot(normUnit), ctx);
    const unitStyles: StyleRuleIR[] = [];
    const unitStyleDeps: string[] = [];
    if (styleEntry) {
      const parsed = await styleCached(styleEntry.content, styleEntry.path, ctx);
      unitStyles.push(...parsed.rules);
      unitStyleDeps.push(styleEntry.path, ...parsed.dependencies);
    }

    const unitPascal = toPascalCase(normUnit);
    const owner = owners.get(unitPascal.toLowerCase());
    if (owner && owner !== normUnit) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.ROUTE_CONFLICT,
        severity: 'error',
        blocking: true,
        message: 'Generated name conflict between "' + owner + '" and "' + normUnit + '"',
        span: { file: wxmlPath, start: 0, end: 0 },
        feature: 'project.naming',
      });
      visitedUnits.set(normUnit, 'done');
      return;
    }
    owners.set(unitPascal.toLowerCase(), normUnit);
    const linked = await linkCached({
      id: unitPascal,
      name: unitPascal,
      kind,
      wxmlSource,
      wxmlFile: wxmlPath,
      ...(script ? { script } : {}),
      styles: unitStyles,
      styleDeps: unitStyleDeps,
      config,
      ctx,
    });

    const outDir =
      kind === 'page'
        ? `src/generated/screens/${unitPascal}`
        : `src/generated/components/${unitPascal}`;

    linkedUnits.push({ ir: linked.ir, templatesMap: linked.templatesMap, outDir });

    const usedRefs = new Set(
      linked.ir.dependencies.filter((dep) => dep.kind === 'component').map((dep) => dep.to),
    );
    for (const [tag, targetRef] of Object.entries(config.usingComponents)) {
      const local = Object.hasOwn(rawConfig.usingComponents, tag);
      if (!usedRefs.has(targetRef) && !local) continue;
      if (registry.componentRules.has(tag)) continue;
      if (targetRef.startsWith('plugin://')) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
          severity: 'error',
          blocking: true,
          feature: 'config.plugins',
          message: 'Plugin component requires a native rule: ' + tag,
          span: { file: jsonPath, start: 0, end: 0 },
        });
        continue;
      }
      const targetWxml = joinRoot(`${targetRef}.wxml`);
      if (await fs.exists(targetWxml)) {
        await processUnit(targetRef, 'component', [...stack, normUnit]);
        continue;
      }

      const placeholderTag = config.componentPlaceholder?.[tag];
      const isExternalPackage = !(local ? rawConfig : appConfig).localComponentTags?.includes(tag);

      if (placeholderTag || isExternalPackage) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNRESOLVED_IMPORT,
          severity: placeholderTag ? 'warning' : 'error',
          message: placeholderTag
            ? `Using placeholder <${placeholderTag}> for "${tag}" -> "${targetRef}" (missing local WXML)`
            : `External/npm component "${tag}" -> "${targetRef}" needs a custom component; provide a ComponentRule plugin or native wrapper`,
          span: { file: jsonPath, start: 0, end: 0 },
          feature: placeholderTag ? 'config.componentPlaceholder' : 'config.externalComponent',
          blocking: !placeholderTag,
          suggestion: placeholderTag
            ? 'Review the configured placeholder'
            : 'Implement src/custom/components/' + toPascalCase(tag) + '.tsx',
        });
        const placeholderBuiltin =
          placeholderTag && placeholderTag in BUILTIN_COMPONENT_RULES
            ? BUILTIN_COMPONENT_RULES[placeholderTag]!
            : BUILTIN_COMPONENT_RULES['view']!;
        (linked.ir.config.componentFallbacks ??= {})[tag] = placeholderTag
          ? placeholderBuiltin.tag
          : '__custom__';
        continue;
      }

      await processUnit(targetRef, 'component', [...stack, normUnit]);
    }

    visitedUnits.set(normUnit, 'done');
  }

  for (const route of appConfig.routes) {
    await processUnit(route.pagePath, 'page', []);
  }

  const components = linkedUnits.map((u) => u.ir);
  const projectIR: ProjectIR = {
    irVersion: IR_VERSION,
    root: input.root,
    appConfig,
    ...(appScript ? { appScript } : {}),
    appStyles,
    components,
    behaviors: new Map(),
    wxsModules: components.flatMap((c) => c.wxsModules),
    dependencies: components.flatMap((c) => c.dependencies),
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

  const assetRecords = await copyAssets(ctx, usedAssets, codeFiles, sourceToTarget);

  validateGeneratedFiles(codeFiles, ctx, targetBackend);

  const inputHash = hashInputs(input.root);

  ctx.checkAborted();
  const diagnostics = ctx.getDiagnostics();
  const status = compilationStatus(options, diagnostics, Boolean(targetBackend));
  const finalCodeFiles = status === 'failed' ? [] : codeFiles;
  const { manifest, reportFiles, report } = buildManifestAndReports({
    configFiles,
    inputHash,
    options,
    components,
    project: projectIR,
    codeFiles: finalCodeFiles,
    diagnostics,
    sourceToTarget,
    assets: assetRecords,
    apiCaps,
  });

  return {
    status,
    report,
    files: [...finalCodeFiles, ...reportFiles].sort((a, b) => a.path.localeCompare(b.path)),
    diagnostics,
    manifest,
  };
}
