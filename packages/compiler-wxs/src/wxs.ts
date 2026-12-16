import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import {
  basenamePosix,
  createNodeId,
  DiagnosticCodes,
  annotateParameter,
  dirnamePosix,
  hasPathTraversal,
  normalizePosixPath,
  relativePosix,
  sanitizeIdentifier,
  type CompilationContext,
  type SourceSpan,
  type WxsExportIR,
  type WxsModuleIR,
} from '@weapp-convertor/core';

type TraverseFn = typeof _traverse;
const traverse: TraverseFn =
  typeof _traverse === 'function'
    ? _traverse
    : (_traverse as unknown as { default: TraverseFn }).default;

type GenerateFn = typeof _generate;
const generate: GenerateFn =
  typeof _generate === 'function'
    ? _generate
    : (_generate as unknown as { default: GenerateFn }).default;

const FORBIDDEN_WXS_GLOBALS = new Set([
  'eval',
  'Function',
  'globalThis',
  'window',
  'global',
  'process',
  'wx',
  'Page',
  'Component',
  'App',
  'Behavior',
  'setTimeout',
  'setInterval',
  'Promise',
]);

const FORBIDDEN_PROPS = new Set(['__proto__', 'constructor', 'prototype']);

const ALLOWED_WXS_GLOBALS = new Set([
  'console',
  'Math',
  'JSON',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'Date',
  'RegExp',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'getDate',
  'getRegExp',
  'require',
  'module',
  'exports',
  'arguments',
  'undefined',
  'NaN',
  'Infinity',
]);

export function getWxsDependencyTargetFile(resolvedSourceFile: string): string {
  const norm = normalizePosixPath(resolvedSourceFile);
  return 'src/generated/wxs/deps/' + norm.replace(/\.wxs$/, '') + '.ts';
}

function nodeSpan(node: t.Node, file: string): SourceSpan {
  return { file, start: node.start ?? 0, end: node.end ?? 0 };
}

export async function compileWxsModule(
  moduleName: string,
  sourceCode: string,
  sourceFile: string,
  targetFile: string,
  ctx: CompilationContext,
  visited = new Set<string>(),
): Promise<WxsModuleIR> {
  const normSource = normalizePosixPath(sourceFile);
  if (visited.has(normSource)) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.CIRCULAR_DEPENDENCY,
      severity: 'error',
      message: `Circular WXS dependency detected at "${normSource}"`,
      span: { file: normSource, start: 0, end: 0 },
      feature: 'wxs.require',
      blocking: true,
    });
    return {
      id: createNodeId(normSource, 0, 'wxs_mod'),
      span: { file: normSource, start: 0, end: 0 },
      moduleName,
      sourceFile: normSource,
      targetFile,
      exports: [],
      code: '',
      dependencies: [],
    };
  }
  visited.add(normSource);

  let ast: t.File;
  try {
    ast = parse(sourceCode, {
      sourceType: 'script',
      plugins: [],
    });
  } catch (err) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
      severity: 'error',
      message: `WXS syntax error in "${normSource}": ${err instanceof Error ? err.message : String(err)}`,
      span: { file: normSource, start: 0, end: 0 },
      feature: 'wxs.parse',
      blocking: true,
    });
    return {
      id: createNodeId(normSource, 0, 'wxs_mod'),
      span: { file: normSource, start: 0, end: 0 },
      moduleName,
      sourceFile: normSource,
      targetFile,
      exports: [],
      code: '',
      dependencies: [],
    };
  }

  const dependencies: string[] = [];
  const depImports = new Map<string, string>(); // depTargetFile -> importAlias
  const exportsList: WxsExportIR[] = [];
  let usesGetDate = false;
  let usesGetRegExp = false;

  const resolvedTargetFile =
    targetFile ||
    `src/generated/wxs/${sanitizeIdentifier(basenamePosix(normSource, '.wxs'), moduleName)}.ts`;

  const warnEs5 = (msg: string, span: SourceSpan): void => {
    ctx.addDiagnostic({
      code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
      severity: 'warning',
      message: msg,
      span,
      feature: 'wxs.es5',
      blocking: false,
    });
  };

  traverse(ast, {
    ThisExpression(p) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
        severity: 'error',
        message: '"this" is not supported in WXS pure subset',
        span: nodeSpan(p.node, normSource),
        feature: 'wxs.subset',
        blocking: true,
      });
    },
    NewExpression(p) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
        severity: 'error',
        message: '"new" operator is not supported in WXS; use getDate() or getRegExp()',
        span: nodeSpan(p.node, normSource),
        feature: 'wxs.subset',
        blocking: true,
      });
    },
    ClassDeclaration(p) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
        severity: 'error',
        message: 'Class declarations are not supported in WXS',
        span: nodeSpan(p.node, normSource),
        feature: 'wxs.subset',
        blocking: true,
      });
    },
    VariableDeclaration(p) {
      if (p.node.kind !== 'var') {
        warnEs5(
          `WXS uses ES5 "var" declarations only; "${p.node.kind}" is non-standard in WeChat WXS`,
          nodeSpan(p.node, normSource),
        );
      }
    },
    ArrowFunctionExpression(p) {
      warnEs5(
        'Arrow functions are not supported in standard ES5 WXS',
        nodeSpan(p.node, normSource),
      );
    },
    TemplateLiteral(p) {
      warnEs5(
        'Template literals are not supported in standard ES5 WXS',
        nodeSpan(p.node, normSource),
      );
    },
    SpreadElement(p) {
      warnEs5('Spread syntax is not supported in standard ES5 WXS', nodeSpan(p.node, normSource));
    },
    RestElement(p) {
      warnEs5(
        'Rest parameters are not supported in standard ES5 WXS',
        nodeSpan(p.node, normSource),
      );
    },
    ObjectPattern(p) {
      warnEs5(
        'Destructuring patterns are not supported in standard ES5 WXS',
        nodeSpan(p.node, normSource),
      );
    },
    ArrayPattern(p) {
      warnEs5(
        'Array destructuring is not supported in standard ES5 WXS',
        nodeSpan(p.node, normSource),
      );
    },
    ForOfStatement(p) {
      warnEs5('for..of loops are not supported in standard ES5 WXS', nodeSpan(p.node, normSource));
    },
    FunctionDeclaration(p) {
      if (p.node.async || p.node.generator) {
        warnEs5('async/generator functions are not supported in WXS', nodeSpan(p.node, normSource));
      }
    },
    FunctionExpression(p) {
      if (p.node.async || p.node.generator) {
        warnEs5('async/generator functions are not supported in WXS', nodeSpan(p.node, normSource));
      }
    },
    Identifier(p) {
      if (
        p.parentPath?.isMemberExpression() &&
        p.parentPath.node.property === p.node &&
        !p.parentPath.node.computed
      ) {
        return;
      }
      if (
        p.parentPath?.isObjectProperty() &&
        p.parentPath.node.key === p.node &&
        !p.parentPath.node.computed
      ) {
        return;
      }
      if (
        p.parentPath?.isObjectMethod() &&
        p.parentPath.node.key === p.node &&
        !p.parentPath.node.computed
      ) {
        return;
      }
      if (
        p.parentPath?.isLabeledStatement() ||
        p.parentPath?.isBreakStatement() ||
        p.parentPath?.isContinueStatement()
      ) {
        return;
      }
      if (!p.isReferencedIdentifier()) return;
      if (p.node.name.startsWith('_wxs_dep_')) return;
      if (p.scope.getBinding(p.node.name)) return;

      if (FORBIDDEN_WXS_GLOBALS.has(p.node.name)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
          severity: 'error',
          message: `Forbidden global "${p.node.name}" in WXS module`,
          span: nodeSpan(p.node, normSource),
          feature: 'wxs.security',
          blocking: true,
        });
        return;
      }

      if (!ALLOWED_WXS_GLOBALS.has(p.node.name)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
          severity: 'warning',
          message: `Identifier "${p.node.name}" is not part of the official WXS standard library`,
          span: nodeSpan(p.node, normSource),
          feature: 'wxs.globals',
          blocking: false,
        });
      }
    },
    MemberExpression(p) {
      const key = t.isStringLiteral(p.node.property)
        ? p.node.property.value
        : !p.node.computed && t.isIdentifier(p.node.property)
          ? p.node.property.name
          : undefined;
      if (key && FORBIDDEN_PROPS.has(key)) {
        ctx.addDiagnostic({
          code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
          severity: 'error',
          message: `Forbidden property access ".${key}" in WXS`,
          span: nodeSpan(p.node, normSource),
          feature: 'wxs.security',
          blocking: true,
        });
      }
    },
    CallExpression(p) {
      if (t.isIdentifier(p.node.callee)) {
        if (p.node.callee.name === 'getDate') {
          usesGetDate = true;
        } else if (p.node.callee.name === 'getRegExp') {
          usesGetRegExp = true;
        } else if (p.node.callee.name === 'require') {
          const arg = p.node.arguments[0];
          if (!arg || !t.isStringLiteral(arg)) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.WXS_UNRESOLVED_MODULE,
              severity: 'error',
              message: 'WXS require() must use a static string literal path',
              span: nodeSpan(p.node, normSource),
              feature: 'wxs.require',
              blocking: true,
            });
            return;
          }
          const resolved = ctx.resolvePath(normSource, arg.value, true);
          if (hasPathTraversal(resolved)) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.PATH_ESCAPE,
              severity: 'error',
              message: `WXS require("${arg.value}") escapes project root`,
              span: nodeSpan(p.node, normSource),
              feature: 'wxs.require',
              blocking: true,
            });
            return;
          }
          dependencies.push(resolved);
          const depTarget = getWxsDependencyTargetFile(resolved);
          let alias = depImports.get(depTarget);
          if (!alias) {
            alias = `_wxs_dep_${depImports.size}`;
            depImports.set(depTarget, alias);
          }
          p.replaceWith(t.identifier(alias));
        }
      }
    },
  });

  // Transform CommonJS `module.exports = { ... }` / `module.exports.fn = ...` and `var` -> TS exports
  const outStatements: t.Statement[] = [];
  const functions = new Map<string, t.FunctionDeclaration>();
  const locals = new Set<string>();
  for (const stmt of ast.program.body) {
    if (t.isFunctionDeclaration(stmt) && stmt.id) {
      functions.set(stmt.id.name, stmt);
      locals.add(stmt.id.name);
    }
    if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) if (t.isIdentifier(decl.id)) locals.add(decl.id.name);
    }
  }

  function emitExport(name: string, value: t.Expression) {
    const fn = t.isIdentifier(value)
      ? functions.get(value.name)
      : t.isFunction(value)
        ? value
        : undefined;
    exportsList.push({
      name,
      kind: fn ? 'function' : 'value',
      params: fn?.params.map((p) => (t.isIdentifier(p) ? p.name : 'arg')) ?? [],
    });
    // Keep local bindings intact when an exported property has the same name.
    const exported = t.isValidIdentifier(name, false) ? t.identifier(name) : t.stringLiteral(name);
    if (t.isIdentifier(value) && locals.has(value.name)) {
      outStatements.push(t.exportNamedDeclaration(null, [t.exportSpecifier(value, exported)]));
      return;
    }
    let local = name;
    while (!t.isValidIdentifier(local) || locals.has(local)) {
      local = '_' + sanitizeIdentifier(local, 'value');
    }
    locals.add(local);
    const declaration = t.variableDeclaration('const', [
      t.variableDeclarator(t.identifier(local), value),
    ]);
    if (local === name) outStatements.push(t.exportNamedDeclaration(declaration));
    else
      outStatements.push(
        declaration,
        t.exportNamedDeclaration(null, [t.exportSpecifier(t.identifier(local), exported)]),
      );
  }

  for (const stmt of ast.program.body) {
    if (
      !t.isExpressionStatement(stmt) ||
      !t.isAssignmentExpression(stmt.expression, { operator: '=' })
    ) {
      outStatements.push(stmt);
      continue;
    }
    const { left, right } = stmt.expression;
    const isModuleExports = (node: t.Node) =>
      t.isMemberExpression(node, { computed: false }) &&
      t.isIdentifier(node.object, { name: 'module' }) &&
      t.isIdentifier(node.property, { name: 'exports' });
    if (isModuleExports(left)) {
      if (t.isObjectExpression(right)) {
        for (const prop of right.properties) {
          if (
            t.isObjectProperty(prop) &&
            !prop.computed &&
            t.isExpression(prop.value) &&
            (t.isIdentifier(prop.key) || t.isStringLiteral(prop.key))
          ) {
            emitExport(t.isIdentifier(prop.key) ? prop.key.name : prop.key.value, prop.value);
          } else {
            ctx.addDiagnostic({
              code: DiagnosticCodes.WXS_UNSUPPORTED_SYNTAX,
              severity: 'error',
              blocking: true,
              feature: 'wxs.exports',
              message: 'Expected a static WXS export property',
              span: nodeSpan(prop, normSource),
            });
          }
        }
      } else {
        outStatements.push(t.exportDefaultDeclaration(right));
        if (t.isIdentifier(right)) emitExport(right.name, right);
      }
    } else if (
      t.isMemberExpression(left) &&
      !left.computed &&
      t.isIdentifier(left.property) &&
      (isModuleExports(left.object) || t.isIdentifier(left.object, { name: 'exports' }))
    ) {
      emitExport(left.property.name, right);
    } else {
      outStatements.push(stmt);
    }
  }

  const importStmts: t.Statement[] = [];
  for (const [depTarget, alias] of depImports.entries()) {
    const rel = relativePosix(dirnamePosix(resolvedTargetFile), depTarget.replace(/\.ts$/, ''));
    importStmts.push(
      t.importDeclaration(
        [t.importNamespaceSpecifier(t.identifier(alias))],
        t.stringLiteral(rel.startsWith('.') ? rel : `./${rel}`),
      ),
    );
  }
  const programAst = t.program([...importStmts, ...outStatements]);

  // Preserve identity helpers and recognize common string operations.
  traverse(t.file(programAst), {
    Function(p) {
      for (const param of p.node.params) {
        if (!t.isIdentifier(param) || param.typeAnnotation) continue;
        const refs = p.scope.getBinding(param.name)?.referencePaths ?? [];
        annotateParameter(param, refs, normSource, ctx);
      }
    },
  });

  const helperHeader: string[] = ['/* Generated from WXS module */'];
  if (usesGetDate) {
    helperHeader.push(
      'function getDate(val?: number | string): Date { return val !== undefined ? new Date(val) : new Date(); }',
    );
  }
  if (usesGetRegExp) {
    helperHeader.push(
      'function getRegExp(pattern: string, flags?: string): RegExp { return new RegExp(pattern, flags); }',
    );
  }

  const generatedCode = `${helperHeader.join('\n')}\n${generate(programAst).code}\n`;

  return {
    id: createNodeId(normSource, 0, 'wxs_mod'),
    span: { file: normSource, start: 0, end: sourceCode.length },
    moduleName,
    sourceFile: normSource,
    targetFile: resolvedTargetFile,
    exports: exportsList,
    code: generatedCode,
    dependencies: [...new Set(dependencies)].sort(),
  };
}
