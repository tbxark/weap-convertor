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
  propNames: ReadonlySet<string>,
  stateNames: ReadonlySet<string>,
  methodNames: ReadonlySet<string>,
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

  // Track `const self = this` aliases
  const thisAliases = new Set<string>();
  const isThis = (node: t.Node): boolean =>
    t.isThisExpression(node) || (t.isIdentifier(node) && thisAliases.has(node.name));

  const touchChecks = new Map<string, t.Expression>();
  let innerFnDepth = 0;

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
    VariableDeclarator(p) {
      if (
        innerFnDepth === 0 &&
        t.isIdentifier(p.node.id) &&
        p.node.init &&
        t.isThisExpression(p.node.init)
      ) {
        thisAliases.add(p.node.id.name);
        p.remove();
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

      // wx.* API calls
      if (
        t.isMemberExpression(callee) &&
        t.isIdentifier(callee.object) &&
        wxAliases.has(callee.object.name) &&
        !p.scope.getBinding(callee.object.name) &&
        !callee.computed &&
        t.isIdentifier(callee.property)
      ) {
        const apiName = `wx.${callee.property.name}`;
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
            const helper = 'manual' + toPascalCase(callee.property.name);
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
        return;
      }

      if (innerFnDepth > 0 && t.isMemberExpression(callee) && t.isThisExpression(callee.object)) {
        return;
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
              t.memberExpression(t.identifier('store'), t.identifier('patch')),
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
            const setterName = `set${toPascalCase(fieldName)}`;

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
                  mp.replaceWith(t.identifier('previous'));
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
                    t.arrowFunctionExpression([t.identifier('previous')], finalExpr),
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
        deps.add(callee.property.name);
        p.node.callee = t.identifier(callee.property.name);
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
      if (innerFnDepth > 0 && t.isThisExpression(p.node.object)) return;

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
          p.replaceWith(
            t.memberExpression(
              t.callExpression(t.memberExpression(t.identifier('store'), t.identifier('read')), []),
              t.identifier(key),
            ),
          );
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
            t.callExpression(t.memberExpression(t.identifier('store'), t.identifier('read')), []),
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
      }
    },
  });

  // Check if any parameter is untyped -> annotate with unknown or WxmlEvent
  if (
    method.params.length > 0 &&
    method.params[0] &&
    t.isIdentifier(method.params[0]) &&
    !method.params[0].typeAnnotation
  ) {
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

function buildTypedParams(
  method: MethodIR,
  isEventOrLifecycle: 'event' | 'lifecycle',
  eventParamType?: string,
): t.FunctionParameter[] {
  return method.params.map((p, idx) => {
    const cloned = t.cloneNode(p, true);
    if (t.isIdentifier(cloned) && !cloned.typeAnnotation) {
      if (isEventOrLifecycle === 'event' && idx === 0) {
        cloned.typeAnnotation = t.tsTypeAnnotation(buildEventTypeAnnotation(eventParamType));
      } else {
        cloned.typeAnnotation = t.tsTypeAnnotation(t.tsUnknownKeyword());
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
  /** App routes, used by the native strategy to resolve navigation targets. */
  routes?: readonly RouteIR[];
}): Promise<ControllerCodegenResult> {
  const { component, ctx, runtimeRelDir, pluginApiRules, hasSlots } = opts;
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

    const lines = [
      ...imports,
      '',
      `export default function ${pascal}(props: ${containerPropsType}) {`,
      ...(usesWindowDimensions ? ['  const { width,height } = useWindowDimensions();'] : []),
      `  const styles = useMemo(() => createStyles(${widthSource}${usesWindowDimensions ? ', height' : ''}), [${usesWindowDimensions ? 'width, height' : ctx.options.rpxMode === 'prop' ? 'props.layoutWidth' : ''}]);`,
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
        propNames,
        stateNames,
        methodNames,

        nativeNavigation,
      );
      if (lowered.hasPropsRef) takesProps = true;
      const params = buildTypedParams(lc.method, 'lifecycle');
      const deps =
        mode === 'store'
          ? [t.identifier('store'), ...(lowered.hasPropsRef ? [t.identifier('props')] : [])]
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
      const callbacks = pageEvents.map((lc) => {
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
          propNames,
          stateNames,
          methodNames,

          nativeNavigation,
        );
        if (lowered.hasPropsRef) takesProps = true;
        const param = lc.method.paramNames[0];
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
                t.identifier(param),
                t.logicalExpression('??', params, t.objectExpression([])),
              ),
            ]),
          );
        }
        return t.objectProperty(
          t.identifier(name),
          t.arrowFunctionExpression(
            name === 'onResize' && param ? [t.identifier(param)] : [],
            t.blockStatement(lowered.statements),
            lc.method.async,
          ),
        );
      });
      hookStatements.push(
        t.expressionStatement(
          t.callExpression(t.identifier('usePageLifecycle'), [t.objectExpression(callbacks)]),
        ),
      );
    }
    const remaining = script.lifecycle.filter((l) => !pageEvents.includes(l));
    const mountLifecycles = remaining.filter((l) =>
      ['attached', 'onLoad', 'ready', 'onReady', 'created'].includes(l.name),
    );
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
        propNames,
        stateNames,
        methodNames,

        nativeNavigation,
      );
      if (lowered.hasPropsRef) takesProps = true;
      if (lc.name === 'onLoad' && lc.method.paramNames[0]) {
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
          t.variableDeclaration('const', [
            t.variableDeclarator(t.identifier(lc.method.paramNames[0]), initExpr),
          ]),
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
          propNames,
          stateNames,
          methodNames,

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

    const effectDeps = mode === 'store' ? [t.identifier('store')] : [];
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
    for (const s of script.state) {
      const setterName = `set${toPascalCase(s.name)}`;
      const initExpr = s.initializer
        ? t.cloneNode(s.initializer.ast, true)
        : t.identifier('undefined');
      const useStateCall = t.callExpression(t.identifier('useState'), [initExpr]);
      // Widen literals whose inferred type would be too narrow (`[]`, `{}`, `null`).
      const widened =
        s.typeHint === 'unknown[]'
          ? t.tsArrayType(t.tsUnknownKeyword())
          : s.typeHint === 'null'
            ? t.tsUnknownKeyword()
            : s.typeHint?.startsWith('Record<')
              ? t.tsTypeReference(
                  t.identifier('Record'),
                  t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsUnknownKeyword()]),
                )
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
        propNames,
        stateNames,
        methodNames,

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
        const setterName = `set${toPascalCase(s.name)}`;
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
    const hookRaw = generate(t.program([...hookImports, hookFn])).code;
    const hookCode = await formatTypeScript(hookRaw, `use${pascal}.ts`);

    const indexCode = await generateContainerIndex({
      component,
      pascal,
      stateMode: 'hooks',
      hookTakesProps,
      hasSlots,
      needsDynamicLayoutProp,
      usesWindowDimensions,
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
    ...script.properties.map((p) =>
      t.objectProperty(
        t.identifier(p.name),
        p.initializer
          ? t.logicalExpression(
              '??',
              t.memberExpression(t.identifier('props'), t.identifier(p.name)),
              t.cloneNode(p.initializer.ast, true),
            )
          : t.memberExpression(t.identifier('props'), t.identifier(p.name)),
      ),
    ),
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
      propNames,
      stateNames,
      methodNames,

      nativeNavigation,
    );
    if (lowered.hasPropsRef) hookTakesProps = true;
    if (obs.method.name.startsWith('__prop_observer_') && obs.targets.length === 1) {
      const propName = obs.targets[0]!;
      const params = buildTypedParams(obs.method, 'lifecycle');
      propertyObserverProps.push(
        t.objectProperty(
          t.identifier(propName),
          t.arrowFunctionExpression(params, t.blockStatement(lowered.statements)),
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
            t.arrowFunctionExpression(params, t.blockStatement(lowered.statements)),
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
      propNames,
      stateNames,
      methodNames,

      nativeNavigation,
    );
    if (lowered.hasPropsRef) hookTakesProps = true;
    const params = buildTypedParams(targetMethod, 'lifecycle');
    propertyObserverProps.push(
      t.objectProperty(
        t.identifier(p.name),
        t.arrowFunctionExpression(params, t.blockStatement(lowered.statements)),
      ),
    );
  }

  const useInstanceArgs: t.Expression[] = [
    t.arrowFunctionExpression([], t.objectExpression(initFields)),
  ];
  if (observerRegs.length > 0 || propertyObserverProps.length > 0) {
    useInstanceArgs.push(
      observerRegs.length > 0
        ? t.arrowFunctionExpression([t.identifier('store')], t.arrayExpression(observerRegs))
        : t.identifier('undefined'),
    );
  }
  if (propertyObserverProps.length > 0) {
    useInstanceArgs.push(
      t.arrowFunctionExpression([t.identifier('store')], t.objectExpression(propertyObserverProps)),
    );
  }
  const useInstanceCall = t.callExpression(t.identifier('useInstance'), useInstanceArgs);

  hookStatements.push(
    t.variableDeclaration('const', [
      t.variableDeclarator(
        t.objectPattern([
          t.objectProperty(t.identifier('store'), t.identifier('store'), false, true),
          t.objectProperty(t.identifier('data'), t.identifier('data'), false, true),
        ]),
        useInstanceCall,
      ),
    ]),
  );

  // Sync props into store via useEffect
  if (script.properties.length > 0) {
    hookTakesProps = true;
    const syncObj = t.objectExpression(
      script.properties.map((p) => {
        const valExpr = p.initializer
          ? t.logicalExpression(
              '??',
              t.memberExpression(t.identifier('props'), t.identifier(p.name)),
              t.cloneNode(p.initializer.ast, true),
            )
          : t.memberExpression(t.identifier('props'), t.identifier(p.name));
        return t.objectProperty(t.identifier(p.name), valExpr);
      }),
    );
    const propDeps = script.properties.map((p) =>
      t.memberExpression(t.identifier('props'), t.identifier(p.name)),
    );
    hookStatements.push(
      t.expressionStatement(
        t.callExpression(t.identifier('useEffect'), [
          t.arrowFunctionExpression(
            [],
            t.blockStatement([
              t.expressionStatement(
                t.callExpression(
                  t.memberExpression(t.identifier('store'), t.identifier('updateProps')),
                  [syncObj],
                ),
              ),
            ]),
          ),
          t.arrayExpression([t.identifier('store'), ...propDeps]),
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
      propNames,
      stateNames,
      methodNames,

      nativeNavigation,
    );
    if (lowered.hasPropsRef) hookTakesProps = true;
    const contractHandler = component.contract.handlers.find((h) => h.name === m.name);
    const params = buildTypedParams(m, 'event', contractHandler?.eventParamType);
    hookStatements.push(
      t.variableDeclaration('const', [
        t.variableDeclarator(
          t.identifier(m.name),
          t.callExpression(t.identifier('useCallback'), [
            t.arrowFunctionExpression(params, t.blockStatement(lowered.statements), m.async),
            t.arrayExpression([
              t.identifier('store'),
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
                    t.memberExpression(t.identifier('store'), t.identifier('patch')),
                    [
                      t.objectExpression([
                        t.objectProperty(t.identifier('path'), t.identifier('value'), true),
                      ]),
                    ],
                  ),
                ),
              ]),
            ),
            t.arrayExpression([t.identifier('store')]),
          ]),
        ),
      ]),
    );
  }

  hookStatements.push(
    t.returnStatement(
      t.objectExpression([
        t.objectProperty(t.identifier('data'), t.identifier('data'), false, true),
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
  ctx: CompilationContext;
}): Promise<string> {
  const { component, pascal, stateMode, hookTakesProps, hasSlots, usesWindowDimensions, ctx } =
    opts;
  const script = component.script!;

  const imports: string[] = [];
  imports.push("import { useMemo } from 'react';");
  if (usesWindowDimensions) {
    imports.push("import { useWindowDimensions } from 'react-native';");
  }
  imports.push(`import { ${pascal}View } from './${pascal}View';`);
  imports.push(`import { use${pascal} } from './use${pascal}';`);
  imports.push("import { createStyles } from './styles';");
  imports.push(`import type { ${pascal}Props } from './types';`);

  const hasExternalClasses = component.config.externalClasses.length > 0;
  const visibleDataNames = new Set(component.contract.dataFields.map((d) => d.name));
  const visibleHooksState = script.state.filter((s) => visibleDataNames.has(s.name));

  const hasProps =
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
    lines.push('  const { width,height } = useWindowDimensions();');
  }
  const widthExpr =
    ctx.options.rpxMode === 'fixed'
      ? String(ctx.options.fixedWidth ?? ctx.options.designWidth)
      : ctx.options.rpxMode === 'prop'
        ? `props.layoutWidth ?? ${ctx.options.designWidth}`
        : 'width';
  const memoDep = usesWindowDimensions
    ? 'width, height'
    : ctx.options.rpxMode === 'prop'
      ? 'props.layoutWidth'
      : '';
  lines.push(
    `  const styles = useMemo(() => createStyles(${widthExpr}${usesWindowDimensions ? ', height' : ''}), [${memoDep}]);`,
  );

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

  lines.push(
    `  return <${pascal}View data={${dataExpr}} handlers={${handlersExpr}} styles={styles} layoutWidth={${widthExpr}}${slotAttrs}${extAttrs} />;`,
  );
  lines.push('}');
  lines.push('');

  return formatTypeScript(lines.join('\n'), 'index.tsx');
}
