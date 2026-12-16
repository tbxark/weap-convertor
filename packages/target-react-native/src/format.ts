import * as prettier from 'prettier/standalone';
import * as estree from 'prettier/plugins/estree';
import * as typescript from 'prettier/plugins/typescript';

export async function formatTypeScript(code: string, filepath = 'file.tsx'): Promise<string> {
  try {
    return await prettier.format(code, {
      filepath,
      plugins: [estree, typescript],
      parser: 'typescript',
      semi: true,
      singleQuote: true,
      trailingComma: 'all',
      printWidth: 100,
      tabWidth: 2,
    });
  } catch {
    return code;
  }
}

export function formatJson(obj: unknown): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}
