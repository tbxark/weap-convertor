import {
  sanitizeIdentifier,
  type ComponentConfigIR,
  type StyleDeclarationIR,
  type StyleRuleIR,
  type StyleValueIR,
  type UiNode,
  type Value,
} from '@weapp-convertor/core';
import { isTextOnlyStyleProp } from './rn-props.js';

export interface ElementStyleMatchContext {
  tag: string;
  classes: string[];
  id?: string;
  siblingIndex?: number;
  siblingCount?: number;
  /** Source class attribute when it contains dynamic expressions. */
  dynamicClassValue?: Value;
  /** Statically extractable class names from the dynamic class attribute. */
  dynamicClassCandidates?: Set<string>;
  /** True when the dynamic class attribute may produce classes not statically listed. */
  dynamicWildcard?: boolean;
}

function matchesPseudos(
  pseudos: readonly string[] | undefined,
  el: ElementStyleMatchContext,
): boolean {
  if (!pseudos || pseudos.length === 0) return true;
  if (el.siblingIndex === undefined || el.siblingCount === undefined) return false;
  for (const pseudo of pseudos) {
    const p = pseudo.toLowerCase();
    if (p === ':first-child') {
      if (el.siblingIndex !== 0) return false;
    } else if (p === ':last-child') {
      if (el.siblingIndex !== el.siblingCount - 1) return false;
    } else {
      const nth = /^:nth-child\((even|odd|\d+)\)$/i.exec(p);
      if (!nth) return false;
      const arg = nth[1]!.toLowerCase();
      const oneBased = el.siblingIndex + 1;
      if (arg === 'even' && oneBased % 2 !== 0) return false;
      if (arg === 'odd' && oneBased % 2 !== 1) return false;
      if (/^\d+$/.test(arg) && oneBased !== Number(arg)) return false;
    }
  }
  return true;
}

function matchesSingleSimplePart(
  part: { tag?: string; id?: string; classes: string[]; pseudos?: string[] },
  el: ElementStyleMatchContext,
): boolean {
  if (part.tag && part.tag !== el.tag) return false;
  if (part.id && part.id !== el.id) return false;
  if (!matchesPseudos(part.pseudos, el)) return false;
  for (const cls of part.classes) {
    if (!el.classes.includes(cls)) return false;
  }
  return true;
}

interface SelectorPart {
  tag?: string;
  id?: string;
  classes: string[];
  pseudos?: string[];
  combinator?: 'descendant' | 'child';
}

function parseSelectorParts(rule: StyleRuleIR): SelectorPart[] | undefined {
  if (!rule.parsedSelector.supported) return undefined;
  const raw = rule.parsedSelector.raw.trim().replace(/:host\(\s*([^)]+?)\s*\)/g, ':host$1');
  const tokens = raw
    .replace(/\s*>\s*/g, ' > ')
    .trim()
    .split(/\s+/);
  const parts: SelectorPart[] = [];
  let pendingCombinator: 'descendant' | 'child' | undefined;
  for (const tok of tokens) {
    if (tok === '>') {
      pendingCombinator = 'child';
      continue;
    }
    const compound: SelectorPart = {
      classes: [],
      ...(pendingCombinator ? { combinator: pendingCombinator } : {}),
    };
    pendingCombinator = 'descendant';
    const segments =
      tok.match(
        /(:host|:first-child|:last-child|:nth-child\([^)]+\)|\[disabled\]|[.#]?[a-zA-Z0-9_-]+)/gi,
      ) ?? [];
    for (const seg of segments) {
      if (seg === ':host') compound.tag = ':host';
      else if (seg.toLowerCase() === '[disabled]') compound.classes.push('__attr_disabled__');
      else if (seg.startsWith(':')) (compound.pseudos ??= []).push(seg);
      else if (seg.startsWith('.')) compound.classes.push(seg.slice(1));
      else if (seg.startsWith('#')) compound.id = seg.slice(1);
      else compound.tag = seg;
    }
    parts.push(compound);
  }
  return parts.length > 0 ? parts : undefined;
}

interface DynamicRequirement {
  contextIndex: number;
  className: string;
}

function matchPartWithDynamic(part: SelectorPart, ctx: ElementStyleMatchContext): string[] | null {
  if (part.tag && part.tag !== ctx.tag) return null;
  if (part.id && part.id !== ctx.id) return null;
  if (!matchesPseudos(part.pseudos, ctx)) return null;
  const required: string[] = [];
  for (const cls of part.classes) {
    if (ctx.classes.includes(cls)) continue;
    if (ctx.dynamicClassValue) {
      if (ctx.dynamicWildcard) {
        required.push(cls);
        continue;
      }
      if (ctx.dynamicClassCandidates?.has(cls)) {
        required.push(cls);
        continue;
      }
    }
    return null;
  }
  return required;
}

function matchRuleWithDynamic(
  rule: StyleRuleIR,
  element: ElementStyleMatchContext,
  ancestors: readonly ElementStyleMatchContext[],
): { matched: boolean; requirements: DynamicRequirement[] } {
  const parts = parseSelectorParts(rule);
  if (!parts) return { matched: false, requirements: [] };
  const contexts = [...ancestors, element];
  const requirements: DynamicRequirement[] = [];
  const addReqs = (ctxIdx: number, classes: string[]) => {
    for (const className of classes) requirements.push({ contextIndex: ctxIdx, className });
  };
  const lastIdx = contexts.length - 1;
  const lastPart = parts[parts.length - 1]!;
  const lastReq = matchPartWithDynamic(lastPart, contexts[lastIdx]!);
  if (lastReq === null) return { matched: false, requirements: [] };
  addReqs(lastIdx, lastReq);
  if (parts.length === 1) return { matched: true, requirements };
  let ancIdx = lastIdx - 1;
  for (let pIdx = parts.length - 2; pIdx >= 0; pIdx--) {
    const part = parts[pIdx]!;
    const childPart = parts[pIdx + 1]!;
    if (childPart.combinator === 'child') {
      if (ancIdx < 0) return { matched: false, requirements: [] };
      const req = matchPartWithDynamic(part, contexts[ancIdx]!);
      if (req === null) return { matched: false, requirements: [] };
      addReqs(ancIdx, req);
      ancIdx--;
    } else {
      let found = false;
      while (ancIdx >= 0) {
        const req = matchPartWithDynamic(part, contexts[ancIdx]!);
        if (req !== null) {
          addReqs(ancIdx, req);
          found = true;
          ancIdx--;
          break;
        }
        ancIdx--;
      }
      if (!found) return { matched: false, requirements: [] };
    }
  }
  return { matched: true, requirements };
}

function analyzeClassValue(value: Value): {
  staticClasses: string[];
  candidates: Set<string>;
  wildcard: boolean;
} {
  const staticSet = new Set<string>();
  const candidates = new Set<string>();
  let wildcard = false;
  const addTokens = (target: Set<string>, text: string) => {
    for (const token of text.split(/\s+/)) {
      const clean = token.trim();
      if (clean && /^[A-Za-z0-9_-]+$/.test(clean)) target.add(clean);
    }
  };
  const visitAll = (node: unknown, target: Set<string>): boolean => {
    if (!node || typeof node !== 'object') return true;
    const n = node as Record<string, unknown>;
    switch (n.type) {
      case 'StringLiteral':
      case 'DirectiveLiteral': {
        if (typeof n.value === 'string') addTokens(target, n.value);
        return true;
      }
      case 'TemplateLiteral': {
        for (const q of (n.quasis as Array<{ value?: { raw?: string } }>) ?? [])
          if (q.value?.raw) addTokens(target, q.value.raw);
        for (const e of (n.expressions as unknown[]) ?? []) if (!visitAll(e, target)) return false;
        return true;
      }
      case 'ArrayExpression': {
        for (const el of (n.elements as unknown[]) ?? []) {
          if (!el) continue;
          if ((el as { type?: string }).type === 'SpreadElement') return false;
          if (!visitAll(el, target)) return false;
        }
        return true;
      }
      case 'ConditionalExpression':
        return visitAll(n.consequent, target) && visitAll(n.alternate, target);
      case 'LogicalExpression': {
        if (n.operator === '&&') return visitAll(n.right, target);
        return visitAll(n.left, target) && visitAll(n.right, target);
      }
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'ParenthesizedExpression':
        return visitAll(n.expression, target);
      case 'NumericLiteral':
      case 'BooleanLiteral':
      case 'NullLiteral':
        return true;
      default:
        return false;
    }
  };
  const classifyExpression = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    switch (n.type) {
      case 'StringLiteral':
      case 'DirectiveLiteral':
        if (typeof n.value === 'string') addTokens(staticSet, n.value);
        return;
      case 'ArrayExpression': {
        for (const el of (n.elements as unknown[]) ?? []) {
          if (!el) continue;
          const type = (el as { type?: string }).type;
          if (type === 'StringLiteral' || type === 'DirectiveLiteral') {
            classifyExpression(el);
          } else if (type === 'SpreadElement') {
            wildcard = true;
          } else if (!visitAll(el, candidates)) {
            wildcard = true;
          }
        }
        return;
      }
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
      case 'TSNonNullExpression':
      case 'ParenthesizedExpression':
        classifyExpression(n.expression);
        return;
      default:
        if (!visitAll(node, candidates)) wildcard = true;
    }
  };
  if (value.kind === 'literal') {
    addTokens(staticSet, String(value.value));
  } else if (value.kind === 'expression') {
    classifyExpression(value.value.ast);
  } else if (value.kind === 'interpolated') {
    const words = value.parts
      .map((part) => (part.kind === 'literal' ? part.value : '\0'))
      .join('')
      .split(/\s+/);
    for (const w of words) {
      const clean = w.trim();
      if (clean && !clean.includes('\0') && /^[A-Za-z0-9_-]+$/.test(clean)) staticSet.add(clean);
    }
    for (const part of value.parts) {
      if (part.kind === 'expression' && !visitAll(part.value.ast, candidates)) wildcard = true;
    }
  }
  return { staticClasses: [...staticSet], candidates, wildcard };
}

/**
 * Matches a simple or descendant/child selector like `.container .title` or `view > .title`
 * against the logical WXML element and its ancestor chain (ordered outer -> inner).
 */
export function selectorMatchesElement(
  rule: StyleRuleIR,
  element: ElementStyleMatchContext,
  ancestors: readonly ElementStyleMatchContext[],
): boolean {
  const parts = parseSelectorParts(rule);
  if (!parts) return false;
  if (!matchesSingleSimplePart(parts[parts.length - 1]!, element)) return false;
  if (parts.length === 1) return true;
  let ancIdx = ancestors.length - 1;
  for (let pIdx = parts.length - 2; pIdx >= 0; pIdx--) {
    const part = parts[pIdx]!;
    const childPart = parts[pIdx + 1]!;
    if (childPart.combinator === 'child') {
      if (ancIdx < 0 || !matchesSingleSimplePart(part, ancestors[ancIdx]!)) return false;
      ancIdx--;
    } else {
      let matched = false;
      while (ancIdx >= 0) {
        if (matchesSingleSimplePart(part, ancestors[ancIdx]!)) {
          matched = true;
          ancIdx--;
          break;
        }
        ancIdx--;
      }
      if (!matched) return false;
    }
  }
  return true;
}

export interface ComputedStyleBucket {
  styleKey: string;
  selectors: string[];
  declarations: Record<string, StyleDeclarationIR>;
  hasRpx: boolean;
  grid?: {
    columns: number;
    rowStyleKey: string;
    cellStyleKey: string;
  };
  textClamp?: {
    numberOfLines: number;
    ellipsizeMode?: 'tail';
  };
  condition?: {
    classes: string[];
    media?: string;
    classSources?: Array<{ classes: string[]; value: Value }>;
  };
}

export function compareDeclarations(a: StyleDeclarationIR, b: StyleDeclarationIR): number {
  if (a.important !== b.important) return a.important ? 1 : -1;
  if (a.specificity[0] !== b.specificity[0]) return a.specificity[0] - b.specificity[0];
  if (a.specificity[1] !== b.specificity[1]) return a.specificity[1] - b.specificity[1];
  if (a.specificity[2] !== b.specificity[2]) return a.specificity[2] - b.specificity[2];
  return a.order - b.order;
}

export function resolveCascadeForElement(
  element: ElementStyleMatchContext,
  ancestors: readonly ElementStyleMatchContext[],
  rules: readonly StyleRuleIR[],
): { declarations: Record<string, StyleDeclarationIR>; matchedSelectors: string[] } {
  const matchedRules = rules.filter(
    (r) => !r.media && selectorMatchesElement(r, element, ancestors),
  );
  const declarations: Record<string, StyleDeclarationIR> = {};
  const matchedSelectors: string[] = [];

  for (const rule of matchedRules) {
    matchedSelectors.push(rule.selector);
    for (const decl of rule.declarations) {
      const existing = declarations[decl.property];
      if (!existing || compareDeclarations(existing, decl) <= 0) {
        declarations[decl.property] = decl;
      }
    }
  }

  return { declarations, matchedSelectors };
}

export interface StyleCascadeOptions {
  /** Split text-only CSS properties off container nodes (needed for React Native ViewStyle vs TextStyle). */
  splitTextOnlyProps?: boolean;
  /** Platform-specific predicate determining whether a property is text-only. */
  isTextOnlyProp?: (prop: string) => boolean;
  /** Container tags (e.g. "button") whose direct text children receive a separate text style bucket. */
  textContainerTags?: ReadonlySet<string>;
}

const DEFAULT_RN_TEXT_CONTAINERS = new Set(['button']);
const TEXT_STYLE_ACCEPTING_TAGS = new Set(['text', 'input', 'textarea']);
const SYNTHETIC_TEXT_CLAMP_PROPS = new Set([
  '__numberOfLines',
  '__whiteSpaceNowrap',
  '__textOverflowEllipsis',
]);

function extractTextClamp(
  decls: Record<string, StyleDeclarationIR>,
): { numberOfLines: number; ellipsizeMode?: 'tail' } | undefined {
  const clampVal = decls.__numberOfLines?.value;
  const hasEllipsis = Boolean(decls.__textOverflowEllipsis);
  if (clampVal?.kind === 'number' && clampVal.value >= 1) {
    return {
      numberOfLines: Math.floor(clampVal.value),
      ellipsizeMode: 'tail',
    };
  }
  if (decls.__whiteSpaceNowrap && hasEllipsis) {
    return {
      numberOfLines: 1,
      ellipsizeMode: 'tail',
    };
  }
  if (decls.__whiteSpaceNowrap) {
    return { numberOfLines: 1 };
  }
  return undefined;
}

function scaleStyleValue(val: StyleValueIR, factor: number): StyleValueIR | null {
  if (val.kind === 'number') {
    const scaled = Number((val.value * factor).toFixed(4));
    if (scaled === 0) return null;
    return { kind: 'number', value: scaled, unit: val.unit };
  }
  if (
    val.kind === 'length' &&
    !val.safeTop &&
    !val.safeBottom &&
    !val.safeLeft &&
    !val.safeRight
  ) {
    return {
      kind: 'length',
      px: Number((val.px * factor).toFixed(4)),
      rpx: Number((val.rpx * factor).toFixed(4)),
      vw: Number((val.vw * factor).toFixed(4)),
      vh: Number((val.vh * factor).toFixed(4)),
    };
  }
  return null;
}

function resolvePercentTransforms(
  decls: Record<string, StyleDeclarationIR>,
  baseDecls?: Record<string, StyleDeclarationIR>,
): void {
  const effective = baseDecls ? { ...baseDecls, ...decls } : decls;

  // When a variant resets `left: 'auto'` on a base that was centered via `left: 0, right: 0`,
  // reset `right: 'auto'` too so the element no longer stretches to the right edge.
  if (
    baseDecls &&
    decls.left?.value.kind === 'string' &&
    decls.left.value.value === 'auto' &&
    baseDecls.right?.value.kind === 'number' &&
    baseDecls.right.value.value === 0 &&
    !decls.right
  ) {
    decls.right = { ...decls.left, property: 'right' };
  }

  const transformDecl = decls.transform;
  if (!transformDecl || transformDecl.value.kind !== 'unsupported') return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(transformDecl.value.raw);
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;

  let hasPctMarker = false;
  const resolved: Array<Record<string, unknown>> = [];

  for (const rawItem of parsed) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    if ('__weappTranslatePctX' in item && typeof item.__weappTranslatePctX === 'number') {
      hasPctMarker = true;
      const pct = item.__weappTranslatePctX;
      const widthDecl = effective.width;
      if (widthDecl?.value.kind === 'number' && widthDecl.value.value !== 0) {
        const pxVal = (widthDecl.value.value * pct) / 100;
        resolved.push({
          translateX:
            widthDecl.value.unit === 'rpx'
              ? { __weappRpx: Number(pxVal.toFixed(4)) }
              : Number(pxVal.toFixed(2)),
        });
      } else if (
        !baseDecls &&
        effective.left?.value.kind === 'percent' &&
        effective.left.value.value === 50 &&
        pct === -50 &&
        effective.width?.value.kind === 'percent' &&
        effective.width.value.value === 100
      ) {
        const leftSrc = effective.left;
        decls.left = { ...leftSrc, property: 'left', value: { kind: 'number', value: 0, unit: 'px' } };
        if (!decls.right && !effective.right) {
          decls.right = {
            ...leftSrc,
            property: 'right',
            value: { kind: 'number', value: 0, unit: 'px' },
          };
        }
        if (
          effective.maxWidth &&
          !decls.marginHorizontal &&
          !effective.marginLeft &&
          !effective.marginRight
        ) {
          decls.marginHorizontal = {
            ...leftSrc,
            property: 'marginHorizontal',
            value: { kind: 'string', value: 'auto' },
          };
        }
      } else if (
        !baseDecls &&
        effective.left?.value.kind === 'percent' &&
        effective.left.value.value === 50 &&
        pct === -50
      ) {
        const leftSrc = effective.left;
        delete decls.left;
        if (
          effective.position?.value.kind === 'string' &&
          effective.position.value.value === 'absolute' &&
          !decls.alignSelf &&
          !effective.alignSelf
        ) {
          decls.alignSelf = {
            ...leftSrc,
            property: 'alignSelf',
            value: { kind: 'string', value: 'center' },
          };
        }
      }
      continue;
    }

    if ('__weappTranslatePctY' in item && typeof item.__weappTranslatePctY === 'number') {
      hasPctMarker = true;
      const pct = item.__weappTranslatePctY;
      const heightDecl = effective.height;
      if (heightDecl?.value.kind === 'number' && heightDecl.value.value !== 0) {
        const pxVal = (heightDecl.value.value * pct) / 100;
        resolved.push({
          translateY:
            heightDecl.value.unit === 'rpx'
              ? { __weappRpx: Number(pxVal.toFixed(4)) }
              : Number(pxVal.toFixed(2)),
        });
      } else if (
        !baseDecls &&
        effective.top?.value.kind === 'percent' &&
        effective.top.value.value === 50 &&
        pct === -50 &&
        effective.height?.value.kind === 'percent' &&
        effective.height.value.value === 100
      ) {
        const topSrc = effective.top;
        decls.top = { ...topSrc, property: 'top', value: { kind: 'number', value: 0, unit: 'px' } };
        if (!decls.bottom && !effective.bottom) {
          decls.bottom = {
            ...topSrc,
            property: 'bottom',
            value: { kind: 'number', value: 0, unit: 'px' },
          };
        }
      } else if (
        !baseDecls &&
        effective.top?.value.kind === 'percent' &&
        effective.top.value.value === 50 &&
        pct === -50
      ) {
        delete decls.top;
      }
      continue;
    }

    resolved.push(item);
  }

  if (!hasPctMarker) return;
  if (resolved.length > 0) {
    decls.transform = {
      ...transformDecl,
      value: { kind: 'unsupported', raw: JSON.stringify(resolved) },
    };
  } else if (baseDecls?.transform) {
    decls.transform = {
      ...transformDecl,
      value: { kind: 'unsupported', raw: '[]' },
    };
  } else {
    delete decls.transform;
  }
}

export function collectGenericStyleBuckets(
  template: readonly UiNode[],
  componentRules: readonly StyleRuleIR[],
  appRules: readonly StyleRuleIR[],
  config: ComponentConfigIR,
  isPage: boolean,
  cascadeOptions: StyleCascadeOptions = {},
): {
  buckets: Map<string, ComputedStyleBucket>;
  nodeStyleKeys: Map<string, string[]>;
  nodeTextStyleKeys: Map<string, string[]>;
  pageStyleBucket?: ComputedStyleBucket;
  hostStyleBucket?: ComputedStyleBucket;
} {
  const splitTextOnlyProps = cascadeOptions.splitTextOnlyProps ?? false;
  const baseIsTextOnlyProp = splitTextOnlyProps
    ? (cascadeOptions.isTextOnlyProp ?? isTextOnlyStyleProp)
    : () => false;
  const isTextOnlyProp = splitTextOnlyProps
    ? (prop: string) => baseIsTextOnlyProp(prop) || SYNTHETIC_TEXT_CLAMP_PROPS.has(prop)
    : () => false;
  const textContainerTags = cascadeOptions.textContainerTags ?? DEFAULT_RN_TEXT_CONTAINERS;
  // Respect styleIsolation (§7.2)
  const useAppRules =
    (isPage && config.styleIsolation !== 'page-isolated') ||
    config.addGlobalClass ||
    config.styleIsolation === 'apply-shared' ||
    config.styleIsolation === 'shared' ||
    config.styleIsolation === 'page-apply-shared' ||
    config.styleIsolation === 'page-shared';

  // App and local sheets each start at order zero. Rebase the combined cascade.
  const effectiveRules =
    useAppRules && appRules.length
      ? [...appRules, ...componentRules].map((rule, order) => ({
          ...rule,
          order,
          declarations: rule.declarations.map((decl) => ({ ...decl, order })),
        }))
      : componentRules;

  const buckets = new Map<string, ComputedStyleBucket>();
  const nodeStyleKeys = new Map<string, string[]>();
  const nodeTextStyleKeys = new Map<string, string[]>();
  const usedBucketNames = new Set<string>();

  function allocateBucketKey(classes: string[], tag: string): string {
    const raw = classes.length > 0 ? classes.join('_') : tag;
    const base = sanitizeIdentifier(raw, 'style');
    if (!usedBucketNames.has(base)) {
      usedBucketNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedBucketNames.has(`${base}_${idx}`)) idx++;
    const key = `${base}_${idx}`;
    usedBucketNames.add(key);
    return key;
  }

  function declHasRpx(decl: StyleDeclarationIR): boolean {
    return (
      (decl.value.kind === 'number' && decl.value.unit === 'rpx') ||
      (decl.value.kind === 'unsupported' && decl.value.raw.includes('"__weappRpx"'))
    );
  }

  function addBucket(
    keyHint: string,
    classes: string[],
    selectors: string[],
    declarations: Record<string, StyleDeclarationIR>,
    baseDecls?: Record<string, StyleDeclarationIR>,
  ): string {
    resolvePercentTransforms(declarations, baseDecls);
    const styleKey = allocateBucketKey(classes, keyHint);
    const hasRpx = Object.values(declarations).some(declHasRpx);
    const textClamp = extractTextClamp(declarations);
    buckets.set(styleKey, {
      styleKey,
      selectors,
      declarations,
      hasRpx,
      ...(textClamp ? { textClamp } : {}),
    });
    return styleKey;
  }

  // Capture `page` selector for page root container or `:host` for component host container
  let pageStyleBucket: ComputedStyleBucket | undefined;
  let hostStyleBucket: ComputedStyleBucket | undefined;
  let initialInheritedText: Record<string, StyleDeclarationIR>;
  const initialAncestors: ElementStyleMatchContext[] = [];
  if (isPage) {
    initialAncestors.push({ tag: 'page', classes: [] });
    const pageResolved = resolveCascadeForElement({ tag: 'page', classes: [] }, [], effectiveRules);
    const pageViewDecls: Record<string, StyleDeclarationIR> = {};
    const pageTextDecls: Record<string, StyleDeclarationIR> = {};
    for (const [k, d] of Object.entries(pageResolved.declarations)) {
      if (isTextOnlyProp(k)) pageTextDecls[k] = d;
      else pageViewDecls[k] = d;
    }
    initialInheritedText = pageTextDecls;
    resolvePercentTransforms(pageViewDecls);
    if (Object.keys(pageViewDecls).length > 0) {
      const hasRpx = Object.values(pageViewDecls).some(declHasRpx);
      pageStyleBucket = {
        styleKey: '__page__',
        selectors: pageResolved.matchedSelectors,
        declarations: pageViewDecls,
        hasRpx,
      };
    }
  } else {
    initialAncestors.push({ tag: ':host', classes: [] });
    const hostResolved = resolveCascadeForElement(
      { tag: ':host', classes: [] },
      [],
      componentRules,
    );
    const hostViewDecls: Record<string, StyleDeclarationIR> = {};
    const hostTextDecls: Record<string, StyleDeclarationIR> = {};
    for (const [k, d] of Object.entries(hostResolved.declarations)) {
      if (isTextOnlyProp(k)) hostTextDecls[k] = d;
      else hostViewDecls[k] = d;
    }
    initialInheritedText = hostTextDecls;
    resolvePercentTransforms(hostViewDecls);
    if (Object.keys(hostViewDecls).length > 0) {
      const hasRpx = Object.values(hostViewDecls).some(declHasRpx);
      hostStyleBucket = {
        styleKey: '__host__',
        selectors: hostResolved.matchedSelectors,
        declarations: hostViewDecls,
        hasRpx,
      };
    }
  }

  function walk(
    nodes: readonly UiNode[],
    ancestors: ElementStyleMatchContext[],
    inheritedText: Record<string, StyleDeclarationIR>,
  ): void {
    const hasDynamicSiblings = nodes.some(
      (n) => n.kind === 'if' || n.kind === 'for' || n.kind === 'slot' || n.kind === 'template-call',
    );
    const elementSiblings = hasDynamicSiblings ? [] : nodes.filter((n) => n.kind === 'element');
    let elSiblingPos = 0;

    for (const node of nodes) {
      if (node.kind === 'text') {
        if (Object.keys(inheritedText).length > 0) {
          const textKey = addBucket('text_inherited', [], ['inherited'], { ...inheritedText });
          nodeTextStyleKeys.set(node.id, [textKey]);
        }
        continue;
      }

      if (node.kind === 'element') {
        const tagLower = node.tag.toLowerCase();
        const classAttr = node.attrs.find((a) => a.name === 'class');
        const idAttr = node.attrs.find((a) => a.name === 'id');
        const staticId = idAttr?.value.kind === 'literal' ? String(idAttr.value.value) : undefined;

        const classAnalysis = classAttr
          ? analyzeClassValue(classAttr.value)
          : { staticClasses: [], candidates: new Set<string>(), wildcard: false };
        const staticClasses: string[] = [...classAnalysis.staticClasses];
        // Also collect statically truthy `class:<name>` framework attributes (e.g. `class:active` or `class:active="true"`)
        for (const attr of node.attrs) {
          if (
            attr.name.startsWith('class:') &&
            attr.name.length > 6 &&
            attr.value.kind === 'literal' &&
            attr.value.value !== false &&
            attr.value.value !== 'false' &&
            attr.value.value !== ''
          ) {
            staticClasses.push(attr.name.slice('class:'.length));
          } else if (
            attr.name === 'disabled' &&
            attr.value.kind === 'literal' &&
            attr.value.value !== false &&
            attr.value.value !== 'false'
          ) {
            staticClasses.push('__attr_disabled__');
          }
        }

        const siblingIndex = hasDynamicSiblings ? undefined : elSiblingPos++;
        const siblingCount = hasDynamicSiblings ? undefined : elementSiblings.length;

        let dynamicClassValue: Value | undefined;
        let dynamicClassCandidates: Set<string> | undefined;
        let dynamicWildcard = false;
        if (classAttr && classAttr.value.kind !== 'literal') {
          dynamicClassValue = classAttr.value;
          dynamicClassCandidates = classAnalysis.candidates;
          dynamicWildcard = classAnalysis.wildcard;
        }
        const elCtx: ElementStyleMatchContext = {
          tag: node.tag,
          classes: staticClasses,
          ...(staticId !== undefined ? { id: staticId } : {}),
          ...(siblingIndex !== undefined && siblingCount !== undefined
            ? { siblingIndex, siblingCount }
            : {}),
          ...(dynamicClassValue
            ? {
                dynamicClassValue,
                ...(dynamicClassCandidates ? { dynamicClassCandidates } : {}),
                dynamicWildcard,
              }
            : {}),
        };

        const { declarations, matchedSelectors } = resolveCascadeForElement(
          elCtx,
          ancestors,
          effectiveRules,
        );

        let baseVariantDecls: Record<string, StyleDeclarationIR> | undefined;
        if (!splitTextOnlyProps) {
          if (Object.keys(declarations).length > 0) {
            const styleKey = addBucket(node.tag, staticClasses, matchedSelectors, declarations);
            nodeStyleKeys.set(node.id, [styleKey]);
          }
          walk(node.children, [...ancestors, elCtx], inheritedText);
        } else if (TEXT_STYLE_ACCEPTING_TAGS.has(tagLower)) {
          const mergedText: Record<string, StyleDeclarationIR> = {
            ...inheritedText,
            ...declarations,
          };
          if (Object.keys(mergedText).length > 0) {
            const styleKey = addBucket(node.tag, staticClasses, matchedSelectors, mergedText);
            nodeStyleKeys.set(node.id, [styleKey]);
          }
          walk(node.children, [...ancestors, elCtx], mergedText);
        } else {
          // Container elements cannot receive TextStyle props on RN View/Pressable
          const nonTextDecls: Record<string, StyleDeclarationIR> = {};
          const ownTextDecls: Record<string, StyleDeclarationIR> = {};
          for (const [k, d] of Object.entries(declarations)) {
            if (isTextOnlyProp(k)) {
              ownTextDecls[k] = d;
            } else {
              nonTextDecls[k] = d;
            }
          }

          const nextInheritedText = { ...inheritedText, ...ownTextDecls };
          const gridColsVal = nonTextDecls.__gridColumns?.value;
          const gridCols = gridColsVal?.kind === 'number' ? Math.floor(gridColsVal.value) : 0;
          if (gridCols === 1) {
            delete nonTextDecls.flexDirection;
            delete nonTextDecls.flexWrap;
          }
          if (Object.keys(nonTextDecls).length > 0) {
            if (gridCols >= 2) {
              const colGapDecl = nonTextDecls.columnGap ?? nonTextDecls.gap;
              const rowGapDecl = nonTextDecls.rowGap ?? nonTextDecls.gap;
              const srcRef = nonTextDecls.__gridColumns ?? Object.values(nonTextDecls)[0]!;
              const rowDecls: Record<string, StyleDeclarationIR> = {
                flexDirection: {
                  ...srcRef,
                  property: 'flexDirection',
                  value: { kind: 'string', value: 'row' },
                },
                flexWrap: {
                  ...srcRef,
                  property: 'flexWrap',
                  value: { kind: 'string', value: 'wrap' },
                },
              };
              if (rowGapDecl) {
                rowDecls.rowGap = { ...rowGapDecl, property: 'rowGap' };
              }
              const halfNeg = colGapDecl ? scaleStyleValue(colGapDecl.value, -0.5) : null;
              if (colGapDecl && halfNeg) {
                rowDecls.marginHorizontal = {
                  ...colGapDecl,
                  property: 'marginHorizontal',
                  value: halfNeg,
                };
              }
              if (nonTextDecls.alignItems) {
                rowDecls.alignItems = nonTextDecls.alignItems;
                delete nonTextDecls.alignItems;
              }
              if (nonTextDecls.justifyContent) {
                rowDecls.justifyContent = nonTextDecls.justifyContent;
                delete nonTextDecls.justifyContent;
              }
              delete nonTextDecls.gap;
              delete nonTextDecls.columnGap;
              delete nonTextDecls.rowGap;
              delete nonTextDecls.flexDirection;
              delete nonTextDecls.flexWrap;

              const cellDecls: Record<string, StyleDeclarationIR> = {
                width: {
                  ...srcRef,
                  property: 'width',
                  value: { kind: 'percent', value: Number((100 / gridCols).toFixed(4)) },
                },
              };
              const halfPos = colGapDecl ? scaleStyleValue(colGapDecl.value, 0.5) : null;
              if (colGapDecl && halfPos) {
                cellDecls.paddingHorizontal = {
                  ...colGapDecl,
                  property: 'paddingHorizontal',
                  value: halfPos,
                };
              }

              const styleKey = addBucket(node.tag, staticClasses, matchedSelectors, nonTextDecls);
              const rowStyleKey = addBucket(
                `${node.tag}_grid_row`,
                staticClasses.map((c) => `${c}_grid_row`),
                matchedSelectors,
                rowDecls,
              );
              const cellStyleKey = addBucket(
                `${node.tag}_grid_cell`,
                staticClasses.map((c) => `${c}_grid_cell`),
                matchedSelectors,
                cellDecls,
              );
              buckets.get(styleKey)!.grid = {
                columns: gridCols,
                rowStyleKey,
                cellStyleKey,
              };
              nodeStyleKeys.set(node.id, [styleKey]);
            } else {
              const styleKey = addBucket(node.tag, staticClasses, matchedSelectors, nonTextDecls);
              nodeStyleKeys.set(node.id, [styleKey]);
            }
            baseVariantDecls = nonTextDecls;
          }
          if (textContainerTags.has(tagLower) && Object.keys(nextInheritedText).length > 0) {
            const btnTextKey = addBucket(
              `${node.tag}_text`,
              staticClasses.map((c) => `${c}_text`),
              matchedSelectors,
              nextInheritedText,
            );
            nodeTextStyleKeys.set(node.id, [btnTextKey]);
          }
          walk(node.children, [...ancestors, elCtx], nextInheritedText);
        }
        const contexts = [...ancestors, elCtx];
        const variantGroups: Array<{
          rule: StyleRuleIR;
          gates: Array<{ classes: string[]; value: Value }>;
          media?: string;
          declarations: Record<string, StyleDeclarationIR>;
          rep: StyleDeclarationIR;
        }> = [];
        for (const rule of effectiveRules) {
          const match = matchRuleWithDynamic(rule, elCtx, ancestors);
          if (!match.matched) continue;
          const hasGate = match.requirements.length > 0;
          if (!rule.media && !hasGate) continue;
          const gateMap = new Map<number, Set<string>>();
          for (const req of match.requirements) {
            const set = gateMap.get(req.contextIndex) ?? new Set<string>();
            set.add(req.className);
            gateMap.set(req.contextIndex, set);
          }
          const gates = [...gateMap.entries()]
            .sort(([a], [b]) => a - b)
            .map(([idx, set]) => ({
              classes: [...set].sort(),
              value: contexts[idx]!.dynamicClassValue!,
            }));
          const eligible = rule.declarations.filter(
            (d) =>
              (!declarations[d.property] ||
                compareDeclarations(declarations[d.property]!, d) <= 0) &&
              !(
                splitTextOnlyProps &&
                !TEXT_STYLE_ACCEPTING_TAGS.has(tagLower) &&
                isTextOnlyProp(d.property)
              ),
          );
          if (!eligible.length) continue;
          for (const important of [false, true]) {
            const decls = eligible.filter((d) => d.important === important);
            if (!decls.length) continue;
            const declMap: Record<string, StyleDeclarationIR> = {};
            for (const d of decls) declMap[d.property] = d;
            variantGroups.push({
              rule,
              gates,
              ...(rule.media ? { media: rule.media } : {}),
              declarations: declMap,
              rep: decls[decls.length - 1]!,
            });
          }
        }
        variantGroups.sort((a, b) => compareDeclarations(a.rep, b.rep));
        for (const group of variantGroups) {
          const key = addBucket(
            'variant',
            [],
            [group.rule.selector],
            group.declarations,
            splitTextOnlyProps ? (baseVariantDecls ?? declarations) : declarations,
          );
          buckets.get(key)!.condition = {
            classes: group.gates.flatMap((g) => g.classes),
            ...(group.media ? { media: group.media } : {}),
            ...(group.gates.length ? { classSources: group.gates } : {}),
          };
          nodeStyleKeys.set(node.id, [...(nodeStyleKeys.get(node.id) ?? []), key]);
        }
      } else if (node.kind === 'fragment' || node.kind === 'unsupported') {
        // block/fragment does NOT generate a native layout node, so keep same logical ancestors
        walk(node.children, ancestors, inheritedText);
      } else if (node.kind === 'if') {
        for (const branch of node.branches) {
          walk(branch.body, ancestors, inheritedText);
        }
      } else if (node.kind === 'for') {
        walk(node.body, ancestors, inheritedText);
      }
    }
  }

  walk(template, initialAncestors, initialInheritedText);

  // Also keep standalone class rules that might be referenced dynamically (e.g., class="{{active ? 'btn-active' : 'btn'}}")
  for (const rule of componentRules) {
    if (
      !rule.media &&
      rule.parsedSelector.classes.length === 1 &&
      rule.parsedSelector.tags.length === 0 &&
      rule.parsedSelector.ids.length === 0 &&
      rule.parsedSelector.combinators.length === 0
    ) {
      const cls = rule.parsedSelector.classes[0]!;
      if (rule.declarations.length > 0) {
        const key = sanitizeIdentifier(cls, 'style');
        if (!buckets.has(key)) {
          usedBucketNames.add(key);
          const declMap: Record<string, StyleDeclarationIR> = {};
          for (const d of rule.declarations) {
            declMap[d.property] = d;
          }
          resolvePercentTransforms(declMap);
          buckets.set(key, {
            styleKey: key,
            selectors: [rule.selector],
            declarations: declMap,
            hasRpx: rule.declarations.some(declHasRpx),
          });
        }
      }
    }
  }

  return {
    buckets,
    nodeStyleKeys,
    nodeTextStyleKeys,
    ...(pageStyleBucket ? { pageStyleBucket } : {}),
    ...(hostStyleBucket ? { hostStyleBucket } : {}),
  };
}

export function collectComponentStyleBuckets(
  template: readonly UiNode[],
  componentRules: readonly StyleRuleIR[],
  appRules: readonly StyleRuleIR[],
  config: ComponentConfigIR,
  isPage: boolean,
  cascadeOptions: StyleCascadeOptions = { splitTextOnlyProps: true },
) {
  return collectGenericStyleBuckets(
    template,
    componentRules,
    appRules,
    config,
    isPage,
    cascadeOptions,
  );
}
