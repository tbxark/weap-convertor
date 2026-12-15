import { parse } from '@babel/parser';
import {
  basenamePosix,
  DiagnosticCodes,
  relativePosix,
  toPascalCase,
  type CompilationContext,
  type ComponentIR,
  type GeneratedFile,
  type StyleRuleIR,
  type TargetApiCapability,
  type TargetBackend,
  type TargetEmitComponentContext,
  type TargetEmitProjectContext,
  type TargetEmitResult,
  type UiNode,
} from '@weapp-convertor/core';
import { collectComponentStyleBuckets, isTextOnlyStyleProp } from '@weapp-convertor/compiler-style';
import { getRuntimeTemplate, type RuntimeTemplateId } from '@weapp-convertor/runtime';
import { generateControllerAndIndex } from './controller-codegen.js';
import { generateProjectScaffold } from './project-codegen.js';
import { generateStylesFile } from './styles-codegen.js';
import { generateTypesFile } from './types-codegen.js';
import { generateViewFile } from './view-codegen.js';

async function emitSingleUnit(opts: {
  component: ComponentIR;
  templatesMap: ReadonlyMap<string, UiNode[]>;
  appStyles: readonly StyleRuleIR[];
  outDir: string;
  runtimeRoot: string;
  ctx: CompilationContext;
  componentRules: TargetEmitComponentContext['componentRules'];
  apiRules: TargetEmitComponentContext['apiRules'];
  sourceToTarget: Record<string, string[]>;
  usedRuntimeTemplates: Set<RuntimeTemplateId>;
  apiCaps: Map<string, TargetApiCapability>;
  usedAssets: Set<string>;
  extraComponentDeps: Record<string, string>;
}): Promise<GeneratedFile[]> {
  const {
    component,
    templatesMap,
    appStyles,
    outDir,
    runtimeRoot,
    ctx,
    componentRules,
    apiRules,
    sourceToTarget,
    usedRuntimeTemplates,
    apiCaps,
    usedAssets,
    extraComponentDeps,
  } = opts;

  const pascal = toPascalCase(component.name);
  const runtimeRelDir = relativePosix(outDir, runtimeRoot);
  const files: GeneratedFile[] = [];

  const isPage = component.kind === 'page';
  const { buckets, nodeStyleKeys, nodeTextStyleKeys, pageStyleBucket, hostStyleBucket } =
    collectComponentStyleBuckets(
      component.template,
      component.styles,
      appStyles,
      component.config,
      isPage,
      {
        splitTextOnlyProps: true,
        isTextOnlyProp: isTextOnlyStyleProp,
        textContainerTags: new Set(['button']),
      },
    );

  const wxsImports = new Map<string, string>();
  for (const wxs of component.wxsModules) {
    if (!wxs.isDependency) {
      const rel = relativePosix(outDir, wxs.targetFile.replace(/\.ts$/, ''));
      wxsImports.set(wxs.moduleName, rel.startsWith('.') ? rel : `./${rel}`);
    }
    files.push({
      path: wxs.targetFile,
      kind: 'code',
      content: wxs.code,
    });
  }

  const assetImports = new Map<string, string>();
  const collectAssetPaths = (nodes: ComponentIR['template']): void => {
    for (const n of nodes) {
      if (n.kind === 'element') {
        if (n.tag.toLowerCase() === 'image') {
          const srcAttr = n.attrs.find((a) => a.name === 'src');
          if (srcAttr?.value.kind === 'literal') {
            const raw = String(srcAttr.value.value);
            if (!/^https?:\/\//i.test(raw)) {
              const resolved = ctx.resolvePath(component.source, raw, true);
              const targetAsset = `src/generated/assets/${resolved}`;
              const rel = relativePosix(outDir, targetAsset);
              assetImports.set(resolved, rel.startsWith('.') ? rel : `./${rel}`);
            }
          }
        }
        collectAssetPaths(n.children);
      } else if (n.kind === 'fragment' || n.kind === 'unsupported') {
        collectAssetPaths(n.children);
      } else if (n.kind === 'if') {
        for (const b of n.branches) collectAssetPaths(b.body);
      } else if (n.kind === 'for') {
        collectAssetPaths(n.body);
      }
    }
  };
  collectAssetPaths(component.template);

  const hasSlots = component.contract.slots.length > 0;
  const needsDynamicLayoutProp = ctx.options.rpxMode === 'prop';

  const stylesCode = await generateStylesFile(
    buckets,
    pageStyleBucket,
    component.styles,
    ctx.options,
    hostStyleBucket,
  );
  const typesCode = await generateTypesFile(
    component,
    hasSlots,
    needsDynamicLayoutProp,
    runtimeRelDir,
  );
  if (component.contract.handlers.some((h) => h.signature.includes('WxmlEvent'))) {
    usedRuntimeTemplates.add('wxml');
  }

  const viewRes = await generateViewFile({
    component,
    nodeStyleKeys,
    nodeTextStyleKeys,
    styleBuckets: buckets,
    ...(pageStyleBucket ? { pageStyleBucket } : {}),
    ...(hostStyleBucket ? { hostStyleBucket } : {}),
    templatesMap,
    pluginComponentRules: componentRules,
    ctx,
    runtimeRelDir,
    wxsImports,
    assetImports,
  });

  for (const a of viewRes.usedAssets) usedAssets.add(a);
  for (const h of viewRes.usedRuntimeHelpers) usedRuntimeTemplates.add(h);
  Object.assign(extraComponentDeps, viewRes.usedComponentDependencies);

  const ctrlRes = await generateControllerAndIndex({
    component,
    ctx,
    runtimeRelDir,
    pluginApiRules: apiRules,
    hasSlots,
  });

  for (const tpl of ctrlRes.usedRuntimeTemplates) usedRuntimeTemplates.add(tpl);
  for (const [apiName, info] of ctrlRes.usedCapabilities) {
    const prev = apiCaps.get(apiName);
    apiCaps.set(apiName, {
      support: info.rule.support,
      count: (prev?.count ?? 0) + info.count,
      dependencies: { ...(prev?.dependencies ?? {}), ...info.rule.dependencies },
      ...(prev?.permissions || info.rule.permissions
        ? {
            permissions: {
              ios: { ...(prev?.permissions?.ios ?? {}), ...(info.rule.permissions?.ios ?? {}) },
              android: [
                ...new Set([
                  ...(prev?.permissions?.android ?? []),
                  ...(info.rule.permissions?.android ?? []),
                ]),
              ],
            },
          }
        : {}),
    });
  }

  const emittedPaths: string[] = [];
  const addCodeFile = (relName: string, content: string) => {
    const full = `${outDir}/${relName}`;
    emittedPaths.push(full);
    files.push({ path: full, kind: 'code', content });
  };

  addCodeFile('styles.ts', stylesCode);
  addCodeFile('types.ts', typesCode);
  addCodeFile(`${pascal}View.tsx`, viewRes.code);
  if (viewRes.sourceMap) {
    addCodeFile(`${pascal}View.tsx.map`, viewRes.sourceMap);
  }
  if (ctrlRes.hookCode) {
    addCodeFile(`use${pascal}.ts`, ctrlRes.hookCode);
  }
  addCodeFile('index.tsx', ctrlRes.indexCode);

  sourceToTarget[component.source] = emittedPaths;
  return files;
}

export const reactNativeTarget: TargetBackend = {
  id: 'react-native',
  displayName: 'React Native (TSX / Expo / Bare)',

  async emitComponent(input: TargetEmitComponentContext): Promise<TargetEmitResult> {
    const runtimeRoot = 'src/generated/runtime';
    const sourceToTarget: Record<string, string[]> = {};
    const usedRuntimeTemplates = new Set<RuntimeTemplateId>();
    const apiCapabilities = new Map<string, TargetApiCapability>();
    const usedAssets = new Set<string>();
    const extraComponentDeps: Record<string, string> = {};

    const files = await emitSingleUnit({
      component: input.component,
      templatesMap: input.templatesMap,
      appStyles: input.appStyles,
      outDir: input.outDir,
      runtimeRoot,
      ctx: input.ctx,
      componentRules: input.componentRules,
      apiRules: input.apiRules,
      sourceToTarget,
      usedRuntimeTemplates,
      apiCaps: apiCapabilities,
      usedAssets,
      extraComponentDeps,
    });

    if (Object.keys(extraComponentDeps).length > 0) {
      apiCapabilities.set('component.deps', {
        support: 'adapter',
        count: Object.keys(extraComponentDeps).length,
        dependencies: extraComponentDeps,
      });
    }

    for (const tplId of [...usedRuntimeTemplates].sort()) {
      const tpl = getRuntimeTemplate(tplId);
      files.push({
        path: tpl.targetPath,
        kind: 'code',
        content: tpl.content,
      });
    }

    return { files, sourceToTarget, apiCapabilities, usedAssets };
  },

  async emitProject(input: TargetEmitProjectContext): Promise<TargetEmitResult> {
    const { project, units, ctx, componentRules, apiRules } = input;
    const runtimeRoot = 'src/generated/runtime';
    const sourceToTarget: Record<string, string[]> = {};
    const usedRuntimeTemplates = new Set<RuntimeTemplateId>([
      'adapters/navigation',
      'adapters/app',
    ]);
    const apiCapabilities = new Map<string, TargetApiCapability>();
    const usedAssets = new Set<string>();
    const extraComponentDeps: Record<string, string> = {};
    const rawFiles: GeneratedFile[] = [];

    for (const unit of units) {
      const unitFiles = await emitSingleUnit({
        component: unit.ir,
        templatesMap: unit.templatesMap,
        appStyles: project.appStyles,
        outDir: unit.outDir,
        runtimeRoot,
        ctx,
        componentRules,
        apiRules,
        sourceToTarget,
        usedRuntimeTemplates,
        apiCaps: apiCapabilities,
        usedAssets,
        extraComponentDeps,
      });
      rawFiles.push(...unitFiles);
    }

    const seenPaths = new Set<string>();
    const files: GeneratedFile[] = [];
    for (const f of rawFiles) {
      if (!seenPaths.has(f.path)) {
        seenPaths.add(f.path);
        files.push(f);
      }
    }

    for (const tplId of [...usedRuntimeTemplates].sort()) {
      const tpl = getRuntimeTemplate(tplId);
      if (!seenPaths.has(tpl.targetPath)) {
        seenPaths.add(tpl.targetPath);
        files.push({
          path: tpl.targetPath,
          kind: 'code',
          content: tpl.content,
        });
      }
    }

    if (project.appConfig) {
      const extraDeps: Record<string, string> = { ...extraComponentDeps };
      const extraPermissions: { ios: Record<string, string>; android: string[] } = {
        ios: {},
        android: [],
      };
      for (const [, info] of apiCapabilities) {
        Object.assign(extraDeps, info.dependencies);
        if (info.permissions?.ios) {
          Object.assign(extraPermissions.ios, info.permissions.ios);
        }
        if (info.permissions?.android) {
          for (const p of info.permissions.android) {
            if (!extraPermissions.android.includes(p)) extraPermissions.android.push(p);
          }
        }
      }
      if (Object.keys(extraComponentDeps).length > 0) {
        apiCapabilities.set('component.deps', {
          support: 'adapter',
          count: Object.keys(extraComponentDeps).length,
          dependencies: extraComponentDeps,
        });
      }
      const projectName = basenamePosix(project.root || 'weapp-app') || 'weapp-app';
      const scaffoldFiles = await generateProjectScaffold({
        projectName,
        appConfig: project.appConfig,
        ...(project.appScript ? { appScript: project.appScript } : {}),
        components: project.components,
        extraDependencies: extraDeps,
        extraPermissions,
        options: ctx.options,
      });
      files.push(...scaffoldFiles);
    }

    return { files, sourceToTarget, apiCapabilities, usedAssets };
  },

  validateGeneratedFile(file: GeneratedFile, ctx: CompilationContext): void {
    if (file.kind !== 'code' || typeof file.content !== 'string') return;
    if (!/\.(ts|tsx|js|jsx)$/.test(file.path)) return;

    if (/@tarojs\//.test(file.content)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.INTERNAL_INVARIANT,
        severity: 'error',
        message: `Generated file "${file.path}" must not reference @tarojs/*`,
        feature: 'validate.taro',
        blocking: true,
      });
    }

    try {
      parse(file.content, {
        sourceType: 'module',
        plugins:
          file.path.endsWith('.tsx') || file.path.endsWith('.jsx')
            ? ['typescript', 'jsx']
            : ['typescript'],
      });
    } catch (err) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.OUTPUT_TYPECHECK_FAILED,
        severity: 'error',
        message: `Generated file "${file.path}" failed syntax validation: ${err instanceof Error ? err.message : String(err)}`,
        feature: 'validate.syntax',
        blocking: true,
      });
    }
  },
};
