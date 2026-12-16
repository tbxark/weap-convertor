import * as t from '@babel/types';
import type { CompilationContext } from './context.js';
// Explicit TypeScript annotations always win. Infer only from operations on this binding.
export function annotateParameter(
  param: t.Identifier,
  refs: readonly { parent: t.Node; node: t.Node }[],
  file: string,
  ctx: CompilationContext,
) {
  if (param.typeAnnotation) return;
  const uses = new Set<string>();
  for (const { parent, node } of refs) {
    if (t.isMemberExpression(parent) && parent.object === node && t.isIdentifier(parent.property)) {
      const key = parent.property.name;
      if (
        [
          'trim',
          'toUpperCase',
          'toLowerCase',
          'split',
          'substring',
          'charAt',
          'replace',
          'startsWith',
          'endsWith',
        ].includes(key)
      )
        uses.add('string');
      else if (key === 'length') uses.add('length');
      else if (['toFixed', 'toPrecision'].includes(key)) uses.add('number');
      else uses.add('unknown');
    } else if (t.isBinaryExpression(parent)) {
      const other = parent.left === node ? parent.right : parent.left;
      if (
        ['-', '*', '/', '%', '**', '|', '&', '^', '<<', '>>'].includes(parent.operator) ||
        t.isNumericLiteral(other)
      )
        uses.add('number');
      else if (t.isStringLiteral(other) && parent.operator !== '+') uses.add('string');
    }
  }
  if (uses.has('string')) uses.delete('length');
  let type: t.TSType;
  if (uses.size === 1 && uses.has('number')) type = t.tsNumberKeyword();
  else if (uses.size === 1 && uses.has('string')) type = t.tsStringKeyword();
  else if (uses.size === 1 && uses.has('length')) {
    const length = t.tsTypeLiteral([
      t.tsPropertySignature(t.identifier('length'), t.tsTypeAnnotation(t.tsNumberKeyword())),
    ]);
    type = refs.some(
      (r) =>
        t.isBinaryExpression(r.parent) &&
        [r.parent.left, r.parent.right].some((n) => t.isNullLiteral(n)),
    )
      ? t.tsUnionType([length, t.tsNullKeyword(), t.tsUndefinedKeyword()])
      : length;
  } else if (!refs.length || refs.every((r) => t.isReturnStatement(r.parent)))
    type = t.tsUnknownKeyword();
  else {
    type = t.tsAnyKeyword();
    ctx.addDiagnostic({
      code: 'MP2010',
      severity: 'warning',
      blocking: false,
      feature: 'type.fallback',
      span: { file, start: param.start ?? 0, end: param.end ?? 0 },
      message: 'Review inferred any for parameter ' + param.name + ' in ' + file,
    });
  }
  param.typeAnnotation = t.tsTypeAnnotation(type);
}
