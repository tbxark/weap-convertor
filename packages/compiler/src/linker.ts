import * as t from '@babel/types';
import {
  createNodeId,
  DiagnosticCodes,
  hasPathTraversal,
  IR_VERSION,
  normalizePosixPath,
  type CompilationContext,
  type ComponentConfigIR,
  type ComponentContract,
  type ComponentIR,
  type Dependency,
  type EventContract,
  type PropertyIR,
  type ScriptIR,
  type StateFieldIR,
  type StyleRuleIR,
  type SymbolInfo,
  type TypeHints,
  type UiNode,
  type WxsModuleIR,
} from '@weapp-convertor/core';
import { analyzeScript } from '@weapp-convertor/compiler-script';
import {
  analyzeTemplateScope,
  parseWxml,
  parseWxmlExpression,
} from '@weapp-convertor/compiler-template';
import { compileWxsModule, getWxsDependencyTargetFile } from '@weapp-convertor/compiler-wxs';

function tsTypeToText(node: t.TSType | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'TSAnyKeyword':
      return 'any';
    case 'TSStringKeyword':
      return 'string';
    case 'TSNumberKeyword':
      return 'number';
    case 'TSBooleanKeyword':
      return 'boolean';
    case 'TSUnknownKeyword':
      return 'unknown';
    case 'TSNullKeyword':
      return 'null';
    case 'TSUndefinedKeyword':
      return 'undefined';
    case 'TSVoidKeyword':
      return 'void';
    case 'TSNeverKeyword':
      return 'never';
    case 'TSObjectKeyword':
      return 'object';
    case 'TSSymbolKeyword':
      return 'symbol';
    case 'TSBigIntKeyword':
      return 'bigint';
    case 'TSArrayType': {
      const inner = tsTypeToText(node.elementType);
      return inner ? `${inner}[]` : undefined;
    }
    case 'TSTypeReference': {
      if (node.typeName.type !== 'Identifier') return 'any';
      const name = node.typeName.name;
      if (name.startsWith('WechatMiniprogram')) return 'any';
      const genericNames = new Set([
        'Array',
        'ReadonlyArray',
        'Record',
        'Partial',
        'Required',
        'Readonly',
        'Pick',
        'Omit',
        'Promise',
        'Map',
        'Set',
      ]);
      if (node.typeArguments?.params?.length) {
        if (!genericNames.has(name)) return 'any';
        const args = node.typeArguments.params.map((p) => tsTypeToText(p));
        if (args.some((a) => !a)) return 'any';
        return `${name}<${args.join(', ')}>`;
      }
      return 'any';
    }
    case 'TSUnionType': {
      const parts = node.types.map((p) => tsTypeToText(p));
      if (parts.some((p) => !p)) return 'any';
      return parts.join(' | ');
    }
    case 'TSIntersectionType': {
      const parts = node.types.map((p) => tsTypeToText(p));
      if (parts.some((p) => !p)) return 'any';
      return parts.join(' & ');
    }
    case 'TSTupleType': {
      const parts = node.elementTypes.map((p) => tsTypeToText(p));
      if (parts.some((p) => !p)) return 'any';
      return `[${parts.join(', ')}]`;
    }
    case 'TSLiteralType': {
      const lit = node.literal;
      if (t.isStringLiteral(lit)) return JSON.stringify(lit.value);
      if (t.isNumericLiteral(lit)) return String(lit.value);
      if (t.isBooleanLiteral(lit)) return String(lit.value);
      return undefined;
    }
    default:
      return undefined;
  }
}

function readParamTypeAnnotation(node: t.Node): { present: boolean; text?: string } {
  const annotation = (node as { typeAnnotation?: t.TSTypeAnnotation | null }).typeAnnotation;
  if (!annotation) return { present: false };
  const text = tsTypeToText(annotation.typeAnnotation as t.TSType);
  return text === undefined ? { present: true } : { present: true, text };
}

function inferDefaultLiteralType(node: t.Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (t.isStringLiteral(node)) return 'string';
  if (t.isNumericLiteral(node)) return 'number';
  if (t.isBooleanLiteral(node)) return 'boolean';
  if (t.isArrayExpression(node)) return 'unknown[]';
  if (t.isNullLiteral(node)) return 'any';
  return undefined;
}

function handlerParamSignature(
  params: readonly t.FunctionParameter[],
  index: number,
  evParamType: string | undefined,
): string {
  const param = params[index];
  if (!param) return `arg${index}: unknown`;
  if (t.isRestElement(param)) {
    const name = t.isIdentifier(param.argument) ? param.argument.name : `args${index}`;
    const ann = readParamTypeAnnotation(param.argument);
    const type = ann.present ? (ann.text ?? 'any') : 'unknown[]';
    return `...${name}: ${type}`;
  }
  let target: t.Node = param;
  let type: string | undefined;
  let hasDefault = false;
  if (t.isAssignmentPattern(param)) {
    target = param.left;
    hasDefault = true;
    const ann = readParamTypeAnnotation(target);
    type = ann.present ? (ann.text ?? 'any') : inferDefaultLiteralType(param.right);
  }
  let name = `arg${index}`;
  if (t.isIdentifier(target)) {
    name = target.name;
    if (type === undefined) {
      const ann = readParamTypeAnnotation(target);
      if (ann.present) type = ann.text ?? 'any';
    }
  } else if (t.isObjectPattern(target) || t.isArrayPattern(target)) {
    const ann = readParamTypeAnnotation(target);
    type = ann.present ? (ann.text ?? 'any') : 'any';
  }
  if (index === 0 && evParamType) type = evParamType;
  return `${name}: ${type ?? (hasDefault ? 'any' : 'unknown')}`;
}

export interface LinkedComponentResult {
  ir: ComponentIR;
  templatesMap: Map<string, UiNode[]>;
}

async function resolveBehaviorFile(
  fromFile: string,
  behaviorRef: string,
  ctx: CompilationContext,
): Promise<string | null> {
  if (behaviorRef.startsWith('wx://')) {
    return behaviorRef;
  }
  const base = ctx.resolvePath(fromFile, behaviorRef, true);
  if (hasPathTraversal(base)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.PATH_ESCAPE,
      severity: 'error',
      message: `Behavior import "${behaviorRef}" escapes project root`,
      span: { file: fromFile, start: 0, end: 0 },
      feature: 'script.behaviors',
      blocking: true,
    });
    return null;
  }
  const candidates = /\.(js|ts)$/.test(base)
    ? [base]
    : [`${base}.ts`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`];
  for (const c of candidates) {
    if (await ctx.fs.exists(c)) return c;
  }
  return null;
}

async function collectBehaviorScripts(
  scriptFile: string,
  behaviorRefs: readonly string[],
  ctx: CompilationContext,
  dependencies: Dependency[],
  visiting: Set<string>,
  visited: Map<string, ScriptIR>,
  orderedOut: ScriptIR[],
  builtinBehaviors: Set<string>,
): Promise<void> {
  for (const ref of behaviorRefs) {
    const resolved = await resolveBehaviorFile(scriptFile, ref, ctx);
    if (!resolved) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSUPPORTED_BEHAVIOR,
        severity: 'warning',
        message: `Could not resolve Behavior module "${ref}" from "${scriptFile}"`,
        span: { file: scriptFile, start: 0, end: 0 },
        feature: 'script.behaviors',
        blocking: false,
      });
      continue;
    }
    if (resolved.startsWith('wx://')) {
      builtinBehaviors.add(resolved);
      continue;
    }
    if (visiting.has(resolved)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
        severity: 'error',
        message: `Circular Behavior dependency detected at "${resolved}"`,
        span: { file: scriptFile, start: 0, end: 0 },
        feature: 'script.behaviors',
        blocking: true,
      });
      continue;
    }
    dependencies.push({ kind: 'behavior', from: scriptFile, to: resolved });
    if (visited.has(resolved)) continue;

    visiting.add(resolved);
    const code = await ctx.fs.readText(resolved);
    const bScript = analyzeScript(code, resolved, ctx);
    await collectBehaviorScripts(
      resolved,
      bScript.behaviors,
      ctx,
      dependencies,
      visiting,
      visited,
      orderedOut,
      builtinBehaviors,
    );
    visiting.delete(resolved);
    visited.set(resolved, bScript);
    orderedOut.push(bScript);
  }
}

async function resolveAndMergeBehaviors(
  script: ScriptIR,
  scriptFile: string,
  ctx: CompilationContext,
  dependencies: Dependency[],
): Promise<ScriptIR> {
  if (script.behaviors.length === 0) return script;

  const orderedBehaviors: ScriptIR[] = [];
  const builtinBehaviors = new Set<string>();
  await collectBehaviorScripts(
    scriptFile,
    script.behaviors,
    ctx,
    dependencies,
    new Set([scriptFile]),
    new Map(),
    orderedBehaviors,
    builtinBehaviors,
  );
  if (orderedBehaviors.length === 0 && builtinBehaviors.size === 0) return script;

  const propMap = new Map<string, PropertyIR>();
  if (builtinBehaviors.has('wx://form-field')) {
    const emptyStrExpr = parseWxmlExpression(
      '""',
      { file: scriptFile, start: 0, end: 0 },
      ctx,
      new Set(),
    );
    propMap.set('name', {
      id: createNodeId(scriptFile, 0, 'prop_wx_name'),
      span: { file: scriptFile, start: 0, end: 0 },
      name: 'name',
      wxType: ['string'],
      ...(emptyStrExpr ? { initializer: emptyStrExpr } : {}),
      typeHint: 'string',
    });
    propMap.set('value', {
      id: createNodeId(scriptFile, 0, 'prop_wx_value'),
      span: { file: scriptFile, start: 0, end: 0 },
      name: 'value',
      wxType: ['unknown'],
      typeHint: 'unknown',
    });
  }
  for (const b of orderedBehaviors) {
    for (const p of b.properties) propMap.set(p.name, p);
  }
  for (const p of script.properties) propMap.set(p.name, p);

  function getStaticObjPropKey(prop: t.ObjectProperty): string | null {
    if (!prop.computed && t.isIdentifier(prop.key)) return prop.key.name;
    if (t.isStringLiteral(prop.key)) return prop.key.value;
    return null;
  }

  /**
   * Mirrors glass-easel `shallowMerge`: recursively merges plain object initializers
   * across behaviors and the owning component while letting primitives/arrays override.
   */
  function mergeObjectExpressions(
    base: t.ObjectExpression,
    incoming: t.ObjectExpression,
  ): t.ObjectExpression {
    const mergedProps = new Map<string, t.ObjectProperty>();
    const extraProps: (t.ObjectMethod | t.SpreadElement | t.ObjectProperty)[] = [];

    for (const prop of base.properties) {
      if (t.isObjectProperty(prop)) {
        const key = getStaticObjPropKey(prop);
        if (key !== null) {
          mergedProps.set(key, t.cloneNode(prop, true));
          continue;
        }
      }
      extraProps.push(t.cloneNode(prop, true));
    }

    for (const prop of incoming.properties) {
      if (t.isObjectProperty(prop)) {
        const key = getStaticObjPropKey(prop);
        if (key !== null) {
          const existing = mergedProps.get(key);
          if (
            existing &&
            t.isObjectExpression(existing.value) &&
            t.isObjectExpression(prop.value)
          ) {
            mergedProps.set(
              key,
              t.objectProperty(
                t.cloneNode(prop.key, true),
                mergeObjectExpressions(existing.value, prop.value),
                prop.computed,
                false,
              ),
            );
          } else {
            mergedProps.set(key, t.cloneNode(prop, true));
          }
          continue;
        }
      }
      extraProps.push(t.cloneNode(prop, true));
    }

    return t.objectExpression([...mergedProps.values(), ...extraProps]);
  }

  function mergeStateField(
    existing: StateFieldIR | undefined,
    incoming: StateFieldIR,
  ): StateFieldIR {
    if (
      existing?.initializer &&
      incoming.initializer &&
      t.isObjectExpression(existing.initializer.ast) &&
      t.isObjectExpression(incoming.initializer.ast)
    ) {
      const mergedAst = mergeObjectExpressions(existing.initializer.ast, incoming.initializer.ast);
      return {
        ...incoming,
        initializer: {
          ...incoming.initializer,
          ast: mergedAst,
        },
      };
    }
    return incoming;
  }

  const stateMap = new Map<string, StateFieldIR>();
  for (const b of orderedBehaviors) {
    for (const s of b.state) {
      stateMap.set(s.name, mergeStateField(stateMap.get(s.name), s));
    }
  }
  for (const s of script.state) {
    stateMap.set(s.name, mergeStateField(stateMap.get(s.name), s));
  }

  const methodMap = new Map(orderedBehaviors.flatMap((b) => b.methods.map((m) => [m.name, m])));
  for (const m of script.methods) methodMap.set(m.name, m);

  // Lifetimes and observers chain in behavior order -> component
  const lifecycle = [...orderedBehaviors.flatMap((b) => b.lifecycle), ...script.lifecycle];
  const observers = [...orderedBehaviors.flatMap((b) => b.observers), ...script.observers].map(
    (obs, idx) => ({ ...obs, order: idx }),
  );
  const apiCalls = [...orderedBehaviors.flatMap((b) => b.apiCalls), ...script.apiCalls];
  const triggerEvents = [
    ...orderedBehaviors.flatMap((b) => b.triggerEvents),
    ...script.triggerEvents,
  ];

  return {
    ...script,
    properties: [...propMap.values()],
    state: [...stateMap.values()],
    methods: [...methodMap.values()],
    lifecycle,
    observers,
    apiCalls,
    triggerEvents,
  };
}

async function resolveWxmlIncludesAndImports(
  nodes: UiNode[],
  currentFile: string,
  ctx: CompilationContext,
  localTemplates: Map<string, UiNode[]>,
  allTemplates: Map<string, UiNode[]>,
  visitedIncludes: Set<string>,
  visitedImports: Set<string>,
  dependencies: Dependency[],
): Promise<UiNode[]> {
  const out: UiNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'include') {
      const target = ctx.resolvePath(currentFile, node.src, true);
      if (hasPathTraversal(target)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.PATH_ESCAPE,
          severity: 'error',
          message: `<include src="${node.src}"> escapes project root`,
          span: node.span,
          feature: 'template.include',
          blocking: true,
        });
        continue;
      }
      if (visitedIncludes.has(target)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
          severity: 'error',
          message: `Circular <include> detected for "${target}"`,
          span: node.span,
          feature: 'template.include',
          blocking: true,
        });
        continue;
      }
      if (!(await ctx.fs.exists(target))) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNRESOLVED_IMPORT,
          severity: 'error',
          message: `Included template not found: "${target}"`,
          span: node.span,
          feature: 'template.include',
          blocking: true,
        });
        continue;
      }
      visitedIncludes.add(target);
      dependencies.push({ kind: 'include', from: currentFile, to: target, span: node.span });
      const incText = await ctx.fs.readText(target);
      const parsedInc = parseWxml(incText, target, ctx);
      // Included file keeps its own file-scoped <import> visibility
      const incTemplates = new Map<string, UiNode[]>(parsedInc.templates);
      const expanded = await resolveWxmlIncludesAndImports(
        parsedInc.nodes.filter((n) => n.kind !== 'template-def' && n.kind !== 'wxs'),
        target,
        ctx,
        incTemplates,
        allTemplates,
        visitedIncludes,
        new Set(),
        dependencies,
      );
      visitedIncludes.delete(target);
      for (const [k, v] of incTemplates) {
        if (!allTemplates.has(k)) allTemplates.set(k, v);
      }
      out.push(...expanded);
      continue;
    }

    if (node.kind === 'import') {
      const target = ctx.resolvePath(currentFile, node.src, true);
      if (hasPathTraversal(target)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.PATH_ESCAPE,
          severity: 'error',
          message: `<import src="${node.src}"> escapes project root`,
          span: node.span,
          feature: 'template.import',
          blocking: true,
        });
        continue;
      }
      if (!visitedImports.has(target)) {
        visitedImports.add(target);
        if (!(await ctx.fs.exists(target))) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNRESOLVED_IMPORT,
            severity: 'error',
            message: `Imported template not found: "${target}"`,
            span: node.span,
            feature: 'template.import',
            blocking: true,
          });
          continue;
        }
        dependencies.push({ kind: 'template', from: currentFile, to: target, span: node.span });
        const impText = await ctx.fs.readText(target);
        const parsedImp = parseWxml(impText, target, ctx);
        // Non-transitive <import>: only templates defined directly in target are imported
        for (const [tplName, tplBody] of parsedImp.templates.entries()) {
          localTemplates.set(tplName, tplBody);
          allTemplates.set(tplName, tplBody);
        }
      }
      continue;
    }

    if (node.kind === 'element') {
      const children = await resolveWxmlIncludesAndImports(
        node.children,
        currentFile,
        ctx,
        localTemplates,
        allTemplates,
        visitedIncludes,
        visitedImports,
        dependencies,
      );
      out.push({ ...node, children });
      continue;
    }

    if (node.kind === 'fragment') {
      const children = await resolveWxmlIncludesAndImports(
        node.children,
        currentFile,
        ctx,
        localTemplates,
        allTemplates,
        visitedIncludes,
        visitedImports,
        dependencies,
      );
      out.push({ ...node, children });
      continue;
    }

    if (node.kind === 'if') {
      const branches = [];
      for (const b of node.branches) {
        branches.push({
          test: b.test,
          body: await resolveWxmlIncludesAndImports(
            b.body,
            currentFile,
            ctx,
            localTemplates,
            allTemplates,
            visitedIncludes,
            visitedImports,
            dependencies,
          ),
        });
      }
      out.push({ ...node, branches });
      continue;
    }

    if (node.kind === 'for') {
      const body = await resolveWxmlIncludesAndImports(
        node.body,
        currentFile,
        ctx,
        localTemplates,
        allTemplates,
        visitedIncludes,
        visitedImports,
        dependencies,
      );
      out.push({ ...node, body });
      continue;
    }

    out.push(node);
  }
  return out;
}

export async function linkComponent(opts: {
  id: string;
  name: string;
  kind: ComponentIR['kind'];
  wxmlSource: string;
  wxmlFile: string;
  script?: ScriptIR;
  styles: StyleRuleIR[];
  styleDeps: string[];
  config: ComponentConfigIR;
  typeHints?: TypeHints;
  ctx: CompilationContext;
}): Promise<LinkedComponentResult> {
  const {
    id,
    name,
    kind,
    wxmlSource,
    wxmlFile,
    script,
    styles,
    styleDeps,
    config,
    typeHints,
    ctx,
  } = opts;
  const normWxml = normalizePosixPath(wxmlFile);
  const parsed = parseWxml(wxmlSource, normWxml, ctx);
  const dependencies: Dependency[] = [];
  const templatesMap = new Map<string, UiNode[]>(parsed.templates);
  const localTemplates = new Map<string, UiNode[]>(parsed.templates);

  const template = await resolveWxmlIncludesAndImports(
    parsed.nodes,
    normWxml,
    ctx,
    localTemplates,
    templatesMap,
    new Set([normWxml]),
    new Set(),
    dependencies,
  );

  // Compile WXS modules
  const wxsModules: WxsModuleIR[] = [];
  const seenWxsModules = new Set<string>();
  const emittedDeps = new Set<string>();
  for (const wNode of parsed.wxsNodes) {
    if (!t.isValidIdentifier(wNode.module)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.WXS_UNRESOLVED_MODULE,
        severity: 'error',
        message: '<wxs> requires a valid module identifier',
        span: wNode.span,
        feature: 'wxs.module',
        blocking: true,
      });
      continue;
    }
    if (seenWxsModules.has(wNode.module)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.WXS_UNRESOLVED_MODULE,
        severity: 'error',
        message: `Duplicate <wxs> module name "${wNode.module}"`,
        span: wNode.span,
        feature: 'wxs.module',
        blocking: true,
      });
      continue;
    }
    seenWxsModules.add(wNode.module);

    let wxsSource = wNode.code ?? '';
    let wxsFile = `${normWxml}__inline_${wNode.module}.wxs`;
    if (wNode.src) {
      const resolved = ctx.resolvePath(normWxml, wNode.src, true);
      if (hasPathTraversal(resolved)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.PATH_ESCAPE,
          severity: 'error',
          message: `<wxs src="${wNode.src}"> escapes project root`,
          span: wNode.span,
          feature: 'wxs.src',
          blocking: true,
        });
        continue;
      }
      if (!(await ctx.fs.exists(resolved))) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.WXS_UNRESOLVED_MODULE,
          severity: 'error',
          message: `External WXS file not found: "${resolved}"`,
          span: wNode.span,
          feature: 'wxs.src',
          blocking: true,
        });
        continue;
      }
      wxsFile = resolved;
      wxsSource = await ctx.fs.readText(resolved);
      dependencies.push({ kind: 'wxs', from: normWxml, to: resolved, span: wNode.span });
    }

    const compiledWxs = await compileWxsModule(
      wNode.module,
      wxsSource,
      wxsFile,
      `src/generated/wxs/${id}_${wNode.module}.ts`,
      ctx,
    );
    wxsModules.push(compiledWxs);

    const visiting = new Set<string>([wxsFile]);
    const visit = async (from: string, dep: string): Promise<void> => {
      ctx.checkAborted();
      dependencies.push({ kind: 'wxs', from, to: dep, span: wNode.span });
      if (visiting.has(dep)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
          severity: 'error',
          blocking: true,
          message: 'Circular WXS dependency detected at "' + dep + '"',
          span: wNode.span,
          feature: 'wxs.require',
        });
        return;
      }
      if (emittedDeps.has(dep)) return;
      if (!(await ctx.fs.exists(dep))) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.WXS_UNRESOLVED_MODULE,
          severity: 'error',
          blocking: true,
          message: 'Required WXS dependency not found: "' + dep + '"',
          span: wNode.span,
          feature: 'wxs.require',
        });
        return;
      }
      visiting.add(dep);
      const module = await compileWxsModule(
        '__dep_' + emittedDeps.size,
        await ctx.fs.readText(dep),
        dep,
        getWxsDependencyTargetFile(dep),
        ctx,
      );
      wxsModules.push({ ...module, isDependency: true });
      emittedDeps.add(dep);
      for (const child of module.dependencies) await visit(dep, child);
      visiting.delete(dep);
    };
    for (const dep of compiledWxs.dependencies) await visit(wxsFile, dep);
  }

  const wxsNameSet = new Set(wxsModules.filter((w) => !w.isDependency).map((w) => w.moduleName));
  const scopeSummary = analyzeTemplateScope(template, wxsNameSet);
  if (scopeSummary.templateCalls.length > 0) {
    const extraHandlers = new Set(scopeSummary.handlers);
    const extraSlots = new Set(scopeSummary.slots);
    const extraWxs = new Set(scopeSummary.wxsUsed);
    const pending = new Set(
      scopeSummary.templateCalls.includes('*') ? templatesMap.keys() : scopeSummary.templateCalls,
    );
    for (const tplName of pending) {
      const tplBody = templatesMap.get(tplName);
      if (!tplBody) continue;
      const subScope = analyzeTemplateScope(tplBody, wxsNameSet);
      for (const nested of subScope.templateCalls) pending.add(nested);
      for (const h of subScope.handlers) extraHandlers.add(h);
      for (const s of subScope.slots) extraSlots.add(s);
      for (const w of subScope.wxsUsed) extraWxs.add(w);
    }
    scopeSummary.handlers = [...extraHandlers].sort();
    scopeSummary.slots = [...extraSlots].sort();
    scopeSummary.wxsUsed = [...extraWxs].sort();
  }

  // Map handler name -> inferred WxmlEvent type from template element bindings
  const handlerEventParamTypes = new Map<string, string>();
  const scanHandlerEvents = (nodes: readonly UiNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'element') {
        const tag = node.tag.toLowerCase();
        const target = config.usingComponents[node.tag] ?? config.usingComponents[tag];
        if (typeof target === 'string')
          dependencies.push({ kind: 'component', from: normWxml, to: target, span: node.span });
        for (const ev of node.events) {
          let evType = 'WxmlEvent';
          if ((tag === 'input' || tag === 'textarea') && ev.name === 'input') {
            evType = 'WxmlEvent<{ value: string }>';
          } else if (
            (tag === 'slider' || tag === 'picker') &&
            (ev.name === 'change' || ev.name === 'changing')
          ) {
            evType = 'WxmlEvent<{ value: number }>';
          } else if (tag === 'switch' && ev.name === 'change') {
            evType = 'WxmlEvent<{ value: boolean }>';
          } else if (tag === 'checkbox-group' && ev.name === 'change') {
            evType = 'WxmlEvent<{ value: string[] }>';
          } else if (tag === 'radio-group' && ev.name === 'change') {
            evType = 'WxmlEvent<{ value: string }>';
          }
          const prev = handlerEventParamTypes.get(ev.handler);
          if (!prev) {
            handlerEventParamTypes.set(ev.handler, evType);
          } else if (prev !== evType) {
            handlerEventParamTypes.set(ev.handler, 'WxmlEvent');
          }
        }
        scanHandlerEvents(node.children);
      } else if (node.kind === 'fragment' || node.kind === 'unsupported') {
        scanHandlerEvents(node.children);
      } else if (node.kind === 'if') {
        for (const b of node.branches) scanHandlerEvents(b.body);
      } else if (node.kind === 'for') {
        scanHandlerEvents(node.body);
      }
    }
  };
  scanHandlerEvents(template);
  for (const body of templatesMap.values()) scanHandlerEvents(body);

  // Build symbols & contract
  const symbols: SymbolInfo[] = [];
  const dataFields: ComponentContract['dataFields'] = [];
  const props: ComponentContract['props'] = [];
  const handlers: ComponentContract['handlers'] = [];
  const events: EventContract[] = [];

  const propSet = new Set<string>();
  const stateSet = new Set<string>();
  const methodSet = new Set<string>();

  const effectiveScript = script
    ? await resolveAndMergeBehaviors(script, script.source || normWxml.replace(/\.wxml$/, '.js'), ctx, dependencies)
    : undefined;

  const effectiveConfig: ComponentConfigIR = {
    ...config,
    ...(effectiveScript?.componentOptions?.multipleSlots !== undefined
      ? { multipleSlots: effectiveScript.componentOptions.multipleSlots }
      : {}),
    ...(effectiveScript?.componentOptions?.addGlobalClass !== undefined
      ? { addGlobalClass: effectiveScript.componentOptions.addGlobalClass }
      : {}),
    ...(effectiveScript?.componentOptions?.styleIsolation !== undefined
      ? { styleIsolation: effectiveScript.componentOptions.styleIsolation }
      : {}),
    externalClasses: [
      ...new Set([...config.externalClasses, ...(effectiveScript?.externalClasses ?? [])]),
    ],
  };

  if (effectiveScript) {
    for (const p of effectiveScript.properties) {
      propSet.add(p.name);
      const hinted = typeHints?.props?.[p.name];
      const finalType = hinted ?? p.typeHint ?? 'unknown';
      const typeSource: SymbolInfo['typeSource'] = hinted
        ? 'hint'
        : p.wxType[0] !== 'unknown'
          ? 'schema'
          : 'inferred';
      symbols.push({
        name: p.name,
        kind: 'prop',
        scope: name,
        type: finalType,
        typeSource,
        origin: p.span,
      });
      props.push({
        name: p.name,
        type: finalType,
        required: false,
        ...(p.initializer ? { defaultValue: p.initializer.raw } : {}),
        source: typeSource,
      });
    }

    let pureDataRegex: RegExp | undefined;
    if (effectiveScript.componentOptions?.pureDataPattern) {
      try {
        pureDataRegex = new RegExp(effectiveScript.componentOptions.pureDataPattern);
      } catch {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
          severity: 'warning',
          message: `Invalid pureDataPattern regex "${effectiveScript.componentOptions.pureDataPattern}"`,
          span: { file: normWxml, start: 0, end: 0 },
          feature: 'script.pureDataPattern',
          blocking: false,
        });
      }
    }

    for (const s of effectiveScript.state) {
      stateSet.add(s.name);
      const isPureData = Boolean(pureDataRegex?.test(s.name));
      const isUsedInView = scopeSummary.freeVariables.includes(s.name);
      if (isPureData && isUsedInView) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNDECLARED_BINDING,
          severity: 'warning',
          message: `Pure data field "${s.name}" (matching pureDataPattern) is referenced in WXML; pure data fields are omitted from UI bindings`,
          span: s.span,
          feature: 'script.pureDataPattern',
          blocking: false,
        });
      }
      const hinted = typeHints?.data?.[s.name];
      // `null` only describes the initial value; the hook state is widened to unknown to match.
      const finalType =
        hinted ?? (s.typeHint === 'null' || s.typeHint === undefined ? 'any' : s.typeHint);
      const typeSource: SymbolInfo['typeSource'] = hinted
        ? 'hint'
        : s.typeHint
          ? 'inferred'
          : 'unresolved';
      symbols.push({
        name: s.name,
        kind: 'data',
        scope: name,
        type: finalType,
        typeSource,
        origin: s.span,
      });
      if (!isPureData) {
        dataFields.push({
          name: s.name,
          type: finalType,
          required: true,
          source: typeSource,
        });
      }
    }

    for (const m of effectiveScript.methods) {
      methodSet.add(m.name);
      const hinted = typeHints?.handlers?.[m.name];
      const evParamType = handlerEventParamTypes.get(m.name);
      const sig =
        hinted ??
        (m.paramNames.length === 0
          ? '() => void'
          : `(${m.params
              .map((_, idx) => handlerParamSignature(m.params, idx, evParamType))
              .join(', ')}) => void`);
      symbols.push({
        name: m.name,
        kind: 'method',
        scope: name,
        type: sig,
        typeSource: hinted ? 'hint' : 'inferred',
        origin: m.span,
      });
      handlers.push({
        name: m.name,
        signature: sig,
        ...(m.paramNames.length > 0 && evParamType ? { eventParamType: evParamType } : {}),
      });
    }

    const eventNames = new Set<string>();
    for (const trig of effectiveScript.triggerEvents) {
      if (eventNames.has(trig.eventName)) continue;
      eventNames.add(trig.eventName);
      events.push({
        name: trig.eventName,
        payloadType: trig.detailRaw ? 'any' : 'unknown',
        detailType: 'any',
        source: 'triggerEvent',
      });
    }
  }

  // Reconcile template free variables
  for (const fv of scopeSummary.freeVariables) {
    if (propSet.has(fv) || stateSet.has(fv)) continue;
    const hinted = typeHints?.data?.[fv] ?? typeHints?.props?.[fv];
    if (!hinted && script && ctx.options.migration !== 'view') {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNDECLARED_BINDING,
        severity: 'warning',
        message: `Template references "${fv}" which is not declared in data or properties`,
        span: { file: normWxml, start: 0, end: 0 },
        suggestion: `Declare "${fv}" in Component data/properties or provide typeHints`,
        feature: 'template.binding',
        blocking: false,
      });
    }
    const inferredType = hinted ?? 'unknown';
    const typeSource: SymbolInfo['typeSource'] = hinted ? 'hint' : 'unresolved';
    symbols.push({
      name: fv,
      kind: 'external',
      scope: name,
      type: inferredType,
      typeSource,
    });
    dataFields.push({
      name: fv,
      type: inferredType,
      required: hinted !== undefined,
      source: typeSource,
    });
  }

  // Reconcile template event handlers
  for (const h of scopeSummary.handlers) {
    if (methodSet.has(h)) continue;
    if (script && ctx.options.migration !== 'view') {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNBOUND_HANDLER,
        severity: 'error',
        message: `Template event handler "${h}" is not defined in component methods / page object`,
        span: { file: normWxml, start: 0, end: 0 },
        suggestion: `Define method "${h}" in ${kind === 'page' ? 'Page({...})' : 'Component({ methods: {...} })'}`,
        feature: 'template.event.binding',
        blocking: true,
      });
    }
    const sig = typeHints?.handlers?.[h] ?? '() => void';
    handlers.push({ name: h, signature: sig });
  }

  const sourceLineOffsets: number[] = [0];
  for (let i = 0; i < wxmlSource.length; i++) {
    if (wxmlSource[i] === '\n') sourceLineOffsets.push(i + 1);
  }

  const ir: ComponentIR = {
    irVersion: IR_VERSION,
    id,
    name,
    kind,
    source: normWxml,
    sourceLineOffsets,
    template,
    ...(effectiveScript ? { script: effectiveScript } : {}),
    styles,
    styleDeps,
    wxsModules,
    config: effectiveConfig,
    symbols,
    dependencies,
    contract: {
      dataFields,
      props,
      handlers,
      events,
      slots: scopeSummary.slots,
      requiredAdapters: [],
    },
  };

  return { ir, templatesMap };
}
