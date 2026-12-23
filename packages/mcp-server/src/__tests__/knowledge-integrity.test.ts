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
  await (await getGraphClient()).ensureIndexes({ embeddingDim: 3, allowEmbeddingMigration:true });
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

it('R2-01 R2-11 R2-13 refuses global work and narrows writes and code links',async()=>{
  const db=await getGraphClient(),ops=await getKnowledgeOps();
  for (const project of ['east','west']) {
    await ops.createEntity({text:'Plan',type:'Decision',project});
    await ops.createEntity({text:'Quartz',type:'Technology',project});
    await db.query('CREATE (:Function {id:$project,name:$project})',{params:{project:'target-'+project}});
    expect(await ops.createAboutEdge({entityText:'Plan',entityType:'Decision',project,targetLabel:'Function',targetKey:'id',
      targetValue:'target-'+project,method:'manual',confidence:1})).toBe(true);
    expect(await handleKnowledge({action:'store',...edge,project,source:project,fact:project})).toMatchObject({stored:true});
  }
  for(const input of [{...edge,tailProject:'west'},{...edge,type:undefined}])
    expect(await handleKnowledge({action:'store',...input,project:'east'})).toHaveProperty('error');
  expect(await ops.getRelationships({includeInvalidated:true})).toHaveLength(2);
  const args={action:'recall',type:'Decision',text:'Plan'};
  expect(await handleKnowledge({...args,source:'east'})).toMatchObject({bridges:[{targetId:'target-east'}]});
  expect(await handleKnowledge({...args,source:'missing'})).toMatchObject({bridges:[],relationships:[]});
  await db.query('MATCH (e:Entity) SET e.relevanceScore=0.05');
  for (const action of ['decay_and_prune','get_knowledge_stats'])
    expect(await handleKnowledge({action,project:'east',prune:true})).toHaveProperty('error');
  expect(await ops.searchEntities({})).toHaveLength(6);
});

it('R2-14 R2-15 R2-17 combines recall filters, falls back offline and names the bad turn',async()=>{
  const args={action:'recall',type:'Decision'};
  expect(await handleKnowledge({...args,speaker:'Nobody'})).toMatchObject({count:0});
  expect(await handleKnowledge({...args,relationType:'NONE'})).toMatchObject({relationshipCount:0});
  const nlp=await import('@codegraph/plugin-nlp');
  const offline=vi.spyOn(nlp,'isEmbeddingAvailable').mockReturnValue(false);
  try {
    expect(await handleKnowledge({...args,semanticQuery:'Plan',textContains:'Plan'})).toMatchObject({count:1});
  } finally {offline.mockRestore();}
  for(const action of ['store','ingest_conversation']) expect(await handleKnowledge({action,turns:[
    {id:'one',text:'ok'},{id:'two',text:'bad',time:'2025-02-30'},
  ]})).toMatchObject({error:expect.stringMatching(/turn 2/i)});
});

it('reports only the proof of the selected mention, even with a verified target', async () => {
  const ops = await getKnowledgeOps();
  await ops.createEntity({text:'Lee',type:'Person'});
  await ops.createEntity({text:'Plan',type:'Decision',sampleId:'other',verification:'verified',evidence:'receipt'});
  await ops.createRelationship({headText:'Lee',headType:'Person',type:'SAID',tailText:'Plan',tailType:'Decision',source:'notes',fact:'trial'});
  const reply=await handleKnowledge({action:'recall',speaker:'Lee',source:'notes'});
  expect(reply).toMatchObject({entities:[{fact:'trial',verification:'unverified',sampleIds:['notes']}]});
  expect(JSON.stringify(reply)).not.toContain('receipt');
});

it('refuses every unsupported maintenance argument before decay or deletion',async()=>{
  const db=await getGraphClient();
  await db.query('MATCH (n:Entity) SET n.relevanceScore=0.3,n.lastAccessedAt=1');
  for(const extra of [{source:'east'},{type:'Decision'},{extract:false},{limit:1},{unknown:0},{prune:'false'},{decayRate:-1},{minAge:-1},{minRelevance:2}]){
    expect(await handleKnowledge({action:'decay_and_prune',prune:true,minRelevance:0.9,...extra})).toHaveProperty('error');
  }
  expect((await db.roQuery('MATCH (n:Entity) RETURN n.relevanceScore AS score')).data).toEqual([{score:0.3},{score:0.3}]);
});

it('stores code references, waits for unique matches and resolves them on refresh',async()=>{
  const {writeFile,mkdir}=await import('node:fs/promises');
  const {indexProject}=await import('@codegraph/core');
  const root=process.cwd()+'/example';
  await mkdir(root);
  const db=await getGraphClient();
  const code={project:'example',path:'a.ts',symbol:'limit'};
  const write={action:'store',...edge,reason:'Capacity',fact:'Cap 10',code};
  expect(await handleKnowledge(write)).toMatchObject({stored:true,code:{status:'pending'}});
  const refresh=()=>indexProject(root,{client:db,force:true,gitSync:false,embeddings:false});
  await writeFile(root+'/a.ts','class A {limit(){}}\nclass B {limit(){}}');
  await refresh();
  expect(await handleKnowledge({...write,requestId:'retry'})).toMatchObject({code:{status:'pending',reason:expect.stringMatching(/ambiguous/i)}});
  await writeFile(root+'/a.ts','export function limit(){}');
  expect((await refresh()).success).toBe(true);
  expect(await handleKnowledge({action:'recall',text:'Plan',type:'Decision'})).toMatchObject({
    relationships:[{reason:'Capacity'}],bridges:[{targetValue:'limit',path:root+'/a.ts'}],
  });
  expect(await handleKnowledge({action:'store',text:'Plan',type:'Decision',code:{project:'example',path:'a.ts'}}))
    .toMatchObject({code:{status:'linked'}});
});

it('pages compact MCP answers and accepts their short versions on corrections',async()=>{
  const {knowledgeReply}=await import('../knowledge-reply');
  const ops=await getKnowledgeOps();
  for(let i=0;i<4;i++) await ops.createRelationship({...edge,source:'s'+i,fact:'rule',validAt:100+i});
  const read={action:'recall',text:'Plan',type:'Decision',limit:1};
  const full=await handleKnowledge(read);
  const compact=knowledgeReply(full,false);
  expect(compact).not.toMatch(/headId|endpoints|\n|_meta/);
  expect(JSON.parse(compact)).toMatchObject({relationships:[{tail:'Quartz',source:'s3',proofs:[{source:'s3',version:expect.any(String)},{source:'s2',version:expect.any(String)}],moreProofs:2,moreSources:2}]});
  expect(JSON.parse(knowledgeReply(full,true)).relationships[0].proofs).toHaveLength(4);
  const version=JSON.parse(compact).relationships[0].version;
  expect(version).toMatch(/^[a-f0-9]{12}$/);
  expect(await handleKnowledge({action:'store',...edge,correction:true,replaces:version,fact:'updated'})).toMatchObject({stored:true});
  expect(await ops.getRelationships({})).toMatchObject([{fact:'updated'}]);
  for(const args of [{timeline:true},{includeHistory:true}]) {
    expect(await handleKnowledge({...read,...args,offset:2})).toMatchObject({remaining:2,nextOffset:3});
  }
  expect(await handleKnowledge({action:'query_knowledge',limit:1})).toMatchObject({remaining:1,nextOffset:1});
});

it('keeps unverified and withdrawn status in compact history', async () => {
  const {knowledgeReply}=await import('../knowledge-reply');
  const ops=await getKnowledgeOps();
  await ops.createRelationship({...edge,fact:'old'});
  await ops.createRelationship({...edge,fact:'new',correction:true});
  const full=await handleKnowledge({action:'recall',text:'Plan',timeline:true});
  expect(JSON.parse(knowledgeReply(full,false)).timeline).toContainEqual(
    expect.objectContaining({fact:'old',verified:false,withdrawn:true}));
});

it('refuses unrecognized and unsupported arguments by name',async()=>{
  for(const args of [{action:'get_knowledge_stats',source:'bad'},{action:'store',text:'Plan',type:'Decision',sorce:'bad'}]){
    expect(await handleKnowledge(args)).toMatchObject({error:expect.stringContaining('source' in args?'source':'sorce')});
  }
});

it('stores a decision even without a unique code project',async()=>{
  expect(await handleKnowledge({action:'store',text:'New',type:'Decision',code:{path:'file.ts'}}))
    .toMatchObject({stored:true,code:{status:'error'}});
  expect((await (await getKnowledgeOps()).searchEntities({textContains:'New'}))).toHaveLength(1);
});
