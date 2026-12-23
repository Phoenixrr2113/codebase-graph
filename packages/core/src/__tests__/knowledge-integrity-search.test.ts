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

it('keeps project ids distinct even with a shared document source in combined search', async () => {
  const ops = createKnowledgeOperations(db);
  for (const project of ['east', 'west']) {
    await ops.createEntity({ text: 'Window', type: 'Decision', project, id: project + '-plan',
      sampleId: 'notes', embedding: [1, 0, 0] });
  }
  const all = await unifiedSearch('item', db, { ...scope, searchScope: 'all' });
  expect(all.results.filter(r => r.name === 'Window').map(r => r.id).sort()).toEqual(['east-plan', 'west-plan']);
  const east = await unifiedSearch('item', db, { ...scope, searchScope: 'all', project: 'east' });
  expect(east.results.filter(r => r.name === 'Window')).toMatchObject([{ id: 'east-plan', project: 'east' }]);
  expect(east.results.some(r => r.name === 'Choice')).toBe(true);
});

it('rechecks linked facts even when the code ranking is cached', async () => {
  const ops = createKnowledgeOperations(db);
  await ops.createEntity({ text: 'Quartz', type: 'Tool' });
  await ops.createRelationship({ headText: 'Choice', headType: 'Decision', tailText: 'Quartz', tailType: 'Tool',
    type: 'USES', fact: 'current' });
  const read = async () => (await unifiedSearch('freshness', db, { searchScope: 'code', skipReranker: true }))
    .results.find(hit => hit.name === 'west')?.properties?.linkedKnowledge;
  expect(await read()).toMatchObject([{ fact: 'current' }]);
  await db.query("MATCH ()-[r:RELATES_TO]->() SET r.forget_after=1");
  expect(await read()).toMatchObject([{ entityText: 'Choice' }]);
  expect(await read()).not.toMatchObject([{ fact: 'current' }]);
});

it('filters paths before the vector pool fills, including a neighboring prefix and a relative path', async () => {
  await db.query(`UNWIND range(1,80) AS i CREATE (f:Function {id:'peer'+toString(i), name:'peer', filePath:'/east-copy/a.ts'})
    SET f.embedding=vecf32([1,0,0])`);
  await db.query("MATCH (f:Function {id:'east'}) SET f.embedding=vecf32([0,1,0])");
  for (const path of ['/east','east']) {
    const hits = await unifiedSearch('boundaries', db, { scope: path, searchScope: 'code', limit: 1, skipReranker: true });
    expect(hits.results.map(hit => hit.name)).toEqual(['east']);
  }
});
