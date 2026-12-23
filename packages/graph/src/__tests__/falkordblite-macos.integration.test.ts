import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createClient } from '../client';

it.runIf(process.platform === 'darwin' && process.arch === 'arm64')(
  'loads the bundled FalkorDB module and reopens its snapshot on Apple silicon',
  async () => {
    const databasePath = await mkdtemp(join(tmpdir(), 'cg-mac-'));
    const open = () => createClient({ driver: 'falkordblite', databasePath, graphName: 'mac' });
    const before = process.env['DYLD_INSERT_LIBRARIES'];
    try {
      const writer = await open();
      try {
        expect(process.env['DYLD_INSERT_LIBRARIES']).toBe(before);
        await writer.query('CREATE (:Marker {value: 27})');
      } finally {
        await writer.close();
      }

      const reader = await open();
      try {
        const result = await reader.query('MATCH (m:Marker) RETURN m.value AS value');
        expect(result.data).toEqual([{ value: 27 }]);
      } finally {
        await reader.close();
      }
    } finally {
      await rm(databasePath, { recursive: true, force: true });
    }
  },
);
