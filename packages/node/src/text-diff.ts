/** Line-based unified diff using Myers' O(ND) algorithm. */

type Op = { kind: ' ' | '-' | '+'; line: string };

const NO_NEWLINE = '\n\\ No newline at end of file';

/** A last line without a newline carries Git's marker, so adding one shows as a change. */
function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  else lines[lines.length - 1] += NO_NEWLINE;
  return lines;
}

function myers(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  let v: Int32Array<ArrayBufferLike> = new Int32Array(2 * max + 2);
  const trace: Int32Array<ArrayBufferLike>[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice());
        break outer;
      }
    }
  }
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = v[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: ' ', line: a[--x]! });
      y--;
    }
    if (d === 0) break;
    if (x === prevX) ops.push({ kind: '+', line: b[--y]! });
    else ops.push({ kind: '-', line: a[--x]! });
  }
  while (x > 0 && y > 0) {
    ops.push({ kind: ' ', line: a[--x]! });
    y--;
  }
  while (x > 0) ops.push({ kind: '-', line: a[--x]! });
  while (y > 0) ops.push({ kind: '+', line: b[--y]! });
  return ops.reverse();
}

export function unifiedDiff(
  before: string,
  after: string,
  options: { from?: string; to?: string; context?: number } = {},
): string {
  if (before === after) return '';
  const context = options.context ?? 3;
  const a = splitLines(before);
  const b = splitLines(after);
  // Trim shared lines first. Myers keeps one vector per edit step, so large edits fall back
  // to a whole-region replacement to bound memory.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let post = 0;
  while (
    post < a.length - pre &&
    post < b.length - pre &&
    a[a.length - 1 - post] === b[b.length - 1 - post]
  )
    post++;
  const midA = a.slice(pre, a.length - post);
  const midB = b.slice(pre, b.length - post);
  const middle: Op[] =
    midA.length + midB.length > 4000
      ? [
          ...midA.map((line) => ({ kind: '-' as const, line })),
          ...midB.map((line) => ({ kind: '+' as const, line })),
        ]
      : myers(midA, midB);
  const ops: Op[] = [
    ...a.slice(0, pre).map((line) => ({ kind: ' ' as const, line })),
    ...middle,
    ...a.slice(a.length - post).map((line) => ({ kind: ' ' as const, line })),
  ];
  const out = [`--- ${options.from ?? 'a'}`, `+++ ${options.to ?? 'b'}`];
  let i = 0;
  let oldLine = 1;
  let newLine = 1;
  while (i < ops.length) {
    if (ops[i]!.kind === ' ') {
      i++;
      oldLine++;
      newLine++;
      continue;
    }
    const start = Math.max(0, i - context);
    let end = i;
    // Extend the hunk while changes are separated by at most 2 * context unchanged lines.
    for (let j = i, gap = 0; j < ops.length; j++) {
      if (ops[j]!.kind === ' ') {
        if (++gap > context * 2) break;
      } else {
        gap = 0;
        end = j;
      }
    }
    const stop = Math.min(ops.length, end + context + 1);
    const lead = i - start;
    let oldStart = oldLine - lead;
    let newStart = newLine - lead;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let j = start; j < stop; j++) {
      const op = ops[j]!;
      body.push(op.kind + op.line);
      if (op.kind !== '+') oldCount++;
      if (op.kind !== '-') newCount++;
    }
    if (!oldCount) oldStart--;
    if (!newCount) newStart--;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
    for (let j = i; j < stop; j++) {
      if (ops[j]!.kind !== '+') oldLine++;
      if (ops[j]!.kind !== '-') newLine++;
    }
    i = stop;
  }
  return out.join('\n') + '\n';
}
