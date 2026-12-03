/**
 * Source-scanning helpers for the structural regression guards.
 *
 * Some invariants on the money path are about what the code is ALLOWED TO READ,
 * not about what it returns — "the engine may not consult a member's
 * registration date" cannot be expressed as an input/output assertion, because
 * the whole point is that the input never reaches the function.
 *
 * Scans like that are easy to write badly. A guard built on
 * `src.slice(src.indexOf(name))` degrades silently: rename the function and
 * indexOf returns -1, slice(-1) yields one character, and every negative
 * assertion against it passes. The helpers here fail loudly instead — an
 * anchor that no longer exists throws, and callers assert a positive anchor
 * alongside each negative one so a vacuous pass is impossible.
 */
const fs = require('node:fs');
const path = require('node:path');

// Paths are resolved from the BACKEND ROOT, not from the caller and not from
// this file. require.resolve() here would resolve against this module's own
// directory (tests/helpers/), so a caller passing '../src/utils/capPolicy'
// would silently look for tests/src/... and throw MODULE_NOT_FOUND. Anchoring
// on the root makes the same string mean the same file from every test.
const BACKEND_ROOT = path.join(__dirname, '..', '..');

/**
 * Read a module's source. `relPath` is relative to backend/, e.g.
 * 'src/utils/capPolicy' or 'src/services/CapService.js'.
 */
function readSource(relPath) {
  const withExt = relPath.endsWith('.js') ? relPath : `${relPath}.js`;
  const full = path.join(BACKEND_ROOT, withExt);
  if (!fs.existsSync(full)) {
    throw new Error(
      `source guard target not found: ${withExt} (resolved to ${full}). ` +
      'If the file moved, update the guard — do not delete it.'
    );
  }
  return fs.readFileSync(full, 'utf8');
}

/**
 * Drop comment-only lines, so a scan sees CODE rather than prose. The files
 * under test document their own history in comments — including the very
 * identifiers these guards forbid — so a naive whole-file grep would match the
 * warning instead of the violation it warns about.
 *
 * Deliberately conservative: it only removes lines that are ENTIRELY a comment
 * (`// ...`, `* ...`, `/* ...`). A trailing comment on a code line is kept, so
 * a violation can never be hidden by appending it to executable code.
 */
function codeOnly(src) {
  return src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*\/|\*|\/\*)/.test(line))
    .join('\n');
}

/**
 * Extract one brace-delimited block starting at `anchor`.
 *
 * Throws if the anchor is missing — which is what makes a rename fail the test
 * rather than silently emptying it.
 *
 * `skipParams` matters more than it looks. For a declaration whose parameters
 * destructure — `setLegacyRoiOverride(userId, { enable, reason })` — the first
 * `{` after the anchor belongs to the PARAMETER LIST, so naive brace matching
 * returns the destructuring pattern instead of the body and every assertion
 * against it is meaningless. Pass `skipParams: true` for a function or method
 * declaration; leave it false to capture a callback body, where the brace is
 * inside the call's parentheses (`$transaction(async (tx) => { ... })`).
 */
function extractBlock(src, anchor, { skipParams = false } = {}) {
  const start = src.indexOf(anchor);
  if (start === -1) {
    throw new Error(
      `source guard anchor not found: ${JSON.stringify(anchor)}. ` +
      'If this was renamed deliberately, update the guard — do not delete it.'
    );
  }

  let searchFrom = start;
  if (skipParams) {
    const paren = src.indexOf('(', start);
    if (paren === -1) throw new Error(`no parameter list after anchor ${anchor}`);
    let pdepth = 0;
    let closed = -1;
    for (let i = paren; i < src.length; i += 1) {
      if (src[i] === '(') pdepth += 1;
      else if (src[i] === ')') {
        pdepth -= 1;
        if (pdepth === 0) { closed = i; break; }
      }
    }
    if (closed === -1) throw new Error(`unbalanced parameter list for ${anchor}`);
    searchFrom = closed;
  }

  const open = src.indexOf('{', searchFrom);
  if (open === -1) throw new Error(`no opening brace after anchor ${anchor}`);

  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces while extracting ${anchor}`);
}

module.exports = { readSource, codeOnly, extractBlock };
