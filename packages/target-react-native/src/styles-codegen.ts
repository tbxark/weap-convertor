import {
  type CompileOptions,
  type StyleDeclarationIR,
  type StyleRuleIR,
  type StyleValueIR,
} from '@weapp-convertor/core';
import { formatTypeScript } from './format.js';

export interface StyleBucketInput {
  styleKey: string;
  selectors: string[];
  declarations: Record<string, StyleDeclarationIR>;
  hasRpx: boolean;
}

function renderStyleValue(val: StyleValueIR, options: CompileOptions): string | null {
  switch (val.kind) {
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
      return val.raw;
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
  if (usesRpx) {
    lines.push(`export function createStyles(width: number) {`);
    lines.push(`  const rpx = (value: number) => (value * width) / ${options.designWidth};`);
  } else {
    lines.push(`export function createStyles(_width?: number) {`);
  }
  lines.push(`  return StyleSheet.create({`);

  for (const bucket of allBuckets) {
    const entries: string[] = [];
    for (const [prop, decl] of Object.entries(bucket.declarations)) {
      const rendered = renderStyleValue(decl.value, options);
      if (rendered !== null) {
        entries.push(`${prop}: ${rendered}`);
      }
    }
    if (entries.length > 0) {
      lines.push(`    ${bucket.styleKey}: { ${entries.join(', ')} },`);
    }
  }

  lines.push('  });');
  lines.push('}');
  lines.push('');
  lines.push('export type Styles = ReturnType<typeof createStyles>;');
  lines.push('');

  return formatTypeScript(lines.join('\n'), 'styles.ts');
}
