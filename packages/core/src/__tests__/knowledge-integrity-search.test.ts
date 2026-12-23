import { beforeAll, expect, it, vi } from 'vitest';
import { createClient, createKnowledgeOperations, type GraphClient } from '@codegraph/graph';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { unifiedSearch } from '../unifiedSearch';

// Only replace query embedding generation. Both searches use real vector indexes.
vi.mock('@codegraph/plugin-nlp', async importOriginal => ({
  ...await importOriginal<typeof import('@codegraph/plugin-nlp')>(),
  isEmbeddingAvailable: () => true,
  generateEmbedding: async () => ({ embedding: [1, 0, 0] }),
}));

let db: GraphClient;
useEmbeddedSandbox(async () => db?.close());
beforeAll(async () => {
  db = await createClient();
  await db.ensureIndexes({ embeddingDim: 3 });
  await db.query(`
    UNWIND ['east','west'] AS side
    CREATE (f:Function {id:side, name:side, filePath:'/'+side+'/item.ts', startLine:1})
    SET f.embedding = vecf32([1,0,0])
  `);
  const ops = createKnowledgeOperations(db);
  await ops.createEntity({
    text: 'Choice', type: 'Decision', sampleId: 'west-note', embedding: [1, 0, 0],
    properties: { project: 'west' },
  });
  expect(await ops.createAboutEdge({
    entityText: 'Choice', entityType: 'Decision', targetLabel: 'Function',
    targetKey: 'name', targetValue: 'west', method: 'manual', confidence: 1,
  })).toBe(true);
});

const scope = { scopePaths: ['/east'], skipReranker: true };
it('filters direct code candidates by path', async () => {
  const all = await unifiedSearch('item', db, { searchScope: 'code', skipReranker: true });
  expect(all.results.map(r => r.name).sort()).toEqual(['east', 'west']);
  const result = await unifiedSearch('item', db, { ...scope, searchScope: 'code' });
  expect(result.results.map(r => r.name)).toEqual(['east']);
});

it('searches graph-wide knowledge even when code paths are selected', async () => {
  const result = await unifiedSearch('item', db, { ...scope, searchScope: 'knowledge' });
  expect(result.results).toMatchObject([{ name: 'Choice', source: 'knowledge' }]);
});

it('keeps code reached through ABOUT within the selected code paths', async () => {
  const result = await unifiedSearch('item', db, { ...scope, searchScope: 'all' });
  expect(result.results.filter(r => r.source === 'code').map(r => r.name)).toEqual(['east']);
});
