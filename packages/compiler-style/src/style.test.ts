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
      `.card { padding: 20rpx; color: #333333; font-size: 28rpx; white-space: nowrap; filter: blur(4px); }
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

  it('supports calc arithmetic, env(safe-area-inset-*), keyframes, pseudo-classes, and non-blocking approximations', async () => {
    const ctx = makeCtx();
    const res = await parseStyleSource(
      `
      @keyframes floatIn {
        0% { opacity: 0; transform: translate3d(0, 20rpx, 0) scale(0.95); }
        100% { opacity: 1; transform: translate(0, 0) scale(1); }
      }
      @media (prefers-reduced-motion: reduce) { .card { animation: none; } }
      button::after { border: none; }
      .bar {
        position: fixed;
        bottom: calc(90px + env(safe-area-inset-bottom));
        padding: 10rpx 8rpx calc(10rpx + env(safe-area-inset-bottom));
        width: calc((100% - 40rpx) / 3);
        animation: floatIn 320ms cubic-bezier(0.16, 1, 0.3, 1) both;
      }
      .grid { display: grid; letter-spacing: 0.02em; }
      .row:first-child { margin-top: 0; }
      .row:last-child { margin-bottom: 0; }
      .btn[disabled] { opacity: 0.4; }
      `,
      'page.wxss',
      ctx,
    );
    const blocking = ctx.getDiagnostics().filter((d) => d.blocking);
    expect(blocking).toHaveLength(0);
    const bar = res.rules.find((r) => r.selector === '.bar')!;
    expect(bar.declarations.find((d) => d.property === 'position')?.value).toEqual({
      kind: 'string',
      value: 'absolute',
    });
    const bottom = bar.declarations.find((d) => d.property === 'bottom')?.value;
    expect(bottom).toMatchObject({ kind: 'length', px: 90, safeBottom: 1 });
    const padBottom = bar.declarations.find((d) => d.property === 'paddingBottom')?.value;
    expect(padBottom).toMatchObject({ kind: 'length', rpx: 10, safeBottom: 1 });
    const width = bar.declarations.find((d) => d.property === 'width')?.value;
    expect(width?.kind).toBe('length');
    if (width?.kind === 'length') {
      expect(width.vw).toBeCloseTo(100 / 3, 2);
      expect(width.rpx).toBeCloseTo(-40 / 3, 2);
    }
    expect(bar.declarations.find((d) => d.property === 'animation')?.value).toMatchObject({
      kind: 'motion',
      duration: '320ms',
    });
    expect(res.rules.some((r) => r.selector === 'button::after')).toBe(false);
    expect(res.rules.some((r) => r.selector === '.row:first-child')).toBe(true);
    expect(res.rules.some((r) => r.selector === '.btn[disabled]')).toBe(true);
  });

  it('preserves rpx lengths inside CSS transform declarations instead of leaking sentinels', async () => {
    const ctx = makeCtx();
    const res = await parseStyleSource(
      '.badge { transform: translateY(12rpx) rotate(-4deg); }',
      'badge.wxss',
      ctx,
    );
    expect(ctx.getDiagnostics().filter((d) => d.blocking)).toHaveLength(0);
    const decl = res.rules[0]!.declarations.find((d) => d.property === 'transform')!;
    expect(decl.value.kind).toBe('unsupported');
    if (decl.value.kind === 'unsupported') {
      expect(decl.value.raw).toContain('"__weappRpx":12');
      expect(decl.value.raw).not.toContain('910001');
    }
    const buckets = collectComponentStyleBuckets(
      [
        {
          id: 'el_1',
          kind: 'element',
          tag: 'view',
          span: { file: 'badge.wxml', start: 0, end: 10 },
          attrs: [
            {
              id: 'a1',
              name: 'class',
              value: { kind: 'literal', value: 'badge' },
              span: { file: 'badge.wxml', start: 0, end: 10 },
            },
          ],
          children: [],
          events: [],
        },
      ],
      res.rules,
      [],
      ctx.options,
      false,
    );
    const key = buckets.nodeStyleKeys.get('el_1')?.[0];
    expect(key).toBeDefined();
    expect(buckets.buckets.get(key!)?.hasRpx).toBe(true);
  });

  it('lowers inline-flex, grid-template-columns, and percentage translates accurately', async () => {
    const css = `
      .nav { display: inline-flex; }
      .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16rpx; }
      .centered-full { position: fixed; left: 50%; width: 100%; max-width: 480px; transform: translateX(-50%); }
      .centered-full.static { position: relative; left: auto; transform: none; }
      .pill { width: 56px; left: 50%; transform: translateX(-50%) scale(0.94); }
    `;
    const ctx = makeCtx();
    const parsed = await parseStyleSource(css, 'layout.css', ctx);

    const makeEl = (id: string, cls: string) => ({
      kind: 'element' as const,
      id,
      tag: 'view',
      attrs: [
        {
          name: 'class',
          value: { kind: 'literal' as const, value: cls },
          span: { file: 't.wxml', start: 0, end: 1 },
        },
      ],
      children: [],
      events: [],
    });

    const res = collectComponentStyleBuckets(
      [
        makeEl('nav_1', 'nav'),
        makeEl('grid_1', 'grid'),
        makeEl('bar_1', 'centered-full static'),
        makeEl('pill_1', 'pill'),
      ],
      parsed.rules,
      [],
      ctx.options,
      false,
    );

    const navBucket = res.buckets.get(res.nodeStyleKeys.get('nav_1')![0]!)!;
    expect(navBucket.declarations.display?.value).toEqual({ kind: 'string', value: 'flex' });

    const gridBucket = res.buckets.get(res.nodeStyleKeys.get('grid_1')![0]!)!;
    expect(gridBucket.grid).toBeDefined();
    expect(gridBucket.grid!.columns).toBe(2);
    const rowBucket = res.buckets.get(gridBucket.grid!.rowStyleKey)!;
    const cellBucket = res.buckets.get(gridBucket.grid!.cellStyleKey)!;
    expect(rowBucket.declarations.rowGap?.value).toEqual({
      kind: 'number',
      value: 16,
      unit: 'rpx',
    });
    expect(rowBucket.declarations.marginHorizontal?.value).toEqual({
      kind: 'number',
      value: -8,
      unit: 'rpx',
    });
    expect(cellBucket.declarations.width?.value).toEqual({ kind: 'percent', value: 50 });
    expect(cellBucket.declarations.paddingHorizontal?.value).toEqual({
      kind: 'number',
      value: 8,
      unit: 'rpx',
    });

    const pillBucket = res.buckets.get(res.nodeStyleKeys.get('pill_1')![0]!)!;
    expect(pillBucket.declarations.transform?.value).toEqual({
      kind: 'unsupported',
      raw: JSON.stringify([{ scale: 0.94 }, { translateX: -28 }]),
    });
  });

  it('resolves nested var() fallbacks, file-scoped custom props, inset, gradients, spread box-shadow, input text styles, and textClamp', async () => {
    const css = `
      .page-root { --yellow: #ffd21d; }
      .header { padding-top: calc(var(--safe-area-top, env(safe-area-inset-top)) + 10rpx); }
      .mask { position: fixed; inset: 0; visibility: hidden; }
      .cta { background: linear-gradient(90deg, #fe9319, #fed603); box-shadow: 0 0 0 4rpx #f3c640; }
      .badge { background: var(--yellow); }
      .field { color: #111111; font-size: 28rpx; }
      .ellipsis { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
    `;
    const ctx = makeCtx();
    const parsed = await parseStyleSource(css, 'deep.css', ctx);

    const makeEl = (id: string, tag: string, cls: string) => ({
      kind: 'element' as const,
      id,
      tag,
      attrs: [
        {
          name: 'class',
          value: { kind: 'literal' as const, value: cls },
          span: { file: 't.wxml', start: 0, end: 1 },
        },
      ],
      children: [],
      events: [],
    });

    const res = collectComponentStyleBuckets(
      [
        makeEl('h1', 'view', 'header'),
        makeEl('m1', 'view', 'mask'),
        makeEl('c1', 'view', 'cta'),
        makeEl('b1', 'view', 'badge'),
        makeEl('i1', 'input', 'field'),
        makeEl('t1', 'text', 'ellipsis'),
      ],
      parsed.rules,
      [],
      ctx.options,
      false,
    );

    const header = res.buckets.get(res.nodeStyleKeys.get('h1')![0]!)!;
    expect(header.declarations.paddingTop?.value).toMatchObject({
      kind: 'length',
      rpx: 10,
      safeTop: 1,
    });

    const mask = res.buckets.get(res.nodeStyleKeys.get('m1')![0]!)!;
    expect(mask.declarations.top?.value).toEqual({ kind: 'number', value: 0, unit: 'px' });
    expect(mask.declarations.right?.value).toEqual({ kind: 'number', value: 0, unit: 'px' });
    expect(mask.declarations.bottom?.value).toEqual({ kind: 'number', value: 0, unit: 'px' });
    expect(mask.declarations.left?.value).toEqual({ kind: 'number', value: 0, unit: 'px' });
    expect(mask.declarations.opacity?.value).toEqual({ kind: 'number', value: 0, unit: 'unitless' });

    const cta = res.buckets.get(res.nodeStyleKeys.get('c1')![0]!)!;
    expect(cta.declarations.backgroundColor?.value).toEqual({ kind: 'string', value: '#fe9319' });
    expect(cta.declarations.shadowColor?.value).toEqual({ kind: 'string', value: '#f3c640' });

    const badge = res.buckets.get(res.nodeStyleKeys.get('b1')![0]!)!;
    expect(badge.declarations.backgroundColor?.value).toEqual({ kind: 'string', value: '#ffd21d' });

    const inputBucket = res.buckets.get(res.nodeStyleKeys.get('i1')![0]!)!;
    expect(inputBucket.declarations.color?.value).toEqual({ kind: 'string', value: '#111111' });
    expect(inputBucket.declarations.fontSize?.value).toEqual({
      kind: 'number',
      value: 28,
      unit: 'rpx',
    });

    const ellipsis = res.buckets.get(res.nodeStyleKeys.get('t1')![0]!)!;
    expect(ellipsis.textClamp).toEqual({ numberOfLines: 1, ellipsizeMode: 'tail' });
  });
});
