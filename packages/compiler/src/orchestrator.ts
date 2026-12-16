import {
  DiagnosticCodes,
  normalizeCompileOptions,
  normalizePosixPath,
  toPascalCase,
  type CompileOptions,
  type CompileResult,
  type ComponentConfigIR,
  type ComponentInput,
  type Dependency,
  type GeneratedFile,
  type ProjectInput,
  type ScriptIR,
  type StyleRuleIR,
  type TargetApiCapability,
  type VirtualFileSystem,
} from '@weapp-convertor/core';
import { discoverStyleEntry } from '@weapp-convertor/compiler-style';
import { defaultComponentConfig, parseComponentConfig } from '@weapp-convertor/compiler-config';
import { buildManifestAndReports } from './report.js';
import { validateGeneratedFiles } from './validator.js';
import { openProjectSession } from './project-session.js';
import {
  analyzeCached,
  compilationStatus,
  copyAssets,
  emitSession,
  linkCached,
  resolveTargetBackend,
  startCompilation,
  styleCached,
} from './stages.js';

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
    entry: normWxml,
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
  const session = await openProjectSession(ctx, registry);
  const { appJsonPath, configFiles } = session;

  if (!session.appConfig) {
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
      entry: appJsonPath,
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

  for (const route of session.appConfig.routes) {
    await session.processUnit(route.pagePath, 'page');
  }

  const { projectIR, targetBackend, codeFiles, sourceToTarget, apiCaps, usedAssets } =
    await emitSession(session, input.root);

  const assetRecords = await copyAssets(ctx, usedAssets, codeFiles, sourceToTarget);

  validateGeneratedFiles(codeFiles, ctx, targetBackend);

  const inputHash = hashInputs(input.root);

  ctx.checkAborted();
  const diagnostics = ctx.getDiagnostics();
  const status = compilationStatus(options, diagnostics, Boolean(targetBackend));
  const finalCodeFiles = status === 'failed' ? [] : codeFiles;
  const { manifest, reportFiles, report } = buildManifestAndReports({
    entry: appJsonPath,
    configFiles,
    inputHash,
    options,
    components: projectIR.components,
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
