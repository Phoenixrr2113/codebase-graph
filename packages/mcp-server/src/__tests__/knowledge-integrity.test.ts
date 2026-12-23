import { beforeEach, expect, it, vi } from 'vitest';
import { codeGraphService, closeGraphClient, getGraphClient, getKnowledgeOps, resetKnowledgeOps } from '@codegraph/core';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { searchCode } from '../tools/searchCode';
import { handleKnowledge } from '../personas/knowledge';
import { handleQueryKnowledge, handleStoreRelationship } from '../tools/knowledge';

// Only supply the query embedding. Search and storage use the embedded graph.
vi.mock('@codegraph/plugin-nlp', async importOriginal => ({
  ...await importOriginal<typeof import('@codegraph/plugin-nlp')>(),
  isEmbeddingAvailable: () => true,
  generateEmbedding: async () => ({ embedding: [1, 0, 0] }),
}));

useEmbeddedSandbox(async () => {
  resetKnowledgeOps();
  await closeGraphClient();
});

const edge = { headText: 'Plan', headType: 'Decision', tailText: 'Quartz', tailType: 'Technology', type: 'USES' };
beforeEach(async () => {
  await (await getGraphClient()).ensureIndexes({ embeddingDim: 3 });
  const ops = await getKnowledgeOps();
  await (await getGraphClient()).query('MATCH (n:Entity) DETACH DELETE n');
  await ops.createEntity({ text: 'Plan', type: 'Decision', sampleId: 'east' });
  await ops.createEntity({ text: 'Quartz', type: 'Technology', sampleId: 'west' });
});

it('reports success for an edge that can be read back', async () => {
  expect(await handleStoreRelationship(edge)).toMatchObject({ stored: true });
  expect(await (await getKnowledgeOps()).getRelationships({})).toHaveLength(1);
});

it('reports an error when an endpoint is absent', async () => {
  const result = await handleStoreRelationship({ ...edge, tailText: 'Absent' });
  expect(await (await getKnowledgeOps()).getRelationships({})).toEqual([]);
  expect(result).toHaveProperty('error');
});

it('limits a valid source lookup and returns an empty result for a miss', async () => {
  expect(await handleQueryKnowledge({ source: 'east' })).toMatchObject({ count: 1, entities: [{ text: 'Plan' }] });
  expect(await handleQueryKnowledge({ source: 'north' })).toMatchObject({ count: 0, entities: [] });
});

it('never widens a source lookup when legacy data contains a nested list', async () => {
  const db = await getGraphClient();
  await db.query("MATCH (e:Entity {text:'Plan'}) SET e.sampleIds = ['east',['north']]");
  const result = await handleQueryKnowledge({ source: 'north' });
  // A safe legacy reader can recover the scoped match. Otherwise surface the error.
  if ('error' in result) expect(result.error).toBeTruthy();
  else expect(result).toMatchObject({ count: 1, entities: [{ text: 'Plan' }] });
});

it('intersects a valid source with the requested type', async () => {
  expect(await handleQueryKnowledge({ source: 'east', type: 'Technology' })).toMatchObject({ count: 0, entities: [] });
});

it('retains the advertised source on structured store', async () => {
  const result = await handleKnowledge({ action: 'store', text: 'Window', type: 'Decision', source: 'north' });
  expect(result).toMatchObject({ text: 'Window' });
  expect(await handleKnowledge({ action: 'query_knowledge', source: 'north' }))
    .toMatchObject({ count: 1, entities: [{ text: 'Window' }] });
});

it('preserves two project identities across store, search, resolution, recall, bridges, timeline and dashboard', async () => {
  const db = await getGraphClient();
  const ops = await getKnowledgeOps();
  const type = 'Decision';
  const source = 'notes';
  for (const project of ['east', 'west']) {
    const id = project + '-plan';
    const text = project === 'east' ? 'window' : 'Window';
    await handleKnowledge({ action: 'store', type, source, project, id, text: 'Window' });
    if (text === 'window') await handleKnowledge({ action: 'store', type, source, project, text });
    expect(await handleKnowledge({ action: 'store', ...edge, headText: text, headProject: project, fact: project, source }))
      .toMatchObject({ stored: true });
    await db.query("CREATE (:Function {id:$project, name:'choose'})", { params: { project } });
    expect(await ops.createAboutEdge({ entityText: text, entityType: type, project, targetKey: 'id',
      targetLabel: 'Function', targetValue: project, confidence: 1, method: 'manual' })).toBe(true);
  }
  expect(await handleKnowledge({ action: 'resolve_entities', project: 'east', source })).toMatchObject({ merged: 1, llmCalls: 0 });
  expect(await handleKnowledge({ action: 'query_knowledge', textContains: 'Window', source, type })).toMatchObject({ count: 2 });
  for (const project of ['east', 'west']) {
    const id = project + '-plan';
    const args = { action: 'recall', type, text: 'Window', project };
    expect(await handleKnowledge({ action: 'query_knowledge', type, project, source }))
      .toMatchObject({ count: 1, entities: [{ id, project, verification: 'unverified', origin: 'stated' }] });
    expect(await handleKnowledge(args)).toMatchObject({
      relationships: [{ headId: id, headProject: project, fact: project }],
      bridges: [{ entityId: id, project, targetId: project }],
    });
    expect(await handleKnowledge({ ...args, timeline: true })).toMatchObject({ timeline: [{ headId: id, fact: project }] });
  }
  await db.query("MATCH (e:Entity {text:'Window'}) SET e.embedding=vecf32([1,0,0])");
  const search = await searchCode({ query: 'Window', searchScope: 'knowledge' });
  expect(search.results.map(hit => hit.id).sort()).toEqual(['east-plan', 'west-plan']);
  const selected = await searchCode({ query: 'Window', searchScope: 'knowledge', project: 'east' });
  expect(selected.results).toMatchObject([{ id: 'east-plan', project: 'east' }]);
  expect(await codeGraphService.getEntityWithConnections('east-plan')).toMatchObject({
    entity: { id: 'east-plan', data: { project: 'east' } },
  });
  const graph = await codeGraphService.getFullGraph(100);
  expect(graph.nodes.filter(n => n.displayName === 'Window').map(n => n.id).sort()).toEqual(['east-plan', 'west-plan']);
});

it('K21 rejects normalized calendar overflow before storage', async () => {
  expect(await handleKnowledge({action:'store',...edge,validAt:'2026-02-30T00:00:00Z'})).toHaveProperty('error');
  expect(await (await getKnowledgeOps()).getRelationships({})).toEqual([]);
});

it('K09 K12 returns only matching mention evidence and never answers with a withdrawn assertion',async()=>{
  const ops=await getKnowledgeOps();
  await ops.createEntity({text:'Plan',type:'Person'});
  for(const [i,source] of ['notes','minutes'].entries()){
    await ops.createRelationship({...edge,headType:'Person',type:'SAID',sampleId:'page'+i,source,turnId:'t'+i,validAt:100+100*i,fact:'mention'});
  }
  expect(await handleKnowledge({action:'recall',text:'Plan',source:'minutes',limit:1}))
    .toMatchObject({relationships:[{source:'minutes',turnId:'t1'}]});
  expect(await handleKnowledge({action:'recall',speaker:'Plan',source:'minutes',at:new Date(150).toISOString()}))
    .toMatchObject({count:0});
  await ops.createRelationship({...edge,validAt:100,fact:'wrong'});
  await ops.createRelationship({...edge,validAt:100,correction:true,fact:'right'});
  expect(await handleKnowledge({action:'recall',text:'Plan',type:'Decision',includeExpired:true}))
    .toMatchObject({relationships:[{fact:'right'}]});
});
