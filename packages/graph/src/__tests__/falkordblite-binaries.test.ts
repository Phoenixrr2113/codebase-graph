import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { prepareEmbeddedLauncher, resolveEmbeddedBinaryPaths } from '../drivers/falkordblite';

describe('resolveEmbeddedBinaryPaths', () => {
  it('resolves the pinned direct platform package on Apple silicon', () => {
    const resolvePackage = vi.fn().mockReturnValue(
      '/runtime/@falkordblite/darwin-arm64/package.json',
    );

    expect(resolveEmbeddedBinaryPaths('darwin', 'arm64', resolvePackage)).toEqual({
      redisServerPath: '/runtime/@falkordblite/darwin-arm64/bin/redis-server',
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

describe('prepareEmbeddedLauncher', () => {
  it.each([['linux', 'x64'], ['darwin', 'x64'], ['win32', 'arm64']] as const)(
    'keeps the original server on %s-%s',
    (platform, arch) => {
      const paths = { redisServerPath: '/bin/redis-server', modulePath: '/bin/falkordb.so' };
      expect(prepareEmbeddedLauncher(paths, platform, arch)).toBeUndefined();
    },
  );

  it.skipIf(process.platform === 'win32')('keeps quoted paths literal and restores execute permission privately', () => {
    const dir = mkdtempSync(join(tmpdir(), `User's "test" $(false) `));
    const redisServerPath = join(dir, 'redis-server');
    const modulePath = join(dir, 'falkordb.so');
    try {
      symlinkSync(process.execPath, redisServerPath);
      writeFileSync(modulePath, 'module', { mode: 0o444 });
      const launcher = prepareEmbeddedLauncher(
        { redisServerPath, modulePath }, 'darwin', 'arm64', '/usr/lib/libSystem.B.dylib',
      );
      if (!launcher) throw new Error('Missing Apple silicon launcher');
      try {
        const config = join(dir, 'redis.conf');
        const output = execFileSync(launcher.paths.redisServerPath, [
          '-p', 'JSON.stringify([process.env.DYLD_INSERT_LIBRARIES, process.argv[1]])', config,
        ], { encoding: 'utf8' });
        expect(JSON.parse(output)).toEqual([
          '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation:/usr/lib/libSystem.B.dylib',
          config,
        ]);
        expect(launcher.paths.modulePath).not.toMatch(/[\s'"]/);
        expect(readFileSync(launcher.paths.modulePath, 'utf8')).toBe('module');
        expect(statSync(launcher.paths.modulePath).mode & 0o100).toBe(0o100);
        expect(statSync(modulePath).mode & 0o100).toBe(0);
      } finally {
        launcher.cleanup();
      }
      expect(existsSync(launcher.paths.redisServerPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
