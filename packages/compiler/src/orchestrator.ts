import {
  createCompilationContext,
  DiagnosticCodes,
  hasBlockingDiagnostics,
  IR_VERSION,
  normalizeCompileOptions,
  normalizePosixPath,
  sha256,
  stableStringify,
  toPascalCase,
  type CompileOptions,
  type CompileResult,
  type ComponentConfigIR,
  type ComponentInput,
  type ComponentIR,
  type ComponentRule,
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
  createReactNativeTier1Plugin,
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

export async function compile(
  input: ComponentInput,
  partialOptions?: Partial<CompileOptions>,
): Promise<CompileResult> {
  const options = normalizeCompileOptions(partialOptions, 'view');
  if (options.migration === 'project') {
    throw new Error('compile() does not support migration="project"; use compileProject() instead');
  }

  const ctx = createCompilationContext(options);
  const registry = new PluginRegistry();
  registry.registerBuiltinTarget(reactNativeTarget);
  registry.loadTargets(options.targets, ctx);
  const plugins = [
    ...(options.tier1 && options.target === 'react-native' ? [createReactNativeTier1Plugin()] : []),
    ...(options.plugins ?? []),
  ];
  registry.loadPlugins(plugins, ctx);

  const inputHash = sha256(
    stableStringify({
      componentName: input.componentName,
      filename: input.filename,
      wxml: input.wxml,
      script: input.script,
      styles: input.styles,
      json: input.json,
      typeHints: input.typeHints,
    }),
  );

  const normWxml = normalizePosixPath(input.filename);
  const config: ComponentConfigIR = input.json
    ? parseComponentConfig(input.json.content, input.json.path, ctx)
    : defaultComponentConfig();

  let script: ScriptIR | undefined;
  if (input.script && options.migration !== 'view') {
    script = analyzeScript(input.script.content, input.script.path, ctx);
  }

  const styleRules: StyleRuleIR[] = [];
  const styleDeps: string[] = [];
  if (input.styles && input.styles.length > 0) {
    if (input.styles.length > 1) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.STYLE_MULTI_ENTRY_CONFLICT,
        severity: 'error',
        message: `Multiple style inputs provided for "${input.componentName}" without explicit entry selection`,
        span: { file: input.styles[0]!.path, start: 0, end: 0 },
        feature: 'style.entry',
        blocking: true,
      });
    } else {
      const sFile = input.styles[0]!;
      const parsedStyle = await parseStyleSource(sFile.content, sFile.path, ctx);
      styleRules.push(...parsedStyle.rules);
      styleDeps.push(sFile.path, ...parsedStyle.dependencies);
    }
  }

  const linked = await linkComponent({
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
      stylePropertyRules: registry.stylePropertyRules,
      apiRules: registry.apiRules,
    });
    codeFiles = emitted.files;
    sourceToTarget = emitted.sourceToTarget;
    apiCaps = emitted.apiCapabilities;
    usedAssets = emitted.usedAssets;
    validateGeneratedFiles(codeFiles, ctx, targetBackend);
  }

  const diagnostics = ctx.getDiagnostics();
  const blocking = hasBlockingDiagnostics(diagnostics);
  const status: CompileResult['status'] = blocking
    ? options.mode === 'strict'
      ? 'failed'
      : 'partial'
    : 'success';

  const finalCodeFiles = status === 'failed' ? [] : codeFiles;
  const { manifest, reportFiles } = buildManifestAndReports({
    inputHash,
    options,
    components,
    codeFiles: finalCodeFiles,
    diagnostics,
    sourceToTarget,
    assets: [...usedAssets]
      .sort()
      .map((a) => ({ source: a, target: `src/generated/assets/${a}`, kind: 'local' })),
    apiCaps,
  });

  return {
    status,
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
  const ctx = createCompilationContext(options, input.fs);
  const registry = new PluginRegistry();
  registry.registerBuiltinTarget(reactNativeTarget);
  registry.loadTargets(options.targets, ctx);
  const plugins = [
    ...(options.tier1 && options.target === 'react-native' ? [createReactNativeTier1Plugin()] : []),
    ...(options.plugins ?? []),
  ];
  registry.loadPlugins(plugins, ctx);

  let projectRoot = '';
  if (await input.fs.exists('project.config.json')) {
    const projCfg = await input.fs.readText('project.config.json');
    const mpRoot = extractMiniprogramRoot(projCfg);
    if (mpRoot && mpRoot !== '.' && (await input.fs.exists(`${mpRoot}/app.json`))) {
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
  if (!(await input.fs.exists(appJsonPath))) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      message: `Missing required "${appJsonPath}" for project migration`,
      span: { file: appJsonPath, start: 0, end: 0 },
      feature: 'project.entry',
      blocking: true,
    });
    const diagnostics = ctx.getDiagnostics();
    const { manifest, reportFiles } = buildManifestAndReports({
      inputHash: sha256('missing-app-json'),
      options,
      components: [],
      codeFiles: [],
      diagnostics,
      sourceToTarget: {},
      assets: [],
      apiCaps: new Map(),
    });
    return { status: 'failed', files: reportFiles, diagnostics, manifest };
  }

  const appJsonContent = await input.fs.readText(appJsonPath);
  const appConfig = parseAppConfig(appJsonContent, appJsonPath, ctx);
  ctx.configurePathResolution(appConfig.resolveAlias, projectRoot || undefined);
  const externalComponentRules = new Map<string, ComponentRule>();

  let appScript: ScriptIR | undefined;
  for (const cand of [joinRoot('app.ts'), joinRoot('app.js')]) {
    if (await input.fs.exists(cand)) {
      appScript = analyzeScript(await input.fs.readText(cand), cand, ctx);
      break;
    }
  }

  const appStyleEntry = await discoverStyleEntry(joinRoot('app'), ctx);
  const appStyles: StyleRuleIR[] = [];
  if (appStyleEntry) {
    const parsedAppStyle = await parseStyleSource(appStyleEntry.content, appStyleEntry.path, ctx);
    appStyles.push(...parsedAppStyle.rules);
  }

  const linkedUnits: Array<{
    ir: ComponentIR;
    templatesMap: Map<string, ComponentIR['template']>;
    outDir: string;
  }> = [];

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
    if (!(await input.fs.exists(wxmlPath))) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNRESOLVED_IMPORT,
        severity: 'error',
        message: `Missing WXML file for ${kind}: "${wxmlPath}"`,
        span: { file: wxmlPath, start: 0, end: 0 },
        feature: 'project.discovery',
        blocking: true,
      });
      visitedUnits.set(normUnit, 'done');
      return;
    }

    const wxmlSource = await input.fs.readText(wxmlPath);
    const jsonPath = joinRoot(`${normUnit}.json`);
    const rawConfig = (await input.fs.exists(jsonPath))
      ? parseComponentConfig(await input.fs.readText(jsonPath), jsonPath, ctx)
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
      if (await input.fs.exists(sCand)) {
        script = analyzeScript(await input.fs.readText(sCand), sCand, ctx);
        break;
      }
    }

    const styleEntry = await discoverStyleEntry(joinRoot(normUnit), ctx);
    const unitStyles: StyleRuleIR[] = [];
    const unitStyleDeps: string[] = [];
    if (styleEntry) {
      const parsed = await parseStyleSource(styleEntry.content, styleEntry.path, ctx);
      unitStyles.push(...parsed.rules);
      unitStyleDeps.push(styleEntry.path, ...parsed.dependencies);
    }

    const unitPascal = toPascalCase(normUnit);
    const linked = await linkComponent({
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

    for (const [tag, targetRef] of Object.entries(config.usingComponents)) {
      if (targetRef.startsWith('plugin://')) continue;
      if (registry.componentRules.has(tag)) continue;
      const targetWxml = joinRoot(`${targetRef}.wxml`);
      if (await input.fs.exists(targetWxml)) {
        await processUnit(targetRef, 'component', [...stack, normUnit]);
        continue;
      }

      const placeholderTag = config.componentPlaceholder?.[tag];
      const topDir = targetRef.split('/')[0] ?? '';
      const isExternalPackage =
        targetRef.startsWith('@') ||
        targetRef.startsWith('weui-miniprogram') ||
        (Boolean(topDir) && !(await input.fs.exists(joinRoot(topDir))));

      if (placeholderTag || isExternalPackage) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNRESOLVED_IMPORT,
          severity: 'warning',
          message: placeholderTag
            ? `Using placeholder <${placeholderTag}> for "${tag}" -> "${targetRef}" (missing local WXML)`
            : `External/npm component "${tag}" -> "${targetRef}" lowered as View stub; provide a ComponentRule plugin or native wrapper`,
          span: { file: jsonPath, start: 0, end: 0 },
          feature: placeholderTag ? 'config.componentPlaceholder' : 'config.externalComponent',
          blocking: false,
        });
        const placeholderBuiltin =
          placeholderTag && placeholderTag in BUILTIN_COMPONENT_RULES
            ? BUILTIN_COMPONENT_RULES[placeholderTag]!
            : BUILTIN_COMPONENT_RULES['view']!;
        if (!externalComponentRules.has(tag)) {
          externalComponentRules.set(tag, {
            tag,
            rnComponent: placeholderBuiltin.rnComponent,
            importFrom: placeholderBuiltin.importFrom ?? 'react-native',
            ...(placeholderBuiltin.propMap ? { propMap: placeholderBuiltin.propMap } : {}),
            ...(placeholderBuiltin.eventMap ? { eventMap: placeholderBuiltin.eventMap } : {}),
          });
        }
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

  const mergedComponentRules = new Map<string, ComponentRule>(externalComponentRules);
  for (const [k, v] of registry.componentRules) {
    mergedComponentRules.set(k, v);
  }

  if (targetBackend) {
    if (targetBackend.emitProject) {
      const emitted = await targetBackend.emitProject({
        project: projectIR,
        units: linkedUnits,
        ctx,
        componentRules: mergedComponentRules,
        stylePropertyRules: registry.stylePropertyRules,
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
          componentRules: mergedComponentRules,
          stylePropertyRules: registry.stylePropertyRules,
          apiRules: registry.apiRules,
        });
        codeFiles.push(...emitted.files);
        Object.assign(sourceToTarget, emitted.sourceToTarget);
        for (const [k, v] of emitted.apiCapabilities) apiCaps.set(k, v);
        for (const a of emitted.usedAssets) usedAssets.add(a);
      }
    }
  }

  // Copy local assets into target output
  const assetRecords: {
    source: string;
    target: string;
    kind: 'local' | 'remote';
    sha256?: string;
  }[] = [];
  for (const assetPath of [...usedAssets].sort()) {
    if (await input.fs.exists(assetPath)) {
      const bytes = await input.fs.readBinary(assetPath);
      const target = `src/generated/assets/${assetPath}`;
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

  validateGeneratedFiles(codeFiles, ctx, targetBackend);

  const allProjectFiles = await input.fs.list();
  const hashParts: string[] = [];
  for (const f of allProjectFiles) {
    hashParts.push(`${f}:${sha256(await input.fs.readBinary(f))}`);
  }
  const inputHash = sha256(hashParts.join('\n'));

  const diagnostics = ctx.getDiagnostics();
  const blocking = hasBlockingDiagnostics(diagnostics);
  const status: CompileResult['status'] = blocking
    ? options.mode === 'strict'
      ? 'failed'
      : 'partial'
    : 'success';

  const finalCodeFiles = status === 'failed' ? [] : codeFiles;
  const { manifest, reportFiles } = buildManifestAndReports({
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
    files: [...finalCodeFiles, ...reportFiles].sort((a, b) => a.path.localeCompare(b.path)),
    diagnostics,
    manifest,
  };
}
