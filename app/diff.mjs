// A line diff, for Settings › Discover to show what a suggestion changes in
// the profile. No DOM: the tests run it in Node.

// Pairs of lines compared, at most: the work and the memory (a number for
// each pair) grow with both profiles' lines. A profile is short; two long
// ones (6,000 characters each, in short lines) would take some 70 MB.
export const MAX_DIFF = 250_000;

/** The lines of `after` against `before`: [' ', line] kept, ['-', line]
 * removed and ['+', line] added, in order, keeping the most lines (a
 * longest common subsequence). null when that is more than MAX_DIFF pairs
 * of lines to compare: the page then shows the new text whole. */
export function lineDiff(before, after) {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
  if (a.length * b.length > MAX_DIFF) return null;
  const common = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push([' ', a[i]]);
      i++;
      j++;
    } else if (j < b.length && (i === a.length || common[i][j + 1] >= common[i + 1][j])) {
      out.push(['+', b[j++]]);
    } else {
      out.push(['-', a[i++]]);
    }
  }
  return out;
}
