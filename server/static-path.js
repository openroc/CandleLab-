'use strict';
/**
 * static-path.js — safe mapping from a request path to a file on disk.
 *
 * The naive `filePath.startsWith(PUBLIC_DIR)` check is a *string prefix*
 * test, not a *path containment* test: a sibling directory whose name starts
 * with the same prefix (public-backup, public_old, ...) passes it and lets a
 * request escape the public root. Containment has to be decided on the
 * normalized path, relative to the root.
 */

const path = require('path');

/**
 * Resolve a URL pathname to an absolute file path inside `root`.
 *
 * @param {string} root       absolute path of the directory to serve
 * @param {string} pathname   raw URL pathname (may be percent-encoded)
 * @returns {string|null}     absolute path inside root, or null if it escapes
 */
function resolveStaticPath(root, pathname) {
  if (typeof pathname !== 'string' || !pathname) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;                       // malformed percent-encoding
  }
  if (decoded.includes('\0')) return null;

  // Windows accepts backslashes as separators; normalize before resolving.
  decoded = decoded.replace(/\\/g, '/');
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');

  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, rel);

  // Containment check on the normalized, root-relative path.
  const relative = path.relative(rootAbs, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;

  return target;
}

module.exports = { resolveStaticPath };
