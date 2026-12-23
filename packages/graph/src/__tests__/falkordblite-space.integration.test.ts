import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createClient, supportsEmbeddedPlatform } from '../client';

it.runIf(supportsEmbeddedPlatform())(
  'persists a graph across reopens when the database path contains a space',
  async () => {
    const home = await mkdtemp('/tmp/cg-home-');
    const databasePath = join(home, 'my shop', '.codegraph', 'falkordb');
    const open = () => createClient({ driver: 'falkordblite', databasePath, graphName: 'shop' });
    vi.stubEnv('HOME', home);
    try {
      const writer = await open();
      try {
        expect(writer.storage.dataPath).toMatch(new RegExp(`^${home}/\\.codegraph/graphs/[a-f0-9]{12}$`));
        await writer.query('CREATE (:Marker {value: 42})');
      } finally {
        await writer.close();
      }

      const reader = await open();
      try {
        expect(reader.storage.dataPath).toBe(writer.storage.dataPath);
        const result = await reader.query('MATCH (m:Marker) RETURN m.value AS value');
        expect(result.data).toEqual([{ value: 42 }]);
      } finally {
        await reader.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
);
