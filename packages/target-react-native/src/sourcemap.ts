import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import type { SourceSpan } from '@weapp-convertor/core';

type TraverseFn = typeof _traverse;
const traverse: TraverseFn =
  typeof _traverse === 'function'
    ? _traverse
    : (_traverse as unknown as { default: TraverseFn }).default;

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) + 1 : value << 1;
  let encoded = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    encoded += BASE64_CHARS[digit]!;
  } while (vlq > 0);
  return encoded;
}

export function computeLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  return offsets;
}

export function offsetToLineCol(
  lineOffsets: readonly number[],
  offset: number,
): { line: number; col: number } {
  if (lineOffsets.length === 0) return { line: 0, col: Math.max(0, offset) };
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = lineOffsets[mid]!;
    if (start <= offset) {
      if (mid === lineOffsets.length - 1 || lineOffsets[mid + 1]! > offset) {
        return { line: mid, col: Math.max(0, offset - start) };
      }
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { line: 0, col: Math.max(0, offset) };
}

export interface SourceMappingPoint {
  genLine: number; // 0-based
  genCol: number; // 0-based
  srcLine: number; // 0-based
  srcCol: number; // 0-based
}

export function encodeV3SourceMap(opts: {
  file: string;
  source: string;
  mappings: readonly SourceMappingPoint[];
}): string {
  const sorted = [...opts.mappings].sort((a, b) =>
    a.genLine !== b.genLine ? a.genLine - b.genLine : a.genCol - b.genCol,
  );

  const lines: string[] = [];
  let prevSrcLine = 0;
  let prevSrcCol = 0;
  let currentLine = 0;
  let prevGenCol = 0;
  let segs: string[] = [];

  for (const pt of sorted) {
    if (pt.genLine < 0 || pt.genCol < 0 || pt.srcLine < 0 || pt.srcCol < 0) continue;
    while (currentLine < pt.genLine) {
      lines.push(segs.join(','));
      segs = [];
      prevGenCol = 0;
      currentLine++;
    }
    const seg =
      encodeVlq(pt.genCol - prevGenCol) +
      encodeVlq(0) + // source index 0
      encodeVlq(pt.srcLine - prevSrcLine) +
      encodeVlq(pt.srcCol - prevSrcCol);
    segs.push(seg);
    prevGenCol = pt.genCol;
    prevSrcLine = pt.srcLine;
    prevSrcCol = pt.srcCol;
  }
  lines.push(segs.join(','));

  return `${JSON.stringify(
    {
      version: 3,
      file: opts.file,
      sources: [opts.source],
      names: [],
      mappings: lines.join(';'),
    },
    null,
    2,
  )}\n`;
}

function collectPreOrderJsxSpans(
  program: t.Program,
  spanMap: WeakMap<t.Node, SourceSpan>,
): Array<SourceSpan | null> {
  const spans: Array<SourceSpan | null> = [];
  const file = t.file(program);
  traverse(file, {
    JSXElement(p) {
      spans.push(spanMap.get(p.node) ?? null);
    },
    JSXExpressionContainer(p) {
      spans.push(spanMap.get(p.node) ?? null);
    },
  });
  return spans;
}

export function buildFormattedViewSourceMap(opts: {
  rawProgram: t.Program;
  formattedCode: string;
  generatedFile: string;
  wxmlSource: string;
  lineOffsets: readonly number[];
  spanMap: WeakMap<t.Node, SourceSpan>;
}): string {
  const rawSpans = collectPreOrderJsxSpans(opts.rawProgram, opts.spanMap);
  const formattedAst = parse(opts.formattedCode, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
  });

  const points: SourceMappingPoint[] = [];
  let idx = 0;
  traverse(formattedAst, {
    JSXElement(p) {
      const span = rawSpans[idx++];
      if (span && p.node.loc) {
        const srcPos = offsetToLineCol(opts.lineOffsets, span.start);
        points.push({
          genLine: p.node.loc.start.line - 1,
          genCol: p.node.loc.start.column,
          srcLine: srcPos.line,
          srcCol: srcPos.col,
        });
      }
    },
    JSXExpressionContainer(p) {
      const span = rawSpans[idx++];
      if (span && p.node.loc) {
        const srcPos = offsetToLineCol(opts.lineOffsets, span.start);
        points.push({
          genLine: p.node.loc.start.line - 1,
          genCol: p.node.loc.start.column,
          srcLine: srcPos.line,
          srcCol: srcPos.col,
        });
      }
    },
  });

  return encodeV3SourceMap({
    file: opts.generatedFile,
    source: opts.wxmlSource,
    mappings: points,
  });
}
