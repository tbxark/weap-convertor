import { parseDocument } from 'htmlparser2';
import type { ChildNode, Element, Text } from 'domhandler';
import {
  createNodeId,
  DiagnosticCodes,
  type AttributeIR,
  type CompilationContext,
  type EventIR,
  type Expr,
  type KeyIR,
  type SourceSpan,
  type UiNode,
  type Value,
} from '@weapp-convertor/core';
import {
  buildSegments,
  decodeWxmlEntities,
  parseTemplateDataExpression,
  parseWxmlExpression,
  tokenizeInterpolation,
} from './expression.js';

export interface ParsedWxmlResult {
  nodes: UiNode[];
  templates: Map<string, UiNode[]>;
  includes: string[];
  imports: string[];
  wxsNodes: Extract<UiNode, { kind: 'wxs' }>[];
}

function isElement(node: ChildNode): node is Element {
  return node.type === 'tag' || node.type === 'script' || node.type === 'style';
}

function isText(node: ChildNode): node is Text {
  return node.type === 'text';
}

function isComment(node: ChildNode): boolean {
  return node.type === 'comment' || node.type === 'directive';
}

function getNodeSpan(node: ChildNode, file: string): SourceSpan {
  const start = typeof node.startIndex === 'number' ? node.startIndex : 0;
  const end = typeof node.endIndex === 'number' ? node.endIndex + 1 : start;
  return { file, start, end };
}

function parseEventName(attrName: string): {
  eventName: string;
  mode: 'bind' | 'catch';
  capture: boolean;
} | null {
  let capture = false;
  let rest = attrName;
  if (rest.startsWith('capture-')) {
    capture = true;
    rest = rest.slice('capture-'.length);
  }
  if (rest.startsWith('mut-bind:')) {
    return { eventName: rest.slice('mut-bind:'.length), mode: 'bind', capture };
  }
  if (rest.startsWith('bind:')) {
    return { eventName: rest.slice('bind:'.length), mode: 'bind', capture };
  }
  if (rest.startsWith('bind') && rest.length > 4) {
    return { eventName: rest.slice(4), mode: 'bind', capture };
  }
  if (rest.startsWith('catch:')) {
    return { eventName: rest.slice('catch:'.length), mode: 'catch', capture };
  }
  if (rest.startsWith('catch') && rest.length > 5) {
    return { eventName: rest.slice(5), mode: 'catch', capture };
  }
  return null;
}

function findOpeningTagEnd(source: string, start: number): number {
  let i = start;
  let quote: string | null = null;
  let braceDepth = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '{' && source[i + 1] === '{') {
      braceDepth++;
      i += 2;
      continue;
    }
    if (ch === '}' && source[i + 1] === '}' && braceDepth > 0) {
      braceDepth--;
      i += 2;
      continue;
    }
    if (ch === '>' && braceDepth === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * Brace- and quote-aware attribute scanner for opening tags that contain unquoted `attr={{ expr }}`
 * (valid in glass-easel WXML per https://developers.weixin.qq.com/miniprogram/dev/reference/wxml/data.html).
 */
function scanOpeningTagAttribs(source: string, el: Element): Record<string, string | undefined> {
  const needsRescan = Object.entries(el.attribs).some(
    ([k, v]) =>
      k.includes('{{') || k.includes('}}') || v === '{{' || (v?.startsWith('{{') ?? false),
  );
  if (!needsRescan || typeof el.startIndex !== 'number') {
    return el.attribs;
  }

  const tagEnd = findOpeningTagEnd(source, el.startIndex);
  if (tagEnd === -1) return el.attribs;

  let i = el.startIndex + 1 + el.name.length;
  const end = source[tagEnd - 1] === '/' ? tagEnd - 1 : tagEnd;
  const result: Record<string, string | undefined> = {};

  while (i < end) {
    while (i < end && /\s/.test(source[i]!)) i++;
    if (i >= end) break;

    const nameStart = i;
    while (i < end && !/[\s=/>]/.test(source[i]!)) i++;
    const name = source.slice(nameStart, i);
    if (!name) break;

    while (i < end && /\s/.test(source[i]!)) i++;
    if (source[i] !== '=') {
      result[name] = undefined;
      continue;
    }
    i++; // skip '='
    while (i < end && /\s/.test(source[i]!)) i++;

    const quote = source[i] === '"' || source[i] === "'" ? source[i]! : null;
    if (quote) {
      i++;
      const valStart = i;
      while (i < end && source[i] !== quote) {
        if (source[i] === '\\') i++;
        i++;
      }
      result[name] = source.slice(valStart, i);
      if (source[i] === quote) i++;
    } else if (source[i] === '{' && source[i + 1] === '{') {
      const valStart = i;
      i += 2;
      let innerQuote: string | null = null;
      let depth = 0;
      while (i < end) {
        const ch = source[i]!;
        if (innerQuote) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === innerQuote) innerQuote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          innerQuote = ch;
          i++;
          continue;
        }
        if (ch === '{') {
          depth++;
          i++;
          continue;
        }
        if (ch === '}') {
          if (depth === 0 && source[i + 1] === '}') {
            i += 2;
            break;
          }
          if (depth > 0) depth--;
          i++;
          continue;
        }
        i++;
      }
      result[name] = source.slice(valStart, i);
    } else {
      const valStart = i;
      while (i < end && !/[\s>]/.test(source[i]!)) i++;
      result[name] = source.slice(valStart, i);
    }
  }

  return result;
}

function parseAttributeValue(
  raw: string | undefined,
  attrSpan: SourceSpan,
  ctx: CompilationContext,
  wxsModules: ReadonlySet<string>,
): Value {
  if (raw === undefined) {
    // Boolean shorthand attribute like <button disabled />
    return { kind: 'literal', value: true };
  }
  const tokens = tokenizeInterpolation(raw, attrSpan, ctx);
  if (tokens.length === 0) {
    return { kind: 'literal', value: '' };
  }
  if (tokens.length === 1 && tokens[0]?.kind === 'expression') {
    const exprSpan: SourceSpan = {
      file: attrSpan.file,
      start: tokens[0].startOffset,
      end: tokens[0].endOffset,
    };
    const expr = parseWxmlExpression(tokens[0].value, exprSpan, ctx, wxsModules);
    if (expr) {
      return { kind: 'expression', value: expr };
    }
    return { kind: 'literal', value: '' };
  }
  if (tokens.every((tok) => tok.kind === 'literal')) {
    return { kind: 'literal', value: decodeWxmlEntities(raw) };
  }
  return {
    kind: 'interpolated',
    parts: buildSegments(raw, attrSpan, ctx, wxsModules, true),
  };
}

function hasAttr(el: Element, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(el.attribs, key);
}

function extractExprFromAttr(
  raw: string,
  span: SourceSpan,
  ctx: CompilationContext,
  wxsModules: ReadonlySet<string>,
): Expr | null {
  const tokens = tokenizeInterpolation(raw, span, ctx);
  if (tokens.length === 1 && tokens[0]?.kind === 'expression') {
    return parseWxmlExpression(
      tokens[0].value,
      { file: span.file, start: tokens[0].startOffset, end: tokens[0].endOffset },
      ctx,
      wxsModules,
    );
  }
  if (tokens.length === 1 && tokens[0]?.kind === 'literal') {
    return parseWxmlExpression(tokens[0].value, span, ctx, wxsModules);
  }
  ctx.addDiagnostic({
    code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
    severity: 'error',
    message: `Directive requires a single expression, got "${raw}"`,
    span,
    feature: 'template.directive',
    blocking: true,
  });
  return null;
}

function parseKeyIR(rawKey: string | undefined, span: SourceSpan, ctx: CompilationContext): KeyIR {
  if (rawKey === undefined || rawKey.trim() === '') {
    ctx.addDiagnostic({
      code: DiagnosticCodes.MISSING_FOR_KEY,
      severity: 'warning',
      message:
        'wx:for is missing wx:key; falling back to loop index which may cause state issues on reorder',
      span,
      suggestion: 'Add wx:key="id" or wx:key="*this"',
      feature: 'template.for',
      blocking: false,
    });
    return { kind: 'index' };
  }
  const trimmed = rawKey.trim();
  if (trimmed === '*this') return { kind: 'self' };
  if (trimmed === 'index') return { kind: 'index' };
  if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(trimmed)) {
    return { kind: 'property', name: trimmed };
  }
  ctx.addDiagnostic({
    code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
    severity: 'warning',
    message: `Unsupported wx:key expression "${trimmed}"; falling back to index`,
    span,
    feature: 'template.for',
    blocking: false,
  });
  return { kind: 'index' };
}

function collectWxsModuleNames(children: readonly ChildNode[]): Set<string> {
  const names = new Set<string>();
  const walk = (nodes: readonly ChildNode[]): void => {
    for (const node of nodes) {
      if (isElement(node)) {
        if (node.name === 'wxs' && node.attribs['module']) {
          names.add(node.attribs['module']);
        }
        walk(node.children);
      }
    }
  };
  walk(children);
  return names;
}

/**
 * Length-preserving pre-pass before `htmlparser2`:
 * 1. Masks `<`, `>`, `&` inside inline `<wxs>` bodies with spaces so JS comparisons like `a<b` do not break markup parsing.
 * 2. Masks whitespace/angle-brackets/quotes/slashes inside unquoted `attr={{ expr }}` attributes with `_`
 *    so `htmlparser2` keeps the opening tag intact while preserving 100% identical UTF-16 offsets into `source`.
 */
function maskWxmlForHtmlParser(source: string): string {
  let out = '';
  let i = 0;

  while (i < source.length) {
    if (source.startsWith('<!--', i)) {
      const endComment = source.indexOf('-->', i + 4);
      const next = endComment === -1 ? source.length : endComment + 3;
      out += source.slice(i, next);
      i = next;
      continue;
    }

    if (source.startsWith('<!', i)) {
      const endMeta = source.indexOf('>', i + 2);
      const next = endMeta === -1 ? source.length : endMeta + 1;
      out += source.slice(i, next);
      i = next;
      continue;
    }

    if (source[i] === '<' && /[a-zA-Z]/.test(source[i + 1] ?? '')) {
      const tagStart = i;
      let nameEnd = i + 1;
      while (nameEnd < source.length && /[a-zA-Z0-9_-]/.test(source[nameEnd]!)) {
        nameEnd++;
      }
      const tagName = source.slice(tagStart + 1, nameEnd);
      out += source.slice(tagStart, nameEnd);
      i = nameEnd;

      // Scan attributes inside opening tag up to brace/quote-aware '>'
      let closedSelf = false;
      while (i < source.length) {
        const wsStart = i;
        while (i < source.length && /\s/.test(source[i]!)) i++;
        if (i > wsStart) out += source.slice(wsStart, i);
        if (i >= source.length) break;

        if (source[i] === '/' && source[i + 1] === '>') {
          out += '/>';
          i += 2;
          closedSelf = true;
          break;
        }
        if (source[i] === '>') {
          out += '>';
          i += 1;
          break;
        }

        const attrNameStart = i;
        while (i < source.length && !/[\s=/>]/.test(source[i]!)) i++;
        out += source.slice(attrNameStart, i);

        const postNameWs = i;
        while (i < source.length && /\s/.test(source[i]!)) i++;
        if (i > postNameWs) out += source.slice(postNameWs, i);

        if (source[i] !== '=') continue;
        out += '=';
        i++;

        const postEqWs = i;
        while (i < source.length && /\s/.test(source[i]!)) i++;
        if (i > postEqWs) out += source.slice(postEqWs, i);
        if (i >= source.length) break;

        const q = source[i];
        if (q === '"' || q === "'") {
          const qStart = i;
          i++;
          while (i < source.length && source[i] !== q) {
            if (source[i] === '\\') i++;
            i++;
          }
          if (source[i] === q) i++;
          out += source.slice(qStart, i);
        } else if (q === '{' && source[i + 1] === '{') {
          const exprStart = i;
          i += 2;
          let innerQuote: string | null = null;
          let depth = 0;
          while (i < source.length) {
            const ch = source[i]!;
            if (innerQuote) {
              if (ch === '\\') {
                i += 2;
                continue;
              }
              if (ch === innerQuote) innerQuote = null;
              i++;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') {
              innerQuote = ch;
              i++;
              continue;
            }
            if (ch === '{') {
              depth++;
              i++;
              continue;
            }
            if (ch === '}') {
              if (depth === 0 && source[i + 1] === '}') {
                i += 2;
                break;
              }
              if (depth > 0) depth--;
              i++;
              continue;
            }
            i++;
          }
          const rawExpr = source.slice(exprStart, i);
          out += rawExpr.replace(/[\s<>/"'=]/g, '_');
        } else {
          const valStart = i;
          while (i < source.length && !/[\s>]/.test(source[i]!)) i++;
          out += source.slice(valStart, i);
        }
      }

      if (tagName === 'wxs' && !closedSelf) {
        const closeIdx = source.indexOf('</wxs', i);
        if (closeIdx !== -1) {
          out += source.slice(i, closeIdx).replace(/[<>&]/g, ' ');
          i = closeIdx;
        }
      }
      continue;
    }

    out += source[i]!;
    i++;
  }

  return out;
}

export function parseWxml(source: string, file: string, ctx: CompilationContext): ParsedWxmlResult {
  const maskedSource = maskWxmlForHtmlParser(source);
  const doc = parseDocument(maskedSource, {
    xmlMode: false,
    lowerCaseTags: false,
    lowerCaseAttributeNames: false,
    recognizeSelfClosing: true,
    withStartIndices: true,
    withEndIndices: true,
    decodeEntities: false,
  });

  const wxsModuleNames = collectWxsModuleNames(doc.children);
  const templates = new Map<string, UiNode[]>();
  const includes: string[] = [];
  const imports: string[] = [];
  const wxsNodes: Extract<UiNode, { kind: 'wxs' }>[] = [];

  function convertElementContent(el: Element, span: SourceSpan): UiNode {
    const tag = el.name;
    const attribs = scanOpeningTagAttribs(source, el);

    if (tag === 'wxs') {
      const moduleName = attribs['module'] ?? '';
      const src = attribs['src'];
      let inlineCode = el.children
        .filter(isText)
        .map((tNode) => tNode.data)
        .join('');
      if (
        src === undefined &&
        typeof el.startIndex === 'number' &&
        typeof el.endIndex === 'number'
      ) {
        const openEnd = findOpeningTagEnd(source, el.startIndex);
        const closeStart = source.lastIndexOf('</wxs', el.endIndex);
        if (openEnd !== -1 && closeStart > openEnd) {
          inlineCode = source.slice(openEnd + 1, closeStart);
        }
      }
      const wxsNode: Extract<UiNode, { kind: 'wxs' }> = {
        id: createNodeId(file, span.start, 'wxs'),
        span,
        kind: 'wxs',
        module: moduleName,
        ...(src !== undefined ? { src } : {}),
        ...(src === undefined ? { code: inlineCode } : {}),
      };
      wxsNodes.push(wxsNode);
      return wxsNode;
    }

    if (tag === 'include') {
      const src = el.attribs['src'] ?? '';
      if (src) includes.push(src);
      return {
        id: createNodeId(file, span.start, 'include'),
        span,
        kind: 'include',
        src,
      };
    }

    if (tag === 'import') {
      const src = el.attribs['src'] ?? '';
      if (src) imports.push(src);
      return {
        id: createNodeId(file, span.start, 'import'),
        span,
        kind: 'import',
        src,
      };
    }

    if (tag === 'template') {
      if (hasAttr(el, 'name')) {
        const name = el.attribs['name'] ?? '';
        const body = convertSiblings(el.children);
        templates.set(name, body);
        return {
          id: createNodeId(file, span.start, 'template-def'),
          span,
          kind: 'template-def',
          name,
          body,
        };
      }
      if (hasAttr(el, 'is')) {
        const name = el.attribs['is'] ?? '';
        if (name.includes('{{')) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
            severity: 'error',
            message: `Dynamic template "is=${name}" is not supported`,
            span,
            feature: 'template.dynamic-is',
            blocking: true,
          });
          return {
            id: createNodeId(file, span.start, 'unsupported'),
            span,
            kind: 'unsupported',
            feature: 'dynamic-template-is',
            children: [],
          };
        }
        const rawData = attribs['data'];
        const dataExpr =
          rawData !== undefined
            ? (parseTemplateDataExpression(rawData, span, ctx, wxsModuleNames) ?? undefined)
            : undefined;
        return {
          id: createNodeId(file, span.start, 'template-call'),
          span,
          kind: 'template-call',
          name,
          ...(dataExpr !== undefined ? { data: dataExpr } : {}),
        };
      }
    }

    if (tag === 'slot') {
      const slotName = el.attribs['name'] ?? null;
      return {
        id: createNodeId(file, span.start, 'slot'),
        span,
        kind: 'slot',
        name: slotName,
      };
    }

    const attrs: AttributeIR[] = [];
    const events: EventIR[] = [];
    const letBindings: { name: string; value: Expr }[] = [];

    for (const [attrName, attrVal] of Object.entries(attribs)) {
      if (
        attrName === 'wx:if' ||
        attrName === 'wx:elif' ||
        attrName === 'wx:else' ||
        attrName === 'wx:for' ||
        attrName === 'wx:for-items' ||
        attrName === 'wx:for-item' ||
        attrName === 'wx:for-index' ||
        attrName === 'wx:key'
      ) {
        continue;
      }

      if (attrName.startsWith('let:') && attrName.length > 4) {
        const varName = attrName.slice(4).trim();
        const expr = extractExprFromAttr(attrVal ?? '', span, ctx, wxsModuleNames);
        if (expr) {
          letBindings.push({ name: varName, value: expr });
        }
        continue;
      }

      const ev = parseEventName(attrName);
      if (ev) {
        const rawHandler = (attrVal ?? '').trim();
        if (ev.mode === 'catch' && (rawHandler === '' || rawHandler === 'true')) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_EVENT_PROPAGATION,
            severity: 'warning',
            message: `Empty "${attrName}" stop-propagation shorthand semantics differ in React Native; verify touch propagation`,
            span,
            feature: 'template.event.propagation',
            blocking: false,
          });
          events.push({
            name: ev.eventName,
            handler: '__noop__',
            mode: ev.mode,
            capture: ev.capture,
            span,
          });
          continue;
        }
        const handler = rawHandler;
        if (!handler || handler.includes('{{')) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
            severity: 'error',
            message: `Event handler "${attrName}" must be a static method name, got "${attrVal ?? ''}"`,
            span,
            feature: 'template.event',
            blocking: true,
          });
          continue;
        }
        if (ev.mode === 'catch' || ev.capture) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.UNSUPPORTED_EVENT_PROPAGATION,
            severity: 'warning',
            message: `Event modifier "${attrName}" semantics differ in React Native; verify touch propagation on target device`,
            span,
            suggestion:
              'Use Pressable hit-area structuring or explicit parent handler coordination',
            feature: 'template.event.propagation',
            blocking: false,
          });
        }
        events.push({
          name: ev.eventName,
          handler,
          mode: ev.mode,
          capture: ev.capture,
          span,
        });
        continue;
      }

      // Htmlparser2 stores empty-value boolean attrs as ""
      const normalizedVal =
        attrVal === '' && !source.slice(span.start, span.end).includes(`${attrName}=`)
          ? undefined
          : attrVal;
      attrs.push({
        name: attrName,
        value: parseAttributeValue(normalizedVal, span, ctx, wxsModuleNames),
        span,
      });
    }

    const children = convertSiblings(el.children);

    if (tag === 'block') {
      return {
        id: createNodeId(file, span.start, 'fragment'),
        span,
        kind: 'fragment',
        ...(letBindings.length > 0 ? { letBindings } : {}),
        children,
      };
    }

    return {
      id: createNodeId(file, span.start, 'element'),
      span,
      kind: 'element',
      tag,
      attrs,
      events,
      ...(letBindings.length > 0 ? { letBindings } : {}),
      children,
    };
  }

  function wrapWithForIf(el: Element, span: SourceSpan, innerNode: UiNode): UiNode {
    const attribs = scanOpeningTagAttribs(source, el);
    const forRaw = attribs['wx:for'] ?? attribs['wx:for-items'];
    const hasFor = forRaw !== undefined;
    const hasIf = Object.prototype.hasOwnProperty.call(attribs, 'wx:if');

    let current = innerNode;

    if (hasIf) {
      const ifRaw = attribs['wx:if'] ?? '';
      const test = extractExprFromAttr(ifRaw, span, ctx, wxsModuleNames);
      current = {
        id: createNodeId(file, span.start, 'if'),
        span,
        kind: 'if',
        branches: [{ test, body: [current] }],
      };
    }

    if (hasFor) {
      const sourceExpr = extractExprFromAttr(forRaw ?? '', span, ctx, wxsModuleNames);
      const item = (attribs['wx:for-item'] ?? 'item').trim() || 'item';
      const index = (attribs['wx:for-index'] ?? 'index').trim() || 'index';
      const key = parseKeyIR(attribs['wx:key'], span, ctx);
      if (sourceExpr) {
        current = {
          id: createNodeId(file, span.start, 'for'),
          span,
          kind: 'for',
          source: sourceExpr,
          item,
          index,
          key,
          body: [current],
        };
      }
    }

    return current;
  }

  function convertSiblings(rawNodes: readonly ChildNode[]): UiNode[] {
    const out: UiNode[] = [];
    let i = 0;

    while (i < rawNodes.length) {
      const node = rawNodes[i]!;
      const span = getNodeSpan(node, file);

      if (isComment(node)) {
        i++;
        continue;
      }

      if (isText(node)) {
        const rawText = node.data;
        if (!rawText.trim()) {
          // Pure structural whitespace between tags is ignored; preserve meaningful whitespace around expressions or words
          i++;
          continue;
        }
        // Collapse surrounding structural newlines/indentation but keep intentional inline spacing
        const trimmedLeading = rawText.replace(/^\s*\n\s*/, '');
        const trimmed = trimmedLeading.replace(/\s*\n\s*$/, '');
        if (!trimmed) {
          i++;
          continue;
        }
        const parts = buildSegments(trimmed, span, ctx, wxsModuleNames, true);
        if (parts.length > 0) {
          out.push({
            id: createNodeId(file, span.start, 'text'),
            span,
            kind: 'text',
            parts,
          });
        }
        i++;
        continue;
      }

      if (!isElement(node)) {
        i++;
        continue;
      }

      // Handle wx:if chain (when NOT combined with wx:for on the same element; same-node wx:for+wx:if cannot have sibling elif/else cleanly)
      const firstAttribs = scanOpeningTagAttribs(source, node);

      // Check orphan wx:elif / wx:else
      if (
        Object.prototype.hasOwnProperty.call(firstAttribs, 'wx:elif') ||
        Object.prototype.hasOwnProperty.call(firstAttribs, 'wx:else')
      ) {
        const orphanName = Object.prototype.hasOwnProperty.call(firstAttribs, 'wx:elif')
          ? 'wx:elif'
          : 'wx:else';
        ctx.addDiagnostic({
          code: DiagnosticCodes.ORPHAN_ELSE_BRANCH,
          severity: 'error',
          message: `Orphan "${orphanName}" without preceding "wx:if"`,
          span,
          feature: 'template.if',
          blocking: true,
        });
        i++;
        continue;
      }

      if (
        Object.prototype.hasOwnProperty.call(firstAttribs, 'wx:if') &&
        !Object.prototype.hasOwnProperty.call(firstAttribs, 'wx:for') &&
        !Object.prototype.hasOwnProperty.call(firstAttribs, 'wx:for-items')
      ) {
        const branches: { test: Expr | null; body: UiNode[] }[] = [];
        const firstTest = extractExprFromAttr(
          firstAttribs['wx:if'] ?? '',
          span,
          ctx,
          wxsModuleNames,
        );
        branches.push({
          test: firstTest,
          body: [convertElementContent(node, span)],
        });

        let j = i + 1;
        while (j < rawNodes.length) {
          const next = rawNodes[j]!;
          if (isComment(next) || (isText(next) && !next.data.trim())) {
            j++;
            continue;
          }
          if (!isElement(next)) break;
          const nextSpan = getNodeSpan(next, file);
          const nextAttribs = scanOpeningTagAttribs(source, next);
          const hasNextFor =
            Object.prototype.hasOwnProperty.call(nextAttribs, 'wx:for') ||
            Object.prototype.hasOwnProperty.call(nextAttribs, 'wx:for-items');
          if (Object.prototype.hasOwnProperty.call(nextAttribs, 'wx:elif')) {
            if (hasNextFor) {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
                severity: 'error',
                message: 'Combining wx:elif and wx:for on the same element is ambiguous',
                span: nextSpan,
                feature: 'template.directive',
                blocking: true,
              });
            }
            const test = extractExprFromAttr(
              nextAttribs['wx:elif'] ?? '',
              nextSpan,
              ctx,
              wxsModuleNames,
            );
            branches.push({
              test,
              body: [convertElementContent(next, nextSpan)],
            });
            j++;
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(nextAttribs, 'wx:else')) {
            if (hasNextFor) {
              ctx.addDiagnostic({
                code: DiagnosticCodes.UNSUPPORTED_TEMPLATE_SYNTAX,
                severity: 'error',
                message: 'Combining wx:else and wx:for on the same element is ambiguous',
                span: nextSpan,
                feature: 'template.directive',
                blocking: true,
              });
            }
            branches.push({
              test: null,
              body: [convertElementContent(next, nextSpan)],
            });
            j++;
            break;
          }
          break;
        }

        out.push({
          id: createNodeId(file, span.start, 'if'),
          span,
          kind: 'if',
          branches,
        });
        i = j;
        continue;
      }

      const contentNode = convertElementContent(node, span);
      out.push(wrapWithForIf(node, span, contentNode));
      i++;
    }

    return out;
  }

  const nodes = convertSiblings(doc.children);
  return { nodes, templates, includes, imports, wxsNodes };
}
