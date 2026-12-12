#!/usr/bin/env node
/**
 * Guard the documented environment surface:
 *  - every VITE_* variable read under apps/<app>/src must appear in that app's
 *    .env.example
 *  - every FastAPI Settings field must appear as an UPPER_SNAKE key in the
 *    root .env.example
 *
 * Exit 1 with a readable list so CI fails before a deploy misses a variable.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const errors = [];

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const envKey = (field) => field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

const rootExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
const rootKeys = new Set(
  rootExample
    .split(/\r?\n/)
    .map((line) => /^([A-Z][A-Z0-9_]*)='?/.exec(line.trim())?.[1])
    .filter(Boolean),
);

for (const app of fs.readdirSync(path.join(root, 'apps'))) {
  const src = path.join(root, 'apps', app, 'src');
  if (!fs.existsSync(src)) continue;
  const examplePath = path.join(root, 'apps', app, '.env.example');
  const example = fs.existsSync(examplePath) ? fs.readFileSync(examplePath, 'utf8') : '';
  const used = new Set();
  for (const file of walk(src)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/VITE_[A-Z0-9_]+/g)) used.add(match[0]);
  }
  for (const key of used) {
    if (!example.includes(key)) {
      errors.push(`apps/${app}: ${key} is read in src but missing from .env.example`);
    }
  }
}

const config = fs.readFileSync(path.join(root, 'services/api/app/core/config.py'), 'utf8');
const classStart = config.indexOf('class Settings');
const classBody = config.slice(classStart, config.indexOf('settings = Settings()'));
for (const match of classBody.matchAll(/^\s{4}([a-z][a-z0-9_]*)\s*:/gm)) {
  const key = envKey(match[1]);
  if (!rootKeys.has(key)) {
    errors.push(`services/api: settings.${match[1]} has no ${key} entry in .env.example`);
  }
}

if (errors.length > 0) {
  for (const error of errors) console.log(`::error::${error}`);
  process.exit(1);
}
console.log('Environment examples cover every VITE_* read and API setting.');
