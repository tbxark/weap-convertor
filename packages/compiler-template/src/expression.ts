import { parseExpression } from '@babel/parser';
import * as t from '@babel/types';
import {
  DiagnosticCodes,
  type CompilationContext,
  type Expr,
  type Segment,
  type SourceSpan,
} from '@weapp-convertor/core';

const FORBIDDEN_GLOBALS = new Set([
  'eval',
  'Function',
  'globalThis',
  'window',
  'global',
  'self',
  'process',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'arguments',
]);

const FORBIDDEN_PROPERTIES = new Set(['__proto__', 'constructor', 'prototype']);

export interface RawToken {
  kind: 'literal' | 'expression';
  value: string;
  startOffset: number;
  endOffset: number;
}

// Returns the exclusive end of a mustache, or -1 if it is unterminated.
export function findInterpolationEnd(raw: string, open: number): number {
  let quote: string | undefined;
  let depth = 0;
  for (let i = open + 2; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      if (depth > 0) depth--;
      else if (raw[i + 1] === '}') return i + 2;
    }
  }
  return -1;
}

export function tokenizeInterpolation(
  raw: string,
  baseSpan: SourceSpan,
  ctx: CompilationContext,
): RawToken[] {
  const tokens: RawToken[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const openIdx = raw.indexOf('{{', cursor);
    if (openIdx === -1) {
      if (cursor < raw.length) {
        tokens.push({
          kind: 'literal',
          value: raw.slice(cursor),
          startOffset: baseSpan.start + cursor,
          endOffset: baseSpan.start + raw.length,
        });
      }
      break;
    }

    if (openIdx > cursor) {
      tokens.push({
        kind: 'literal',
        value: raw.slice(cursor, openIdx),
        startOffset: baseSpan.start + cursor,
        endOffset: baseSpan.start + openIdx,
      });
    }

    const end = findInterpolationEnd(raw, openIdx);
    if (end !== -1) {
      tokens.push({
        kind: 'expression',
        value: raw.slice(openIdx + 2, end - 2),
        startOffset: baseSpan.start + openIdx,
        endOffset: baseSpan.start + end,
      });
      cursor = end;
      continue;
    }
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
      severity: 'error',
      message: 'Unclosed WXML mustache interpolation "{{"',
      span: {
        file: baseSpan.file,
        start: baseSpan.start + openIdx,
        end: baseSpan.end,
      },
      suggestion: 'Close the expression with "}}"',
      feature: 'template.interpolation',
      blocking: true,
    });
    tokens.push({
      kind: 'literal',
      value: raw.slice(openIdx),
      startOffset: baseSpan.start + openIdx,
      endOffset: baseSpan.end,
    });
    break;
  }

  return tokens;
}

function validateAstNode(
  node: t.Node,
  span: SourceSpan,
  ctx: CompilationContext,
  wxsModules: ReadonlySet<string>,
): boolean {
  if (
    t.isIdentifier(node) ||
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isTemplateElement(node)
  ) {
    if (t.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.name)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSAFE_EXPRESSION,
        severity: 'error',
        message: `Forbidden global identifier "${node.name}" in WXML expression`,
        span,
        feature: 'template.expression',
        blocking: true,
      });
      return false;
    }
    return true;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    if (
      !node.computed &&
      t.isIdentifier(node.property) &&
      FORBIDDEN_PROPERTIES.has(node.property.name)
    ) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSAFE_EXPRESSION,
        severity: 'error',
        message: `Forbidden property access ".${node.property.name}" in WXML expression`,
        span,
        feature: 'template.expression',
        blocking: true,
      });
      return false;
    }
    if (
      node.computed &&
      t.isStringLiteral(node.property) &&
      FORBIDDEN_PROPERTIES.has(node.property.value)
    ) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSAFE_EXPRESSION,
        severity: 'error',
        message: `Forbidden property access ["${node.property.value}"] in WXML expression`,
        span,
        feature: 'template.expression',
        blocking: true,
      });
      return false;
    }
    return (
      validateAstNode(node.object, span, ctx, wxsModules) &&
      (!node.computed || validateAstNode(node.property, span, ctx, wxsModules))
    );
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every((el) => el === null || validateAstNode(el, span, ctx, wxsModules));
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((prop) => {
      if (t.isObjectProperty(prop)) {
        const key = t.isStringLiteral(prop.key)
          ? prop.key.value
          : !prop.computed && t.isIdentifier(prop.key)
            ? prop.key.name
            : undefined;
        if (key && FORBIDDEN_PROPERTIES.has(key)) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSAFE_EXPRESSION,
            severity: 'error',
            message: `Forbidden object key "${key}" in WXML expression`,
            span,
            feature: 'template.expression',
            blocking: true,
          });
          return false;
        }
        const keyOk = !prop.computed || validateAstNode(prop.key, span, ctx, wxsModules);
        return keyOk && validateAstNode(prop.value, span, ctx, wxsModules);
      }
      if (t.isSpreadElement(prop)) {
        return validateAstNode(prop.argument, span, ctx, wxsModules);
      }
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSAFE_EXPRESSION,
        severity: 'error',
        message: `Unsupported object member "${prop.type}" in WXML expression`,
        span,
        feature: 'template.expression',
        blocking: true,
      });
      return false;
    });
  }

  if (t.isSpreadElement(node)) {
    return validateAstNode(node.argument, span, ctx, wxsModules);
  }

  if (t.isUnaryExpression(node)) {
    if (!['!', '+', '-', '~', 'typeof', 'void'].includes(node.operator)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSAFE_EXPRESSION,
        severity: 'error',
        message: `Unsupported unary operator "${node.operator}" in WXML expression`,
        span,
        feature: 'template.expression',
        blocking: true,
      });
      return false;
    }
    return validateAstNode(node.argument, span, ctx, wxsModules);
  }

  if (t.isBinaryExpression(node) || t.isLogicalExpression(node)) {
    return (
      validateAstNode(node.left, span, ctx, wxsModules) &&
      validateAstNode(node.right, span, ctx, wxsModules)
    );
  }

  if (t.isConditionalExpression(node)) {
    return (
      validateAstNode(node.test, span, ctx, wxsModules) &&
      validateAstNode(node.consequent, span, ctx, wxsModules) &&
      validateAstNode(node.alternate, span, ctx, wxsModules)
    );
  }

  if (t.isTemplateLiteral(node)) {
    return node.expressions.every((expr) => validateAstNode(expr, span, ctx, wxsModules));
  }

  if (t.isParenthesizedExpression(node)) {
    return validateAstNode(node.expression, span, ctx, wxsModules);
  }

  if (t.isCallExpression(node)) {
    // Allow WXS module function calls (e.g. utils.formatPrice(price))
    if (
      t.isMemberExpression(node.callee) &&
      !node.callee.computed &&
      t.isIdentifier(node.callee.object) &&
      wxsModules.has(node.callee.object.name) &&
      t.isIdentifier(node.callee.property) &&
      !FORBIDDEN_PROPERTIES.has(node.callee.property.name)
    ) {
      return node.arguments.every((arg) => validateAstNode(arg, span, ctx, wxsModules));
    }
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSAFE_EXPRESSION,
      severity: 'error',
      message:
        'Arbitrary function calls are disallowed in WXML expressions; use WXS or computed data',
      span,
      suggestion: 'Move computation into controller JS/TS or a <wxs> module function',
      feature: 'template.expression',
      blocking: true,
    });
    return false;
  }

  ctx.addDiagnostic({
    code: DiagnosticCodes.UNSAFE_EXPRESSION,
    severity: 'error',
    message: `Unsupported expression syntax "${node.type}" in WXML`,
    span,
    feature: 'template.expression',
    blocking: true,
  });
  return false;
}

export function parseWxmlExpression(
  raw: string,
  span: SourceSpan,
  ctx: CompilationContext,
  wxsModules: ReadonlySet<string>,
): Expr | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
      severity: 'error',
      message: 'Empty WXML expression "{{}}"',
      span,
      feature: 'template.expression',
      blocking: true,
    });
    return null;
  }

  // WXML object shorthand inside wx:for/template data e.g. {{ {a, b: 1} }} or template data="{{a, b: c}}"
  const candidate = trimmed;
  try {
    const ast = parseExpression(candidate, {
      plugins: [],
      allowAwaitOutsideFunction: false,
    });
    if (!validateAstNode(ast, span, ctx, wxsModules)) {
      return null;
    }
    return { ast, raw: candidate, span };
  } catch (err) {
    // Support WXML object literal shorthand without outer braces: {{ a: 1, b }} -> { a: 1, b }
    if (!candidate.startsWith('{') && (candidate.includes(':') || candidate.startsWith('...'))) {
      try {
        const wrapped = `{ ${candidate} }`;
        const ast = parseExpression(wrapped, {
          plugins: [],
          allowAwaitOutsideFunction: false,
        });
        if (!validateAstNode(ast, span, ctx, wxsModules)) {
          return null;
        }
        return { ast, raw: wrapped, span };
      } catch {
        // fall through to original error
      }
    }
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
      severity: 'error',
      message: `Invalid WXML expression "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
      span,
      feature: 'template.expression',
      blocking: true,
    });
    return null;
  }
}

export function parseTemplateDataExpression(
  raw: string,
  span: SourceSpan,
  ctx: CompilationContext,
  wxsModules: ReadonlySet<string>,
): Expr | null {
  const tokens = tokenizeInterpolation(raw, span, ctx);
  if (tokens.length === 1 && tokens[0]?.kind === 'expression') {
    const inner = tokens[0].value.trim();
    // In WXML <template is="foo" data="{{...obj, a: 1}}" /> or data="{{a: 1, b: 2}}"
    const wrapped = inner.startsWith('{') ? inner : `{${inner}}`;
    return parseWxmlExpression(wrapped, span, ctx, wxsModules);
  }
  return null;
}

export function decodeWxmlEntities(text: string): string {
  const named: Record<string, string> = {
    lt: '<',
    gt: '>',
    amp: '&',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
  };
  return text.replace(/&(lt|gt|amp|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);/g, (_, key: string) => {
    if (!key.startsWith('#')) return named[key]!;
    const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
      ? String.fromCodePoint(code)
      : '\ufffd';
  });
}

export function buildSegments(
  raw: string,
  span: SourceSpan,
  ctx: CompilationContext,
  wxsModules: ReadonlySet<string>,
  decodeEntities = false,
): Segment[] {
  const tokens = tokenizeInterpolation(raw, span, ctx);
  const segments: Segment[] = [];
  for (const token of tokens) {
    if (token.kind === 'literal') {
      const value = decodeEntities ? decodeWxmlEntities(token.value) : token.value;
      if (value.length > 0) {
        segments.push({ kind: 'literal', value });
      }
    } else {
      const exprSpan: SourceSpan = {
        file: span.file,
        start: token.startOffset,
        end: token.endOffset,
      };
      const expr = parseWxmlExpression(token.value, exprSpan, ctx, wxsModules);
      if (expr) {
        segments.push({ kind: 'expression', value: expr });
      } else {
        segments.push({ kind: 'literal', value: '' });
      }
    }
  }
  return segments;
}
