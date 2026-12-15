import { describe, expect, it } from 'vitest';
import { createCompilationContext, normalizeCompileOptions } from '@weapp-convertor/core';
import { analyzeScript } from './index.js';

function makeCtx(stateMode: 'auto' | 'hooks' | 'store' = 'auto') {
  return createCompilationContext(normalizeCompileOptions({ stateMode }, 'component'));
}

describe('@weapp-convertor/compiler-script', () => {
  it('selects hooks stateMode for clean Counter component', () => {
    const ctx = makeCtx('auto');
    const ir = analyzeScript(
      `Component({
        properties: { title: { type: String, value: 'Counter' } },
        data: { count: 0 },
        methods: {
          increment() { this.setData({ count: this.data.count + 1 }); }
        }
      });`,
      'components/counter/index.js',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(ir.registration).toBe('component');
    expect(ir.stateMode).toBe('hooks');
    expect(ir.properties[0]?.name).toBe('title');
    expect(ir.state[0]?.name).toBe('count');
    expect(ir.methods[0]?.name).toBe('increment');
  });

  it('selects store stateMode when this.data is read synchronously after setData or with callback', () => {
    const ctx = makeCtx('auto');
    const ir = analyzeScript(
      `Page({
        data: { count: 0 },
        inc() {
          this.setData({ count: 1 });
          console.log(this.data.count);
        }
      });`,
      'pages/home/index.js',
      ctx,
    );
    expect(ir.stateMode).toBe('store');
    expect(ir.methods[0]?.usesThisAfterSetData).toBe(true);

    const ctxForcedHooks = makeCtx('hooks');
    const ir2 = analyzeScript(
      `Page({
        data: { count: 0 },
        inc() {
          this.setData({ count: 1 }, () => {});
        }
      });`,
      'pages/home/index.js',
      ctxForcedHooks,
    );
    expect(ir2.stateMode).toBe('unresolved');
    expect(ctxForcedHooks.getDiagnostics().some((d) => d.code === 'MP2005')).toBe(true);
  });

  it('detects wx aliases, dynamic wx[name], and direct this.data mutation', () => {
    const ctx = makeCtx('auto');
    const ir = analyzeScript(
      `const api = wx;
      Page({
        data: { x: 1 },
        load() {
          api.request({ url: 'https://example.com', success: () => {} });
          const k = 'showToast';
          wx[k]({ title: 'hi' });
          this.data.x = 2;
        }
      });`,
      'pages/api/index.js',
      ctx,
    );
    expect(ir.apiCalls).toHaveLength(2);
    expect(ir.apiCalls[0]?.api).toBe('wx.request');
    expect(ir.apiCalls[0]?.hasSuccess).toBe(true);
    expect(ir.apiCalls[1]?.dynamic).toBe(true);
    const codes = ctx.getDiagnostics().map((d) => d.code);
    expect(codes).toContain('MP4001');
    expect(codes).toContain('MP2007');
  });

  it('extracts observers, behaviors, triggerEvent, and lifetimes', () => {
    const ctx = makeCtx('auto');
    const ir = analyzeScript(
      `const myBehavior = require('../../behaviors/shared');
      Component({
        behaviors: [myBehavior],
        lifetimes: { attached() {} },
        pageLifetimes: { show() {} },
        observers: { 'a, b.**'(a, b) {} },
        methods: {
          onTap() { this.triggerEvent('change', { ok: true }, { bubbles: true }); }
        }
      });`,
      'components/x/index.js',
      ctx,
    );
    expect(ir.behaviors).toEqual(['../../behaviors/shared']);
    expect(ir.lifecycle.map((l) => `${l.phase}:${l.name}`)).toEqual([
      'component:attached',
      'pageLifetime:show',
    ]);
    expect(ir.observers).toHaveLength(1);
    expect(ir.observers[0]?.wildcard).toBe(true);
    expect(ir.triggerEvents[0]?.eventName).toBe('change');
    expect(ir.stateMode).toBe('store');
  });

  it('populates shorthand property implicit defaults and component options', () => {
    const ctx = makeCtx('auto');
    const ir = analyzeScript(
      `Component({
        options: { multipleSlots: true, addGlobalClass: true },
        externalClasses: ['custom-cls'],
        properties: { title: String, count: Number, enabled: Boolean }
      });`,
      'components/opt/index.js',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(ir.properties.map((p) => [p.name, p.initializer?.raw])).toEqual([
      ['title', '""'],
      ['count', '0'],
      ['enabled', 'false'],
    ]);
    expect(ir.componentOptions).toEqual({ multipleSlots: true, addGlobalClass: true });
    expect(ir.externalClasses).toEqual(['custom-cls']);
  });

  it('analyzes pureDataPattern, Component()-written pages, relations/export/definitionFilter, and selector/channel warnings', () => {
    const ctx = makeCtx('auto');
    const ir = analyzeScript(
      `Component({
        options: { pureDataPattern: /^_/ },
        relations: { '../item/index': { type: 'child' } },
        export() { return { ok: true }; },
        methods: {
          onLoad(query) {
            this.selectComponent('#child');
            this.getOpenerEventChannel();
          },
          onPullDownRefresh() {}
        }
      });`,
      'pages/comp-page/index.js',
      ctx,
    );
    expect(ir.componentOptions?.pureDataPattern).toBe('^_');
    expect(ir.isPageComponent).toBe(true);
    expect(ir.hasExportMethod).toBe(true);
    expect(ir.relations).toEqual(['../item/index']);
    expect(ir.lifecycle.map((l) => `${l.phase}:${l.name}`)).toEqual([
      'page:onLoad',
      'page:onPullDownRefresh',
    ]);
    const features = ctx.getDiagnostics().map((d) => d.feature);
    expect(features).toContain('script.relations');
    expect(features).toContain('script.componentExport');
    expect(features).toContain('script.selectComponent');
    expect(features).toContain('script.eventChannel');
  });
});
