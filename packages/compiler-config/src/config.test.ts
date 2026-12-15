import { describe, expect, it } from 'vitest';
import { createCompilationContext, normalizeCompileOptions } from '@weapp-convertor/core';
import { parseAppConfig, parseComponentConfig } from './index.js';

describe('@weapp-convertor/compiler-config', () => {
  it('parses app.json pages, subPackages, tabBar, and routes', () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'project'));
    const cfg = parseAppConfig(
      JSON.stringify({
        pages: ['pages/home/index', 'pages/profile/index'],
        subPackages: [{ root: 'subpkg/shop', pages: ['detail/index'] }],
        tabBar: {
          list: [
            { pagePath: 'pages/home/index', text: 'Home' },
            { pagePath: 'pages/profile/index', text: 'Me' },
          ],
        },
        window: { navigationBarTitleText: 'Demo' },
      }),
      'app.json',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(cfg.routes).toHaveLength(3);
    expect(cfg.routes[0]?.isTab).toBe(true);
    expect(cfg.routes[2]?.isSubPackage).toBe(true);
    expect(cfg.routes[2]?.pagePath).toBe('subpkg/shop/detail/index');
  });

  it('detects route conflicts and path escapes', () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'project'));
    parseAppConfig(
      JSON.stringify({
        pages: ['pages/home/index', 'pages/home/index', '../../evil'],
      }),
      'app.json',
      ctx,
    );
    const codes = ctx.getDiagnostics().map((d) => d.code);
    expect(codes).toContain('MP5002');
    expect(codes).toContain('MP7001');
  });

  it('parses component json usingComponents and isolation', () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'component'));
    const cfg = parseComponentConfig(
      JSON.stringify({
        component: true,
        styleIsolation: 'apply-shared',
        usingComponents: { 'my-badge': '../badge/index' },
      }),
      'components/card/index.json',
      ctx,
    );
    expect(cfg.component).toBe(true);
    expect(cfg.styleIsolation).toBe('apply-shared');
    expect(cfg.usingComponents['my-badge']).toBe('components/badge/index');
  });

  it('resolves resolveAlias (longest prefix wins), entryPagePath, navigationStyle, and componentPlaceholder', () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'project'));
    const appCfg = parseAppConfig(
      JSON.stringify({
        pages: ['pages/home/index', 'pages/landing/index'],
        entryPagePath: 'pages/landing/index',
        resolveAlias: {
          '~/*': '/*',
          '~/origin/*': 'origin/*',
          '@comp/*': 'components/*',
        },
        window: { navigationStyle: 'custom', navigationBarTitleText: 'Spec' },
        usingComponents: {
          nav: '@comp/nav/index',
          legacy: '~/origin/legacy/index',
        },
      }),
      'app.json',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(appCfg.entryPagePath).toBe('pages/landing/index');
    expect(appCfg.routes[0]?.isEntry).toBeUndefined();
    expect(appCfg.routes[1]?.isEntry).toBe(true);
    expect(appCfg.window.navigationStyle).toBe('custom');
    expect(appCfg.usingComponents['nav']).toBe('components/nav/index');
    expect(appCfg.usingComponents['legacy']).toBe('origin/legacy/index');

    const compCfg = parseComponentConfig(
      JSON.stringify({
        navigationStyle: 'custom',
        componentPlaceholder: { 'async-chart': 'view' },
        usingComponents: {
          badge: '~/shared/badge/index',
        },
      }),
      'pages/landing/index.json',
      ctx,
    );
    expect(compCfg.navigationStyle).toBe('custom');
    expect(compCfg.componentPlaceholder).toEqual({ 'async-chart': 'view' });
    expect(compCfg.usingComponents['badge']).toBe('shared/badge/index');
  });
});
