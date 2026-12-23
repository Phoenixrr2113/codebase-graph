import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { prepareEmbeddedBinaries, resolveEmbeddedBinaryPaths } from '../drivers/falkordblite';

describe('resolveEmbeddedBinaryPaths', () => {
  it('resolves the provider’s platform package on Apple silicon', () => {
    const resolvePackage = vi.fn().mockReturnValue(
      '/runtime/@falkordblite/darwin-arm64/package.json',
    );

    expect(resolveEmbeddedBinaryPaths('darwin', 'arm64', resolvePackage)).toEqual({
      valkeyServerPath: '/runtime/@falkordblite/darwin-arm64/bin/valkey-server',
      modulePath: '/runtime/@falkordblite/darwin-arm64/bin/falkordb.so',
    });
    expect(resolvePackage).toHaveBeenCalledWith('@falkordblite/darwin-arm64/package.json');
  });

  it('leaves unsupported platforms to the upstream error path', () => {
    const resolvePackage = vi.fn();

    expect(resolveEmbeddedBinaryPaths('win32', 'x64', resolvePackage)).toBeUndefined();
    expect(resolvePackage).not.toHaveBeenCalled();
  });
});

describe('prepareEmbeddedBinaries', () => {
  it.skipIf(process.platform === 'win32')('stages quoted paths and missing execute bits without changing the install', () => {
    const dataPath = mkdtempSync(join(tmpdir(), 'cg-stage-'));
    const dir = mkdtempSync(join(tmpdir(), `User's "test" `));
    const valkeyServerPath = join(dir, 'valkey-server');
    const modulePath = join(dir, 'falkordb.so');
    try {
      symlinkSync(process.execPath, valkeyServerPath);
      writeFileSync(modulePath, 'module', { mode: 0o444 });
      const staged = prepareEmbeddedBinaries({ valkeyServerPath, modulePath }, dataPath);
      if (!staged) throw new Error('Expected private staging');
      try {
        expect(staged.paths.modulePath).not.toMatch(/[\s'"]/);
        expect(readFileSync(staged.paths.modulePath, 'utf8')).toBe('module');
        expect(statSync(staged.paths.modulePath).mode & 0o100).toBe(0o100);
        expect(statSync(modulePath).mode & 0o100).toBe(0);
      } finally {
        staged.cleanup();
      }
      expect(existsSync(staged.paths.valkeyServerPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataPath, { recursive: true, force: true });
    }
  });
});
