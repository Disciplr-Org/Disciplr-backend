#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const PATH_REGEX = /\b((?:src|api|apilib|db|scripts|shared)\/[A-Za-z0-9_.\-\/]+\.(?:ts|mjs|cjs|js))\b/g;

const EXCLUDED_DOCS = new Set(['docs/CONTRIBUTING.md']);

/**
 * Collect markdown files in README.md, docs/*.md, and docs/runbooks/*.md
 * excluding docs/CONTRIBUTING.md.
 */
export function collectDocFiles(rootDir = DEFAULT_ROOT) {
  const files = [];
  const readme = path.join(rootDir, 'README.md');
  if (fs.existsSync(readme)) {
    files.push('README.md');
  }

  for (const dir of ['docs', 'docs/runbooks']) {
    const absDir = path.join(rootDir, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir).sort()) {
      if (!entry.endsWith('.md')) continue;
      const rel = `${dir}/${entry}`;
      if (EXCLUDED_DOCS.has(rel)) continue;
      files.push(rel);
    }
  }

  return files;
}

/**
 * Find dangling source/test file references in markdown files.
 * Skips fenced code blocks (which may contain hypothetical examples).
 */
export function findDanglingDocPaths(rootDir = DEFAULT_ROOT, docFiles = collectDocFiles(rootDir)) {
  const missing = [];

  for (const relDoc of docFiles) {
    const absDoc = path.join(rootDir, relDoc);
    const content = fs.readFileSync(absDoc, 'utf8');
    const lines = content.split(/\r?\n/);
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      let match;
      PATH_REGEX.lastIndex = 0;
      while ((match = PATH_REGEX.exec(line)) !== null) {
        const refPath = match[1];
        const absRef = path.join(rootDir, refPath);
        if (!fs.existsSync(absRef)) {
          missing.push({
            doc: relDoc,
            line: i + 1,
            refPath,
          });
        }
      }
    }
  }

  return missing;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const missing = findDanglingDocPaths();
  if (missing.length > 0) {
    console.error(`Found ${missing.length} dangling doc path reference(s):`);
    for (const item of missing) {
      console.error(`  ${item.doc}:${item.line} -> ${item.refPath}`);
    }
    process.exit(1);
  }
  console.log('All doc path references resolved successfully.');
}
