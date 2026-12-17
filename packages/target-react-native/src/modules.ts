import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import generate from '@babel/generator';
import * as t from '@babel/types';
import {
  toPascalCase,
  annotateParameter,
  applyResolveAlias,
  dirnamePosix,
  hasPathTraversal,
  relativePosix,
  type TargetEmitProjectContext,
  type GeneratedFile,
  type TargetApiCapability,
} from '@weapp-convertor/core';
import type { RuntimeTemplateId } from '@weapp-convertor/runtime';
import { BUILTIN_API_RULES } from './registry.js';
import { formatTypeScript } from './format.js';

function relative(from: string, to: string) {
  const result = relativePosix(dirnamePosix(from), to.replace(/\.tsx?$/, ''));
  return result.startsWith('.') ? result : './' + result;
}
const storePath = 'src/generated/app/appStore.ts';
const modulePath = (file: string) => 'src/generated/modules/' + file.replace(/\.[jt]s$/, '.ts');

function unwrapNode(node: t.Node): t.Node {
  let current = node;
  while (
    t.isTSAsExpression(current) ||
    t.isTSTypeAssertion(current) ||
    t.isTSNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isWxIdentifier(node: t.Node | undefined): node is t.Identifier {
  return Boolean(node && t.isIdentifier(node, { name: 'wx' }));
}

export async function emitModules(
  { project, ctx, apiRules, units, moduleEntries = [] }: TargetEmitProjectContext,
  files: GeneratedFile[],
  templates: Set<RuntimeTemplateId>,
  caps: Map<string, TargetApiCapability>,
  outputs: Record<string, string[]>,
  deps: Record<string, string>,
) {
  const visiting = new Set<string>(),
    done = new Set<string>();
  const versions: Record<string, string> = Object.create(null);
  for (const path of new Set(['package.json', ctx.resolvePath('app.json', '/package.json')])) {
    if (!(await ctx.fs.exists(path))) continue;
    try {
      const pkg = JSON.parse(await ctx.fs.readText(path));
      Object.assign(versions, pkg.dependencies);
    } catch {
      ctx.addDiagnostic({
        code: 'MP5004',
        severity: 'error',
        blocking: true,
        feature: 'config.npm',
        message: 'Invalid ' + path,
      });
    }
  }
  function issue(
    file: string,
    message: string,
    blocking = true,
    feature = 'script.module',
    node?: t.Node,
  ) {
    ctx.addDiagnostic({
      code: blocking ? 'MP5001' : 'MP2011',
      severity: blocking ? 'error' : 'warning',
      blocking,
      feature,
      message,
      span: { file, start: node?.start ?? 0, end: node?.end ?? 0 },
    });
  }
  async function resolve(file: string, target: string, spec: string): Promise<string | undefined> {
    if (
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      applyResolveAlias(spec, ctx.aliases).matched
    ) {
      const base = ctx.resolvePath(file, spec, true);
      if (hasPathTraversal(base)) {
        ctx.addDiagnostic({
          code: 'MP7001',
          severity: 'error',
          blocking: true,
          message: 'Invalid module path ' + base,
        });
        return;
      }
      for (const path of /\.[jt]s$/.test(base)
        ? [base]
        : [base + '.ts', base + '.js', base + '/index.ts', base + '/index.js', base + '.json']) {
        if (!(await ctx.fs.exists(path))) continue;
        if (visiting.has(path)) issue(file, 'Circular module import ' + path, false);
        else if (!done.has(path)) {
          visiting.add(path);
          const content = await ctx.fs.readText(path);
          let ast: t.File;
          try {
            ast = parse(
              path.endsWith('.json')
                ? 'export default ' + JSON.stringify(JSON.parse(content))
                : content,
              { sourceType: 'unambiguous', plugins: ['typescript'] },
            );
          } catch {
            issue(path, 'Cannot parse module ' + path);
            visiting.delete(path);
            return;
          }
          const dest = modulePath(path) + (path.endsWith('.json') ? '.ts' : '');
          const code = await transform(ast, path, dest);
          files.push({ path: dest, kind: 'code', content: await formatTypeScript(code, dest) });
          outputs[path] = [dest];
          visiting.delete(path);
          done.add(path);
        }
        return relative(target, modulePath(path) + (path.endsWith('.json') ? '.ts' : ''));
      }
      issue(file, 'Unresolved module ' + spec);
      return;
    }
    const pkg = spec
      .split('/')
      .slice(0, spec.startsWith('@') ? 2 : 1)
      .join('/');
    const rule = ctx.dependencyRules.get(pkg);
    if (rule) {
      deps[rule.target] = rule.version;
      ctx.addDiagnostic({
        code: 'MP2012',
        severity: 'info',
        blocking: false,
        feature: 'npm.replace',
        message: pkg + ' → ' + rule.target,
        span: { file, start: 0, end: 0 },
      });
      return rule.transformImport?.(spec) ?? rule.target + spec.slice(pkg.length);
    }
    if (
      /^(node:|fs$|child_process$|net$|jquery$|@vant\/weapp|weui-miniprogram|mobx-miniprogram|.*miniprogram.*)/.test(
        pkg,
      )
    ) {
      issue(file, 'Replace platform-specific dependency ' + spec, true, 'npm.manual');
      return;
    }
    if (!['react', 'react-native'].includes(pkg)) {
      const version = versions[pkg];
      if (!version || typeof version !== 'string' || /^(?:file|link|workspace):/.test(version)) {
        issue(file, 'Supply a registry version for ' + pkg, true, 'npm.version');
        return;
      }
      deps[pkg] = version;
      if (!['dayjs', 'lodash', 'decimal.js', 'date-fns', 'uuid'].includes(pkg))
        issue(file, 'Check native compatibility of ' + pkg, false, 'npm.review');
    }
    return spec;
  }
  async function transform(ast: t.File, file: string, target: string, hook?: string) {
    let generated: t.Statement[] = [];
    if (hook) {
      try {
        generated = parse(hook, { sourceType: 'module', plugins: ['typescript'] }).program.body;
      } catch (err) {
        issue(
          file,
          `Generated hook failed to parse: ${err instanceof Error ? err.message : String(err)}`,
          true,
          'script.hook',
        );
      }
    }
    const generatedNodes = new Set<t.Node>(generated);
    ast.program.body.push(...generated);
    const refs = new Map<string, string | undefined>(),
      requires = new Set<string>();
    const imports = new Map<string, Set<string>>();
    function use(path: string, name: string) {
      const set = imports.get(path) ?? new Set<string>();
      set.add(name);
      imports.set(path, set);
      return t.identifier(name);
    }
    const unsupported = (name: string) => {
      templates.add('adapters/unsupported');
      return t.callExpression(
        use(
          relative(target, 'src/generated/runtime/adapters/unsupported'),
          'unsupportedCapability',
        ),
        [t.stringLiteral(name)],
      );
    };
    traverse(ast, {
      MemberExpression(p) {
        const wxUserDataPath =
          t.matchesPattern(p.node, 'wx.env.USER_DATA_PATH') ||
          (t.isMemberExpression(p.node.object) &&
            !p.node.computed &&
            t.isIdentifier(p.node.property, { name: 'USER_DATA_PATH' }) &&
            !p.node.object.computed &&
            t.isIdentifier(p.node.object.property, { name: 'env' }) &&
            isWxIdentifier(unwrapNode(p.node.object.object)));
        if (wxUserDataPath && !p.scope.getBinding('wx')) {
          const rule = apiRules.get('wx.env.USER_DATA_PATH');
          if (rule?.support === 'adapter') {
            templates.add('adapters/transfer');
            caps.set(rule.name, { ...rule, count: 1 });
            p.replaceWith(
              use(relative(target, 'src/generated/runtime/adapters/transfer'), 'USER_DATA_PATH'),
            );
          } else {
            issue(file, 'Filesystem disabled');
            p.replaceWith(unsupported('filesystem'));
          }
          return;
        }
        if (
          isWxIdentifier(unwrapNode(p.node.object)) &&
          !p.scope.getBinding('wx') &&
          !p.node.computed &&
          t.isIdentifier(p.node.property, { name: 'env' })
        ) {
          const rule = apiRules.get('wx.env.USER_DATA_PATH');
          if (rule?.support === 'adapter') {
            templates.add('adapters/transfer');
            caps.set(rule.name, { ...rule, count: (caps.get(rule.name)?.count ?? 0) + 1 });
            p.replaceWith(
              use(relative(target, 'src/generated/runtime/adapters/transfer'), 'USER_DATA_PATH'),
            );
          } else {
            p.replaceWith(t.objectExpression([]));
          }
          return;
        }
        if (
          !p.node.computed &&
          t.isIdentifier(p.node.property) &&
          isWxIdentifier(unwrapNode(p.node.object)) &&
          !p.scope.getBinding('wx') &&
          !(p.parentPath.isAssignmentExpression() && p.parentPath.node.left === p.node)
        ) {
          const name = 'wx.' + p.node.property.name;
          const rule = apiRules.get(name) ?? BUILTIN_API_RULES[name];
          if (
            rule &&
            (rule.support === 'adapter' || rule.support === 'manual') &&
            rule.helperCall
          ) {
            if (rule.adapterTemplate) templates.add(rule.adapterTemplate as RuntimeTemplateId);
            const importFrom =
              rule.importFrom ??
              (rule.adapterTemplate
                ? relative(target, 'src/generated/runtime/' + rule.adapterTemplate)
                : `../../custom/adapters/manual${toPascalCase(name.slice(3))}`);
            const helper = rule.helperCall;
            if (rule.support === 'manual') {
              issue(file, 'Migrate ' + name, true, 'api.' + name, p.node);
            }
            caps.set(name, { ...rule, count: (caps.get(name)?.count ?? 0) + 1 });
            p.replaceWith(use(importFrom, helper));
            return;
          }
        }
      },
      UnaryExpression(p) {
        if (p.node.operator !== 'typeof') return;
        const arg = unwrapNode(p.node.argument);
        const stringAsString = (value: string) =>
          t.tsAsExpression(t.stringLiteral(value), t.tsStringKeyword());
        if (t.isIdentifier(arg, { name: 'wx' }) && !p.scope.getBinding('wx')) {
          p.replaceWith(stringAsString('object'));
          return;
        }
        if (
          t.isIdentifier(arg, { name: 'getCurrentPages' }) &&
          !p.scope.getBinding('getCurrentPages')
        ) {
          p.replaceWith(stringAsString('function'));
          return;
        }
        if (t.isMemberExpression(arg) && !p.scope.getBinding('wx')) {
          const obj = unwrapNode(arg.object);
          if (
            t.isIdentifier(obj, { name: 'wx' }) &&
            !arg.computed &&
            t.isIdentifier(arg.property)
          ) {
            const name = 'wx.' + arg.property.name;
            if (name === 'wx.env') p.replaceWith(stringAsString('object'));
            else p.replaceWith(stringAsString('function'));
          }
        }
      },
      TSTypeReference(p) {
        const typeName = p.node.typeName;
        let rootName: string | undefined;
        if (t.isIdentifier(typeName)) rootName = typeName.name;
        else if (t.isTSQualifiedName(typeName) && t.isIdentifier(typeName.left))
          rootName = typeName.left.name;
        if (rootName === 'WechatMiniprogram') {
          p.replaceWith(t.tsAnyKeyword());
        }
      },
      ImportDeclaration(p) {
        if (generatedNodes.has(p.node)) return;
        refs.set(p.node.source.value, undefined);
      },
      ExportNamedDeclaration(p) {
        if (p.node.source) refs.set(p.node.source.value, undefined);
      },
      ExportAllDeclaration(p) {
        refs.set(p.node.source.value, undefined);
      },
      CallExpression(p) {
        const { callee, arguments: args } = p.node;
        if (t.isIdentifier(callee, { name: 'require' }) && !p.scope.getBinding('require')) {
          if (t.isStringLiteral(args[0])) {
            requires.add(args[0].value);
            refs.set(args[0].value, undefined);
          } else {
            issue(file, 'Dynamic require needs a static mapping', true, 'script.dynamic', p.node);
            p.replaceWith(unsupported('dynamic require'));
          }
        } else if (t.isIdentifier(callee, { name: 'getApp' }) && !p.scope.getBinding('getApp')) {
          p.replaceWith(
            target === storePath
              ? t.identifier('appStore')
              : use(relative(target, storePath), 'appStore'),
          );
        } else if (
          t.isIdentifier(callee, { name: 'getCurrentPages' }) &&
          !p.scope.getBinding('getCurrentPages')
        ) {
          templates.add('adapters/navigation');
          p.replaceWith(
            t.callExpression(
              use(relative(target, 'src/generated/runtime/adapters/navigation'), 'currentPages'),
              [],
            ),
          );
        } else if (
          t.isMemberExpression(callee) &&
          isWxIdentifier(unwrapNode(callee.object)) &&
          !p.scope.getBinding('wx')
        ) {
          const name =
            'wx.' +
            (t.isIdentifier(callee.property) && !callee.computed
              ? callee.property.name
              : 'dynamic');
          const rule = apiRules.get(name) ?? BUILTIN_API_RULES[name];
          if (
            rule?.support === 'manual' ||
            !rule?.helperCall ||
            (!rule.adapterTemplate && !rule.importFrom)
          ) {
            issue(file, 'Migrate ' + name, true, 'api.' + name, p.node);
            if (name === 'wx.dynamic') p.replaceWith(unsupported(name));
            else {
              const helper = 'manual' + toPascalCase(name.slice(3));
              p.node.callee = use(relative(target, 'src/custom/adapters/' + helper), helper);
              caps.set(name, {
                support: 'manual',
                dependencies: {},
                count: (caps.get(name)?.count ?? 0) + 1,
              });
            }
            return;
          }
          if (rule.adapterTemplate) templates.add(rule.adapterTemplate as RuntimeTemplateId);
          p.node.callee = use(
            rule.importFrom ?? relative(target, 'src/generated/runtime/' + rule.adapterTemplate),
            rule.helperCall,
          );
          caps.set(name, { ...rule, count: (caps.get(name)?.count ?? 0) + 1 });
        }
      },
      ImportExpression(p) {
        if (t.isStringLiteral(p.node.source)) refs.set(p.node.source.value, undefined);
        else {
          issue(file, 'Dynamic import needs a static mapping');
          p.replaceWith(unsupported('dynamic import'));
        }
      },
      Function(p) {
        if (p.findParent((parent) => generatedNodes.has(parent.node))) return;
        const isCallCallback =
          p.parentPath?.isCallExpression() && p.parentPath.node.arguments.includes(p.node as t.Expression);
        if (isCallCallback) return;
        for (const param of p.node.params) {
          if (t.isIdentifier(param) && !param.typeAnnotation) {
            annotateParameter(
              param,
              p.scope.getBinding(param.name)?.referencePaths ?? [],
              file,
              ctx,
            );
          } else if (
            (t.isObjectPattern(param) || t.isArrayPattern(param)) &&
            !param.typeAnnotation
          ) {
            param.typeAnnotation = t.tsTypeAnnotation(t.tsAnyKeyword());
          }
        }
      },
    });
    for (const spec of refs.keys()) refs.set(spec, await resolve(file, target, spec));
    const prelude: t.Statement[] = [];
    const aliases = new Map<string, t.Identifier>();
    for (const spec of requires) {
      const dest = refs.get(spec);
      if (!dest) continue;
      const id = t.identifier('__dependency' + aliases.size);
      aliases.set(spec, id);
      prelude.push(t.importDeclaration([t.importNamespaceSpecifier(id)], t.stringLiteral(dest)));
    }
    const stub = (spec: string) => t.arrowFunctionExpression([], unsupported(spec));
    const body: t.Statement[] = [];
    for (const statement of ast.program.body) {
      if (
        t.isImportDeclaration(statement) ||
        t.isExportNamedDeclaration(statement) ||
        t.isExportAllDeclaration(statement)
      ) {
        const source = statement.source;
        if (source && !generatedNodes.has(statement)) {
          const dest = refs.get(source.value);
          if (!dest) {
            if (t.isImportDeclaration(statement))
              for (const s of statement.specifiers) {
                const local = t.identifier(s.local.name);
                local.typeAnnotation = t.tsTypeAnnotation(t.tsAnyKeyword());
                body.push(
                  t.variableDeclaration('const', [t.variableDeclarator(local, stub(source.value))]),
                );
              }
            continue;
          }
          source.value = dest;
        }
      }
      if (
        t.isExpressionStatement(statement) &&
        t.isAssignmentExpression(statement.expression, { operator: '=' })
      ) {
        const { left, right } = statement.expression;
        if (
          t.isMemberExpression(left) &&
          t.isIdentifier(left.object, { name: 'module' }) &&
          t.isIdentifier(left.property, { name: 'exports' })
        ) {
          body.push(t.exportDefaultDeclaration(right));
          continue;
        }
        if (
          t.isMemberExpression(left) &&
          t.isIdentifier(left.object, { name: 'exports' }) &&
          t.isIdentifier(left.property) &&
          !left.computed
        ) {
          body.push(
            t.exportNamedDeclaration(
              t.variableDeclaration('const', [t.variableDeclarator(left.property, right)]),
            ),
          );
          continue;
        }
      }
      body.push(statement);
    }
    ast.program.body = body;
    traverse(ast, {
      CallExpression(p) {
        const arg = p.node.arguments[0];
        if (
          !t.isIdentifier(p.node.callee, { name: 'require' }) ||
          !t.isStringLiteral(arg) ||
          p.scope.getBinding('require')
        )
          return;
        const id = aliases.get(arg.value);
        if (!id) {
          p.replaceWith(unsupported(arg.value));
          return;
        }
        p.replaceWith(
          t.conditionalExpression(
            t.binaryExpression('in', t.stringLiteral('default'), id),
            t.memberExpression(id, t.identifier('default')),
            id,
          ),
        );
      },
      ImportExpression(p) {
        if (!t.isStringLiteral(p.node.source)) return;
        const dest = refs.get(p.node.source.value);
        if (dest) p.node.source.value = dest;
        else p.replaceWith(unsupported('import'));
      },
    });
    for (const [path, names] of imports)
      prelude.push(
        t.importDeclaration(
          [...names].map((n) => t.importSpecifier(t.identifier(n), t.identifier(n))),
          t.stringLiteral(path),
        ),
      );
    ast.program.body.unshift(...prelude);
    return generate(ast).code;
  }
  for (const entry of moduleEntries) {
    const name = entry.split('/').at(-1)!;
    await resolve(entry, modulePath(entry), './' + name);
  }
  const script = project.appScript;
  let store = 'export const appStore = {globalData:{}};';
  if (script?.source) {
    const ast = t.cloneNode(script.original, true);
    let found = false;
    ast.program.body = ast.program.body.map((statement) => {
      if (
        !t.isExpressionStatement(statement) ||
        !t.isCallExpression(statement.expression) ||
        !t.isIdentifier(statement.expression.callee, { name: 'App' })
      )
        return statement;
      const obj = statement.expression.arguments[0];
      if (!t.isObjectExpression(obj)) return t.emptyStatement();
      found = true;
      if (
        !obj.properties.some(
          (prop) =>
            'key' in prop &&
            (t.isIdentifier(prop.key, { name: 'globalData' }) ||
              t.isStringLiteral(prop.key, { value: 'globalData' })),
        )
      )
        obj.properties.push(t.objectProperty(t.identifier('globalData'), t.objectExpression([])));
      return t.exportNamedDeclaration(
        t.variableDeclaration('const', [t.variableDeclarator(t.identifier('appStore'), obj)]),
      );
    });
    if (found) store = await transform(ast, script.source, storePath);
    else issue(script.source, 'Expected a static App object');
    outputs[script.source] = [storePath];
  }
  files.push({ path: storePath, kind: 'code', content: await formatTypeScript(store, storePath) });
  for (const { ir, outDir } of units) {
    const script = ir.script;
    if (!script?.source) continue;
    const hook = files.find((f) => f.path === outDir + '/use' + ir.id + '.ts');
    if (!hook) continue;
    const ast = t.cloneNode(script.original, true);
    const original = String(hook.content);
    ast.program.body = ast.program.body.filter((statement) => {
      if (
        t.isExpressionStatement(statement) &&
        t.isCallExpression(statement.expression) &&
        t.isIdentifier(statement.expression.callee) &&
        ['Page', 'Component', 'Behavior'].includes(statement.expression.callee.name)
      )
        return false;
      if (t.isVariableDeclaration(statement)) {
        statement.declarations = statement.declarations.filter(
          (d) => !t.isIdentifier(d.init, { name: 'wx' }),
        );
        return !!statement.declarations.length;
      }
      return true;
    });
    if (ast.program.body.length || /\b(?:require|import)\s*\(/.test(original)) {
      hook.content = await formatTypeScript(
        await transform(ast, script.source, hook.path, original),
        hook.path,
      );
    }
    outputs[script.source] = [hook.path];
  }
}
