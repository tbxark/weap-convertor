import type { SourceSpan } from './ir.js';

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface DiagnosticRelated {
  message: string;
  span: SourceSpan;
}

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  span?: SourceSpan;
  related?: DiagnosticRelated[];
  suggestion?: string;
  feature?: string;
  /** Valid choices when an input or `--part` is ambiguous. */
  options?: string[];
  blocking: boolean;
}

export const DiagnosticCodes = {
  // WXML / Template
  UNKNOWN_COMPONENT: 'MP1001',
  ORPHAN_ELSE_BRANCH: 'MP1002',
  UNSUPPORTED_EVENT_PROPAGATION: 'MP1003',
  UNSUPPORTED_TEMPLATE_SYNTAX: 'MP1004',
  UNSAFE_EXPRESSION: 'MP1005',
  UNBOUND_HANDLER: 'MP1006',
  UNDECLARED_BINDING: 'MP1007',
  INVALID_TEXT_NESTING: 'MP1008',
  MISSING_FOR_KEY: 'MP1009',
  UNSUPPORTED_ATTRIBUTE: 'MP1010',

  // Script / State
  UNSUPPORTED_REGISTRATION: 'MP2001',
  UNRESOLVED_THIS: 'MP2002',
  UNSUPPORTED_SETDATA: 'MP2003',
  UNVERIFIED_LIFECYCLE: 'MP2004',
  HOOKS_MODE_INCOMPATIBLE: 'MP2005',
  UNSUPPORTED_BEHAVIOR: 'MP2006',
  DIRECT_DATA_MUTATION: 'MP2007',
  PROP_STATE_CONFLICT: 'MP2008',

  // Style
  STYLE_MULTI_ENTRY_CONFLICT: 'MP3001',
  UNSUPPORTED_SELECTOR_OR_RULE: 'MP3002',
  STYLE_IMPORT_DENIED: 'MP3003',
  UNSUPPORTED_STYLE_UNIT_OR_PROP: 'MP3004',
  STYLE_PREPROCESS_ERROR: 'MP3005',

  // API
  DYNAMIC_WX_API: 'MP4001',
  UNIMPLEMENTED_CAPABILITY: 'MP4002',
  MISSING_NATIVE_PROVIDER: 'MP4003',

  // Graph / Config / Assets
  UNRESOLVED_IMPORT: 'MP5001',
  ROUTE_CONFLICT: 'MP5002',
  DYNAMIC_ASSET: 'MP5003',
  INVALID_CONFIG: 'MP5004',
  CIRCULAR_DEPENDENCY: 'MP5005',
  AMBIGUOUS_INPUT: 'MP5006',
  UNREGISTERED_ROUTE: 'MP5007',
  COMPAT_FALLBACK: 'MP5008',

  // WXS
  WXS_UNSUPPORTED_SYNTAX: 'MP6001',
  WXS_UNRESOLVED_MODULE: 'MP6002',

  // Output / Security
  PATH_ESCAPE: 'MP7001',
  MANUAL_FILE_CONFLICT: 'MP7002',
  OUTPUT_TYPECHECK_FAILED: 'MP7003',
  OUTPUT_SCOPE_MISMATCH: 'MP7004',
  FRAGMENT_PART_REQUIRED: 'MP7005',
  WORKSPACE_STATE: 'MP7006',
  STALE_CANDIDATE: 'MP7007',
  INCOMPLETE_MAPPING: 'MP7008',
  BASELINE_UNAVAILABLE: 'MP7009',

  // Internal
  INTERNAL_INVARIANT: 'MP9001',
} as const;

export function createDiagnostic(input: Diagnostic): Diagnostic {
  return { ...input };
}

export function sortDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return [...diagnostics].sort((a, b) => {
    const fileA = a.span?.file ?? '';
    const fileB = b.span?.file ?? '';
    if (fileA !== fileB) return fileA < fileB ? -1 : 1;
    const startA = a.span?.start ?? -1;
    const startB = b.span?.start ?? -1;
    if (startA !== startB) return startA - startB;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
}

export function hasBlockingDiagnostics(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((d) => d.blocking || d.severity === 'error');
}

export class CompilerInternalError extends Error {
  readonly code = DiagnosticCodes.INTERNAL_INVARIANT;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CompilerInternalError';
  }
}
