import { parse } from '@babel/parser';
import generate from '@babel/generator';
import * as t from '@babel/types';
import type { FragmentImport, GeneratedFile, TargetFragment } from '@weapp-convertor/core';

const scriptFile = /\.[cm]?[jt]sx?$/;

function parseFile(file: GeneratedFile): t.File | undefined {
  if (typeof file.content !== 'string' || !scriptFile.test(file.path)) return undefined;
  try {
    return parse(file.content, {
      sourceType: 'module',
      plugins: /x$/.test(file.path) ? ['typescript', 'jsx'] : ['typescript'],
    });
  } catch {
    return undefined;
  }
}

export function listImports(file: GeneratedFile): string[] {
  const ast = parseFile(file);
  if (!ast) return [];
  const specs = new Set<string>();
  t.traverseFast(ast, (node) => {
    if (
      t.isImportDeclaration(node) ||
      t.isExportNamedDeclaration(node) ||
      t.isExportAllDeclaration(node) ||
      t.isImportExpression(node)
    ) {
      if (t.isStringLiteral(node.source)) specs.add(node.source.value);
    } else if (
      t.isCallExpression(node) &&
      t.isIdentifier(node.callee, { name: 'require' }) &&
      t.isStringLiteral(node.arguments[0])
    ) {
      specs.add(node.arguments[0].value);
    }
  });
  return [...specs];
}

function code(node: t.Node): string {
  return generate(node).code;
}

function referenced(text: string, name: string): boolean {
  return new RegExp('(^|[^\\w$.])' + name.replace(/\$/g, '\\$') + '(?![\\w$])').test(text);
}

function collectImports(ast: t.File, used: string): FragmentImport[] {
  const result: FragmentImport[] = [];
  for (const statement of ast.program.body) {
    if (!t.isImportDeclaration(statement)) continue;
    const entry: FragmentImport = { from: statement.source.value, names: [] };
    if (statement.importKind === 'type') entry.typeOnly = true;
    for (const spec of statement.specifiers) {
      if (!referenced(used, spec.local.name)) continue;
      if (t.isImportDefaultSpecifier(spec)) entry.default = spec.local.name;
      else if (t.isImportNamespaceSpecifier(spec)) entry.namespace = spec.local.name;
      else {
        const imported = t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
        entry.names.push(
          imported === spec.local.name ? imported : imported + ' as ' + spec.local.name,
        );
      }
    }
    if (entry.default || entry.namespace || entry.names.length) result.push(entry);
  }
  return result;
}

function viewFragment(ast: t.File): TargetFragment | undefined {
  for (const statement of ast.program.body) {
    const fn = t.isExportNamedDeclaration(statement) ? statement.declaration : undefined;
    if (!t.isFunctionDeclaration(fn) || !fn.id?.name.endsWith('View')) continue;
    const body = fn.body.body;
    const ret = body.at(-1);
    if (!t.isReturnStatement(ret) || !ret.argument) return undefined;
    const params = new Set<string>();
    for (const param of fn.params) {
      if (t.isObjectPattern(param)) {
        for (const prop of param.properties)
          if (t.isObjectProperty(prop) && t.isIdentifier(prop.value)) params.add(prop.value.name);
      } else if (t.isIdentifier(param)) params.add(param.name);
    }
    const helpers = body.slice(0, -1).map(code);
    const bindings = new Set<string>();
    const free = new Set<string>();
    const visit = (node: t.Node) =>
      t.traverseFast(node, (child) => {
        if (
          t.isMemberExpression(child) &&
          t.isIdentifier(child.object) &&
          params.has(child.object.name)
        ) {
          free.add(child.object.name);
          if (!child.computed && t.isIdentifier(child.property))
            bindings.add(child.object.name + '.' + child.property.name);
          else bindings.add(child.object.name);
        } else if (t.isIdentifier(child) && params.has(child.name)) free.add(child.name);
      });
    visit(ret.argument);
    for (const statement of body.slice(0, -1)) visit(statement);
    const content = code(ret.argument);
    return {
      syntax: 'jsx',
      insertion: 'jsx-element',
      content,
      imports: collectImports(ast, [content, ...helpers].join('\n')),
      bindings: [...bindings].sort(),
      freeVariables: [...free].sort(),
      ...(helpers.length ? { helpers } : {}),
    };
  }
  return undefined;
}

function styleFragment(ast: t.File): TargetFragment | undefined {
  let object: t.Node | undefined;
  const helpers: string[] = [];
  t.traverseFast(ast, (node) => {
    if (
      !object &&
      t.isCallExpression(node) &&
      t.isMemberExpression(node.callee) &&
      t.isIdentifier(node.callee.object, { name: 'StyleSheet' }) &&
      t.isIdentifier(node.callee.property, { name: 'create' }) &&
      node.arguments[0]
    )
      object = node.arguments[0];
    if (
      t.isVariableDeclaration(node) &&
      node.declarations.some((d) => t.isIdentifier(d.id, { name: 'rpx' }))
    )
      helpers.push(code(node));
  });
  if (!object) return undefined;
  const content = code(object);
  return {
    syntax: 'ts',
    insertion: 'style-object',
    content,
    imports: [],
    bindings: [],
    freeVariables: ['width', 'height', 'rpx'].filter(
      (name) => referenced(content, name) && !(name === 'rpx' && helpers.length),
    ),
    ...(helpers.length ? { helpers } : {}),
  };
}

function moduleFragment(ast: t.File): TargetFragment {
  const body = ast.program.body.filter((s) => !t.isImportDeclaration(s));
  const exports: string[] = [];
  for (const statement of body) {
    if (t.isExportDefaultDeclaration(statement)) exports.push('default');
    else if (t.isExportNamedDeclaration(statement)) {
      const decl = statement.declaration;
      if (decl && 'id' in decl && t.isIdentifier(decl.id)) exports.push(decl.id.name);
      else if (t.isVariableDeclaration(decl))
        for (const d of decl.declarations) if (t.isIdentifier(d.id)) exports.push(d.id.name);
      for (const spec of statement.specifiers)
        if (t.isExportSpecifier(spec))
          exports.push(t.isIdentifier(spec.exported) ? spec.exported.name : spec.exported.value);
    }
  }
  const content = body.map(code).join('\n');
  return {
    syntax: 'ts',
    insertion: 'module',
    content,
    imports: collectImports(ast, content),
    bindings: [],
    freeVariables: [],
    exports,
  };
}

export function createFragment(file: GeneratedFile): TargetFragment | undefined {
  if (typeof file.content !== 'string') return undefined;
  if (file.path.endsWith('.json'))
    return {
      syntax: 'json',
      insertion: 'config',
      content: file.content,
      imports: [],
      bindings: [],
      freeVariables: [],
    };
  const ast = parseFile(file);
  if (!ast) return undefined;
  if (/View\.tsx$/.test(file.path)) return viewFragment(ast);
  if (/(?:^|\/)styles(?:\.ts$|\/)|globalStyles\.ts$/.test(file.path))
    return styleFragment(ast) ?? moduleFragment(ast);
  return moduleFragment(ast);
}
