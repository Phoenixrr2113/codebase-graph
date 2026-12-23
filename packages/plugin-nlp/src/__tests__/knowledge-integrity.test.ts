import { beforeAll, beforeEach, expect, it } from 'vitest';
import { createClient, createKnowledgeOperations, type GraphClient, type KnowledgeOperations } from '@codegraph/graph';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { resolveEntities } from '../entity-resolution';
import { chunkConversation } from '../conversation';
import { ingestConversation } from '../extract-and-store';
import { makeToolCallModel } from './helpers/mock-tool-call-model';

const timestamp = '2024-02-03T10:30:00.000Z';
const source = 'turn-17';
const text = `[${timestamp}] Lee: Plan uses Quartz. I oppose this choice.`;
const extractor = {
  languageModel: makeToolCallModel({
    entities: [{ text: 'Plan', type: 'Decision' }, { text: 'Quartz', type: 'Technology' }],
    relationships: [{ headText: 'Plan', tailText: 'Quartz', type: 'USES' }],
  }),
};
let db: GraphClient;
let ops: KnowledgeOperations;
useEmbeddedSandbox(async () => db?.close());
beforeAll(async () => {
  db = await createClient();
  await db.ensureIndexes();
  ops = createKnowledgeOperations(db);
});
beforeEach(async () => {
  await db.query('MATCH (n:Entity) DETACH DELETE n');
  const result = await ingestConversation(text, ops, { source, format: 'timestamped', resolve: false, extractor });
  expect(result).toMatchObject({ totalEpisodes: 1, entities: 2, relationships: 1, speakers: ['Lee'] });
});

it('parses the original time and speaker before storage', () => {
  expect(chunkConversation(text).episodes).toMatchObject([{ timestamp, speaker: 'Lee', index: 0 }]);
});

it('keeps the provided single-turn source searchable', async () => {
  const matches = await ops.searchEntitiesBySource(source);
  expect(matches.map(e => e.text).sort()).toEqual(['Lee', 'Plan', 'Quartz']);
});

it('dates extracted and speaker edges to the original turn', async () => {
  const result = await db.roQuery('MATCH ()-[r:RELATES_TO]->() RETURN r.valid_at AS start');
  expect(result.data).toEqual(Array(3).fill({ start: Date.parse(timestamp) }));
});

it('records mentions without attributing approval or ownership to the speaker', async () => {
  const mentions = await ops.getEntitiesBySpeaker('Lee');
  expect(mentions.map(m => m.fact).sort()).toEqual(['Lee mentioned Plan', 'Lee mentioned Quartz']);
  const edges = await ops.getRelationships({ entityText: 'Lee' });
  expect(edges.map(r => r.relationType)).toEqual(['SAID', 'SAID']);
});

it('retains the extraction score on a grounded relationship', async () => {
  const claim = (await ops.getRelationships({ relationType: 'USES' }))[0];
  expect(claim).toMatchObject({ headText: 'Plan', tailText: 'Quartz', confidence: 0.9 });
});

it('distinguishes an unverified extraction from checked evidence with equal confidence', async () => {
  await ops.createRelationship({
    headText: 'Plan', headType: 'Decision', tailText: 'Quartz', tailType: 'Technology',
    type: 'REQUIRES', confidence: 0.9, sampleId: 'check-1',
    properties: { verification: 'verified', evidence: 'check-1' },
  });
  const results = await ops.getRelationships({ entityText: 'Plan' });
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ relationType: 'USES', verification: 'unverified' }),
    expect.objectContaining({ relationType: 'REQUIRES', verification: 'verified' }),
  ]));
});

it('leaves unrelated decisions alone when resolving a specific source', async () => {
  await ops.createEntity({ text: 'Window', type: 'Decision', sampleId: 'east' });
  await ops.createEntity({ text: 'window', type: 'Decision', sampleId: 'west' });
  const result = await resolveEntities(ops, { sampleIdFilter: 'east' });
  expect.soft(result.merged).toBe(0);
  expect(await ops.searchEntitiesBySource('east')).toMatchObject([{ text: 'Window' }]);
  expect(await ops.searchEntitiesBySource('west')).toMatchObject([{ text: 'window' }]);
});

it('retains structured turn identity and distinguishes unknown time from ingestion time', async () => {
  await db.query('MATCH (n:Entity) DETACH DELETE n');
  const result = await ingestConversation('', ops, { turns: [
    { id: 'one', text: 'Plan uses Quartz.', speaker: 'Lee' },
  ], source: 'minutes', project: 'east', resolve: false, extractor });
  expect(result.unknownTimeTurns).toEqual(['one']);
  expect(result.outcomes).toHaveLength(6);
  expect(result.outcomes?.every(row => row.turnId === 'one' && row.stored)).toBe(true);
  const facts = await ops.getRelationships({ project: 'east' });
  expect(facts).toHaveLength(3);
  for (const fact of facts) expect(fact).toMatchObject({
    headProject: 'east', tailProject: 'east', turnId: 'one', validAt: null, source: 'minutes',
    origin: 'extracted', verification: 'unverified',
  });
});

it('K14 does not infer uniqueness from 500 symbols', async () => {
  const {linkEntitiesToCode} = await import('../bridge-linker');
  const item = {text:'prepareWidget',type:'CodeEntity'};
  await ops.createEntity(item);
  await db.query("UNWIND range(1,501) AS i CREATE (:Function {id:'s'+toString(i),name:'prepareWidget',filePath:'item'+toString(i)})");
  const first = await db.roQuery<{id:string}>('MATCH (n:Function) RETURN n.id AS id LIMIT 500');
  await db.query("MATCH (n:Function) WHERE n.id IN $ids SET n.name='other'",{params:{ids:first.data.slice(1).map(x=>x.id)}});
  expect((await linkEntitiesToCode([item],db,ops)).linked).toBe(0);
});

it('leaves shared aliases alone during scoped resolution', async () => {
  for (const project of ['east','west','']) for (const text of ['Brand','brand'])
    await ops.createEntity({text,type:'T',project,sampleId:'label'});
  const result = await resolveEntities(ops,{project:'east',sampleIdFilter:'label'});
  expect(result.merges.map(m=>m.project)).toEqual(['east']);
  expect(await ops.searchEntitiesBySource('label')).toHaveLength(5);
});

it('rejects a nonexistent calendar day in structured and timestamped turns',async()=>{
  const time='2026-02-30T00:00:00Z';
  await expect(ingestConversation('',ops,{source,turns:[{id:'bad',text,time}],extractor})).rejects.toThrow(/date|time/);
  expect(()=>chunkConversation('['+time+'] Lee: Plan uses Quartz.',{format:'timestamped'})).toThrow(/date/);
});
