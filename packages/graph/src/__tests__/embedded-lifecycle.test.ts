/**
 * Embedded driver lifecycle: shutdown ownership and the startup budget.
 *
 * connect() removes the wrapper's SIGINT/SIGTERM handlers so they cannot stop
 * Valkey before our client disconnects. That is only safe if we put our own
 * handlers in their place, because a process killed by a signal never runs its
 * 'exit' handlers, and the spawned valkey-server would outlive us.
 */

import { describe, it, expect } from 'vitest';
import { resolveStartupTimeout } from '../drivers/falkordblite';
import { embeddedConnectionHint, embeddedConnectionMessage } from '../client';

describe('resolveStartupTimeout', () => {
  const noSnapshot = (): number | undefined => undefined;
  const snapshotOf = (bytes: number) => (): number => bytes;

  it('uses the floor when there is no snapshot to load', () => {
    expect(resolveStartupTimeout('/data', {}, noSnapshot)).toBe(30_000);
  });

  it('grows with snapshot size', () => {
    const small = resolveStartupTimeout('/data', {}, snapshotOf(5 * 1024 * 1024));
    const large = resolveStartupTimeout('/data', {}, snapshotOf(200 * 1024 * 1024));
    expect(large).toBeGreaterThan(small);
  });

  it('allows well over the 18.7s a 52MB snapshot actually took', () => {
    const budget = resolveStartupTimeout('/data', {}, snapshotOf(52 * 1024 * 1024));
    expect(budget).toBeGreaterThan(18_700);
  });

  it('caps the budget so a broken start still fails in reasonable time', () => {
    const budget = resolveStartupTimeout('/data', {}, snapshotOf(10_000 * 1024 * 1024));
    expect(budget).toBe(300_000);
  });

  it('honours an explicit override', () => {
    const budget = resolveStartupTimeout(
      '/data',
      { CODEGRAPH_DB_STARTUP_TIMEOUT_MS: '90000' },
      snapshotOf(5 * 1024 * 1024),
    );
    expect(budget).toBe(90_000);
  });

  it('ignores an unusable override rather than starting with no budget', () => {
    for (const value of ['0', '-1', 'soon', '']) {
      const budget = resolveStartupTimeout(
        '/data',
        { CODEGRAPH_DB_STARTUP_TIMEOUT_MS: value },
        noSnapshot,
      );
      expect(budget).toBe(30_000);
    }
  });
});

describe('embeddedConnectionHint', () => {
  it('points at the startup budget when the server ran out of time', () => {
    const hint = embeddedConnectionHint('valkey-server did not become ready within 10000ms');
    expect(hint).toContain('CODEGRAPH_DB_STARTUP_TIMEOUT_MS');
    expect(hint).not.toContain('pnpm add falkordblite');
  });

  it('surfaces the Apple silicon loader diagnostic and gives a usable fallback', () => {
    const cause = "dlopen(...): not a mach-o file";
    const log = [
      'valkey-server exited with code 1 before becoming ready.',
      `# Module /tmp/falkordb.so failed to load: ${cause}`,
      "# Can't load module from /tmp/falkordb.so: server aborting",
    ].join('\n');
    const message = embeddedConnectionMessage(log, 'darwin', 'arm64');
    expect(message).toBe(`FalkorDB module failed to load: ${cause}`);
    expect(embeddedConnectionHint(message)).toContain('CODEGRAPH_DRIVER=falkordb');
    expect(embeddedConnectionMessage(log, 'linux', 'x64')).toBe(log);
  });

  it('explains an incompatible snapshot without suggesting a reinstall', () => {
    const message = embeddedConnectionMessage("stdout: startup\n# Can't handle RDB format version 12\n# Fatal error loading the DB");
    expect(message).toBe("Can't handle RDB format version 12");
    expect(embeddedConnectionHint(message)).toContain('CODEGRAPH_DB_PATH');
  });

  it('still suggests installing when the package is the problem', () => {
    const hint = embeddedConnectionHint("Cannot find module 'falkordblite'");
    expect(hint).toContain('pnpm add falkordblite');
  });
});
