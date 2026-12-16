import { describe, expect, it } from 'vitest';
import { createCompilationContext, normalizeCompileOptions } from '@weapp-convertor/core';
import { compileWxsModule } from './index.js';

describe('@weapp-convertor/compiler-wxs', () => {
  it('compiles pure WXS functions and getDate/getRegExp to TypeScript exports', async () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'component'));
    const mod = await compileWxsModule(
      'utils',
      `function formatPrice(cents) {
        return (cents / 100).toFixed(2);
      }
      var today = function() { return getDate().getFullYear(); };
      module.exports = {
        formatPrice: formatPrice,
        today: today
      };`,
      'components/card/utils.wxs',
      'src/generated/wxs/utils.ts',
      ctx,
    );
    expect(ctx.getDiagnostics()).toHaveLength(0);
    expect(mod.exports.map((e) => e.name)).toEqual(['formatPrice', 'today']);
    expect(mod.code).toContain('export { formatPrice }');
    expect(mod.code).toContain('function getDate(');
  });

  it('blocks unsafe WXS syntax like new Date(), this, and eval', async () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'component'));
    await compileWxsModule(
      'bad',
      `function f() { eval("1"); return new Date(); } module.exports = { f: f };`,
      'bad.wxs',
      'src/generated/wxs/bad.ts',
      ctx,
    );
    const codes = ctx.getDiagnostics().map((d) => d.code);
    expect(codes).toContain('MP6001');
  });

  it('warns on ES6 syntax & non-stdlib globals, lowers require() deps and module.exports = ident', async () => {
    const ctx = createCompilationContext(normalizeCompileOptions({}, 'component'));
    const mod = await compileWxsModule(
      'calc',
      `var helper = require('./helper.wxs');
      const factor = 2;
      var doubleIt = function(n) { return helper.mul(n, factor) + unknownGlobal; };
      module.exports = doubleIt;`,
      'pages/home/calc.wxs',
      'src/generated/wxs/Home_calc.ts',
      ctx,
    );
    const features = ctx.getDiagnostics().map((d) => d.feature);
    expect(features).toContain('wxs.es5');
    expect(features).toContain('wxs.globals');
    expect(ctx.getDiagnostics().every((d) => !d.blocking)).toBe(true);
    expect(mod.dependencies).toEqual(['pages/home/helper.wxs']);
    expect(mod.code).toContain('import * as _wxs_dep_0 from "./deps/pages/home/helper"');
    expect(mod.code).toContain('export default doubleIt');
    expect(mod.code).toContain('export { doubleIt }');
  });
});
