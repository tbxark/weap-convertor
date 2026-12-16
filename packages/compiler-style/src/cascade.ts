import {
  sanitizeIdentifier,
  type ComponentConfigIR,
  type StyleDeclarationIR,
  type StyleRuleIR,
  type UiNode,
} from '@weapp-convertor/core';
import { isTextOnlyStyleProp } from './rn-props.js';

export interface ElementStyleMatchContext {
  tag: string;
  classes: string[];
  id?: string;
}

function matchesSingleSimplePart(
  part: { tag?: string; id?: string; classes: string[] },
  el: ElementStyleMatchContext,
): boolean {
  if (part.tag && part.tag !== el.tag) return false;
  if (part.id && part.id !== el.id) return false;
  for (const cls of part.classes) {
    if (!el.classes.includes(cls)) return false;
  }
  return true;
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
  if (!rule.parsedSelector.supported) return false;
  // Normalize `:host(.foo)` -> `:host.foo` and split selector string into compound parts
  const raw = rule.parsedSelector.raw.trim().replace(/:host\(\s*([^)]+?)\s*\)/g, ':host$1');
  const tokens = raw
    .replace(/\s*>\s*/g, ' > ')
    .trim()
    .split(/\s+/);

  // Parse tokens into chain of compound parts and combinator before each part
  const parts: {
    tag?: string;
    id?: string;
    classes: string[];
    combinator?: 'descendant' | 'child';
  }[] = [];
  let pendingCombinator: 'descendant' | 'child' | undefined;

  for (const tok of tokens) {
    if (tok === '>') {
      pendingCombinator = 'child';
      continue;
    }
    const compound: {
      tag?: string;
      id?: string;
      classes: string[];
      combinator?: 'descendant' | 'child';
    } = {
      classes: [],
      ...(pendingCombinator ? { combinator: pendingCombinator } : {}),
    };
    pendingCombinator = 'descendant';
    const segments = tok.match(/(:host|[.#]?[a-zA-Z0-9_-]+)/g) ?? [];
    for (const seg of segments) {
      if (seg === ':host') {
        compound.tag = ':host';
      } else if (seg.startsWith('.')) {
        compound.classes.push(seg.slice(1));
      } else if (seg.startsWith('#')) {
        compound.id = seg.slice(1);
      } else {
        compound.tag = seg;
      }
    }
    parts.push(compound);
  }

  if (parts.length === 0) return false;
  const lastPart = parts[parts.length - 1]!;
  if (!matchesSingleSimplePart(lastPart, element)) return false;
  if (parts.length === 1) return true;

  // Match backwards against ancestors
  let ancIdx = ancestors.length - 1;
  for (let pIdx = parts.length - 2; pIdx >= 0; pIdx--) {
    const part = parts[pIdx]!;
    const childPart = parts[pIdx + 1]!;
    if (childPart.combinator === 'child') {
      if (ancIdx < 0 || !matchesSingleSimplePart(part, ancestors[ancIdx]!)) {
        return false;
      }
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
  condition?: { classes: string[]; media?: string };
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
  const isTextOnlyProp = splitTextOnlyProps
    ? (cascadeOptions.isTextOnlyProp ?? isTextOnlyStyleProp)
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

  const mediaRules = effectiveRules.filter((rule) => rule.media);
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

  function addBucket(
    keyHint: string,
    classes: string[],
    selectors: string[],
    declarations: Record<string, StyleDeclarationIR>,
  ): string {
    const styleKey = allocateBucketKey(classes, keyHint);
    const hasRpx = Object.values(declarations).some(
      (d) => d.value.kind === 'number' && d.value.unit === 'rpx',
    );
    buckets.set(styleKey, {
      styleKey,
      selectors,
      declarations,
      hasRpx,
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
    if (Object.keys(pageViewDecls).length > 0) {
      const hasRpx = Object.values(pageViewDecls).some(
        (d) => d.value.kind === 'number' && d.value.unit === 'rpx',
      );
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
    if (Object.keys(hostViewDecls).length > 0) {
      const hasRpx = Object.values(hostViewDecls).some(
        (d) => d.value.kind === 'number' && d.value.unit === 'rpx',
      );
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

        const staticClasses: string[] = [];
        if (classAttr?.value.kind === 'literal') {
          staticClasses.push(
            ...String(classAttr.value.value)
              .split(/\s+/)
              .map((s) => s.trim())
              .filter(Boolean),
          );
        }
        if (classAttr && 'parts' in classAttr.value) {
          // Only whole words bounded by whitespace or the start/end are static.
          const words = classAttr.value.parts
            .map((s) => (s.kind === 'literal' ? s.value : '\0'))
            .join('')
            .split(/\s+/);
          staticClasses.push(...words.filter((c) => c && !c.includes('\0')));
        }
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
          }
        }

        const elCtx: ElementStyleMatchContext = {
          tag: node.tag,
          classes: staticClasses,
          ...(staticId !== undefined ? { id: staticId } : {}),
        };

        const { declarations, matchedSelectors } = resolveCascadeForElement(
          elCtx,
          ancestors,
          effectiveRules,
        );

        if (!splitTextOnlyProps) {
          if (Object.keys(declarations).length > 0) {
            const styleKey = addBucket(node.tag, staticClasses, matchedSelectors, declarations);
            nodeStyleKeys.set(node.id, [styleKey]);
          }
          walk(node.children, [...ancestors, elCtx], inheritedText);
        } else if (tagLower === 'text') {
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
          if (Object.keys(nonTextDecls).length > 0) {
            const styleKey = addBucket(node.tag, staticClasses, matchedSelectors, nonTextDecls);
            nodeStyleKeys.set(node.id, [styleKey]);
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
        const dynamic = classAttr && classAttr.value.kind !== 'literal';
        const variants = (dynamic ? effectiveRules : mediaRules)
          .flatMap((rule) => {
            const classes = rule.parsedSelector.classes.filter((c) => !staticClasses.includes(c));
            if ((!rule.media && !classes.length) || (classes.length && !dynamic)) return [];
            if (
              !selectorMatchesElement(
                rule,
                { ...elCtx, classes: [...staticClasses, ...classes] },
                ancestors,
              )
            )
              return [];
            return rule.declarations
              .filter(
                (d) =>
                  !declarations[d.property] ||
                  compareDeclarations(declarations[d.property]!, d) <= 0,
              )
              .map((d) => ({ rule, classes, d }));
          })
          .sort((a, b) => compareDeclarations(a.d, b.d));
        for (const { rule, classes, d } of variants) {
          if (splitTextOnlyProps && tagLower !== 'text' && isTextOnlyProp(d.property)) continue;
          const key = addBucket('variant', [], [rule.selector], { [d.property]: d });
          buckets.get(key)!.condition = { classes, ...(rule.media ? { media: rule.media } : {}) };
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
          buckets.set(key, {
            styleKey: key,
            selectors: [rule.selector],
            declarations: declMap,
            hasRpx: rule.declarations.some(
              (d) => d.value.kind === 'number' && d.value.unit === 'rpx',
            ),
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
