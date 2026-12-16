/**
 * Lowers static wx navigation calls to React Navigation for the native strategy. The dispatched
 * actions match what the compat bridge dispatches once it is registered. One difference is
 * intended: a call made before the bridge exists (an entry page's first onLoad) is dropped by the
 * compat bridge but navigates natively, as it does in WeChat.
 */
import * as t from '@babel/types';
import type { RouteIR } from '@weapp-convertor/core';

/** Identifier bound to `useNavigation()` at the top of the generated hook. */
export const NAVIGATION_ID = 'navigation';
/** Version range of `@react-navigation/native` that native navigation and host shells target. */
export const REACT_NAVIGATION_NATIVE_VERSION = '^7.5.0';
/** adapterImports key that requests the hook-level `useNavigation()` binding. */
export const NATIVE_NAVIGATION_KEY = 'external:@react-navigation/native';

export interface NativeNavigationContext {
  routes: readonly RouteIR[];
  /** Names already bound in the hook; `navigation` must stay free. */
  reserved: ReadonlySet<string>;
}

export type NativeNavigationResult =
  | { kind: 'expression'; node: t.Expression; imports: string[] }
  | { kind: 'statement'; node: t.Statement; imports: string[] }
  | { kind: 'fallback'; reason: string };

const fallback = (reason: string): NativeNavigationResult => ({ kind: 'fallback', reason });

/** Static string value of a literal or an expression-free template literal. */
function staticString(node: t.Node | undefined): string | undefined {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0)
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  return undefined;
}

/** Same parsing as `parseWechatUrl` in the navigation adapter, done at compile time. */
function parseUrl(url: string): { routeId: string; params: Record<string, string> } | undefined {
  const [rawPath, rawQuery] = url.split('?');
  const params: Record<string, string> = {};
  try {
    for (const pair of (rawQuery ?? '').split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq === -1) params[decodeURIComponent(pair)] = '';
      else params[decodeURIComponent(pair.slice(0, eq))] = decodeURIComponent(pair.slice(eq + 1));
    }
  } catch {
    return undefined;
  }
  return { routeId: (rawPath ?? '').replace(/^\/+/, ''), params };
}

function options(
  args: readonly t.Node[],
  allowed: readonly string[],
): Map<string, t.Node> | string {
  if (args.length === 0) return new Map();
  if (args.length > 1 || !t.isObjectExpression(args[0])) return 'options are not an object literal';
  const props = new Map<string, t.Node>();
  for (const prop of args[0].properties) {
    if (t.isSpreadElement(prop) || prop.computed) return 'options use spreads or computed keys';
    const key = t.isIdentifier(prop.key)
      ? prop.key.name
      : t.isStringLiteral(prop.key)
        ? prop.key.value
        : undefined;
    if (!key || !allowed.includes(key))
      return `option "${key ?? '?'}" (callbacks and events need the adapter)`;
    if (!t.isObjectProperty(prop)) return `option "${key}" (callbacks and events need the adapter)`;
    props.set(key, prop.value);
  }
  return props;
}

const nav = (method: string, args: t.Expression[]) =>
  t.callExpression(t.memberExpression(t.identifier(NAVIGATION_ID), t.identifier(method)), args);

/**
 * Lowers a WeChat navigation call to React Navigation when the result matches the compat bridge
 * of the generated AppNavigator: route names are route IDs and params are decoded strings.
 */
export function lowerNativeNavigation(
  api: string,
  args: readonly t.Node[],
  isStatement: boolean,
  context: NativeNavigationContext,
): NativeNavigationResult {
  if (context.reserved.has(NAVIGATION_ID))
    return fallback(`"${NAVIGATION_ID}" is already used by the unit`);
  if (api === 'wx.navigateBack') {
    const opts = options(args, ['delta']);
    if (typeof opts === 'string') return fallback(opts);
    const raw = opts.get('delta');
    if (raw && !t.isNumericLiteral(raw)) return fallback('delta is not a number literal');
    if (!isStatement) return fallback('the result is used as a value');
    const delta = Math.max(1, Math.floor(raw ? (raw as t.NumericLiteral).value : 1));
    // Like the bridge: go back up to `delta` screens while a navigator can handle it.
    const step = t.ifStatement(
      nav('canGoBack', []),
      t.expressionStatement(nav('goBack', [])),
      t.breakStatement(),
    );
    const node =
      delta === 1
        ? t.ifStatement(nav('canGoBack', []), t.expressionStatement(nav('goBack', [])))
        : t.forStatement(
            t.variableDeclaration('let', [
              t.variableDeclarator(t.identifier('i'), t.numericLiteral(0)),
            ]),
            t.binaryExpression('<', t.identifier('i'), t.numericLiteral(delta)),
            t.updateExpression('++', t.identifier('i')),
            t.blockStatement([step]),
          );
    return { kind: 'statement', node, imports: ['useNavigation'] };
  }
  if (api !== 'wx.navigateTo' && api !== 'wx.redirectTo')
    return fallback('no native lowering for ' + api);
  const opts = options(args, ['url']);
  if (typeof opts === 'string') return fallback(opts);
  const url = staticString(opts.get('url'));
  if (url === undefined) return fallback('the URL is computed at runtime');
  if (!url.startsWith('/')) return fallback('the URL is relative');
  const parsed = parseUrl(url);
  if (!parsed) return fallback('the URL is not valid percent-encoding');
  const route = context.routes.find((r) => r.routeId === parsed.routeId);
  if (!route) return fallback(`"${parsed.routeId}" is not a registered page`);
  if (route.isTab) return fallback(`"${parsed.routeId}" is a tab page`);
  const params = t.objectExpression(
    Object.entries(parsed.params).map(([key, value]) =>
      t.objectProperty(t.stringLiteral(key), t.stringLiteral(value)),
    ),
  );
  const action = t.callExpression(
    t.memberExpression(
      t.identifier('StackActions'),
      t.identifier(api === 'wx.navigateTo' ? 'push' : 'replace'),
    ),
    [t.stringLiteral(route.routeId), params],
  );
  return {
    kind: 'expression',
    node: nav('dispatch', [action]),
    imports: ['StackActions', 'useNavigation'],
  };
}
