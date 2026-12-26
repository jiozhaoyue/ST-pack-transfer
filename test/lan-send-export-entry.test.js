import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('LAN transfer export-zone entry & send target contract', () => {
  it('getSendTargets in index.js does not exclude export-zone packages', () => {
    const indexSrc = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    const match = indexSrc.match(/async function getSendTargets\(\)\s*\{([\s\S]*?)\n  \}/);
    expect(match).toBeTruthy();
    expect(match[1]).not.toMatch(/zone\s*!==\s*['"]import['"]/);
  });

  it('lanTargets in workbench-view.js includes both import and export selected packages', () => {
    const viewSrc = fs.readFileSync(path.join(ROOT, 'src/ui/workbench-view.js'), 'utf8');
    const match = viewSrc.match(/function lanTargets\(\)\s*\{([\s\S]*?)\n\}/);
    expect(match).toBeTruthy();
    expect(match[1]).not.toMatch(/zone\s*===\s*['"]import['"]/);
  });

  it('renderActions exposes #btn-send-lan and wires it to open transfer panel on lan tab', () => {
    const viewSrc = fs.readFileSync(path.join(ROOT, 'src/ui/workbench-view.js'), 'utf8');
    expect(viewSrc).toContain('id="btn-send-lan"');
    expect(viewSrc).toMatch(/querySelector\('#btn-send-lan'\)\?\.addEventListener\('click',[\s\S]*?state\.transfer\.open\s*=\s*true;[\s\S]*?state\.transfer\.tab\s*=\s*'lan';/);
  });
});
