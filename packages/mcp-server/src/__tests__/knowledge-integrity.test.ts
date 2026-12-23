import { beforeEach, expect, it } from 'vitest';
import { closeGraphClient, getGraphClient, getKnowledgeOps, resetKnowledgeOps } from '@codegraph/core';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { handleKnowledge } from '../personas/knowledge';
import { handleQueryKnowledge, handleStoreRelationship } from '../tools/knowledge';

useEmbeddedSandbox(async () => {
  resetKnowledgeOps();
  await closeGraphClient();
});

const edge = { headText: 'Plan', headType: 'Decision', tailText: 'Quartz', tailType: 'Technology', type: 'USES' };
beforeEach(async () => {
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
