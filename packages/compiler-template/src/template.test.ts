import { describe, expect, it } from 'vitest';
import { createCompilationContext, normalizeCompileOptions } from '@weapp-convertor/core';
import {
  analyzeTemplateScope,
  parseWxml,
  tokenizeInterpolation,
  decodeWxmlEntities,
} from './index.js';

function makeCtx() {
  return createCompilationContext(normalizeCompileOptions({}, 'view'));
}

describe('@weapp-convertor/compiler-template', () => {
  it('tokenizes nested braces and quotes accurately', () => {
    const ctx = makeCtx();
    const tokens = tokenizeInterpolation(
      'prefix {{ { a: "}}", b: 1 } }} suffix {{name}}',
      { file: 'a.wxml', start: 0, end: 46 },
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(tokens.map((t) => [t.kind, t.value])).toEqual([
      ['literal', 'prefix '],
      ['expression', ' { a: "}}", b: 1 } '],
      ['literal', ' suffix '],
      ['expression', 'name'],
    ]);
  });

  it('parses wx:if / wx:elif / wx:else chains and rejects orphan wx:else', () => {
    const ctx = makeCtx();
    const res = parseWxml(
      `<view wx:if="{{a > 1}}">A</view>\n<!-- comment -->\n<view wx:elif="{{a === 1}}">B</view>\n<view wx:else>C</view>`,
      'test.wxml',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(res.nodes).toHaveLength(1);
    expect(res.nodes[0]?.kind).toBe('if');
    if (res.nodes[0]?.kind === 'if') {
      expect(res.nodes[0].branches).toHaveLength(3);
      expect(res.nodes[0].branches[2]?.test).toBeNull();
    }

    const ctxErr = makeCtx();
    parseWxml(`<view wx:else>orphan</view>`, 'err.wxml', ctxErr);
    expect(ctxErr.getDiagnostics().some((d) => d.code === 'MP1002')).toBe(true);
  });

  it('parses same-node wx:for + wx:if with loop-scoped variables', () => {
    const ctx = makeCtx();
    const res = parseWxml(
      `<view wx:for="{{items}}" wx:for-item="product" wx:key="id" wx:if="{{product.visible}}">
        <text>{{product.name}}</text>
      </view>`,
      'list.wxml',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(res.nodes[0]?.kind).toBe('for');
    const scope = analyzeTemplateScope(res.nodes);
    expect(scope.freeVariables).toEqual(['items']);
  });

  it('blocks dangerous expressions like constructor/__proto__/eval/arbitrary calls', () => {
    const ctx = makeCtx();
    parseWxml(`<view>{{foo.constructor}}</view>`, 'sec.wxml', ctx);
    parseWxml(`<view>{{eval("1+1")}}</view>`, 'sec.wxml', ctx);
    parseWxml(`<view>{{foo()}}</view>`, 'sec.wxml', ctx);
    const diags = ctx.getDiagnostics();
    expect(diags.filter((d) => d.code === 'MP1005')).toHaveLength(3);
  });

  it('allows WXS module calls in WXML expressions', () => {
    const ctx = makeCtx();
    const res = parseWxml(
      `<wxs module="utils" src="./utils.wxs" /><text>{{utils.formatPrice(price)}}</text>`,
      'wxs.wxml',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    const scope = analyzeTemplateScope(res.nodes, new Set(['utils']));
    expect(scope.freeVariables).toEqual(['price']);
    expect(scope.wxsUsed).toEqual(['utils']);
  });

  it('supports wx:key="index" and empty/true catchtap propagation blocker', () => {
    const ctx = makeCtx();
    const res = parseWxml(
      `<view wx:for="{{list}}" wx:key="index" catchtap="">{{item}}</view>`,
      'catch.wxml',
      ctx,
    );
    expect(ctx.getDiagnostics().some((d) => d.code === 'MP1003' && !d.blocking)).toBe(true);
    const forNode = res.nodes[0];
    expect(forNode?.kind).toBe('for');
    if (forNode?.kind === 'for') {
      expect(forNode.key).toEqual({ kind: 'index' });
      const el = forNode.body[0];
      expect(el?.kind).toBe('element');
      if (el?.kind === 'element') {
        expect(el.events[0]?.handler).toBe('__noop__');
      }
    }
    expect(analyzeTemplateScope(res.nodes).handlers).toEqual([]);
  });

  it('supports unquoted mustache attributes, inline WXS with unescaped <, object shorthand, bitwise ~, and let:/mut-bind:', () => {
    const ctx = makeCtx();
    const res = parseWxml(
      `<!DOCTYPE wxml>
<wxs module="cmp">module.exports = { lt: function(a, b) { return a<b?1:0; } };</wxs>
<view wx:if={{ count > 0 }} hidden={{ isHidden }} data:meta-obj="{{ a: 1, flag: ~flags }}" mut-bind:tap="handleTap">
  <view let:student="{{ user.profile }}">
    <text>{{ student.name }} - {{ cmp.lt(count, 5) }}</text>
  </view>
</view>
<view wx:elif={{ count === 0 }}><text>zero</text></view>`,
      'spec.wxml',
      ctx,
    );

    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(res.wxsNodes[0]?.code).toContain('a<b?1:0');

    const ifNode = res.nodes[1];
    expect(ifNode?.kind).toBe('if');
    if (ifNode?.kind === 'if') {
      expect(ifNode.branches).toHaveLength(2);
      const branchBody = ifNode.branches[0]?.body[0];
      expect(branchBody?.kind).toBe('element');
      if (branchBody?.kind === 'element') {
        expect(branchBody.events[0]).toMatchObject({
          name: 'tap',
          mode: 'bind',
          handler: 'handleTap',
        });
        const metaAttr = branchBody.attrs.find((a) => a.name === 'data:meta-obj');
        expect(metaAttr?.value.kind).toBe('expression');
        const inner = branchBody.children[0];
        expect(inner?.kind).toBe('element');
        if (inner?.kind === 'element') {
          expect(inner.letBindings?.map((b) => b.name)).toEqual(['student']);
        }
      }
    }

    const scope = analyzeTemplateScope(res.nodes, new Set(['cmp']));
    expect(scope.freeVariables).toContain('flags');
    expect(scope.freeVariables).toContain('user');
    expect(scope.freeVariables).not.toContain('student');
  });
});

it('recovers from a stray slash and invalid character references', () => {
  const ctx = makeCtx();
  parseWxml('<view / broken />', 'broken.wxml', ctx);
  expect(ctx.getDiagnostics().map((d) => d.code)).toContain('MP1004');
  expect(decodeWxmlEntities('&#x110000; &amp;quot; &#128075;')).toBe('\ufffd &quot; 👋');
});

it('keeps comparisons, nested braces and markup strings inside text expressions', () => {
  const ctx = makeCtx();
  const source = '<text>👋 {{a<b ? {name: "}}<b>"}.name : c}}</text><view/>';
  const { nodes } = parseWxml(source, 'compare.wxml', ctx);
  expect(ctx.getDiagnostics()).toEqual([]);
  expect(nodes).toHaveLength(2);
  expect(nodes[1]?.span.start).toBe(source.indexOf('<view'));
  expect(analyzeTemplateScope(nodes).freeVariables.sort()).toEqual(['a', 'b', 'c']);
});

it('preserves attributes on elements immediately following Prettier multiline closing tags, respects custom wx:for-index, and scopes boolean attr checks to opening tag', () => {
  const ctx = makeCtx();
  const source = `<view><text
      wx:if="{{showTitle}}"
      class="title"
      >{{title}}</text
    ><image
      wx:if="{{imgUrl}}"
      class="hero"
      src="{{imgUrl}}"
      mode="widthFix"
      bindtap="onPreview"
    /><view disabled><input disabled="false" /></view><view wx:for="{{list}}" wx:for-index="idx" wx:key="idx" wx:if=" {{visible}} "><text>{{idx !== undefined ? idx : NaN}}</text></view></view>`;
  const { nodes } = parseWxml(source, 'prettier.wxml', ctx);
  expect(ctx.getDiagnostics().filter((d) => d.blocking)).toEqual([]);
  const root = nodes[0]!;
  expect(root.kind).toBe('element');
  if (root.kind === 'element') {
    const imgIf = root.children[1]!;
    expect(imgIf.kind).toBe('if');
    if (imgIf.kind === 'if') {
      const img = imgIf.branches[0]!.body[0]!;
      expect(img.kind).toBe('element');
      if (img.kind === 'element') {
        expect(img.tag).toBe('image');
        expect(img.attrs.map((a) => a.name)).toEqual(['class', 'src', 'mode']);
        expect(img.events.map((e) => e.name)).toEqual(['tap']);
      }
    }
    const btn = root.children[2]!;
    expect(btn.kind).toBe('element');
    if (btn.kind === 'element') {
      expect(btn.attrs.find((a) => a.name === 'disabled')?.value).toEqual({
        kind: 'literal',
        value: true,
      });
    }
    const loop = root.children[3]!;
    expect(loop.kind).toBe('for');
    if (loop.kind === 'for') {
      expect(loop.key).toEqual({ kind: 'index' });
    }
  }
  const scope = analyzeTemplateScope(nodes);
  expect(scope.freeVariables).not.toContain('undefined');
  expect(scope.freeVariables).not.toContain('NaN');
});
