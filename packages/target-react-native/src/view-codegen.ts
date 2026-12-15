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
import type { RuntimeTemplateId } from '@weapp-convertor/runtime';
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

function isSimpleKnownPrimitiveExpr(
  expr: Expr,
  primitiveFields: ReadonlySet<string>,
  boundLocals: ReadonlySet<string>,
): boolean {
  if (t.isIdentifier(expr.ast)) {
    return primitiveFields.has(expr.ast.name) || boundLocals.has(expr.ast.name);
  }
  if (t.isMemberExpression(expr.ast) && t.isIdentifier(expr.ast.object)) {
    return boundLocals.has(expr.ast.object.name) || primitiveFields.has(expr.ast.object.name);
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
      const refWidth = ctx.options.fixedWidth ?? 375;
      valExpr = t.numericLiteral(
        Number(((decl.value.value * refWidth) / ctx.options.designWidth).toFixed(2)),
      );
    } else {
      valExpr = t.numericLiteral(decl.value.value);
    }
  } else if (decl.value.kind === 'percent') {
    valExpr = t.stringLiteral(`${decl.value.value}%`);
  } else if (decl.value.kind === 'string') {
    valExpr = t.stringLiteral(decl.value.value);
  }
  if (!valExpr) return null;
  return t.objectProperty(t.identifier(decl.property), valExpr);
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
  assetImports: ReadonlyMap<string, string>;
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

  const hasSlots = component.contract.slots.length > 0;

  function renderSegmentsToJsxChildren(
    parts: readonly Segment[],
    boundLocals: ReadonlySet<string>,
  ): Array<t.JSXText | t.JSXExpressionContainer> {
    const children: Array<t.JSXText | t.JSXExpressionContainer> = [];
    for (const part of parts) {
      if (part.kind === 'literal') {
        children.push(t.jsxText(part.value));
      } else {
        const tsExpr = exprToTsAst(part.value, boundLocals, wxsModules);
        if (isSimpleKnownPrimitiveExpr(part.value, primitiveFields, boundLocals)) {
          children.push(t.jsxExpressionContainer(tsExpr));
        } else {
          usedRuntimeWxmlHelpers.add('toWxmlText');
          children.push(
            t.jsxExpressionContainer(t.callExpression(t.identifier('toWxmlText'), [tsExpr])),
          );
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
        usedRuntimeWxmlHelpers.add('assertArray');
        const guardedSrc = t.callExpression(t.identifier('assertArray'), [
          srcExpr,
          t.stringLiteral(node.source.raw),
        ]);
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
                t.identifier(node.name),
                false,
                true,
              ),
            ),
            node.span,
          ),
        ];
      }

      case 'template-call': {
        const defBody = opts.templatesMap?.get(node.name);
        if (!defBody) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNRESOLVED_IMPORT,
            severity: 'error',
            message: `Template definition "${node.name}" not found`,
            span: node.span,
            feature: 'template.call',
            blocking: true,
          });
          return [];
        }
        if (node.data) {
          const dataExpr = exprToTsAst(node.data, boundLocals, wxsModules);
          // Bind template data keys into an isolated inline scope so {{foo}} resolves to template data
          const tplScope = new Set(boundLocals);
          if (t.isObjectExpression(dataExpr)) {
            const localBindings: t.VariableDeclarator[] = [];
            for (const prop of dataExpr.properties) {
              if (
                t.isObjectProperty(prop) &&
                !prop.computed &&
                t.isIdentifier(prop.key) &&
                t.isExpression(prop.value)
              ) {
                tplScope.add(prop.key.name);
                localBindings.push(t.variableDeclarator(t.identifier(prop.key.name), prop.value));
              }
            }
            if (localBindings.length > 0) {
              const bodyNodes = convertNodesToJsxList(defBody, tplScope, insideTextContext);
              const wrappedBody = wrapSingleOrFragment(bodyNodes);
              const iife = t.callExpression(
                t.arrowFunctionExpression(
                  [],
                  t.blockStatement([
                    t.variableDeclaration('const', localBindings),
                    t.returnStatement(wrappedBody),
                  ]),
                ),
                [],
              );
              return [t.jsxExpressionContainer(iife)];
            }
          }
        }
        return convertNodesToJsxList(defBody, boundLocals, insideTextContext);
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
    let rule: ComponentRule | undefined =
      opts.pluginComponentRules?.get(node.tag) ??
      opts.customComponentRules?.get(node.tag) ??
      BUILTIN_COMPONENT_RULES[tagLower];

    if (customTarget && !rule) {
      const compName = toPascalCase(customTarget);
      const fromDir = component.source.includes('/')
        ? `src/generated/${component.kind === 'page' ? 'screens' : 'components'}/${pascal}`
        : `src/generated/components/${pascal}`;
      const targetDir = `src/generated/components/${compName}`;
      const rel = relativePosix(fromDir, targetDir);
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
      Boolean(opts.pluginComponentRules?.get(node.tag)) &&
      rule.importFrom === 'react-native';

    // View (or stubbed View) with tap/longpress event upgrades to Pressable
    let rnTag = rule.rnComponent;
    const hasTap = node.events.some((e) => e.name === 'tap' || e.name === 'longpress');
    if ((tagLower === 'view' || (isStubbedBuiltin && rnTag === 'View')) && hasTap) {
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
    } else if (rule.importFrom && !customTarget) {
      const set = usedPackageNamedImports.get(rule.importFrom) ?? new Set<string>();
      set.add(rnTag);
      usedPackageNamedImports.set(rule.importFrom, set);
    }

    const jsxAttrs: t.JSXAttribute[] = [];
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
    let dynamicClassAttr: AttributeIR | undefined;
    let disabledAttr: AttributeIR | undefined;

    for (const attr of node.attrs) {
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
          severity: 'warning',
          message: `WXML attribute prefix "${prefix}:" ("${attr.name}") has no automatic React Native equivalent`,
          span: attr.span,
          feature: `attr.${prefix}`,
          blocking: false,
        });
        continue;
      }

      if (attr.name === 'id') {
        idExpr = attrValueToTsExpr(attr, boundLocals, wxsModules);
      }

      if (attr.name === 'disabled') {
        disabledAttr = attr;
      }

      // Special attribute mappings per built-in component
      if (tagLower === 'image' && attr.name === 'src') {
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
            const resolvedAsset = ctx.resolvePath(component.source, rawSrc, true);
            usedAssets.add(resolvedAsset);
            const mappedRel = opts.assetImports.get(resolvedAsset) ?? rawSrc;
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

      if (tagLower === 'image' && attr.name === 'mode') {
        if (attr.value.kind === 'literal') {
          const mappedMode = IMAGE_MODE_MAP[String(attr.value.value)] ?? 'cover';
          jsxAttrs.push(t.jsxAttribute(t.jsxIdentifier('resizeMode'), t.stringLiteral(mappedMode)));
        }
        continue;
      }

      if ((tagLower === 'input' || tagLower === 'textarea') && attr.name === 'disabled') {
        const expr = attrValueToTsExpr(attr, boundLocals, wxsModules);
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
          // Handle disabled="false" safely!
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
    for (const key of bucketKeys) {
      styleExprs.push(t.memberExpression(t.identifier('styles'), t.identifier(key)));
    }
    if (dynamicClassAttr) {
      if (dynamicClassAttr.value.kind === 'expression') {
        const clsExpr = exprToTsAst(dynamicClassAttr.value.value, boundLocals, wxsModules);
        // Safe conditional lookup into styles if string literal candidates exist in buckets
        if (
          t.isConditionalExpression(clsExpr) &&
          t.isStringLiteral(clsExpr.consequent) &&
          t.isStringLiteral(clsExpr.alternate)
        ) {
          const keyA = sanitizeIdentifier(clsExpr.consequent.value, 'style');
          const keyB = sanitizeIdentifier(clsExpr.alternate.value, 'style');
          const exprA = styleBuckets.has(keyA)
            ? t.memberExpression(t.identifier('styles'), t.identifier(keyA))
            : t.identifier('undefined');
          const exprB = styleBuckets.has(keyB)
            ? t.memberExpression(t.identifier('styles'), t.identifier(keyB))
            : t.identifier('undefined');
          styleExprs.push(t.conditionalExpression(clsExpr.test, exprA, exprB));
        }
      }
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
      const rnEvent =
        customTarget && !isStubbedBuiltin ? `on${toPascalCase(ev.name)}` : rule.eventMap?.[ev.name];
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
      if (!needsWxmlEvent && !matchingModel) {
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
            ev.name === 'input' || ev.name === 'change'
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
      } else if (paramCount === 0 && (ev.name === 'input' || ev.name === 'change')) {
        eventExpr = t.arrowFunctionExpression([], t.callExpression(handlerMember, []));
      } else {
        usedRuntimeWxmlHelpers.add('createWxmlEvent');
        const datasetObj = t.objectExpression(datasetEntries);
        if (ev.name === 'input' || ev.name === 'change') {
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

      // If disabled and has tap, React Native Pressable already respects disabled prop
      void disabledAttr;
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
    let children = convertNodesToJsxList(node.children, boundLocals, childTextContext);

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

    const selfClosing = children.length === 0;
    return t.jsxElement(
      t.jsxOpeningElement(t.jsxIdentifier(rnTag), jsxAttrs, selfClosing),
      selfClosing ? null : t.jsxClosingElement(t.jsxIdentifier(rnTag)),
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

  const program = t.program([...imports, fnDecl]);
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
