// Fast drop-in for makefun-diff 1.0.0.
//
// The same answer as makefun-diff on every input, computed the same way the
// reference defines it, only faster. The rule, restated from the reference
// header: a text is cut into lines after every "\n" (a "\r" is part of its
// line; a last line with no "\n" is a line too); the common prefix of lines
// is kept, then the common suffix of what is left; between them Myers's
// greedy search runs from the first lines, keeping on each diagonal the path
// reaching furthest into the old text, taking the deletion when a deletion
// and an insertion reach the same point, never moving past either text's
// end, pruning no edge diagonal, and following every run of equal lines as
// far as it goes; the first path to reach both ends is the script. The patch
// is then built from that script with 3 kept lines of context around each
// change run, runs at most 6 kept lines apart sharing a hunk, deletions
// before insertions in each run, and a line "%" after a line written without
// its newline.
//
// How this is faster than the reference: the reference keeps every search
// path as a linked list of run objects, one object per cell it visits, and
// compares lines as strings. This module instead interns every distinct
// line once to a small integer (so a line comparison is one integer
// comparison), and runs Myers over flat Int32Array rows, one row per edit
// count d, keeping only the furthest x reached on each diagonal. The full
// rows are kept so the exact script can be walked back from the end: the
// backtrack re-derives each step's choice from the same two candidate
// values the forward pass compared, so it lands on the same path the
// reference's linked lists record, tie-break included. Nothing is cached
// from one case to the next: every call re-interns its own two texts.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * The two texts' lines as integer ids. One map serves both texts for the
 * lines that end in "\n", keyed by the line without its newline, so two
 * such lines share an id exactly when they are the same code units; a
 * second map does the same for the one line that can end a text without a
 * newline, which must never share an id with a line that has one.
 * lineText[id] is the line itself, newline included when the line had one,
 * for writing the patch back out. Keying the map by the part avoids
 * building the newline-terminated string for every line, only once per
 * distinct line, when its id is first handed out.
 */
function intern(text, map, bareMap, lineText) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  // The last part is a line only when it is not empty; every part before it
  // is a line ending in "\n". The empty text has no lines at all.
  const count = parts[last] === '' ? last : parts.length;
  const ids = new Int32Array(count);
  for (let i = 0; i < last && i < count; i++) {
    const part = parts[i];
    let id = map.get(part);
    if (id === undefined) {
      id = lineText.length;
      map.set(part, id);
      lineText.push(`${part}\n`);
    }
    ids[i] = id;
  }
  if (count > last) {
    const part = parts[last];
    let id = bareMap.get(part);
    if (id === undefined) {
      id = lineText.length;
      bareMap.set(part, id);
      lineText.push(part);
    }
    ids[last] = id;
  }
  return ids;
}

/**
 * The edit script of the middle slices, as runs [kind, count] in order.
 * a and b are Int32Array line ids; N and M their lengths. This is Myers's
 * greedy search exactly as the reference runs it, over integer rows:
 *
 *   row d holds, for each diagonal k = x - y from -d to d in steps of 2,
 *   the furthest old-lines-consumed x a path of d edits reaches on k,
 *   after following equal lines as far as they go; -1 where no path of d
 *   edits reaches k at all. Row d's entry for k comes from row d-1's
 *   entries for k-1 (a deletion, x one past it) and k+1 (an insertion, x
 *   unchanged), whichever reaches further into the old text, the deletion
 *   when both reach one point; a candidate counts only when its path exists
 *   and its move stays inside its text. The first row whose furthest point
 *   is both texts' end is the script's length D.
 *
 * The rows are all kept, and the script is walked back from (D, N-M): at
 * each step the same two candidates are compared again, so the walk takes
 * the same branch the forward pass took, and the lines the forward snake
 * covered are the gap between the step's x and its candidate's x.
 */
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  const maxEdit = N + M;
  const trace = [];

  // d = 0: the snake from the first lines, before any edit.
  let x = 0;
  while (x < N && x < M && a[x] === b[x]) x++;
  const row0 = new Int32Array(1);
  row0[0] = x;
  trace.push(row0);
  if (x === N && x === M) return x > 0 ? [[KEEP, x]] : [];

  let D = -1;
  for (let d = 1; d <= maxEdit; d++) {
    const prev = trace[d - 1];
    const cur = new Int32Array(2 * d + 1);
    trace.push(cur);
    let done = false;
    // A sliding window over the previous row: vPrev is prev[j-2], the
    // deletion candidate for this cell, and v2 is prev[j], the insertion
    // candidate. Every cell is written exactly once, -1 where no path of d
    // edits reaches it, so the row needs no fill.
    let vPrev = -1;
    for (let k = -d, j = 0; k <= d; k += 2, j += 2) {
      // The deletion's candidate reaches one old line past row d-1's k-1;
      // the insertion's reaches row d-1's k+1 unchanged. Out of the row,
      // or -1, means no such path; a move past its text's end is no
      // candidate either.
      const v1 = vPrev;
      const v2 = prev[j];
      vPrev = v2;
      const xDel = v1 >= 0 && v1 < N ? v1 + 1 : -2;
      const xIns = v2 >= 0 && v2 - (k + 1) < M ? v2 : -2;
      if (xDel === -2 && xIns === -2) {
        cur[j] = -1;
        continue;
      }
      let xx = xDel >= xIns ? xDel : xIns;
      let yy = xx - k;
      // Follow equal lines as far as they go.
      while (xx < N && yy < M && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      cur[j] = xx;
      if (xx === N && yy === M) {
        D = d;
        done = true;
        break;
      }
    }
    if (done) break;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the script back from the end, one edit at a time, collecting
  // [kind, count] pairs in reverse order, then reverse and merge them.
  const rev = [];
  const kf = N - M;
  let k = kf;
  x = trace[D][kf + D];
  for (let d = D; d >= 1; d--) {
    const prev = trace[d - 1];
    const j = k + d;
    const v1 = prev[j - 2];
    const v2 = prev[j];
    const xDel = v1 >= 0 && v1 < N ? v1 + 1 : -2;
    const xIns = v2 >= 0 && v2 - (k + 1) < M ? v2 : -2;
    let snake;
    let op;
    if (xDel >= xIns) {
      snake = x - xDel;
      op = DELETE;
      x = v1;
      k = k - 1;
    } else {
      snake = x - xIns;
      op = INSERT;
      x = v2;
      k = k + 1;
    }
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([op, 1]);
  }
  if (x > 0) rev.push([KEEP, x]);

  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const bareMap = new Map();
  const lineText = [];
  const a = intern(input.old, map, bareMap, lineText);
  const b = intern(input.new, map, bareMap, lineText);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  // The middle slices are copied, not views, so the search's indexed
  // reads hit a flat array with no view offset in the way.
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...editRuns(a.slice(prefix, n - suffix), b.slice(prefix, m - suffix)));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', lineText[a[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', lineText[a[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', lineText[b[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', lineText[a[at]]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
