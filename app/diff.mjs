// A line diff, for Settings › Discover to show what a suggestion changes in
// the profile. No DOM: the tests run it in Node.

/** The lines of `after` against `before`: [' ', line] kept, ['-', line]
 * removed and ['+', line] added, in order, keeping the most lines (a
 * longest common subsequence; profiles are short). */
export function lineDiff(before, after) {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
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
