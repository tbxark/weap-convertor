import _traverse from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import {
  DiagnosticCodes,
  toPascalCase,
  type ApiRule,
  type CompilationContext,
  type ComponentIR,
  type MethodIR,
  type RouteIR,
  type ScriptIR,
  type SourceTsConfigFlags,
} from '@weapp-convertor/core';
import type { RuntimeTemplateId } from '@weapp-convertor/runtime';
import { formatTypeScript } from './format.js';
import {
  lowerNativeNavigation,
  NATIVE_NAVIGATION_KEY,
  NAVIGATION_ID,
  REACT_NAVIGATION_NATIVE_VERSION,
  type NativeNavigationContext,
} from './native-navigation.js';
import { BUILTIN_API_RULES } from './registry.js';
import { hasTemplateModelBindings, toExternalClassPropName } from './types-codegen.js';

const PAGE_EVENT_HOOKS = new Set(['onPullDownRefresh', 'onReachBottom', 'onPageScroll']);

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

export interface ControllerCodegenResult {
  hookCode?: string;
  indexCode: string;
  usedRuntimeTemplates: Set<RuntimeTemplateId>;
  usedCapabilities: Map<string, { rule: ApiRule; count: number }>;
}

function getPropKey(key: t.Node, computed: boolean): string | null {
  if (!computed && t.isIdentifier(key)) return key.name;
  if (t.isStringLiteral(key)) return key.value;
  return null;
}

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

function fieldsRefCurrent(): t.MemberExpression {
  return t.memberExpression(t.identifier('fieldsRef'), t.identifier('current'));
}

function buildStateSetterNames(
  stateNames: readonly string[],
  propNames: ReadonlySet<string>,
  methodNames: ReadonlySet<string>,
  stateFieldNames: ReadonlySet<string>,
): Map<string, string> {
  const reserved = new Set<string>([
    ...propNames,
    ...methodNames,
    ...stateFieldNames,
    'store',
    'data',
    'props',
    'fieldsRef',
    '__setModelValue',
  ]);
  const result = new Map<string, string>();
  for (const name of stateNames) {
    const base = `set${toPascalCase(name)}`;
    let candidate = base;
    if (reserved.has(candidate)) {
      let suffix = 1;
      do {
        candidate = `__${base}${suffix === 1 ? '' : suffix}`;
        suffix++;
      } while (reserved.has(candidate));
    }
    reserved.add(candidate);
    result.set(name, candidate);
  }
  return result;
}

function lifecycleParamBinding(
  param: t.FunctionParameter | undefined,
): t.Identifier | t.ObjectPattern | t.ArrayPattern | undefined {
  if (!param) return undefined;
  let target: t.Node = param;
  if (t.isAssignmentPattern(target)) target = target.left;
  if (t.isIdentifier(target)) return t.identifier(target.name);
  if (t.isObjectPattern(target) || t.isArrayPattern(target)) {
    const cloned = t.cloneNode(target, true);
    delete (cloned as { typeAnnotation?: unknown }).typeAnnotation;
    return cloned;
  }
  return undefined;
}

function fieldsRefDeclaration(): t.Statement {
  const useRefCall = t.callExpression(t.identifier('useRef'), [t.objectExpression([])]);
  useRefCall.typeArguments = t.tsTypeParameterInstantiation([
    t.tsTypeReference(
      t.identifier('Record'),
      t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsAnyKeyword()]),
    ),
  ]);
  return t.variableDeclaration('const', [
    t.variableDeclarator(t.identifier('fieldsRef'), useRefCall),
  ]);
}

function expressionReferencesAnyName(expr: t.Expression, names: ReadonlySet<string>): boolean {
  let found = false;
  const dummy = t.file(t.program([t.expressionStatement(t.cloneNode(expr, true))]));
  traverse(dummy, {
    Identifier(p) {
      if (!found && p.isReferencedIdentifier() && names.has(p.node.name)) {
        found = true;
        p.stop();
      }
    },
  });
  return found;
}

function renameShadowedStateBindings(
  wrapper: t.File,
  stateNames: ReadonlySet<string>,
): void {
  const renamedScopes = new WeakSet<object>();
  const pickTempName = (scope: { hasBinding(n: string): boolean }, base: string): string => {
    let candidate = `_${base}`;
    let idx = 2;
    while (scope.hasBinding(candidate) || stateNames.has(candidate)) {
      candidate = `_${base}${idx}`;
      idx++;
    }
    return candidate;
  };
  const fnDecl = wrapper.program.body[0];
  traverse(wrapper, {
    Scope(p) {
      if (renamedScopes.has(p.scope)) return;
      renamedScopes.add(p.scope);
      for (const [name, binding] of Object.entries(p.scope.bindings)) {
        if (!stateNames.has(name)) continue;
        if (p.node === fnDecl && binding.kind === 'param') continue;
        p.scope.rename(name, pickTempName(p.scope, name));
      }
    },
  });
}

function lowerMethodStatements(
  method: MethodIR,
  script: ScriptIR,
  mode: 'hooks' | 'store',
  ctx: CompilationContext,
  pluginApiRules: ReadonlyMap<string, ApiRule> | undefined,
  adapterImports: Map<string, Set<string>>,
  usedTemplates: Set<RuntimeTemplateId>,
  usedCapabilities: Map<string, { rule: ApiRule; count: number }>,
  needsWxmlEventType: { value: boolean },
  usesAppContext: { value: boolean },
  usesInstanceFields: { value: boolean },
  propNames: ReadonlySet<string>,
  stateNames: ReadonlySet<string>,
  methodNames: ReadonlySet<string>,
  stateSetterNames: ReadonlyMap<string, string>,
  native?: NativeNavigationContext,
): { statements: t.Statement[]; deps: string[]; hasPropsRef: boolean } {
  const clonedBody = method.body.map((s) => t.cloneNode(s, true));
  const wrapper = t.file(
    t.program([
      t.functionDeclaration(
        t.identifier('__fn__'),
        method.params.map((param) => t.cloneNode(param, true)),
        t.blockStatement(clonedBody),
      ),
    ]),
  );

  const deps = new Set<string>();
  let hasPropsRef = false;
  const wxAliases = new Set(['wx', ...script.apiCalls.map((call) => call.objectName)]);

  if (mode === 'hooks') {
    renameShadowedStateBindings(wrapper, stateNames);
  }

  // Track `const self = this` aliases and explicit `this as any` casts
  const thisAliases = new Set<string>();
  const thisAnyAliases = new Set<string>();
  const isThis = (node: t.Node): boolean => {
    const unwrapped = unwrapThisNode(node);
    return (
      t.isThisExpression(unwrapped) ||
      (t.isIdentifier(unwrapped) && thisAliases.has(unwrapped.name))
    );
  };
  const isThisAny = (node: t.Node): boolean =>
    node !== unwrapThisNode(node) || (t.isIdentifier(node) && thisAnyAliases.has(node.name));

  const touchChecks = new Map<string, t.Expression>();
  let innerFnDepth = 0;

  const lowerApiRuleCall = (p: { node: t.CallExpression; parentPath: { isExpressionStatement(): boolean; replaceWith(n: t.Node): void }; replaceWith(n: t.Node): void; scope: { hasBinding(n: string): boolean } }, propName: string): void => {
    const apiName = `wx.${propName}`;
    const builtin = BUILTIN_API_RULES[apiName];
    const group = builtin?.capabilities[0]?.split('.')[0] ?? '';
    const rule =
      ctx.options.capabilities?.[apiName] === false ||
      ctx.options.capabilities?.[group] === false
        ? undefined
        : (pluginApiRules?.get(apiName) ?? builtin);
    if (native && builtin?.adapterTemplate === 'adapters/navigation') {
      // Only the builtin bridge adapter has known semantics; capability switches, providers
      // and plugin rules must win over native lowering.
      const overridden =
        rule?.support !== 'adapter' ||
        rule.adapterTemplate !== 'adapters/navigation' ||
        rule.importFrom !== undefined;
      const lowered = overridden
        ? ({
            kind: 'fallback',
            reason: 'the capability is disabled or overridden by a provider or plugin',
          } as const)
        : p.scope.hasBinding(NAVIGATION_ID)
          ? ({
              kind: 'fallback',
              reason: `"${NAVIGATION_ID}" is declared in the method`,
            } as const)
          : lowerNativeNavigation(
              apiName,
              p.node.arguments,
              p.parentPath.isExpressionStatement(),
              native,
            );
      if (lowered.kind !== 'fallback') {
        const names = adapterImports.get(NATIVE_NAVIGATION_KEY) ?? new Set<string>();
        for (const name of lowered.imports) names.add(name);
        adapterImports.set(NATIVE_NAVIGATION_KEY, names);
        deps.add(NAVIGATION_ID);
        usedCapabilities.set(apiName, {
          rule: {
            name: apiName,
            support: 'native',
            capabilities: builtin.capabilities,
            dependencies: { '@react-navigation/native': REACT_NAVIGATION_NATIVE_VERSION },
          },
          count: (usedCapabilities.get(apiName)?.count ?? 0) + 1,
        });
        if (lowered.kind === 'statement') p.parentPath.replaceWith(lowered.node);
        else p.replaceWith(lowered.node);
        return;
      }
      ctx.addDiagnostic({
        code: DiagnosticCodes.COMPAT_FALLBACK,
        severity: 'info',
        message: `${apiName} keeps the navigation adapter under the native strategy: ${lowered.reason}`,
        span: method.span,
        feature: 'strategy.compat',
        blocking: false,
      });
    }
    if (!rule || rule.support === 'manual' || rule.support === 'unsupported') {
      const isManual = rule?.support === 'manual';
      ctx.addDiagnostic({
        code: isManual
          ? DiagnosticCodes.MISSING_NATIVE_PROVIDER
          : DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
        severity: 'error',
        message:
          rule?.note ??
          `WeChat API "${apiName}" requires manual migration or provider configuration`,
        span: method.span,
        feature: `api.${apiName}`,
        blocking: true,
      });
      if (ctx.options.mode === 'best-effort') {
        const helper = 'manual' + toPascalCase(propName);
        const key = '../../custom/adapters/' + helper;
        adapterImports.set(key, new Set([helper]));
        p.node.callee = t.identifier(helper);
      }
      if (!rule)
        usedCapabilities.set(apiName, {
          rule: { name: apiName, support: 'manual', capabilities: [], dependencies: {} },
          count: (usedCapabilities.get(apiName)?.count ?? 0) + 1,
        });
      if (rule) {
        const existing = usedCapabilities.get(apiName);
        usedCapabilities.set(apiName, {
          rule: { ...rule, dependencies: {} },
          count: (existing?.count ?? 0) + 1,
        });
      }
      return;
    }

    const existing = usedCapabilities.get(apiName);
    usedCapabilities.set(apiName, { rule, count: (existing?.count ?? 0) + 1 });

    if (rule.importFrom && rule.helperCall) {
      const key = 'external:' + rule.importFrom;
      const names = adapterImports.get(key) ?? new Set<string>();
      names.add(rule.helperCall);
      adapterImports.set(key, names);
      p.node.callee = t.identifier(rule.helperCall);
      return;
    }
    if (rule.adapterTemplate && rule.helperCall) {
      const tplId = rule.adapterTemplate as RuntimeTemplateId;
      usedTemplates.add(tplId);
      const set = adapterImports.get(tplId) ?? new Set();
      set.add(rule.helperCall);
      adapterImports.set(tplId, set);
      p.replaceWith(t.callExpression(t.identifier(rule.helperCall), p.node.arguments));
    }
  };

  traverse(wrapper, {
    FunctionDeclaration: {
      enter(p) {
        if (!p.parentPath?.isProgram()) innerFnDepth++;
      },
      exit(p) {
        if (!p.parentPath?.isProgram()) innerFnDepth--;
      },
    },
    FunctionExpression: {
      enter() {
        innerFnDepth++;
      },
      exit() {
        innerFnDepth--;
      },
    },
    ObjectMethod: {
      enter() {
        innerFnDepth++;
      },
      exit() {
        innerFnDepth--;
      },
    },
    VariableDeclarator(p) {
      if (
        innerFnDepth === 0 &&
        t.isIdentifier(p.node.id) &&
        p.node.init &&
        t.isThisExpression(unwrapThisNode(p.node.init))
      ) {
        thisAliases.add(p.node.id.name);
        if (p.node.init !== unwrapThisNode(p.node.init)) {
          thisAnyAliases.add(p.node.id.name);
        }
        usesInstanceFields.value = true;
        p.node.init = fieldsRefCurrent();
      }
    },
    ThisExpression(p) {
      if (innerFnDepth > 0) return;
      usesInstanceFields.value = true;
      p.replaceWith(fieldsRefCurrent());
    },
    UnaryExpression(p) {
      if (p.node.operator !== 'typeof') return;
      const arg = unwrapThisNode(p.node.argument);
      const stringAsString = (value: string) =>
        t.tsAsExpression(t.stringLiteral(value), t.tsStringKeyword());
      if (t.isIdentifier(arg, { name: 'wx' }) && !p.scope.getBinding('wx')) {
        p.replaceWith(stringAsString('object'));
        return;
      }
      if (
        t.isIdentifier(arg, { name: 'getCurrentPages' }) &&
        !p.scope.getBinding('getCurrentPages')
      ) {
        p.replaceWith(stringAsString('function'));
        return;
      }
      if (t.isMemberExpression(arg) && !p.scope.getBinding('wx')) {
        const obj = unwrapThisNode(arg.object);
        if (t.isIdentifier(obj, { name: 'wx' }) && !arg.computed && t.isIdentifier(arg.property)) {
          p.replaceWith(stringAsString('function'));
        }
      }
    },
    CallExpression(p) {
      const callee = p.node.callee;

      if (
        t.isIdentifier(callee, { name: 'getCurrentPages' }) &&
        !p.scope.getBinding('getCurrentPages')
      ) {
        usedTemplates.add('adapters/navigation');
        const names = adapterImports.get('adapters/navigation') ?? new Set<string>();
        names.add('currentPages');
        adapterImports.set('adapters/navigation', names);
        p.replaceWith(t.callExpression(t.identifier('currentPages'), []));
        return;
      }
      // getApp()
      if (t.isIdentifier(callee, { name: 'getApp' }) && !p.scope.getBinding('getApp')) {
        usesAppContext.value = true;
        usedTemplates.add('adapters/app');
        p.replaceWith(t.identifier('appInstance'));
        return;
      }

      // wx.* API calls (including `(wx as any).foo`)
      const calleeObject = t.isMemberExpression(callee) ? unwrapThisNode(callee.object) : undefined;
      if (
        t.isMemberExpression(callee) &&
        calleeObject &&
        t.isIdentifier(calleeObject) &&
        wxAliases.has(calleeObject.name) &&
        !p.scope.getBinding(calleeObject.name) &&
        !callee.computed &&
        t.isIdentifier(callee.property)
      ) {
        lowerApiRuleCall(p, callee.property.name);
        return;
      }

      if (
        innerFnDepth > 0 &&
        t.isMemberExpression(callee) &&
        t.isThisExpression(unwrapThisNode(callee.object))
      ) {
        return;
      }

      // Built-in WeChat Page/Component instance methods
      if (
        t.isMemberExpression(callee) &&
        isThis(callee.object) &&
        !callee.computed &&
        t.isIdentifier(callee.property)
      ) {
        const instMethod = callee.property.name;
        if (instMethod === 'selectComponent') {
          p.replaceWith(t.tsAsExpression(t.nullLiteral(), t.tsAnyKeyword()));
          return;
        }
        if (instMethod === 'selectAllComponents') {
          p.replaceWith(t.tsAsExpression(t.arrayExpression([]), t.tsArrayType(t.tsAnyKeyword())));
          return;
        }
        if (instMethod === 'getOpenerEventChannel') {
          const restParam = t.restElement(t.identifier('_args'));
          restParam.typeAnnotation = t.tsTypeAnnotation(t.tsArrayType(t.tsAnyKeyword()));
          const noopFn = t.arrowFunctionExpression([restParam], t.identifier('undefined'));
          p.replaceWith(
            t.tsAsExpression(
              t.objectExpression(
                ['emit', 'on', 'once', 'off'].map((k) =>
                  t.objectProperty(t.identifier(k), t.cloneNode(noopFn, true)),
                ),
              ),
              t.tsAnyKeyword(),
            ),
          );
          return;
        }
        if (
          instMethod === 'createSelectorQuery' ||
          instMethod === 'createIntersectionObserver'
        ) {
          lowerApiRuleCall(p, instMethod);
          return;
        }
      }

      // this.triggerEvent('name', detail)
      if (
        t.isMemberExpression(callee) &&
        isThis(callee.object) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: 'triggerEvent' })
      ) {
        hasPropsRef = true;
        const evArg = p.node.arguments[0];
        const detailArg = p.node.arguments[1];
        if (evArg && t.isStringLiteral(evArg)) {
          const handlerProp = `on${toPascalCase(evArg.value)}`;
          deps.add(`props.${handlerProp}`);
          p.replaceWith(
            t.optionalCallExpression(
              t.memberExpression(t.identifier('props'), t.identifier(handlerProp)),
              detailArg && t.isExpression(detailArg) ? [detailArg] : [],
              true,
            ),
          );
        }
        return;
      }

      // this.setData(...)
      if (
        t.isMemberExpression(callee) &&
        isThis(callee.object) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: 'setData' })
      ) {
        if (mode === 'store') {
          const args = p.node.arguments;
          p.replaceWith(
            t.callExpression(
              t.memberExpression(t.identifier('__store'), t.identifier('patch')),
              args,
            ),
          );
          return;
        }

        // hooks mode: transform `{ count: this.data.count + 1 }` -> `setCount(previous => previous + 1)`
        const patchArg = p.node.arguments[0];
        if (patchArg && t.isObjectExpression(patchArg)) {
          const calls: t.Statement[] = [];
          for (const prop of patchArg.properties) {
            if (!t.isObjectProperty(prop)) continue;
            const fieldName = getPropKey(prop.key, prop.computed);
            if (!fieldName || !t.isExpression(prop.value)) continue;
            const setterName = stateSetterNames.get(fieldName) ?? `set${toPascalCase(fieldName)}`;

            const updaterParam = method.paramNames.includes('previous') ? '__prev' : 'previous';
            // Check if value expression references `this.data.<fieldName>`
            let selfRefCount = 0;
            const clonedVal = t.cloneNode(prop.value, true);
            const valFile = t.file(t.program([t.expressionStatement(clonedVal)]));
            traverse(valFile, {
              MemberExpression(mp) {
                if (
                  t.isMemberExpression(mp.node.object) &&
                  isThis(mp.node.object.object) &&
                  !mp.node.object.computed &&
                  t.isIdentifier(mp.node.object.property, { name: 'data' }) &&
                  !mp.node.computed &&
                  t.isIdentifier(mp.node.property, { name: fieldName })
                ) {
                  selfRefCount++;
                  mp.replaceWith(t.identifier(updaterParam));
                } else if (
                  t.isMemberExpression(mp.node.object) &&
                  isThis(mp.node.object.object) &&
                  !mp.node.object.computed &&
                  t.isIdentifier(mp.node.object.property, { name: 'data' }) &&
                  !mp.node.computed &&
                  t.isIdentifier(mp.node.property)
                ) {
                  const other = mp.node.property.name;
                  if (propNames.has(other)) {
                    hasPropsRef = true;
                    deps.add(`props.${other}`);
                    mp.replaceWith(t.memberExpression(t.identifier('props'), t.identifier(other)));
                  } else {
                    deps.add(other);
                    mp.replaceWith(t.identifier(other));
                  }
                }
              },
            });

            const finalExpr = (valFile.program.body[0] as t.ExpressionStatement).expression;
            if (selfRefCount > 0) {
              calls.push(
                t.expressionStatement(
                  t.callExpression(t.identifier(setterName), [
                    t.arrowFunctionExpression([t.identifier(updaterParam)], finalExpr),
                  ]),
                ),
              );
            } else {
              calls.push(
                t.expressionStatement(t.callExpression(t.identifier(setterName), [finalExpr])),
              );
            }
          }

          if (p.parentPath?.isExpressionStatement() && calls.length > 0) {
            p.parentPath.replaceWithMultiple(calls);
          } else if (calls.length === 1 && t.isExpressionStatement(calls[0])) {
            p.replaceWith(calls[0].expression);
          } else if (calls.length > 1) {
            p.replaceWith(
              t.callExpression(t.arrowFunctionExpression([], t.blockStatement(calls)), []),
            );
          }
        }
        return;
      }

      // this.someMethod(...)
      if (
        t.isMemberExpression(callee) &&
        isThis(callee.object) &&
        !callee.computed &&
        t.isIdentifier(callee.property) &&
        methodNames.has(callee.property.name)
      ) {
        const methodName = callee.property.name;
        const localBinding = p.scope.getBinding(methodName);
        if (localBinding) {
          let localName = `__local_${methodName}`;
          let suffix = 2;
          while (localBinding.scope.hasBinding(localName)) {
            localName = `__local_${methodName}_${suffix++}`;
          }
          localBinding.scope.rename(methodName, localName);
        }
        deps.add(methodName);
        p.node.callee = t.identifier(methodName);
      }
    },
    MemberExpression(p) {
      const { object, property } = p.node;
      if (
        innerFnDepth === 0 &&
        t.isIdentifier(property) &&
        t.isMemberExpression(object) &&
        object.computed &&
        t.isNumericLiteral(object.property, { value: 0 }) &&
        t.isMemberExpression(object.object) &&
        t.isIdentifier(object.object.object, { name: method.paramNames[0] ?? '' }) &&
        t.isIdentifier(object.object.property) &&
        ['touches', 'changedTouches'].includes(object.object.property.name)
      ) {
        touchChecks.set(object.object.property.name, t.cloneNode(object));
      }
      if (t.matchesPattern(p.node, 'wx.env.USER_DATA_PATH') && !p.scope.getBinding('wx')) {
        const rule = pluginApiRules?.get('wx.env.USER_DATA_PATH');
        if (rule?.support === 'adapter') {
          usedTemplates.add('adapters/transfer');
          const set = adapterImports.get('adapters/transfer') ?? new Set<string>();
          set.add('USER_DATA_PATH');
          adapterImports.set('adapters/transfer', set);
          usedCapabilities.set(rule.name, { rule, count: 1 });
          p.replaceWith(t.identifier('USER_DATA_PATH'));
          return;
        }
      }
      if (
        !p.node.computed &&
        t.isIdentifier(p.node.property) &&
        t.isIdentifier(unwrapThisNode(p.node.object)) &&
        wxAliases.has((unwrapThisNode(p.node.object) as t.Identifier).name) &&
        !p.scope.getBinding((unwrapThisNode(p.node.object) as t.Identifier).name) &&
        !(p.parentPath?.isAssignmentExpression() && p.parentPath.node.left === p.node)
      ) {
        const apiName = 'wx.' + p.node.property.name;
        const rule = pluginApiRules?.get(apiName) ?? BUILTIN_API_RULES[apiName];
        if (rule?.support === 'adapter' && rule.helperCall) {
          if (rule.adapterTemplate) usedTemplates.add(rule.adapterTemplate as RuntimeTemplateId);
          const tplId = rule.adapterTemplate;
          const key = rule.importFrom
            ? 'external:' + rule.importFrom
            : (tplId as string | undefined);
          if (key) {
            const names = adapterImports.get(key) ?? new Set<string>();
            names.add(rule.helperCall);
            adapterImports.set(key, names);
          }
          usedCapabilities.set(apiName, {
            rule,
            count: (usedCapabilities.get(apiName)?.count ?? 0) + 1,
          });
          p.replaceWith(t.identifier(rule.helperCall));
          return;
        }
      }
      if (innerFnDepth > 0 && t.isThisExpression(unwrapThisNode(p.node.object))) return;

      // this.data.foo -> store.read().foo (store) or foo / props.foo (hooks)
      if (
        t.isMemberExpression(p.node.object) &&
        isThis(p.node.object.object) &&
        !p.node.object.computed &&
        t.isIdentifier(p.node.object.property, { name: 'data' }) &&
        !p.node.computed &&
        t.isIdentifier(p.node.property)
      ) {
        const key = p.node.property.name;
        if (mode === 'store') {
          const readCall: t.Expression = t.callExpression(
            t.memberExpression(t.identifier('__store'), t.identifier('read')),
            [],
          );
          const readObj: t.Expression =
            (propNames.has(key) || stateNames.has(key)) && !isThisAny(p.node.object.object)
              ? readCall
              : t.tsAsExpression(
                  readCall,
                  t.tsTypeReference(
                    t.identifier('Record'),
                    t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsAnyKeyword()]),
                  ),
                );
          p.replaceWith(t.memberExpression(readObj, t.identifier(key)));
        } else {
          if (propNames.has(key)) {
            hasPropsRef = true;
            deps.add(`props.${key}`);
            p.replaceWith(t.memberExpression(t.identifier('props'), t.identifier(key)));
          } else if (stateNames.has(key)) {
            deps.add(key);
            p.replaceWith(t.identifier(key));
          } else {
            deps.add(key);
            p.replaceWith(t.identifier(key));
          }
        }
        return;
      }

      // Bare `this.data`
      if (
        isThis(p.node.object) &&
        !p.node.computed &&
        t.isIdentifier(p.node.property, { name: 'data' })
      ) {
        if (mode === 'store') {
          p.replaceWith(
            t.callExpression(t.memberExpression(t.identifier('__store'), t.identifier('read')), []),
          );
        }
        return;
      }

      // this.properties.foo -> props.foo
      if (
        t.isMemberExpression(p.node.object) &&
        isThis(p.node.object.object) &&
        !p.node.object.computed &&
        t.isIdentifier(p.node.object.property, { name: 'properties' }) &&
        !p.node.computed &&
        t.isIdentifier(p.node.property)
      ) {
        hasPropsRef = true;
        deps.add(`props.${p.node.property.name}`);
        p.replaceWith(
          t.memberExpression(t.identifier('props'), t.identifier(p.node.property.name)),
        );
        return;
      }

      // Other this.<field> accesses are non-reactive instance fields shared across renders.
      if (isThis(p.node.object) && !p.node.computed && t.isIdentifier(p.node.property)) {
        const propName = p.node.property.name;
        if (propName === 'properties') {
          hasPropsRef = true;
          p.replaceWith(t.identifier('props'));
          return;
        }
        if (methodNames.has(propName)) {
          p.replaceWith(t.identifier(propName));
          return;
        }
        usesInstanceFields.value = true;
        const memberExpr = t.memberExpression(fieldsRefCurrent(), t.identifier(propName));
        if (p.parentPath.isCallExpression() && p.parentPath.node.callee === p.node) {
          p.parentPath.replaceWith(
            t.optionalCallExpression(memberExpr, p.parentPath.node.arguments, true),
          );
        } else {
          p.replaceWith(memberExpr);
        }
      }
    },
  });

  // Check if any parameter is untyped -> annotate with unknown or WxmlEvent
  const firstParam = method.params[0];
  const firstParamTarget =
    firstParam && t.isAssignmentPattern(firstParam) ? firstParam.left : firstParam;
  if (firstParamTarget && t.isIdentifier(firstParamTarget) && !firstParamTarget.typeAnnotation) {
    needsWxmlEventType.value = true;
  }

  const fnDecl = wrapper.program.body[0] as t.FunctionDeclaration;
  for (const touch of touchChecks.values())
    fnDecl.body.body.unshift(t.ifStatement(t.unaryExpression('!', touch), t.returnStatement()));
  return {
    statements: fnDecl.body.body,
    deps: [...deps].sort(),
    hasPropsRef,
  };
}

function buildEventTypeAnnotation(eventParamType: string | undefined): t.TSType {
  const valueTypes: Record<string, t.TSType> = {
    'WxmlEvent<{ value: string }>': t.tsStringKeyword(),
    'WxmlEvent<{ value: number }>': t.tsNumberKeyword(),
    'WxmlEvent<{ value: boolean }>': t.tsBooleanKeyword(),
    'WxmlEvent<{ value: string[] }>': t.tsArrayType(t.tsStringKeyword()),
  };
  const valueType = eventParamType && valueTypes[eventParamType];
  if (valueType) {
    return t.tsTypeReference(
      t.identifier('WxmlEvent'),
      t.tsTypeParameterInstantiation([
        t.tsTypeLiteral([
          t.tsPropertySignature(t.identifier('value'), t.tsTypeAnnotation(valueType)),
        ]),
      ]),
    );
  }
  return t.tsTypeReference(t.identifier('WxmlEvent'));
}

function inferParamDefaultType(node: t.Node | null | undefined): t.TSType | undefined {
  if (!node) return undefined;
  if (t.isStringLiteral(node)) return t.tsStringKeyword();
  if (t.isNumericLiteral(node)) return t.tsNumberKeyword();
  if (t.isBooleanLiteral(node)) return t.tsBooleanKeyword();
  if (t.isNullLiteral(node)) return t.tsAnyKeyword();
  return undefined;
}

function buildTypedParams(
  method: MethodIR,
  isEventOrLifecycle: 'event' | 'lifecycle',
  eventParamType?: string,
): t.FunctionParameter[] {
  const paramType = (idx: number, defaultNode?: t.Node | null): t.TSType => {
    if (isEventOrLifecycle === 'event' && idx === 0 && eventParamType !== undefined)
      return buildEventTypeAnnotation(eventParamType);
    return inferParamDefaultType(defaultNode) ?? t.tsUnknownKeyword();
  };
  return method.params.map((p, idx) => {
    const cloned = t.cloneNode(p, true);
    if (t.isIdentifier(cloned) && !cloned.typeAnnotation) {
      cloned.typeAnnotation = t.tsTypeAnnotation(paramType(idx));
    } else if (t.isAssignmentPattern(cloned)) {
      if (t.isIdentifier(cloned.left) && !cloned.left.typeAnnotation) {
        const inferred = paramType(idx, cloned.right);
        if (!t.isTSUnknownKeyword(inferred)) {
          cloned.left.typeAnnotation = t.tsTypeAnnotation(inferred);
        }
      }
    } else if ((t.isObjectPattern(cloned) || t.isArrayPattern(cloned)) && !cloned.typeAnnotation) {
      cloned.typeAnnotation = t.tsTypeAnnotation(t.tsAnyKeyword());
    } else if (t.isRestElement(cloned)) {
      if (t.isIdentifier(cloned.argument) && !cloned.argument.typeAnnotation) {
        cloned.argument.typeAnnotation = t.tsTypeAnnotation(t.tsArrayType(t.tsUnknownKeyword()));
      }
    }
    return cloned;
  });
}

export async function generateControllerAndIndex(opts: {
  component: ComponentIR;
  ctx: CompilationContext;
  runtimeRelDir: string;
  pluginApiRules?: ReadonlyMap<string, ApiRule>;
  hasSlots: boolean;
  usesSafeArea?: boolean;
  /** App routes, used by the native strategy to resolve navigation targets. */
  routes?: readonly RouteIR[];
  sourceTsConfig?: SourceTsConfigFlags;
}): Promise<ControllerCodegenResult> {
  const { component, ctx, runtimeRelDir, pluginApiRules, hasSlots, usesSafeArea = false } = opts;
  const pascal = toPascalCase(component.name);
  const usedRuntimeTemplates = new Set<RuntimeTemplateId>();
  const usedCapabilities = new Map<string, { rule: ApiRule; count: number }>();

  const script = component.script;
  const needsDynamicLayoutProp = ctx.options.rpxMode === 'prop';
  const usesWindowDimensions = ctx.options.rpxMode === 'responsive';

  // View-only mode (no script or migration === 'view')
  if (!script || ctx.options.migration === 'view') {
    const imports: string[] = [];
    if (usesWindowDimensions) {
      imports.push("import { useMemo } from 'react';");
      imports.push("import { useWindowDimensions } from 'react-native';");
    } else {
      imports.push("import { useMemo } from 'react';");
    }
    if (usesSafeArea) {
      imports.push("import { useSafeAreaInsets } from 'react-native-safe-area-context';");
    }
    imports.push(`import { ${pascal}View } from './${pascal}View';`);
    imports.push("import { createStyles } from './styles';");
    imports.push(`import type { ${pascal}ViewProps } from './types';`);

    const widthSource =
      ctx.options.rpxMode === 'fixed'
        ? String(ctx.options.fixedWidth ?? ctx.options.designWidth)
        : ctx.options.rpxMode === 'prop'
          ? `props.layoutWidth ?? ${ctx.options.designWidth}`
          : 'width';

    const containerPropsType =
      ctx.options.rpxMode === 'prop'
        ? `Omit<${pascal}ViewProps, 'styles' | 'layoutWidth'> & { layoutWidth?: number }`
        : `Omit<${pascal}ViewProps, 'styles' | 'layoutWidth'>`;

    const styleArgs = usesSafeArea
      ? `${widthSource}, ${usesWindowDimensions ? 'height' : widthSource}, insets`
      : `${widthSource}${usesWindowDimensions ? ', height' : ''}`;
    const styleDeps = [
      ...(usesWindowDimensions ? ['width', 'height'] : []),
      ...(!usesWindowDimensions && ctx.options.rpxMode === 'prop' ? ['props.layoutWidth'] : []),
      ...(usesSafeArea ? ['insets'] : []),
    ].join(', ');

    const lines = [
      ...imports,
      '',
      `export default function ${pascal}(props: ${containerPropsType}) {`,
      ...(usesWindowDimensions ? ['  const { width,height } = useWindowDimensions();'] : []),
      ...(usesSafeArea ? ['  const insets = useSafeAreaInsets();'] : []),
      `  const styles = useMemo(() => createStyles(${styleArgs}), [${styleDeps}]);`,
      `  return <${pascal}View {...props} styles={styles} layoutWidth={${widthSource}} />;`,
      '}',
      '',
    ];

    return {
      indexCode: await formatTypeScript(lines.join('\n'), 'index.tsx'),
      usedRuntimeTemplates,
      usedCapabilities,
    };
  }

  const stateMode = script.stateMode === 'hooks' ? 'hooks' : 'store';
  const propNames = new Set(script.properties.map((p) => p.name));
  const stateNames = new Set(script.state.map((s) => s.name));
  const methodNames = new Set(script.methods.map((m) => m.name));
  const nativeNavigation: NativeNavigationContext | undefined =
    ctx.options.strategy === 'native'
      ? {
          routes: opts.routes ?? [],
          reserved: new Set([...propNames, ...stateNames, ...methodNames]),
        }
      : undefined;
  const adapterImports = new Map<string, Set<string>>();
  const needsWxmlEventType = { value: false };
  const usesAppContext = { value: false };
  const usesInstanceFields = { value: false };
  const stateSetterNames = buildStateSetterNames(
    script.state.map((s) => s.name),
    propNames,
    methodNames,
    stateNames,
  );

  const hookStatements: t.Statement[] = [];
  let hookTakesProps = false;

  const collectPageEventCallbacks = (
    targetReactHooks: Set<string>,
    mode: 'hooks' | 'store',
  ): { names: string[]; takesProps: boolean } => {
    const names: string[] = [];
    let takesProps = false;
    for (const lc of script.lifecycle) {
      if (!PAGE_EVENT_HOOKS.has(lc.name)) continue;
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
        severity: 'warning',
        message: `Page "${component.name}" defines ${lc.name}(); exported from use${pascal}() for RN RefreshControl / ScrollView integration`,
        span: lc.span,
        feature: 'page.events',
        blocking: false,
      });
      targetReactHooks.add('useCallback');
      const lowered = lowerMethodStatements(
        lc.method,
        script,
        mode,
        ctx,
        pluginApiRules,
        adapterImports,
        usedRuntimeTemplates,
        usedCapabilities,
        needsWxmlEventType,
        usesAppContext,
        usesInstanceFields,
        propNames,
        stateNames,
        methodNames,
        stateSetterNames,

        nativeNavigation,
      );
      if (lowered.hasPropsRef) takesProps = true;
      const params = buildTypedParams(lc.method, 'lifecycle');
      const deps =
        mode === 'store'
          ? [t.identifier('__store'), ...(lowered.hasPropsRef ? [t.identifier('props')] : [])]
          : lowered.deps.map((d) =>
              d.startsWith('props.')
                ? t.memberExpression(t.identifier('props'), t.identifier(d.slice(6)))
                : t.identifier(d),
            );
      hookStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(lc.name),
            t.callExpression(t.identifier('useCallback'), [
              t.arrowFunctionExpression(
                params,
                t.blockStatement(lowered.statements),
                lc.method.async,
              ),
              t.arrayExpression(deps),
            ]),
          ),
        ]),
      );
      names.push(lc.name);
    }
    return { names, takesProps };
  };

  const emitMountEffects = (targetReactHooks: Set<string>, mode: 'hooks' | 'store'): boolean => {
    let takesProps = false;
    const pageEvents = script.lifecycle.filter(
      (l) =>
        ctx.options.migration === 'project' &&
        (l.phase === 'pageLifetime' ||
          (component.kind === 'page' &&
            ['onLoad', 'onShow', 'onReady', 'onHide', 'onUnload', 'onResize'].includes(l.name))),
    );
    if (pageEvents.length) {
      adapterImports.set('adapters/lifecycle', new Set(['usePageLifecycle']));
      usedRuntimeTemplates.add('adapters/lifecycle');
      const groupedCallbacks = new Map<
        string,
        { param: ReturnType<typeof lifecycleParamBinding>; stmts: t.Statement[]; async: boolean }
      >();
      for (const lc of pageEvents) {
        const name = lc.phase === 'pageLifetime' ? 'on' + toPascalCase(lc.name) : lc.name;
        const lowered = lowerMethodStatements(
          lc.method,
          script,
          mode,
          ctx,
          pluginApiRules,
          adapterImports,
          usedRuntimeTemplates,
          usedCapabilities,
          needsWxmlEventType,
          usesAppContext,
          usesInstanceFields,
          propNames,
          stateNames,
          methodNames,
          stateSetterNames,

          nativeNavigation,
        );
        if (lowered.hasPropsRef) takesProps = true;
        const param = lifecycleParamBinding(lc.method.params[0]);
        if (name === 'onLoad' && param) {
          takesProps = true;
          const route = t.optionalMemberExpression(
            t.identifier('props'),
            t.identifier('route'),
            false,
            true,
          );
          const params = t.optionalMemberExpression(route, t.identifier('params'), false, true);
          lowered.statements.unshift(
            t.variableDeclaration('const', [
              t.variableDeclarator(
                param,
                t.logicalExpression('??', params, t.objectExpression([])),
              ),
            ]),
          );
        }
        const existing = groupedCallbacks.get(name);
        if (existing) {
          existing.stmts.push(...lowered.statements);
          existing.async = existing.async || lc.method.async;
          if (!existing.param && param) existing.param = param;
        } else {
          groupedCallbacks.set(name, {
            param,
            stmts: [...lowered.statements],
            async: lc.method.async,
          });
        }
      }
      const callbacks = [...groupedCallbacks.entries()].map(([name, entry]) =>
        t.objectProperty(
          t.identifier(name),
          t.arrowFunctionExpression(
            name === 'onResize' && entry.param ? [entry.param] : [],
            t.blockStatement(entry.stmts),
            entry.async,
          ),
        ),
      );
      hookStatements.push(
        t.expressionStatement(
          t.callExpression(t.identifier('usePageLifecycle'), [t.objectExpression(callbacks)]),
        ),
      );
    }
    const remaining = script.lifecycle.filter((l) => !pageEvents.includes(l));
    const mountOrder: Record<string, number> = {
      created: 0,
      attached: 1,
      onLoad: 2,
      ready: 3,
      onReady: 3,
    };
    const mountLifecycles = remaining
      .filter((l) => Object.prototype.hasOwnProperty.call(mountOrder, l.name))
      .sort((a, b) => (mountOrder[a.name] ?? 9) - (mountOrder[b.name] ?? 9));
    const unmountLifecycles = remaining.filter((l) => ['detached', 'onUnload'].includes(l.name));
    if (mountLifecycles.length === 0 && unmountLifecycles.length === 0) return takesProps;
    targetReactHooks.add('useEffect');
    const mountStmts: t.Statement[] = [];
    for (const lc of mountLifecycles) {
      const lowered = lowerMethodStatements(
        lc.method,
        script,
        mode,
        ctx,
        pluginApiRules,
        adapterImports,
        usedRuntimeTemplates,
        usedCapabilities,
        needsWxmlEventType,
        usesAppContext,
        usesInstanceFields,
        propNames,
        stateNames,
        methodNames,
        stateSetterNames,

        nativeNavigation,
      );
      if (lowered.hasPropsRef) takesProps = true;
      const onLoadParam = lifecycleParamBinding(lc.method.params[0]);
      if (lc.name === 'onLoad' && onLoadParam) {
        const initExpr =
          component.kind === 'page'
            ? t.logicalExpression(
                '??',
                t.optionalMemberExpression(
                  t.optionalMemberExpression(
                    t.identifier('props'),
                    t.identifier('route'),
                    false,
                    true,
                  ),
                  t.identifier('params'),
                  false,
                  true,
                ),
                t.objectExpression([]),
              )
            : t.objectExpression([]);
        if (component.kind === 'page') takesProps = true;
        mountStmts.push(
          t.variableDeclaration('const', [t.variableDeclarator(onLoadParam, initExpr)]),
        );
      }
      // Each lifecycle has its own locals and return value. Effects cannot return promises.
      const run = t.arrowFunctionExpression(
        [],
        t.blockStatement(lowered.statements),
        lc.method.async,
      );
      mountStmts.push(t.expressionStatement(t.callExpression(run, [])));
    }

    if (unmountLifecycles.length > 0) {
      const cleanupStmts: t.Statement[] = [];
      for (const lc of unmountLifecycles) {
        const lowered = lowerMethodStatements(
          lc.method,
          script,
          mode,
          ctx,
          pluginApiRules,
          adapterImports,
          usedRuntimeTemplates,
          usedCapabilities,
          needsWxmlEventType,
          usesAppContext,
          usesInstanceFields,
          propNames,
          stateNames,
          methodNames,
          stateSetterNames,

          nativeNavigation,
        );
        if (lowered.hasPropsRef) takesProps = true;
        const run = t.arrowFunctionExpression(
          [],
          t.blockStatement(lowered.statements),
          lc.method.async,
        );
        cleanupStmts.push(t.expressionStatement(t.callExpression(run, [])));
      }
      mountStmts.push(
        t.returnStatement(t.arrowFunctionExpression([], t.blockStatement(cleanupStmts))),
      );
    }

    const effectDeps = mode === 'store' ? [t.identifier('__store')] : [];
    hookStatements.push(
      t.expressionStatement(
        t.callExpression(t.identifier('useEffect'), [
          t.arrowFunctionExpression([], t.blockStatement(mountStmts)),
          t.arrayExpression(effectDeps),
        ]),
      ),
    );
    return takesProps;
  };

  if (stateMode === 'hooks') {
    const reactHooks = new Set<string>(['useCallback', 'useState']);
    const hoistedInitDecls: t.Statement[] = [];
    const hoistedInitNames = new Map<string, string>();
    const loosenStringState =
      opts.sourceTsConfig?.strict === false || opts.sourceTsConfig?.noImplicitAny === false;
    for (const s of script.state) {
      if (s.initializer && expressionReferencesAnyName(s.initializer.ast, stateNames)) {
        const initVar = `__init_${s.name}`;
        hoistedInitNames.set(s.name, initVar);
        hoistedInitDecls.push(
          t.variableDeclaration('const', [
            t.variableDeclarator(t.identifier(initVar), t.cloneNode(s.initializer.ast, true)),
          ]),
        );
      }
    }
    for (const s of script.state) {
      const setterName = stateSetterNames.get(s.name) ?? `set${toPascalCase(s.name)}`;
      const hoistedVar = hoistedInitNames.get(s.name);
      const initExpr = hoistedVar
        ? t.identifier(hoistedVar)
        : s.initializer
          ? t.cloneNode(s.initializer.ast, true)
          : t.identifier('undefined');
      const useStateCall = t.callExpression(t.identifier('useState'), [initExpr]);
      // Widen literals whose inferred type would be too narrow (`[]`, `{}`, `null`),
      // and string literals when migrating non-strict TS projects that assign union strings.
      const widened =
        s.typeHint === 'any[]' || s.typeHint === 'unknown[]'
          ? t.tsArrayType(t.tsAnyKeyword())
          : s.typeHint === 'null'
            ? t.tsAnyKeyword()
            : s.typeHint?.startsWith('Record<')
              ? t.tsTypeReference(
                  t.identifier('Record'),
                  t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsAnyKeyword()]),
                )
              : loosenStringState && s.initializer && t.isStringLiteral(s.initializer.ast)
                ? t.tsAnyKeyword()
                : undefined;
      if (widened) useStateCall.typeArguments = t.tsTypeParameterInstantiation([widened]);
      hookStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.arrayPattern([t.identifier(s.name), t.identifier(setterName)]),
            useStateCall,
          ),
        ]),
      );
    }

    for (const m of script.methods) {
      const lowered = lowerMethodStatements(
        m,
        script,
        'hooks',
        ctx,
        pluginApiRules,
        adapterImports,
        usedRuntimeTemplates,
        usedCapabilities,
        needsWxmlEventType,
        usesAppContext,
        usesInstanceFields,
        propNames,
        stateNames,
        methodNames,
        stateSetterNames,

        nativeNavigation,
      );
      if (lowered.hasPropsRef) hookTakesProps = true;
      const contractHandler = component.contract.handlers.find((h) => h.name === m.name);
      const params = buildTypedParams(m, 'event', contractHandler?.eventParamType);
      const arrow = t.arrowFunctionExpression(
        params,
        t.blockStatement(lowered.statements),
        m.async,
      );
      if (m.returnType) arrow.returnType = t.cloneNode(m.returnType, true);
      const depArray = t.arrayExpression(
        lowered.deps.map((d) => {
          if (d.startsWith('props.')) {
            return t.memberExpression(t.identifier('props'), t.identifier(d.slice(6)));
          }
          return t.identifier(d);
        }),
      );
      hookStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(m.name),
            // A later method is still in its temporal dead zone during render.
            lowered.deps.some((dep) => methodNames.has(dep))
              ? arrow
              : t.callExpression(t.identifier('useCallback'), [arrow, depArray]),
          ),
        ]),
      );
    }

    const pageEvents = collectPageEventCallbacks(reactHooks, 'hooks');
    if (pageEvents.takesProps) hookTakesProps = true;
    if (emitMountEffects(reactHooks, 'hooks')) hookTakesProps = true;

    const usesModelBindings = hasTemplateModelBindings(component.template);
    if (usesModelBindings) {
      const branches: t.Statement[] = [];
      for (const s of script.state) {
        const setterName = stateSetterNames.get(s.name) ?? `set${toPascalCase(s.name)}`;
        const tsType =
          s.typeHint === 'string'
            ? t.tsStringKeyword()
            : s.typeHint === 'number'
              ? t.tsNumberKeyword()
              : s.typeHint === 'boolean'
                ? t.tsBooleanKeyword()
                : s.typeHint === 'unknown[]'
                  ? t.tsArrayType(t.tsUnknownKeyword())
                  : t.tsNeverKeyword();
        const valExpr = t.tsAsExpression(t.identifier('value'), tsType);
        branches.push(
          t.ifStatement(
            t.binaryExpression('===', t.identifier('path'), t.stringLiteral(s.name)),
            t.blockStatement([
              t.expressionStatement(t.callExpression(t.identifier(setterName), [valExpr])),
              t.returnStatement(),
            ]),
          ),
        );
      }
      const pathParam = t.identifier('path');
      pathParam.typeAnnotation = t.tsTypeAnnotation(t.tsStringKeyword());
      const valParam = t.identifier('value');
      valParam.typeAnnotation = t.tsTypeAnnotation(t.tsUnknownKeyword());
      hookStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier('__setModelValue'),
            t.callExpression(t.identifier('useCallback'), [
              t.arrowFunctionExpression([pathParam, valParam], t.blockStatement(branches)),
              t.arrayExpression([]),
            ]),
          ),
        ]),
      );
    }

    // Return object
    const returnProps = [
      ...script.state.map((s) =>
        t.objectProperty(t.identifier(s.name), t.identifier(s.name), false, true),
      ),
      ...script.methods.map((m) =>
        t.objectProperty(t.identifier(m.name), t.identifier(m.name), false, true),
      ),
      ...(usesModelBindings
        ? [
            t.objectProperty(
              t.identifier('__setModelValue'),
              t.identifier('__setModelValue'),
              false,
              true,
            ),
          ]
        : []),
      ...pageEvents.names.map((n) =>
        t.objectProperty(t.identifier(n), t.identifier(n), false, true),
      ),
    ];
    hookStatements.push(t.returnStatement(t.objectExpression(returnProps)));

    if (usesInstanceFields.value) {
      reactHooks.add('useRef');
      hookStatements.unshift(fieldsRefDeclaration());
    }

    const hookImports: t.Statement[] = [];
    hookImports.push(
      t.importDeclaration(
        [...reactHooks].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral('react'),
      ),
    );
    if (needsWxmlEventType.value) {
      usedRuntimeTemplates.add('wxml');
      const wxmlImp = t.importDeclaration(
        [t.importSpecifier(t.identifier('WxmlEvent'), t.identifier('WxmlEvent'))],
        t.stringLiteral(`${runtimeRelDir}/wxml`),
      );
      wxmlImp.importKind = 'type';
      hookImports.push(wxmlImp);
    }
    if (usesAppContext.value) {
      hookImports.push(
        t.importDeclaration(
          [t.importSpecifier(t.identifier('useAppInstance'), t.identifier('useAppInstance'))],
          t.stringLiteral(`${runtimeRelDir}/adapters/app`),
        ),
      );
    }
    for (const [tplId, names] of [...adapterImports.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      hookImports.push(
        t.importDeclaration(
          [...names].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
          t.stringLiteral(
            tplId.startsWith('external:') ? tplId.slice(9) : `${runtimeRelDir}/${tplId}`,
          ),
        ),
      );
    }
    if (hookTakesProps || script.properties.length > 0 || script.triggerEvents.length > 0) {
      const typesImp = t.importDeclaration(
        [t.importSpecifier(t.identifier(`${pascal}Props`), t.identifier(`${pascal}Props`))],
        t.stringLiteral('./types'),
      );
      typesImp.importKind = 'type';
      hookImports.push(typesImp);
    }

    const hookParams: t.Identifier[] = [];
    if (hookTakesProps) {
      const pId = t.identifier('props');
      pId.typeAnnotation = t.tsTypeAnnotation(t.tsTypeReference(t.identifier(`${pascal}Props`)));
      hookParams.push(pId);
    }

    const navigationStmts = adapterImports.has(NATIVE_NAVIGATION_KEY)
      ? [
          t.variableDeclaration('const', [
            t.variableDeclarator(
              t.identifier(NAVIGATION_ID),
              t.callExpression(t.identifier('useNavigation'), []),
            ),
          ]),
        ]
      : [];
    const bodyStmts = usesAppContext.value
      ? [
          t.variableDeclaration('const', [
            t.variableDeclarator(
              t.identifier('appInstance'),
              t.callExpression(t.identifier('useAppInstance'), []),
            ),
          ]),
          ...hookStatements,
        ]
      : hookStatements;

    const hookFn = t.exportNamedDeclaration(
      t.functionDeclaration(
        t.identifier(`use${pascal}`),
        hookParams,
        t.blockStatement([...navigationStmts, ...bodyStmts]),
      ),
    );
    const hookRaw = generate(t.program([...hookImports, ...hoistedInitDecls, hookFn])).code;
    const hookCode = await formatTypeScript(hookRaw, `use${pascal}.ts`);

    const indexCode = await generateContainerIndex({
      component,
      pascal,
      stateMode: 'hooks',
      hookTakesProps,
      hasSlots,
      needsDynamicLayoutProp,
      usesWindowDimensions,
      usesSafeArea,
      ctx,
    });

    return { hookCode, indexCode, usedRuntimeTemplates, usedCapabilities };
  }

  // STORE MODE
  usedRuntimeTemplates.add('path');
  usedRuntimeTemplates.add('state');
  usedRuntimeTemplates.add('useInstance');

  const reactHooks = new Set<string>(['useCallback', 'useEffect']);
  const initFields: t.ObjectProperty[] = [
    ...script.properties.map((p) => {
      const fallback = p.initializer
        ? t.isNullLiteral(p.initializer.ast)
          ? t.tsAsExpression(t.cloneNode(p.initializer.ast, true), t.tsAnyKeyword())
          : t.cloneNode(p.initializer.ast, true)
        : undefined;
      return t.objectProperty(
        t.identifier(p.name),
        fallback
          ? t.logicalExpression(
              '??',
              t.memberExpression(t.identifier('props'), t.identifier(p.name)),
              fallback,
            )
          : t.memberExpression(t.identifier('props'), t.identifier(p.name)),
      );
    }),
    ...script.state.map((s) =>
      t.objectProperty(
        t.identifier(s.name),
        s.initializer ? t.cloneNode(s.initializer.ast, true) : t.identifier('undefined'),
      ),
    ),
  ];

  const observerRegs: t.ObjectExpression[] = [];
  const propertyObserverProps: t.ObjectProperty[] = [];

  for (const obs of script.observers) {
    const lowered = lowerMethodStatements(
      obs.method,
      script,
      'store',
      ctx,
      pluginApiRules,
      adapterImports,
      usedRuntimeTemplates,
      usedCapabilities,
      needsWxmlEventType,
      usesAppContext,
      usesInstanceFields,
      propNames,
      stateNames,
      methodNames,
      stateSetterNames,

      nativeNavigation,
    );
    if (lowered.hasPropsRef) hookTakesProps = true;
    if (obs.method.name.startsWith('__prop_observer_') && obs.targets.length === 1) {
      const propName = obs.targets[0]!;
      const params = buildTypedParams(obs.method, 'lifecycle');
      propertyObserverProps.push(
        t.objectProperty(
          t.identifier(propName),
          t.arrowFunctionExpression(params, t.blockStatement(lowered.statements), obs.method.async),
        ),
      );
    } else {
      const params = buildTypedParams(obs.method, 'lifecycle');
      observerRegs.push(
        t.objectExpression([
          t.objectProperty(
            t.identifier('targets'),
            t.arrayExpression(obs.targets.map((tgt) => t.stringLiteral(tgt))),
          ),
          t.objectProperty(t.identifier('wildcard'), t.booleanLiteral(obs.wildcard)),
          t.objectProperty(
            t.identifier('handler'),
            t.arrowFunctionExpression(
              params,
              t.blockStatement(lowered.statements),
              obs.method.async,
            ),
          ),
        ]),
      );
    }
  }

  for (const p of script.properties) {
    if (!p.observer) continue;
    const targetMethod = script.methods.find((m) => m.name === p.observer);
    if (!targetMethod) continue;
    const lowered = lowerMethodStatements(
      targetMethod,
      script,
      'store',
      ctx,
      pluginApiRules,
      adapterImports,
      usedRuntimeTemplates,
      usedCapabilities,
      needsWxmlEventType,
      usesAppContext,
      usesInstanceFields,
      propNames,
      stateNames,
      methodNames,
      stateSetterNames,

      nativeNavigation,
    );
    if (lowered.hasPropsRef) hookTakesProps = true;
    const params = buildTypedParams(targetMethod, 'lifecycle');
    propertyObserverProps.push(
      t.objectProperty(
        t.identifier(p.name),
        t.arrowFunctionExpression(
          params,
          t.blockStatement(lowered.statements),
          targetMethod.async,
        ),
      ),
    );
  }

  const useInstanceArgs: t.Expression[] = [
    t.arrowFunctionExpression([], t.objectExpression(initFields)),
  ];
  if (observerRegs.length > 0 || propertyObserverProps.length > 0) {
    useInstanceArgs.push(
      observerRegs.length > 0
        ? t.arrowFunctionExpression([t.identifier('__store')], t.arrayExpression(observerRegs))
        : t.identifier('undefined'),
    );
  }
  if (propertyObserverProps.length > 0) {
    useInstanceArgs.push(
      t.arrowFunctionExpression(
        [t.identifier('__store')],
        t.objectExpression(propertyObserverProps),
      ),
    );
  }
  const useInstanceCall = t.callExpression(t.identifier('useInstance'), useInstanceArgs);

  hookStatements.push(
    t.variableDeclaration('const', [
      t.variableDeclarator(
        t.objectPattern([
          t.objectProperty(t.identifier('store'), t.identifier('__store'), false, false),
          t.objectProperty(t.identifier('data'), t.identifier('data'), false, true),
        ]),
        useInstanceCall,
      ),
    ]),
  );

  // Sync only changed incoming props into store via useEffect (avoiding fresh []/{} defaults
  // clobbering internal state or spuriously triggering observers on mount / unrelated updates).
  if (script.properties.length > 0) {
    hookTakesProps = true;
    reactHooks.add('useRef');
    const initPrevObj = t.objectExpression(
      script.properties.map((p) =>
        t.objectProperty(
          t.identifier(p.name),
          t.memberExpression(t.identifier('props'), t.identifier(p.name)),
        ),
      ),
    );
    const prevPropsDecl = t.variableDeclaration('const', [
      t.variableDeclarator(
        t.identifier('__prevPropsRef'),
        t.callExpression(t.identifier('useRef'), [initPrevObj]),
      ),
    ]);
    const patchStatements: t.Statement[] = [
      t.variableDeclaration('const', [
        t.variableDeclarator(
          Object.assign(t.identifier('__patch'), {
            typeAnnotation: t.tsTypeAnnotation(
              t.tsTypeReference(
                t.identifier('Record'),
                t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsUnknownKeyword()]),
              ),
            ),
          }),
          t.objectExpression([]),
        ),
      ]),
    ];
    for (const p of script.properties) {
      const nextExpr = t.memberExpression(t.identifier('props'), t.identifier(p.name));
      const prevExpr = t.memberExpression(
        t.memberExpression(t.identifier('__prevPropsRef'), t.identifier('current')),
        t.identifier(p.name),
      );
      const valExpr = p.initializer
        ? t.logicalExpression('??', nextExpr, t.cloneNode(p.initializer.ast, true))
        : nextExpr;
      patchStatements.push(
        t.ifStatement(
          t.unaryExpression(
            '!',
            t.callExpression(t.memberExpression(t.identifier('Object'), t.identifier('is')), [
              t.cloneNode(nextExpr, true),
              prevExpr,
            ]),
          ),
          t.blockStatement([
            t.expressionStatement(
              t.assignmentExpression('=', t.cloneNode(prevExpr, true), t.cloneNode(nextExpr, true)),
            ),
            t.expressionStatement(
              t.assignmentExpression(
                '=',
                t.memberExpression(t.identifier('__patch'), t.identifier(p.name)),
                valExpr,
              ),
            ),
          ]),
        ),
      );
    }
    patchStatements.push(
      t.ifStatement(
        t.binaryExpression(
          '>',
          t.memberExpression(
            t.callExpression(t.memberExpression(t.identifier('Object'), t.identifier('keys')), [
              t.identifier('__patch'),
            ]),
            t.identifier('length'),
          ),
          t.numericLiteral(0),
        ),
        t.blockStatement([
          t.expressionStatement(
            t.callExpression(
              t.memberExpression(t.identifier('__store'), t.identifier('updateProps')),
              [t.identifier('__patch')],
            ),
          ),
        ]),
      ),
    );
    const propDeps = script.properties.map((p) =>
      t.memberExpression(t.identifier('props'), t.identifier(p.name)),
    );
    hookStatements.push(
      prevPropsDecl,
      t.expressionStatement(
        t.callExpression(t.identifier('useEffect'), [
          t.arrowFunctionExpression([], t.blockStatement(patchStatements)),
          t.arrayExpression([t.identifier('__store'), ...propDeps]),
        ]),
      ),
    );
  }

  for (const m of script.methods) {
    const lowered = lowerMethodStatements(
      m,
      script,
      'store',
      ctx,
      pluginApiRules,
      adapterImports,
      usedRuntimeTemplates,
      usedCapabilities,
      needsWxmlEventType,
      usesAppContext,
      usesInstanceFields,
      propNames,
      stateNames,
      methodNames,
      stateSetterNames,

      nativeNavigation,
    );
    if (lowered.hasPropsRef) hookTakesProps = true;
    const contractHandler = component.contract.handlers.find((h) => h.name === m.name);
    const params = buildTypedParams(m, 'event', contractHandler?.eventParamType);
    const methodArrow = t.arrowFunctionExpression(
      params,
      t.blockStatement(lowered.statements),
      m.async,
    );
    if (m.returnType) methodArrow.returnType = t.cloneNode(m.returnType, true);
    hookStatements.push(
      t.variableDeclaration('const', [
        t.variableDeclarator(
          t.identifier(m.name),
          t.callExpression(t.identifier('useCallback'), [
            methodArrow,
            t.arrayExpression([
              t.identifier('__store'),
              ...(lowered.hasPropsRef ? [t.identifier('props')] : []),
            ]),
          ]),
        ),
      ]),
    );
  }

  const pageEvents = collectPageEventCallbacks(reactHooks, 'store');
  if (pageEvents.takesProps) hookTakesProps = true;
  if (emitMountEffects(reactHooks, 'store')) hookTakesProps = true;

  const usesModelBindings = hasTemplateModelBindings(component.template);
  if (usesModelBindings) {
    const pathParam = t.identifier('path');
    pathParam.typeAnnotation = t.tsTypeAnnotation(t.tsStringKeyword());
    const valParam = t.identifier('value');
    valParam.typeAnnotation = t.tsTypeAnnotation(t.tsUnknownKeyword());
    hookStatements.push(
      t.variableDeclaration('const', [
        t.variableDeclarator(
          t.identifier('__setModelValue'),
          t.callExpression(t.identifier('useCallback'), [
            t.arrowFunctionExpression(
              [pathParam, valParam],
              t.blockStatement([
                t.expressionStatement(
                  t.callExpression(
                    t.memberExpression(t.identifier('__store'), t.identifier('patch')),
                    [
                      t.objectExpression([
                        t.objectProperty(t.identifier('path'), t.identifier('value'), true),
                      ]),
                    ],
                  ),
                ),
              ]),
            ),
            t.arrayExpression([t.identifier('__store')]),
          ]),
        ),
      ]),
    );
  }

  hookStatements.push(
    t.returnStatement(
      t.objectExpression([
        t.objectProperty(
          t.identifier('data'),
          t.tsAsExpression(
            t.identifier('data'),
            t.tsIndexedAccessType(
              t.tsTypeReference(t.identifier(`${pascal}ViewProps`)),
              t.tsLiteralType(t.stringLiteral('data')),
            ),
          ),
          false,
          false,
        ),
        ...script.methods.map((m) =>
          t.objectProperty(t.identifier(m.name), t.identifier(m.name), false, true),
        ),
        ...(usesModelBindings
          ? [
              t.objectProperty(
                t.identifier('__setModelValue'),
                t.identifier('__setModelValue'),
                false,
                true,
              ),
            ]
          : []),
        ...pageEvents.names.map((n) =>
          t.objectProperty(t.identifier(n), t.identifier(n), false, true),
        ),
      ]),
    ),
  );

  if (usesInstanceFields.value) {
    reactHooks.add('useRef');
    hookStatements.unshift(fieldsRefDeclaration());
  }

  const hookImports: t.Statement[] = [
    t.importDeclaration(
      [...reactHooks].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
      t.stringLiteral('react'),
    ),
    t.importDeclaration(
      [t.importSpecifier(t.identifier('useInstance'), t.identifier('useInstance'))],
      t.stringLiteral(`${runtimeRelDir}/useInstance`),
    ),
  ];

  if (needsWxmlEventType.value) {
    usedRuntimeTemplates.add('wxml');
    const wxmlImp = t.importDeclaration(
      [t.importSpecifier(t.identifier('WxmlEvent'), t.identifier('WxmlEvent'))],
      t.stringLiteral(`${runtimeRelDir}/wxml`),
    );
    wxmlImp.importKind = 'type';
    hookImports.push(wxmlImp);
  }
  if (usesAppContext.value) {
    hookImports.push(
      t.importDeclaration(
        [t.importSpecifier(t.identifier('useAppInstance'), t.identifier('useAppInstance'))],
        t.stringLiteral(`${runtimeRelDir}/adapters/app`),
      ),
    );
  }
  for (const [tplId, names] of [...adapterImports.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    hookImports.push(
      t.importDeclaration(
        [...names].sort().map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
        t.stringLiteral(
          tplId.startsWith('external:') ? tplId.slice(9) : `${runtimeRelDir}/${tplId}`,
        ),
      ),
    );
  }
  const typeNames = [
    `${pascal}ViewProps`,
    ...(hookTakesProps || script.properties.length > 0 || script.triggerEvents.length > 0
      ? [`${pascal}Props`]
      : []),
  ];
  const typesImp = t.importDeclaration(
    typeNames.map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
    t.stringLiteral('./types'),
  );
  typesImp.importKind = 'type';
  hookImports.push(typesImp);

  const hookParams: t.Identifier[] = [];
  if (hookTakesProps) {
    const pId = t.identifier('props');
    pId.typeAnnotation = t.tsTypeAnnotation(t.tsTypeReference(t.identifier(`${pascal}Props`)));
    hookParams.push(pId);
  }

  const navigationStmts = adapterImports.has(NATIVE_NAVIGATION_KEY)
    ? [
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(NAVIGATION_ID),
            t.callExpression(t.identifier('useNavigation'), []),
          ),
        ]),
      ]
    : [];
  const bodyStmts = usesAppContext.value
    ? [
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier('appInstance'),
            t.callExpression(t.identifier('useAppInstance'), []),
          ),
        ]),
        ...hookStatements,
      ]
    : hookStatements;

  const hookFn = t.exportNamedDeclaration(
    t.functionDeclaration(
      t.identifier(`use${pascal}`),
      hookParams,
      t.blockStatement([...navigationStmts, ...bodyStmts]),
    ),
  );
  const hookRaw = generate(t.program([...hookImports, hookFn])).code;
  const hookCode = await formatTypeScript(hookRaw, `use${pascal}.ts`);

  const indexCode = await generateContainerIndex({
    component,
    pascal,
    stateMode: 'store',
    hookTakesProps,
    hasSlots,
    needsDynamicLayoutProp,
    usesWindowDimensions,
    usesSafeArea,
    ctx,
  });

  return { hookCode, indexCode, usedRuntimeTemplates, usedCapabilities };
}

async function generateContainerIndex(opts: {
  component: ComponentIR;
  pascal: string;
  stateMode: 'hooks' | 'store';
  hookTakesProps: boolean;
  hasSlots: boolean;
  needsDynamicLayoutProp: boolean;
  usesWindowDimensions: boolean;
  usesSafeArea?: boolean;
  ctx: CompilationContext;
}): Promise<string> {
  const {
    component,
    pascal,
    stateMode,
    hookTakesProps,
    hasSlots,
    usesWindowDimensions,
    usesSafeArea = false,
    ctx,
  } = opts;
  const script = component.script!;

  const isPage = component.kind === 'page';
  const measurePageViewport = isPage && usesWindowDimensions;
  const imports: string[] = [];
  if (measurePageViewport) {
    imports.push("import { useCallback, useMemo, useState } from 'react';");
    imports.push("import { useWindowDimensions, View } from 'react-native';");
  } else {
    imports.push("import { useMemo } from 'react';");
    if (usesWindowDimensions) {
      imports.push("import { useWindowDimensions } from 'react-native';");
    }
  }
  if (usesSafeArea) {
    imports.push("import { useSafeAreaInsets } from 'react-native-safe-area-context';");
  }
  imports.push(`import { ${pascal}View } from './${pascal}View';`);
  imports.push(`import { use${pascal} } from './use${pascal}';`);
  imports.push("import { createStyles } from './styles';");
  imports.push(`import type { ${pascal}Props } from './types';`);

  const hasExternalClasses = component.config.externalClasses.length > 0;
  const visibleDataNames = new Set(component.contract.dataFields.map((d) => d.name));
  const visibleHooksState = script.state.filter((s) => visibleDataNames.has(s.name));

  const hasProps =
    component.kind === 'component' ||
    script.properties.length > 0 ||
    script.triggerEvents.length > 0 ||
    hasSlots ||
    hasExternalClasses ||
    opts.needsDynamicLayoutProp;

  const extPropNames = component.config.externalClasses.map(toExternalClassPropName);
  const paramSig = hookTakesProps || hasProps ? `props: ${pascal}Props` : '';

  const hookCall = hookTakesProps ? `use${pascal}(props)` : `use${pascal}()`;

  const lines: string[] = [...imports, '', `export default function ${pascal}(${paramSig}) {`];

  const usesModelBindings = hasTemplateModelBindings(component.template);
  if (stateMode === 'hooks') {
    const destruct = [
      ...visibleHooksState.map((s) => s.name),
      ...script.methods.map((m) => m.name),
      ...(usesModelBindings ? ['__setModelValue'] : []),
    ];
    if (destruct.length > 0) {
      lines.push(`  const { ${destruct.join(', ')} } = ${hookCall};`);
    } else {
      lines.push(`  ${hookCall};`);
    }
  } else {
    const destruct = [
      'data',
      ...script.methods.map((m) => m.name),
      ...(usesModelBindings ? ['__setModelValue'] : []),
    ];
    lines.push(`  const { ${destruct.join(', ')} } = ${hookCall};`);
  }

  if (usesWindowDimensions) {
    lines.push('  const { width: __layoutWidth, height: __windowHeight } = useWindowDimensions();');
  }
  if (measurePageViewport) {
    lines.push('  const [__viewportHeight, set__viewportHeight] = useState(0);');
    lines.push(
      '  const __onViewportLayout = useCallback((e: { nativeEvent: { layout: { height: number } } }) => {',
    );
    lines.push('    const nextH = e.nativeEvent.layout.height;');
    lines.push('    if (nextH > 0) set__viewportHeight((prev) => (prev === nextH ? prev : nextH));');
    lines.push('  }, []);');
    lines.push(
      '  const __layoutHeight = __viewportHeight > 0 ? __viewportHeight : __windowHeight;',
    );
  }
  if (usesSafeArea) {
    lines.push('  const __insets = useSafeAreaInsets();');
  }
  const widthExpr =
    ctx.options.rpxMode === 'fixed'
      ? String(ctx.options.fixedWidth ?? ctx.options.designWidth)
      : ctx.options.rpxMode === 'prop'
        ? `props.layoutWidth ?? ${ctx.options.designWidth}`
        : '__layoutWidth';
  const heightExpr = measurePageViewport
    ? '__layoutHeight'
    : usesWindowDimensions
      ? '__windowHeight'
      : widthExpr;
  const styleArgs = usesSafeArea
    ? `${widthExpr}, ${heightExpr}, __insets`
    : `${widthExpr}${usesWindowDimensions ? `, ${heightExpr}` : ''}`;
  const memoDep = [
    ...(usesWindowDimensions ? ['__layoutWidth', heightExpr] : []),
    ...(!usesWindowDimensions && ctx.options.rpxMode === 'prop' ? ['props.layoutWidth'] : []),
    ...(usesSafeArea ? ['__insets'] : []),
  ].join(', ');
  lines.push(`  const __styles = useMemo(() => createStyles(${styleArgs}), [${memoDep}]);`);

  const dataExpr =
    stateMode === 'hooks'
      ? `{ ${[
          ...script.properties.map(
            (p) => `${p.name}: props.${p.name}${p.initializer ? ` ?? ${p.initializer.raw}` : ''}`,
          ),
          ...visibleHooksState.map((s) => s.name),
        ].join(', ')} }`
      : 'data';

  const handlersExpr = `{ ${[...script.methods.map((m) => m.name), ...(usesModelBindings ? ['__setModelValue'] : [])].join(', ')} }`;
  const slotAttrs = hasSlots
    ? ' children={props.children}' +
      (component.contract.slots.some((s) => s !== 'default') ? ' slots={props.slots}' : '')
    : '';
  const extAttrs = hasExternalClasses
    ? ' externalStyles={{ ' + extPropNames.map((n) => n + ': props.' + n).join(', ') + ' }}'
    : '';
  const compHostAttrs =
    component.kind === 'component' ? ' style={props.style} id={props.id}' : '';

  const viewJsx = `<${pascal}View data={${dataExpr}} handlers={${handlersExpr}} styles={__styles} layoutWidth={${widthExpr}}${slotAttrs}${extAttrs}${compHostAttrs} />`;
  if (measurePageViewport) {
    lines.push(
      `  return <View style={{ flex: 1 }} onLayout={__onViewportLayout}>${viewJsx}</View>;`,
    );
  } else {
    lines.push(`  return ${viewJsx};`);
  }
  lines.push('}');
  lines.push('');

  return formatTypeScript(lines.join('\n'), 'index.tsx');
}
