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

function parseSingleSelector(
  rawSelector: string,
  span: SourceSpan,
  ctx: CompilationContext,
): {
  parsed: StyleSelectorPart;
  specificity: [number, number, number];
} {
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
      severity: 'error',
      message: `Unsupported CSS selector "${rawSelector}": ${unsupportedReason ?? 'invalid syntax'}`,
      span,
      suggestion: 'Use simple class, id, tag, descendant, or child selectors',
      feature: 'style.selector',
      blocking: true,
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

function parseLength(raw: string, scale: number): StyleValueIR | undefined {
  const calc = /^calc\((.*)\)$/.exec(raw);
  if (!calc && !/^-?\d*\.?\d+v[wh]$/.test(raw)) return;
  const source = (calc?.[1] ?? raw).trim();
  if (!/^-?\d*\.?\d+(?:r?px|v[wh])(?:\s+[+-]\s+\d*\.?\d+(?:r?px|v[wh]))*$/.test(source)) return;
  const lengths = { px: 0, rpx: 0, vw: 0, vh: 0 };
  for (const [, sign, value, unit] of source.matchAll(/([+-]?)\s*(\d*\.?\d+)(r?px|v[wh])/g)) {
    lengths[unit as keyof typeof lengths] += (sign === '-' ? -1 : 1) * Number(value);
  }
  lengths.px *= scale;
  return { kind: 'length', ...lengths };
}

type Frames = Record<string, Record<string, unknown>>;
function parseMotion(
  property: string,
  raw: string,
  keyframes: Map<string, Frames>,
): StyleValueIR | undefined {
  const match =
    /^([\w-]+)\s+(\d*\.?\d+m?s)(?:\s+(linear|ease|ease-in|ease-out|ease-in-out))?(?:\s+(infinite|\d+))?$/.exec(
      raw,
    );
  if (!match) return;
  const [, target, duration, timing = 'ease', count] = match;
  if (!target || !duration) return;
  const common = { duration, timing, target: getPropertyName(target) };
  if (
    property === 'transition' &&
    !count &&
    /^(opacity|transform|background-color|width|height|all)$/.test(target)
  )
    return { kind: 'motion', ...common };
  const frames = keyframes.get(target);
  if (property === 'animation' && frames)
    return {
      kind: 'motion',
      ...common,
      frames,
      iterations: count === 'infinite' ? 'infinite' : Number(count ?? 1),
    };
  return;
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
  const valTrim = rawValue.trim();

  const length = parseLength(valTrim, ctx.options.pxScale);
  if (
    length &&
    /^(?:width|height|(?:min|max)-(?:width|height)|(?:margin|padding)(?:-(?:top|left|right|bottom))?|top|left|bottom|right|font-size|line-height|gap|border-radius)$/.test(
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
      severity: 'error',
      message: `Unsupported CSS value "${property}: ${valTrim}"`,
      span,
      feature: 'style.value',
      blocking: true,
    });
    return [];
  }

  if (UNSUPPORTED_UNITS.test(valTrim)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'error',
      message: `Unsupported CSS length unit in "${property}: ${valTrim}"`,
      span,
      suggestion: 'Convert length units to rpx, px, or %',
      feature: 'style.unit',
      blocking: true,
    });
    return [];
  }

  if (propLower === 'display') {
    if (valTrim === 'grid' || valTrim === 'inline-grid') {
      ctx.addDiagnostic({
        code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
        severity: 'error',
        message: `Unsupported display mode "${valTrim}" in React Native Yoga`,
        span,
        feature: 'style.display',
        blocking: true,
      });
      return [];
    }
    if (valTrim === 'none' || valTrim === 'flex') {
      return [
        {
          id: createNodeId(span.file, span.start, `decl_display`),
          span,
          property: 'display',
          value: { kind: 'string', value: valTrim },
          important,
          specificity,
          order,
        },
      ];
    }
    // display: block / inline-block in RN View defaults to flex column
    return [];
  }

  if (propLower === 'position' && valTrim === 'fixed') {
    ctx.addDiagnostic({
      code: DiagnosticCodes.UNSUPPORTED_STYLE_UNIT_OR_PROP,
      severity: 'error',
      message:
        'CSS "position: fixed" is not supported in React Native; use absolute overlay or modal/portal',
      span,
      feature: 'style.position',
      blocking: true,
    });
    return [];
  }

  // Replace `N rpx` with unique sentinel `px` values so css-to-react-native can expand shorthands cleanly
  const rpxPlaceholders = new Map<number, number>();
  let sentinelSeed = 910001;
  const parsedVal = valueParser(valTrim);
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
    return [
      {
        id: createNodeId(span.file, span.start, 'decl_fontWeight'),
        span,
        property: 'fontWeight',
        value: { kind: 'string', value: valTrim },
        important,
        specificity,
        order,
      },
    ];
  }

  // Check CSS border shorthand or standard properties via css-to-react-native
  try {
    const camelProp = custom?.rnProperty ?? getPropertyName(propLower);
    const rnObj = getStylesForProperty(camelProp, rewritten, true) as Record<string, unknown>;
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
        out.push({
          id: createNodeId(span.file, span.start, `decl_${rnProp}`),
          span,
          property: rnProp,
          value: { kind: 'unsupported', raw: JSON.stringify(rnVal) },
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
}

export async function parseStyleSource(
  source: string,
  file: string,
  ctx: CompilationContext,
  visited = new Set<string>(),
  orderCounter = { value: 0 },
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
  const variables = new Map<string, string>();
  root.walkRules((rule) => {
    if (rule.selector === 'page' || rule.selector === ':root')
      rule.walkDecls(/^--/, (d) => {
        variables.set(d.prop, d.value);
      });
  });
  root.walkAtRules('keyframes', (at) => {
    const frames: Frames = {};
    let valid = true;
    at.each((rule) => {
      if (rule.type === 'comment') return;
      if (
        rule.type !== 'rule' ||
        !rule.selectors.every((s) => /^(from|to|(?:100|\d{1,2})%)$/.test(s))
      ) {
        valid = false;
        return;
      }
      const frame: Record<string, unknown> = {};
      rule.walkDecls((d) => {
        if (d.prop === 'opacity' && /^(?:0?\.\d+|0|1)$/.test(d.value))
          frame.opacity = Number(d.value);
        else if (
          d.prop === 'transform' &&
          /^(?:rotate\(-?[\d.]+deg\)|scale\([\d.]+\)|translate[XY]\(-?[\d.]+px\))$/.test(d.value)
        ) {
          try {
            frame.transform = getStylesForProperty('transform', d.value, true).transform;
          } catch {
            valid = false;
          }
        } else valid = false;
      });
      for (const selector of rule.selectors) frames[selector] = frame;
    });
    if (valid && Object.keys(frames).length) keyframes.set(at.params, frames);
  });

  const processContainer = async (nodes: postcss.ChildNode[], media?: string): Promise<void> => {
    for (const node of nodes) {
      if (node.type === 'atrule') {
        const atRule = node as AtRule;
        const name = atRule.name.toLowerCase();
        if (name === 'keyframes' && keyframes.has(atRule.params)) continue;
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
          const sub = await parseStyleSource(importedText, resolved, ctx, visited, orderCounter);
          rules.push(...sub.rules);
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
              const value = decl.value.replace(
                /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]+))?\)/g,
                (raw, key, fallback) => local.get(key) ?? fallback ?? raw,
              );
              if (
                decl.prop === 'animation' ||
                decl.prop === 'transition' ||
                value.includes('var(')
              ) {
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
                    severity: 'error',
                    blocking: true,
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
  return { rules, dependencies: [...allDeps].sort() };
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
