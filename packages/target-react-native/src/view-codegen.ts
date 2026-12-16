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
      quasis.push(t.templateElement({ raw: pendingRaw, cooked: pendingRaw }, false));
      pendingRaw = '';
      expressions.push(exprToTsAst(part.value, boundLocals, wxsModules));
    }
  }
  quasis.push(t.templateElement({ raw: pendingRaw, cooked: pendingRaw }, true));
  return t.templateLiteral(quasis, expressions);
}

const EMPTY_SET: ReadonlySet<string> = new Set();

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
  let valExpr: t.Expression | null = null;
  if (decl.value.kind === 'number') {
    if (decl.value.unit === 'rpx') {
      valExpr =
        ctx.options.rpxMode === 'fixed'
          ? t.numericLiteral(
              Number(
                ((decl.value.value * ctx.options.fixedWidth!) / ctx.options.designWidth).toFixed(2),
              ),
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
    valExpr = t.valueToNode(JSON.parse(decl.value.raw));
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
          (rootHintType !== undefined && rootHintType.startsWith('Record<'));

        const bodyItems = convertNodesToJsxList(node.body, nextLocals, insideTextContext);
        const keyExpr = buildKeyExpr(node.key, node.item, node.index);

        const itemParam = t.identifier(node.item);
        const indexParam = t.identifier(node.index);
        if (useEntriesHelper) {
          usedRuntimeWxmlHelpers.add('toWxmlEntries');
          const entriesCall = t.callExpression(t.identifier('toWxmlEntries'), [srcExpr]);
          const safeEntriesKey =
            node.key.kind === 'index'
              ? keyExpr
              : t.callExpression(t.identifier('String'), [keyExpr]);
          const entriesBodyExpr = wrapSingleOrFragment(bodyItems, safeEntriesKey);
          const mapCb = t.arrowFunctionExpression(
            [t.arrayPattern([itemParam, indexParam])],
            entriesBodyExpr,
          );
          const mapCall = t.callExpression(t.memberExpression(entriesCall, t.identifier('map')), [
            mapCb,
          ]);
          return [trackSpan(t.jsxExpressionContainer(mapCall), node.span)];
        }
        const bodyExpr = wrapSingleOrFragment(bodyItems, keyExpr);
        const guardedSrc = arraySource(srcExpr, node.source.raw);
        const mapCb = t.arrowFunctionExpression([itemParam, indexParam], bodyExpr);
        const mapCall = t.callExpression(t.memberExpression(guardedSrc, t.identifier('map')), [
          mapCb,
        ]);
        return [trackSpan(t.jsxExpressionContainer(mapCall), node.span)];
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
        const render = t.arrowFunctionExpression(
          [t.identifier('SelectedTemplate')],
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
    parentTextContext: boolean,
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
          const filtered =
            tagLower === 'text' ? decls : decls.filter((d) => !isTextOnlyStyleProp(d.property));
          const props = filtered
            .map((d) => inlineStyleDeclToAst(d, ctx))
            .filter((p): p is t.ObjectProperty => p !== null);
          inlineStyleProps.push(...props);
        } else {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
            severity: 'warning',
            message: 'Dynamic inline style attribute requires manual RN style object mapping',
            span: attr.span,
            feature: 'style.inline',
            blocking: false,
          });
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
            const filtered =
              tagLower === 'text' ? decls : decls.filter((d) => !isTextOnlyStyleProp(d.property));
            for (const d of filtered) {
              const propAst = inlineStyleDeclToAst(d, ctx);
              if (propAst) inlineStyleProps.push(propAst);
            }
          } else {
            const camelProp = rawProp.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase());
            if (tagLower === 'text' || !isTextOnlyStyleProp(camelProp)) {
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
        datasetEntries.push(
          t.objectProperty(t.identifier(key), attrValueToTsExpr(attr, boundLocals, wxsModules)),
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
                    attrValueToTsExpr(attr, boundLocals, wxsModules),
                  ),
                ]),
              ),
            ),
          );
        }
        continue;
      }

      if ((tagLower === 'image' || tagLower === 'cover-image') && attr.name === 'mode') {
        if (attr.value.kind === 'literal') {
          const mappedMode = IMAGE_MODE_MAP[String(attr.value.value)] ?? 'cover';
          jsxAttrs.push(t.jsxAttribute(t.jsxIdentifier('resizeMode'), t.stringLiteral(mappedMode)));
        }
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

      const mappedProp = rule.propMap?.[attr.name];
      if (mappedProp) {
        if (attr.value.kind === 'literal' && typeof attr.value.value === 'string') {
          if (mappedProp === 'maxLength' && /^\d+$/.test(attr.value.value)) {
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
        if (attr.value.kind === 'literal' && typeof attr.value.value === 'string') {
          jsxAttrs.push(
            t.jsxAttribute(t.jsxIdentifier(attr.name), t.stringLiteral(attr.value.value)),
          );
        } else {
          jsxAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier(attr.name),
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
      if (dynamicClassAttr)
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
            severity: 'error',
            blocking: true,
            message: 'Animation requires an enabled Reanimated View, Image or Text',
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
        jsxAttrs.push(
          t.jsxAttribute(
            t.jsxIdentifier(rnEvent),
            t.jsxExpressionContainer(t.arrowFunctionExpression([], t.blockStatement([]))),
          ),
        );
        continue;
      }

      const handlerMember = t.memberExpression(t.identifier('handlers'), t.identifier(ev.handler));
      const paramCount = handlerParamCount.get(ev.handler) ?? 0;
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
        eventExpr = handlerMember;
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
      } else if (customTarget && !isStubbedBuiltin && paramCount > 0) {
        usedRuntimeWxmlHelpers.add('createWxmlEvent');
        const args: t.Expression[] = [
          t.stringLiteral(ev.name),
          t.identifier('detail'),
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
        if (ev.name === 'input' || ev.name === 'change' || ev.name === 'changing') {
          const valId = t.identifier('value');
          const detailObj = t.objectExpression([t.objectProperty(t.identifier('value'), valId)]);
          const callArgs: t.Expression[] = [t.stringLiteral(ev.name), detailObj, datasetObj];
          if (idExpr) callArgs.push(idExpr);
          eventExpr = t.arrowFunctionExpression(
            [valId],
            t.callExpression(handlerMember, [
              t.callExpression(t.identifier('createWxmlEvent'), callArgs),
            ]),
          );
        } else {
          const callArgs: t.Expression[] = [
            t.stringLiteral(ev.name),
            t.objectExpression([]),
            datasetObj,
          ];
          if (idExpr) callArgs.push(idExpr);
          eventExpr = t.arrowFunctionExpression(
            [],
            t.callExpression(handlerMember, [
              t.callExpression(t.identifier('createWxmlEvent'), callArgs),
            ]),
          );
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
    const childTextContext = isTextElement || Boolean(rule.wrapChildrenInText) || parentTextContext;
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
    const ordinary = customTarget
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
    let children = convertNodesToJsxList(ordinary, boundLocals, childTextContext);

    if (rule.wrapChildrenInText && children.length > 0) {
      usedRnImports.add('Text');
      const allAreNonText = children.every((c) => t.isJSXText(c) || t.isJSXExpressionContainer(c));
      if (allAreNonText) {
        const btnTextKeys = nodeTextStyleKeys?.get(node.id) ?? [];
        const btnTextAttrs: t.JSXAttribute[] = [];
        if (btnTextKeys.length === 1) {
          btnTextAttrs.push(
            t.jsxAttribute(
              t.jsxIdentifier('style'),
              t.jsxExpressionContainer(
                t.memberExpression(t.identifier('styles'), t.identifier(btnTextKeys[0]!)),
              ),
            ),
          );
        }
        children = [
          t.jsxElement(
            t.jsxOpeningElement(t.jsxIdentifier('Text'), btnTextAttrs, false),
            t.jsxClosingElement(t.jsxIdentifier('Text')),
            children,
          ),
        ];
      }
    }

    if (rnTag === 'Image' && hasTap) {
      usedRnImports.add('Pressable');
      const presses = jsxAttrs.filter(
        (attr) => attr.name.name === 'onPress' || attr.name.name === 'onLongPress',
      );
      const image = t.jsxElement(
        t.jsxOpeningElement(
          t.jsxIdentifier('Image'),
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

  // If page has a `page` style rule or component has `:host` style rule, wrap root in a View
  const rootWrapperStyleKey =
    pageStyleBucket && Object.keys(pageStyleBucket.declarations).length > 0
      ? '__page__'
      : hostStyleBucket && Object.keys(hostStyleBucket.declarations).length > 0
        ? '__host__'
        : null;
  if (rootWrapperStyleKey) {
    usedRnImports.add('View');
    rootJsxChildren = [
      t.jsxElement(
        t.jsxOpeningElement(
          t.jsxIdentifier('View'),
          [
            t.jsxAttribute(
              t.jsxIdentifier('style'),
              t.jsxExpressionContainer(
                t.memberExpression(t.identifier('styles'), t.identifier(rootWrapperStyleKey)),
              ),
            ),
          ],
          false,
        ),
        t.jsxClosingElement(t.jsxIdentifier('View')),
        rootJsxChildren,
      ),
    ];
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
