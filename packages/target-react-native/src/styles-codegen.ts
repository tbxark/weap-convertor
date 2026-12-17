import {
  type CompileOptions,
  type StyleDeclarationIR,
  type StyleRuleIR,
  type StyleValueIR,
  type Value,
} from '@weapp-convertor/core';
import { formatTypeScript } from './format.js';

export interface StyleBucketInput {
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

function renderJsonStyleValue(value: unknown, options: CompileOptions): string {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    '__weappRpx' in value &&
    typeof (value as { __weappRpx?: unknown }).__weappRpx === 'number'
  ) {
    const rawRpx = (value as { __weappRpx: number }).__weappRpx;
    if (options.rpxMode === 'fixed') {
      const fixed = options.fixedWidth ?? options.designWidth;
      return String(Number(((rawRpx * fixed) / options.designWidth).toFixed(2)));
    }
    return `rpx(${rawRpx})`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => renderJsonStyleValue(item, options)).join(', ')}]`;
  }
  if (value && typeof value === 'object') {
    const props = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${JSON.stringify(k)}: ${renderJsonStyleValue(v, options)}`,
    );
    return `{ ${props.join(', ')} }`;
  }
  return JSON.stringify(value);
}

function renderStyleValue(val: StyleValueIR, options: CompileOptions, prop?: string): string | null {
  switch (val.kind) {
    case 'motion':
      return null;
    case 'length': {
      const rpxWidth =
        options.rpxMode === 'fixed' ? String(options.fixedWidth ?? options.designWidth) : 'width';
      const term = (coef: number | undefined, expr: string) => {
        if (!coef) return '';
        return coef === 1 ? expr : `${coef} * ${expr}`;
      };
      return (
        [
          val.px && String(val.px),
          val.rpx && `${val.rpx} * ${rpxWidth} / ${options.designWidth}`,
          val.vw && `${val.vw} * width / 100`,
          val.vh && `${val.vh} * height / 100`,
          term(val.safeTop, 'insets.top'),
          term(val.safeBottom, 'insets.bottom'),
          term(val.safeLeft, 'insets.left'),
          term(val.safeRight, 'insets.right'),
        ]
          .filter(Boolean)
          .join(' + ') || '0'
      );
    }
    case 'number':
      if (val.unit === 'rpx') {
        if (options.rpxMode === 'fixed') {
          const fixed = options.fixedWidth ?? options.designWidth;
          const computed = Number(((val.value * fixed) / options.designWidth).toFixed(2));
          return String(computed);
        }
        return `rpx(${val.value})`;
      }
      return String(val.value);
    case 'percent':
      return JSON.stringify(`${val.value}%`);
    case 'string':
      return JSON.stringify(val.value);
    case 'unsupported':
      try {
        const parsed = JSON.parse(val.raw) as unknown;
        const expr = renderJsonStyleValue(parsed, options);
        return prop === 'transform' && Array.isArray(parsed) && parsed.length > 1
          ? `${expr} as const`
          : expr;
      } catch {
        return null;
      }
    case 'expression':
      return null;
  }
}

export async function generateStylesFile(
  buckets: ReadonlyMap<string, StyleBucketInput>,
  pageStyleBucket: StyleBucketInput | undefined,
  _allRules: readonly StyleRuleIR[],
  options: CompileOptions,
  hostStyleBucket?: StyleBucketInput,
): Promise<string> {
  const allBuckets: StyleBucketInput[] = [
    ...(pageStyleBucket ? [pageStyleBucket] : []),
    ...(hostStyleBucket ? [hostStyleBucket] : []),
    ...buckets.values(),
  ];

  const usesRpx = options.rpxMode !== 'fixed' && allBuckets.some((b) => b.hasRpx);

  const lines: string[] = ["import { StyleSheet } from 'react-native';", ''];
  const usesLengths = allBuckets.some((b) =>
    Object.values(b.declarations).some((d) => d.value.kind === 'length'),
  );
  const usesSafeArea = allBuckets.some((b) =>
    Object.values(b.declarations).some(
      (d) =>
        d.value.kind === 'length' &&
        Boolean(d.value.safeTop || d.value.safeBottom || d.value.safeLeft || d.value.safeRight),
    ),
  );
  const hasLineHeightMultiplier = allBuckets.some((b) => {
    const value = b.declarations.lineHeight?.value;
    return value?.kind === 'number' && value.unit === 'unitless';
  });
  if (usesSafeArea) {
    lines.push(
      `export function createStyles(width: number, height = width, insets = { top: 0, bottom: 0, left: 0, right: 0 }) {`,
    );
    if (usesRpx)
      lines.push(`  const rpx = (value: number) => (value * width) / ${options.designWidth};`);
  } else if (usesRpx || usesLengths || hasLineHeightMultiplier) {
    lines.push(`export function createStyles(width: number, height = width) {`);
    if (usesRpx)
      lines.push(`  const rpx = (value: number) => (value * width) / ${options.designWidth};`);
  } else {
    lines.push(`export function createStyles(_width?: number, _height?:number) {`);
  }
  lines.push(`  return StyleSheet.create({`);

  for (const bucket of allBuckets) {
    const entries: string[] = [];
    for (const [prop, decl] of Object.entries(bucket.declarations)) {
      if (prop.startsWith('__')) {
        continue;
      }
      if (prop === 'lineHeight' && decl.value.kind === 'string' && decl.value.value === 'normal') {
        continue;
      }
      let rendered: string | null;
      if (prop === 'lineHeight' && decl.value.kind === 'number' && decl.value.unit === 'unitless') {
        const multiplier = decl.value.value;
        const fontSize = bucket.declarations.fontSize;
        let base = fontSize ? renderStyleValue(fontSize.value, options) : null;
        if (
          base === null ||
          base === undefined ||
          base.startsWith('"') ||
          base.startsWith("'")
        ) {
          base =
            options.rpxMode === 'fixed'
              ? String((32 * (options.fixedWidth ?? options.designWidth)) / options.designWidth)
              : `(32 * width) / ${options.designWidth}`;
        }
        rendered = multiplier === 1 ? base : `(${base}) * ${multiplier}`;
      } else {
        rendered = renderStyleValue(decl.value, options, prop);
      }
      if (rendered !== null) {
        entries.push(`${prop}: ${rendered}`);
      }
    }
    const display = bucket.declarations.display?.value;
    if (
      !bucket.condition &&
      display?.kind === 'string' &&
      display.value === 'flex' &&
      !bucket.declarations.flexDirection
    )
      entries.push("flexDirection:'row'");
    lines.push(`    ${bucket.styleKey}: { ${entries.join(', ')} },`);
  }

  lines.push('  });');
  lines.push('}');
  lines.push('');
  lines.push('export type Styles = ReturnType<typeof createStyles>;');
  lines.push('');

  return formatTypeScript(lines.join('\n'), 'styles.ts');
}
