'use strict';
/**
 * server-static.test.js — path containment for the static file server.
 *
 * The bug this guards against: the server used to check containment with
 * `filePath.startsWith(PUBLIC_DIR)`, a *string prefix* test. A sibling
 * directory named `public-backup` passes that check, so
 * `GET /../public-backup/secret.txt` used to escape the public root.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { resolveStaticPath } = require('../server/static-path.js');

const ROOT = path.resolve(__dirname, '..', 'public');

test('resolves the index for the root path', () => {
  assert.equal(resolveStaticPath(ROOT, '/'), path.join(ROOT, 'index.html'));
});

test('resolves normal asset paths', () => {
  assert.equal(resolveStaticPath(ROOT, '/js/engine.js'), path.join(ROOT, 'js', 'engine.js'));
  assert.equal(resolveStaticPath(ROOT, '/styles.css'), path.join(ROOT, 'styles.css'));
});

test('rejects traversal through a sibling directory sharing the prefix', () => {
  // The classic bypass of a startsWith() based check.
  assert.equal(resolveStaticPath(ROOT, '/../public-backup/secret.txt'), null);
  assert.equal(resolveStaticPath(ROOT, '/../public_old/secret.txt'), null);
  assert.equal(resolveStaticPath(ROOT, '/../public2/secret.txt'), null);
});

test('rejects plain and encoded traversal', () => {
  assert.equal(resolveStaticPath(ROOT, '/../../etc/passwd'), null);
  assert.equal(resolveStaticPath(ROOT, '/%2e%2e/%2e%2e/etc/passwd'), null);
  assert.equal(resolveStaticPath(ROOT, '/js/../../secret.txt'), null);
  assert.equal(resolveStaticPath(ROOT, '/..\\public-backup\\secret.txt'), null);
});

test('rejects malformed input instead of throwing', () => {
  assert.equal(resolveStaticPath(ROOT, '/%'), null);
  assert.equal(resolveStaticPath(ROOT, '/%zz'), null);
  assert.equal(resolveStaticPath(ROOT, '/a\0b'), null);
  assert.equal(resolveStaticPath(ROOT, ''), null);
  assert.equal(resolveStaticPath(ROOT, null), null);
});

test('percent-encoded names inside the root still resolve', () => {
  assert.equal(resolveStaticPath(ROOT, '/js/engine%2Ejs'), path.join(ROOT, 'js', 'engine.js'));
});
