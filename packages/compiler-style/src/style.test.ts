import { describe, expect, it } from 'vitest';
import {
  createCompilationContext,
  MemoryVirtualFileSystem,
  normalizeCompileOptions,
  type ComponentConfigIR,
  type UiNode,
} from '@weapp-convertor/core';
import {
  collectComponentStyleBuckets,
  collectGenericStyleBuckets,
  parseInlineStyleDeclarations,
  parseStyleSource,
  resolveCascadeForElement,
} from './index.js';

function makeCtx(files?: Record<string, string>) {
  const fs = new MemoryVirtualFileSystem(files);
  return createCompilationContext(normalizeCompileOptions({}, 'component'), fs);
}

describe('@weapp-convertor/compiler-style', () => {
  it('compiles SCSS nesting, variables, and rpx shorthand properties', async () => {
    const ctx = makeCtx({ 'styles/_vars.scss': '$primary: #1677ff;' });
    const res = await parseStyleSource(
      `@use '../../styles/vars';
      $local: #1677ff;
      .container {
        padding: 24rpx 12rpx;
        .title { font-size: 32rpx; font-weight: 600; color: $local; }
      }`,
      'components/counter/index.scss',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(res.rules.length).toBeGreaterThanOrEqual(2);
    const containerRule = res.rules.find((r) => r.selector === '.container');
    expect(containerRule?.declarations.map((d) => d.property)).toEqual([
      'paddingTop',
      'paddingRight',
      'paddingBottom',
      'paddingLeft',
    ]);
    expect(containerRule?.declarations[0]?.value).toEqual({
      kind: 'number',
      value: 24,
      unit: 'rpx',
    });
  });

  it('compiles Less with VFS imports and blocks @plugin and traversal escapes', async () => {
    const ctx = makeCtx({ 'styles/tokens.less': '@brand: #ff4d4f;' });
    const ok = await parseStyleSource(
      `@import '../../styles/tokens'; .btn { background-color: @brand; border-radius: 12rpx; }`,
      'components/btn/index.less',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(ok.dependencies).toEqual(['styles/tokens.less']);

    const ctxBadPlugin = makeCtx();
    await parseStyleSource(`@plugin "evil-plugin"; .a { color: red; }`, 'a.less', ctxBadPlugin);
    expect(ctxBadPlugin.getDiagnostics().some((d) => d.code === 'MP3003')).toBe(true);

    const ctxBadTraversal = makeCtx();
    await parseStyleSource(`@import "../../../etc/passwd";`, 'a.less', ctxBadTraversal);
    expect(
      ctxBadTraversal.getDiagnostics().some((d) => d.code === 'MP3005' || d.code === 'MP3003'),
    ).toBe(true);
  });

  it('blocks external/traversal Sass imports', async () => {
    const ctx = makeCtx();
    await parseStyleSource(`@import "https://evil.com/a.scss";`, 'a.scss', ctx);
    expect(ctx.getDiagnostics().some((d) => d.code === 'MP3003' || d.code === 'MP3005')).toBe(true);
  });

  it('resolves CSS cascade by !important, specificity, and source order', async () => {
    const ctx = makeCtx();
    const res = await parseStyleSource(
      `.box { color: red !important; padding: 10rpx; }
      #main.box { color: blue; padding: 20rpx; }
      .parent > .box { padding: 30rpx; }`,
      'index.wxss',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    const resolved = resolveCascadeForElement(
      { tag: 'view', classes: ['box'], id: 'main' },
      [{ tag: 'view', classes: ['parent'] }],
      res.rules,
    );
    // !important beats #main specificity for color; .parent > .box has specificity [0,2,0] < #main.box [1,1,0]
    expect(resolved.declarations['color']?.value).toEqual({ kind: 'string', value: 'red' });
    expect(resolved.declarations['paddingTop']?.value).toEqual({
      kind: 'number',
      value: 20,
      unit: 'rpx',
    });
  });

  it('emits diagnostics for unsupported selectors and CSS units', async () => {
    const ctx = makeCtx();
    await parseStyleSource(
      `.btn:hover { width: 10rem; position: fixed; display: grid; }`,
      'bad.wxss',
      ctx,
    );
    const codes = ctx.getDiagnostics().map((d) => d.code);
    expect(codes).toContain('MP3002');
    expect(codes).toContain('MP3004');
  });

  it('splits text-only props from View buckets, inherits text styles, and skips invalid RN props', async () => {
    const ctx = makeCtx();
    const span = { file: 'card.wxml', start: 0, end: 10 };
    const templateNodes: UiNode[] = [
      {
        id: 'el_card',
        span,
        kind: 'element',
        tag: 'view',
        attrs: [{ name: 'class', value: { kind: 'literal', value: 'card' }, span }],
        events: [],
        children: [
          {
            id: 'el_title',
            span,
            kind: 'element',
            tag: 'text',
            attrs: [{ name: 'class', value: { kind: 'literal', value: 'title' }, span }],
            events: [],
            children: [
              { id: 'txt_hi', span, kind: 'text', parts: [{ kind: 'literal', value: 'Hi' }] },
            ],
          },
          {
            id: 'el_btn',
            span,
            kind: 'element',
            tag: 'button',
            attrs: [],
            events: [],
            children: [
              { id: 'txt_go', span, kind: 'text', parts: [{ kind: 'literal', value: 'Go' }] },
            ],
          },
        ],
      },
    ];
    const config: ComponentConfigIR = {
      component: true,
      usingComponents: {},
      styleIsolation: 'isolated',
      addGlobalClass: false,
      externalClasses: [],
      multipleSlots: false,
    };
    const styles = await parseStyleSource(
      `.card { padding: 20rpx; color: #333333; font-size: 28rpx; white-space: nowrap; }
       .title { color: #ff0000; }`,
      'card.wxss',
      ctx,
    );
    expect(ctx.getDiagnostics().some((d) => d.code === 'MP3004' && !d.blocking)).toBe(true);

    const { buckets, nodeStyleKeys, nodeTextStyleKeys } = collectComponentStyleBuckets(
      templateNodes,
      styles.rules,
      [],
      config,
      false,
    );

    const viewEl = templateNodes[0]!;
    const cardBucketKey = nodeStyleKeys.get(viewEl.id)?.[0];
    expect(cardBucketKey).toBeDefined();
    const cardDecls = buckets.get(cardBucketKey!)!.declarations;
    // View bucket must NOT contain color, fontSize, or whiteSpace
    expect(cardDecls['paddingTop']).toBeDefined();
    expect(cardDecls['color']).toBeUndefined();
    expect(cardDecls['fontSize']).toBeUndefined();
    expect(cardDecls['whiteSpace']).toBeUndefined();

    // Child <text class="title"> inherits fontSize: 28rpx and overrides color: #ff0000
    if (viewEl.kind === 'element') {
      const titleEl = viewEl.children[0]!;
      const titleKey = nodeStyleKeys.get(titleEl.id)?.[0];
      expect(titleKey).toBeDefined();
      const titleDecls = buckets.get(titleKey!)!.declarations;
      expect(titleDecls['color']?.value).toEqual({ kind: 'string', value: '#ff0000' });
      expect(titleDecls['fontSize']?.value).toEqual({ kind: 'number', value: 28, unit: 'rpx' });

      // Child <button> inner <Text> gets inherited text style key
      const btnEl = viewEl.children[1]!;
      expect(nodeTextStyleKeys.get(btnEl.id)?.length).toBe(1);
    }

    const inlineDecls = parseInlineStyleDeclarations(
      'padding: 16rpx; background-color: #ffffff',
      { file: 'a.wxml', start: 0, end: 10 },
      ctx,
    );
    expect(inlineDecls.map((d) => d.property)).toEqual([
      'paddingTop',
      'paddingRight',
      'paddingBottom',
      'paddingLeft',
      'backgroundColor',
    ]);
  });

  it('captures :host and :host .child component styles into hostStyleBucket', async () => {
    const ctx = makeCtx();
    const span = { file: 'card.wxml', start: 0, end: 10 };
    const templateNodes: UiNode[] = [
      {
        id: 'el_title',
        span,
        kind: 'element',
        tag: 'text',
        attrs: [{ name: 'class', value: { kind: 'literal', value: 'title' }, span }],
        events: [],
        children: [{ id: 'txt_hi', span, kind: 'text', parts: [{ kind: 'literal', value: 'Hi' }] }],
      },
    ];
    const config: ComponentConfigIR = {
      component: true,
      usingComponents: {},
      styleIsolation: 'isolated',
      addGlobalClass: false,
      externalClasses: [],
      multipleSlots: false,
    };
    const styles = await parseStyleSource(
      `:host { padding: 16rpx; background-color: #ffffff; color: #222222; }
       :host .title { font-size: 30rpx; }`,
      'card.wxss',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);

    const { buckets, nodeStyleKeys, hostStyleBucket } = collectComponentStyleBuckets(
      templateNodes,
      styles.rules,
      [],
      config,
      false,
    );

    expect(hostStyleBucket).toBeDefined();
    expect(hostStyleBucket?.styleKey).toBe('__host__');
    expect(hostStyleBucket?.declarations['backgroundColor']?.value).toEqual({
      kind: 'string',
      value: '#ffffff',
    });
    expect(hostStyleBucket?.declarations['color']).toBeUndefined();

    const titleKey = nodeStyleKeys.get('el_title')?.[0];
    expect(titleKey).toBeDefined();
    const titleDecls = buckets.get(titleKey!)!.declarations;
    expect(titleDecls['color']?.value).toEqual({ kind: 'string', value: '#222222' });
    expect(titleDecls['fontSize']?.value).toEqual({ kind: 'number', value: 30, unit: 'rpx' });

    // Platform-agnostic collectGenericStyleBuckets keeps text props on container nodes
    const generic = collectGenericStyleBuckets(templateNodes, styles.rules, [], config, false, {
      splitTextOnlyProps: false,
    });
    expect(generic.hostStyleBucket?.declarations['color']?.value).toEqual({
      kind: 'string',
      value: '#222222',
    });
  });
});
