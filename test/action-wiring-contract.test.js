import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('actions wiring contract (workbench-view -> index.js)', () => {
  it('every actions.lan.<method> called in workbench-view.js is exposed by lanActions in index.js', () => {
    const viewSrc = fs.readFileSync(path.join(ROOT, 'src/ui/workbench-view.js'), 'utf8');
    const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');

    const lanBlockMatch = indexSrc.match(/const lanActions\s*=\s*\{([\s\S]*?)\};/);
    expect(lanBlockMatch).toBeTruthy();
    const lanBlock = lanBlockMatch[1];

    const calledMethods = new Set(
      [...viewSrc.matchAll(/actions\.lan\?\.([A-Za-z0-9_]+)\s*\?\.\s*\(/g)].map((m) => m[1]),
    );
    expect(calledMethods.size).toBeGreaterThan(5);
    for (const method of calledMethods) {
      expect(lanBlock, `lanActions in index.js is missing method: ${method}`).toMatch(
        new RegExp(`\\b${method}\\s*:`),
      );
    }
  });
});
