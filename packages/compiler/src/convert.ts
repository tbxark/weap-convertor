import {
  CONVERT_KINDS,
  ConvertInputError,
  createCompilationContext,
  DiagnosticCodes,
  MemoryVirtualFileSystem,
  hasPathTraversal,
  normalizeCompileOptions,
  normalizePosixPath,
  resolveRelativePosix,
  sha256,
  toPascalCase,
  type CompilationContext,
  type CompilationManifest,
  type CompileOptions,
  type ConvertArtifact,
  type ConvertDependency,
  type ConvertDependencyKind,
  type ConvertDepsMode,
  type ConvertEmit,
  type ConvertInputs,
  type ConvertKind,
  type ConvertRequest,
  type ConvertResult,
  type ConvertUnitRef,
  type Diagnostic,
  type GeneratedFile,
  type MigrationTask,
  type SourceTsConfigFlags,
  type StyleRuleIR,
  type TargetApiCapability,
  type TargetBackend,
  type UiNode,
  type VirtualFileSystem,
} from '@weapp-convertor/core';
import { parseComponentConfig } from '@weapp-convertor/compiler-config';
import { analyzeScript } from '@weapp-convertor/compiler-script';
import { resolveCascadeForElement } from '@weapp-convertor/compiler-style';
import { compileWxsModule, getWxsDependencyTargetFile } from '@weapp-convertor/compiler-wxs';
import {
  formatTypeScript,
  generateAppProvider,
  generateStylesFile,
  reactNativeTarget,
  type StyleBucketInput,
} from '@weapp-convertor/target-react-native';
import { compileProject } from './orchestrator.js';
import {
  loadAppScript,
  loadAppStyles,
  openProjectSession,
  type LinkedUnit,
  type ProjectSession,
} from './project-session.js';
import { buildManifestAndReports } from './report.js';
import {
  copyAssets,
  emitSession,
  resolveTargetBackend,
  startCompilation,
  styleCached,
} from './stages.js';
import { validateGeneratedFiles } from './validator.js';

type DepDraft = Omit<ConvertDependency, 'provided' | 'targets'> & { members: string[] };

interface Plan {
  unit: ConvertUnitRef;
  /** Entry relative to the VFS root, recorded in the candidate manifest. */
  manifestEntry: string;
  /** Run target emission over the session. Omitted when the plan produces its own files. */
  emit?: { scaffold?: boolean; moduleEntries?: string[]; app?: boolean };
  /** Generated paths owned by the requested unit. */
  roots(files: GeneratedFile[], sourceToTarget: Record<string, string[]>): string[];
  extraFiles?: GeneratedFile[];
  /** Source (VFS path) of each extra file. Defaults to the plan entry. */
  extraSources?: Record<string, string>;
  /** Classifies generated paths that belong to a dependency rather than to the unit. */
  classify?(path: string): DepDraft | undefined;
  rootUnit?: LinkedUnit;
  dependencies?: ConvertDependency[];
  tasks?: MigrationTask[];
  ir(): unknown;
  /** Fragment part used when `--part` is absent and the unit has several files. */
  defaultPart?: string;
  /** Source files (VFS paths) whose diagnostics concern this unit in report mode. */
  sources?: Set<string>;
}

interface Env {
  request: ConvertRequest;
  input: string;
  deps: ConvertDepsMode;
  session: ProjectSession;
  ctx: CompilationContext;
}

const NAVIGATION_API = /(?:^|\.)(?:navigateTo|redirectTo|switchTab|reLaunch)$/;
const IR_OMIT = new Set([
  'loc',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
  'original',
]);

function task(
  key: string,
  message: string,
  action: string,
  extra: Partial<MigrationTask> = {},
): MigrationTask {
  return {
    id: 'CV-' + sha256(key).slice(0, 12),
    priority: 'normal',
    blocking: false,
    message,
    action,
    sources: [],
    targets: [],
    affected: [],
    ...extra,
  };
}

export function serializeIR(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) => {
      if (IR_OMIT.has(key)) return undefined;
      if (v instanceof Map) return Object.fromEntries(v);
      if (v instanceof Set) return [...v];
      if (v instanceof Uint8Array) return { byteLength: v.byteLength };
      return v;
    }) ?? 'null',
  );
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out +=
      B64[(n >> 18) & 63]! +
      B64[(n >> 12) & 63]! +
      (i + 1 < bytes.length ? B64[(n >> 6) & 63]! : '=') +
      (i + 2 < bytes.length ? B64[n & 63]! : '=');
  }
  return out;
}

function normalizeInput(raw: string, kind: ConvertKind): string {
  if (kind === 'asset' && /^https?:\/\//i.test(raw)) return raw;
  if (raw.includes('\0')) throw new ConvertInputError('Null byte in input path', 'MP7001');
  const trimmed = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const norm = normalizePosixPath(trimmed || '.');
  if (hasPathTraversal(norm))
    throw new ConvertInputError('Input escapes the source root: ' + raw, 'MP7001');
  return norm === '' ? '.' : norm;
}

async function listDir(ctx: CompilationContext, dir: string): Promise<string[] | undefined> {
  try {
    const files = await ctx.fs.list(dir);
    return files.length ? files : undefined;
  } catch {
    return undefined;
  }
}

async function requireFile(env: Env, path: string, what: string): Promise<string> {
  const vfsPath = env.session.joinRoot(path);
  if (!(await env.ctx.fs.exists(vfsPath)))
    throw new ConvertInputError(`${what} not found: ${path}`, DiagnosticCodes.UNRESOLVED_IMPORT);
  return vfsPath;
}

/** Resolves a page or component input to its source-root-relative path without extension. */
async function resolveUnitBase(env: Env, input: string, label: string): Promise<string> {
  const { session, ctx } = env;
  const exists = (rel: string) => ctx.fs.exists(session.joinRoot(rel));
  if (/\.wxml$/i.test(input)) {
    if (await exists(input)) return input.slice(0, -5);
    throw new ConvertInputError(`${label} template not found: ${input}`, 'MP5001');
  }
  if (await exists(input + '.wxml')) return input;
  const stripped = input.replace(/\.(?:[jt]s|json|wxss|less|scss|sass|css)$/i, '');
  if (stripped !== input && (await exists(stripped + '.wxml'))) return stripped;
  const dir = input === '.' ? '' : input;
  const listed = await listDir(ctx, session.joinRoot(dir || '.'));
  if (listed) {
    const prefix = session.joinRoot(dir || '.');
    const direct = listed
      .map((file) => (prefix === '.' ? file : file.slice(prefix.length + 1)))
      .filter((name) => !name.includes('/') && /\.wxml$/i.test(name))
      .sort();
    const pick = direct.includes('index.wxml')
      ? 'index.wxml'
      : direct.length === 1
        ? direct[0]
        : '';
    if (pick) return (dir ? dir + '/' : '') + pick.slice(0, -5);
    if (direct.length > 1)
      throw new ConvertInputError(
        `Multiple WXML files in "${input}". Name the ${label} file explicitly`,
        DiagnosticCodes.AMBIGUOUS_INPUT,
        direct.map((name) => (dir ? dir + '/' : '') + name),
      );
  }
  throw new ConvertInputError(`No ${label} found at "${input}"`, 'MP5001');
}

function unitMembers(unit: LinkedUnit, paths: Iterable<string>): string[] {
  const own = new Set(unit.ir.wxsModules.filter((w) => !w.isDependency).map((w) => w.targetFile));
  return [...paths].filter((p) => p.startsWith(unit.outDir + '/') || own.has(p)).sort();
}

function navigationTargets(env: Env, unit: LinkedUnit): ConvertDependency[] {
  const { session } = env;
  const source = unit.ir.source;
  const urls: string[] = [];
  for (const call of unit.ir.script?.apiCalls ?? []) {
    if (!NAVIGATION_API.test(call.api)) continue;
    const match = /\burl\s*:\s*(['"`])([^'"`$]+)\1/.exec(call.rawCode);
    if (match) urls.push(match[2]!);
  }
  const walk = (nodes: readonly UiNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'element' && node.tag === 'navigator') {
        const url = node.attrs.find((a) => a.name === 'url');
        if (url?.value.kind === 'literal' && typeof url.value.value === 'string')
          urls.push(url.value.value);
      }
      if ('children' in node) walk(node.children);
      else if (node.kind === 'for') walk(node.body);
      else if (node.kind === 'if') for (const branch of node.branches) walk(branch.body);
    }
  };
  walk(unit.ir.template);
  const pages = new Set(session.appConfig?.routes.map((r) => r.pagePath));
  const result = new Map<string, ConvertDependency>();
  for (const url of urls) {
    const path = url.split('?')[0]!;
    if (!path || /^[a-z]+:/i.test(path)) continue;
    const target = session.toSourcePath(
      path.startsWith('/') ? normalizePosixPath(path.slice(1)) : resolveRelativePosix(source, path),
    );
    if (hasPathTraversal(target)) continue;
    result.set(target, {
      kind: 'route',
      unit: 'page:' + target,
      source: target,
      targets: [`src/generated/screens/${toPascalCase(target)}/index.tsx`],
      provided: false,
      reason: pages.has(target)
        ? 'Navigation target. The host navigator must register this route'
        : 'Navigation target that app.json does not register',
    });
  }
  return [...result.values()];
}

function unitSources(session: ProjectSession, unit: LinkedUnit): Set<string> {
  const { ir } = unit;
  return new Set([
    ir.source,
    session.joinRoot(unit.unit + '.json'),
    ...(ir.script?.source ? [ir.script.source] : []),
    ...ir.styleDeps,
    ...ir.dependencies.filter((d) => d.kind !== 'component').map((d) => d.to),
  ]);
}

function standaloneStyles(rules: readonly StyleRuleIR[]): {
  buckets: Map<string, StyleBucketInput>;
  pending: StyleRuleIR[];
} {
  const isStandalone = (rule: StyleRuleIR) => {
    const sel = rule.parsedSelector;
    return (
      !rule.media &&
      sel.supported &&
      sel.combinators.length === 0 &&
      sel.tags.length === 0 &&
      sel.ids.length === 0 &&
      sel.classes.length === 1 &&
      /^\.[\w-]+$/.test(sel.raw.trim())
    );
  };
  const standalone = rules.filter(isStandalone);
  const pending = rules.filter((rule) => !isStandalone(rule));
  const buckets = new Map<string, StyleBucketInput>();
  const used = new Set<string>();
  for (const cls of [...new Set(standalone.map((r) => r.parsedSelector.classes[0]!))]) {
    const { declarations, matchedSelectors } = resolveCascadeForElement(
      { tag: 'view', classes: [cls] },
      [],
      standalone,
    );
    let key = cls.replace(/[^a-zA-Z0-9_$]/g, '_').replace(/^(?=\d)/, '_') || 'style';
    for (let n = 2; used.has(key); n++) key = key.replace(/_\d+$/, '') + '_' + n;
    used.add(key);
    buckets.set(key, {
      styleKey: key,
      selectors: matchedSelectors,
      declarations,
      hasRpx: Object.values(declarations).some(
        (d) => d.value.kind === 'number' && d.value.unit === 'rpx',
      ),
    });
  }
  return { buckets, pending };
}

async function standaloneStyleFile(
  env: Env,
  vfsPath: string,
  target: string,
): Promise<{ file: GeneratedFile; rules: StyleRuleIR[]; pending: StyleRuleIR[] }> {
  const { ctx } = env;
  const parsed = await styleCached(await ctx.fs.readText(vfsPath), vfsPath, ctx);
  const { buckets, pending } = standaloneStyles(parsed.rules);
  for (const rule of pending)
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_SELECTOR_OR_RULE,
      severity: 'warning',
      blocking: false,
      feature: 'style.pending',
      message: `Rule "${rule.selector}"${rule.media ? ` (@media ${rule.media})` : ''} needs a template to match`,
      span: rule.span,
      suggestion: 'Convert again with --template, or apply the rule where the host renders it',
    });
  const content = await generateStylesFile(buckets, undefined, parsed.rules, ctx.options);
  return { file: { path: target, kind: 'code', content }, rules: parsed.rules, pending };
}

function pendingTask(pending: StyleRuleIR[], target: string, entry: string): MigrationTask[] {
  if (!pending.length) return [];
  return [
    task(
      'style.pending:' + entry,
      `${pending.length} style rule(s) depend on element context and were not lowered`,
      'Convert the stylesheet with --template, or reproduce these rules in the host',
      {
        sources: pending.map((r) => `${r.span.file}:${r.span.start}`),
        targets: [target],
      },
    ),
  ];
}

async function routesFile(env: Env): Promise<{ file: GeneratedFile; deps: ConvertDependency[] }> {
  const { session, ctx } = env;
  const app = session.appConfig!;
  const titleOf = async (pagePath: string) => {
    const json = session.joinRoot(pagePath + '.json');
    if (!(await ctx.fs.exists(json))) return undefined;
    try {
      const value = (JSON.parse(await ctx.fs.readText(json)) as Record<string, unknown>)
        .navigationBarTitleText;
      return typeof value === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const routes = [];
  const deps: ConvertDependency[] = [];
  for (const r of app.routes) {
    const tab = app.tabBar?.list.find((item) => item.pagePath === r.pagePath);
    const title = (await titleOf(r.pagePath)) ?? app.window.navigationBarTitleText;
    routes.push({
      routeId: r.routeId,
      pagePath: r.pagePath,
      screenName: r.screenName,
      isTab: r.isTab,
      isEntry: Boolean(r.isEntry),
      ...(r.subPackageRoot ? { subPackageRoot: r.subPackageRoot } : {}),
      ...(title ? { title } : {}),
      ...(tab ? { tabLabel: tab.text } : {}),
    });
    deps.push({
      kind: 'page',
      unit: 'page:' + r.pagePath,
      source: r.pagePath,
      targets: [`src/generated/screens/${toPascalCase(r.pagePath)}/index.tsx`],
      provided: false,
      reason: 'Route screen. Convert each page separately',
    });
  }
  const entry = app.routes.find((r) => r.isEntry) ?? app.routes[0];
  const code = [
    '// Route table converted from app.json. Register these screens in the host navigator.',
    `export const routes = ${JSON.stringify(routes)} as const;`,
    `export const initialRouteName = ${JSON.stringify(entry?.routeId ?? null)};`,
    `export const tabBar = ${JSON.stringify(app.tabBar ?? null)};`,
    `export const windowOptions = ${JSON.stringify(app.window)};`,
    'export type RouteId = (typeof routes)[number]["routeId"];',
    '',
  ].join('\n');
  const path = 'src/generated/navigation/routes.ts';
  return {
    file: { path, kind: 'code', content: await formatTypeScript(code, path) },
    deps,
  };
}

function routesTask(target: string): MigrationTask {
  return task(
    'routes:' + target,
    'Routes are converted as a table. The host navigator is not modified',
    'Register the listed screens in the host navigator and map wx navigation to its route IDs',
    { targets: [target] },
  );
}

async function detectJsonRole(env: Env, vfsPath: string, input: string) {
  const { session, ctx } = env;
  if (env.request.role) return env.request.role;
  if (vfsPath === session.appJsonPath) return 'app';
  let parsed: unknown;
  try {
    parsed = JSON.parse(await ctx.fs.readText(vfsPath));
  } catch {
    return 'data';
  }
  const base = input.replace(/\.json$/i, '');
  if (!(await ctx.fs.exists(session.joinRoot(base + '.wxml')))) return 'data';
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed as { component?: unknown }).component === true
  )
    return 'component';
  if (session.appConfig?.routes.some((r) => r.pagePath === base)) return 'page';
  throw new ConvertInputError(
    `Cannot tell whether "${input}" configures a page or a component. Pass --role`,
    DiagnosticCodes.AMBIGUOUS_INPUT,
    ['page', 'component'],
  );
}

// --- per-kind plans -------------------------------------------------------------------------

async function planUnit(env: Env, kind: 'page' | 'component' | 'wxml'): Promise<Plan> {
  const { session, ctx, input } = env;
  const base = await resolveUnitBase(env, input, kind === 'wxml' ? 'template' : kind);
  const entry = base + '.wxml';
  const tasks: MigrationTask[] = [];
  if (kind === 'page' && !session.appConfig?.routes.some((r) => r.pagePath === base)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNREGISTERED_ROUTE,
      severity: 'warning',
      blocking: false,
      feature: 'project.route',
      message: session.appConfig
        ? `Page "${base}" is not registered in app.json`
        : `No app.json found. Page "${base}" is converted without route context`,
      span: { file: session.joinRoot(entry), start: 0, end: 0 },
    });
    tasks.push(
      task(
        'route:' + base,
        `Page "${base}" has no registered route`,
        'Register the screen in the host navigator and confirm how it is opened',
        { sources: [session.joinRoot(entry)] },
      ),
    );
  }
  const unitKind = kind === 'wxml' ? 'view' : kind;
  // Load app styles before processing the unit so global CSS/Less/SCSS variables
  // declared in app.wxss/app.less/app.scss are available during stylesheet compilation.
  await loadAppStyles(session);
  const linked = await session.processUnit(base, unitKind);
  if (!linked) throw new ConvertInputError(`Cannot link ${kind} "${base}"`, 'MP5002');
  if (deriveAppNeeds(session).script || kind === 'page') await loadAppScript(session);

  const styleFile = linked.outDir + '/styles.ts';
  const styleSource = linked.ir.styleDeps[0];
  const plan: Plan = {
    unit: { id: `${kind}:${kind === 'wxml' ? entry : base}`, kind, entry },
    manifestEntry: session.joinRoot(entry),
    emit: { scaffold: false },
    rootUnit: linked,
    roots: (files) =>
      unitMembers(
        linked,
        files.map((f) => f.path),
      ).filter((p) => !(kind === 'wxml' && styleSource && p === styleFile)),
    tasks,
    sources: unitSources(session, linked),
    dependencies: [
      ...linked.ir.wxsModules
        .filter((w) => !w.isDependency && w.sourceFile !== linked.ir.source)
        .map((w) => ({
          kind: 'wxs' as const,
          unit: 'wxs:' + session.toSourcePath(w.sourceFile),
          source: session.toSourcePath(w.sourceFile),
          targets: [w.targetFile],
          provided: true,
          reason: `WXS module "${w.moduleName}" compiled into this unit`,
        })),
      ...navigationTargets(env, linked),
    ],
    ir: () => ({
      unit: linked.unit,
      component: linked.ir,
      templates: linked.templatesMap,
      ...(env.deps === 'include'
        ? { components: session.linkedUnits.filter((u) => u !== linked).map((u) => u.ir) }
        : {}),
    }),
    ...(kind === 'wxml' ? { defaultPart: `${linked.outDir}/${linked.ir.id}View.tsx` } : {}),
  };
  if (kind === 'wxml' && styleSource) {
    const rel = session.toSourcePath(styleSource);
    plan.classify = (path) =>
      path === styleFile
        ? {
            kind: 'style',
            unit: 'wxss:' + rel,
            source: rel,
            members: [styleFile],
            reason: 'Stylesheet of the template. Convert it with --template to match selectors',
          }
        : undefined;
  }
  return plan;
}

function deriveAppNeeds(session: ProjectSession) {
  return {
    script: session.linkedUnits.some((u) => u.ir.script?.usesGetApp),
  };
}

async function planWxss(env: Env): Promise<Plan> {
  const { session, ctx, input, request } = env;
  const vfsPath = await requireFile(env, input, 'Stylesheet');
  const unit: ConvertUnitRef = { id: 'wxss:' + input, kind: 'wxss', entry: input };
  if (request.template) {
    const template = normalizeInput(request.template, 'wxml');
    const base = await resolveUnitBase(env, template, 'template');
    await loadAppStyles(session);
    const linked = await session.processUnit(base, 'view', [], {
      style: { path: vfsPath, content: await ctx.fs.readText(vfsPath) },
    });
    if (!linked) throw new ConvertInputError(`Cannot link template "${base}"`, 'MP5002');
    const styleFile = linked.outDir + '/styles.ts';
    return {
      unit,
      manifestEntry: vfsPath,
      emit: { scaffold: false },
      roots: () => [styleFile],
      dependencies: [
        {
          kind: 'template',
          unit: 'wxml:' + base + '.wxml',
          source: base + '.wxml',
          targets: [],
          provided: false,
          reason: 'Template used to match selectors. Style keys follow its class names',
        },
      ],
      sources: new Set([vfsPath, ...linked.ir.styleDeps]),
      ir: () => ({ rules: linked.ir.styles, template: base + '.wxml' }),
      defaultPart: styleFile,
    };
  }
  const target = `src/generated/styles/${toPascalCase(input.replace(/\.[^./]+$/, ''))}.ts`;
  const { file, rules, pending } = await standaloneStyleFile(env, vfsPath, target);
  return {
    unit,
    manifestEntry: vfsPath,
    extraFiles: [file],
    roots: () => [target],
    tasks: pendingTask(pending, target, input),
    ir: () => ({ rules, pending: pending.map((r) => ({ selector: r.selector, span: r.span })) }),
    defaultPart: target,
  };
}

async function planScript(env: Env, kind: 'script' | 'module'): Promise<Plan> {
  const { session, ctx, input } = env;
  if (!/\.[cm]?[jt]s$/i.test(input))
    throw new ConvertInputError(`Expected a JS or TS file: ${input}`, 'MP5001');
  const vfsPath = await requireFile(env, input, 'Script');
  const unit: ConvertUnitRef = { id: `${kind}:${input}`, kind, entry: input };
  // Detect the registration without recording diagnostics twice when the unit is linked.
  const scratch = createCompilationContext(ctx.options, ctx.fs);
  const script = analyzeScript(await ctx.fs.readText(vfsPath), vfsPath, scratch);
  const base = input.replace(/\.[^./]+$/, '');
  const registration = kind === 'module' ? 'none' : script.registration;
  if (registration === 'page' || registration === 'component') {
    const hasTemplate = await ctx.fs.exists(session.joinRoot(base + '.wxml'));
    const linked = await session.processUnit(base, registration, [], {
      ...(hasTemplate ? {} : { wxmlSource: '<view></view>' }),
    });
    if (!linked) throw new ConvertInputError(`Cannot link script "${input}"`, 'MP5002');
    await loadAppScript(session);
    const hook = `${linked.outDir}/use${linked.ir.id}.ts`;
    return {
      unit,
      manifestEntry: vfsPath,
      emit: { scaffold: false },
      rootUnit: linked,
      roots: (files) =>
        files.some((f) => f.path === hook) ? [hook] : [`${linked.outDir}/index.tsx`],
      classify: (path) =>
        path.startsWith(linked.outDir + '/')
          ? {
              kind: 'template',
              unit: 'wxml:' + base + '.wxml',
              source: base + '.wxml',
              members: [path],
              reason: 'View layer of the same unit. Convert the template or the whole unit',
            }
          : undefined,
      dependencies: [
        ...(hasTemplate
          ? [
              {
                kind: 'template' as const,
                unit: 'wxml:' + base + '.wxml',
                source: base + '.wxml',
                targets: [],
                provided: false,
                reason: 'Template read to infer the data and handler contract',
              },
            ]
          : []),
        ...navigationTargets(env, linked),
      ],
      sources: new Set([vfsPath]),
      ir: () => ({ script: linked.ir.script, contract: linked.ir.contract }),
      defaultPart: hook,
    };
  }
  if (registration === 'app') {
    await loadAppScript(session);
    if (session.appScript?.source !== vfsPath) {
      session.appScript = script;
      for (const d of scratch.getDiagnostics()) ctx.addDiagnostic(d);
    }
    return appPlan(env, unit, vfsPath, false);
  }
  const tasks: MigrationTask[] = [];
  if (registration === 'behavior')
    tasks.push(
      task(
        'behavior:' + input,
        'Behavior() is converted as a plain module',
        'Merge its fields, methods and lifecycles into each component hook that uses it',
        { sources: [vfsPath] },
      ),
    );
  if (script.usesGetApp) await loadAppScript(session);
  return {
    unit,
    manifestEntry: vfsPath,
    emit: { scaffold: false, moduleEntries: [vfsPath] },
    roots: (_files, sourceToTarget) => sourceToTarget[vfsPath] ?? [],
    sources: new Set([vfsPath]),
    tasks,
    ir: () => ({ script }),
  };
}

async function appPlan(
  env: Env,
  unit: ConvertUnitRef,
  manifestEntry: string,
  full: boolean,
): Promise<Plan> {
  const { session } = env;
  const extraFiles: GeneratedFile[] = [];
  const tasks: MigrationTask[] = [];
  let styleTarget: string | undefined;
  if (full) {
    extraFiles.push(await generateAppProvider());
    tasks.push(
      task(
        'app.provider',
        'getApp() and App lifecycles need the generated AppProvider',
        'Wrap the host root component with AppProvider from src/generated/app/AppProvider.tsx',
        { targets: ['src/generated/app/AppProvider.tsx'] },
      ),
    );
    for (const ext of ['wxss', 'less', 'scss', 'sass', 'css']) {
      const path = session.joinRoot('app.' + ext);
      if (!(await env.ctx.fs.exists(path))) continue;
      styleTarget = 'src/generated/app/globalStyles.ts';
      const { file, pending } = await standaloneStyleFile(env, path, styleTarget);
      extraFiles.push(file);
      tasks.push(...pendingTask(pending, styleTarget, 'app.' + ext));
      break;
    }
  }
  return {
    unit,
    manifestEntry,
    emit: { scaffold: false },
    extraFiles,
    roots: () => [
      'src/generated/app/appStore.ts',
      ...(full ? ['src/generated/app/AppProvider.tsx'] : []),
      ...(styleTarget ? [styleTarget] : []),
    ],
    tasks,
    ir: () => ({ appConfig: session.appConfig, appScript: session.appScript }),
    ...(full ? {} : { defaultPart: 'src/generated/app/appStore.ts' }),
  };
}

async function planWxs(env: Env): Promise<Plan> {
  const { ctx, input, deps } = env;
  if (!/\.wxs$/i.test(input))
    throw new ConvertInputError(`Expected a .wxs file: ${input}`, 'MP5001');
  const vfsPath = await requireFile(env, input, 'WXS module');
  const target = getWxsDependencyTargetFile(vfsPath);
  const root = await compileWxsModule(
    input
      .split('/')
      .at(-1)!
      .replace(/\.wxs$/i, ''),
    await ctx.fs.readText(vfsPath),
    vfsPath,
    target,
    ctx,
  );
  const files: GeneratedFile[] = [{ path: target, kind: 'code', content: root.code }];
  const extraSources: Record<string, string> = {};
  const dependencies: ConvertDependency[] = [];
  const seen = new Set([vfsPath]);
  const visit = async (dep: string): Promise<void> => {
    if (seen.has(dep)) return;
    seen.add(dep);
    const rel = env.session.toSourcePath(dep);
    const depTarget = getWxsDependencyTargetFile(dep);
    dependencies.push({
      kind: 'wxs',
      unit: 'wxs:' + rel,
      source: rel,
      targets: [depTarget],
      provided: deps === 'include',
      reason: 'Required WXS module',
    });
    if (deps !== 'include') return;
    if (!(await ctx.fs.exists(dep))) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.WXS_UNRESOLVED_MODULE,
        severity: 'error',
        blocking: true,
        feature: 'wxs.require',
        message: 'Required WXS dependency not found: "' + dep + '"',
        span: { file: vfsPath, start: 0, end: 0 },
      });
      return;
    }
    const module = await compileWxsModule(
      '__dep_' + seen.size,
      await ctx.fs.readText(dep),
      dep,
      depTarget,
      ctx,
    );
    files.push({ path: depTarget, kind: 'code', content: module.code });
    extraSources[depTarget] = dep;
    for (const child of module.dependencies) await visit(child);
  };
  for (const dep of root.dependencies) await visit(dep);
  return {
    unit: { id: 'wxs:' + input, kind: 'wxs', entry: input },
    manifestEntry: vfsPath,
    extraFiles: files,
    extraSources,
    roots: () => [target],
    dependencies,
    tasks: [
      task(
        'wxs.semantics:' + input,
        'WXS runs as TypeScript in React Native',
        'Check Date and RegExp construction, numeric formatting and any reliance on WXS-only globals',
        { sources: [vfsPath], targets: [target] },
      ),
    ],
    ir: () => ({ module: root }),
    defaultPart: target,
  };
}

async function planJson(env: Env): Promise<Plan> {
  const { session, ctx, input } = env;
  if (!/\.json$/i.test(input))
    throw new ConvertInputError(`Expected a .json file: ${input}`, 'MP5001');
  const vfsPath = await requireFile(env, input, 'JSON file');
  const role = await detectJsonRole(env, vfsPath, input);
  const unit: ConvertUnitRef = { id: 'json:' + input, kind: 'json', entry: input };
  if (role === 'app') {
    if (vfsPath !== session.appJsonPath || !session.appConfig)
      throw new ConvertInputError(`"${input}" is not the project app.json`, 'MP5004');
    const { file, deps } = await routesFile(env);
    return {
      unit,
      manifestEntry: vfsPath,
      extraFiles: [file],
      roots: () => [file.path],
      dependencies: deps,
      tasks: [routesTask(file.path)],
      ir: () => ({ role, appConfig: session.appConfig }),
      defaultPart: file.path,
    };
  }
  const content = await ctx.fs.readText(vfsPath);
  if (role === 'data') {
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch (error) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.INVALID_CONFIG,
        severity: 'error',
        blocking: true,
        feature: 'json.data',
        message: `Invalid JSON in ${input}: ${error instanceof Error ? error.message : String(error)}`,
        span: { file: vfsPath, start: 0, end: 0 },
      });
    }
    const target = `src/generated/modules/${vfsPath}.ts`;
    return {
      unit,
      manifestEntry: vfsPath,
      extraFiles: [
        {
          path: target,
          kind: 'code',
          content: await formatTypeScript(
            `export default ${JSON.stringify(value ?? null, null, 2)};\n`,
            target,
          ),
        },
      ],
      roots: () => [target],
      ir: () => ({ role, value }),
      defaultPart: target,
    };
  }
  const config = parseComponentConfig(content, vfsPath, ctx);
  const base = input.replace(/\.json$/i, '');
  const pascal = toPascalCase(base);
  const dir = role === 'page' ? 'screens' : 'components';
  const target = `src/generated/${dir}/${pascal}/config.ts`;
  const dependencies: ConvertDependency[] = [];
  const components: Record<string, string> = {};
  for (const [tag, ref] of Object.entries(config.usingComponents)) {
    const rel = session.toSourcePath(ref);
    const generated = `src/generated/components/${toPascalCase(rel)}`;
    components[tag] = generated;
    dependencies.push({
      kind: 'component',
      unit: 'component:' + rel,
      source: rel,
      targets: [generated + '/index.tsx'],
      provided: false,
      reason: `usingComponents <${tag}>`,
    });
  }
  const screenOptions =
    role === 'page'
      ? {
          ...(config.navigationBarTitleText ? { title: config.navigationBarTitleText } : {}),
          ...(config.navigationStyle === 'custom' ? { headerShown: false } : {}),
          ...(config.navigationBarBackgroundColor
            ? { headerStyle: { backgroundColor: config.navigationBarBackgroundColor } }
            : {}),
          ...(config.navigationBarTextStyle
            ? { headerTintColor: config.navigationBarTextStyle === 'white' ? '#ffffff' : '#000000' }
            : {}),
          ...(config.backgroundColor
            ? { contentStyle: { backgroundColor: config.backgroundColor } }
            : {}),
        }
      : undefined;
  const code = [
    `// ${role === 'page' ? 'Page' : 'Component'} configuration converted from ${input}.`,
    `export const config = ${JSON.stringify(config)} as const;`,
    `export const usingComponents = ${JSON.stringify(components)} as const;`,
    ...(screenOptions ? [`export const screenOptions = ${JSON.stringify(screenOptions)};`] : []),
    '',
  ].join('\n');
  return {
    unit,
    manifestEntry: vfsPath,
    extraFiles: [{ path: target, kind: 'code', content: await formatTypeScript(code, target) }],
    roots: () => [target],
    dependencies,
    ir: () => ({ role, config }),
    defaultPart: target,
  };
}

async function planAsset(env: Env): Promise<Plan> {
  const { ctx, input } = env;
  if (/^https?:\/\//i.test(input)) {
    return {
      unit: { id: 'asset:' + input, kind: 'asset', entry: input },
      manifestEntry: input,
      extraFiles: [],
      roots: () => [],
      dependencies: [
        {
          kind: 'asset',
          source: input,
          targets: [],
          provided: false,
          reason: 'Remote asset is referenced by URL and not downloaded',
        },
      ],
      ir: () => ({ source: input, kind: 'remote' }),
    };
  }
  const vfsPath = await requireFile(env, input, 'Asset');
  const bytes = await ctx.fs.readBinary(vfsPath);
  const target = 'src/generated/assets/' + vfsPath;
  return {
    unit: { id: 'asset:' + input, kind: 'asset', entry: input },
    manifestEntry: vfsPath,
    extraFiles: [{ path: target, kind: 'asset', content: bytes }],
    roots: () => [target],
    ir: () => ({ source: input, target, kind: 'local', byteLength: bytes.byteLength }),
    defaultPart: target,
  };
}

async function planApp(env: Env): Promise<Plan> {
  const { session, input } = env;
  if (!session.appConfig)
    throw new ConvertInputError(`No app.json found under "${input}"`, 'MP5004');
  await loadAppScript(session);
  return appPlan(env, { id: 'app:.', kind: 'app', entry: '.' }, session.appJsonPath, true);
}

async function planRoutes(env: Env): Promise<Plan> {
  const { session, input } = env;
  if (!session.appConfig || (input !== '.' && session.joinRoot(input) !== session.appJsonPath))
    throw new ConvertInputError(`Expected app.json or the source root: ${input}`, 'MP5004');
  const { file, deps } = await routesFile(env);
  return {
    unit: { id: 'routes:app.json', kind: 'routes', entry: 'app.json' },
    manifestEntry: session.appJsonPath,
    extraFiles: [file],
    roots: () => [file.path],
    dependencies: deps,
    tasks: [routesTask(file.path)],
    ir: () => ({ routes: session.appConfig!.routes, tabBar: session.appConfig!.tabBar }),
    defaultPart: file.path,
  };
}

// --- shared selection and output --------------------------------------------------------------

function selectFiles(
  plan: Plan,
  env: Env,
  backend: TargetBackend | undefined,
  files: GeneratedFile[],
  sourceToTarget: Record<string, string[]>,
  versions: Record<string, string>,
) {
  const { session, deps } = env;
  const byPath = new Map(files.map((f) => [f.path, f]));
  const reverse = new Map<string, string>();
  for (const [source, targets] of Object.entries(sourceToTarget))
    for (const target of targets) if (!reverse.has(target)) reverse.set(target, source);
  const units = session.linkedUnits.filter((u) => u !== plan.rootUnit);
  const describe = (path: string): DepDraft | 'support' => {
    const override = plan.classify?.(path);
    if (override) return override;
    if (path.startsWith('src/generated/runtime/')) return 'support';
    if (path.startsWith('src/custom/')) return 'support';
    for (const unit of units) {
      const members = unitMembers(unit, byPath.keys());
      if (members.includes(path)) {
        const kind = unit.ir.kind === 'page' ? 'page' : 'component';
        return {
          kind,
          unit: `${kind}:${session.toSourcePath(unit.unit)}`,
          source: session.toSourcePath(unit.ir.source),
          members,
          reason: kind === 'page' ? 'Page used by this unit' : 'Custom component used by this unit',
        };
      }
    }
    const wxsSource = session.linkedUnits
      .flatMap((u) => u.ir.wxsModules)
      .find((w) => w.targetFile === path)?.sourceFile;
    const source = reverse.get(path) ?? wxsSource;
    const rel = source ? session.toSourcePath(source) : undefined;
    const kind: ConvertDependencyKind = path.startsWith('src/generated/app/')
      ? 'app'
      : path.startsWith('src/generated/assets/')
        ? 'asset'
        : path.startsWith('src/generated/wxs/')
          ? 'wxs'
          : 'module';
    const assetSource =
      kind === 'asset' ? session.toSourcePath(path.slice('src/generated/assets/'.length)) : rel;
    return {
      kind,
      ...(kind === 'app'
        ? { unit: 'app:.' }
        : assetSource
          ? { unit: `${kind}:${assetSource}` }
          : {}),
      ...(assetSource ? { source: assetSource } : {}),
      members: [path],
      reason:
        kind === 'app'
          ? 'App store behind getApp()'
          : kind === 'asset'
            ? 'Local asset referenced by this unit'
            : kind === 'wxs'
              ? 'WXS module required by this unit'
              : 'Script module imported by this unit',
    };
  };

  const selected = new Set<string>();
  const queue: string[] = [];
  const add = (path: string) => {
    if (selected.has(path) || !byPath.has(path)) return;
    selected.add(path);
    queue.push(path);
  };
  const rootSet = new Set(plan.roots(files, sourceToTarget));
  for (const root of rootSet) add(root);
  const dependencies = new Map<string, ConvertDependency>();
  const support = new Map<'runtime' | 'custom', Set<string>>();
  const packages = new Set<string>();
  const include = deps === 'include';

  if (!backend?.listImports) {
    if (include) for (const f of files) add(f.path);
  }
  while (queue.length) {
    const current = byPath.get(queue.shift()!)!;
    for (const spec of backend?.listImports?.(current) ?? []) {
      if (!spec.startsWith('.')) {
        packages.add(
          spec
            .split('/')
            .slice(0, spec.startsWith('@') ? 2 : 1)
            .join('/'),
        );
        continue;
      }
      const base = resolveRelativePosix(current.path, spec);
      const target = ['', '.ts', '.tsx', '.js', '/index.ts', '/index.tsx']
        .map((ext) => base + ext)
        .find((p) => byPath.has(p));
      if (!target) continue;
      if (rootSet.has(target)) {
        add(target);
        continue;
      }
      const info = describe(target);
      if (info === 'support') {
        const bucket = target.startsWith('src/custom/') ? 'custom' : 'runtime';
        const set = support.get(bucket) ?? new Set<string>();
        set.add(target);
        support.set(bucket, set);
        add(target);
        continue;
      }
      const key = info.unit ?? target;
      const { members, ...rest } = info;
      const dep = dependencies.get(key);
      if (dep) {
        for (const m of members) if (!dep.targets.includes(m)) dep.targets.push(m);
      } else {
        dependencies.set(key, { ...rest, targets: [...members], provided: include });
      }
      if (include) for (const m of members) add(m);
    }
  }
  const result: ConvertDependency[] = [...dependencies.values()];
  for (const [kind, targets] of support)
    result.push({
      kind,
      targets: [...targets].sort(),
      provided: true,
      reason:
        kind === 'runtime'
          ? 'Generated runtime support shared by converted units'
          : 'Stub in src/custom that a person must implement. Never overwritten',
    });
  for (const pkg of [...packages].sort())
    result.push({
      kind: 'package',
      source: pkg,
      targets: [],
      provided: false,
      ...(versions[pkg] ? { version: versions[pkg] } : {}),
      reason: 'npm package imported by the generated code',
    });
  for (const dep of plan.dependencies ?? []) {
    const existing = result.find((d) => d.unit && d.unit === dep.unit && d.kind === dep.kind);
    if (!existing) result.push(dep);
  }
  for (const dep of result) dep.targets.sort();
  return { selected, dependencies: result, reverse };
}

function convertStatus(
  options: CompileOptions,
  diagnostics: readonly Diagnostic[],
  backend: boolean,
): ConvertResult['status'] {
  const blocking = diagnostics.filter((d) => d.blocking);
  if (!blocking.length) return 'success';
  if (
    options.mode === 'strict' ||
    !backend ||
    blocking.some((d) => ['MP7001', 'MP7003', 'MP5002', 'MP9001'].includes(d.code))
  )
    return 'failed';
  return 'partial';
}

function fragmentArtifact(
  plan: Plan,
  request: ConvertRequest,
  backend: TargetBackend | undefined,
  files: GeneratedFile[],
  roots: string[],
): Extract<ConvertArtifact, { emit: 'fragment' }> {
  const candidates = files.filter(
    (f) =>
      f.kind !== 'report' && !f.path.endsWith('.map') && (roots.includes(f.path) || request.part),
  );
  const options = candidates.map((f) => f.path).sort();
  const part =
    request.part ??
    (plan.defaultPart && options.includes(plan.defaultPart)
      ? plan.defaultPart
      : roots.length === 1
        ? roots[0]
        : undefined);
  if (!part)
    throw new ConvertInputError(
      `Unit "${plan.unit.id}" produces several files. Choose one with --part`,
      DiagnosticCodes.FRAGMENT_PART_REQUIRED,
      options.filter((p) => roots.includes(p)),
      plan.unit,
    );
  const file = files.find((f) => f.path === part);
  if (!file)
    throw new ConvertInputError(
      `Unknown --part "${part}"`,
      DiagnosticCodes.FRAGMENT_PART_REQUIRED,
      options,
      plan.unit,
    );
  if (file.kind === 'asset') {
    const content = `require(${JSON.stringify('./' + file.path)})`;
    return {
      emit: 'fragment',
      part,
      syntax: 'ts',
      insertion: 'asset-reference',
      content,
      sha256: sha256(content),
      imports: [],
      bindings: [],
      freeVariables: [],
    };
  }
  const fragment = backend?.createFragment?.(file);
  if (!fragment)
    throw new ConvertInputError(
      `Cannot extract a fragment from "${part}"`,
      DiagnosticCodes.FRAGMENT_PART_REQUIRED,
      options,
      plan.unit,
    );
  return { emit: 'fragment', part, ...fragment, sha256: sha256(fragment.content ?? '') };
}

export async function convertUnit(
  request: ConvertRequest,
  partialOptions: Partial<CompileOptions> = {},
): Promise<ConvertResult> {
  const kind = request.kind;
  if (!(CONVERT_KINDS as readonly string[]).includes(kind))
    throw new ConvertInputError(`Unknown convert kind "${kind}"`, 'MP5004', [...CONVERT_KINDS]);
  const emit: ConvertEmit = request.emit ?? 'file';
  const deps: ConvertDepsMode =
    request.deps ?? (kind === 'module' || kind === 'project' ? 'include' : 'report');
  const input = normalizeInput(request.input, kind);
  if (kind === 'project') return convertProject(request, input, emit, deps, partialOptions);

  const options = normalizeCompileOptions(
    {
      ...partialOptions,
      fs: request.fs,
      emitIR: false,
      migration: 'project',
    },
    'project',
  );
  const { ctx, registry, hashInputs, readSet } = startCompilation(options, request.fs);
  const session = await openProjectSession(ctx, registry, { loadApp: false });
  const env: Env = { request, input, deps, session, ctx };

  const plan =
    kind === 'page' || kind === 'component' || kind === 'wxml'
      ? await planUnit(env, kind)
      : kind === 'wxss'
        ? await planWxss(env)
        : kind === 'script' || kind === 'module'
          ? await planScript(env, kind)
          : kind === 'wxs'
            ? await planWxs(env)
            : kind === 'json'
              ? await planJson(env)
              : kind === 'asset'
                ? await planAsset(env)
                : kind === 'app'
                  ? await planApp(env)
                  : await planRoutes(env);

  let codeFiles: GeneratedFile[] = [];
  let sourceToTarget: Record<string, string[]> = {};
  let apiCaps = new Map<string, TargetApiCapability>();
  let backend: TargetBackend | undefined;
  let assetRecords: CompilationManifest['assets'] = [];
  if (plan.emit) {
    const emitted = await emitSession(session, session.projectRoot || '.', plan.emit);
    backend = emitted.targetBackend;
    codeFiles = emitted.codeFiles;
    sourceToTarget = emitted.sourceToTarget;
    apiCaps = emitted.apiCaps;
    assetRecords = await copyAssets(ctx, emitted.usedAssets, codeFiles, sourceToTarget);
  } else {
    backend = resolveTargetBackend(registry, ctx);
  }
  for (const file of plan.extraFiles ?? []) {
    codeFiles = codeFiles.filter((f) => f.path !== file.path);
    codeFiles.push(file);
    if (!plan.emit)
      (sourceToTarget[plan.extraSources?.[file.path] ?? plan.manifestEntry] ??= []).push(file.path);
  }
  validateGeneratedFiles(codeFiles, ctx, backend);

  const versions: Record<string, string> = Object.assign(
    {},
    ...[...apiCaps.values()].map((cap) => cap.dependencies),
  );
  const { selected, dependencies, reverse } = selectFiles(
    plan,
    env,
    backend,
    codeFiles,
    sourceToTarget,
    versions,
  );
  const roots = plan.roots(codeFiles, sourceToTarget).filter((p) => selected.has(p));
  const selectedFiles = codeFiles
    .filter((f) => selected.has(f.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  ctx.checkAborted();
  const all = ctx.getDiagnostics();
  const relevantSources = plan.sources;
  const ownedSources = new Set<string>(relevantSources ?? []);
  if (deps === 'include') {
    for (const path of selected) {
      const src = reverse.get(path);
      if (src) ownedSources.add(src);
    }
  }
  // A reference from this unit to a missing or cyclic file is this unit's problem.
  const ownReference = new Set(['project.discovery', 'project.usingComponents', 'project.naming']);
  const generated = new Set(codeFiles.map((f) => f.path));
  const diagnostics = !relevantSources
    ? all
    : all.filter((d) => {
        if (!d.span || ownReference.has(d.feature ?? '')) return true;
        const file = d.span.file;
        if (ownedSources.has(file) || selected.has(file)) return true;
        if (session.appStyleFiles.includes(file)) return false;
        // Generated files and unowned source files of dependencies belong to those units.
        if (generated.has(file)) return false;
        if (sourceToTarget[file]?.length) return false;
        return !session.linkedUnits.some(
          (u) => u !== plan.rootUnit && unitSources(session, u).has(file),
        );
      });
  const status = convertStatus(options, diagnostics, Boolean(backend));

  const fileArtifact = (f: GeneratedFile): ConvertArtifact => ({
    emit: 'file',
    path: f.path,
    kind: f.kind,
    ...(typeof f.content === 'string'
      ? { encoding: 'utf8' as const, content: f.content }
      : { encoding: 'base64' as const, content: toBase64(f.content) }),
    sha256: sha256(f.content),
  });
  let artifacts: ConvertArtifact[] = [];
  let outputFiles: GeneratedFile[] = [];
  if (status !== 'failed') {
    if (emit === 'file') {
      artifacts = selectedFiles.map(fileArtifact);
      outputFiles = selectedFiles;
    } else if (emit === 'fragment') {
      const fragment = fragmentArtifact(plan, request, backend, selectedFiles, roots);
      artifacts = [fragment];
      outputFiles = [
        {
          path: 'migration/fragments/' + fragment.part + '.json',
          kind: 'report',
          content: JSON.stringify(fragment, null, 2) + '\n',
        },
      ];
    } else {
      const content = serializeIR({ irVersion: 2, unit: plan.unit, ...(plan.ir() as object) });
      const text = JSON.stringify(content, null, 2) + '\n';
      artifacts = [{ emit: 'ir', irVersion: 2, unitKind: kind, content, sha256: sha256(text) }];
      outputFiles = [
        {
          path: `migration/ir/${plan.unit.id.replace(/[^\w.-]+/g, '_')}.json`,
          kind: 'report',
          content: text,
        },
      ];
    }
  }
  const provided = emit === 'file';
  for (const dep of dependencies) if (!provided && dep.kind !== 'package') dep.provided = false;

  const selectedSources = Object.fromEntries(
    Object.entries(sourceToTarget)
      .map(([source, targets]) => [source, targets.filter((t) => selected.has(t))] as const)
      .filter(([, targets]) => targets.length),
  );
  const components = plan.rootUnit
    ? [
        plan.rootUnit.ir,
        ...(deps === 'include'
          ? session.linkedUnits.filter((u) => u !== plan.rootUnit).map((u) => u.ir)
          : []),
      ]
    : [];
  const unitScope: CompilationManifest['unit'] = {
    id: plan.unit.id,
    kind,
    emit,
    deps,
    ...(request.part ? { part: request.part } : {}),
  };
  const { manifest, report, reportFiles } = buildManifestAndReports({
    entry: plan.manifestEntry,
    unit: unitScope,
    configFiles: session.configFiles,
    inputHash: hashInputs(plan.manifestEntry),
    options,
    components,
    codeFiles: outputFiles,
    diagnostics,
    sourceToTarget: selectedSources,
    assets: assetRecords.filter((a) => selected.has(a.target)),
    apiCaps,
  });
  const tasks = [...(plan.tasks ?? []), ...report.tasks];
  const read = readSet();
  const configPaths = new Set([session.appJsonPath, 'project.config.json']);
  const config = Object.keys(read.files).filter((p) => configPaths.has(p));
  const ownSources = plan.sources ?? new Set(Object.keys(read.files));
  const inputs: ConvertInputs = {
    ...read,
    own: Object.keys(read.files).filter((p) => ownSources.has(p) && !configPaths.has(p)),
    config,
  };
  report.tasks = tasks;
  if (plan.tasks?.length) {
    for (const rf of reportFiles) {
      if (rf.path === 'migration/report.json') {
        rf.content = JSON.stringify(report, null, 2) + '\n';
      }
    }
  }
  return {
    status,
    unit: plan.unit,
    emit,
    deps,
    files: [...outputFiles, ...reportFiles].sort((a, b) => a.path.localeCompare(b.path)),
    artifacts,
    dependencies,
    inputs,
    configHash: manifest.configHash,
    diagnostics,
    tasks,
    report,
    manifest,
  };
}

async function convertProject(
  request: ConvertRequest,
  input: string,
  emit: ConvertEmit,
  deps: ConvertDepsMode,
  partialOptions: Partial<CompileOptions>,
): Promise<ConvertResult> {
  if (input !== '.')
    throw new ConvertInputError('convert project expects the project root as input', 'MP5004');
  const readFiles = new Map<string, string>();
  const missing = new Set<string>();
  const source = request.fs;
  const tracked: VirtualFileSystem = {
    async exists(path) {
      const found = await source.exists(path);
      if (!found) missing.add(path);
      return found;
    },
    list: (dir) => source.list(dir),
    ...(source.realpath ? { realpath: source.realpath.bind(source) } : {}),
    async readText(path) {
      const content = await source.readText(path);
      readFiles.set(path, sha256(content));
      return content;
    },
    async readBinary(path) {
      const bytes = await source.readBinary(path);
      readFiles.set(path, sha256(bytes));
      return bytes;
    },
  };
  const result = await compileProject(
    { root: '.', fs: tracked },
    { ...partialOptions, fs: tracked, migration: 'project', emitIR: emit === 'ir' },
  );
  const read = Object.fromEntries([...readFiles].sort(([a], [b]) => a.localeCompare(b)));
  const config = Object.keys(read).filter((p) =>
    /(?:^|\/)app\.json$|^project\.config\.json$/.test(p),
  );
  const unit: ConvertUnitRef = { id: 'project:.', kind: 'project', entry: '.' };
  const code = result.files.filter((f) => f.kind !== 'report' || f.path.startsWith('src/'));
  let artifacts: ConvertArtifact[] = [];
  let files = result.files;
  if (result.status !== 'failed') {
    if (emit === 'file') {
      artifacts = code.map((f) => ({
        emit: 'file' as const,
        path: f.path,
        kind: f.kind,
        ...(typeof f.content === 'string'
          ? { encoding: 'utf8' as const, content: f.content }
          : { encoding: 'base64' as const, content: toBase64(f.content) }),
        sha256: sha256(f.content),
      }));
    } else if (emit === 'ir') {
      const components = result.files
        .filter((f) => f.path.startsWith('migration/ir/'))
        .map((f) => serializeIR(JSON.parse(String(f.content))));
      const content = { irVersion: 2, unit, routes: result.manifest.routes, components };
      artifacts = [
        {
          emit: 'ir',
          irVersion: 2,
          unitKind: 'project',
          content,
          sha256: sha256(JSON.stringify(content)),
        },
      ];
    } else {
      if (!request.part)
        throw new ConvertInputError(
          'A project produces many files. Choose one with --part',
          DiagnosticCodes.FRAGMENT_PART_REQUIRED,
          code.map((f) => f.path).filter((p) => /\.(tsx?|json)$/.test(p)),
        );
      const file = code.find((f) => f.path === request.part);
      const fragment = file ? reactNativeTarget.createFragment?.(file) : undefined;
      if (!fragment)
        throw new ConvertInputError(
          `Unknown --part "${request.part}"`,
          DiagnosticCodes.FRAGMENT_PART_REQUIRED,
          code.map((f) => f.path),
        );
      artifacts = [
        {
          emit: 'fragment',
          part: request.part,
          ...fragment,
          sha256: sha256(fragment.content ?? ''),
        },
      ];
    }
    {
      const scoped = {
        ...result.manifest,
        unit: {
          id: unit.id,
          kind: 'project',
          emit,
          deps,
          ...(request.part ? { part: request.part } : {}),
        },
      };
      const outputs = artifacts
        .filter((a) => a.emit !== 'file')
        .map((a) => ({
          path: `migration/${emit === 'ir' ? 'ir/project' : 'fragments/' + (a as { part: string }).part}.json`,
          kind: 'report' as const,
          content: JSON.stringify(a, null, 2) + '\n',
        }));
      if (emit !== 'file')
        scoped.generatedFiles = outputs.map((f) => ({
          path: f.path,
          kind: f.kind,
          sha256: sha256(f.content),
          ownership: 'generated' as const,
          sources: [],
        }));
      files = [
        ...(emit === 'file' ? result.files.filter((f) => !f.path.startsWith('migration/')) : []),
        {
          path: 'migration/manifest.json',
          kind: 'report',
          content: JSON.stringify(scoped, null, 2) + '\n',
        },
        ...result.files.filter(
          (f) =>
            f.path.startsWith('migration/') &&
            f.path !== 'migration/manifest.json' &&
            (emit !== 'ir' || !f.path.startsWith('migration/ir/')),
        ),
        ...outputs,
      ];
      result.manifest = scoped;
    }
  }
  return {
    status: result.status,
    unit,
    emit,
    deps,
    files,
    artifacts,
    dependencies: [],
    diagnostics: result.diagnostics,
    tasks: result.report.tasks,
    inputs: {
      files: read,
      missing: [...missing].filter((p) => !readFiles.has(p)).sort(),
      own: Object.keys(read).filter((p) => !config.includes(p)),
      config,
    },
    configHash: result.manifest.configHash,
    report: result.report,
    manifest: result.manifest,
  };
}

/** Files of an empty host app for the configured target, used by `init --host expo`. */
export async function createHostShell(
  projectName: string,
  partialOptions: Partial<CompileOptions> = {},
  sourceTsConfig?: SourceTsConfigFlags,
): Promise<GeneratedFile[]> {
  const options = normalizeCompileOptions(
    { ...partialOptions, fs: new MemoryVirtualFileSystem({}), emitIR: false },
    'project',
  );
  const { ctx, registry } = startCompilation(options);
  const backend = resolveTargetBackend(registry, ctx);
  if (!backend?.createHostShell)
    throw new ConvertInputError(
      `Target "${options.target}" cannot create a host app`,
      DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
    );
  return backend.createHostShell({
    projectName,
    ...(sourceTsConfig ? { sourceTsConfig } : {}),
  });
}
