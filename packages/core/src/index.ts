export * from './ir.js';
export * from './diagnostics.js';
export * from './path.js';
export * from './hash.js';
export * from './contracts.js';
export * from './schema.js';
export * from './symbols.js';
export * from './vfs.js';
export * from './context.js';
export * from './cache.js';
export * from './convert.js';

import type { CompilerPlugin, TargetBackend, ApiRule, ComponentRule } from './contracts.js';
export const definePlugin = (plugin: CompilerPlugin) => plugin;
export const defineTarget = (target: TargetBackend) => target;
export const defineProvider = (provider: ApiRule) => provider;
export const defineComponentMapping = (rule: ComponentRule) => rule;
export * from './inference.js';
