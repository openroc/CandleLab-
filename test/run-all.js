'use strict';
/**
 * run-all.js — explicit test manifest.
 * New *.test.js files must be registered here so `npm test` picks them up.
 */
const { spawn } = require('node:child_process');
const path = require('node:path');

const MANIFEST = [
  'engine.test.js',
  'market.test.js',
  'server-static.test.js',
  'chart-drag.test.js',
];

const args = ['--test'];
for (const file of MANIFEST) args.push(path.join(__dirname, file));

const child = spawn(process.execPath, args, { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code == null ? 1 : code));
