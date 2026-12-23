import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, resolveEmbeddedBinaryPaths } from '@codegraph/graph';
import { expect, it } from 'vitest';
import { indexProject, type IndexProgressState } from '../indexer';

it.runIf(resolveEmbeddedBinaryPaths() !== undefined)(
  'waits for the background index before running a full reindex of the same project',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'cg-index-'));
    const client = await createClient({ driver: 'falkordblite', databasePath: join(root, 'db') });
    try {
      await writeFile(join(root, 'fixture.ts'), 'export function greet(): string { return "hello"; }');
      const phases: string[] = [];
      const track = (name: string) => ({ phase }: IndexProgressState): void => {
        if (phase === 'storage' || phase === 'complete') phases.push(`${name}:${phase}`);
      };
      const options = { client, embeddings: false, gitSync: false } as const;
      const [background, full] = await Promise.all([
        indexProject(root, { ...options, deferEmbeddings: true, onProgress: track('background') }),
        indexProject(root, { ...options, force: true, onProgress: track('full') }),
      ]);
      expect(phases).toEqual(['background:storage', 'background:complete', 'full:storage', 'full:complete']);
      expect(background.success).toBe(true);
      expect(full.success).toBe(true);
      expect(full.stats.files).toBe(1);
      expect(full.stats.entities).toBeGreaterThan(1);
      expect(full.projectId).toBe(background.projectId);
      const result = await client.roQuery('MATCH (:Project)-[:HAS_FILE]->(:File) RETURN count(*) AS files');
      expect(result.data).toEqual([{ files: 1 }]);
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
