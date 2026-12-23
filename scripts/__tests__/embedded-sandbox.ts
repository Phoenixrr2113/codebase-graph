import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterAll, beforeAll, vi } from 'vitest';

/** Isolate both explicit connections and the core singleton, including config discovery. */
export function useEmbeddedSandbox(close: () => Promise<void>): void {
  const cwd = process.cwd();
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(tmpdir() + '/kg-');
    process.chdir(root);
    vi.stubEnv('HOME', root);
    vi.stubEnv('CODEGRAPH_DRIVER', 'falkordblite');
    vi.stubEnv('CODEGRAPH_DB_PATH', root + '/db');
    vi.stubEnv('CODEGRAPH_DATA_DIR', root + '/data');
    vi.stubEnv('CODEGRAPH_EMBEDDING_PROVIDER', 'none');
  });
  afterAll(async () => {
    try {
      await close();
    } finally {
      process.chdir(cwd);
      vi.unstubAllEnvs();
      if (root) await rm(root, { recursive: true, force: true });
    }
  });
}
