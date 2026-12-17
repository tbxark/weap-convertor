import postcss, { type AtRule, type Declaration, type Rule } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import valueParser from 'postcss-value-parser';
import { getPropertyName, getStylesForProperty } from 'css-to-react-native';
import {
  applyResolveAlias,
  createNodeId,
  DiagnosticCodes,
  hasPathTraversal,
  normalizePosixPath,
  type CompilationContext,
  type SourceSpan,
  type StyleDeclarationIR,
  type StyleRuleIR,
  type StyleSelectorPart,
  type StyleValueIR,
} from '@weapp-convertor/core';
import { preprocessStyle } from './preprocessor.js';
import { isValidRnStyleProp } from './rn-props.js';

const UNSUPPORTED_UNITS = /\b-?\d*\.?\d+(rem|em|vw|vh|vmin|vmax|pt|cm|mm|in)\b/i;

function isSupportedPseudoOrAttr(node: selectorParser.Node): boolean {
  if (node.type === 'pseudo') {
    const val = node.value.trim().toLowerCase();
    return (
      val === ':host' ||
      val === ':first-child' ||
      val === ':last-child' ||
      /^:nth-child\((?:even|odd|\d+)\)$/i.test(val)
    );
  }
  if (node.type === 'attribute') {
    return node.attribute.trim().toLowerCase() === 'disabled' && !node.operator;
  }
  return false;
}

function isIgnoredResetSelector(rawSelector: string): boolean {
  const s = rawSelector.trim().toLowerCase();
  return /::-webkit-scrollbar/.test(s) || /(?:^|[\s>])button(?:\.[a-z0-9_-]+)*::?after$/.test(s);
}

function parseSingleSelector(
  rawSelector: string,
  span: SourceSpan,
  ctx: CompilationContext,
): {
  parsed: StyleSelectorPart;
  specificity: [number, number, number];
} {
  if (isIgnoredResetSelector(rawSelector)) {
    return {
      parsed: {
        raw: rawSelector.trim(),
        classes: [],
        ids: [],
        tags: [],
        combinators: [],
        supported: false,
        ignored: true,
      },
      specificity: [0, 0, 0],
    };
  }

  const classes: string[] = [];
  const ids: string[] = [];
  const tags: string[] = [];
  const combinators: StyleSelectorPart['combinators'] = [];
  let supported = true;
  let unsupportedReason: string | undefined;

  const processor = selectorParser((root) => {
    root.each((selector) => {
      selector.walk((node) => {
        if (node.type === 'class') {
          classes.push(node.value);
        } else if (node.type === 'id') {
          ids.push(node.value);
        } else if (node.type === 'tag') {
          tags.push(node.value);
        } else if (node.type === 'combinator') {
          if (node.value === ' ') {
            combinators.push('descendant');
          } else if (node.value === '>') {
            combinators.push('child');
          } else {
            supported = false;
            unsupportedReason = `Unsupported combinator "${node.value}"`;
          }
        } else if (node.type === 'pseudo' && node.value === ':host') {
          tags.push(':host');
        } else if (isSupportedPseudoOrAttr(node)) {
          if (node.type === 'attribute') classes.push('__attr_disabled__');
        } else if (
          node.type === 'pseudo' ||
          node.type === 'attribute' ||
          node.type === 'universal'
        ) {
          supported = false;
          unsupportedReason = `Unsupported selector token "${node.toString()}"`;
        }
      });
    });
  });

  try {
    processor.processSync(rawSelector);
  } catch (err) {
    supported = false;
    unsupportedReason = err instanceof Error ? err.message : String(err);
  }

  if (!supported) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_SELECTOR_OR_RULE,
      severity: 'warning',
      message: `Unsupported CSS selector "${rawSelector}": ${unsupportedReason ?? 'invalid syntax'}`,
      span,
      suggestion: 'Use simple class, id, tag, descendant, or child selectors',
      feature: 'style.selector',
      blocking: false,
    });
  }

  const specificity: [number, number, number] = [ids.length, classes.length, tags.length];

  return {
    parsed: {
      raw: rawSelector.trim(),
      classes,
      ids,
      tags,
      combinators,
      supported,
      ...(unsupportedReason ? { unsupportedReason } : {}),
    },
    specificity,
  };
}

function convertRawValueToIR(
  prop: string,
  val: unknown,
  rpxPlaceholders: Map<number, number>,
  pxScale: number,
): StyleValueIR {
  if (typeof val === 'number') {
    const rpxOrig = rpxPlaceholders.get(val);
    if (rpxOrig !== undefined) {
      return { kind: 'number', value: rpxOrig, unit: 'rpx' };
    }
    // Check unitless RN properties vs px properties
    if (
      prop === 'opacity' ||
      prop === 'flex' ||
      prop === 'flexGrow' ||
      prop === 'flexShrink' ||
      prop === 'zIndex' ||
      prop === 'elevation' ||
      prop === 'aspectRatio' ||
      prop === 'fontWeight'
    ) {
      return { kind: 'number', value: val, unit: 'unitless' };
    }
    return { kind: 'number', value: val * pxScale, unit: 'px' };
  }
  if (typeof val === 'string') {
    if (val.endsWith('%')) {
      const pct = Number(val.slice(0, -1));
      if (!Number.isNaN(pct)) {
        return { kind: 'percent', value: pct };
      }
    }
    return { kind: 'string', value: val };
  }
  return { kind: 'unsupported', raw: String(val) };
}

interface LengthAcc {
  px: number;
  rpx: number;
  vw: number;
  vh: number;
  pct: number;
  safeTop: number;
  safeBottom: number;
  safeLeft: number;
  safeRight: number;
  scalar?: number;
}

const ZERO_LEN = (): LengthAcc => ({
  px: 0,
  rpx: 0,
  vw: 0,
  vh: 0,
  pct: 0,
  safeTop: 0,
  safeBottom: 0,
  safeLeft: 0,
  safeRight: 0,
});

function addLen(a: LengthAcc, b: LengthAcc, sign = 1): LengthAcc {
  return {
    px: a.px + sign * b.px,
    rpx: a.rpx + sign * b.rpx,
    vw: a.vw + sign * b.vw,
    vh: a.vh + sign * b.vh,
    pct: a.pct + sign * b.pct,
    safeTop: a.safeTop + sign * b.safeTop,
    safeBottom: a.safeBottom + sign * b.safeBottom,
    safeLeft: a.safeLeft + sign * b.safeLeft,
    safeRight: a.safeRight + sign * b.safeRight,
  };
}

function scaleLen(a: LengthAcc, factor: number): LengthAcc {
  return {
    px: a.px * factor,
    rpx: a.rpx * factor,
    vw: a.vw * factor,
    vh: a.vh * factor,
    pct: a.pct * factor,
    safeTop: a.safeTop * factor,
    safeBottom: a.safeBottom * factor,
    safeLeft: a.safeLeft * factor,
    safeRight: a.safeRight * factor,
  };
}

function tokenizeCalc(input: string): string[] | undefined {
  const tokens: string[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ('()*/+'.includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '-') {
      // Distinguish binary minus vs unary negative number
      const prev = tokens[tokens.length - 1];
      const unary = !prev || prev === '(' || '+-*/'.includes(prev);
      if (unary && /[\d.]/.test(input[i + 1] ?? '')) {
        let j = i + 1;
        while (j < input.length && /[a-zA-Z0-9.%]/.test(input[j]!)) j++;
        tokens.push(input.slice(i, j));
        i = j;
        continue;
      }
      tokens.push('-');
      i++;
      continue;
    }
    if (input.slice(i).toLowerCase().startsWith('env(')) {
      let depth = 0;
      let j = i;
      while (j < input.length) {
        if (input[j] === '(') depth++;
        else if (input[j] === ')') {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
        j++;
      }
      tokens.push(input.slice(i, j));
      i = j;
      continue;
    }
    const m = /^(\d*\.?\d+(?:r?px|v[wh]|%)?)/i.exec(input.slice(i));
    if (!m) return undefined;
    tokens.push(m[1]!);
    i += m[1]!.length;
  }
  return tokens;
}

function evalCalcTokens(tokens: string[]): LengthAcc | undefined {
  let pos = 0;
  function parseExpr(): LengthAcc | undefined {
    let left = parseTerm();
    if (!left) return undefined;
    while (pos < tokens.length && (tokens[pos] === '+' || tokens[pos] === '-')) {
      const op = tokens[pos++]!;
      const right = parseTerm();
      if (!right) return undefined;
      if (left.scalar !== undefined || right.scalar !== undefined) return undefined;
      left = addLen(left, right, op === '-' ? -1 : 1);
    }
    return left;
  }
  function parseTerm(): LengthAcc | undefined {
    let left = parseFactor();
    if (!left) return undefined;
    while (pos < tokens.length && (tokens[pos] === '*' || tokens[pos] === '/')) {
      const op = tokens[pos++]!;
      const right = parseFactor();
      if (!right) return undefined;
      if (op === '*') {
        if (right.scalar !== undefined) {
          left =
            left.scalar !== undefined
              ? { ...ZERO_LEN(), scalar: left.scalar * right.scalar }
              : scaleLen(left, right.scalar);
        } else if (left.scalar !== undefined) {
          left = scaleLen(right, left.scalar);
        } else {
          return undefined;
        }
      } else {
        if (right.scalar === undefined || right.scalar === 0) return undefined;
        left =
          left.scalar !== undefined
            ? { ...ZERO_LEN(), scalar: left.scalar / right.scalar }
            : scaleLen(left, 1 / right.scalar);
      }
    }
    return left;
  }
  function parseFactor(): LengthAcc | undefined {
    const tok = tokens[pos];
    if (!tok) return undefined;
    if (tok === '(') {
      pos++;
      const inner = parseExpr();
      if (!inner || tokens[pos] !== ')') return undefined;
      pos++;
      return inner;
    }
    pos++;
    const envMatch = /^env\(\s*safe-area-inset-(top|bottom|left|right)(?:\s*,[^)]+)?\s*\)$/i.exec(
      tok,
    );
    if (envMatch) {
      const acc = ZERO_LEN();
      const side = envMatch[1]!.toLowerCase();
      if (side === 'top') acc.safeTop = 1;
      else if (side === 'bottom') acc.safeBottom = 1;
      else if (side === 'left') acc.safeLeft = 1;
      else acc.safeRight = 1;
      return acc;
    }
    const numMatch = /^(-?\d*\.?\d+)(r?px|v[wh]|%)?$/i.exec(tok);
    if (!numMatch) return undefined;
    const val = Number(numMatch[1]);
    if (Number.isNaN(val)) return undefined;
    const unit = numMatch[2]?.toLowerCase();
    if (!unit) return { ...ZERO_LEN(), scalar: val };
    const acc = ZERO_LEN();
    if (unit === 'px') acc.px = val;
    else if (unit === 'rpx') acc.rpx = val;
    else if (unit === 'vw') acc.vw = val;
    else if (unit === 'vh') acc.vh = val;
    else if (unit === '%') acc.pct = val;
    return acc;
  }
  const res = parseExpr();
  if (!res || pos !== tokens.length || res.scalar !== undefined) return undefined;
  return res;
}

function parseLength(
  raw: string,
  scale: number,
  dimHint: 'w' | 'h' = 'w',
): StyleValueIR | undefined {
  const trimmed = raw.trim();
  const calc = /^calc\((.*)\)$/i.exec(trimmed);
  const envStandalone = /^env\(\s*safe-area-inset-(top|bottom|left|right)(?:\s*,[^)]+)?\s*\)$/i.test(
    trimmed,
  );
  if (!calc && !envStandalone && !/^-?\d*\.?\d+v[wh]$/i.test(trimmed)) return undefined;
  const source = (calc?.[1] ?? trimmed).trim();
  const tokens = tokenizeCalc(source);
  if (!tokens) return undefined;
  const acc = evalCalcTokens(tokens);
  if (!acc) return undefined;

  if (
    acc.pct !== 0 &&
    acc.px === 0 &&
    acc.rpx === 0 &&
    acc.vw === 0 &&
    acc.vh === 0 &&
    acc.safeTop === 0 &&
    acc.safeBottom === 0 &&
    acc.safeLeft === 0 &&
    acc.safeRight === 0
  ) {
    return { kind: 'percent', value: Number(acc.pct.toFixed(4)) };
  }

  // When % is combined with absolute lengths inside calc(), map % to viewport axis
  const vw = acc.vw + (dimHint === 'w' ? acc.pct : 0);
  const vh = acc.vh + (dimHint === 'h' ? acc.pct : 0);
  return {
    kind: 'length',
    px: acc.px * scale,
    rpx: acc.rpx,
    vw,
    vh,
    ...(acc.safeTop ? { safeTop: acc.safeTop } : {}),
    ...(acc.safeBottom ? { safeBottom: acc.safeBottom } : {}),
    ...(acc.safeLeft ? { safeLeft: acc.safeLeft } : {}),
    ...(acc.safeRight ? { safeRight: acc.safeRight } : {}),
  };
}

type Frames = Record<string, Record<string, unknown>>;
function parseMotion(
  property: string,
  raw: string,
  keyframes: Map<string, Frames>,
): StyleValueIR | undefined {
  const valTrim = raw.trim();
  if (property === 'transition') {
    if (valTrim === 'none') return undefined;
    const firstPart = valTrim.split(',')[0]?.trim() ?? valTrim;
    const cleaned = firstPart.replace(/cubic-bezier\([^)]*\)|steps\([^)]*\)/gi, 'ease');
    const match =
      /^([\w-]+)\s+(\d*\.?\d+m?s)(?:\s+(linear|ease|ease-in|ease-out|ease-in-out))?/.exec(
        cleaned,
      );
    if (!match) return undefined;
    const [, target, duration, timing = 'ease'] = match;
    if (!target || !duration) return undefined;
    if (/^(opacity|transform|background-color|width|height|all)$/.test(target)) {
      return { kind: 'motion', duration, timing, target: getPropertyName(target) };
    }
    return undefined;
  }

  // animation: parse tokens supporting cubic-bezier(...), fill-mode, direction, delay, etc.
  const cleaned = valTrim.replace(/cubic-bezier\([^)]*\)|steps\([^)]*\)/gi, 'ease');
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  let duration: string | undefined;
  let timing = 'ease';
  let count: string | undefined;
  let target: string | undefined;
  const keywords = new Set([
    'normal',
    'reverse',
    'alternate',
    'alternate-reverse',
    'none',
    'forwards',
    'backwards',
    'both',
    'running',
    'paused',
  ]);
  for (const tok of tokens) {
    if (/^\d*\.?\d+m?s$/i.test(tok)) {
      if (!duration) duration = tok; // first time token is duration, second is delay
    } else if (/^(linear|ease|ease-in|ease-out|ease-in-out)$/i.test(tok)) {
      timing = tok.toLowerCase();
    } else if (tok === 'infinite' || /^\d+$/.test(tok)) {
      count = tok;
    } else if (!keywords.has(tok.toLowerCase()) && keyframes.has(tok)) {
      target = tok;
    }
  }
  if (!target || !duration) return undefined;
  const frames = keyframes.get(target);
  if (!frames) return undefined;
  return {
    kind: 'motion',
    duration,
    timing,
    target: getPropertyName(target),
    frames,
    iterations: count === 'infinite' ? 'infinite' : Number(count ?? 1),
  };
}

export function convertCssDeclaration(
  property: string,
  rawValue: string,
  important: boolean,
  specificity: [number, number, number],
  order: number,
  span: SourceSpan,
  ctx: CompilationContext,
): StyleDeclarationIR[] {
  const custom = ctx.stylePropertyRules.get(property.trim().toLowerCase());
  if (custom?.transform) {
    const value = custom.transform(rawValue);
    if (!value) return [];
    return [
      {
        id: createNodeId(span.file, span.start, property),
        span,
        property: custom.rnProperty ?? property,
        value,
        important,
        specificity,
        order,
      },
    ];
  }
  property = custom?.rnProperty ?? property;
  const propLower = property.trim().toLowerCase();
  let valTrim = rawValue.trim();

  if (
    ['align-items', 'align-self', 'align-content', 'justify-content', 'justify-items'].includes(
      propLower,
    )
  ) {
    if (valTrim === 'start' || valTrim === 'left' || valTrim === 'top') valTrim = 'flex-start';
    else if (valTrim === 'end' || valTrim === 'right' || valTrim === 'bottom') valTrim = 'flex-end';
  } else if (propLower === 'cursor' && valTrim === 'default') {
    valTrim = 'auto';
  }

  if (/^(?:max|min|clamp)\(/i.test(valTrim)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: `Unsupported CSS math function "${property}: ${valTrim}"`,
      span,
      feature: 'style.value',
      blocking: false,
    });
    return [];
  }

  if (propLower === 'line-height') {
    if (valTrim === 'normal') return [];
    if (/^-?\d*\.?\d+$/.test(valTrim)) {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl_lineHeight'),
          span,
          property: 'lineHeight',
          value: { kind: 'number', value: Number(valTrim), unit: 'unitless' },
          important,
          specificity,
          order,
        },
      ];
    }
  }

  if (propLower === 'padding' || propLower === 'margin') {
    if (/(?:calc|env)\s*\(/i.test(valTrim)) {
      const parts: string[] = [];
      let cur = '';
      let depth = 0;
      for (const ch of valTrim) {
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        if (/\s/.test(ch) && depth === 0) {
          if (cur) {
            parts.push(cur);
            cur = '';
          }
        } else {
          cur += ch;
        }
      }
      if (cur) parts.push(cur);
      if (parts.length >= 1 && parts.length <= 4) {
        const [tVal, rVal = tVal, bVal = tVal, lVal = rVal] = parts as [
          string,
          string?,
          string?,
          string?,
        ];
        return [
          ...convertCssDeclaration(`${propLower}-top`, tVal, important, specificity, order, span, ctx),
          ...convertCssDeclaration(`${propLower}-right`, rVal!, important, specificity, order, span, ctx),
          ...convertCssDeclaration(`${propLower}-bottom`, bVal!, important, specificity, order, span, ctx),
          ...convertCssDeclaration(`${propLower}-left`, lVal!, important, specificity, order, span, ctx),
        ];
      }
    }
  }

  const dimHint: 'w' | 'h' =
    /^(?:height|(?:min|max)-height|top|bottom|line-height)$/.test(propLower) ? 'h' : 'w';
  const length = parseLength(valTrim, ctx.options.pxScale, dimHint);
  if (
    length &&
    /^(?:width|height|(?:min|max)-(?:width|height)|(?:margin|padding)(?:-(?:top|left|right|bottom))?|top|left|bottom|right|font-size|line-height|gap|row-gap|column-gap|border-radius)$/.test(
      propLower,
    )
  ) {
    return [
      {
        id: createNodeId(span.file, span.start, property),
        span,
        property: getPropertyName(propLower),
        value: length,
        important,
        specificity,
        order,
      },
    ];
  }
  // Check unsupported functions / units / values
  if (/calc\s*\(/i.test(valTrim) || /url\s*\(/i.test(valTrim)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: `Unsupported CSS value "${property}: ${valTrim}"`,
      span,
      feature: 'style.value',
      blocking: false,
    });
    return [];
  }

  if (/\b-?\d*\.?\d+em\b/i.test(valTrim) && !/\brem\b/i.test(valTrim)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: `CSS em unit in "${property}: ${valTrim}" approximated using 16px base`,
      span,
      feature: 'style.unit',
      blocking: false,
    });
    valTrim = valTrim.replace(/(-?\d*\.?\d+)em\b/gi, (_, n: string) => `${Number(n) * 16}px`);
  }

  if (UNSUPPORTED_UNITS.test(valTrim)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: `Unsupported CSS length unit in "${property}: ${valTrim}"`,
      span,
      suggestion: 'Convert length units to rpx, px, or %',
      feature: 'style.unit',
      blocking: false,
    });
    return [];
  }

  if (propLower === 'display') {
    if (valTrim === 'grid' || valTrim === 'inline-grid') {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
        severity: 'warning',
        message: `CSS display "${valTrim}" is not supported in React Native Yoga; approximated as flex wrap row`,
        span,
        feature: 'style.display',
        blocking: false,
      });
      return [
        {
          id: createNodeId(span.file, span.start, 'decl_flexDirection'),
          span,
          property: 'flexDirection',
          value: { kind: 'string', value: 'row' },
          important,
          specificity,
          order,
        },
        {
          id: createNodeId(span.file, span.start, 'decl_flexWrap'),
          span,
          property: 'flexWrap',
          value: { kind: 'string', value: 'wrap' },
          important,
          specificity,
          order,
        },
      ];
    }
    if (valTrim === 'none' || valTrim === 'flex' || valTrim === 'inline-flex') {
      return [
        {
          id: createNodeId(span.file, span.start, `decl_display`),
          span,
          property: 'display',
          value: { kind: 'string', value: valTrim === 'inline-flex' ? 'flex' : valTrim },
          important,
          specificity,
          order,
        },
      ];
    }
    // display: block / inline-block in RN View defaults to flex column
    return [];
  }

  if (propLower === 'grid-template-columns') {
    if (valTrim.toLowerCase() === 'none') return [];
    const repeatMatch = /^repeat\(\s*(\d+)\s*,/i.exec(valTrim);
    let cols: number | null = repeatMatch ? Number(repeatMatch[1]) : null;
    if (cols === null) {
      const tokens: string[] = [];
      let cur = '';
      let depth = 0;
      for (const ch of valTrim) {
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        if (/\s/.test(ch) && depth === 0) {
          if (cur) {
            tokens.push(cur);
            cur = '';
          }
        } else {
          cur += ch;
        }
      }
      if (cur) tokens.push(cur);
      if (
        tokens.length >= 1 &&
        tokens.every((t) => /^(?:minmax\(|fit-content\(|auto$|[\d.]+(?:fr|px|rpx|%)$)/i.test(t))
      ) {
        cols = tokens.length;
      }
    }
    if (cols !== null && cols >= 1) {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl___gridColumns'),
          span,
          property: '__gridColumns',
          value: { kind: 'number', value: cols, unit: 'px' },
          important,
          specificity,
          order,
        },
      ];
    }
  }

  if (propLower === 'inset') {
    const parts: string[] = [];
    let cur = '';
    let depth = 0;
    for (const ch of valTrim) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (/\s/.test(ch) && depth === 0) {
        if (cur) {
          parts.push(cur);
          cur = '';
        }
      } else {
        cur += ch;
      }
    }
    if (cur) parts.push(cur);
    if (parts.length >= 1 && parts.length <= 4) {
      const [tVal, rVal = tVal, bVal = tVal, lVal = rVal] = parts as [
        string,
        string?,
        string?,
        string?,
      ];
      return [
        ...convertCssDeclaration('top', tVal, important, specificity, order, span, ctx),
        ...convertCssDeclaration('right', rVal!, important, specificity, order, span, ctx),
        ...convertCssDeclaration('bottom', bVal!, important, specificity, order, span, ctx),
        ...convertCssDeclaration('left', lVal!, important, specificity, order, span, ctx),
      ];
    }
  }

  if (
    (propLower === 'background' || propLower === 'background-image') &&
    valTrim.toLowerCase() === 'none'
  ) {
    return [
      {
        id: createNodeId(span.file, span.start, 'decl_backgroundColor'),
        span,
        property: 'backgroundColor',
        value: { kind: 'string', value: 'transparent' },
        important,
        specificity,
        order,
      },
    ];
  }

  if (
    (propLower === 'background' || propLower === 'background-image') &&
    /(?:linear|radial)-gradient\s*\(/i.test(valTrim)
  ) {
    const colorMatches = valTrim.match(
      /#[0-9a-f]{3,8}\b|rgba?\(\s*[^)]+\)|hsla?\(\s*[^)]+\)/gi,
    );
    const fallbackColor = colorMatches?.find(
      (c) => !/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/i.test(c),
    );
    if (fallbackColor) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
        severity: 'warning',
        message: `CSS gradient "${property}: ${valTrim}" is not natively supported in React Native StyleSheet; approximated with solid backgroundColor "${fallbackColor}"`,
        span,
        feature: 'style.gradient',
        blocking: false,
      });
      return [
        {
          id: createNodeId(span.file, span.start, 'decl_backgroundColor'),
          span,
          property: 'backgroundColor',
          value: { kind: 'string', value: fallbackColor },
          important,
          specificity,
          order,
        },
      ];
    }
  }

  if (propLower === 'visibility') {
    if (valTrim === 'hidden' || valTrim === 'collapse') {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl_opacity'),
          span,
          property: 'opacity',
          value: { kind: 'number', value: 0, unit: 'unitless' },
          important,
          specificity,
          order,
        },
      ];
    }
    return [];
  }

  if (propLower === 'overflow-x' || propLower === 'overflow-y') {
    if (valTrim === 'hidden' || valTrim === 'visible' || valTrim === 'scroll') {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl_overflow'),
          span,
          property: 'overflow',
          value: { kind: 'string', value: valTrim === 'scroll' ? 'hidden' : valTrim },
          important,
          specificity,
          order,
        },
      ];
    }
    return [];
  }

  if (propLower === 'border-radius' && valTrim.toLowerCase() === 'inherit') {
    return [];
  }

  if (propLower === '-webkit-line-clamp' || propLower === 'line-clamp') {
    const n = Number(valTrim);
    if (Number.isInteger(n) && n >= 1) {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl___numberOfLines'),
          span,
          property: '__numberOfLines',
          value: { kind: 'number', value: n, unit: 'unitless' },
          important,
          specificity,
          order,
        },
      ];
    }
    return [];
  }

  if (propLower === 'white-space') {
    if (valTrim === 'nowrap') {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl___whiteSpaceNowrap'),
          span,
          property: '__whiteSpaceNowrap',
          value: { kind: 'number', value: 1, unit: 'unitless' },
          important,
          specificity,
          order,
        },
      ];
    }
    return [];
  }

  if (propLower === 'text-overflow') {
    if (valTrim === 'ellipsis') {
      return [
        {
          id: createNodeId(span.file, span.start, 'decl___textOverflowEllipsis'),
          span,
          property: '__textOverflowEllipsis',
          value: { kind: 'number', value: 1, unit: 'unitless' },
          important,
          specificity,
          order,
        },
      ];
    }
    return [];
  }

  if (propLower === 'box-shadow') {
    // Strip CSS spread-radius (4th length) and inset keyword so css-to-react-native can parse shadow*
    const firstShadow = valTrim.split(/,(?![^(]*\))/)[0]?.trim() ?? valTrim;
    if (firstShadow.toLowerCase() === 'none') {
      return [];
    }
    const withoutInset = firstShadow.replace(/\binset\b/gi, '').trim();
    const shadowTokens = withoutInset.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|[^\s]+/gi) ?? [];
    const lengthIndices: number[] = [];
    for (let i = 0; i < shadowTokens.length; i++) {
      if (/^-?(?:\d*\.?\d+(?:px|rpx)?|0)$/i.test(shadowTokens[i]!)) {
        lengthIndices.push(i);
      }
    }
    if (lengthIndices.length === 4) {
      shadowTokens.splice(lengthIndices[3]!, 1);
      valTrim = shadowTokens.join(' ');
    } else if (withoutInset !== valTrim) {
      valTrim = withoutInset;
    }
  }

  if (propLower === 'transform' && valTrim.toLowerCase() === 'none') {
    return [
      {
        id: createNodeId(span.file, span.start, 'decl_transform'),
        span,
        property: 'transform',
        value: { kind: 'unsupported', raw: '[]' },
        important,
        specificity,
        order,
      },
    ];
  }

  if (propLower === 'position' && valTrim === 'sticky') {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: 'CSS "position: sticky" is not supported in React Native; approximated as relative',
      span,
      feature: 'style.position',
      blocking: false,
    });
    return [
      {
        id: createNodeId(span.file, span.start, 'decl_position'),
        span,
        property: 'position',
        value: { kind: 'string', value: 'relative' },
        important,
        specificity,
        order,
      },
    ];
  }

  if (propLower === 'position' && valTrim === 'fixed') {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message:
        'CSS "position: fixed" is not supported in React Native; approximated as absolute positioning',
      span,
      feature: 'style.position',
      blocking: false,
    });
    return [
      {
        id: createNodeId(span.file, span.start, 'decl_position'),
        span,
        property: 'position',
        value: { kind: 'string', value: 'absolute' },
        important,
        specificity,
        order,
      },
    ];
  }

  // Replace `N rpx` and percentage translate tokens with unique sentinel `px` values
  // so css-to-react-native can expand shorthands and preserve transform function ordering cleanly.
  const rpxPlaceholders = new Map<number, number>();
  const pctPlaceholders = new Map<number, { axis: 'x' | 'y'; value: number }>();
  let sentinelSeed = 910001;
  let preTransformed = valTrim;
  if (propLower === 'transform') {
    const allocPct = (axis: 'x' | 'y', numStr: string): string => {
      const sentinel = sentinelSeed++;
      pctPlaceholders.set(sentinel, { axis, value: Number(numStr) });
      return `${sentinel}px`;
    };
    preTransformed = preTransformed
      .replace(/\btranslateX\(\s*(-?\d*\.?\d+)%\s*\)/gi, (_, n: string) => {
        return `translateX(${allocPct('x', n)})`;
      })
      .replace(/\btranslateY\(\s*(-?\d*\.?\d+)%\s*\)/gi, (_, n: string) => {
        return `translateY(${allocPct('y', n)})`;
      })
      .replace(/\btranslate\(\s*([^,)]+)\s*(?:,\s*([^)]+)\s*)?\)/gi, (full, a: string, b?: string) => {
        const aTrim = a.trim();
        const bTrim = b?.trim();
        const aPct = /^(-?\d*\.?\d+)%$/.exec(aTrim);
        const bPct = bTrim ? /^(-?\d*\.?\d+)%$/.exec(bTrim) : null;
        if (!aPct && !bPct) return full;
        const xPart = `translateX(${aPct ? allocPct('x', aPct[1]!) : aTrim})`;
        return bTrim
          ? `${xPart} translateY(${bPct ? allocPct('y', bPct[1]!) : bTrim})`
          : xPart;
      });
  }
  const parsedVal = valueParser(preTransformed);
  parsedVal.walk((node) => {
    if (node.type === 'word') {
      const match = /^(-?\d*\.?\d+)rpx$/i.exec(node.value);
      if (match) {
        const num = Number(match[1]);
        const sentinel = sentinelSeed++;
        rpxPlaceholders.set(sentinel, num);
        node.value = `${sentinel}px`;
      }
    }
  });
  const rewritten = parsedVal.toString();

  // Check font-weight numeric -> string for RN
  if (propLower === 'font-weight') {
    let value = valTrim;
    if (/^\d+$/.test(value)) {
      const numeric = Number(value);
      if (numeric < 100 || numeric > 900 || numeric % 100 !== 0) {
        const rounded = Math.max(100, Math.min(900, Math.round(numeric / 100) * 100));
        value = String(rounded);
      }
    }
    return [
      {
        id: createNodeId(span.file, span.start, 'decl_fontWeight'),
        span,
        property: 'fontWeight',
        value: { kind: 'string', value },
        important,
        specificity,
        order,
      },
    ];
  }

  const borderSide = /^border-(top|bottom|left|right)$/.exec(propLower);
  if (borderSide) {
    const side = borderSide[1]!.replace(/^./, (ch) => ch.toUpperCase());
    try {
      const expanded = getStylesForProperty('border', rewritten, true) as Record<string, unknown>;
      const out: StyleDeclarationIR[] = [];
      for (const [rnProp, rnVal] of Object.entries(expanded)) {
        const mapped =
          rnProp === 'borderWidth'
            ? `border${side}Width`
            : rnProp === 'borderColor'
              ? `border${side}Color`
              : rnProp === 'borderStyle'
                ? 'borderStyle'
                : undefined;
        if (!mapped || !isValidRnStyleProp(mapped)) continue;
        out.push({
          id: createNodeId(span.file, span.start, `decl_${mapped}`),
          span,
          property: mapped,
          value: convertRawValueToIR(mapped, rnVal, rpxPlaceholders, ctx.options.pxScale),
          important,
          specificity,
          order,
        });
      }
      return out;
    } catch {
      // Fall through to the generic mapping diagnostics below.
    }
  }

  // Check CSS border shorthand or standard properties via css-to-react-native
  try {
    const camelProp = custom?.rnProperty ?? getPropertyName(propLower);
    const quietWarn = (...args: unknown[]) => {
      const message = String(args[0] ?? '');
      if (message.startsWith('Expected style ')) return;
      console.warn(...args);
    };
    const previousWarn = console.warn;
    let rnObj: Record<string, unknown>;
    console.warn = quietWarn;
    try {
      rnObj = getStylesForProperty(camelProp, rewritten, true) as Record<string, unknown>;
    } finally {
      console.warn = previousWarn;
    }
    const out: StyleDeclarationIR[] = [];
    for (const [rnProp, rnVal] of Object.entries(rnObj)) {
      if (!isValidRnStyleProp(rnProp)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
          severity: 'warning',
          message: `CSS property "${property}" (mapped to "${rnProp}") is not a valid React Native StyleSheet property and was skipped`,
          span,
          feature: 'style.property.rn',
          blocking: false,
        });
        continue;
      }
      if (rnProp === 'transform' && Array.isArray(rnVal)) {
        const resolvedTransform = rnVal.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const mappedItem: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
            if (typeof v === 'number' && pctPlaceholders.has(v)) {
              const pct = pctPlaceholders.get(v)!;
              mappedItem[pct.axis === 'x' ? '__weappTranslatePctX' : '__weappTranslatePctY'] =
                pct.value;
            } else {
              mappedItem[k] =
                typeof v === 'number' && rpxPlaceholders.has(v)
                  ? { __weappRpx: rpxPlaceholders.get(v)! }
                  : v;
            }
          }
          return mappedItem;
        });
        out.push({
          id: createNodeId(span.file, span.start, `decl_${rnProp}`),
          span,
          property: rnProp,
          value: { kind: 'unsupported', raw: JSON.stringify(resolvedTransform) },
          important,
          specificity,
          order,
        });
        continue;
      }
      const irVal = convertRawValueToIR(rnProp, rnVal, rpxPlaceholders, ctx.options.pxScale);
      out.push({
        id: createNodeId(span.file, span.start, `decl_${rnProp}`),
        span,
        property: rnProp,
        value: irVal,
        important,
        specificity,
        order,
      });
    }
    return out;
  } catch (err) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: `Could not map CSS declaration "${property}: ${valTrim}" to React Native: ${err instanceof Error ? err.message : String(err)}`,
      span,
      feature: 'style.property',
      blocking: false,
    });
    return [];
  }
}

export interface ParsedStylesResult {
  rules: StyleRuleIR[];
  dependencies: string[];
  variables?: Record<string, string>;
}

function normalizeKeyframeTransform(raw: string, scale: number): unknown[] | undefined {
  const parts = raw
    .trim()
    .match(/[a-zA-Z0-9_-]+\([^)]*\)/g);
  if (!parts || parts.length === 0) return undefined;
  const normalized: string[] = [];
  for (const part of parts) {
    const fn = part.replace(/(-?\d*\.?\d+)rpx/gi, (_, n: string) => `${Number(n) * 0.5 * scale}px`);
    const m3d = /^translate3d\(\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)$/i.exec(fn);
    if (m3d) {
      normalized.push(`translateX(${m3d[1]!.trim()})`, `translateY(${m3d[2]!.trim()})`);
      continue;
    }
    const m2d = /^translate\(\s*([^,]+)\s*(?:,\s*([^)]+)\s*)?\)$/i.exec(fn);
    if (m2d) {
      normalized.push(`translateX(${m2d[1]!.trim()})`);
      if (m2d[2]) normalized.push(`translateY(${m2d[2].trim()})`);
      continue;
    }
    normalized.push(fn);
  }
  const out: unknown[] = [];
  for (const item of normalized) {
    try {
      const converted = getStylesForProperty('transform', item, true).transform;
      if (Array.isArray(converted)) out.push(...converted);
    } catch {
      return undefined;
    }
  }
  return out.length > 0 ? out : undefined;
}

function resolveCssVars(raw: string, vars: ReadonlyMap<string, string>): string {
  let current = raw;
  for (let pass = 0; pass < 6 && current.includes('var('); pass++) {
    let out = '';
    let i = 0;
    let changed = false;
    while (i < current.length) {
      const idx = current.indexOf('var(', i);
      if (idx === -1) {
        out += current.slice(i);
        break;
      }
      out += current.slice(i, idx);
      let depth = 1;
      let j = idx + 4;
      let commaIdx = -1;
      while (j < current.length && depth > 0) {
        const ch = current[j]!;
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ',' && depth === 1 && commaIdx === -1) commaIdx = j;
        if (depth > 0) j++;
      }
      if (depth !== 0) {
        out += current.slice(idx);
        break;
      }
      const varName = (
        commaIdx === -1 ? current.slice(idx + 4, j) : current.slice(idx + 4, commaIdx)
      ).trim();
      const fallback = commaIdx === -1 ? undefined : current.slice(commaIdx + 1, j).trim();
      const resolved = vars.get(varName) ?? fallback;
      if (resolved !== undefined) {
        out += resolved;
        changed = true;
      } else {
        out += current.slice(idx, j + 1);
      }
      i = j + 1;
    }
    if (!changed) break;
    current = out;
  }
  return current;
}

export async function parseStyleSource(
  source: string,
  file: string,
  ctx: CompilationContext,
  visited = new Set<string>(),
  orderCounter = { value: 0 },
  globalVariables?: Record<string, string>,
): Promise<ParsedStylesResult> {
  const normFile = normalizePosixPath(file);
  if (visited.has(normFile)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
      severity: 'warning',
      message: `Circular style @import detected at "${normFile}"`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'style.import',
      blocking: false,
    });
    return { rules: [], dependencies: [] };
  }
  visited = new Set(visited).add(normFile);

  const preprocessed = await preprocessStyle(source, normFile, ctx);
  const allDeps = new Set<string>(preprocessed.dependencies);
  const rules: StyleRuleIR[] = [];

  if (!preprocessed.css.trim()) {
    return { rules, dependencies: [...allDeps].sort() };
  }

  let root: postcss.Root;
  try {
    root = postcss.parse(preprocessed.css, { from: normFile });
  } catch (err) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.STYLE_PREPROCESS_ERROR,
      severity: 'error',
      message: `CSS parse error in "${normFile}": ${err instanceof Error ? err.message : String(err)}`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'style.parse',
      blocking: true,
    });
    return { rules, dependencies: [...allDeps].sort() };
  }

  const keyframes = new Map<string, Frames>();
  const variables = new Map<string, string>(Object.entries(globalVariables ?? {}));
  // First collect custom properties declared on container/class rules in this sheet as file-level
  // defaults (so child rules inherit variables declared on page root classes like `.rewards-page`),
  // then let explicit `page` / `:root` declarations override them.
  root.walkRules((rule) => {
    rule.walkDecls(/^--/, (d) => {
      if (!variables.has(d.prop)) {
        variables.set(d.prop, d.value);
      }
    });
  });
  root.walkRules((rule) => {
    const sels = rule.selectors ?? [rule.selector];
    if (sels.some((s) => s.trim() === 'page' || s.trim() === ':root')) {
      rule.walkDecls(/^--/, (d) => {
        variables.set(d.prop, d.value);
      });
    }
  });
  root.walkAtRules('keyframes', (at) => {
    const frames: Frames = {};
    let valid = true;
    at.each((rule) => {
      if (rule.type === 'comment') return;
      if (
        rule.type !== 'rule' ||
        !rule.selectors.every((s) => /^(from|to|(?:100|\d{1,2}(?:\.\d+)?)%)$/.test(s.trim()))
      ) {
        valid = false;
        return;
      }
      const frame: Record<string, unknown> = {};
      rule.walkDecls((d) => {
        const prop = d.prop.trim().toLowerCase();
        const val = resolveCssVars(d.value.trim(), variables);
        if (prop === 'opacity' && /^(?:0?\.\d+|0|1)$/.test(val)) {
          frame.opacity = Number(val);
        } else if (prop === 'transform') {
          const transformed = normalizeKeyframeTransform(val, ctx.options.pxScale);
          if (transformed) frame.transform = transformed;
        } else if (prop === 'background-color' || prop === 'backgroundcolor') {
          frame.backgroundColor = val;
        }
      });
      for (const selector of rule.selectors) frames[selector.trim()] = frame;
    });
    if (valid && Object.keys(frames).length) keyframes.set(at.params.trim(), frames);
  });

  const processContainer = async (nodes: postcss.ChildNode[], media?: string): Promise<void> => {
    for (const node of nodes) {
      if (node.type === 'atrule') {
        const atRule = node as AtRule;
        const name = atRule.name.toLowerCase();
        if (name === 'keyframes') {
          if (!keyframes.has(atRule.params.trim())) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNSUPPORTED_SELECTOR_OR_RULE,
              severity: 'warning',
              message: `Could not convert CSS @keyframes "${atRule.params}"`,
              span: {
                file: normFile,
                start: atRule.source?.start?.offset ?? 0,
                end: atRule.source?.end?.offset ?? 0,
              },
              feature: 'style.atrule',
              blocking: false,
            });
          }
          continue;
        }
        if (
          name === 'media' &&
          !media &&
          /^\((min|max)-width:\s*\d+(?:\.\d+)?px\)$/.test(atRule.params) &&
          atRule.nodes
        ) {
          await processContainer(atRule.nodes, atRule.params);
          continue;
        }
        const span: SourceSpan = {
          file: normFile,
          start: atRule.source?.start?.offset ?? 0,
          end: atRule.source?.end?.offset ?? 0,
        };
        if (name === 'media') {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_SELECTOR_OR_RULE,
            severity: 'warning',
            message: `Unsupported CSS @media "${atRule.params}" was skipped`,
            span,
            feature: 'style.atrule',
            blocking: false,
          });
          continue;
        }

        if (name === 'import') {
          const rawTarget = atRule.params
            .trim()
            .replace(/^['"]|['"]$/g, '')
            .replace(/^url\(['"]?|['"]?\)$/g, '');
          const isDeniedTilted =
            rawTarget.startsWith('~') && !applyResolveAlias(rawTarget, ctx.aliases).matched;
          if (!rawTarget || /^(https?:|data:)/i.test(rawTarget) || isDeniedTilted) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.STYLE_IMPORT_DENIED,
              severity: 'error',
              message: `Denied CSS @import "${atRule.params}"`,
              span,
              feature: 'style.import',
              blocking: true,
            });
            continue;
          }
          const resolved = ctx.resolvePath(normFile, rawTarget, true);
          if (hasPathTraversal(resolved)) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.STYLE_IMPORT_DENIED,
              severity: 'error',
              message: `CSS @import "${rawTarget}" escapes project root`,
              span,
              feature: 'style.import',
              blocking: true,
            });
            continue;
          }
          if (!(await ctx.fs.exists(resolved))) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.UNRESOLVED_IMPORT,
              severity: 'error',
              message: `Style @import target not found: "${resolved}"`,
              span,
              feature: 'style.import',
              blocking: true,
            });
            continue;
          }
          allDeps.add(resolved);
          const importedText = await ctx.fs.readText(resolved);
          const sub = await parseStyleSource(
            importedText,
            resolved,
            ctx,
            visited,
            orderCounter,
            Object.fromEntries(variables),
          );
          rules.push(...sub.rules);
          if (sub.variables) {
            for (const [k, v] of Object.entries(sub.variables)) {
              if (!variables.has(k)) variables.set(k, v);
            }
          }
          for (const d of sub.dependencies) allDeps.add(d);
          continue;
        }

        ctx.addDiagnostic({
          code: DiagnosticCodes.UNSUPPORTED_SELECTOR_OR_RULE,
          severity: 'error',
          message: `Unsupported CSS at-rule "@${atRule.name}"`,
          span,
          feature: 'style.atrule',
          blocking: true,
        });
        continue;
      }

      if (node.type === 'rule') {
        const rule = node as Rule;
        const ruleSpan: SourceSpan = {
          file: normFile,
          start: rule.source?.start?.offset ?? 0,
          end: rule.source?.end?.offset ?? 0,
        };

        if (
          rule.selector === ':root' &&
          rule.nodes.every(
            (d) => d.type === 'comment' || (d.type === 'decl' && d.prop.startsWith('--')),
          )
        )
          continue;
        const local = new Map(variables);
        rule.walkDecls(/^--/, (d) => {
          local.set(d.prop, d.value);
        });
        const selectors = rule.selectors ?? [rule.selector];
        for (const rawSel of selectors) {
          const order = orderCounter.value++;
          const { parsed, specificity } = parseSingleSelector(rawSel, ruleSpan, ctx);
          if (parsed.ignored) continue;
          const declarations: StyleDeclarationIR[] = [];

          rule.each((child) => {
            if (child.type === 'decl') {
              const decl = child as Declaration;
              const declSpan: SourceSpan = {
                file: normFile,
                start: decl.source?.start?.offset ?? ruleSpan.start,
                end: decl.source?.end?.offset ?? ruleSpan.end,
              };
              if (decl.prop.startsWith('--')) return;
              const value = resolveCssVars(decl.value, local);
              if (value.includes('var(')) {
                ctx.addDiagnostic({
                  code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
                  feature: 'style.dynamic',
                  severity: 'warning',
                  blocking: false,
                  span: declSpan,
                  message: 'Cannot resolve ' + decl.prop + ': ' + value,
                });
                return;
              }
              if (decl.prop === 'animation' || decl.prop === 'transition') {
                if (decl.prop === 'transition' && value.trim() === 'none') return;
                const motion = parseMotion(decl.prop, value, keyframes);
                if (motion)
                  declarations.push({
                    id: createNodeId(normFile, declSpan.start, decl.prop),
                    span: declSpan,
                    property: decl.prop,
                    value: motion,
                    important: Boolean(decl.important),
                    specificity,
                    order,
                  });
                else
                  ctx.addDiagnostic({
                    code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
                    feature: 'style.dynamic',
                    severity: 'warning',
                    blocking: false,
                    span: declSpan,
                    message: 'Cannot resolve ' + decl.prop + ': ' + value,
                  });
                return;
              }
              const converted = convertCssDeclaration(
                decl.prop,
                value,
                Boolean(decl.important),
                specificity,
                order,
                declSpan,
                ctx,
              );
              declarations.push(...converted);
            }
          });

          if (parsed.supported) {
            rules.push({
              id: createNodeId(normFile, ruleSpan.start, `rule_${order}`),
              span: ruleSpan,
              selector: rawSel.trim(),
              ...(media ? { media } : {}),
              parsedSelector: parsed,
              specificity,
              order,
              declarations,
            });
          }
        }
      }
    }
  };

  await processContainer(root.nodes);
  return {
    rules,
    dependencies: [...allDeps].sort(),
    variables: Object.fromEntries(variables),
  };
}

export function parseInlineStyleDeclarations(
  rawInlineCss: string,
  span: SourceSpan,
  ctx: CompilationContext,
): StyleDeclarationIR[] {
  const out: StyleDeclarationIR[] = [];
  if (!rawInlineCss.trim()) return out;
  try {
    const root = postcss.parse(`__inline__ { ${rawInlineCss} }`);
    root.walkDecls((decl) => {
      const converted = convertCssDeclaration(
        decl.prop,
        decl.value,
        Boolean(decl.important),
        [1, 0, 0],
        out.length,
        span,
        ctx,
      );
      out.push(...converted);
    });
  } catch {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'warning',
      message: `Failed to parse inline style "${rawInlineCss}"`,
      span,
      feature: 'style.inline',
      blocking: false,
    });
  }
  return out;
}
