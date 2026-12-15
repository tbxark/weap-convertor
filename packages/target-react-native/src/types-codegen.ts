import type { ComponentIR } from '@weapp-convertor/core';
import { sanitizeIdentifier, toPascalCase } from '@weapp-convertor/core';
import { formatTypeScript } from './format.js';

export function toExternalClassPropName(raw: string): string {
  const camel = raw.replace(/-([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase());
  return sanitizeIdentifier(camel, 'extClass');
}

export async function generateTypesFile(
  component: ComponentIR,
  hasSlots: boolean,
  hasDynamicLayoutProp: boolean,
  runtimeRelDir = '../../runtime',
): Promise<string> {
  const pascal = toPascalCase(component.name);
  const propsEntries: string[] = [];
  const dataEntries: string[] = [];
  const usesWxmlEvent = component.contract.handlers.some((h) => h.signature.includes('WxmlEvent'));
  const externalClasses = component.config.externalClasses;
  const externalStyleFields = externalClasses.map(
    (cls) => `${toExternalClassPropName(cls)}?: StyleProp<ViewStyle | TextStyle>;`,
  );

  for (const prop of component.contract.props) {
    propsEntries.push(`  ${prop.name}${prop.required ? '' : '?'}: ${prop.type};`);
    dataEntries.push(`  ${prop.name}: ${prop.type};`);
  }

  for (const ev of component.contract.events) {
    const evPascal = toPascalCase(ev.name);
    propsEntries.push(`  on${evPascal}?: (detail: ${ev.detailType}) => void;`);
  }

  for (const ext of externalClasses) {
    propsEntries.push(`  ${toExternalClassPropName(ext)}?: StyleProp<ViewStyle | TextStyle>;`);
  }

  if (hasSlots) {
    propsEntries.push(`  children?: ReactNode;`);
    const namedSlots = component.contract.slots.filter((s) => s !== 'default');
    if (namedSlots.length > 0) {
      const slotFields = namedSlots.map((s) => `${s}?: ReactNode`).join('; ');
      propsEntries.push(`  slots?: { ${slotFields} };`);
    }
  }

  if (hasDynamicLayoutProp) {
    propsEntries.push(`  layoutWidth?: number;`);
  }

  for (const field of component.contract.dataFields) {
    // Avoid duplicating props already listed in dataEntries
    if (component.contract.props.some((p) => p.name === field.name)) continue;
    dataEntries.push(`  ${field.name}${field.required ? '' : '?'}: ${field.type};`);
  }

  const handlerEntries: string[] = component.contract.handlers.map(
    (h) => `  ${h.name}: ${h.signature};`,
  );

  const lines: string[] = [];
  if (hasSlots) {
    lines.push("import type { ReactNode } from 'react';");
  }
  if (externalClasses.length > 0) {
    lines.push("import type { StyleProp, TextStyle, ViewStyle } from 'react-native';");
  }
  if (usesWxmlEvent) {
    lines.push(`import type { WxmlEvent } from '${runtimeRelDir}/wxml';`);
  }
  lines.push("import type { Styles } from './styles';");
  lines.push('');
  lines.push(`export interface ${pascal}Props {`);
  if (propsEntries.length > 0) {
    lines.push(...propsEntries);
  }
  lines.push('}');
  lines.push('');
  lines.push(`export interface ${pascal}ViewProps {`);
  lines.push('  data: {');
  if (dataEntries.length > 0) {
    lines.push(...dataEntries);
  }
  lines.push('  };');
  lines.push('  handlers: {');
  if (handlerEntries.length > 0) {
    lines.push(...handlerEntries);
  }
  lines.push('  };');
  lines.push('  styles: Styles;');
  if (externalClasses.length > 0) {
    lines.push(`  externalStyles?: { ${externalStyleFields.join(' ')} };`);
  }
  if (hasSlots) {
    lines.push('  children?: ReactNode;');
    const namedSlots = component.contract.slots.filter((s) => s !== 'default');
    if (namedSlots.length > 0) {
      const slotFields = namedSlots.map((s) => `${s}?: ReactNode`).join('; ');
      lines.push(`  slots?: { ${slotFields} };`);
    }
  }
  lines.push('}');
  lines.push('');

  return formatTypeScript(lines.join('\n'), 'types.ts');
}
