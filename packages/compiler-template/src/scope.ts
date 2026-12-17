import * as t from '@babel/types';
import type { AttributeIR, Expr, Segment, UiNode } from '@weapp-convertor/core';

export interface TemplateScopeSummary {
  freeVariables: string[];
  handlers: string[];
  slots: string[];
  templateCalls: string[];
  wxsUsed: string[];
}

const TEMPLATE_JS_GLOBALS = new Set([
  'Math',
  'JSON',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'undefined',
  'NaN',
  'Infinity',
]);

function collectExprIdentifiers(
  node: t.Node,
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
  freeVars: Set<string>,
  wxsUsed: Set<string>,
): void {
  if (t.isIdentifier(node)) {
    if (wxsModules.has(node.name)) {
      wxsUsed.add(node.name);
    } else if (!boundLocals.has(node.name) && !TEMPLATE_JS_GLOBALS.has(node.name)) {
      freeVars.add(node.name);
    }
    return;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    collectExprIdentifiers(node.object, boundLocals, wxsModules, freeVars, wxsUsed);
    if (node.computed) {
      collectExprIdentifiers(node.property, boundLocals, wxsModules, freeVars, wxsUsed);
    }
    return;
  }

  if (t.isArrayExpression(node)) {
    for (const el of node.elements) {
      if (el) collectExprIdentifiers(el, boundLocals, wxsModules, freeVars, wxsUsed);
    }
    return;
  }

  if (t.isObjectExpression(node)) {
    for (const prop of node.properties) {
      if (t.isObjectProperty(prop)) {
        if (prop.computed) {
          collectExprIdentifiers(prop.key, boundLocals, wxsModules, freeVars, wxsUsed);
        }
        collectExprIdentifiers(prop.value, boundLocals, wxsModules, freeVars, wxsUsed);
      } else if (t.isSpreadElement(prop)) {
        collectExprIdentifiers(prop.argument, boundLocals, wxsModules, freeVars, wxsUsed);
      }
    }
    return;
  }

  if (t.isSpreadElement(node) || t.isUnaryExpression(node)) {
    collectExprIdentifiers(node.argument, boundLocals, wxsModules, freeVars, wxsUsed);
    return;
  }

  if (t.isBinaryExpression(node) || t.isLogicalExpression(node)) {
    collectExprIdentifiers(node.left, boundLocals, wxsModules, freeVars, wxsUsed);
    collectExprIdentifiers(node.right, boundLocals, wxsModules, freeVars, wxsUsed);
    return;
  }

  if (t.isConditionalExpression(node)) {
    collectExprIdentifiers(node.test, boundLocals, wxsModules, freeVars, wxsUsed);
    collectExprIdentifiers(node.consequent, boundLocals, wxsModules, freeVars, wxsUsed);
    collectExprIdentifiers(node.alternate, boundLocals, wxsModules, freeVars, wxsUsed);
    return;
  }

  if (t.isTemplateLiteral(node)) {
    for (const expr of node.expressions) {
      collectExprIdentifiers(expr, boundLocals, wxsModules, freeVars, wxsUsed);
    }
    return;
  }

  if (t.isParenthesizedExpression(node)) {
    collectExprIdentifiers(node.expression, boundLocals, wxsModules, freeVars, wxsUsed);
    return;
  }

  if (t.isCallExpression(node)) {
    collectExprIdentifiers(node.callee, boundLocals, wxsModules, freeVars, wxsUsed);
    for (const arg of node.arguments) {
      collectExprIdentifiers(arg, boundLocals, wxsModules, freeVars, wxsUsed);
    }
  }
}

function scanExpr(
  expr: Expr | undefined,
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
  freeVars: Set<string>,
  wxsUsed: Set<string>,
): void {
  if (!expr) return;
  collectExprIdentifiers(expr.ast, boundLocals, wxsModules, freeVars, wxsUsed);
}

function scanSegments(
  parts: readonly Segment[],
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
  freeVars: Set<string>,
  wxsUsed: Set<string>,
): void {
  for (const part of parts) {
    if (part.kind === 'expression') {
      scanExpr(part.value, boundLocals, wxsModules, freeVars, wxsUsed);
    }
  }
}

function scanAttr(
  attr: AttributeIR,
  boundLocals: ReadonlySet<string>,
  wxsModules: ReadonlySet<string>,
  freeVars: Set<string>,
  wxsUsed: Set<string>,
): void {
  if (attr.value.kind === 'expression') {
    scanExpr(attr.value.value, boundLocals, wxsModules, freeVars, wxsUsed);
  } else if (attr.value.kind === 'interpolated') {
    scanSegments(attr.value.parts, boundLocals, wxsModules, freeVars, wxsUsed);
  }
}

export function analyzeTemplateScope(
  nodes: readonly UiNode[],
  wxsModules: ReadonlySet<string> = new Set(),
): TemplateScopeSummary {
  const freeVars = new Set<string>();
  const handlers = new Set<string>();
  const slots = new Set<string>();
  const templateCalls = new Set<string>();
  const wxsUsed = new Set<string>();

  function extendLetScope(
    letBindings: { name: string; value: Expr }[] | undefined,
    boundLocals: ReadonlySet<string>,
  ): ReadonlySet<string> {
    if (!letBindings || letBindings.length === 0) {
      return boundLocals;
    }
    const nextLocals = new Set(boundLocals);
    for (const lb of letBindings) {
      scanExpr(lb.value, boundLocals, wxsModules, freeVars, wxsUsed);
      nextLocals.add(lb.name);
    }
    return nextLocals;
  }

  function walk(list: readonly UiNode[], boundLocals: ReadonlySet<string>): void {
    for (const node of list) {
      switch (node.kind) {
        case 'element': {
          const nextLocals = extendLetScope(node.letBindings, boundLocals);
          for (const attr of node.attrs) {
            scanAttr(attr, nextLocals, wxsModules, freeVars, wxsUsed);
          }
          for (const ev of node.events) {
            if (ev.handler !== '__noop__') {
              handlers.add(ev.handler);
            }
          }
          walk(node.children, nextLocals);
          break;
        }
        case 'text': {
          scanSegments(node.parts, boundLocals, wxsModules, freeVars, wxsUsed);
          break;
        }
        case 'fragment': {
          const nextLocals = extendLetScope(node.letBindings, boundLocals);
          walk(node.children, nextLocals);
          break;
        }
        case 'if': {
          for (const branch of node.branches) {
            if (branch.test) {
              scanExpr(branch.test, boundLocals, wxsModules, freeVars, wxsUsed);
            }
            walk(branch.body, boundLocals);
          }
          break;
        }
        case 'for': {
          scanExpr(node.source, boundLocals, wxsModules, freeVars, wxsUsed);
          const nextLocals = new Set(boundLocals);
          nextLocals.add(node.item);
          nextLocals.add(node.index);
          walk(node.body, nextLocals);
          break;
        }
        case 'slot': {
          slots.add(node.name ?? 'default');
          break;
        }
        case 'template-call': {
          templateCalls.add(node.selector ? '*' : node.name);
          scanExpr(node.selector, boundLocals, wxsModules, freeVars, wxsUsed);
          scanExpr(node.data, boundLocals, wxsModules, freeVars, wxsUsed);
          break;
        }
        case 'template-def': {
          // template-def introduces its own isolated scope
          break;
        }
        case 'unsupported': {
          walk(node.children, boundLocals);
          break;
        }
        case 'include':
        case 'import':
        case 'wxs':
          break;
      }
    }
  }

  walk(nodes, new Set());

  return {
    freeVariables: [...freeVars].sort(),
    handlers: [...handlers].sort(),
    slots: [...slots].sort(),
    templateCalls: [...templateCalls].sort(),
    wxsUsed: [...wxsUsed].sort(),
  };
}
