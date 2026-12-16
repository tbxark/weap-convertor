import { z } from 'zod';
import {
  applyResolveAlias,
  DiagnosticCodes,
  hasPathTraversal,
  normalizePosixPath,
  resolveRelativePosix,
  toPascalCase,
  type AppConfigIR,
  type CompilationContext,
  type ComponentConfigIR,
  type RouteIR,
} from '@weapp-convertor/core';

const WindowConfigSchema = z
  .object({
    navigationStyle: z.enum(['default', 'custom']).optional(),
    navigationBarTitleText: z.string().optional(),
    navigationBarBackgroundColor: z.string().optional(),
    navigationBarTextStyle: z.enum(['black', 'white']).optional(),
    backgroundColor: z.string().optional(),
    enablePullDownRefresh: z.boolean().optional(),
    onReachBottomDistance: z.number().nonnegative().optional(),
  })
  .passthrough();

const TabBarItemSchema = z
  .object({
    pagePath: z.string(),
    text: z.string(),
    iconPath: z.string().optional(),
    selectedIconPath: z.string().optional(),
  })
  .passthrough();

const AppJsonSchema = z
  .object({
    entryPagePath: z.string().optional(),
    resolveAlias: z.record(z.string(), z.string()).optional(),
    pages: z.array(z.string()).default([]),
    subPackages: z
      .array(
        z
          .object({
            root: z.string(),
            name: z.string().optional(),
            pages: z.array(z.string()).default([]),
          })
          .passthrough(),
      )
      .optional(),
    subpackages: z
      .array(
        z
          .object({
            root: z.string(),
            name: z.string().optional(),
            pages: z.array(z.string()).default([]),
          })
          .passthrough(),
      )
      .optional(),
    window: WindowConfigSchema.optional(),
    tabBar: z
      .object({
        color: z.string().optional(),
        selectedColor: z.string().optional(),
        backgroundColor: z.string().optional(),
        borderStyle: z.string().optional(),
        custom: z.boolean().optional(),
        list: z.array(TabBarItemSchema).default([]),
      })
      .passthrough()
      .optional(),
    usingComponents: z.record(z.string(), z.string()).optional(),
    permission: z.record(z.string(), z.object({ desc: z.string() }).passthrough()).optional(),
    requiredPrivateInfos: z.array(z.string()).optional(),
    plugins: z.record(z.string(), z.unknown()).optional(),
    preloadRule: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const ComponentJsonSchema = z
  .object({
    component: z.boolean().optional(),
    usingComponents: z.record(z.string(), z.string()).optional(),
    styleIsolation: z
      .enum([
        'isolated',
        'apply-shared',
        'shared',
        'page-isolated',
        'page-apply-shared',
        'page-shared',
      ])
      .optional(),
    options: z
      .object({
        addGlobalClass: z.boolean().optional(),
        multipleSlots: z.boolean().optional(),
        styleIsolation: z
          .enum([
            'isolated',
            'apply-shared',
            'shared',
            'page-isolated',
            'page-apply-shared',
            'page-shared',
          ])
          .optional(),
      })
      .passthrough()
      .optional(),
    addGlobalClass: z.boolean().optional(),
    externalClasses: z.array(z.string()).optional(),
    componentPlaceholder: z.record(z.string(), z.string()).optional(),
    navigationStyle: z.enum(['default', 'custom']).optional(),
    navigationBarTitleText: z.string().optional(),
    navigationBarBackgroundColor: z.string().optional(),
    navigationBarTextStyle: z.enum(['black', 'white']).optional(),
    backgroundColor: z.string().optional(),
    enablePullDownRefresh: z.boolean().optional(),
    onReachBottomDistance: z.number().nonnegative().optional(),
  })
  .passthrough();

export function defaultComponentConfig(): ComponentConfigIR {
  return {
    component: false,
    usingComponents: {},
    styleIsolation: 'isolated',
    addGlobalClass: false,
    externalClasses: [],
    multipleSlots: false,
  };
}

export function resolveComponentRefPath(
  fromJsonFile: string,
  rawRef: string,
  aliases?: Readonly<Record<string, string>>,
  ctx?: CompilationContext,
): string {
  if (rawRef.startsWith('plugin://') || rawRef.startsWith('weui-miniprogram')) {
    return rawRef;
  }
  const aliased = applyResolveAlias(rawRef, aliases);
  if (aliased.matched) {
    return ctx ? ctx.resolvePath(fromJsonFile, rawRef, false) : aliased.resolved;
  }
  if (ctx) {
    return ctx.resolvePath(fromJsonFile, rawRef, false);
  }
  if (rawRef.startsWith('/')) {
    return normalizePosixPath(rawRef.slice(1));
  }
  if (rawRef.startsWith('.')) {
    return resolveRelativePosix(fromJsonFile, rawRef);
  }
  return normalizePosixPath(rawRef);
}

export function parseComponentConfig(
  rawJson: string,
  file: string,
  ctx: CompilationContext,
): ComponentConfigIR {
  const normFile = normalizePosixPath(file);
  let parsedObj: unknown;
  try {
    parsedObj = JSON.parse(rawJson);
  } catch (err) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      message: `Invalid JSON in "${normFile}": ${err instanceof Error ? err.message : String(err)}`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.json',
      blocking: true,
    });
    return defaultComponentConfig();
  }

  const res = ComponentJsonSchema.safeParse(parsedObj);
  if (!res.success) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      message: `Invalid component JSON schema in "${normFile}": ${res.error.message}`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.json',
      blocking: true,
    });
    return defaultComponentConfig();
  }

  const data = res.data;
  const usingComponents: Record<string, string> = {};
  const localComponentTags: string[] = [];
  for (const [tag, ref] of Object.entries(data.usingComponents ?? {})) {
    const resolved = resolveComponentRefPath(normFile, ref, ctx.options.resolveAlias, ctx);
    if (!ref.startsWith('plugin://') && hasPathTraversal(resolved)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.PATH_ESCAPE,
        severity: 'error',
        message: `usingComponents path "${ref}" escapes project root`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.usingComponents',
        blocking: true,
      });
      continue;
    }
    if (ref.startsWith('.') || ref.startsWith('/') || applyResolveAlias(ref, ctx.aliases).matched)
      localComponentTags.push(tag);
    usingComponents[tag] = resolved;
  }

  const styleIsolation =
    data.styleIsolation ??
    data.options?.styleIsolation ??
    (data.component ? 'isolated' : 'apply-shared');
  const addGlobalClass = data.addGlobalClass ?? data.options?.addGlobalClass ?? false;
  const multipleSlots = data.options?.multipleSlots ?? false;

  return {
    component: Boolean(data.component),
    usingComponents,
    localComponentTags,
    ...(data.componentPlaceholder !== undefined
      ? { componentPlaceholder: data.componentPlaceholder }
      : {}),
    styleIsolation,
    addGlobalClass,
    externalClasses: data.externalClasses ?? [],
    multipleSlots,
    ...(data.navigationStyle !== undefined ? { navigationStyle: data.navigationStyle } : {}),
    ...(data.navigationBarTitleText !== undefined
      ? { navigationBarTitleText: data.navigationBarTitleText }
      : {}),
    ...(data.navigationBarBackgroundColor !== undefined
      ? { navigationBarBackgroundColor: data.navigationBarBackgroundColor }
      : {}),
    ...(data.navigationBarTextStyle !== undefined
      ? { navigationBarTextStyle: data.navigationBarTextStyle }
      : {}),
    ...(data.backgroundColor !== undefined ? { backgroundColor: data.backgroundColor } : {}),
    ...(data.enablePullDownRefresh !== undefined
      ? { enablePullDownRefresh: data.enablePullDownRefresh }
      : {}),
    ...(data.onReachBottomDistance !== undefined
      ? { onReachBottomDistance: data.onReachBottomDistance }
      : {}),
  };
}

export function buildRouteId(pagePath: string): string {
  return normalizePosixPath(pagePath);
}

export function parseAppConfig(
  rawJson: string,
  file: string,
  ctx: CompilationContext,
): AppConfigIR {
  const normFile = normalizePosixPath(file);
  let parsedObj: unknown;
  try {
    parsedObj = JSON.parse(rawJson);
  } catch (err) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      message: `Invalid app.json in "${normFile}": ${err instanceof Error ? err.message : String(err)}`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.app',
      blocking: true,
    });
    return {
      pages: [],
      subPackages: [],
      window: {},
      usingComponents: {},
      permission: {},
      requiredPrivateInfos: [],
      routes: [],
    };
  }

  const res = AppJsonSchema.safeParse(parsedObj);
  if (!res.success) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      message: `Invalid app.json schema: ${res.error.message}`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.app',
      blocking: true,
    });
    return {
      pages: [],
      subPackages: [],
      window: {},
      usingComponents: {},
      permission: {},
      requiredPrivateInfos: [],
      routes: [],
    };
  }

  const data = res.data;

  if (data.plugins && Object.keys(data.plugins).length > 0) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
      severity: 'error',
      message: 'WeChat third-party plugins in app.json require manual native replacement',
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.plugins',
      blocking: true,
    });
  }

  if (data.tabBar?.custom) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNIMPLEMENTED_CAPABILITY,
      severity: 'warning',
      message: 'Custom tabBar requires manual React Navigation tabBar component adaptation',
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.tabBar.custom',
      blocking: false,
    });
  }

  const tabPaths = new Set(
    (data.tabBar?.list ?? []).map((item) => normalizePosixPath(item.pagePath)),
  );
  const routes: RouteIR[] = [];
  const seenRoutes = new Set<string>();
  const usedScreenNames = new Set<string>();

  const allocateScreenName = (pagePath: string): string => {
    const base = `${toPascalCase(pagePath)}Screen`;
    if (!usedScreenNames.has(base)) {
      usedScreenNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedScreenNames.has(`${base}_${idx}`)) idx++;
    const name = `${base}_${idx}`;
    usedScreenNames.add(name);
    return name;
  };

  for (const rawPage of data.pages) {
    const pagePath = normalizePosixPath(rawPage);
    if (pagePath === '.' || pagePath.startsWith('/') || hasPathTraversal(pagePath)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.PATH_ESCAPE,
        severity: 'error',
        message: `Page path "${rawPage}" escapes project root`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.pages',
        blocking: true,
      });
      continue;
    }
    if (seenRoutes.has(pagePath)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.ROUTE_CONFLICT,
        severity: 'error',
        message: `Duplicate page route "${pagePath}" in app.json`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.pages',
        blocking: true,
      });
      continue;
    }
    seenRoutes.add(pagePath);
    routes.push({
      routeId: buildRouteId(pagePath),
      pagePath,
      screenName: allocateScreenName(pagePath),
      isSubPackage: false,
      isTab: tabPaths.has(pagePath),
    });
  }

  const rawSubs = [...(data.subPackages ?? []), ...(data.subpackages ?? [])];
  const subPackages: AppConfigIR['subPackages'] = [];
  for (const sub of rawSubs) {
    const rootNorm = normalizePosixPath(sub.root);
    if (rootNorm === '.' || rootNorm.startsWith('/') || hasPathTraversal(rootNorm)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.PATH_ESCAPE,
        severity: 'error',
        message: `subPackage root "${sub.root}" escapes project root`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.subPackages',
        blocking: true,
      });
      continue;
    }
    subPackages.push({
      root: rootNorm,
      ...(sub.name !== undefined ? { name: sub.name } : {}),
      pages: sub.pages.map((p) => normalizePosixPath(p)),
    });
    for (const subPage of sub.pages) {
      if (hasPathTraversal(subPage) || normalizePosixPath(subPage).startsWith('/')) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.PATH_ESCAPE,
          severity: 'error',
          blocking: true,
          message: 'Page escapes subpackage: ' + subPage,
          span: { file: normFile, start: 0, end: 0 },
          feature: 'config.subPackages',
        });
        continue;
      }
      const fullPath = normalizePosixPath(`${rootNorm}/${subPage}`);
      if (seenRoutes.has(fullPath)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.ROUTE_CONFLICT,
          severity: 'error',
          message: `Duplicate subPackage route "${fullPath}"`,
          span: { file: normFile, start: 0, end: 0 },
          feature: 'config.subPackages',
          blocking: true,
        });
        continue;
      }
      seenRoutes.add(fullPath);
      routes.push({
        routeId: buildRouteId(fullPath),
        pagePath: fullPath,
        screenName: allocateScreenName(fullPath),
        isSubPackage: true,
        subPackageRoot: rootNorm,
        isTab: tabPaths.has(fullPath),
      });
    }
  }

  if (!routes.length) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.INVALID_CONFIG,
      severity: 'error',
      blocking: true,
      message: 'app.json must define at least one page',
      span: { file: normFile, start: 0, end: 0 },
      feature: 'config.pages',
    });
  }
  const seenTabs = new Set<string>();
  for (const item of data.tabBar?.list ?? []) {
    const id = normalizePosixPath(item.pagePath);
    if (!seenRoutes.has(id) || seenTabs.has(id)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.INVALID_CONFIG,
        severity: 'error',
        blocking: true,
        message: 'Unknown or duplicate tabBar route: ' + id,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.tabBar',
      });
    }
    seenTabs.add(id);
  }

  if (data.resolveAlias) {
    ctx.configurePathResolution(data.resolveAlias);
  }

  const usingComponents: Record<string, string> = {};
  const localComponentTags: string[] = [];
  for (const [k, v] of Object.entries(data.usingComponents ?? {})) {
    const resolved = resolveComponentRefPath(normFile, v, data.resolveAlias, ctx);
    if (hasPathTraversal(resolved)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.PATH_ESCAPE,
        severity: 'error',
        blocking: true,
        message: 'Global component escapes project root: ' + v,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.usingComponents',
      });
      continue;
    }
    if (v.startsWith('.') || v.startsWith('/') || applyResolveAlias(v, ctx.aliases).matched)
      localComponentTags.push(k);
    usingComponents[k] = resolved;
  }

  const normalizedEntry = data.entryPagePath ? normalizePosixPath(data.entryPagePath) : undefined;
  if (normalizedEntry) {
    const matchedEntry = routes.find((r) => r.pagePath === normalizedEntry);
    if (matchedEntry) {
      matchedEntry.isEntry = true;
    } else {
      ctx.addDiagnostic({
        code: DiagnosticCodes.INVALID_CONFIG,
        severity: 'warning',
        message: `entryPagePath "${data.entryPagePath}" does not match any page in app.json; falling back to first page`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'config.entryPagePath',
        blocking: false,
      });
      if (routes[0]) routes[0].isEntry = true;
    }
  } else if (routes[0]) {
    routes[0].isEntry = true;
  }

  const permission: Record<string, { desc: string }> = {};
  for (const [k, v] of Object.entries(data.permission ?? {})) {
    permission[k] = { desc: v.desc };
  }

  return {
    ...(normalizedEntry !== undefined ? { entryPagePath: normalizedEntry } : {}),
    ...(data.resolveAlias !== undefined ? { resolveAlias: data.resolveAlias } : {}),
    pages: data.pages.map((p) => normalizePosixPath(p)),
    subPackages,
    window: {
      ...(data.window?.navigationStyle !== undefined
        ? { navigationStyle: data.window.navigationStyle }
        : {}),
      ...(data.window?.navigationBarTitleText !== undefined
        ? { navigationBarTitleText: data.window.navigationBarTitleText }
        : {}),
      ...(data.window?.navigationBarBackgroundColor !== undefined
        ? { navigationBarBackgroundColor: data.window.navigationBarBackgroundColor }
        : {}),
      ...(data.window?.navigationBarTextStyle !== undefined
        ? { navigationBarTextStyle: data.window.navigationBarTextStyle }
        : {}),
      ...(data.window?.backgroundColor !== undefined
        ? { backgroundColor: data.window.backgroundColor }
        : {}),
      ...(data.window?.enablePullDownRefresh !== undefined
        ? { enablePullDownRefresh: data.window.enablePullDownRefresh }
        : {}),
      ...(data.window?.onReachBottomDistance !== undefined
        ? { onReachBottomDistance: data.window.onReachBottomDistance }
        : {}),
    },
    ...(data.tabBar
      ? {
          tabBar: {
            ...(data.tabBar.color !== undefined ? { color: data.tabBar.color } : {}),
            ...(data.tabBar.selectedColor !== undefined
              ? { selectedColor: data.tabBar.selectedColor }
              : {}),
            ...(data.tabBar.backgroundColor !== undefined
              ? { backgroundColor: data.tabBar.backgroundColor }
              : {}),
            ...(data.tabBar.borderStyle !== undefined
              ? { borderStyle: data.tabBar.borderStyle }
              : {}),
            ...(data.tabBar.custom !== undefined ? { custom: data.tabBar.custom } : {}),
            list: data.tabBar.list.map((item) => ({
              pagePath: normalizePosixPath(item.pagePath),
              text: item.text,
              ...(item.iconPath !== undefined ? { iconPath: item.iconPath } : {}),
              ...(item.selectedIconPath !== undefined
                ? { selectedIconPath: item.selectedIconPath }
                : {}),
            })),
          },
        }
      : {}),
    usingComponents,
    localComponentTags,
    permission,
    requiredPrivateInfos: data.requiredPrivateInfos ?? [],
    routes,
  };
}

export function extractMiniprogramRoot(rawProjectConfigJson: string): string | undefined {
  try {
    const parsed = JSON.parse(rawProjectConfigJson) as { miniprogramRoot?: unknown };
    if (typeof parsed.miniprogramRoot === 'string' && parsed.miniprogramRoot.trim()) {
      const norm = normalizePosixPath(parsed.miniprogramRoot);
      if (!hasPathTraversal(norm)) return norm;
    }
  } catch {
    // ignore malformed optional project.config.json
  }
  return undefined;
}
