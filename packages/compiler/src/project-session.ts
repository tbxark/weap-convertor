import {
  DiagnosticCodes,
  normalizePosixPath,
  toPascalCase,
  type AppConfigIR,
  type CompilationContext,
  type ComponentConfigIR,
  type ComponentIR,
  type ScriptIR,
  type SourceFile,
  type SourceTsConfigFlags,
  type StyleRuleIR,
  type UiNode,
} from '@weapp-convertor/core';
import {
  defaultComponentConfig,
  extractMiniprogramRoot,
  parseAppConfig,
  parseComponentConfig,
} from '@weapp-convertor/compiler-config';
import { discoverStyleEntry } from '@weapp-convertor/compiler-style';
import { BUILTIN_COMPONENT_RULES } from '@weapp-convertor/target-react-native';
import type { PluginRegistry } from './plugins.js';
import { analyzeCached, linkCached, styleCached } from './stages.js';

export interface LinkedUnit {
  ir: ComponentIR;
  templatesMap: Map<string, UiNode[]>;
  outDir: string;
  /** Unit path relative to the source root, without extension. */
  unit: string;
}

export type UnitKind = 'page' | 'component' | 'view';

export interface UnitOverrides {
  /** Style entry to use instead of the discovered same-name stylesheet. `null` disables styles. */
  style?: SourceFile | null;
  /** Placeholder template for a script-only unit. */
  wxmlSource?: string;
  /** Output directory for the unit. */
  outDir?: string;
}

/** Project-level context shared by whole-project and single-unit compilation. */
export interface ProjectSession {
  ctx: CompilationContext;
  registry: PluginRegistry;
  /** miniprogramRoot relative to the VFS root, '' when the VFS root is the source root. */
  projectRoot: string;
  joinRoot(rel: string): string;
  /** Strips projectRoot from a VFS path, returning a source-root-relative path. */
  toSourcePath(vfsPath: string): string;
  appJsonPath: string;
  appConfig?: AppConfigIR;
  appScript?: ScriptIR;
  appStyles: StyleRuleIR[];
  appStyleFiles: string[];
  appStyleVariables?: Record<string, string>;
  sourceTsConfig?: SourceTsConfigFlags;
  configFiles: string[];
  linkedUnits: LinkedUnit[];
  processUnit(
    unitRelPath: string,
    kind: UnitKind,
    stack?: string[],
    overrides?: UnitOverrides,
  ): Promise<LinkedUnit | undefined>;
}

export async function detectProjectRoot(ctx: CompilationContext): Promise<string> {
  const fs = ctx.fs;
  let projectRoot = ctx.options.miniprogramRoot
    ? normalizePosixPath(ctx.options.miniprogramRoot)
    : '';
  if (!projectRoot && (await fs.exists('project.config.json'))) {
    const projCfg = await fs.readText('project.config.json');
    const mpRoot = extractMiniprogramRoot(projCfg);
    if (mpRoot && mpRoot !== '.' && (await fs.exists(`${mpRoot}/app.json`))) {
      projectRoot = mpRoot;
    }
  }
  return projectRoot === '.' ? '' : projectRoot;
}

/**
 * Loads app.json, the app script and global styles when present. A missing app.json is
 * reported by the caller: whole-project compilation requires it, a single unit does not.
 */
export async function openProjectSession(
  ctx: CompilationContext,
  registry: PluginRegistry,
  options: { loadApp?: boolean } = {},
): Promise<ProjectSession> {
  const fs = ctx.fs;
  const projectRoot = await detectProjectRoot(ctx);
  const joinRoot = (rel: string): string => {
    const clean = normalizePosixPath(rel);
    if (!projectRoot || clean === projectRoot || clean.startsWith(`${projectRoot}/`)) {
      return clean;
    }
    return normalizePosixPath(`${projectRoot}/${clean}`);
  };
  const toSourcePath = (vfsPath: string) => {
    const clean = normalizePosixPath(vfsPath);
    return projectRoot && clean.startsWith(projectRoot + '/')
      ? clean.slice(projectRoot.length + 1)
      : clean;
  };
  const appJsonPath = joinRoot('app.json');
  const configFiles = [appJsonPath];
  const session: ProjectSession = {
    ctx,
    registry,
    projectRoot,
    joinRoot,
    toSourcePath,
    appJsonPath,
    appStyles: [],
    appStyleFiles: [],
    configFiles,
    linkedUnits: [],
    processUnit: async () => undefined,
  };
  if (await fs.exists(appJsonPath)) {
    const appJsonContent = await fs.readText(appJsonPath);
    ctx.configurePathResolution(undefined, projectRoot || undefined);
    session.appConfig = parseAppConfig(appJsonContent, appJsonPath, ctx);
    ctx.configurePathResolution(session.appConfig.resolveAlias, projectRoot || undefined);
    if (options.loadApp !== false) {
      await loadAppScript(session);
      await loadAppStyles(session);
    }
    for (const tsCand of [joinRoot('tsconfig.json'), 'tsconfig.json']) {
      if (await fs.exists(tsCand)) {
        try {
          const parsed = JSON.parse(await fs.readText(tsCand)) as {
            compilerOptions?: SourceTsConfigFlags;
          };
          if (parsed.compilerOptions) {
            session.sourceTsConfig = {
              ...(typeof parsed.compilerOptions.strict === 'boolean'
                ? { strict: parsed.compilerOptions.strict }
                : {}),
              ...(typeof parsed.compilerOptions.strictNullChecks === 'boolean'
                ? { strictNullChecks: parsed.compilerOptions.strictNullChecks }
                : {}),
              ...(typeof parsed.compilerOptions.noImplicitAny === 'boolean'
                ? { noImplicitAny: parsed.compilerOptions.noImplicitAny }
                : {}),
              ...(typeof parsed.compilerOptions.noUncheckedIndexedAccess === 'boolean'
                ? { noUncheckedIndexedAccess: parsed.compilerOptions.noUncheckedIndexedAccess }
                : {}),
            };
          }
        } catch {
          // ignore malformed tsconfig.json
        }
        break;
      }
    }
  } else {
    ctx.configurePathResolution(undefined, projectRoot || undefined);
  }

  const appUsing = session.appConfig?.usingComponents ?? {};
  const owners = new Map<string, string>();
  const visitedUnits = new Map<string, 'visiting' | 'done'>();
  const byUnit = new Map<string, LinkedUnit>();

  const normalizeComponentRef = (ref: string): string => {
    if (
      ref.startsWith('plugin://') ||
      ref.startsWith('wx://') ||
      ref.startsWith('weui-miniprogram')
    )
      return ref;
    return toSourcePath(ref);
  };

  session.processUnit = async function processUnit(
    unitRelPath: string,
    kind: UnitKind,
    stack: string[] = [],
    overrides: UnitOverrides = {},
  ): Promise<LinkedUnit | undefined> {
    ctx.checkAborted();
    const normUnit = toSourcePath(normalizePosixPath(unitRelPath));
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
      return undefined;
    }
    if (state === 'done') return byUnit.get(normUnit);
    visitedUnits.set(normUnit, 'visiting');

    const wxmlPath = joinRoot(`${normUnit}.wxml`);
    const hasWxml = await fs.exists(wxmlPath);
    if (!hasWxml && overrides.wxmlSource === undefined) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNRESOLVED_IMPORT,
        severity: 'error',
        message: `Missing WXML file for ${kind}: "${wxmlPath}"`,
        span: { file: wxmlPath, start: 0, end: 0 },
        feature: 'project.discovery',
        blocking: true,
      });
    }
    const wxmlSource = hasWxml
      ? await fs.readText(wxmlPath)
      : (overrides.wxmlSource ??
        '<view><text>Missing template ' + toPascalCase(normUnit) + '</text></view>');
    const jsonPath = joinRoot(`${normUnit}.json`);
    const hasConfig = await fs.exists(jsonPath);
    if (hasConfig) configFiles.push(jsonPath);
    const rawConfig = hasConfig
      ? parseComponentConfig(await fs.readText(jsonPath), jsonPath, ctx)
      : defaultComponentConfig();
    const mergedUsingComponents: Record<string, string> = {};
    for (const [tag, ref] of Object.entries(appUsing)) {
      const normalized = normalizeComponentRef(ref);
      if (joinRoot(normalized) !== joinRoot(normUnit)) {
        mergedUsingComponents[tag] = normalized;
      }
    }
    for (const [tag, ref] of Object.entries(rawConfig.usingComponents)) {
      mergedUsingComponents[tag] = normalizeComponentRef(ref);
    }
    const config: ComponentConfigIR = {
      ...rawConfig,
      usingComponents: mergedUsingComponents,
    };

    let script: ScriptIR | undefined;
    if (kind !== 'view') {
      for (const sCand of [joinRoot(`${normUnit}.ts`), joinRoot(`${normUnit}.js`)]) {
        if (await fs.exists(sCand)) {
          script = await analyzeCached(await fs.readText(sCand), sCand, ctx);
          break;
        }
      }
      // Static pages still need a container that supplies data and handlers.
      script ??= await analyzeCached(kind === 'page' ? 'Page({})' : 'Component({})', wxmlPath, ctx);
    }

    const styleEntry =
      overrides.style === undefined
        ? await discoverStyleEntry(joinRoot(normUnit), ctx)
        : overrides.style;
    const unitStyles: StyleRuleIR[] = [];
    const unitStyleDeps: string[] = [];
    if (styleEntry) {
      const parsed = await styleCached(
        styleEntry.content,
        styleEntry.path,
        ctx,
        session.appStyleVariables,
      );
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
      return undefined;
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
      overrides.outDir ??
      (kind === 'page'
        ? `src/generated/screens/${unitPascal}`
        : `src/generated/components/${unitPascal}`);

    const unit: LinkedUnit = {
      ir: linked.ir,
      templatesMap: linked.templatesMap,
      outDir,
      unit: normUnit,
    };
    session.linkedUnits.push(unit);
    byUnit.set(normUnit, unit);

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
      const isExternalPackage = !(
        local ? rawConfig : (session.appConfig ?? rawConfig)
      ).localComponentTags?.includes(tag);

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
    return unit;
  };
  return session;
}

export async function loadAppScript(session: ProjectSession): Promise<void> {
  if (session.appScript || !session.appConfig) return;
  for (const cand of [session.joinRoot('app.ts'), session.joinRoot('app.js')]) {
    if (await session.ctx.fs.exists(cand)) {
      session.appScript = await analyzeCached(
        await session.ctx.fs.readText(cand),
        cand,
        session.ctx,
      );
      return;
    }
  }
}

export async function loadAppStyles(session: ProjectSession): Promise<void> {
  if (session.appStyles.length || !session.appConfig) return;
  const appStyleEntry = await discoverStyleEntry(session.joinRoot('app'), session.ctx);
  if (appStyleEntry) {
    const parsed = await styleCached(appStyleEntry.content, appStyleEntry.path, session.ctx);
    session.appStyles.push(...parsed.rules);
    session.appStyleFiles.push(appStyleEntry.path, ...parsed.dependencies);
    if (parsed.variables && Object.keys(parsed.variables).length > 0) {
      session.appStyleVariables = parsed.variables;
    }
  }
}

/** Mirrors the cascade rule deciding whether a unit receives app-level styles. */
export function usesAppStyles(ir: ComponentIR): boolean {
  const { config } = ir;
  return (
    (ir.kind === 'page' && config.styleIsolation !== 'page-isolated') ||
    config.addGlobalClass ||
    ['apply-shared', 'shared', 'page-apply-shared', 'page-shared'].includes(config.styleIsolation)
  );
}
