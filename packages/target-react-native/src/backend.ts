import { emitModules } from './modules.js';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import {
  basenamePosix,
  cachedStage,
  DiagnosticCodes,
  relativePosix,
  resolveRelativePosix,
  toPascalCase,
  type CompilationContext,
  type ComponentIR,
  type RouteIR,
  type SourceTsConfigFlags,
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
import { expoModules, getRuntimeTemplate, type RuntimeTemplateId } from '@weapp-convertor/runtime';
import { generateControllerAndIndex } from './controller-codegen.js';
import { generateHostShell, generateProjectScaffold } from './project-codegen.js';
import { generateStylesFile } from './styles-codegen.js';
import { generateTypesFile } from './types-codegen.js';
import { generateViewFile } from './view-codegen.js';
import { createFragment, listImports } from './fragments.js';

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
  routes?: readonly RouteIR[];
  sourceTsConfig?: SourceTsConfigFlags;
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
    outDir,
  });

  for (const asset of viewRes.usedAssets) {
    if (await ctx.fs.exists(asset)) {
      usedAssets.add(asset);
      continue;
    }
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNRESOLVED_IMPORT,
      severity: 'error',
      blocking: true,
      span: { file: component.source, start: 0, end: 0 },
      feature: 'asset.local',
      message: 'Local asset not found: ' + asset,
    });
    const rel = relativePosix(outDir, 'src/generated/assets/' + asset);
    viewRes.code = viewRes.code.replace(/\brequire\((['"])(.*?)\1\)/g, (raw, _quote, spec) =>
      spec === rel ? 'undefined' : raw,
    );
  }
  for (const h of viewRes.usedRuntimeHelpers) usedRuntimeTemplates.add(h);
  Object.assign(extraComponentDeps, viewRes.usedComponentDependencies);

  const usesSafeArea = stylesCode.includes('insets.');
  if (usesSafeArea) {
    extraComponentDeps['react-native-safe-area-context'] =
      expoModules['react-native-safe-area-context'];
  }

  const ctrlRes = await generateControllerAndIndex({
    component,
    ctx,
    runtimeRelDir,
    pluginApiRules: apiRules,
    hasSlots,
    usesSafeArea,
    ...(opts.routes ? { routes: opts.routes } : {}),
    ...(opts.sourceTsConfig ? { sourceTsConfig: opts.sourceTsConfig } : {}),
  });

  for (const tpl of ctrlRes.usedRuntimeTemplates) usedRuntimeTemplates.add(tpl);
  if (ctx.options.strategy === 'native')
    reportCompatModules(component, ctx, [
      ...(component.contract.handlers.some((h) => h.signature.includes('WxmlEvent'))
        ? (['wxml'] as const)
        : []),
      ...viewRes.usedRuntimeHelpers,
      ...ctrlRes.usedRuntimeTemplates,
    ]);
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

const COMPAT_ACTIONS: Partial<Record<RuntimeTemplateId, string>> = {
  wxml: 'Pass RN events or explicit values to handlers instead of WXML event objects, and iterate objects, strings or numbers explicitly',
  'adapters/navigation':
    'Dynamic URLs, callbacks and tab targets keep the adapter. Call the host navigator with explicit route names and params',
  'adapters/lifecycle':
    'Replace usePageLifecycle with useEffect and useFocusEffect, keeping load, show, ready, hide and unload order',
  'adapters/app': 'Replace getApp() with a host store, context or service',
  state:
    'Store mode keeps setData semantics such as synchronous reads after a write. Compute next values locally and retry with --state-mode hooks',
  path: 'Store mode keeps setData path updates. Compute next values locally and retry with --state-mode hooks',
  useInstance:
    'Store mode keeps setData semantics such as synchronous reads after a write. Compute next values locally and retry with --state-mode hooks',
};

/** Under the native strategy every remaining Runtime module becomes a reviewable task. */
function reportCompatModules(
  component: ComponentIR,
  ctx: CompilationContext,
  modules: readonly RuntimeTemplateId[],
) {
  for (const module of [...new Set(modules)].sort())
    ctx.addDiagnostic({
      code: DiagnosticCodes.COMPAT_FALLBACK,
      severity: 'warning',
      blocking: false,
      feature: 'strategy.compat',
      span: { file: component.source, start: 0, end: 0 },
      message: `${component.source} still uses src/generated/runtime/${module} under the native strategy`,
      suggestion:
        COMPAT_ACTIONS[module] ??
        'Bind this API to a host service or an RN library, then drop the adapter import',
    });
}

const SAFE_CHAINABLE_STUBS = new Set([
  'wx.createSelectorQuery',
  'wx.createIntersectionObserver',
  'wx.createCanvasContext',
  'wx.createOffscreenCanvas',
]);

const SAFE_NOOP_STUBS: Record<string, string> = {
  'wx.onNeedPrivacyAuthorization': 'undefined',
  'wx.getPrivacySetting': '{ needAuthorization: false }',
  'wx.requirePrivacyAuthorize': '{ errMsg: "requirePrivacyAuthorize:ok" }',
  'wx.openPrivacyContract': '{ errMsg: "openPrivacyContract:ok" }',
  'wx.getSetting': '{ authSetting: {} }',
  'wx.openSetting': '{ authSetting: {} }',
  'wx.showShareMenu': '{ errMsg: "showShareMenu:ok" }',
  'wx.hideShareMenu': '{ errMsg: "hideShareMenu:ok" }',
  'wx.updateShareMenu': '{ errMsg: "updateShareMenu:ok" }',
  'wx.showShareImageMenu': '{ errMsg: "showShareImageMenu:ok" }',
  'wx.canvasToTempFilePath': '{ tempFilePath: "" }',
};

function emitManualAdapters(
  files: GeneratedFile[],
  apiCapabilities: Map<string, TargetApiCapability>,
) {
  for (const [name, cap] of apiCapabilities) {
    if (!['manual', 'unsupported'].includes(cap.support)) continue;
    const helper = 'manual' + toPascalCase(name.replace(/^wx\./, ''));
    const path = 'src/custom/adapters/' + helper + '.ts';
    let content: string;
    if (SAFE_CHAINABLE_STUBS.has(name)) {
      content = `export function ${helper}(..._args:unknown[]):any{
 console.warn(${JSON.stringify(`[weapp-convertor] ${name} requires manual implementation; returning safe chainable stub`)});
 const noop:()=>void=()=>undefined;
 const emptyRect={id:'',dataset:{},left:0,right:0,top:0,bottom:0,width:0,height:0,scrollLeft:0,scrollTop:0,scrollWidth:0,scrollHeight:0};
 const results:any[]=[];
 const proxy:any=new Proxy({
  boundingClientRect(cb?:(r:any)=>void){results.push(emptyRect);if(cb)setTimeout(()=>cb(emptyRect),0);return proxy;},
  scrollOffset(cb?:(r:any)=>void){results.push(emptyRect);if(cb)setTimeout(()=>cb(emptyRect),0);return proxy;},
  fields(_f:unknown,cb?:(r:any)=>void){const res:Record<string,any>={node:null,width:0,height:0,dataset:{}};results.push(res);if(cb)setTimeout(()=>cb(res),0);return proxy;},
  node(cb?:(r:any)=>void){const res:Record<string,any>={node:null};results.push(res);if(cb)setTimeout(()=>cb(res),0);return proxy;},
  exec(cb?:(r:any[])=>void){const out=[...results];results.length=0;if(cb)setTimeout(()=>cb(out),0);return proxy;},
  observe(_sel:string,cb?:(r:any)=>void){void cb;return proxy;},
  disconnect:noop,
  getContext:()=>proxy,
  measureText:()=>({width:0}),
  getImageData:()=>({data:new Uint8ClampedArray(4),width:1,height:1}),
  createLinearGradient:()=>({addColorStop:noop}),
  createRadialGradient:()=>({addColorStop:noop}),
  createPattern:()=>({}),
  toDataURL:()=>'',
 } as Record<string|symbol,unknown>,{
  get(target,prop){if(prop in target)return target[prop];return ()=>proxy;},
 });
 return proxy;
}
`;
    } else if (name in SAFE_NOOP_STUBS) {
      const payload = SAFE_NOOP_STUBS[name]!;
      content = `export function ${helper}(..._args:unknown[]):any{
 console.warn(${JSON.stringify(`[weapp-convertor] ${name} requires manual implementation; returning safe no-op stub`)});
 const options=_args.find((arg):arg is {success?:(res:any)=>void;complete?:(res:any)=>void}=>typeof arg==='object'&&arg!==null&&!Array.isArray(arg)&&('success' in arg||'complete' in arg));
 const result:any=${payload};
 setTimeout(()=>{try{options?.success?.(result);}finally{options?.complete?.(result);}},0);
}
`;
    } else {
      content = `export function ${helper}(..._args:unknown[]):any{
 const failure={errMsg:${JSON.stringify(name + ':fail implementation required')}};
 console.warn(${JSON.stringify(`[weapp-convertor] ${name} is not implemented yet`)});
 const options=_args.find((arg):arg is {fail?:(error:{errMsg:string})=>void;complete?:(result:unknown)=>void}=>typeof arg==='object'&&arg!==null&&!Array.isArray(arg)&&('fail' in arg||'complete' in arg));
 try{
  if(options?.fail)options.fail(failure);else throw new Error(failure.errMsg);
 }finally{options?.complete?.(failure);}
}
`;
    }
    files.push({
      path,
      kind: 'code',
      content,
    });
  }
}
// Syntax and import checks share one parse per file, including on a failed parse.
const syntaxCache = new WeakMap<GeneratedFile, { source: string; ast?: t.File; error?: unknown }>();
function parseOutput(file: GeneratedFile) {
  const source = String(file.content);
  const cached = syntaxCache.get(file);
  if (cached?.source === source) {
    if (cached.ast) return cached.ast;
    throw cached.error;
  }
  try {
    const ast = parse(source, {
      sourceType: 'module',
      plugins: /\.[jt]sx$/.test(file.path) ? ['typescript', 'jsx'] : ['typescript'],
    });
    syntaxCache.set(file, { source, ast });
    return ast;
  } catch (error) {
    syntaxCache.set(file, { source, error });
    throw error;
  }
}

export function checkImports(
  files: GeneratedFile[],
  ctx: CompilationContext,
  assets: Set<string>,
  dependencies: Record<string, string>,
) {
  const paths = new Set([
    ...files.map((file) => file.path),
    ...[...assets].map((a) => 'src/generated/assets/' + a),
  ]);
  const pkg = files.find((file) => file.path === 'package.json');
  const declared = new Set(
    pkg
      ? Object.keys(JSON.parse(String(pkg.content)).dependencies ?? {})
      : ['react', 'react-native', '@react-navigation/native', ...Object.keys(dependencies)],
  );
  for (const file of files) {
    if (!/\.[jt]sx?$/.test(file.path) || typeof file.content !== 'string') continue;
    let ast: t.File;
    try {
      ast = parseOutput(file);
    } catch {
      continue;
    }
    const imports: t.StringLiteral[] = [];
    t.traverseFast(ast, (node) => {
      if (
        t.isImportDeclaration(node) ||
        t.isExportNamedDeclaration(node) ||
        t.isExportAllDeclaration(node) ||
        t.isImportExpression(node)
      ) {
        if (t.isStringLiteral(node.source)) imports.push(node.source);
      } else if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee, { name: 'require' }) &&
        t.isStringLiteral(node.arguments[0])
      ) {
        imports.push(node.arguments[0]);
      }
    });
    for (const literal of imports) {
      const spec = literal.value;
      if (spec.startsWith('.')) {
        const path = resolveRelativePosix(file.path, spec);
        if (
          ['', '.ts', '.tsx', '.js', '/index.ts', '/index.tsx'].some((ext) => paths.has(path + ext))
        )
          continue;
      } else if (
        declared.has(
          spec
            .split('/')
            .slice(0, spec.startsWith('@') ? 2 : 1)
            .join('/'),
        )
      )
        continue;
      ctx.addDiagnostic({
        code: 'MP5001',
        blocking: true,
        severity: 'error',
        feature: 'validate.imports',
        span: { file: file.path, start: literal.start ?? 0, end: literal.end ?? 0 },
        message: 'Unresolved generated import ' + spec + ' in ' + file.path,
      });
    }
  }
}
export const reactNativeTarget: TargetBackend = {
  id: 'react-native',
  displayName: 'React Native (Expo)',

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

    if (usedRuntimeTemplates.has('adapters/lifecycle')) {
      usedRuntimeTemplates.add('adapters/navigation');
    }
    for (const tplId of [...usedRuntimeTemplates].sort()) {
      const tpl = getRuntimeTemplate(tplId);
      files.push({
        path: tpl.targetPath,
        kind: 'code',
        content: tpl.content,
      });
    }

    emitManualAdapters(files, apiCapabilities);
    checkImports(
      files,
      input.ctx,
      usedAssets,
      Object.assign({}, ...Array.from(apiCapabilities.values(), (cap) => cap.dependencies)),
    );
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
      ctx.checkAborted();
      const emitted = await cachedStage(
        ctx,
        'rn-codegen',
        [
          unit.ir,
          [...unit.templatesMap],
          project.appStyles,
          unit.outDir,
          ctx.options.strategy === 'native' ? project.appConfig?.routes : null,
          project.sourceTsConfig ?? null,
        ],
        async (local) => {
          const templates = new Set<RuntimeTemplateId>(),
            assets = new Set<string>(),
            caps = new Map<string, TargetApiCapability>();
          const outputs: Record<string, string[]> = {},
            deps: Record<string, string> = {};
          const files = await emitSingleUnit({
            component: unit.ir,
            templatesMap: unit.templatesMap,
            appStyles: project.appStyles,
            outDir: unit.outDir,
            runtimeRoot,
            ctx: local,
            componentRules,
            apiRules,
            sourceToTarget: outputs,
            usedRuntimeTemplates: templates,
            apiCaps: caps,
            usedAssets: assets,
            extraComponentDeps: deps,
            ...(project.appConfig ? { routes: project.appConfig.routes } : {}),
            ...(project.sourceTsConfig ? { sourceTsConfig: project.sourceTsConfig } : {}),
          });
          return {
            files,
            templates: [...templates],
            assets: [...assets],
            caps: [...caps],
            outputs,
            deps,
          };
        },
      );
      rawFiles.push(...emitted.files);
      for (const tpl of emitted.templates) usedRuntimeTemplates.add(tpl);
      for (const asset of emitted.assets) usedAssets.add(asset);
      Object.assign(sourceToTarget, emitted.outputs);
      Object.assign(extraComponentDeps, emitted.deps);
      for (const [name, cap] of emitted.caps)
        apiCapabilities.set(name, {
          ...cap,
          count: cap.count + (apiCapabilities.get(name)?.count ?? 0),
        });
    }

    await emitModules(
      input,
      rawFiles,
      usedRuntimeTemplates,
      apiCapabilities,
      sourceToTarget,
      extraComponentDeps,
    );
    const placeholders = new Map<string, Map<string, string>>();
    for (const { ir, templatesMap } of units) {
      function walk(nodes: UiNode[]) {
        for (const n of nodes) {
          if (n.kind === 'element' && ir.config.componentFallbacks?.[n.tag] === '__custom__') {
            const name = toPascalCase(n.tag);
            const fields = placeholders.get(name) ?? new Map<string, string>();
            for (const a of n.attrs) {
              if (['class', 'style', 'slot'].includes(a.name)) continue;
              const type = a.value.kind === 'literal' ? typeof a.value.value : 'unknown';
              fields.set(
                a.name,
                fields.has(a.name) && fields.get(a.name) !== type ? 'unknown' : type,
              );
            }
            for (const e of n.events)
              fields.set('on' + toPascalCase(e.name), '(detail:unknown)=>void');
            placeholders.set(name, fields);
            const key = ir.source.replace(/\.wxml$/, '.json');
            const path = 'src/custom/components/' + name + '.tsx';
            if (!outputsFor(key).includes(path)) outputsFor(key).push(path);
          }
          if ('children' in n) walk(n.children);
          else if (n.kind === 'for') walk(n.body);
          else if (n.kind === 'if') for (const branch of n.branches) walk(branch.body);
        }
      }
      function outputsFor(key: string) {
        return (sourceToTarget[key] ??= []);
      }
      walk(ir.template);
      for (const nodes of templatesMap.values()) walk(nodes);
    }
    for (const [name, fields] of placeholders) {
      rawFiles.push({
        path: 'src/custom/components/' + name + '.tsx',
        kind: 'code',
        content: `import type {ReactNode} from 'react';
import {View,Text,type ViewProps} from 'react-native';
export interface ${name}Props {
  children?:ReactNode;
  slots?:Record<string,ReactNode>;
  style?:ViewProps['style'];
  [name:string]:unknown;
  ${[...fields]
    .filter(([k]) => !['children', 'slots', 'style'].includes(k))
    .map(([key, type]) => JSON.stringify(key) + '?:' + type + ';')
    .join('\n')}
}
export default function ${name}({children,slots,style}:${name}Props){
 return <View style={style}>{__DEV__ && <Text>Implement ${name}</Text>}{slots&&Object.values(slots)}{children}</View>;
}
`,
      });
    }
    const seenPaths = new Set<string>();
    const files: GeneratedFile[] = [];
    for (const f of rawFiles) {
      if (!seenPaths.has(f.path)) {
        seenPaths.add(f.path);
        files.push(f);
      }
    }

    if (usedRuntimeTemplates.has('adapters/lifecycle')) {
      usedRuntimeTemplates.add('adapters/navigation');
    }
    if (usedRuntimeTemplates.has('adapters/ui')) {
      usedRuntimeTemplates.add('components/ui-host');
    }
    for (const tplId of [...usedRuntimeTemplates].sort()) {
      const tpl = getRuntimeTemplate(tplId);
      if (!seenPaths.has(tpl.targetPath)) {
        seenPaths.add(tpl.targetPath);
        files.push({
          path: tpl.targetPath,
          kind: 'code',
          content:
            tplId === 'adapters/app'
              ? `import {createContext,useContext} from 'react';
import type {appStore} from '../../app/appStore';
export const AppContext=createContext<typeof appStore|null>(null);
export function useAppInstance(){
 const store=useContext(AppContext);
 if(!store)throw new Error('AppProvider missing');
 return store;
}`
              : tpl.content,
        });
      }
    }

    // Component packages are declared even without a scaffold so import checks see them.
    if (Object.keys(extraComponentDeps).length > 0) {
      apiCapabilities.set('component.deps', {
        support: 'adapter',
        count: Object.keys(extraComponentDeps).length,
        dependencies: extraComponentDeps,
      });
    }
    if (project.appConfig && input.scaffold !== false) {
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
      const projectName = basenamePosix(project.root || 'weapp-app') || 'weapp-app';
      const scaffoldFiles = await generateProjectScaffold({
        projectName,
        appConfig: project.appConfig,
        components: project.components,
        extraDependencies: extraDeps,
        extraPermissions,
        hasUiHost: usedRuntimeTemplates.has('components/ui-host'),
        ...(project.sourceTsConfig ? { sourceTsConfig: project.sourceTsConfig } : {}),
      });
      files.push(...scaffoldFiles);
    }

    emitManualAdapters(files, apiCapabilities);
    checkImports(
      files,
      input.ctx,
      usedAssets,
      Object.assign({}, ...Array.from(apiCapabilities.values(), (cap) => cap.dependencies)),
    );
    return { files, sourceToTarget, apiCapabilities, usedAssets };
  },

  listImports,
  createHostShell: generateHostShell,
  createFragment,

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
      parseOutput(file);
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
