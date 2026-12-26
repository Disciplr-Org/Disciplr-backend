import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectDocFiles, findDanglingDocPaths } from '../check-doc-paths.mjs';

describe('check-doc-paths', () => {
  it('finds zero dangling source or test file references in repository docs', () => {
    const missing = findDanglingDocPaths();
    assert.deepEqual(
      missing,
      [],
      `Expected no dangling doc paths, found:\n${missing
        .map((m) => `  ${m.doc}:${m.line} -> ${m.refPath}`)
        .join('\n')}`
    );
  });

  it('excludes docs/CONTRIBUTING.md from collection', () => {
    const docs = collectDocFiles();
    assert.ok(!docs.includes('docs/CONTRIBUTING.md'));
    assert.ok(docs.includes('README.md'));
  });

  it('flags missing paths outside fenced code blocks and skips fenced examples', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-doc-paths-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'src', 'real.ts'), 'export {};\n');
      fs.writeFileSync(
        path.join(tmpDir, 'docs', 'sample.md'),
        [
          'Valid ref: `src/real.ts`',
          'Broken ref: `src/missing.ts`',
          '```ts',
          '// Hypothetical example: src/hypothetical.ts',
          '```',
        ].join('\n')
      );

      const missing = findDanglingDocPaths(tmpDir, ['docs/sample.md']);
      assert.equal(missing.length, 1);
      assert.equal(missing[0].doc, 'docs/sample.md');
      assert.equal(missing[0].line, 2);
      assert.equal(missing[0].refPath, 'src/missing.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
