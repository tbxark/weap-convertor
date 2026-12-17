import { parse } from '@babel/parser';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import {
  DiagnosticCodes,
  relativePosix,
  sanitizeIdentifier,
  toPascalCase,
  type AttributeIR,
  type CompilationContext,
  type ComponentIR,
  type ComponentRule,
  type Expr,
  type KeyIR,
  type Segment,
  type SourceSpan,
  type StyleDeclarationIR,
  type UiNode,
} from '@weapp-convertor/core';
import { isTextOnlyStyleProp, parseInlineStyleDeclarations } from '@weapp-convertor/compiler-style';
import { getRuntimeTemplate, type RuntimeTemplateId } from '@weapp-convertor/runtime';
import { formatTypeScript } from './format.js';
import { BUILTIN_COMPONENT_RULES, UNSUPPORTED_BUILTIN_TAGS } from './registry.js';
import { buildFormattedViewSourceMap } from './sourcemap.js';
import type { StyleBucketInput } from './styles-codegen.js';
import { toExternalClassPropName } from './types-codegen.js';

type GenerateFn = typeof _generate;
const generate: GenerateFn =
  typeof _generate === 'function'
    ? _generate
    : (_generate as unknown as { default: GenerateFn }).default;

const IMAGE_MODE_MAP: Record<string, string> = {
  scaleToFill: 'stretch',
  aspectFit: 'contain',
  aspectFill: 'cover',
  center: 'center',
};

const JS_GLOBALS = new Set([
  'Math',
  'JSON',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'undefined',
  'NaN',
  'Infinity',
]);

function rewriteExpressionAst(
  node: t.Node,
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
  dataVarName = 'data',
): t.Node {
  if (t.isIdentifier(node)) {
    if (boundLocals.has(node.name) || wxsModules.has(node.name) || JS_GLOBALS.has(node.name)) {
      return t.identifier(node.name);
    }
    return t.memberExpression(t.identifier(dataVarName), t.identifier(node.name));
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isTemplateElement(node)
  ) {
    return t.cloneNode(node, true);
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const obj = rewriteExpressionAst(
      node.object,
      boundLocals,
      wxsModules,
      dataVarName,
    ) as t.Expression;
    const prop = node.computed
      ? (rewriteExpressionAst(node.property, boundLocals, wxsModules, dataVarName) as t.Expression)
      : t.cloneNode(node.property, true);
    if (t.isOptionalMemberExpression(node)) {
      return t.optionalMemberExpression(obj, prop, node.computed, node.optional);
    }
    // WXML automatically short-circuits missing intermediate objects (`a.b.c` -> `data.a?.b?.c`),
    // while keeping guaranteed root namespaces (WXS modules & JS globals) non-optional.
    const isRootNamespace =
      t.isIdentifier(node.object) &&
      (wxsModules.has(node.object.name) || JS_GLOBALS.has(node.object.name));
    if (!isRootNamespace) {
      return t.optionalMemberExpression(obj, prop, node.computed, true);
    }
    return t.memberExpression(obj, prop, node.computed);
  }

  if (t.isArrayExpression(node)) {
    return t.arrayExpression(
      node.elements.map((el) =>
        el
          ? (rewriteExpressionAst(el, boundLocals, wxsModules, dataVarName) as
              t.Expression | t.SpreadElement)
          : null,
      ),
    );
  }

  if (t.isObjectExpression(node)) {
    return t.objectExpression(
      node.properties.map((prop) => {
        if (t.isObjectProperty(prop)) {
          const key = prop.computed
            ? (rewriteExpressionAst(prop.key, boundLocals, wxsModules, dataVarName) as t.Expression)
            : t.cloneNode(prop.key, true);
          const value = rewriteExpressionAst(
            prop.value,
            boundLocals,
            wxsModules,
            dataVarName,
          ) as t.Expression;
          return t.objectProperty(key, value, prop.computed, false);
        }
        if (t.isSpreadElement(prop)) {
          return t.spreadElement(
            rewriteExpressionAst(
              prop.argument,
              boundLocals,
              wxsModules,
              dataVarName,
            ) as t.Expression,
          );
        }
        return t.cloneNode(prop, true);
      }),
    );
  }

  if (t.isSpreadElement(node)) {
    return t.spreadElement(
      rewriteExpressionAst(node.argument, boundLocals, wxsModules, dataVarName) as t.Expression,
    );
  }

  if (t.isUnaryExpression(node)) {
    return t.unaryExpression(
      node.operator,
      rewriteExpressionAst(node.argument, boundLocals, wxsModules, dataVarName) as t.Expression,
      node.prefix,
    );
  }

  if (t.isBinaryExpression(node)) {
    return t.binaryExpression(
      node.operator,
      rewriteExpressionAst(node.left, boundLocals, wxsModules, dataVarName) as t.Expression,
      rewriteExpressionAst(node.right, boundLocals, wxsModules, dataVarName) as t.Expression,
    );
  }

  if (t.isLogicalExpression(node)) {
    return t.logicalExpression(
      node.operator,
      rewriteExpressionAst(node.left, boundLocals, wxsModules, dataVarName) as t.Expression,
      rewriteExpressionAst(node.right, boundLocals, wxsModules, dataVarName) as t.Expression,
    );
  }

  if (t.isConditionalExpression(node)) {
    return t.conditionalExpression(
      rewriteExpressionAst(node.test, boundLocals, wxsModules, dataVarName) as t.Expression,
      rewriteExpressionAst(node.consequent, boundLocals, wxsModules, dataVarName) as t.Expression,
      rewriteExpressionAst(node.alternate, boundLocals, wxsModules, dataVarName) as t.Expression,
    );
  }

  if (t.isTemplateLiteral(node)) {
    return t.templateLiteral(
      node.quasis.map((q) => t.cloneNode(q, true)),
      node.expressions.map(
        (e) => rewriteExpressionAst(e, boundLocals, wxsModules, dataVarName) as t.Expression,
      ),
    );
  }

  if (t.isParenthesizedExpression(node)) {
    return t.parenthesizedExpression(
      rewriteExpressionAst(node.expression, boundLocals, wxsModules, dataVarName) as t.Expression,
    );
  }

  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    const callee = rewriteExpressionAst(
      node.callee,
      boundLocals,
      wxsModules,
      dataVarName,
    ) as t.Expression;
    const args = node.arguments.map(
      (a) => rewriteExpressionAst(a, boundLocals, wxsModules, dataVarName) as t.Expression,
    );
    if (t.isOptionalMemberExpression(callee) || t.isOptionalCallExpression(callee)) {
      return t.optionalCallExpression(
        callee,
        args,
        t.isOptionalCallExpression(node) ? node.optional : false,
      );
    }
    return t.callExpression(callee, args);
  }

  return t.cloneNode(node, true);
}

function exprToTsAst(
  expr: Expr,
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
): t.Expression {
  return rewriteExpressionAst(expr.ast, boundLocals, wxsModules) as t.Expression;
}

function attrValueToTsExpr(
  attr: AttributeIR,
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
): t.Expression {
  if (attr.value.kind === 'literal') {
    return typeof attr.value.value === 'boolean'
      ? t.booleanLiteral(attr.value.value)
      : t.stringLiteral(attr.value.value);
  }
  if (attr.value.kind === 'expression') {
    return exprToTsAst(attr.value.value, boundLocals, wxsModules);
  }
  // Interpolated -> template literal
  const quasis: t.TemplateElement[] = [];
  const expressions: t.Expression[] = [];
  let pendingRaw = '';
  for (const part of attr.value.parts) {
    if (part.kind === 'literal') {
      pendingRaw += part.value;
    } else {
      quasis.push(
        t.templateElement({ raw: escapeTemplateRaw(pendingRaw), cooked: pendingRaw }, false),
      );
      pendingRaw = '';
      expressions.push(exprToTsAst(part.value, boundLocals, wxsModules));
    }
  }
  quasis.push(t.templateElement({ raw: escapeTemplateRaw(pendingRaw), cooked: pendingRaw }, true));
  return t.templateLiteral(quasis, expressions);
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function escapeTemplateRaw(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/**
 * Text interpolations that may skip the WXML text helper: loop indexes and string or number data
 * fields (and their members) that no local shadows. Loop items are unknown; booleans and objects
 * would render differently in React than in WXML.
 */
function isSimpleKnownPrimitiveExpr(
  expr: Expr,
  primitiveFields: ReadonlySet<string>,
  boundLocals: ReadonlySet<string>,
  numericLocals: ReadonlySet<string>,
): boolean {
  if (t.isIdentifier(expr.ast)) {
    const name = expr.ast.name;
    if (numericLocals.has(name)) return true;
    return !boundLocals.has(name) && primitiveFields.has(name);
  }
  if (t.isMemberExpression(expr.ast) && t.isIdentifier(expr.ast.object)) {
    const name = expr.ast.object.name;
    return !boundLocals.has(name) && primitiveFields.has(name);
  }
  return false;
}

function buildKeyExpr(key: KeyIR, itemVar: string, indexVar: string): t.Expression {
  if (key.kind === 'self') return t.identifier(itemVar);
  if (key.kind === 'index') return t.identifier(indexVar);
  return t.memberExpression(t.identifier(itemVar), t.identifier(key.name));
}

function parseDatasetKey(rawAttrName: string): string {
  const raw = rawAttrName.startsWith('data:')
    ? rawAttrName.slice('data:'.length)
    : rawAttrName.slice('data-'.length);
  // Matches WeChat MiniProgram dataset rule (and refs/taro taroize/src/wxml.ts):
  // hyphenated `data-user-id` -> camelCase `userId`; unhyphenated `data-userId` -> lowercase `userid`
  if (!raw.includes('-')) {
    return raw.toLowerCase();
  }
  return raw.toLowerCase().replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function inlineStyleDeclToAst(
  decl: StyleDeclarationIR,
  ctx: CompilationContext,
): t.ObjectProperty | null {
  if (decl.property.startsWith('__')) return null;
  let valExpr: t.Expression | null = null;
  if (decl.value.kind === 'number') {
    if (decl.value.unit === 'rpx') {
      const fixedW = ctx.options.fixedWidth ?? ctx.options.designWidth;
      valExpr =
        ctx.options.rpxMode === 'fixed'
          ? t.numericLiteral(
              Number(((decl.value.value * fixedW) / ctx.options.designWidth).toFixed(2)),
            )
          : t.binaryExpression(
              '/',
              t.binaryExpression(
                '*',
                t.numericLiteral(decl.value.value),
                t.identifier('layoutWidth'),
              ),
              t.numericLiteral(ctx.options.designWidth),
            );
    } else {
      valExpr = t.numericLiteral(decl.value.value);
    }
  } else if (decl.value.kind === 'length') {
    const { px, rpx, vw, vh } = decl.value;
    if (vh) {
      ctx.addDiagnostic({
        span: decl.span,
        feature: 'style.inline',
        code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
        severity: 'error',
        blocking: true,
        message: 'Move viewport height calculations to the stylesheet',
      });
      return null;
    }
    const width = t.identifier('layoutWidth');
    valExpr = t.binaryExpression(
      '+',
      t.numericLiteral(px),
      t.binaryExpression('*', width, t.numericLiteral(rpx / ctx.options.designWidth + vw / 100)),
    );
  } else if (decl.value.kind === 'unsupported' && decl.property === 'transform') {
    try {
      const parsed = JSON.parse(decl.value.raw) as unknown;
      if (Array.isArray(parsed)) {
        const items: t.Expression[] = [];
        const fixedW = ctx.options.fixedWidth ?? ctx.options.designWidth;
        for (const rawItem of parsed) {
          if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
          const entries = Object.entries(rawItem as Record<string, unknown>);
          if (entries.some(([k]) => k.startsWith('__weappTranslatePct'))) continue;
          const objProps: t.ObjectProperty[] = [];
          for (const [k, v] of entries) {
            if (
              v &&
              typeof v === 'object' &&
              !Array.isArray(v) &&
              '__weappRpx' in v &&
              typeof (v as { __weappRpx?: unknown }).__weappRpx === 'number'
            ) {
              const rpxVal = (v as { __weappRpx: number }).__weappRpx;
              const numExpr =
                ctx.options.rpxMode === 'fixed'
                  ? t.numericLiteral(
                      Number(((rpxVal * fixedW) / ctx.options.designWidth).toFixed(2)),
                    )
                  : t.binaryExpression(
                      '/',
                      t.binaryExpression('*', t.numericLiteral(rpxVal), t.identifier('layoutWidth')),
                      t.numericLiteral(ctx.options.designWidth),
                    );
              objProps.push(t.objectProperty(t.identifier(k), numExpr));
            } else {
              objProps.push(t.objectProperty(t.identifier(k), t.valueToNode(v)));
            }
          }
          if (objProps.length > 0) items.push(t.objectExpression(objProps));
        }
        if (items.length === 0) return null;
        valExpr = t.arrayExpression(items);
      }
    } catch {
      return null;
    }
  } else if (decl.value.kind === 'percent') {
    valExpr = t.stringLiteral(`${decl.value.value}%`);
  } else if (decl.value.kind === 'string') {
    valExpr = t.stringLiteral(decl.value.value);
  }
  if (!valExpr) return null;
  return t.objectProperty(t.identifier(decl.property), valExpr);
}

function dragBinding(node: Extract<UiNode, { kind: 'element' }>, component: ComponentIR) {
  const event = node.events.find((e) => e.name === 'touchmove' && e.mode === 'bind' && !e.capture);
  const method = component.script?.methods.find((m) => m.name === event?.handler);
  const style = node.attrs.find((a) => a.name === 'style')?.value;
  if (
    !method ||
    method.async ||
    method.body.length !== 1 ||
    method.params.length !== 1 ||
    style?.kind !== 'interpolated' ||
    style.parts.length !== 5
  )
    return;
  const [start, x, middle, y, end] = style.parts;
  if (
    start?.kind !== 'literal' ||
    !/^transform:\s*translate\($/.test(start.value) ||
    middle?.kind !== 'literal' ||
    !/^px,\s*$/.test(middle.value) ||
    end?.kind !== 'literal' ||
    !/^px\);?$/.test(end.value)
  )
    return;
  if (
    x?.kind !== 'expression' ||
    y?.kind !== 'expression' ||
    !t.isIdentifier(x.value.ast) ||
    !t.isIdentifier(y.value.ast)
  )
    return;
  const [param] = method.paramNames;
  const expected = `this.setData({${x.value.ast.name}:${param}.touches[0].clientX,${y.value.ast.name}:${param}.touches[0].clientY});`;
  if (generate(method.body[0]!, { compact: true, comments: false }).code !== expected) return;
  return { positionX: x.value, positionY: y.value };
}

export interface ViewCodegenOptions {
  component: ComponentIR;
  nodeStyleKeys: ReadonlyMap<string, string[]>;
  nodeTextStyleKeys?: ReadonlyMap<string, string[]>;
  styleBuckets: ReadonlyMap<string, StyleBucketInput>;
  pageStyleBucket?: StyleBucketInput;
  hostStyleBucket?: StyleBucketInput;
  templatesMap?: ReadonlyMap<string, UiNode[]>;
  customComponentRules?: ReadonlyMap<string, ComponentRule>;
  pluginComponentRules?: ReadonlyMap<string, ComponentRule>;
  ctx: CompilationContext;
  runtimeRelDir: string;
  wxsImports: ReadonlyMap<string, string>;
  outDir: string;
}

export interface ViewCodegenResult {
  code: string;
  sourceMap?: string;
  usedRuntimeHelpers: Set<RuntimeTemplateId>;
  usedAssets: Set<string>;
  usedComponentDependencies: Record<string, string>;
}

export async function generateViewFile(opts: ViewCodegenOptions): Promise<ViewCodegenResult> {
  const {
    component,
    ctx,
    nodeStyleKeys,
    nodeTextStyleKeys,
    styleBuckets,
    pageStyleBucket,
    hostStyleBucket,
  } = opts;
  const pascal = toPascalCase(component.name);
  const spanMap = new WeakMap<t.Node, SourceSpan>();
  const trackSpan = <N extends t.Node>(astNode: N, span: SourceSpan): N => {
    spanMap.set(astNode, span);
    return astNode;
  };
  const wxsModules = new Set(component.wxsModules.map((w) => w.moduleName));
  const usedRnImports = new Set<string>();
  const usedReactImports = new Set<string>();
  const usedRuntimeWxmlHelpers = new Set<string>();
  // The native strategy inlines helpers whose result is identical for every valid input.
  const native = ctx.options.strategy === 'native';
  /** WXML text interpolation: '' for null or undefined, String() otherwise. */
  const wxmlText = (expr: t.Expression): t.Expression => {
    if (native) {
      // TypeScript rejects `??` whose left side is syntactically never or always nullish.
      const nullish = syntacticNullishness(expr);
      if (nullish === 'always') return t.stringLiteral('');
      return t.callExpression(t.identifier('String'), [
        nullish === 'never' ? expr : t.logicalExpression('??', expr, t.stringLiteral('')),
      ]);
    }
    usedRuntimeWxmlHelpers.add('toWxmlText');
    return t.callExpression(t.identifier('toWxmlText'), [expr]);
  };
  /** wx:for over a list. Native relies on the typed data contract instead of a runtime check. */
  const arraySource = (expr: t.Expression, label: string): t.Expression => {
    if (native) {
      const nullish = syntacticNullishness(expr);
      if (nullish === 'always') return t.arrayExpression([]);
      return nullish === 'never' ? expr : t.logicalExpression('??', expr, t.arrayExpression([]));
    }
    usedRuntimeWxmlHelpers.add('assertArray');
    return t.callExpression(t.identifier('assertArray'), [expr, t.stringLiteral(label)]);
  };
  const usedRuntimeModuleImports = new Map<RuntimeTemplateId, Set<string>>();
  const usedPackageNamedImports = new Map<string, Set<string>>();
  const usedCustomImports = new Map<string, string>();
  const usedAssets = new Set<string>();
  const usedComponentDependencies: Record<string, string> = {};
  const externalClassSet = new Set(component.config.externalClasses);

  const primitiveFields = new Set<string>();
  for (const d of component.contract.dataFields) {
    if (d.type === 'string' || d.type === 'number') primitiveFields.add(d.name);
  }
  for (const p of component.contract.props) {
    if (p.type === 'string' || p.type === 'number') primitiveFields.add(p.name);
  }

  const handlerParamCount = new Map<string, number>();
  for (const m of component.script?.methods ?? []) {
    handlerParamCount.set(m.name, m.paramNames.length);
  }

  const expandingTemplates = new Set<string>();
  const templateBodies = new Map<string, { name: string; body: t.Expression }>();
  /** Loop index names known to be numbers, per scope (keyed by that scope's bound locals). */
  const numericLocals = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();
  let templateIndex = 0;
  let dynamicRegistry = false;
  const hasSlots = component.contract.slots.length > 0;

  function renderSegmentsToJsxChildren(
    parts: readonly Segment[],
    boundLocals: ReadonlySet<string>,
  ): Array<t.JSXText | t.JSXExpressionContainer> {
    const children: Array<t.JSXText | t.JSXExpressionContainer> = [];
    for (const part of parts) {
      if (part.kind === 'literal') {
        children.push(
          /[<>{}&\n]/.test(part.value)
            ? t.jsxExpressionContainer(t.stringLiteral(part.value))
            : t.jsxText(part.value),
        );
      } else {
        const tsExpr = exprToTsAst(part.value, boundLocals, wxsModules);
        if (
          isSimpleKnownPrimitiveExpr(
            part.value,
            primitiveFields,
            boundLocals,
            numericLocals.get(boundLocals) ?? EMPTY_SET,
          )
        ) {
          children.push(t.jsxExpressionContainer(tsExpr));
        } else {
          children.push(t.jsxExpressionContainer(wxmlText(tsExpr)));
        }
      }
    }
    return children;
  }

  function convertNodesToJsxList(
    nodes: readonly UiNode[],
    boundLocals: ReadonlySet<string>,
    insideTextContext: boolean,
  ): t.JSXElement['children'] {
    const out: t.JSXElement['children'] = [];
    for (const node of nodes) {
      const converted = convertSingleNode(node, boundLocals, insideTextContext);
      for (const item of converted) {
        out.push(item);
      }
    }
    return out;
  }

  function wrapSingleOrFragment(
    items: t.JSXElement['children'],
    keyExpr?: t.Expression,
  ): t.Expression {
    if (items.length === 0) {
      return t.nullLiteral();
    }
    const elements = items.filter(
      (item): item is t.JSXElement | t.JSXFragment => t.isJSXElement(item) || t.isJSXFragment(item),
    );
    if (elements.length === 1 && items.length === 1 && !keyExpr) {
      return elements[0]!;
    }
    if (elements.length === 1 && items.length === 1 && keyExpr && t.isJSXElement(elements[0])) {
      const el = elements[0];
      el.openingElement.attributes.unshift(
        t.jsxAttribute(t.jsxIdentifier('key'), t.jsxExpressionContainer(keyExpr)),
      );
      return el;
    }
    if (keyExpr) {
      usedReactImports.add('Fragment');
      return t.jsxElement(
        t.jsxOpeningElement(
          t.jsxIdentifier('Fragment'),
          [t.jsxAttribute(t.jsxIdentifier('key'), t.jsxExpressionContainer(keyExpr))],
          false,
        ),
        t.jsxClosingElement(t.jsxIdentifier('Fragment')),
        items,
      );
    }
    return t.jsxFragment(t.jsxOpeningFragment(), t.jsxClosingFragment(), items);
  }

  function wrapWithLetBindings(
    letBindings: { name: string; value: Expr }[] | undefined,
    outerLocals: ReadonlySet<string>,
    renderWithLocals: (innerLocals: ReadonlySet<string>) => t.JSXElement['children'],
  ): t.JSXElement['children'] {
    if (!letBindings || letBindings.length === 0) {
      return renderWithLocals(outerLocals);
    }
    const innerLocals = new Set(outerLocals);
    const declarators: t.VariableDeclarator[] = [];
    for (const lb of letBindings) {
      const valExpr = exprToTsAst(lb.value, outerLocals, wxsModules);
      innerLocals.add(lb.name);
      declarators.push(t.variableDeclarator(t.identifier(lb.name), valExpr));
    }
    const bodyNodes = renderWithLocals(innerLocals);
    const wrapped = wrapSingleOrFragment(bodyNodes);
    const iife = t.callExpression(
      t.arrowFunctionExpression(
        [],
        t.blockStatement([t.variableDeclaration('const', declarators), t.returnStatement(wrapped)]),
      ),
      [],
    );
    return [t.jsxExpressionContainer(iife)];
  }

  function convertForNode(
    node: Extract<UiNode, { kind: 'for' }>,
    boundLocals: ReadonlySet<string>,
    insideTextContext: boolean,
    wrapBody?: (bodyItems: t.JSXElement['children'], keyExpr: t.Expression) => t.Expression,
  ): t.JSXElement['children'] {
    const nextLocals = new Set(boundLocals);
    nextLocals.add(node.item);
    nextLocals.add(node.index);
    const indexes = new Set(numericLocals.get(boundLocals));
    indexes.delete(node.item);
    if (node.index !== node.item) indexes.add(node.index);
    numericLocals.set(nextLocals, indexes);
    const srcExpr = exprToTsAst(node.source, boundLocals, wxsModules);
    const isNonArrayLiteral =
      t.isNumericLiteral(node.source.ast) ||
      t.isObjectExpression(node.source.ast) ||
      t.isStringLiteral(node.source.ast);
    const rootHintName = t.isIdentifier(node.source.ast) ? node.source.ast.name : null;
    const rootHintType = rootHintName
      ? (component.contract.dataFields.find((f) => f.name === rootHintName)?.type ??
        component.contract.props.find((p) => p.name === rootHintName)?.type)
      : undefined;
    const useEntriesHelper =
      isNonArrayLiteral ||
      rootHintType === 'number' ||
      rootHintType === 'string' ||
      rootHintType === 'object' ||
      (rootHintType !== undefined &&
        (rootHintType.startsWith('Record<') ||
          (rootHintType.trim().startsWith('{') && !rootHintType.trim().endsWith('[]'))));

    const bodyItems = convertNodesToJsxList(node.body, nextLocals, insideTextContext);
    const keyExpr = buildKeyExpr(node.key, node.item, node.index);

    const itemParam = t.identifier(node.item);
    const indexParam = t.identifier(node.index);
    if (useEntriesHelper) {
      usedRuntimeWxmlHelpers.add('toWxmlEntries');
      const entriesCall = t.callExpression(t.identifier('toWxmlEntries'), [srcExpr]);
      const safeEntriesKey =
        node.key.kind === 'index' ? keyExpr : t.callExpression(t.identifier('String'), [keyExpr]);
      const entriesBodyExpr = wrapBody
        ? wrapBody(bodyItems, safeEntriesKey)
        : wrapSingleOrFragment(bodyItems, safeEntriesKey);
      const mapCb = t.arrowFunctionExpression(
        [t.arrayPattern([itemParam, indexParam])],
        entriesBodyExpr,
      );
      const mapCall = t.callExpression(t.memberExpression(entriesCall, t.identifier('map')), [
        mapCb,
      ]);
      return [trackSpan(t.jsxExpressionContainer(mapCall), node.span)];
    }
    const bodyExpr = wrapBody
      ? wrapBody(bodyItems, keyExpr)
      : wrapSingleOrFragment(bodyItems, keyExpr);
    const guardedSrc = arraySource(srcExpr, node.source.raw);
    const mapCb = t.arrowFunctionExpression([itemParam, indexParam], bodyExpr);
    const mapCall = t.callExpression(t.memberExpression(guardedSrc, t.identifier('map')), [mapCb]);
    return [trackSpan(t.jsxExpressionContainer(mapCall), node.span)];
  }

  function wrapGridCell(
    cellChildren: t.JSXElement['children'],
    cellStyleKey: string,
    keyExpr?: t.Expression,
  ): t.JSXElement {
    usedRnImports.add('View');
    const attrs: t.JSXAttribute[] = [];
    if (keyExpr) {
      attrs.push(t.jsxAttribute(t.jsxIdentifier('key'), t.jsxExpressionContainer(keyExpr)));
    }
    attrs.push(
      t.jsxAttribute(
        t.jsxIdentifier('style'),
        t.jsxExpressionContainer(
          t.memberExpression(t.identifier('styles'), t.identifier(cellStyleKey)),
        ),
      ),
    );
    return t.jsxElement(
      t.jsxOpeningElement(t.jsxIdentifier('View'), attrs, false),
      t.jsxClosingElement(t.jsxIdentifier('View')),
      cellChildren,
    );
  }

  function renderGridChildren(
    nodes: readonly UiNode[],
    boundLocals: ReadonlySet<string>,
    insideTextContext: boolean,
    cellStyleKey: string,
  ): t.JSXElement['children'] {
    const out: t.JSXElement['children'] = [];
    for (const child of nodes) {
      if (child.kind === 'fragment') {
        const inner = wrapWithLetBindings(child.letBindings, boundLocals, (innerLocals) =>
          renderGridChildren(child.children, innerLocals, insideTextContext, cellStyleKey),
        );
        out.push(...inner);
        continue;
      }
      if (child.kind === 'if') {
        let currentExpr: t.Expression = t.nullLiteral();
        for (let i = child.branches.length - 1; i >= 0; i--) {
          const branch = child.branches[i]!;
          const branchItems = renderGridChildren(
            branch.body,
            boundLocals,
            insideTextContext,
            cellStyleKey,
          );
          const branchExpr = wrapSingleOrFragment(branchItems);
          if (branch.test === null) {
            currentExpr = branchExpr;
          } else {
            const testExpr = exprToTsAst(branch.test, boundLocals, wxsModules);
            currentExpr = t.conditionalExpression(testExpr, branchExpr, currentExpr);
          }
        }
        out.push(trackSpan(t.jsxExpressionContainer(currentExpr), child.span));
        continue;
      }
      if (child.kind === 'for') {
        out.push(
          ...convertForNode(child, boundLocals, insideTextContext, (bodyItems, keyExpr) =>
            wrapGridCell(bodyItems, cellStyleKey, keyExpr),
          ),
        );
        continue;
      }
      const rendered = convertSingleNode(child, boundLocals, insideTextContext);
      for (const item of rendered) {
        if (t.isJSXText(item) && !item.value.trim()) continue;
        out.push(wrapGridCell([item], cellStyleKey));
      }
    }
    return out;
  }

  function convertSingleNode(
    node: UiNode,
    boundLocals: ReadonlySet<string>,
    insideTextContext: boolean,
  ): t.JSXElement['children'] {
    switch (node.kind) {
      case 'text': {
        const segChildren = renderSegmentsToJsxChildren(node.parts, boundLocals);
        if (insideTextContext) {
          return segChildren;
        }
        usedRnImports.add('Text');
        const inheritedKeys = nodeTextStyleKeys?.get(node.id) ?? [];
        const textAttrs: t.JSXAttribute[] = [];
        if (inheritedKeys.length === 1) {
          textAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('style'),
              t.jsxExpressionContainer(
                t.memberExpression(t.identifier('styles'), t.identifier(inheritedKeys[0]!)),
              ),
            ),
          );
          const clamp = styleBuckets.get(inheritedKeys[0]!)?.textClamp;
          if (clamp) {
            textAttrs.push(
              t.jsxAttribute(
                t.jsxIdentifier('numberOfLines'),
                t.jsxExpressionContainer(t.numericLiteral(clamp.numberOfLines)),
              ),
            );
            if (clamp.ellipsizeMode) {
              textAttrs.push(
                t.jsxAttribute(
                  t.jsxIdentifier('ellipsizeMode'),
                  t.stringLiteral(clamp.ellipsizeMode),
                ),
              );
            }
          }
        }
        return [
          trackSpan(
            t.jsxElement(
              t.jsxOpeningElement(t.jsxIdentifier('Text'), textAttrs, false),
              t.jsxClosingElement(t.jsxIdentifier('Text')),
              segChildren,
            ),
            node.span,
          ),
        ];
      }

      case 'fragment': {
        return wrapWithLetBindings(node.letBindings, boundLocals, (innerLocals) => {
          const inner = convertNodesToJsxList(node.children, innerLocals, insideTextContext);
          return [t.jsxFragment(t.jsxOpeningFragment(), t.jsxClosingFragment(), inner)];
        });
      }

      case 'if': {
        let currentExpr: t.Expression = t.nullLiteral();
        for (let i = node.branches.length - 1; i >= 0; i--) {
          const branch = node.branches[i]!;
          const branchItems = convertNodesToJsxList(branch.body, boundLocals, insideTextContext);
          const branchExpr = wrapSingleOrFragment(branchItems);
          if (branch.test === null) {
            currentExpr = branchExpr;
          } else {
            const testExpr = exprToTsAst(branch.test, boundLocals, wxsModules);
            currentExpr = t.conditionalExpression(testExpr, branchExpr, currentExpr);
          }
        }
        return [trackSpan(t.jsxExpressionContainer(currentExpr), node.span)];
      }

      case 'for': {
        return convertForNode(node, boundLocals, insideTextContext);
      }

      case 'slot': {
        if (!node.name) {
          return [trackSpan(t.jsxExpressionContainer(t.identifier('children')), node.span)];
        }
        return [
          trackSpan(
            t.jsxExpressionContainer(
              t.optionalMemberExpression(
                t.identifier('slots'),
                t.stringLiteral(node.name),
                true,
                true,
              ),
            ),
            node.span,
          ),
        ];
      }

      case 'template-call': {
        const definitions = opts.templatesMap ?? new Map<string, UiNode[]>();
        const candidates = node.selector ? [...definitions.keys()] : [node.name];
        const selected: string[] = [];
        for (const key of candidates) {
          if (expandingTemplates.has(key)) {
            if (node.selector) continue;
            ctx.addDiagnostic({
              code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
              severity: 'error',
              blocking: true,
              message: 'Recursive template call: ' + key,
              span: node.span,
              feature: 'template.call',
            });
            return [];
          }
          const nodes = definitions.get(key);
          if (!nodes) continue;
          if (!templateBodies.has(key)) {
            expandingTemplates.add(key);
            const name = 'Template' + toPascalCase(key) + templateIndex++;
            const body = wrapSingleOrFragment(
              convertNodesToJsxList(nodes, new Set(), insideTextContext),
            );
            templateBodies.set(key, { name, body });
            expandingTemplates.delete(key);
          }
          selected.push(templateBodies.get(key)!.name);
        }
        if (!selected.length || (node.selector && expandingTemplates.size)) {
          ctx.addDiagnostic({
            code: 'MP5001',
            severity: 'error',
            blocking: true,
            message: 'Missing or recursive dynamic template ' + node.name,
            span: node.span,
            feature: 'template.call',
          });
          return [];
        }
        const props = [
          'handlers',
          'styles',
          'layoutWidth',
          ...(externalClassSet.size ? ['externalStyles'] : []),
          ...(hasSlots ? ['children'] : []),
          ...(component.contract.slots.some((s) => s !== 'default') ? ['slots'] : []),
        ];
        const attrs = props.map((name) =>
          t.jsxAttribute(t.jsxIdentifier(name), t.jsxExpressionContainer(t.identifier(name))),
        );
        attrs.push(
          t.jsxAttribute(
            t.jsxIdentifier('data'),
            t.jsxExpressionContainer(
              node.data ? exprToTsAst(node.data, boundLocals, wxsModules) : t.identifier('data'),
            ),
          ),
        );
        const element = (name: string) =>
          t.jsxElement(t.jsxOpeningElement(t.jsxIdentifier(name), attrs, true), null, []);
        if (!node.selector) return [element(selected[0]!)];
        dynamicRegistry = true;
        const lookup = t.callExpression(t.identifier('lookupTemplate'), [
          exprToTsAst(node.selector, boundLocals, wxsModules),
        ]);
        const selectedParam = t.identifier('SelectedTemplate');
        selectedParam.typeAnnotation = t.tsTypeAnnotation(t.tsAnyKeyword());
        const render = t.arrowFunctionExpression(
          [selectedParam],
          t.conditionalExpression(
            t.identifier('SelectedTemplate'),
            element('SelectedTemplate'),
            t.nullLiteral(),
          ),
        );
        return [t.jsxExpressionContainer(t.callExpression(render, [lookup]))];
      }

      case 'template-def':
      case 'include':
      case 'import':
      case 'wxs': {
        return [];
      }

      case 'unsupported': {
        usedRnImports.add('View');
        return [
          trackSpan(
            t.jsxElement(
              t.jsxOpeningElement(
                t.jsxIdentifier('View'),
                [
                  t.jsxAttribute(
                    t.jsxIdentifier('accessibilityLabel'),
                    t.stringLiteral(`Unsupported: ${node.feature}`),
                  ),
                ],
                true,
              ),
              null,
              [],
            ),
            node.span,
          ),
        ];
      }

      case 'element': {
        return wrapWithLetBindings(node.letBindings, boundLocals, (innerLocals) => [
          trackSpan(convertElementNode(node, innerLocals, insideTextContext), node.span),
        ]);
      }
    }
  }

  function convertElementNode(
    node: Extract<UiNode, { kind: 'element' }>,
    boundLocals: ReadonlySet<string>,
    _parentTextContext: boolean,
  ): t.JSXElement {
    const tagLower = node.tag.toLowerCase();

    // Check custom component from usingComponents
    const customTarget =
      component.config.usingComponents[node.tag] ?? component.config.usingComponents[tagLower];
    const fallback = component.config.componentFallbacks?.[node.tag];
    let rule: ComponentRule | undefined =
      opts.pluginComponentRules?.get(node.tag) ??
      opts.customComponentRules?.get(node.tag) ??
      (fallback ? BUILTIN_COMPONENT_RULES[fallback] : undefined) ??
      (Object.hasOwn(BUILTIN_COMPONENT_RULES, tagLower)
        ? BUILTIN_COMPONENT_RULES[tagLower]
        : undefined);

    if (customTarget && !rule) {
      const compName =
        fallback === '__custom__' ? toPascalCase(node.tag) : toPascalCase(customTarget);
      const targetDir =
        fallback === '__custom__'
          ? 'src/custom/components/' + compName
          : `src/generated/components/${compName}`;
      const rel = relativePosix(opts.outDir, targetDir);
      const importPath = rel.startsWith('.') ? rel : `./${rel}`;
      usedCustomImports.set(compName, importPath);
      rule = {
        tag: node.tag,
        rnComponent: compName,
        importFrom: importPath,
      };
    }

    if (!rule) {
      const isKnownUnsupported = UNSUPPORTED_BUILTIN_TAGS.has(tagLower);
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNKNOWN_COMPONENT,
        severity: 'error',
        message: isKnownUnsupported
          ? `Built-in WeChat component "<${node.tag}>" is not supported without a plugin rule`
          : `Unknown WXML tag "<${node.tag}>"`,
        span: node.span,
        suggestion: `Register a custom ComponentRule plugin for "${node.tag}" or migrate manually`,
        feature: `component.${node.tag}`,
        blocking: true,
      });
      usedRnImports.add('View');
      return t.jsxElement(
        t.jsxOpeningElement(
          t.jsxIdentifier('View'),
          [
            t.jsxAttribute(
              t.jsxIdentifier('accessibilityLabel'),
              t.stringLiteral(`Unsupported: <${node.tag}>`),
            ),
          ],
          true,
        ),
        null,
        [],
      );
    }

    // Upgrade built-in container/form elements to runtime wrappers only when advanced features are used.
    let activeRule: ComponentRule = rule;
    if (!customTarget) {
      if (
        tagLower === 'scroll-view' &&
        (node.attrs.some((a) =>
          ['refresher-enabled', 'refresher-triggered', 'lower-threshold'].includes(a.name),
        ) ||
          node.events.some((e) => e.name === 'refresherrefresh' || e.name === 'scrolltolower'))
      ) {
        activeRule = {
          ...activeRule,
          rnComponent: 'WxScrollView',
          importFrom: '__runtime__/components/controls',
          propMap: {
            ...activeRule.propMap,
            'refresher-enabled': 'refresherEnabled',
            'refresher-triggered': 'refresherTriggered',
            'lower-threshold': 'lowerThreshold',
          },
          eventMap: {
            ...activeRule.eventMap,
            refresherrefresh: 'onRefresherRefresh',
            scrolltolower: 'onScrollToLower',
          },
        };
      } else if (
        tagLower === 'swiper' &&
        (node.attrs.some((a) => a.name === 'current') ||
          node.events.some((e) => e.name === 'change'))
      ) {
        const { defaultProps: _omitDefaultProps, ...restRule } = activeRule;
        activeRule = {
          ...restRule,
          rnComponent: 'WxSwiper',
          importFrom: '__runtime__/components/controls',
          propMap: { ...activeRule.propMap, current: 'current' },
          eventMap: { ...activeRule.eventMap, change: 'onChange' },
        };
      } else if (
        (tagLower === 'image' || tagLower === 'cover-image') &&
        node.attrs.some(
          (a) =>
            a.name === 'mode' &&
            (a.value.kind !== 'literal' ||
              a.value.value === 'widthFix' ||
              a.value.value === 'heightFix'),
        )
      ) {
        activeRule = {
          ...activeRule,
          rnComponent: 'WxImage',
          importFrom: '__runtime__/components/controls',
        };
      } else if (
        tagLower === 'form' &&
        node.events.some((e) => e.name === 'submit' || e.name === 'reset')
      ) {
        activeRule = {
          ...activeRule,
          rnComponent: 'WxForm',
          importFrom: '__runtime__/components/controls',
          eventMap: { ...activeRule.eventMap, submit: 'onSubmit', reset: 'onReset' },
        };
      } else if (tagLower === 'button' && node.attrs.some((a) => a.name === 'form-type')) {
        activeRule = {
          ...activeRule,
          rnComponent: 'WxFormButton',
          importFrom: '__runtime__/components/controls',
          propMap: { ...activeRule.propMap, 'form-type': 'formType', loading: 'loading' },
        };
      } else if (
        (tagLower === 'input' || tagLower === 'textarea') &&
        node.attrs.some((a) => a.name === 'name')
      ) {
        activeRule = {
          ...activeRule,
          rnComponent: 'WxFormTextInput',
          importFrom: '__runtime__/components/controls',
          propMap: { ...activeRule.propMap, name: 'fieldName' },
        };
      }
    }
    rule = activeRule;

    const isStubbedBuiltin =
      Boolean(customTarget) &&
      Boolean(fallback || opts.pluginComponentRules?.get(node.tag)) &&
      rule.importFrom === 'react-native';

    // View (or stubbed View) with tap/longpress event upgrades to Pressable
    let rnTag = rule.rnComponent;
    const hasTap = node.events.some((e) => e.name === 'tap' || e.name === 'longpress');
    if (rnTag === 'View' && rule.importFrom === 'react-native' && hasTap) {
      rnTag = 'Pressable';
    }
    if (rule.dependencies) {
      Object.assign(usedComponentDependencies, rule.dependencies);
    }
    if (rule.importFrom === 'react-native') {
      usedRnImports.add(rnTag);
    } else if (rule.importFrom === 'react') {
      usedReactImports.add(rnTag);
    } else if (rule.importFrom?.startsWith('__runtime__/')) {
      const tplId = rule.importFrom.slice('__runtime__/'.length) as RuntimeTemplateId;
      const set = usedRuntimeModuleImports.get(tplId) ?? new Set<string>();
      set.add(rnTag);
      usedRuntimeModuleImports.set(tplId, set);
    } else if (rule.importFrom && !usedCustomImports.has(rnTag)) {
      const set = usedPackageNamedImports.get(rule.importFrom) ?? new Set<string>();
      set.add(rnTag);
      usedPackageNamedImports.set(rule.importFrom, set);
    }

    const jsxAttrs: t.JSXAttribute[] = [];
    const drag =
      rnTag === 'View' &&
      ctx.options.capabilities?.gestures !== false &&
      ctx.options.capabilities?.motion !== false
        ? dragBinding(node, component)
        : undefined;
    if (drag) {
      rnTag = 'DragView';
      usedRuntimeModuleImports.set('components/drag', new Set(['DragView']));
      Object.assign(usedComponentDependencies, getRuntimeTemplate('components/drag').dependencies);
      for (const [name, expr] of Object.entries(drag))
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier(name),
            t.jsxExpressionContainer(exprToTsAst(expr, boundLocals, wxsModules)),
          ),
        );
    }
    const datasetEntries: t.ObjectProperty[] = [];
    const inlineStyleProps: t.ObjectProperty[] = [];
    const dynamicInlineStyleExprs: t.Expression[] = [];
    const textStyleAcceptingTag =
      tagLower === 'text' || tagLower === 'input' || tagLower === 'textarea';
    const conditionalClassStyleExprs: t.Expression[] = [];
    const externalClassExprs: t.Expression[] = [];
    const modelBindings: Array<{
      rnEvent: string;
      path: string;
      paramType: 'string' | 'boolean' | 'unknown';
    }> = [];
    let idExpr: t.Expression | undefined;
    let hiddenExpr: t.Expression | undefined;
    let animation: t.Expression | undefined;
    let dynamicClassAttr: AttributeIR | undefined;
    let buttonLoadingExpr: t.Expression | undefined;

    for (const attr of node.attrs) {
      if (attr.name === 'slot') continue;
      if (attr.name === 'animation') {
        if (
          attr.value.kind === 'expression' &&
          ['View', 'Image', 'Text'].includes(rnTag) &&
          ctx.options.capabilities?.motion !== false
        ) {
          usedRuntimeModuleImports.set('adapters/animation', new Set(['animationStyle']));
          animation = t.callExpression(t.identifier('animationStyle'), [
            attrValueToTsExpr(attr, boundLocals, wxsModules),
          ]);
        } else
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
            severity: 'error',
            feature: 'attr.animation',
            span: attr.span,
            blocking: true,
            message: 'Animation requires a bound animation object on View, Text or Image',
          });
        continue;
      }
      if (tagLower === 'navigator' && attr.name === 'url') {
        if (hasTap) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
            severity: 'warning',
            blocking: false,
            feature: 'navigator.url',
            message: 'Combine the navigator URL with the explicit tap handler manually',
            span: attr.span,
          });
          continue;
        }
        const names = usedRuntimeModuleImports.get('adapters/navigation') ?? new Set<string>();
        names.add('wxNavigateTo');
        usedRuntimeModuleImports.set('adapters/navigation', names);
        const url = attrValueToTsExpr(attr, boundLocals, wxsModules);
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier('onPress'),
            t.jsxExpressionContainer(
              t.arrowFunctionExpression(
                [],
                t.callExpression(t.identifier('wxNavigateTo'), [
                  t.objectExpression([t.objectProperty(t.identifier('url'), url)]),
                ]),
              ),
            ),
          ),
        );
        continue;
      }
      if (attr.name === 'class') {
        if (attr.value.kind !== 'literal') {
          dynamicClassAttr = attr;
        } else {
          for (const cls of String(attr.value.value)
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean)) {
            if (externalClassSet.has(cls)) {
              externalClassExprs.push(
                t.optionalMemberExpression(
                  t.identifier('externalStyles'),
                  t.identifier(toExternalClassPropName(cls)),
                  false,
                  true,
                ),
              );
            }
          }
        }
        continue;
      }
      if (attr.name.startsWith('class:') && attr.name.length > 6) {
        const clsName = attr.name.slice('class:'.length).trim();
        if (clsName && attr.value.kind !== 'literal') {
          const key = sanitizeIdentifier(clsName, 'style');
          if (styleBuckets.has(key)) {
            conditionalClassStyleExprs.push(
              t.conditionalExpression(
                attrValueToTsExpr(attr, boundLocals, wxsModules),
                t.memberExpression(t.identifier('styles'), t.identifier(key)),
                t.identifier('undefined'),
              ),
            );
          }
        }
        continue;
      }
      if (attr.name === 'style') {
        if (drag) continue;
        if (attr.value.kind === 'literal') {
          const decls = parseInlineStyleDeclarations(String(attr.value.value), attr.span, ctx);
          const filtered = textStyleAcceptingTag
            ? decls
            : decls.filter((d) => !isTextOnlyStyleProp(d.property));
          const props = filtered
            .map((d) => inlineStyleDeclToAst(d, ctx))
            .filter((p): p is t.ObjectProperty => p !== null);
          inlineStyleProps.push(...props);
        } else if (native) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
            severity: 'warning',
            message: 'Dynamic inline style attribute requires manual RN style object mapping',
            span: attr.span,
            feature: 'style.inline',
            blocking: false,
          });
        } else {
          usedRuntimeWxmlHelpers.add('parseInlineStyle');
          dynamicInlineStyleExprs.push(
            t.callExpression(t.identifier('parseInlineStyle'), [
              attrValueToTsExpr(attr, boundLocals, wxsModules),
              t.identifier('layoutWidth'),
              t.numericLiteral(ctx.options.designWidth),
              ...(textStyleAcceptingTag ? [t.booleanLiteral(true)] : []),
            ]),
          );
        }
        continue;
      }
      if (attr.name.startsWith('style:') && attr.name.length > 6) {
        const rawProp = attr.name.slice('style:'.length).trim();
        if (rawProp) {
          if (attr.value.kind === 'literal') {
            const decls = parseInlineStyleDeclarations(
              `${rawProp}: ${String(attr.value.value)}`,
              attr.span,
              ctx,
            );
            const filtered = textStyleAcceptingTag
              ? decls
              : decls.filter((d) => !isTextOnlyStyleProp(d.property));
            for (const d of filtered) {
              const propAst = inlineStyleDeclToAst(d, ctx);
              if (propAst) inlineStyleProps.push(propAst);
            }
          } else {
            const camelProp = rawProp.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase());
            if (textStyleAcceptingTag || !isTextOnlyStyleProp(camelProp)) {
              inlineStyleProps.push(
                t.objectProperty(
                  t.identifier(camelProp),
                  attrValueToTsExpr(attr, boundLocals, wxsModules),
                ),
              );
            }
          }
        }
        continue;
      }
      if (attr.name === 'hidden') {
        hiddenExpr = attrValueToTsExpr(attr, boundLocals, wxsModules);
        continue;
      }
      if (attr.name.startsWith('data-') || attr.name.startsWith('data:')) {
        const key = parseDatasetKey(attr.name);
        const keyNode = t.isValidIdentifier(key) ? t.identifier(key) : t.stringLiteral(key);
        datasetEntries.push(
          t.objectProperty(keyNode, attrValueToTsExpr(attr, boundLocals, wxsModules)),
        );
        continue;
      }
      if (attr.name.startsWith('model:') && attr.name.length > 6) {
        const modelProp = attr.name.slice('model:'.length).trim();
        if (attr.value.kind !== 'expression') {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
            severity: 'error',
            message: `Two-way binding "${attr.name}" requires an expression data path`,
            span: attr.span,
            feature: 'attr.model',
            blocking: true,
          });
          continue;
        }
        const rawPath = attr.value.value.raw.trim();
        const rootIdent = rawPath.split(/[.[]/, 1)[0] ?? '';
        if (
          !/^[a-zA-Z_$][a-zA-Z0-9_$.[\]]*$/.test(rawPath) ||
          boundLocals.has(rootIdent) ||
          wxsModules.has(rootIdent)
        ) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
            severity: 'error',
            message: `Two-way binding "${attr.name}" must target an assignable component data path, got "${rawPath}"`,
            span: attr.span,
            feature: 'attr.model',
            blocking: true,
          });
          continue;
        }

        const rnProp =
          customTarget && !isStubbedBuiltin ? modelProp : (rule.propMap?.[modelProp] ?? modelProp);
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier(rnProp),
            t.jsxExpressionContainer(attrValueToTsExpr(attr, boundLocals, wxsModules)),
          ),
        );

        let rnEvent: string | undefined;
        let paramType: 'string' | 'boolean' | 'unknown' = 'unknown';
        if (customTarget && !isStubbedBuiltin) {
          rnEvent = `onUpdate${toPascalCase(modelProp)}`;
        } else if ((tagLower === 'input' || tagLower === 'textarea') && modelProp === 'value') {
          rnEvent = 'onChangeText';
          paramType = 'string';
        } else if (tagLower === 'switch' && modelProp === 'checked') {
          rnEvent = 'onValueChange';
          paramType = 'boolean';
        } else {
          rnEvent = rule.eventMap?.change ?? rule.eventMap?.input;
        }
        if (rnEvent) {
          modelBindings.push({ rnEvent, path: rawPath, paramType });
        }
        continue;
      }
      if (
        attr.name.startsWith('mark:') ||
        attr.name.startsWith('worklet:') ||
        attr.name.startsWith('change:') ||
        attr.name.startsWith('generic:') ||
        attr.name.startsWith('slot:')
      ) {
        const prefix = attr.name.split(':')[0]!;
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
          severity: prefix === 'worklet' ? 'error' : 'warning',
          message: `WXML attribute prefix "${prefix}:" ("${attr.name}") has no automatic React Native equivalent`,
          span: attr.span,
          feature: `attr.${prefix}`,
          blocking: prefix === 'worklet',
        });
        continue;
      }

      if (attr.name === 'id') {
        idExpr = attrValueToTsExpr(attr, boundLocals, wxsModules);
      }

      const boolAttr = (): t.Expression => {
        if (attr.value.kind === 'literal') {
          const value = attr.value.value;
          return t.booleanLiteral(!(value === false || value === 'false' || value === '0'));
        }
        return attrValueToTsExpr(attr, boundLocals, wxsModules);
      };

      if (!customTarget) {
        if (attr.name === 'aria-label' || attr.name === 'aria-labelledby') {
          const value =
            attr.value.kind === 'literal' && typeof attr.value.value === 'string'
              ? t.stringLiteral(attr.value.value)
              : wxmlText(attrValueToTsExpr(attr, boundLocals, wxsModules));
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier(attr.name), t.jsxExpressionContainer(value)),
          );
          continue;
        }
        if (attr.name === 'role') {
          if (attr.value.kind === 'literal' && typeof attr.value.value === 'string') {
            jsxAttrs.push(
              t.jsxAttribute(t.jsxIdentifier('role'), t.stringLiteral(attr.value.value)),
            );
          } else {
            const expr = attrValueToTsExpr(attr, boundLocals, wxsModules);
            jsxAttrs.push(
              t.jsxAttribute(
                t.jsxIdentifier('role'),
                t.jsxExpressionContainer(
                  t.tsAsExpression(expr, t.tsTypeReference(t.identifier('any'))),
                ),
              ),
            );
          }
          continue;
        }
        if (
          attr.name === 'aria-hidden' ||
          attr.name === 'aria-modal' ||
          attr.name === 'aria-busy' ||
          attr.name === 'aria-checked' ||
          attr.name === 'aria-disabled' ||
          attr.name === 'aria-expanded' ||
          attr.name === 'aria-selected'
        ) {
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier(attr.name), t.jsxExpressionContainer(boolAttr())),
          );
          continue;
        }
        if (attr.name === 'aria-pressed') {
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier('aria-checked'), t.jsxExpressionContainer(boolAttr())),
          );
          continue;
        }
        if (attr.name === 'aria-current') {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
            severity: 'warning',
            message: 'aria-current has no direct React Native equivalent and was omitted',
            span: attr.span,
            feature: 'attr.aria-current',
            blocking: false,
          });
          continue;
        }
        if (tagLower === 'scroll-view' && attr.name === 'show-scrollbar') {
          const expr = boolAttr();
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('showsVerticalScrollIndicator'),
              t.jsxExpressionContainer(expr),
            ),
            t.jsxAttribute(
              t.jsxIdentifier('showsHorizontalScrollIndicator'),
              t.jsxExpressionContainer(expr),
            ),
          );
          continue;
        }
        if (tagLower === 'input' && attr.name === 'type') {
          if (attr.value.kind === 'literal') {
            const raw = String(attr.value.value);
            if (raw === 'number' || raw === 'digit') {
              jsxAttrs.push(
                t.jsxAttribute(t.jsxIdentifier('keyboardType'), t.stringLiteral('numeric')),
              );
            } else if (raw !== 'text') {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
                severity: 'warning',
                message: `Input type "${raw}" has no direct React Native mapping`,
                span: attr.span,
                feature: 'attr.input.type',
                blocking: false,
              });
            }
          } else {
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
              severity: 'warning',
              message: 'Dynamic input type has no direct React Native mapping',
              span: attr.span,
              feature: 'attr.input.type',
              blocking: false,
            });
          }
          continue;
        }
      }

      // Special attribute mappings per built-in component
      if ((tagLower === 'image' || tagLower === 'cover-image') && attr.name === 'src') {
        if (attr.value.kind === 'literal') {
          const rawSrc = String(attr.value.value);
          if (/^https?:\/\//i.test(rawSrc)) {
            if (rawSrc.startsWith('http://')) {
              ctx.addDiagnostic({
                code: DiagnosticCodes.DYNAMIC_ASSET,
                severity: 'warning',
                message: `Non-HTTPS image URL "${rawSrc}" may be blocked by iOS ATS / Android cleartext policy`,
                span: attr.span,
                feature: 'asset.http',
                blocking: false,
              });
            }
            jsxAttrs.push(
              t.jsxAttribute(
                t.jsxIdentifier('source'),
                t.jsxExpressionContainer(
                  t.objectExpression([
                    t.objectProperty(t.identifier('uri'), t.stringLiteral(rawSrc)),
                  ]),
                ),
              ),
            );
          } else {
            const resolvedAsset = ctx.resolvePath(attr.span.file, rawSrc, true);
            usedAssets.add(resolvedAsset);
            const mappedRel = relativePosix(opts.outDir, 'src/generated/assets/' + resolvedAsset);
            jsxAttrs.push(
              t.jsxAttribute(
                t.jsxIdentifier('source'),
                t.jsxExpressionContainer(
                  t.callExpression(t.identifier('require'), [t.stringLiteral(mappedRel)]),
                ),
              ),
            );
          }
        } else {
          ctx.addDiagnostic({
            code: DiagnosticCodes.DYNAMIC_ASSET,
            severity: 'warning',
            message:
              'Dynamic <image src> mapped to remote { uri }; dynamic local assets require an explicit asset map',
            span: attr.span,
            feature: 'asset.dynamic',
            blocking: false,
          });
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('source'),
              t.jsxExpressionContainer(
                t.objectExpression([
                  t.objectProperty(
                    t.identifier('uri'),
                    wxmlText(attrValueToTsExpr(attr, boundLocals, wxsModules)),
                  ),
                ]),
              ),
            ),
          );
        }
        continue;
      }

      if ((tagLower === 'image' || tagLower === 'cover-image') && attr.name === 'mode') {
        if (rnTag === 'WxImage') {
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('mode'),
              attr.value.kind === 'literal'
                ? t.stringLiteral(String(attr.value.value))
                : t.jsxExpressionContainer(attrValueToTsExpr(attr, boundLocals, wxsModules)),
            ),
          );
        } else if (attr.value.kind === 'literal') {
          const mappedMode = IMAGE_MODE_MAP[String(attr.value.value)] ?? 'cover';
          jsxAttrs.push(t.jsxAttribute(t.jsxIdentifier('resizeMode'), t.stringLiteral(mappedMode)));
        }
        continue;
      }
      if ((tagLower === 'image' || tagLower === 'cover-image') && attr.name === 'webp') {
        // React Native Image supports WebP natively on iOS and Android
        continue;
      }

      if ((tagLower === 'input' || tagLower === 'textarea') && attr.name === 'disabled') {
        const expr =
          attr.value.kind === 'literal'
            ? t.booleanLiteral(attr.value.value !== 'false' && attr.value.value !== false)
            : attrValueToTsExpr(attr, boundLocals, wxsModules);
        const negated = t.isBooleanLiteral(expr)
          ? t.booleanLiteral(!expr.value)
          : t.unaryExpression('!', expr);
        jsxAttrs.push(
          t.jsxAttribute(t.jsxIdentifier('editable'), t.jsxExpressionContainer(negated)),
        );
        continue;
      }

      if (tagLower === 'scroll-view' && attr.name === 'scroll-y') {
        // RN ScrollView is vertical by default
        continue;
      }

      if (tagLower === 'button' && attr.name === 'loading' && rnTag === 'Pressable') {
        buttonLoadingExpr = boolAttr();
        continue;
      }

      if ((tagLower === 'input' || tagLower === 'textarea') && attr.name === 'placeholder-class') {
        let extractedColor: string | undefined;
        if (attr.value.kind === 'literal' && typeof attr.value.value === 'string') {
          const classNames = attr.value.value.split(/\s+/).filter(Boolean);
          for (const cls of classNames) {
            const bucket = styleBuckets.get(sanitizeIdentifier(cls, 'style'));
            const colorVal = bucket?.declarations.color?.value;
            if (colorVal?.kind === 'string') {
              extractedColor = colorVal.value;
            }
          }
          if (!extractedColor) {
            for (const ruleItem of component.styles) {
              if (!ruleItem.parsedSelector.supported) continue;
              const matchesClass = classNames.some((cls) =>
                ruleItem.parsedSelector.raw.split(/\s+/).some((tok) => tok.includes(`.${cls}`)),
              );
              if (!matchesClass) continue;
              const colorDecl = ruleItem.declarations.find((d) => d.property === 'color');
              if (colorDecl?.value.kind === 'string') {
                extractedColor = colorDecl.value.value;
              }
            }
          }
        }
        if (extractedColor) {
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier('placeholderTextColor'), t.stringLiteral(extractedColor)),
          );
        } else {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
            severity: 'warning',
            message: `placeholder-class on <${node.tag}> could not resolve a static color; set placeholderTextColor manually if needed`,
            span: attr.span,
            feature: `attr.${node.tag}.placeholder-class`,
            blocking: false,
          });
        }
        continue;
      }

      if (tagLower === 'input' && attr.name === 'confirm-type' && attr.value.kind === 'literal') {
        const raw = String(attr.value.value);
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier('returnKeyType'),
            t.stringLiteral(raw === 'return' ? 'default' : raw),
          ),
        );
        continue;
      }

      const mappedProp = rule.propMap?.[attr.name];
      if (mappedProp) {
        if (attr.value.kind === 'literal' && typeof attr.value.value === 'string') {
          if (mappedProp === 'maxLength' && attr.value.value.trim() === '-1') {
            continue;
          }
          if (
            (mappedProp === 'maxLength' || mappedProp === 'lowerThreshold') &&
            /^\d+$/.test(attr.value.value)
          ) {
            jsxAttrs.push(
              t.jsxAttribute(
                t.jsxIdentifier(mappedProp),
                t.jsxExpressionContainer(t.numericLiteral(Number(attr.value.value))),
              ),
            );
            continue;
          }
          if (
            mappedProp === 'disabled' ||
            mappedProp === 'selectable' ||
            mappedProp === 'horizontal' ||
            mappedProp === 'checked' ||
            mappedProp === 'showInfo' ||
            mappedProp === 'refresherEnabled' ||
            mappedProp === 'refresherTriggered' ||
            mappedProp === 'loading' ||
            (tagLower === 'switch' && mappedProp === 'value') ||
            mappedProp === 'secureTextEntry' ||
            mappedProp === 'autoFocus'
          ) {
            if (attr.value.value === 'false') {
              jsxAttrs.push(
                t.jsxAttribute(
                  t.jsxIdentifier(mappedProp),
                  t.jsxExpressionContainer(t.booleanLiteral(false)),
                ),
              );
              continue;
            }
            if (attr.value.value === 'true' || attr.value.value === '') {
              jsxAttrs.push(
                t.jsxAttribute(
                  t.jsxIdentifier(mappedProp),
                  t.jsxExpressionContainer(t.booleanLiteral(true)),
                ),
              );
              continue;
            }
          }
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier(mappedProp), t.stringLiteral(attr.value.value)),
          );
        } else {
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier(mappedProp),
              t.jsxExpressionContainer(attrValueToTsExpr(attr, boundLocals, wxsModules)),
            ),
          );
        }
        continue;
      }

      // Custom component props pass through directly
      if (customTarget && !isStubbedBuiltin) {
        if (
          attr.name.endsWith('-class') &&
          attr.value.kind === 'literal' &&
          typeof attr.value.value === 'string'
        ) {
          const extProp = toExternalClassPropName(attr.name);
          const styleRefs = attr.value.value
            .split(/\s+/)
            .map((c) => sanitizeIdentifier(c.trim(), 'style'))
            .filter((k) => styleBuckets.has(k))
            .map((k) => t.memberExpression(t.identifier('styles'), t.identifier(k)));
          if (styleRefs.length === 1) {
            jsxAttrs.push(
              t.jsxAttribute(t.jsxIdentifier(extProp), t.jsxExpressionContainer(styleRefs[0]!)),
            );
          } else if (styleRefs.length > 1) {
            jsxAttrs.push(
              t.jsxAttribute(
                t.jsxIdentifier(extProp),
                t.jsxExpressionContainer(t.arrayExpression(styleRefs)),
              ),
            );
          }
          continue;
        }
        const propName = attr.name.includes('-')
          ? attr.name.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase())
          : attr.name;
        if (attr.value.kind === 'literal' && typeof attr.value.value === 'string') {
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier(propName), t.stringLiteral(attr.value.value)),
          );
        } else {
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier(propName),
              t.jsxExpressionContainer(attrValueToTsExpr(attr, boundLocals, wxsModules)),
            ),
          );
        }
        continue;
      }

      if (isStubbedBuiltin) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
          severity: 'warning',
          message: `Attribute "${attr.name}" on external/placeholder <${node.tag}> was omitted on stubbed <${rnTag}>`,
          span: attr.span,
          feature: `attr.${node.tag}.${attr.name}`,
          blocking: false,
        });
        continue;
      }

      // Builtin unknown or explicitly unsupported attribute
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
        severity: rule.unsupportedAttrs?.includes(attr.name) ? 'warning' : 'error',
        message: `Unsupported attribute "${attr.name}" on <${node.tag}>`,
        span: attr.span,
        feature: `attr.${node.tag}.${attr.name}`,
        blocking: !rule.unsupportedAttrs?.includes(attr.name),
      });
    }

    // Add defaultProps from rule (e.g., textarea -> multiline={true})
    if (rule.defaultProps) {
      for (const [k, v] of Object.entries(rule.defaultProps)) {
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier(k),
            typeof v === 'string'
              ? t.stringLiteral(v)
              : t.jsxExpressionContainer(
                  typeof v === 'boolean' ? t.booleanLiteral(v) : t.numericLiteral(v),
                ),
          ),
        );
      }
    }

    // Build style prop from cascade buckets + dynamic class + hidden
    const styleExprs: t.Expression[] = [];
    const bucketKeys = nodeStyleKeys.get(node.id) ?? [];
    let animated = false;
    for (const key of bucketKeys) {
      const bucket = styleBuckets.get(key)!;
      const gate = bucket.condition;
      let condition: t.Expression | undefined;
      if (gate?.media) {
        const threshold = Number(gate.media.match(/[\d.]+/)![0]);
        condition = t.binaryExpression(
          gate.media.includes('min-') ? '>=' : '<=',
          t.identifier('layoutWidth'),
          t.numericLiteral(threshold),
        );
      }
      const classSources = gate?.classSources;
      if (classSources && classSources.length > 0) {
        for (const source of classSources) {
          const sourceAttr: AttributeIR = {
            name: 'class',
            value: source.value,
            span: node.span,
          };
          for (const name of source.classes) {
            const value = attrValueToTsExpr(sourceAttr, boundLocals, wxsModules);
            const words = t.callExpression(
              t.memberExpression(
                t.callExpression(t.identifier('String'), [value]),
                t.identifier('split'),
              ),
              [t.regExpLiteral('\\s+')],
            );
            const test = t.callExpression(t.memberExpression(words, t.identifier('includes')), [
              t.stringLiteral(name),
            ]);
            condition = condition ? t.logicalExpression('&&', condition, test) : test;
          }
        }
      } else if (dynamicClassAttr) {
        for (const name of gate?.classes ?? []) {
          const value = attrValueToTsExpr(dynamicClassAttr, boundLocals, wxsModules);
          const words = t.callExpression(
            t.memberExpression(
              t.callExpression(t.identifier('String'), [value]),
              t.identifier('split'),
            ),
            [t.regExpLiteral('\\s+')],
          );
          const test = t.callExpression(t.memberExpression(words, t.identifier('includes')), [
            t.stringLiteral(name),
          ]);
          condition = condition ? t.logicalExpression('&&', condition, test) : test;
        }
      }
      const push = (expr: t.Expression) =>
        styleExprs.push(
          condition ? t.conditionalExpression(condition, expr, t.identifier('undefined')) : expr,
        );
      const declarations = Object.values(bucket.declarations);
      if (declarations.some((d) => d.value.kind !== 'motion'))
        push(t.memberExpression(t.identifier('styles'), t.identifier(key)));
      for (const { value, span } of declarations) {
        if (value.kind !== 'motion') continue;
        if (
          !['View', 'Image', 'Text'].includes(rnTag) ||
          ctx.options.capabilities?.motion === false
        ) {
          ctx.addDiagnostic({
            span,
            feature: 'style.motion',
            code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
            severity: 'warning',
            blocking: false,
            message: 'Animation skipped because target element is not an enabled Reanimated View, Image or Text',
          });
          continue;
        }
        animated = true;
        push(
          t.valueToNode(
            value.frames
              ? {
                  animationName: value.frames,
                  animationDuration: value.duration,
                  animationTimingFunction: value.timing,
                  animationIterationCount: value.iterations,
                }
              : {
                  transitionProperty: value.target,
                  transitionDuration: value.duration,
                  transitionTimingFunction: value.timing,
                },
          ),
        );
      }
    }
    if (animation) {
      animated = true;
      styleExprs.push(animation);
    }
    if (animated) {
      usedCustomImports.set('Animated', 'react-native-reanimated');
      Object.assign(
        usedComponentDependencies,
        getRuntimeTemplate('adapters/animation').dependencies,
      );
    }
    styleExprs.push(...conditionalClassStyleExprs, ...externalClassExprs);
    if (inlineStyleProps.length > 0) {
      styleExprs.push(t.objectExpression(inlineStyleProps));
    }
    if (dynamicInlineStyleExprs.length > 0) {
      styleExprs.push(...dynamicInlineStyleExprs);
    }
    if (rnTag === 'Text') {
      const textClamp = bucketKeys
        .map((k) => styleBuckets.get(k)?.textClamp)
        .find((c): c is NonNullable<typeof c> => Boolean(c));
      if (textClamp && !jsxAttrs.some((a) => a.name.name === 'numberOfLines')) {
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier('numberOfLines'),
            t.jsxExpressionContainer(t.numericLiteral(textClamp.numberOfLines)),
          ),
        );
        if (textClamp.ellipsizeMode && !jsxAttrs.some((a) => a.name.name === 'ellipsizeMode')) {
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('ellipsizeMode'),
              t.stringLiteral(textClamp.ellipsizeMode),
            ),
          );
        }
      }
    }
    if (hiddenExpr) {
      styleExprs.push(
        t.conditionalExpression(
          hiddenExpr,
          t.objectExpression([t.objectProperty(t.identifier('display'), t.stringLiteral('none'))]),
          t.identifier('undefined'),
        ),
      );
    }

    if (styleExprs.length === 1) {
      jsxAttrs.push(
        t.jsxAttribute(t.jsxIdentifier('style'), t.jsxExpressionContainer(styleExprs[0]!)),
      );
    } else if (styleExprs.length > 1) {
      jsxAttrs.push(
        t.jsxAttribute(
          t.jsxIdentifier('style'),
          t.jsxExpressionContainer(t.arrayExpression(styleExprs)),
        ),
      );
    }

    // Events (and model:* two-way sync)
    const modelHandledEvents = new Set<string>();
    for (const ev of node.events) {
      if (ev.worklet && !drag) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_ATTRIBUTE,
          feature: 'attr.worklet',
          span: ev.span,
          blocking: true,
          severity: 'error',
          message: 'Cannot safely lower this worklet. Review the JS callback.',
        });
      }
      const rnEvent =
        rule.eventMap?.[ev.name] ??
        (customTarget && !isStubbedBuiltin ? `on${toPascalCase(ev.name)}` : undefined);
      if (!rnEvent) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
          severity: 'error',
          message: `Unsupported event "${ev.mode}:${ev.name}" on <${node.tag}>`,
          span: ev.span,
          feature: `event.${node.tag}.${ev.name}`,
          blocking: true,
        });
        continue;
      }

      const matchingModel = modelBindings.find((m) => m.rnEvent === rnEvent);
      if (matchingModel) modelHandledEvents.add(rnEvent);

      if (ev.handler === '__noop__') {
        const isPressCatch = ev.mode === 'catch' && (rnEvent === 'onPress' || rnEvent === 'onLongPress');
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier(rnEvent),
            t.jsxExpressionContainer(
              isPressCatch
                ? t.arrowFunctionExpression(
                    [t.identifier('event')],
                    t.blockStatement([
                      t.expressionStatement(
                        t.optionalCallExpression(
                          t.optionalMemberExpression(
                            t.identifier('event'),
                            t.identifier('stopPropagation'),
                            false,
                            true,
                          ),
                          [],
                          true,
                        ),
                      ),
                    ]),
                  )
                : t.arrowFunctionExpression([], t.blockStatement([])),
            ),
          ),
        );
        continue;
      }

      const handlerMember = t.memberExpression(t.identifier('handlers'), t.identifier(ev.handler));
      const paramCount = handlerParamCount.get(ev.handler) ?? 0;
      const isPressCatch =
        ev.mode === 'catch' && !customTarget && (rnEvent === 'onPress' || rnEvent === 'onLongPress');
      const needsWxmlEvent =
        ctx.options.eventMode === 'wxml-subset' &&
        (datasetEntries.length > 0 ||
          paramCount > 0 ||
          ev.name === 'input' ||
          ev.name === 'change');

      let eventExpr: t.Expression;
      if (ev.name.startsWith('touch') && paramCount > 0 && !customTarget) {
        usedRuntimeWxmlHelpers.add('createWxmlEvent');
        const native = t.memberExpression(t.identifier('event'), t.identifier('nativeEvent'));
        const args = [
          t.stringLiteral(ev.name),
          t.objectExpression([]),
          t.objectExpression(datasetEntries),
          idExpr ?? t.identifier('undefined'),
          native,
        ];
        const call = t.callExpression(handlerMember, [
          t.callExpression(t.identifier('createWxmlEvent'), args),
        ]);
        eventExpr = t.arrowFunctionExpression(
          [t.identifier('event')],
          ev.mode === 'catch'
            ? t.blockStatement([
                t.expressionStatement(
                  t.callExpression(
                    t.memberExpression(t.identifier('event'), t.identifier('stopPropagation')),
                    [],
                  ),
                ),
                t.expressionStatement(call),
              ])
            : call,
        );
      } else if (!needsWxmlEvent && !matchingModel) {
        if (isPressCatch) {
          eventExpr = t.arrowFunctionExpression(
            [t.identifier('event')],
            t.blockStatement([
              t.expressionStatement(
                t.optionalCallExpression(
                  t.optionalMemberExpression(
                    t.identifier('event'),
                    t.identifier('stopPropagation'),
                    false,
                    true,
                  ),
                  [],
                  true,
                ),
              ),
              t.expressionStatement(t.callExpression(handlerMember, [])),
            ]),
          );
        } else {
          eventExpr = handlerMember;
        }
      } else if (matchingModel) {
        const valId = t.identifier('value');
        if (matchingModel.paramType === 'string') {
          valId.typeAnnotation = t.tsTypeAnnotation(t.tsStringKeyword());
        } else if (matchingModel.paramType === 'boolean') {
          valId.typeAnnotation = t.tsTypeAnnotation(t.tsBooleanKeyword());
        } else {
          valId.typeAnnotation = t.tsTypeAnnotation(t.tsUnknownKeyword());
        }
        const modelCall = t.expressionStatement(
          t.optionalCallExpression(
            t.memberExpression(t.identifier('handlers'), t.identifier('__setModelValue')),
            [t.stringLiteral(matchingModel.path), t.identifier('value')],
            true,
          ),
        );
        let userCallStmt: t.Statement;
        if (paramCount === 0) {
          userCallStmt = t.expressionStatement(t.callExpression(handlerMember, []));
        } else if (needsWxmlEvent) {
          usedRuntimeWxmlHelpers.add('createWxmlEvent');
          const datasetObj = t.objectExpression(datasetEntries);
          const detailObj =
            ev.name === 'input' || ev.name === 'change' || ev.name === 'changing'
              ? t.objectExpression([t.objectProperty(t.identifier('value'), t.identifier('value'))])
              : t.objectExpression([]);
          const callArgs: t.Expression[] = [t.stringLiteral(ev.name), detailObj, datasetObj];
          if (idExpr) callArgs.push(idExpr);
          userCallStmt = t.expressionStatement(
            t.callExpression(handlerMember, [
              t.callExpression(t.identifier('createWxmlEvent'), callArgs),
            ]),
          );
        } else {
          userCallStmt = t.expressionStatement(t.callExpression(handlerMember, []));
        }
        eventExpr = t.arrowFunctionExpression([valId], t.blockStatement([modelCall, userCallStmt]));
      } else if (
        ((customTarget && !isStubbedBuiltin) ||
          (rnTag === 'WxSwiper' && ev.name === 'change') ||
          (rnTag === 'WxForm' && (ev.name === 'submit' || ev.name === 'reset'))) &&
        paramCount > 0
      ) {
        usedRuntimeWxmlHelpers.add('createWxmlEvent');
        const args: t.Expression[] = [
          t.stringLiteral(ev.name),
          t.logicalExpression('??', t.identifier('detail'), t.objectExpression([])),
          t.objectExpression(datasetEntries),
        ];
        if (idExpr) args.push(idExpr);
        eventExpr = t.arrowFunctionExpression(
          [t.identifier('detail')],
          t.callExpression(handlerMember, [
            t.callExpression(t.identifier('createWxmlEvent'), args),
          ]),
        );
      } else if (
        paramCount === 0 &&
        (ev.name === 'input' || ev.name === 'change' || ev.name === 'changing')
      ) {
        eventExpr = t.arrowFunctionExpression([], t.callExpression(handlerMember, []));
      } else {
        usedRuntimeWxmlHelpers.add('createWxmlEvent');
        const datasetObj = t.objectExpression(datasetEntries);
        const callTarget =
          paramCount === 0 ? t.tsAsExpression(handlerMember, t.tsAnyKeyword()) : handlerMember;
        if (ev.name === 'input' || ev.name === 'change' || ev.name === 'changing') {
          const valId = t.identifier('value');
          const detailObj = t.objectExpression([t.objectProperty(t.identifier('value'), valId)]);
          const callArgs: t.Expression[] = [t.stringLiteral(ev.name), detailObj, datasetObj];
          if (idExpr) callArgs.push(idExpr);
          eventExpr = t.arrowFunctionExpression(
            [valId],
            t.callExpression(callTarget, [
              t.callExpression(t.identifier('createWxmlEvent'), callArgs),
            ]),
          );
        } else {
          const evIdent = t.identifier('event');
          const nativeEv = t.optionalMemberExpression(
            evIdent,
            t.identifier('nativeEvent'),
            false,
            true,
          );
          let detailExpr: t.Expression = t.objectExpression([]);
          let usesEventParam = isPressCatch;
          if (ev.name === 'confirm' || ev.name === 'blur' || ev.name === 'focus') {
            usesEventParam = true;
            detailExpr = t.objectExpression([
              t.objectProperty(
                t.identifier('value'),
                t.optionalMemberExpression(
                  t.tsAsExpression(nativeEv, t.tsAnyKeyword()),
                  t.identifier('text'),
                  false,
                  true,
                ),
              ),
            ]);
          } else if (ev.name === 'scroll') {
            usesEventParam = true;
            const offset = t.optionalMemberExpression(
              nativeEv,
              t.identifier('contentOffset'),
              false,
              true,
            );
            detailExpr = t.objectExpression([
              t.objectProperty(
                t.identifier('scrollLeft'),
                t.logicalExpression(
                  '??',
                  t.optionalMemberExpression(offset, t.identifier('x'), false, true),
                  t.numericLiteral(0),
                ),
              ),
              t.objectProperty(
                t.identifier('scrollTop'),
                t.logicalExpression(
                  '??',
                  t.optionalMemberExpression(
                    t.cloneNode(offset, true),
                    t.identifier('y'),
                    false,
                    true,
                  ),
                  t.numericLiteral(0),
                ),
              ),
            ]);
          } else if (ev.name === 'load') {
            usesEventParam = true;
            const src = t.optionalMemberExpression(nativeEv, t.identifier('source'), false, true);
            detailExpr = t.objectExpression([
              t.objectProperty(
                t.identifier('width'),
                t.logicalExpression(
                  '??',
                  t.optionalMemberExpression(src, t.identifier('width'), false, true),
                  t.numericLiteral(0),
                ),
              ),
              t.objectProperty(
                t.identifier('height'),
                t.logicalExpression(
                  '??',
                  t.optionalMemberExpression(
                    t.cloneNode(src, true),
                    t.identifier('height'),
                    false,
                    true,
                  ),
                  t.numericLiteral(0),
                ),
              ),
            ]);
          }
          const callArgs: t.Expression[] = [t.stringLiteral(ev.name), detailExpr, datasetObj];
          if (idExpr) callArgs.push(idExpr);
          const callExpr = t.callExpression(callTarget, [
            t.callExpression(t.identifier('createWxmlEvent'), callArgs),
          ]);
          if (isPressCatch) {
            eventExpr = t.arrowFunctionExpression(
              [evIdent],
              t.blockStatement([
                t.expressionStatement(
                  t.optionalCallExpression(
                    t.optionalMemberExpression(
                      evIdent,
                      t.identifier('stopPropagation'),
                      false,
                      true,
                    ),
                    [],
                    true,
                  ),
                ),
                t.expressionStatement(callExpr),
              ]),
            );
          } else {
            eventExpr = t.arrowFunctionExpression(usesEventParam ? [evIdent] : [], callExpr);
          }
        }
      }

      jsxAttrs.push(t.jsxAttribute(t.jsxIdentifier(rnEvent), t.jsxExpressionContainer(eventExpr)));
    }

    for (const mb of modelBindings) {
      if (modelHandledEvents.has(mb.rnEvent)) continue;
      const valId = t.identifier('value');
      if (mb.paramType === 'string') {
        valId.typeAnnotation = t.tsTypeAnnotation(t.tsStringKeyword());
      } else if (mb.paramType === 'boolean') {
        valId.typeAnnotation = t.tsTypeAnnotation(t.tsBooleanKeyword());
      } else {
        valId.typeAnnotation = t.tsTypeAnnotation(t.tsUnknownKeyword());
      }
      const modelExpr = t.arrowFunctionExpression(
        [valId],
        t.optionalCallExpression(
          t.memberExpression(t.identifier('handlers'), t.identifier('__setModelValue')),
          [t.stringLiteral(mb.path), t.identifier('value')],
          true,
        ),
      );
      jsxAttrs.push(
        t.jsxAttribute(t.jsxIdentifier(mb.rnEvent), t.jsxExpressionContainer(modelExpr)),
      );
    }

    const isTextElement = rnTag === 'Text';
    const childTextContext = isTextElement;
    const named = new Map<string, UiNode[]>();
    function assignedSlot(child: UiNode): string | undefined {
      if (child.kind === 'element') {
        const value = child.attrs.find((a) => a.name === 'slot')?.value;
        if (value?.kind === 'literal') return String(value.value);
      }
      if (child.kind === 'for' || child.kind === 'fragment')
        return (child.kind === 'for' ? child.body : child.children)?.length === 1
          ? assignedSlot((child.kind === 'for' ? child.body : child.children)[0]!)
          : undefined;
      if (child.kind === 'if') {
        const names = child.branches.map((b) =>
          b.body.length === 1 ? assignedSlot(b.body[0]!) : undefined,
        );
        if (new Set(names).size === 1) return names[0];
      }
      return undefined;
    }
    const ordinary =
      customTarget && !isStubbedBuiltin
        ? node.children.filter((child) => {
            const name = assignedSlot(child);
            if (!name) return true;
            const list = named.get(name) ?? [];
            list.push(child);
            named.set(name, list);
            return false;
          })
        : node.children;
    if (named.size) {
      jsxAttrs.push(
        t.jsxAttribute(
          t.jsxIdentifier('slots'),
          t.jsxExpressionContainer(
            t.objectExpression(
              [...named].map(([name, nodes]) =>
                t.objectProperty(
                  t.stringLiteral(name),
                  wrapSingleOrFragment(convertNodesToJsxList(nodes, boundLocals, false)),
                ),
              ),
            ),
          ),
        ),
      );
    }
    const gridMeta =
      !rule.wrapChildrenInText && !childTextContext
        ? bucketKeys.map((k) => styleBuckets.get(k)?.grid).find(Boolean)
        : undefined;
    let children: t.JSXElement['children'];
    if (gridMeta && ordinary.length > 0) {
      usedRnImports.add('View');
      const gridItems = renderGridChildren(
        ordinary,
        boundLocals,
        childTextContext,
        gridMeta.cellStyleKey,
      );
      children = [
        t.jsxElement(
          t.jsxOpeningElement(
            t.jsxIdentifier('View'),
            [
              t.jsxAttribute(
                t.jsxIdentifier('style'),
                t.jsxExpressionContainer(
                  t.memberExpression(t.identifier('styles'), t.identifier(gridMeta.rowStyleKey)),
                ),
              ),
            ],
            false,
          ),
          t.jsxClosingElement(t.jsxIdentifier('View')),
          gridItems,
        ),
      ];
    } else {
      children = convertNodesToJsxList(ordinary, boundLocals, childTextContext);
    }

    if (rule.wrapChildrenInText && children.length > 0) {
      usedRnImports.add('Text');
      const btnTextKeys = nodeTextStyleKeys?.get(node.id) ?? [];
      const makeBtnTextAttrs = (): t.JSXAttribute[] => {
        const attrs: t.JSXAttribute[] = [];
        if (btnTextKeys.length === 1) {
          attrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('style'),
              t.jsxExpressionContainer(
                t.memberExpression(t.identifier('styles'), t.identifier(btnTextKeys[0]!)),
              ),
            ),
          );
          const clamp = styleBuckets.get(btnTextKeys[0]!)?.textClamp;
          if (clamp) {
            attrs.push(
              t.jsxAttribute(
                t.jsxIdentifier('numberOfLines'),
                t.jsxExpressionContainer(t.numericLiteral(clamp.numberOfLines)),
              ),
            );
            if (clamp.ellipsizeMode) {
              attrs.push(
                t.jsxAttribute(
                  t.jsxIdentifier('ellipsizeMode'),
                  t.stringLiteral(clamp.ellipsizeMode),
                ),
              );
            }
          }
        }
        return attrs;
      };
      // Apply button text styles to direct <Text> nodes that didn't already get one, and wrap
      // any stray bare JSXText / expression runs in <Text> so mixed children never crash RN.
      const wrapped: t.JSXElement['children'] = [];
      let textRun: t.JSXElement['children'] = [];
      const flushTextRun = () => {
        if (textRun.length === 0) return;
        wrapped.push(
          t.jsxElement(
            t.jsxOpeningElement(t.jsxIdentifier('Text'), makeBtnTextAttrs(), false),
            t.jsxClosingElement(t.jsxIdentifier('Text')),
            textRun,
          ),
        );
        textRun = [];
      };
      for (const ch of children) {
        if (t.isJSXText(ch)) {
          if (ch.value.trim()) textRun.push(ch);
        } else if (
          t.isJSXElement(ch) &&
          t.isJSXIdentifier(ch.openingElement.name, { name: 'Text' }) &&
          btnTextKeys.length === 1 &&
          !ch.openingElement.attributes.some(
            (a) => t.isJSXAttribute(a) && a.name.name === 'style',
          )
        ) {
          flushTextRun();
          ch.openingElement.attributes.push(...makeBtnTextAttrs());
          wrapped.push(ch);
        } else {
          flushTextRun();
          wrapped.push(ch);
        }
      }
      flushTextRun();
      children = wrapped;
    }

    if (buttonLoadingExpr) {
      usedRnImports.add('ActivityIndicator');
      const indicator = t.jsxElement(
        t.jsxOpeningElement(
          t.jsxIdentifier('ActivityIndicator'),
          [
            t.jsxAttribute(t.jsxIdentifier('size'), t.stringLiteral('small')),
            t.jsxAttribute(
              t.jsxIdentifier('style'),
              t.jsxExpressionContainer(
                t.objectExpression([t.objectProperty(t.identifier('marginRight'), t.numericLiteral(6))]),
              ),
            ),
          ],
          true,
        ),
        null,
        [],
      );
      children = [
        t.jsxExpressionContainer(
          t.conditionalExpression(buttonLoadingExpr, indicator, t.nullLiteral()),
        ),
        ...children,
      ];
    }

    if ((rnTag === 'Image' || rnTag === 'WxImage') && hasTap) {
      usedRnImports.add('Pressable');
      const presses = jsxAttrs.filter(
        (attr) => attr.name.name === 'onPress' || attr.name.name === 'onLongPress',
      );
      const imageJsxName =
        animated && rnTag === 'Image'
          ? t.jsxMemberExpression(t.jsxIdentifier('Animated'), t.jsxIdentifier('Image'))
          : t.jsxIdentifier(rnTag);
      const image = t.jsxElement(
        t.jsxOpeningElement(
          imageJsxName,
          jsxAttrs.filter((attr) => !presses.includes(attr)),
          true,
        ),
        null,
        [],
      );
      return t.jsxElement(
        t.jsxOpeningElement(t.jsxIdentifier('Pressable'), presses, false),
        t.jsxClosingElement(t.jsxIdentifier('Pressable')),
        [image],
      );
    }
    const selfClosing = children.length === 0;
    const jsxName = animated
      ? t.jsxMemberExpression(t.jsxIdentifier('Animated'), t.jsxIdentifier(rnTag))
      : t.jsxIdentifier(rnTag);
    return t.jsxElement(
      t.jsxOpeningElement(jsxName, jsxAttrs, selfClosing),
      selfClosing ? null : t.jsxClosingElement(jsxName),
      children,
    );
  }

  let rootJsxChildren = convertNodesToJsxList(component.template, new Set(), false);

  const isComponentKind = component.kind === 'component';
  // If page has a `page` style rule or component has `:host` style rule, wrap root in a View
  const rootWrapperStyleKey =
    pageStyleBucket && Object.keys(pageStyleBucket.declarations).length > 0
      ? '__page__'
      : hostStyleBucket && Object.keys(hostStyleBucket.declarations).length > 0
        ? '__host__'
        : null;
  if (rootWrapperStyleKey) {
    usedRnImports.add('View');
    const wrapperStyleExpr =
      rootWrapperStyleKey === '__page__'
        ? t.arrayExpression([
            t.objectExpression([t.objectProperty(t.identifier('flex'), t.numericLiteral(1))]),
            t.memberExpression(t.identifier('styles'), t.identifier('__page__')),
          ])
        : isComponentKind
          ? t.arrayExpression([
              t.memberExpression(t.identifier('styles'), t.identifier('__host__')),
              t.identifier('style'),
            ])
          : t.memberExpression(t.identifier('styles'), t.identifier(rootWrapperStyleKey));
    const wrapperAttrs: t.JSXAttribute[] = [
      t.jsxAttribute(t.jsxIdentifier('style'), t.jsxExpressionContainer(wrapperStyleExpr)),
    ];
    if (isComponentKind) {
      wrapperAttrs.push(
        t.jsxAttribute(t.jsxIdentifier('nativeID'), t.jsxExpressionContainer(t.identifier('id'))),
      );
    }
    rootJsxChildren = [
      t.jsxElement(
        t.jsxOpeningElement(t.jsxIdentifier('View'), wrapperAttrs, false),
        t.jsxClosingElement(t.jsxIdentifier('View')),
        rootJsxChildren,
      ),
    ];
  } else if (isComponentKind && rootJsxChildren.length > 0) {
    const singleRoot =
      rootJsxChildren.length === 1 && t.isJSXElement(rootJsxChildren[0])
        ? rootJsxChildren[0]
        : null;
    const singleRootName =
      singleRoot && t.isJSXIdentifier(singleRoot.openingElement.name)
        ? singleRoot.openingElement.name.name
        : null;
    if (singleRoot && (singleRootName === 'View' || singleRootName === 'Pressable')) {
      const existingStyleIdx = singleRoot.openingElement.attributes.findIndex(
        (a) => t.isJSXAttribute(a) && a.name.name === 'style',
      );
      if (existingStyleIdx >= 0) {
        const existingAttr = singleRoot.openingElement.attributes[existingStyleIdx] as t.JSXAttribute;
        if (
          t.isJSXExpressionContainer(existingAttr.value) &&
          !t.isJSXEmptyExpression(existingAttr.value.expression)
        ) {
          const prevExpr = existingAttr.value.expression;
          existingAttr.value = t.jsxExpressionContainer(
            t.isArrayExpression(prevExpr)
              ? t.arrayExpression([...prevExpr.elements, t.identifier('style')])
              : t.arrayExpression([prevExpr, t.identifier('style')]),
          );
        }
      } else {
        singleRoot.openingElement.attributes.push(
          t.jsxAttribute(t.jsxIdentifier('style'), t.jsxExpressionContainer(t.identifier('style'))),
        );
      }
      if (
        !singleRoot.openingElement.attributes.some(
          (a) => t.isJSXAttribute(a) && a.name.name === 'nativeID',
        )
      ) {
        singleRoot.openingElement.attributes.push(
          t.jsxAttribute(
            t.jsxIdentifier('nativeID'),
            t.jsxExpressionContainer(t.identifier('id')),
          ),
        );
      }
    } else {
      usedRnImports.add('View');
      rootJsxChildren = [
        t.jsxElement(
          t.jsxOpeningElement(
            t.jsxIdentifier('View'),
            [
              t.jsxAttribute(
                t.jsxIdentifier('nativeID'),
                t.jsxExpressionContainer(t.identifier('id')),
              ),
              t.jsxAttribute(
                t.jsxIdentifier('style'),
                t.jsxExpressionContainer(t.identifier('style')),
              ),
            ],
            false,
          ),
          t.jsxClosingElement(t.jsxIdentifier('View')),
          rootJsxChildren,
        ),
      ];
    }
  }

  const returnExpr = wrapSingleOrFragment(rootJsxChildren);

  const imports: t.Statement[] = [];
  if (usedReactImports.size > 0) {
    imports.push(
      t.importDeclaration(
        [...usedReactImports]
          .sort()
          .map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral('react'),
      ),
    );
  }
  if (usedRnImports.size > 0) {
    imports.push(
      t.importDeclaration(
        [...usedRnImports].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral('react-native'),
      ),
    );
  }
  if (usedRuntimeWxmlHelpers.size > 0) {
    imports.push(
      t.importDeclaration(
        [...usedRuntimeWxmlHelpers]
          .sort()
          .map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral(`${opts.runtimeRelDir}/wxml`),
      ),
    );
  }
  for (const [tplId, names] of [...usedRuntimeModuleImports.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    imports.push(
      t.importDeclaration(
        [...names].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral(`${opts.runtimeRelDir}/${tplId}`),
      ),
    );
  }
  for (const [pkgName, names] of [...usedPackageNamedImports.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    imports.push(
      t.importDeclaration(
        [...names].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral(pkgName),
      ),
    );
  }
  for (const [modName, relImport] of [...opts.wxsImports.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    imports.push(
      t.importDeclaration(
        [t.importNamespaceSpecifier(t.identifier(modName))],
        t.stringLiteral(relImport),
      ),
    );
  }
  for (const [compName, relImport] of [...usedCustomImports.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    imports.push(
      t.importDeclaration(
        [t.importDefaultSpecifier(t.identifier(compName))],
        t.stringLiteral(relImport),
      ),
    );
  }

  const viewPropsSpec = t.importDeclaration(
    [t.importSpecifier(t.identifier(`${pascal}ViewProps`), t.identifier(`${pascal}ViewProps`))],
    t.stringLiteral('./types'),
  );
  viewPropsSpec.importKind = 'type';
  imports.push(viewPropsSpec);

  const paramProps: t.ObjectProperty[] = [
    t.objectProperty(t.identifier('data'), t.identifier('data'), false, true),
    t.objectProperty(t.identifier('handlers'), t.identifier('handlers'), false, true),
    t.objectProperty(t.identifier('styles'), t.identifier('styles'), false, true),
    t.objectProperty(t.identifier('layoutWidth'), t.identifier('layoutWidth'), false, true),
  ];
  if (isComponentKind) {
    paramProps.push(
      t.objectProperty(t.identifier('id'), t.identifier('id'), false, true),
      t.objectProperty(t.identifier('style'), t.identifier('style'), false, true),
    );
  }
  if (externalClassSet.size > 0) {
    paramProps.push(
      t.objectProperty(t.identifier('externalStyles'), t.identifier('externalStyles'), false, true),
    );
  }
  if (hasSlots) {
    paramProps.push(
      t.objectProperty(t.identifier('children'), t.identifier('children'), false, true),
    );
    if (component.contract.slots.some((s) => s !== 'default')) {
      paramProps.push(t.objectProperty(t.identifier('slots'), t.identifier('slots'), false, true));
    }
  }

  const paramPattern = t.objectPattern(paramProps);
  paramPattern.typeAnnotation = t.tsTypeAnnotation(
    t.tsTypeReference(t.identifier(`${pascal}ViewProps`)),
  );

  const fnDecl = t.exportNamedDeclaration(
    t.functionDeclaration(
      t.identifier(`${pascal}View`),
      [paramPattern],
      t.blockStatement([t.returnStatement(returnExpr)]),
    ),
  );

  const templateDecls: t.Statement[] = [];
  for (const { name, body } of templateBodies.values()) {
    const props = t.cloneNode(paramPattern, true);
    props.typeAnnotation = t.tsTypeAnnotation(
      t.tsIntersectionType([
        t.tsTypeReference(
          t.identifier('Omit'),
          t.tsTypeParameterInstantiation([
            t.tsTypeReference(t.identifier(pascal + 'ViewProps')),
            t.tsLiteralType(t.stringLiteral('data')),
          ]),
        ),
        t.tsTypeLiteral([
          t.tsPropertySignature(
            t.identifier('data'),
            t.tsTypeAnnotation(
              t.tsTypeReference(
                t.identifier('Record'),
                t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsAnyKeyword()]),
              ),
            ),
          ),
        ]),
      ]),
    );
    templateDecls.push(
      t.functionDeclaration(
        t.identifier(name),
        [props],
        t.blockStatement([t.returnStatement(body)]),
      ),
    );
  }
  if (templateBodies.size)
    ctx.addDiagnostic({
      code: 'MP2010',
      severity: 'warning',
      blocking: false,
      feature: 'type.template',
      message: 'Review dynamic template data fields in ' + component.source,
      span: { file: component.source, start: 0, end: 0 },
    });
  if (dynamicRegistry) {
    const entries = [...templateBodies]
      .map(([key, def]) => '[' + JSON.stringify(key) + ',' + def.name + ']')
      .join(',');
    templateDecls.push(
      ...parse(
        `const templates=new Map([${entries}]);
      function lookupTemplate(key:unknown){const template=templates.get(String(key));if(!template&&__DEV__)console.warn('Unknown template',key);return template;}`,
        { sourceType: 'module', plugins: ['typescript'] },
      ).program.body,
    );
  }
  const program = t.program([...imports, ...templateDecls, fnDecl]);
  const rawCode = generate(program, { jsescOption: { minimal: true } }).code;
  const formatted = await formatTypeScript(rawCode, `${pascal}View.tsx`);

  let sourceMap: string | undefined;
  let finalCode = formatted;
  if (ctx.options.emitSourceMaps && component.sourceLineOffsets) {
    sourceMap = buildFormattedViewSourceMap({
      rawProgram: program,
      formattedCode: formatted,
      generatedFile: `${pascal}View.tsx`,
      wxmlSource: component.source,
      lineOffsets: component.sourceLineOffsets,
      spanMap,
    });
    finalCode = `${formatted}//# sourceMappingURL=${pascal}View.tsx.map\n`;
  }

  const usedRuntimeHelpers = new Set<RuntimeTemplateId>(usedRuntimeModuleImports.keys());
  if (usedRuntimeWxmlHelpers.size > 0) {
    usedRuntimeHelpers.add('wxml');
  }

  return {
    code: finalCode,
    ...(sourceMap ? { sourceMap } : {}),
    usedRuntimeHelpers,
    usedAssets,
    usedComponentDependencies,
  };
}

/**
 * Mirrors TypeScript's syntactic nullishness check (TS2869/TS2871), so native output never puts
 * `??` behind an operand TypeScript knows is never or always nullish. Unknown node kinds count as
 * 'sometimes', which keeps the `??` and therefore the semantics.
 */
export function syntacticNullishness(node: t.Expression): 'never' | 'always' | 'sometimes' {
  while (
    t.isParenthesizedExpression(node) ||
    t.isTSAsExpression(node) ||
    t.isTSSatisfiesExpression(node) ||
    t.isTSNonNullExpression(node) ||
    t.isTSTypeAssertion(node)
  )
    node = node.expression;
  if (
    t.isNullLiteral(node) ||
    (t.isIdentifier(node) && node.name === 'undefined') ||
    // TypeScript treats `void x` as never nullish, but its value is always undefined.
    (t.isUnaryExpression(node) && node.operator === 'void')
  )
    return 'always';
  if (t.isConditionalExpression(node)) {
    const a = syntacticNullishness(node.consequent);
    const b = syntacticNullishness(node.alternate);
    return a === b ? a : 'sometimes';
  }
  if (t.isSequenceExpression(node)) return syntacticNullishness(node.expressions.at(-1)!);
  if (t.isAssignmentExpression(node))
    return ['=', '||=', '&&=', '??='].includes(node.operator) ? 'sometimes' : 'never';
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isBigIntLiteral(node) ||
    t.isRegExpLiteral(node) ||
    t.isTemplateLiteral(node) ||
    t.isArrayExpression(node) ||
    t.isObjectExpression(node) ||
    t.isUnaryExpression(node) ||
    t.isUpdateExpression(node) ||
    t.isBinaryExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isClassExpression(node)
  )
    return 'never';
  return 'sometimes';
}
