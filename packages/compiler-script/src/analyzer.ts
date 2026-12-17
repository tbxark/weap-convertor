import { parse } from '@babel/parser';
import _traverse, { type NodePath } from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import {
  applyResolveAlias,
  createNodeId,
  DiagnosticCodes,
  type ApiCallIR,
  type CompilationContext,
  type LifecycleIR,
  type MethodIR,
  type ObserverIR,
  type PropertyIR,
  type ScriptImportIR,
  type ScriptIR,
  type SourceSpan,
  type StateFieldIR,
  type TriggerEventIR,
} from '@weapp-convertor/core';

type TraverseFn = typeof _traverse;
const traverse: TraverseFn =
  typeof _traverse === 'function'
    ? _traverse
    : (_traverse as unknown as { default: TraverseFn }).default;

type GenerateFn = typeof _generate;
const generate: GenerateFn =
  typeof _generate === 'function'
    ? _generate
    : (_generate as unknown as { default: GenerateFn }).default;

const REGISTRATION_NAMES = new Set(['Page', 'Component', 'App', 'Behavior']);

const PAGE_LIFECYCLES = new Set([
  'onLoad',
  'onShow',
  'onReady',
  'onHide',
  'onUnload',
  'onPullDownRefresh',
  'onReachBottom',
  'onPageScroll',
  'onShareAppMessage',
  'onShareTimeline',
  'onAddToFavorites',
  'onResize',
  'onTabItemTap',
]);

const COMPONENT_LIFECYCLES = new Set([
  'created',
  'attached',
  'ready',
  'moved',
  'detached',
  'error',
]);
const APP_LIFECYCLES = new Set([
  'onLaunch',
  'onShow',
  'onHide',
  'onError',
  'onPageNotFound',
  'onUnhandledRejection',
  'onThemeChange',
]);

function defaultExprForWxType(node: t.Node | undefined): t.Expression | undefined {
  if (!node || !t.isIdentifier(node)) return undefined;
  switch (node.name) {
    case 'String':
      return t.stringLiteral('');
    case 'Number':
      return t.numericLiteral(0);
    case 'Boolean':
      return t.booleanLiteral(false);
    case 'Array':
      return t.arrayExpression([]);
    case 'Object':
      return t.objectExpression([]);
    default:
      return undefined;
  }
}

function nodeSpan(node: t.Node, file: string): SourceSpan {
  return {
    file,
    start: node.start ?? 0,
    end: node.end ?? 0,
  };
}

function getPropertyKeyName(key: t.Node, computed: boolean): string | null {
  if (!computed && t.isIdentifier(key)) return key.name;
  if (t.isStringLiteral(key)) return key.value;
  return null;
}

function isBuiltinOnlyType(node: t.TSType): boolean {
  if (
    t.isTSStringKeyword(node) ||
    t.isTSNumberKeyword(node) ||
    t.isTSBooleanKeyword(node) ||
    t.isTSNullKeyword(node) ||
    t.isTSUndefinedKeyword(node) ||
    t.isTSAnyKeyword(node) ||
    t.isTSUnknownKeyword(node) ||
    t.isTSLiteralType(node)
  ) {
    return true;
  }
  if (t.isTSUnionType(node) || t.isTSIntersectionType(node)) {
    return node.types.every(isBuiltinOnlyType);
  }
  if (t.isTSParenthesizedType(node)) {
    return isBuiltinOnlyType(node.typeAnnotation);
  }
  if (t.isTSArrayType(node)) {
    return isBuiltinOnlyType(node.elementType);
  }
  return false;
}

function inferTypeFromTypeAnnotation(node: t.TSType): string {
  if (isBuiltinOnlyType(node)) return exprToCode(node);
  if (t.isTSArrayType(node)) return 'any[]';
  if (t.isTSTypeReference(node) && t.isIdentifier(node.typeName, { name: 'Array' })) {
    return 'any[]';
  }
  if (t.isTSTypeReference(node) && t.isIdentifier(node.typeName, { name: 'Record' })) {
    return 'Record<string, any>';
  }
  return 'any';
}

function inferTypeFromExpr(expr: t.Expression | undefined): string | undefined {
  if (!expr) return undefined;
  if (t.isTSAsExpression(expr) || t.isTSSatisfiesExpression(expr)) {
    const typeNode = expr.typeAnnotation;
    if (t.isTSType(typeNode)) return inferTypeFromTypeAnnotation(typeNode);
  }
  if (t.isTSNonNullExpression(expr)) return inferTypeFromExpr(expr.expression);
  if (t.isStringLiteral(expr)) return 'string';
  if (t.isNumericLiteral(expr)) return 'number';
  if (t.isBooleanLiteral(expr)) return 'boolean';
  if (t.isNullLiteral(expr)) return 'null';
  if (t.isArrayExpression(expr)) {
    if (expr.elements.length === 0) return 'any[]';
    const first = expr.elements[0];
    if (first && t.isExpression(first)) {
      const inner = inferTypeFromExpr(first);
      if (inner && inner !== 'unknown') return `${inner}[]`;
    }
    return 'any[]';
  }
  if (t.isObjectExpression(expr)) {
    const fields: string[] = [];
    for (const prop of expr.properties) {
      if (t.isObjectProperty(prop) && !prop.computed && t.isExpression(prop.value)) {
        const k = getPropertyKeyName(prop.key, prop.computed);
        const vType = inferTypeFromExpr(prop.value) ?? 'any';
        if (k) fields.push(`${k}: ${vType}`);
      }
    }
    return fields.length > 0 ? `{ ${fields.join('; ')} }` : 'Record<string, any>';
  }
  return undefined;
}

function mapWxTypeName(node: t.Node | undefined): string {
  if (!node) return 'unknown';
  if (t.isIdentifier(node)) {
    switch (node.name) {
      case 'String':
        return 'string';
      case 'Number':
        return 'number';
      case 'Boolean':
        return 'boolean';
      case 'Array':
        return 'any[]';
      case 'Object':
        return 'Record<string, any>';
      case 'Function':
        return '(...args: unknown[]) => unknown';
      default:
        return 'unknown';
    }
  }
  if (t.isNullLiteral(node)) return 'any';
  return 'unknown';
}

function exprToCode(node: t.Node): string {
  return generate(node, { compact: false }).code;
}

function methodToStatementList(fn: t.Function | t.ObjectMethod): {
  body: t.Statement[];
  params: t.FunctionParameter[];
  paramNames: string[];
  returnType: t.TSTypeAnnotation | null | undefined;
  async: boolean;
} {
  const body = t.isBlockStatement(fn.body) ? fn.body.body : [t.returnStatement(fn.body)];
  const params: t.FunctionParameter[] = [];
  const paramNames: string[] = [];
  for (const [index, p] of fn.params.entries()) {
    if (
      t.isIdentifier(p) ||
      t.isObjectPattern(p) ||
      t.isArrayPattern(p) ||
      t.isAssignmentPattern(p) ||
      t.isRestElement(p)
    ) {
      params.push(p);
      if (t.isIdentifier(p)) {
        paramNames.push(p.name);
      } else if (t.isAssignmentPattern(p)) {
        paramNames.push(t.isIdentifier(p.left) ? p.left.name : `arg${index}`);
      } else if (t.isRestElement(p)) {
        paramNames.push(t.isIdentifier(p.argument) ? p.argument.name : `arg${index}`);
      } else {
        paramNames.push(`arg${index}`);
      }
    }
  }
  return {
    body,
    params,
    paramNames,
    returnType: fn.returnType as t.TSTypeAnnotation | null | undefined,
    async: fn.async,
  };
}

function analyzeMethodBody(
  fnNode: t.Function | t.ObjectMethod,
  name: string,
  file: string,
  ctx: CompilationContext,
  wxAliases: ReadonlySet<string>,
  apiCalls: ApiCallIR[],
  triggerEvents: TriggerEventIR[],
  instanceFields: Set<string>,
  globalUsage: {
    usesGetApp: boolean;
    usesGetCurrentPages: boolean;
    usesSelectorQuery: boolean;
    dataReads: Set<string>;
    dataWrites: Set<string>;
  },
): MethodIR {
  const { body, params, paramNames, returnType, async } = methodToStatementList(fnNode);
  const span = nodeSpan(fnNode, file);
  const references = new Set<string>();
  let readsData = false;
  let writesData = false;
  let usesThisAfterSetData = false;
  let hasSetDataCallback = false;
  let hasNestedSetDataPath = false;
  let usesThisEscape = false;
  let inSetDataCallDepth = 0;
  let hasCompletedSetData = false;
  let seenAwait = false;
  let setDataAndAwaitInterleaved = false;

  // Track aliases of `this` inside this method (e.g., `const self = this`)
  const thisAliases = new Set<string>();

  function unwrapThisNode(expr: t.Node): t.Node {
    let current = expr;
    while (
      t.isTSAsExpression(current) ||
      t.isTSTypeAssertion(current) ||
      t.isTSNonNullExpression(current)
    ) {
      current = current.expression;
    }
    return current;
  }

  function isThisOrAlias(expr: t.Node): boolean {
    const unwrapped = unwrapThisNode(expr);
    return (
      t.isThisExpression(unwrapped) ||
      (t.isIdentifier(unwrapped) && thisAliases.has(unwrapped.name))
    );
  }

  // Wrap method body in a dummy file/function for safe Babel traversal
  const wrapper = t.file(
    t.program([
      t.functionDeclaration(
        t.identifier('__method__'),
        params.map((p) => t.cloneNode(p, true)),
        t.blockStatement(body.map((s) => t.cloneNode(s, true))),
        false,
        async,
      ),
    ]),
  );

  let innerFunctionDepth = 0;

  traverse(wrapper, {
    FunctionDeclaration: {
      enter(p) {
        if (p.parentPath?.isProgram()) return;
        innerFunctionDepth++;
      },
      exit(p) {
        if (p.parentPath?.isProgram()) return;
        innerFunctionDepth--;
      },
    },
    FunctionExpression: {
      enter() {
        innerFunctionDepth++;
      },
      exit() {
        innerFunctionDepth--;
      },
    },
    ObjectMethod: {
      enter() {
        innerFunctionDepth++;
      },
      exit() {
        innerFunctionDepth--;
      },
    },
    VariableDeclarator(p) {
      if (
        innerFunctionDepth === 0 &&
        t.isIdentifier(p.node.id) &&
        p.node.init &&
        t.isThisExpression(unwrapThisNode(p.node.init))
      ) {
        thisAliases.add(p.node.id.name);
      }
    },
    AwaitExpression() {
      seenAwait = true;
    },
    UpdateExpression(p) {
      if (
        innerFunctionDepth === 0 &&
        t.isMemberExpression(p.node.argument) &&
        t.isMemberExpression(p.node.argument.object) &&
        isThisOrAlias(p.node.argument.object.object) &&
        !p.node.argument.object.computed &&
        t.isIdentifier(p.node.argument.object.property, { name: 'data' })
      ) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.DIRECT_DATA_MUTATION,
          severity: 'error',
          message: 'Direct mutation of "this.data.*" is not reactive; use "this.setData()" instead',
          span,
          suggestion: 'Replace direct assignment with this.setData({ ... })',
          feature: 'script.setData',
          blocking: true,
        });
        usesThisEscape = true;
      }
    },
    OptionalMemberExpression(p) {
      if (innerFunctionDepth > 0 && t.isThisExpression(unwrapThisNode(p.node.object))) {
        return;
      }
      if (
        isThisOrAlias(p.node.object) &&
        !p.node.computed &&
        t.isIdentifier(p.node.property, { name: 'data' })
      ) {
        readsData = true;
        usesThisEscape = true;
      } else if (
        t.isMemberExpression(p.node.object) &&
        isThisOrAlias(p.node.object.object) &&
        !p.node.object.computed &&
        t.isIdentifier(p.node.object.property, { name: 'data' })
      ) {
        readsData = true;
        usesThisEscape = true;
      }
    },
    AssignmentExpression(p) {
      // Detect direct `this.data.x = ...` mutation
      if (
        innerFunctionDepth === 0 &&
        t.isMemberExpression(p.node.left) &&
        t.isMemberExpression(p.node.left.object) &&
        isThisOrAlias(p.node.left.object.object) &&
        !p.node.left.object.computed &&
        t.isIdentifier(p.node.left.object.property, { name: 'data' })
      ) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.DIRECT_DATA_MUTATION,
          severity: 'error',
          message: 'Direct mutation of "this.data.*" is not reactive; use "this.setData()" instead',
          span,
          suggestion: 'Replace direct assignment with this.setData({ ... })',
          feature: 'script.setData',
          blocking: true,
        });
        usesThisEscape = true;
      } else if (
        innerFunctionDepth === 0 &&
        t.isMemberExpression(p.node.left) &&
        isThisOrAlias(p.node.left.object) &&
        !p.node.left.computed &&
        t.isIdentifier(p.node.left.property) &&
        p.node.left.property.name !== 'data'
      ) {
        instanceFields.add(p.node.left.property.name);
      }
    },
    MemberExpression(p) {
      // Inside non-arrow nested function, raw `this` refers to inner function's `this`, not component instance!
      if (innerFunctionDepth > 0 && t.isThisExpression(unwrapThisNode(p.node.object))) {
        return;
      }
      if (!isThisOrAlias(p.node.object)) return;

      if (p.node.computed) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNRESOLVED_THIS,
          severity: 'error',
          message: 'Dynamic computed access on "this[...]" cannot be statically lowered',
          span,
          feature: 'script.this',
          blocking: true,
        });
        usesThisEscape = true;
        return;
      }

      if (!t.isIdentifier(p.node.property)) return;
      const propName = p.node.property.name;
      if (propName === 'data') {
        readsData = true;
        if (hasCompletedSetData) {
          usesThisAfterSetData = true;
        }
        if (seenAwait) {
          setDataAndAwaitInterleaved = true;
        }
        const parent = p.parentPath?.node;
        if (
          parent &&
          t.isMemberExpression(parent) &&
          parent.object === p.node &&
          !parent.computed &&
          t.isIdentifier(parent.property)
        ) {
          references.add(parent.property.name);
          globalUsage.dataReads.add(parent.property.name);
        } else {
          // Bare `this.data` (destructuring, computed access `this.data[k]`, `this.data?.x`,
          // or passing `this.data` as a value) requires store mode where `__store.read()` exists.
          usesThisEscape = true;
        }
      } else if (propName === 'properties') {
        const parent = p.parentPath?.node;
        if (
          parent &&
          t.isMemberExpression(parent) &&
          !parent.computed &&
          t.isIdentifier(parent.property)
        ) {
          references.add(parent.property.name);
        }
      } else if (
        propName !== 'setData' &&
        propName !== 'triggerEvent' &&
        propName !== 'createSelectorQuery'
      ) {
        references.add(propName);
      }
    },
    CallExpression: {
      enter(p) {
        const callee = p.node.callee;
        // Check global calls: getApp, getCurrentPages
        if (t.isIdentifier(callee)) {
          if (callee.name === 'getApp') {
            globalUsage.usesGetApp = true;
          } else if (callee.name === 'getCurrentPages') {
            globalUsage.usesGetCurrentPages = true;
          }
        }

        // Check wx.* or proven alias api.*
        const calleeObject = t.isMemberExpression(callee)
          ? unwrapThisNode(callee.object)
          : undefined;
        if (
          t.isMemberExpression(callee) &&
          calleeObject &&
          t.isIdentifier(calleeObject) &&
          wxAliases.has(calleeObject.name) &&
          !p.scope.getBinding(calleeObject.name)
        ) {
          const objectName = calleeObject.name;
          if (callee.computed) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.DYNAMIC_WX_API,
              severity: 'error',
              message: `Dynamic wx API access "${objectName}[...]" cannot be analyzed statically`,
              span,
              feature: 'api.dynamic',
              blocking: true,
            });
            apiCalls.push({
              id: createNodeId(file, span.start, 'apicall'),
              span,
              api: 'wx.<dynamic>',
              objectName,
              hasSuccess: false,
              hasFail: false,
              hasComplete: false,
              usesReturnTask: false,
              dynamic: true,
              rawCode: exprToCode(p.node),
            });
            return;
          }
          if (t.isIdentifier(callee.property)) {
            const apiName = callee.property.name;
            let hasSuccess = false;
            let hasFail = false;
            let hasComplete = false;
            const firstArg = p.node.arguments[0];
            if (firstArg && t.isObjectExpression(firstArg)) {
              for (const prop of firstArg.properties) {
                if (t.isObjectProperty(prop) || t.isObjectMethod(prop)) {
                  const key = getPropertyKeyName(prop.key, prop.computed);
                  if (key === 'success') hasSuccess = true;
                  if (key === 'fail') hasFail = true;
                  if (key === 'complete') hasComplete = true;
                }
              }
            }
            const parent = p.parentPath?.node;
            const usesReturnTask = Boolean(
              parent &&
              (t.isVariableDeclarator(parent) ||
                t.isAssignmentExpression(parent) ||
                t.isMemberExpression(parent)),
            );
            apiCalls.push({
              id: createNodeId(file, span.start, 'apicall'),
              span,
              api: `wx.${apiName}`,
              objectName,
              hasSuccess,
              hasFail,
              hasComplete,
              usesReturnTask,
              dynamic: false,
              rawCode: exprToCode(p.node),
            });
            return;
          }
        }

        if (
          innerFunctionDepth > 0 &&
          t.isMemberExpression(callee) &&
          t.isThisExpression(unwrapThisNode(callee.object))
        ) {
          return;
        }

        // Check this.setData / this.triggerEvent / this.createSelectorQuery / Object.assign(this, ...)
        if (t.isMemberExpression(callee)) {
          if (
            t.isIdentifier(callee.object, { name: 'Object' }) &&
            !callee.computed &&
            t.isIdentifier(callee.property, { name: 'assign' }) &&
            p.node.arguments[0] &&
            isThisOrAlias(p.node.arguments[0])
          ) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNRESOLVED_THIS,
              severity: 'error',
              message: 'Object.assign(this, ...) escapes static instance analysis',
              span,
              feature: 'script.this',
              blocking: true,
            });
            usesThisEscape = true;
            return;
          }

          if (isThisOrAlias(callee.object) && !callee.computed && t.isIdentifier(callee.property)) {
            const methodName = callee.property.name;
            if (methodName === 'setData') {
              writesData = true;
              inSetDataCallDepth++;
              if (seenAwait) {
                setDataAndAwaitInterleaved = true;
              }
              if (p.node.arguments.length > 1) {
                hasSetDataCallback = true;
              }
              const patchArg = p.node.arguments[0];
              if (patchArg && t.isObjectExpression(patchArg)) {
                for (const prop of patchArg.properties) {
                  if (t.isObjectProperty(prop)) {
                    const key = getPropertyKeyName(prop.key, prop.computed);
                    if (!key || key.includes('.') || key.includes('[')) {
                      hasNestedSetDataPath = true;
                    } else {
                      references.add(key);
                      globalUsage.dataWrites.add(key);
                    }
                  } else {
                    hasNestedSetDataPath = true;
                  }
                }
              } else {
                hasNestedSetDataPath = true;
              }
            } else if (methodName === 'triggerEvent') {
              const evNameArg = p.node.arguments[0];
              const evName = t.isStringLiteral(evNameArg) ? evNameArg.value : '<dynamic>';
              const detailArg = p.node.arguments[1];
              const optionsArg = p.node.arguments[2];
              let bubbles = false;
              let composed = false;
              if (optionsArg && t.isObjectExpression(optionsArg)) {
                for (const prop of optionsArg.properties) {
                  if (t.isObjectProperty(prop)) {
                    const k = getPropertyKeyName(prop.key, prop.computed);
                    if (k === 'bubbles' && t.isBooleanLiteral(prop.value))
                      bubbles = prop.value.value;
                    if (k === 'composed' && t.isBooleanLiteral(prop.value))
                      composed = prop.value.value;
                  }
                }
              }
              triggerEvents.push({
                id: createNodeId(file, span.start, 'trigger'),
                span,
                eventName: evName,
                ...(detailArg ? { detailRaw: exprToCode(detailArg) } : {}),
                bubbles,
                composed,
              });
            } else if (methodName === 'createSelectorQuery') {
              globalUsage.usesSelectorQuery = true;
            } else if (methodName === 'selectComponent' || methodName === 'selectAllComponents') {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
                severity: 'warning',
                message: `this.${methodName}() imperative child lookup has no automatic React Native equivalent`,
                span,
                suggestion:
                  'Replace imperative selectComponent with React props, callback handlers, or refs',
                feature: 'script.selectComponent',
                blocking: false,
              });
            } else if (methodName === 'getRelationNodes') {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
                severity: 'warning',
                message: 'this.getRelationNodes() has no automatic React Native equivalent',
                span,
                suggestion:
                  'Replace component relation tree queries with React Context or lifted state',
                feature: 'script.relations',
                blocking: false,
              });
            } else if (methodName === 'getOpenerEventChannel') {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
                severity: 'warning',
                message:
                  'this.getOpenerEventChannel() is not automatically simulated in React Navigation',
                span,
                suggestion:
                  'Pass callbacks or serialized params via React Navigation route params instead of EventChannel',
                feature: 'script.eventChannel',
                blocking: false,
              });
            }
          }
        }
      },
      exit(p) {
        const callee = p.node.callee;
        if (
          !(
            innerFunctionDepth > 0 &&
            t.isMemberExpression(callee) &&
            t.isThisExpression(unwrapThisNode(callee.object))
          ) &&
          t.isMemberExpression(callee) &&
          isThisOrAlias(callee.object) &&
          !callee.computed &&
          t.isIdentifier(callee.property, { name: 'setData' })
        ) {
          inSetDataCallDepth = Math.max(0, inSetDataCallDepth - 1);
          if (inSetDataCallDepth === 0) {
            hasCompletedSetData = true;
          }
        }
      },
    },
  });

  if (setDataAndAwaitInterleaved) {
    usesThisAfterSetData = true;
  }

  return {
    id: createNodeId(file, span.start, 'method'),
    span,
    name,
    body,
    params,
    paramNames,
    ...(returnType ? { returnType } : {}),
    async,
    references: [...references].sort(),
    readsData,
    writesData,
    usesThisAfterSetData,
    hasSetDataCallback,
    hasNestedSetDataPath,
    usesThisEscape,
  };
}

export function analyzeScript(source: string, file: string, ctx: CompilationContext): ScriptIR {
  let ast: t.File;
  try {
    ast = parse(source, { sourceType: 'unambiguous', plugins: ['typescript'] });
  } catch (error) {
    const pos = (error as { pos?: number }).pos ?? 0;
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_REGISTRATION,
      severity: 'error',
      blocking: true,
      feature: 'script.parse',
      message: 'Invalid script: ' + (error instanceof Error ? error.message : String(error)),
      span: { file, start: pos, end: Math.min(source.length, pos + 1) },
    });
    ast = t.file(t.program([]));
  }

  const imports: ScriptImportIR[] = [];
  const wxAliases = new Set<string>(['wx']);
  const constBindings = new Map<string, t.ObjectExpression>();
  const importBindingSource = new Map<string, string>();
  const registrations: {
    kind: ScriptIR['registration'];
    arg: t.Node | undefined;
    path: NodePath<t.CallExpression>;
  }[] = [];

  traverse(ast, {
    ImportDeclaration(p) {
      const specifiers = p.node.specifiers.map((s) => s.local.name);
      const rawSource = p.node.source.value;
      const aliasedSource = applyResolveAlias(rawSource, ctx.aliases).matched
        ? ctx.resolvePath(file, rawSource, false)
        : rawSource;
      for (const s of p.node.specifiers) {
        importBindingSource.set(s.local.name, rawSource);
      }
      imports.push({
        source: aliasedSource,
        kind: 'esm',
        specifiers,
        span: nodeSpan(p.node, file),
      });
    },
    VariableDeclarator(p) {
      // Static require('...')
      if (
        t.isCallExpression(p.node.init) &&
        t.isIdentifier(p.node.init.callee, { name: 'require' }) &&
        p.node.init.arguments[0] &&
        t.isStringLiteral(p.node.init.arguments[0])
      ) {
        const rawSrc = p.node.init.arguments[0].value;
        const src = applyResolveAlias(rawSrc, ctx.aliases).matched
          ? ctx.resolvePath(file, rawSrc, false)
          : rawSrc;
        const specifiers: string[] = [];
        if (t.isIdentifier(p.node.id)) {
          specifiers.push(p.node.id.name);
          importBindingSource.set(p.node.id.name, rawSrc);
        } else if (t.isObjectPattern(p.node.id)) {
          for (const prop of p.node.id.properties) {
            if (t.isObjectProperty(prop) && t.isIdentifier(prop.value)) {
              specifiers.push(prop.value.name);
            }
          }
        }
        imports.push({
          source: src,
          kind: 'cjs',
          specifiers,
          span: nodeSpan(p.node, file),
        });
      }

      // const api = wx
      if (
        p.scope.block.type === 'Program' &&
        t.isIdentifier(p.node.id) &&
        p.node.init &&
        t.isIdentifier(p.node.init, { name: 'wx' }) &&
        !p.scope.getBinding('wx')
      ) {
        wxAliases.add(p.node.id.name);
      }

      // Same-module const options = { ... }
      if (
        p.scope.block.type === 'Program' &&
        t.isIdentifier(p.node.id) &&
        p.node.init &&
        t.isObjectExpression(p.node.init)
      ) {
        constBindings.set(p.node.id.name, p.node.init);
      }
    },
    CallExpression(p) {
      const parent = p.parentPath;
      const isTopLevelStmt = parent?.isExpressionStatement() && parent.parentPath?.isProgram();
      const isModuleExportsAssign =
        parent?.isAssignmentExpression() &&
        parent.parentPath?.isExpressionStatement() &&
        parent.parentPath.parentPath?.isProgram();
      const isExportDefault =
        parent?.isExportDefaultDeclaration() && parent.parentPath?.isProgram();
      const isConstDecl =
        parent?.isVariableDeclarator() &&
        parent.parentPath?.isVariableDeclaration() &&
        (parent.parentPath.parentPath?.isProgram() ||
          parent.parentPath.parentPath?.isExportNamedDeclaration());
      if (!isTopLevelStmt && !isModuleExportsAssign && !isExportDefault && !isConstDecl) {
        return;
      }
      if (!t.isIdentifier(p.node.callee)) return;
      const calleeName = p.node.callee.name;
      if (!REGISTRATION_NAMES.has(calleeName)) return;
      // Ensure not locally shadowed
      if (p.scope.getBinding(calleeName)) return;

      const kind = calleeName.toLowerCase() as ScriptIR['registration'];
      registrations.push({ kind, arg: p.node.arguments[0], path: p });
    },
  });

  if (registrations.length > 1) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_REGISTRATION,
      severity: 'error',
      message:
        'Multiple Page/Component/App/Behavior registrations in a single file are not supported',
      span: nodeSpan(registrations[1]!.path.node, file),
      feature: 'script.registration',
      blocking: true,
    });
  }

  const state: StateFieldIR[] = [];
  const properties: PropertyIR[] = [];
  const methods: MethodIR[] = [];
  const lifecycle: LifecycleIR[] = [];
  const observers: ObserverIR[] = [];
  const behaviors: string[] = [];
  const apiCalls: ApiCallIR[] = [];
  const triggerEvents: TriggerEventIR[] = [];
  const instanceFields = new Set<string>();
  const globalUsage = {
    usesGetApp: false,
    usesGetCurrentPages: false,
    usesSelectorQuery: false,
    dataReads: new Set<string>(),
    dataWrites: new Set<string>(),
  };
  const externalClasses: string[] = [];
  const relations: string[] = [];
  let hasExportMethod = false;
  let isPageComponent = false;
  const componentOptions: NonNullable<ScriptIR['componentOptions']> = {};

  let registration: ScriptIR['registration'] = 'none';

  const reg = registrations[0];
  if (reg) {
    registration = reg.kind;
    let objExpr: t.ObjectExpression | undefined;
    if (reg.arg && t.isObjectExpression(reg.arg)) {
      objExpr = reg.arg;
    } else if (reg.arg && t.isIdentifier(reg.arg)) {
      objExpr = constBindings.get(reg.arg.name);
    }

    if (!objExpr) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSUPPORTED_REGISTRATION,
        severity: 'error',
        message: `${registration} registration argument must be a static object literal or local const object`,
        span: nodeSpan(reg.path.node, file),
        feature: 'script.registration',
        blocking: true,
      });
    } else {
      for (const prop of objExpr.properties) {
        const propSpan = nodeSpan(prop, file);
        if (t.isSpreadElement(prop)) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_REGISTRATION,
            severity: 'error',
            message: 'Dynamic spread inside Page/Component registration object is not supported',
            span: propSpan,
            feature: 'script.registration',
            blocking: true,
          });
          continue;
        }

        if (t.isObjectMethod(prop)) {
          const key = getPropertyKeyName(prop.key, prop.computed);
          if (!key) continue;
          const m = analyzeMethodBody(
            prop,
            key,
            file,
            ctx,
            wxAliases,
            apiCalls,
            triggerEvents,
            instanceFields,
            globalUsage,
          );
          if (registration === 'component' && key === 'export') {
            hasExportMethod = true;
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
              severity: 'warning',
              message:
                'Component export() (wx://component-export) requires manual imperative handle/ref adaptation',
              span: propSpan,
              feature: 'script.componentExport',
              blocking: false,
            });
            continue;
          }
          if (registration === 'behavior' && key === 'definitionFilter') {
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNSUPPORTED_BEHAVIOR,
              severity: 'warning',
              message:
                'Behavior definitionFilter() hook is not executed statically; verify merged behavior options manually',
              span: propSpan,
              feature: 'script.definitionFilter',
              blocking: false,
            });
            continue;
          }
          if (registration === 'page' && PAGE_LIFECYCLES.has(key)) {
            lifecycle.push({
              id: createNodeId(file, propSpan.start, 'lifecycle'),
              span: propSpan,
              name: key,
              phase: 'page',
              method: m,
            });
          } else if (registration === 'app' && APP_LIFECYCLES.has(key)) {
            lifecycle.push({
              id: createNodeId(file, propSpan.start, 'lifecycle'),
              span: propSpan,
              name: key,
              phase: 'app',
              method: m,
            });
          } else if (
            (registration === 'component' || registration === 'behavior') &&
            COMPONENT_LIFECYCLES.has(key)
          ) {
            lifecycle.push({
              id: createNodeId(file, propSpan.start, 'lifecycle'),
              span: propSpan,
              name: key,
              phase: 'component',
              method: m,
            });
          } else {
            methods.push(m);
          }
          continue;
        }

        if (!t.isObjectProperty(prop)) continue;
        const key = getPropertyKeyName(prop.key, prop.computed);
        if (!key) continue;

        if (key === 'data' && t.isObjectExpression(prop.value)) {
          for (const field of prop.value.properties) {
            if (!t.isObjectProperty(field)) continue;
            const fieldName = getPropertyKeyName(field.key, field.computed);
            if (!fieldName || !t.isExpression(field.value)) continue;
            const fSpan = nodeSpan(field, file);
            const inferred = inferTypeFromExpr(field.value);
            state.push({
              id: createNodeId(file, fSpan.start, 'state'),
              span: fSpan,
              name: fieldName,
              initializer: {
                ast: field.value,
                raw: exprToCode(field.value),
                span: nodeSpan(field.value, file),
              },
              ...(inferred !== undefined ? { typeHint: inferred } : {}),
            });
          }
          continue;
        }

        if (key === 'properties' && t.isObjectExpression(prop.value)) {
          for (const pField of prop.value.properties) {
            if (!t.isObjectProperty(pField)) continue;
            const pName = getPropertyKeyName(pField.key, pField.computed);
            if (!pName) continue;
            const pSpan = nodeSpan(pField, file);
            if (t.isObjectExpression(pField.value)) {
              const wxType: string[] = [];
              const optionalTypes: string[] = [];
              let typeNode: t.Node | undefined;
              let defaultExpr: t.Expression | undefined;
              let observerStr: string | undefined;

              for (const desc of pField.value.properties) {
                if (!t.isObjectProperty(desc) && !t.isObjectMethod(desc)) continue;
                const dKey = getPropertyKeyName(desc.key, desc.computed);
                if (dKey === 'type' && t.isObjectProperty(desc)) {
                  typeNode = desc.value;
                  wxType.push(mapWxTypeName(desc.value));
                } else if (
                  dKey === 'optionalTypes' &&
                  t.isObjectProperty(desc) &&
                  t.isArrayExpression(desc.value)
                ) {
                  for (const el of desc.value.elements) {
                    if (el) optionalTypes.push(mapWxTypeName(el));
                  }
                } else if (
                  dKey === 'value' &&
                  t.isObjectProperty(desc) &&
                  t.isExpression(desc.value)
                ) {
                  defaultExpr = desc.value;
                } else if (dKey === 'observer') {
                  if (t.isObjectProperty(desc) && t.isStringLiteral(desc.value)) {
                    observerStr = desc.value.value;
                  } else if (
                    t.isObjectMethod(desc) ||
                    (t.isObjectProperty(desc) &&
                      (t.isFunctionExpression(desc.value) ||
                        t.isArrowFunctionExpression(desc.value)))
                  ) {
                    const fnNode = t.isObjectMethod(desc) ? desc : (desc.value as t.Function);
                    const obsMethod = analyzeMethodBody(
                      fnNode,
                      `__prop_observer_${pName}`,
                      file,
                      ctx,
                      wxAliases,
                      apiCalls,
                      triggerEvents,
                      instanceFields,
                      globalUsage,
                    );
                    observers.push({
                      id: createNodeId(file, pSpan.start, 'observer'),
                      span: pSpan,
                      targets: [pName],
                      wildcard: false,
                      method: obsMethod,
                      order: observers.length,
                    });
                  }
                }
              }

              if (!defaultExpr && typeNode) {
                defaultExpr = defaultExprForWxType(typeNode);
              }
              const hasCastDefault =
                defaultExpr && (t.isTSAsExpression(defaultExpr) || t.isTSSatisfiesExpression(defaultExpr));
              const typeHint =
                (hasCastDefault ? inferTypeFromExpr(defaultExpr) : undefined) ||
                [...wxType, ...optionalTypes].filter(Boolean).join(' | ') ||
                inferTypeFromExpr(defaultExpr) ||
                'unknown';

              properties.push({
                id: createNodeId(file, pSpan.start, 'prop'),
                span: pSpan,
                name: pName,
                wxType: wxType.length > 0 ? wxType : ['unknown'],
                ...(optionalTypes.length > 0 ? { optionalTypes } : {}),
                ...(observerStr !== undefined ? { observer: observerStr } : {}),
                ...(defaultExpr
                  ? {
                      initializer: {
                        ast: defaultExpr,
                        raw: exprToCode(defaultExpr),
                        span: nodeSpan(defaultExpr, file),
                      },
                    }
                  : {}),
                typeHint,
              });
            } else {
              const mapped = mapWxTypeName(pField.value);
              const defaultInit = defaultExprForWxType(pField.value);
              properties.push({
                id: createNodeId(file, pSpan.start, 'prop'),
                span: pSpan,
                name: pName,
                wxType: [mapped],
                ...(defaultInit
                  ? {
                      initializer: {
                        ast: defaultInit,
                        raw: exprToCode(defaultInit),
                        span: pSpan,
                      },
                    }
                  : {}),
                typeHint: mapped,
              });
            }
          }
          continue;
        }

        if (key === 'methods' && t.isObjectExpression(prop.value)) {
          for (const mProp of prop.value.properties) {
            const mSpan = nodeSpan(mProp, file);
            const mName =
              t.isObjectMethod(mProp) || t.isObjectProperty(mProp)
                ? getPropertyKeyName(mProp.key, mProp.computed)
                : null;
            if (!mName) continue;
            const fnNode = t.isObjectMethod(mProp)
              ? mProp
              : t.isObjectProperty(mProp) &&
                  (t.isFunctionExpression(mProp.value) || t.isArrowFunctionExpression(mProp.value))
                ? mProp.value
                : null;
            if (!fnNode) continue;
            const m = analyzeMethodBody(
              fnNode,
              mName,
              file,
              ctx,
              wxAliases,
              apiCalls,
              triggerEvents,
              instanceFields,
              globalUsage,
            );
            // Components used as Pages in WeChat place Page lifecycles inside `methods`
            if (registration === 'component' && PAGE_LIFECYCLES.has(mName)) {
              isPageComponent = true;
              lifecycle.push({
                id: createNodeId(file, mSpan.start, 'lifecycle'),
                span: mSpan,
                name: mName,
                phase: 'page',
                method: m,
              });
            } else {
              methods.push(m);
            }
          }
          continue;
        }

        if ((key === 'lifetimes' || key === 'pageLifetimes') && t.isObjectExpression(prop.value)) {
          const phase = key === 'lifetimes' ? 'component' : 'pageLifetime';
          for (const lProp of prop.value.properties) {
            const lSpan = nodeSpan(lProp, file);
            if (t.isObjectMethod(lProp)) {
              const lName = getPropertyKeyName(lProp.key, lProp.computed);
              if (!lName) continue;
              const m = analyzeMethodBody(
                lProp,
                lName,
                file,
                ctx,
                wxAliases,
                apiCalls,
                triggerEvents,
                instanceFields,
                globalUsage,
              );
              lifecycle.push({
                id: createNodeId(file, lSpan.start, 'lifecycle'),
                span: lSpan,
                name: lName,
                phase,
                method: m,
              });
            } else if (
              t.isObjectProperty(lProp) &&
              (t.isFunctionExpression(lProp.value) || t.isArrowFunctionExpression(lProp.value))
            ) {
              const lName = getPropertyKeyName(lProp.key, lProp.computed);
              if (!lName) continue;
              const m = analyzeMethodBody(
                lProp.value,
                lName,
                file,
                ctx,
                wxAliases,
                apiCalls,
                triggerEvents,
                instanceFields,
                globalUsage,
              );
              lifecycle.push({
                id: createNodeId(file, lSpan.start, 'lifecycle'),
                span: lSpan,
                name: lName,
                phase,
                method: m,
              });
            }
          }
          continue;
        }

        if (key === 'observers' && t.isObjectExpression(prop.value)) {
          for (const oProp of prop.value.properties) {
            const oSpan = nodeSpan(oProp, file);
            const rawPattern =
              t.isObjectMethod(oProp) || t.isObjectProperty(oProp)
                ? getPropertyKeyName(oProp.key, oProp.computed)
                : null;
            if (!rawPattern) continue;
            const targets = rawPattern
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            const wildcard = targets.some((tgt) => tgt.includes('**'));
            const fnNode = t.isObjectMethod(oProp)
              ? oProp
              : t.isObjectProperty(oProp) &&
                  (t.isFunctionExpression(oProp.value) || t.isArrowFunctionExpression(oProp.value))
                ? oProp.value
                : null;
            if (!fnNode) continue;
            const obsMethod = analyzeMethodBody(
              fnNode,
              `__observer_${observers.length}`,
              file,
              ctx,
              wxAliases,
              apiCalls,
              triggerEvents,
              instanceFields,
              globalUsage,
            );
            observers.push({
              id: createNodeId(file, oSpan.start, 'observer'),
              span: oSpan,
              targets,
              wildcard,
              method: obsMethod,
              order: observers.length,
            });
          }
          continue;
        }

        if (key === 'externalClasses' && t.isArrayExpression(prop.value)) {
          for (const el of prop.value.elements) {
            if (el && t.isStringLiteral(el)) externalClasses.push(el.value);
          }
          continue;
        }

        if (key === 'options' && t.isObjectExpression(prop.value)) {
          for (const oProp of prop.value.properties) {
            if (!t.isObjectProperty(oProp)) continue;
            const oKey = getPropertyKeyName(oProp.key, oProp.computed);
            if (oKey === 'multipleSlots' && t.isBooleanLiteral(oProp.value)) {
              componentOptions.multipleSlots = oProp.value.value;
            } else if (oKey === 'addGlobalClass' && t.isBooleanLiteral(oProp.value)) {
              componentOptions.addGlobalClass = oProp.value.value;
            } else if (oKey === 'styleIsolation' && t.isStringLiteral(oProp.value)) {
              componentOptions.styleIsolation = oProp.value.value as Exclude<
                NonNullable<ScriptIR['componentOptions']>['styleIsolation'],
                undefined
              >;
            } else if (oKey === 'pureDataPattern') {
              if (t.isRegExpLiteral(oProp.value)) {
                componentOptions.pureDataPattern = oProp.value.pattern;
              } else {
                ctx.addDiagnostic({
                  code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
                  severity: 'warning',
                  message:
                    'options.pureDataPattern must be a static RegExp literal to exclude pure data fields from view contracts',
                  span: nodeSpan(oProp, file),
                  feature: 'script.pureDataPattern',
                  blocking: false,
                });
              }
            }
          }
          continue;
        }

        if (key === 'relations' && t.isObjectExpression(prop.value)) {
          for (const rProp of prop.value.properties) {
            const relPath =
              t.isObjectProperty(rProp) || t.isObjectMethod(rProp)
                ? getPropertyKeyName(rProp.key, rProp.computed)
                : null;
            if (relPath) relations.push(relPath);
          }
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
            severity: 'warning',
            message: `Component "relations" (${relations.join(', ') || 'configured'}) has no automatic React Native tree relation runtime`,
            span: propSpan,
            suggestion: 'Replace Component relations with React Context or explicit children props',
            feature: 'script.relations',
            blocking: false,
          });
          continue;
        }

        if (key === 'definitionFilter') {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_BEHAVIOR,
            severity: 'warning',
            message:
              'Behavior definitionFilter() hook is not executed statically; verify merged behavior options manually',
            span: propSpan,
            feature: 'script.definitionFilter',
            blocking: false,
          });
          continue;
        }

        if (registration === 'component' && key === 'export') {
          hasExportMethod = true;
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
            severity: 'warning',
            message:
              'Component export() (wx://component-export) requires manual imperative handle/ref adaptation',
            span: propSpan,
            feature: 'script.componentExport',
            blocking: false,
          });
          continue;
        }

        if (key === 'behaviors' && t.isArrayExpression(prop.value)) {
          for (const el of prop.value.elements) {
            if (el && t.isIdentifier(el)) {
              const modSrc = importBindingSource.get(el.name);
              behaviors.push(modSrc ?? el.name);
            } else if (el && t.isStringLiteral(el)) {
              behaviors.push(el.value);
            } else if (el) {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNSUPPORTED_BEHAVIOR,
                severity: 'error',
                message: 'Dynamic behavior entry in behaviors array is not supported',
                span: propSpan,
                feature: 'script.behaviors',
                blocking: true,
              });
            }
          }
          continue;
        }

        // Top-level function property on Page/Component
        if (t.isFunctionExpression(prop.value) || t.isArrowFunctionExpression(prop.value)) {
          const m = analyzeMethodBody(
            prop.value,
            key,
            file,
            ctx,
            wxAliases,
            apiCalls,
            triggerEvents,
            instanceFields,
            globalUsage,
          );
          if (registration === 'component' && key === 'export') {
            hasExportMethod = true;
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
              severity: 'warning',
              message:
                'Component export() (wx://component-export) requires manual imperative handle/ref adaptation',
              span: propSpan,
              feature: 'script.componentExport',
              blocking: false,
            });
            continue;
          }
          if (registration === 'behavior' && key === 'definitionFilter') {
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNSUPPORTED_BEHAVIOR,
              severity: 'warning',
              message:
                'Behavior definitionFilter() hook is not executed statically; verify merged behavior options manually',
              span: propSpan,
              feature: 'script.definitionFilter',
              blocking: false,
            });
            continue;
          }
          if (registration === 'page' && PAGE_LIFECYCLES.has(key)) {
            lifecycle.push({
              id: createNodeId(file, propSpan.start, 'lifecycle'),
              span: propSpan,
              name: key,
              phase: 'page',
              method: m,
            });
          } else if (registration === 'app' && APP_LIFECYCLES.has(key)) {
            lifecycle.push({
              id: createNodeId(file, propSpan.start, 'lifecycle'),
              span: propSpan,
              name: key,
              phase: 'app',
              method: m,
            });
          } else if (
            (registration === 'component' || registration === 'behavior') &&
            COMPONENT_LIFECYCLES.has(key)
          ) {
            lifecycle.push({
              id: createNodeId(file, propSpan.start, 'lifecycle'),
              span: propSpan,
              name: key,
              phase: 'component',
              method: m,
            });
          } else {
            methods.push(m);
          }
        }
      }
    }
  }

  // Check prop vs state name collision (§6.6)
  const propNames = new Set(properties.map((p) => p.name));
  for (const s of state) {
    if (propNames.has(s.name)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.PROP_STATE_CONFLICT,
        severity: 'error',
        message: `Field "${s.name}" is declared in both properties and data`,
        span: s.span,
        suggestion: 'Rename either the property or the internal data field',
        feature: 'script.state',
        blocking: true,
      });
    }
  }

  // Determine stateMode (§6.3)
  const stateModeReasons: string[] = [];
  const declaredStateNames = new Set(state.map((s) => s.name));
  const declaredPropNames = new Set(properties.map((p) => p.name));
  const allMethods = [...methods, ...lifecycle.map((l) => l.method)];
  for (const m of allMethods) {
    if (m.usesThisAfterSetData)
      stateModeReasons.push(`Method "${m.name}" reads this.data after setData or across await`);
    if (m.hasSetDataCallback) stateModeReasons.push(`Method "${m.name}" uses setData callback`);
    if (m.hasNestedSetDataPath)
      stateModeReasons.push(`Method "${m.name}" uses nested or dynamic setData path`);
    if (m.usesThisEscape) stateModeReasons.push(`Method "${m.name}" uses dynamic or escaping this`);
  }
  for (const key of globalUsage.dataWrites) {
    if (!declaredStateNames.has(key)) {
      stateModeReasons.push(`setData updates undeclared or property field "${key}"`);
      break;
    }
  }
  for (const key of globalUsage.dataReads) {
    if (!declaredStateNames.has(key) && !declaredPropNames.has(key)) {
      stateModeReasons.push(`Reads undeclared this.data field "${key}"`);
      break;
    }
  }
  if (observers.length > 0) stateModeReasons.push('Component defines property/data observers');
  if (behaviors.length > 0) stateModeReasons.push('Component uses behaviors');
  if (registration === 'app' || registration === 'behavior')
    stateModeReasons.push(`Registration kind "${registration}" uses store`);
  if (globalUsage.usesGetApp || globalUsage.usesGetCurrentPages || globalUsage.usesSelectorQuery) {
    stateModeReasons.push('Uses WeChat instance/app global APIs');
  }
  if (properties.some((p) => p.observer !== undefined)) {
    stateModeReasons.push('Property defines observer');
  }

  let stateMode: ScriptIR['stateMode'];
  if (ctx.options.stateMode === 'hooks') {
    if (stateModeReasons.length > 0) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.HOOKS_MODE_INCOMPATIBLE,
        severity: 'error',
        message: `Cannot force stateMode="hooks": ${stateModeReasons.join('; ')}`,
        span: { file, start: 0, end: 0 },
        suggestion: 'Use stateMode: "auto" or "store"',
        feature: 'script.stateMode',
        blocking: true,
      });
      stateMode = 'unresolved';
    } else {
      stateMode = 'hooks';
    }
  } else if (ctx.options.stateMode === 'store') {
    stateMode = 'store';
  } else {
    stateMode = stateModeReasons.length === 0 ? 'hooks' : 'store';
  }

  return {
    registration,
    original: ast,
    source: file,
    state,
    properties,
    methods,
    lifecycle,
    observers,
    behaviors,
    apiCalls,
    triggerEvents,
    instanceFields: [...instanceFields].sort(),
    imports,
    usesGetApp: globalUsage.usesGetApp,
    usesGetCurrentPages: globalUsage.usesGetCurrentPages,
    usesSelectorQuery: globalUsage.usesSelectorQuery,
    ...(externalClasses.length > 0 ? { externalClasses } : {}),
    ...(hasExportMethod ? { hasExportMethod } : {}),
    ...(isPageComponent ? { isPageComponent } : {}),
    ...(relations.length > 0 ? { relations } : {}),
    ...(Object.keys(componentOptions).length > 0 ? { componentOptions } : {}),
    stateMode,
    stateModeReasons,
  };
}
