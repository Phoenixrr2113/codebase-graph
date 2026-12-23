import { beforeAll, beforeEach, expect, it } from 'vitest';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { createClient, type GraphClient } from '../client';
import { createKnowledgeOperations, type KnowledgeOperations } from '../knowledge-operations';

let db: GraphClient;
let ops: KnowledgeOperations;
useEmbeddedSandbox(async () => db?.close());
beforeAll(async () => {
  db = await createClient();
  await db.ensureIndexes({ embeddingDim: 3 });
  ops = createKnowledgeOperations(db);
});

const head = { text: 'Plan', type: 'Decision' };
const tail = { text: 'Quartz', type: 'Technology' };
const edge = {
  headText: head.text, headType: head.type, tailText: tail.text, tailType: tail.type,
  type: 'USES', fact: 'trial', sampleId: 'note-1', validAt: 100,
};
const current = () => ops.getRelationships({ entityText: head.text });
const rows = async (query: string) => (await db.roQuery(query)).data;
beforeEach(async () => {
  await db.query('MATCH (n) DETACH DELETE n');
  await ops.createEntity({ ...head, sampleId: 'note-1' });
  await ops.createEntity(tail);
});

it('opens embedded storage and reads persisted identities without a server URL', async () => {
  expect(db.storage.driver).toBe('falkordblite');
  await db.close();
  db = await createClient();
  ops = createKnowledgeOperations(db);
  expect(await ops.searchEntities({ type: head.type })).toMatchObject([{ id: 'Entity:Decision:Plan' }]);
});

it('keeps unscoped identity and shares a technology across sources', async () => {
  expect(await ops.createEntity({ ...tail, id: 'alternate', sampleId: 'note-2' })).toBe('Entity:Technology:Quartz');
  expect(await ops.searchEntities({ type: tail.type })).toHaveLength(1);
});

it('keeps project decisions separate even when titles match', async () => {
  for (const project of ['east', 'west']) {
    const decision = { text: 'Schedule', type: 'Decision', project, id: project, properties: { project } };
    await ops.createEntity(decision);
  }
  expect(await rows("MATCH (n:Entity {text:'Schedule'}) RETURN n.id AS id, n.properties AS props ORDER BY id"))
    .toEqual(['east', 'west'].map(project => ({ id: project, props: JSON.stringify({ project }) })));
});

it('retries one assertion without creating another edge', async () => {
  await ops.createRelationship({...edge,requestId:'once'});
  await ops.createRelationship({...edge,requestId:'once'});
  expect(await ops.getEntityTimeline('Plan')).toHaveLength(1);
  expect(await current()).toMatchObject([{ fact: 'trial' }]);
});

it('supersedes a changed fact and keeps the previous interval', async () => {
  await ops.createRelationship(edge);
  await ops.createRelationship({ ...edge, fact: 'adopted', validAt: 200, sampleId: 'note-2' });
  expect(await ops.queryAtPointInTime(199)).toMatchObject([{ fact: 'trial' }]);
  expect.soft(await current()).toMatchObject([{ fact: 'adopted' }]);
  expect(await ops.getEntityTimeline(head.text)).toMatchObject([
    { fact: 'trial', invalidAt: 200 }, { fact: 'adopted', validAt: 200 },
  ]);
});

it('reactivates without reopening the closed interval', async () => {
  await ops.createRelationship(edge);
  expect(await ops.invalidateRelationship(head.text, head.type, tail.text, tail.type, edge.type)).toBe(true);
  expect(await current()).toEqual([]);
  await ops.createRelationship({ ...edge, validAt: Date.now(), sampleId: 'note-2' });
  expect.soft(await current()).toMatchObject([{ fact: 'trial' }]);
  expect(await ops.getEntityTimeline(head.text)).toMatchObject([{ isActive: false }, { isActive: true }]);
});

it('does not count a batch row with an absent endpoint as stored', async () => {
  const result = await ops.importEntitiesAndRelationships([], [{ ...edge, tailText: 'Missing' }], 'batch');
  expect(await current()).toEqual([]);
  expect(result.relationships).toBe(0);
});

it('finds a single source by prefix and excludes unrelated sources', async () => {
  expect(await ops.searchEntitiesBySource('note-')).toMatchObject([head]);
  expect(await ops.searchEntitiesBySource('absent')).toEqual([]);
});

it('appends flat entity sources and can search the second source', async () => {
  await ops.createEntity({ ...head, sampleId: 'note-2' });
  expect.soft(await rows("MATCH (e:Entity {text:'Plan'}) RETURN e.sampleIds AS ids"))
    .toEqual([{ ids: ['note-1', 'note-2'] }]);
  expect(await ops.searchEntitiesBySource('note-2')).toMatchObject([head]);
});

it.each(['direct', 'batch'])('records the first relationship source once via %s', async mode => {
  if (mode === 'direct') await ops.createRelationship(edge);
  else await ops.importEntitiesAndRelationships([], [edge], 'batch');
  expect(await rows('MATCH ()-[r:RELATES_TO]->() RETURN r.sampleIds AS ids')).toEqual([{ ids: ['note-1'] }]);
});

const link = {
  entityText: head.text, entityType: head.type, targetLabel: 'Function',
  targetKey: 'name', targetValue: 'prepare', confidence: 1, method: 'manual' as const,
};
it('links an unambiguous function', async () => {
  await db.query("CREATE (:Function {name:'prepare', filePath:'east.ts'})");
  expect(await ops.createAboutEdge(link)).toBe(true);
  expect(await ops.getAboutEdgesForEntity(head.text, head.type)).toHaveLength(1);
});

it('declines an ambiguous function name without creating links', async () => {
  await db.query("UNWIND ['east.ts','west.ts'] AS p CREATE (:Function {name:'prepare',filePath:p})");
  expect.soft(await ops.createAboutEdge(link)).toBe(false);
  expect(await ops.getAboutEdgesForEntity(head.text, head.type)).toEqual([]);
});

it('honors the start and invalidation boundaries in historical lookup', async () => {
  await ops.createRelationship({ ...edge, invalidAt: 200 });
  expect(await ops.queryAtPointInTime(99)).toEqual([]);
  expect(await ops.queryAtPointInTime(100)).toHaveLength(1);
  expect(await ops.queryAtPointInTime(200)).toEqual([]);
});

it('hides a scheduled fact until its start', async () => {
  await ops.createRelationship({ ...edge, validAt: Date.now() + 86400000 });
  expect(await current()).toEqual([]);
});

it('hides forgotten facts by default and preserves explicit history', async () => {
  await ops.createRelationship({ ...edge, forgetAfter: new Date(200).toISOString() });
  expect(await current()).toEqual([]);
  expect(await ops.getRelationships({ entityText: head.text, includeExpired: true })).toHaveLength(1);
});

it.each(['forget_after', 'expired_at'])('respects %s in historical queries and timeline status', async field => {
  await ops.createRelationship(edge);
  await db.query(`MATCH ()-[r:RELATES_TO]->() SET r.${field} = 200`);
  expect(await ops.queryAtPointInTime(199)).toHaveLength(1);
  expect.soft(await ops.queryAtPointInTime(200)).toEqual([]);
  expect(await ops.getEntityTimeline(head.text)).toMatchObject([{ isActive: false }]);
});

it('applies forgetting to relation-only reads too', async () => {
  await ops.createRelationship({ ...edge, forgetAfter: new Date(200).toISOString() });
  expect(await ops.getRelationships({ relationType: edge.type })).toEqual([]);
});

it('keeps the direction of an outgoing match', async () => {
  await ops.createRelationship(edge);
  expect(await current()).toMatchObject([{ headText: head.text, tailText: tail.text }]);
});

it('includes incoming matches in their stored direction', async () => {
  await ops.createRelationship(edge);
  expect(await ops.getRelationships({ entityText: tail.text })).toMatchObject([
    { headText: head.text, tailText: tail.text },
  ]);
});

it('does not reverse incoming relationships in a timeline', async () => {
  await ops.createRelationship(edge);
  expect(await ops.getEntityTimeline(tail.text)).toMatchObject([{ headText: head.text, tailText: tail.text }]);
});

it('intersects entity and relationship filters', async () => {
  await ops.createRelationship(edge);
  await ops.createRelationship({ ...edge, type: 'REQUIRES' });
  expect(await ops.getRelationships({ entityText: head.text, relationType: 'USES' }))
    .toMatchObject([{ relationType: 'USES' }]);
});

it.each(['direct', 'batch'])('persists the supplied %s fact vector', async mode => {
  const input = { ...edge, factEmbedding: [1, 0, 0] };
  if (mode === 'direct') await ops.createRelationship(input);
  else expect(await ops.importEntitiesAndRelationships([], [input], 'batch')).toMatchObject({ relationships: 1 });
  expect(await current()).toMatchObject([{ fact: 'trial' }]);
  expect(await rows('MATCH ()-[r:RELATES_TO]->() RETURN vec.euclideanDistance(r.fact_embedding,vecf32([1,0,0])) AS distance'))
    .toEqual([{ distance: 0 }]);
});

it('preserves expiry and fact vectors when moving a relationship during a merge', async () => {
  await ops.createEntity({ text: 'Schedule', type: head.type });
  await ops.createRelationship({
    ...edge, factEmbedding: [1, 0, 0], forgetAfter: new Date(200).toISOString(), forgetReason: 'deadline',
  });
  const metadata = () => rows(`
    MATCH ()-[r:RELATES_TO]->() RETURN r.forget_after AS deadline, r.forget_reason AS reason,
      vec.euclideanDistance(r.fact_embedding,vecf32([1,0,0])) AS distance
  `);
  const before = await metadata();
  expect(before).toEqual([{ deadline: 200, reason: 'deadline', distance: 0 }]);
  expect(await ops.mergeEntities('Schedule', head.type, head.text, head.type)).toMatchObject({ deleted: true });
  expect(await metadata()).toEqual(before);
});

it('keeps scoped batch endpoints distinct while linking to one shared technology', async () => {
  const decisions = ['east', 'west'].map(project => ({
    text: 'Schedule', type: 'Decision', project, id: project, properties: { project },
  }));
  const links = decisions.map(d => ({
    ...edge, headText: d.text, headProject: d.project, sampleId: d.project, fact: d.project,
  }));
  await ops.importEntitiesAndRelationships(decisions, links, 'batch');
  expect(await rows(`
    MATCH (d:Entity)-[r:RELATES_TO]->(t:Entity)
    RETURN d.id AS project, r.fact AS fact, t.id AS technology ORDER BY project
  `)).toEqual(decisions.map(d => ({ project: d.project, fact: d.project, technology: 'Entity:Technology:Quartz' })));
});

it('can read nested legacy sources without changing the stored record', async () => {
  await db.query("MATCH (n:Entity {text:'Plan'}) SET n.sampleIds = ['east',['west','west']]");
  const stored = () => rows("MATCH (n:Entity {text:'Plan'}) RETURN n.sampleIds AS ids");
  const before = await stored();
  expect(await ops.searchEntitiesBySource('west')).toMatchObject([head]);
  expect(await stored()).toEqual(before);
});

it('orders backfills, replay, correction and concurrent evidence without overlapping intervals', async () => {
  const dated = (validAt: number) => ({ ...edge, validAt, requestId:String(validAt), sampleId: String(validAt), fact: String(validAt) });
  const result = await ops.importEntitiesAndRelationships([], [300, 100, 200, 100].map(dated), 'test');
  expect(result.relationships).toBe(4);
  expect(await ops.getEntityTimeline('Plan')).toMatchObject([
    { validAt: 100, invalidAt: 200 }, { validAt: 200, invalidAt: 300 }, { validAt: 300, invalidAt: null },
  ]);
  await ops.createRelationship({ ...dated(200), requestId: 'edit-200', correction: true, fact: 'corrected' });
  expect(await ops.getEntityTimeline('Plan')).toEqual(expect.arrayContaining([
    expect.objectContaining({ fact: '200', expiredAt: expect.any(Number) }),
    expect.objectContaining({ fact: 'corrected', validAt: 200, invalidAt: 300 }),
  ]));
  await Promise.all(Array.from({ length: 10 }, (_, i) => ops.createRelationship({ ...dated(400), requestId:'source-'+i, sampleId: 'source-' + i })));
  await ops.createRelationship({ ...dated(300), validAt: 500 });
  const results = await current();
  expect(results).toMatchObject([{ fact: '400' }]);
  expect(results[0]?.proofs?.flatMap(r=>r.sampleIds)).toHaveLength(10);
});

it('rejects collisions, unqualified endpoints and wrong vectors without adding edges', async () => {
  for (const project of ['east','west']) await ops.createEntity({ ...head, text:'Window', project, id: project });
  await expect(ops.createEntity({ ...head, id: 'east' })).rejects.toThrow(/id/);
  await expect(ops.createRelationship({ ...edge, headText:'Window' })).rejects.toThrow(/east.*west|west.*east/);
  const result = await ops.importEntitiesAndRelationships([], [{ ...edge, factEmbedding: [1,2] }], 'test');
  expect(result.outcomes).toMatchObject([{ index: 0, stored: false, error: expect.stringContaining('vector') }]);
  expect(await current()).toEqual([]);
});

it('moves arbitrary bridge properties in both directions and keeps repeated turn evidence', async () => {
  await ops.createEntity({ text: 'Schedule', type: head.type });
  await db.query("MATCH (e:Entity {text:'Plan'}) CREATE (e)-[:ABOUT {tag:'out'}]->(f:File {filePath:'a.ts'})-[:ABOUT {tag:'in'}]->(e)");
  for (const time of [null, 201, 201]) {
    await ops.createRelationship({ ...edge, source: 'notes', sampleId: 'notes#' + time, turnId: String(time), validAt: time });
  }
  expect(await ops.mergeEntities('Schedule', head.type, head.text, head.type)).toMatchObject({ deleted: true, transferredAboutEdges: 2 });
  expect(await rows("MATCH (e:Entity {text:'Schedule'})-[a:ABOUT]->(:File)-[b:ABOUT]->(e) RETURN a.tag AS outgoing, b.tag AS incoming"))
    .toEqual([{ outgoing: 'out', incoming: 'in' }]);
  expect(await ops.getRelationships({})).toMatchObject([{ turns: [
    { source: 'notes', turnId: 'null', time: null }, { source: 'notes', turnId: '201', time: 201 },
  ] }]);
});

it('keeps one current fact when two aliases already have assertions about the same endpoint', async () => {
  await ops.createEntity({ text: 'Alias', type: head.type });
  await ops.createRelationship({ ...edge, headText: 'Alias', validAt: 200, fact: 'later' });
  await ops.createRelationship(edge);
  expect(await ops.mergeEntities(head.text, head.type, 'Alias', head.type)).toMatchObject({ deleted: true });
  expect(await current()).toMatchObject([{ fact: 'later' }]);
  expect(await ops.getEntityTimeline(head.text)).toMatchObject([
    { fact: 'trial', invalidAt: 200 }, { fact: 'later', invalidAt: null },
  ]);
});

it('K01 K13 K18 K24 batches distinct keys and rejects bad rows before mutation', async () => {
  const good = Array.from({length:2500},(_,i)=>({text:'item'+i,type:'T'}));
  const {vi} = await import('vitest');
  const spy = vi.spyOn(db,'query');
  const result = await ops.importEntitiesAndRelationships([
    ...good,{text:'b:c',type:'a'},{text:'c',type:'a:b'},
    {text:'雪'.repeat(15000),type:'T',project:'east'},
    {text:'bad',type:'T',embedding:[1,2]}, {text:'empty',type:'T',embedding:[]},
    {text:'east',type:'T',project:'east',embedding:[1,2,3]},
  ],[],'batch');
  const writes = spy.mock.calls.length;
  spy.mockRestore();
  expect.soft(writes).toBeLessThan(40);
  expect.soft(result.entities).toBe(2503);
  expect.soft(result.outcomes?.slice(-4)).toMatchObject([
    {stored:false,error:expect.stringMatching(/byte/i)},{stored:false},{stored:false},{stored:true},
  ]);
  expect(await ops.searchEntitiesByVector([1,2,3],5,{project:'east'})).toMatchObject([{text:'east'}]);
});

it('K23 returns an empty result without a vector index',async()=>{
  const client=await createClient({driver:'falkordblite',databasePath:process.cwd()+'/none'});
  try {
    await client.ensureIndexes({embeddingProfile:{provider:'none',model:'none',dimension:0}});
    const noIndex=createKnowledgeOperations(client);
    await noIndex.createEntity({...head,embedding:[1,0,0],project:'east'});
    await noIndex.createEntity(tail);
    await noIndex.createRelationship({...edge,headProject:'east',factEmbedding:[1,0,0]});
    expect(await noIndex.searchEntitiesByVector([1,0,0])).toEqual([]);
    expect(await noIndex.searchEntitiesByVector([1,0,0],5,{project:'east'})).toEqual([]);
    expect(await noIndex.searchFactsByVector([1,0,0])).toEqual([]);
  } finally {await client.close();}
});

it.each([true,false])('K02 K08 K09 withdraws mistakes permanently and ignores correction retries, dated=%s',async dated=>{
  const original={...edge,validAt:dated?100:null};
  await ops.createRelationship({...original,...(dated?{forgetAfter:new Date(300).toISOString(),forgetReason:'due'}:{})});
  const edit={...original,fact:'fixed',source:'edit',correction:true,replaces:(await ops.getEntityTimeline('Plan'))[0]!.version!};
  await ops.createRelationship(edit);
  expect.soft(await ops.queryAtPointInTime(dated?200:Date.now())).toMatchObject([{fact:'fixed',validAt:original.validAt}]);
  if(dated) expect.soft(await ops.queryAtPointInTime(301)).toEqual([]);
  await ops.createRelationship({...edge,fact:'new',validAt:dated?400:null});
  await ops.createRelationship(edit);
  expect.soft(await ops.getRelationships({includeExpired:true})).toMatchObject([{fact:'new'}]);
  const history=await ops.getEntityTimeline('Plan');
  expect.soft(history).toHaveLength(3);
  expect(history.find(r=>r.fact==='trial')).toMatchObject({withdrawn:true,isActive:false});
});

it.each([{invalidAt:200},{forgetAfter:new Date(150).toISOString()}])('K05 refuses empty intervals without closing the current fact %o',async bounds=>{
  await ops.createRelationship(edge);
  await expect(ops.createRelationship({...edge,validAt:200,fact:'bad',...bounds})).rejects.toThrow();
  expect(await current()).toMatchObject([{fact:'trial'}]);
});

it('K10 keeps unknown dates separate from recording time across backfills',async()=>{
  await ops.createRelationship(edge);
  await ops.createRelationship({...edge,validAt:null,fact:'unknown'});
  await ops.createRelationship({...edge,validAt:300,fact:'middle'});
  expect(await ops.queryAtPointInTime(150)).toMatchObject([{fact:'trial'}]);
  expect(await ops.queryAtPointInTime(350)).toMatchObject([{fact:'middle'}]);
  expect(await current()).toMatchObject([{fact:'unknown',validAt:null,effectiveAt:expect.any(Number)}]);
});

it('K11 distinguishes turns that restore earlier values',async()=>{
  const events=['begin','middle','begin'].map((fact,i)=>({...edge,fact,validAt:100+i*100,turnId:'t'+i}));
  await ops.importEntitiesAndRelationships([],events,'doc');
  expect(await current()).toMatchObject([{fact:'begin'}]);
});

it('K12 K17 filters Person mentions by matching source and time before limiting',async()=>{
  await ops.createEntity({...head,type:'Person'});
  await ops.createRelationship({...edge,type:'SAID'});
  for (const [i,source] of ['notes','minutes'].entries()) await ops.createRelationship({
    ...edge,type:'SAID',headType:'Person',source,sampleId:'page'+i,turnId:'t'+i,validAt:100+i*100,
  });
  expect.soft(await ops.getEntitiesBySpeaker('Plan')).toHaveLength(1);
  expect.soft(await ops.getEntitiesBySpeaker('Plan',1,{source:'minutes',at:150})).toEqual([]);
  expect(await ops.getEntitiesBySpeaker('Plan',1,{source:'minutes',at:200})).toMatchObject([{source:'minutes',turnId:'t1'}]);
});

it.each(['bounded','historical','forgotten'])('K03 K04 reconciles %s alias and retains verification',async mode=>{
  await ops.createEntity({text:'Alias',type:head.type,verification:'verified',evidence:'receipt',sampleId:'lab'});
  await ops.createRelationship(edge);
  await ops.createRelationship({...edge,headText:'Alias',fact:'alias',validAt:200,
    ...(mode==='forgotten'?{forgetAfter:new Date(400).toISOString()}:{invalidAt:Date.now()+100000})});
  if(mode==='historical') await ops.createRelationship({...edge,validAt:300,fact:'next'});
  expect(await ops.mergeEntities('Plan',head.type,'Alias',head.type)).toMatchObject({deleted:true});
  expect.soft(await ops.searchEntitiesBySource('lab')).toMatchObject([{verification:'verified',evidence:'receipt'}]);
  expect(await ops.queryAtPointInTime(250)).toMatchObject([{fact:'alias'}]);
  expect(await current()).toMatchObject(mode==='forgotten'?[]:[{fact:mode==='historical'?'next':'alias'}]);
});

it('checks every identity component and the generated key in UTF-8 bytes',async()=>{
  const long='雪'.repeat(1365);
  expect(await ops.createEntity({text:long+'x',type:'T',id:'safe'})).toBe('safe');
  const bad=long+'xx';
  for(const e of [{text:bad,type:'T',id:'a'},{text:'b',type:bad,id:'b'},
    {text:'c',type:'T',project:bad,id:'c'},{text:'d',type:'T',id:bad},{text:long,type:'T'}]){
    await expect(ops.createEntity(e)).rejects.toThrow(/4096 UTF-8 bytes/);
  }
  expect(await ops.searchEntities({type:'T'})).toHaveLength(1);
});

it('keeps both proofs and their sources after merging aliases',async()=>{
  for(const [text,source] of [['Plan','north'],['Alias','south']] as const){
    const proof={verification:'verified' as const,evidence:source+' receipt',sampleId:source};
    await ops.createEntity({...head,text,...proof});
    await ops.createRelationship({...edge,...proof,headText:text,turnId:source+' turn'});
  }
  expect(await ops.mergeEntities('Plan',head.type,'Alias',head.type)).toMatchObject({deleted:true});
  const [entity]=await ops.searchEntitiesBySource('south');
  expect(entity?.evidence).toBe('south receipt');
  expect(entity?.proofs?.map(p=>p.sampleIds)).toEqual([['north'],['south']]);
  expect(entity?.proofs?.map(p=>p.evidence)).toEqual(['north receipt','south receipt']);
  expect(await ops.getRelationships({source:'south'})).toMatchObject([{source:'south',turnId:'south turn',evidence:'south receipt'}]);
  expect((await current())[0]?.proofs?.map(c=>c.evidence).sort()).toEqual(['north receipt','south receipt']);
});

it('targets a correction by version, preserves its deadline and extends the earlier rule only until the corrected start',async()=>{
  await ops.createRelationship(edge);
  await ops.createRelationship({...edge,fact:'later',validAt:200,invalidAt:400,forgetAfter:new Date(350).toISOString(),forgetReason:'due'});
  const version=(await ops.queryAtPointInTime(220))[0]!.version!;
  const edit={...edge,fact:'right',correction:true,replaces:version,validAt:230,source:'edit'};
  await ops.createRelationship(edit);
  await ops.createRelationship(edit);
  expect(await ops.queryAtPointInTime(229)).toMatchObject([{fact:'trial'}]);
  expect(await ops.queryAtPointInTime(230)).toMatchObject([{fact:'right',forgetAfter:350,forgetReason:'due',invalidAt:400}]);
  expect(await ops.queryAtPointInTime(350)).toEqual([]);
  expect(await ops.queryAtPointInTime(401)).toEqual([]);
  expect(await ops.getEntityTimeline('Plan')).toHaveLength(3);
});

it('K05 K21 validates forgetting dates and leaves the previous record unchanged',async()=>{
  await ops.createRelationship(edge);
  await expect(ops.createRelationship({...edge,forgetAfter:'2026-02-30'})).rejects.toThrow(/date/);
  expect(await current()).toMatchObject([{fact:'trial'}]);
});

it('preserves both writers across sixty concurrent dated imports',async()=>{
  const other=await createClient();
  try {
    const results=await Promise.all([ops,createKnowledgeOperations(other)].map((client,i)=>
      client.importEntitiesAndRelationships([],Array.from({length:60},(_,j)=>({
        ...edge,validAt:100+j,fact:'v'+j,sampleId:'source'+i,
      })),'batch')));
    expect(results.map(r=>r.relationships)).toEqual([60,60]);
    const history=await ops.getEntityTimeline('Plan');
    expect(history).toHaveLength(120);
    expect(history.filter(v=>v.isActive)).toHaveLength(1);
    expect(history.every(v=>v.sampleIds?.length===1)).toBe(true);
    expect([...new Set((await current())[0]?.proofs?.flatMap(r=>r.sampleIds))].sort()).toEqual(['source0','source1']);
  }finally{await other.close();}
});

it('leaves the entire alias intact on a refused merge',async()=>{
  await ops.createEntity({...head,text:'Alias'});
  await ops.createRelationship({...edge,headText:'Alias'});
  await db.query("MATCH (e:Entity {text:'Alias'}) CREATE (e)-[:OTHER]->(:File {filePath:'other.ts'})");
  const read=()=>rows("MATCH (a:Entity)-[r]->(b) RETURN a.text AS head,type(r) AS kind,properties(r) AS props ORDER BY kind");
  const before=await read();
  expect(await ops.mergeEntities('Plan',head.type,'Alias',head.type)).toMatchObject({success:false,deleted:false});
  expect(await read()).toEqual(before);
});

it.each([200, 250])('moves a correction to %i across a merged assertion and back', async validAt => {
  await ops.createRelationship(edge);
  await ops.createEntity({...tail,text:'Alias'});
  await ops.createRelationship({ ...edge, tailText:'Alias', fact: 'second', validAt: 200 });
  const [first] = await ops.getEntityTimeline('Plan');
  await ops.mergeEntities(tail.text,tail.type,'Alias',tail.type);
  await ops.createRelationship({
    ...edge, correction: true, replaces: first!.version!, validAt, invalidAt: 300, fact: 'edited',
  });
  const [edited]=await currentAt(validAt);
  expect(edited?.fact).toBe('edited');
  await ops.createRelationship({...edge, correction:true, replaces:edited!.version!, validAt:150, fact:'correct'});
  expect(await currentAt(175)).toMatchObject([{fact:'correct'}]);
  expect(await currentAt(260)).toMatchObject([{fact:'second'}]);
  expect((await ops.getEntityTimeline('Plan')).filter(r=>r.withdrawn)).toHaveLength(2);
  function currentAt(at:number) { return ops.queryAtPointInTime(at); }
});

it('keeps valid rows and a 45 KB fact around rejected confidence and oversized keys',async()=>{
  const huge='雪'.repeat(15000);
  const result=await ops.importEntitiesAndRelationships(
    [{...head,text:huge},{...head,text:'bad',confidence:7},{...head,text:'good'}],
    [{...edge,confidence:-1},{...edge,fact:huge},{...edge,type:'AFTER'}],'batch');
  expect(result.outcomes?.map(r=>r.stored)).toEqual([false,false,true,false,true,true]);
  expect((await current()).map(r=>r.fact)).toContain(huge);
});

it('R2-02 R2-19 checks endpoints in the append itself across a tail merge and interrupted retries',async()=>{
  const other=await createClient();
  const {vi}=await import('vitest');
  const writer=createKnowledgeOperations(other);
  try {
    await ops.createEntity({...tail,text:'Alias'});
    await ops.createRelationship(edge);
    await ops.createRelationship({...edge,tailText:'Alias',fact:'middle',validAt:200});
    const apply=db.query.bind(db);
    const read=vi.spyOn(db,'roQuery');
    const spy=vi.spyOn(db,'query').mockImplementationOnce(async (q,o)=>{
      expect((await writer.mergeEntities(tail.text,tail.type,'Alias',tail.type)).deleted).toBe(true);
      return apply(q,o);
    });
    await ops.createRelationship({...edge,fact:'last',validAt:300});
    expect(read).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledTimes(1);
    read.mockRestore();
    spy.mockRestore();
    expect(await ops.queryAtPointInTime(350)).toMatchObject([{fact:'last'}]);
    await expect(writer.createRelationship({...edge,tailText:'Alias'})).rejects.toThrow(/endpoint/);
    for (const after of [false,true]) {
      const input={...edge,requestId:'interrupt'+after,validAt:400+Number(after)};
      const fail=vi.spyOn(db,'query').mockImplementationOnce(async(q,o)=>{
        if(after) await apply(q,o);
        throw new Error('interrupted');
      });
      await expect(ops.createRelationship(input)).rejects.toThrow(/interrupted/);
      fail.mockRestore();
      await writer.createRelationship(input);
    }
    expect(await ops.getEntityTimeline(head.text)).toHaveLength(5);
  } finally {await other.close();}
});

it('R2-03 R2-04 R2-06 R2-07 keeps independent proof within its own period',async()=>{
  const verified={verification:'verified' as const,evidence:'receipt'};
  await ops.createEntity({...head,text:'Alias'});
  await ops.createRelationship({...edge,invalidAt:150,...verified,source:'early'});
  await ops.createRelationship({...edge,headText:'Alias',validAt:125,source:'north'});
  await ops.mergeEntities(head.text,head.type,'Alias',head.type);
  await ops.createRelationship({...edge,validAt:Date.now()+100000,...verified,source:'future',sampleId:'tomorrow'});
  expect(await current()).toMatchObject([{verification:'unverified',evidence:null,sampleIds:['note-1']}]);
  expect(await ops.getRelationships({at:350,source:'early'})).toEqual([]);
  await ops.createRelationship({...edge,validAt:125,...verified,source:'north',sampleId:'p2'});
  expect(await ops.getRelationships({source:'p2'})).toMatchObject([{verification:'verified',evidence:'receipt'}]);
});

it('R2-05 R2-08 preserves old proof across restart and independent returns to blue',async()=>{
  await db.query("MATCH (a:Entity {text:'Plan'}),(b:Entity {text:'Quartz'}) CREATE (a)-[:RELATES_TO {type:'USES',valid_at:10,fact:'blue',sampleIds:['archive']}]->(b)");
  await ops.createRelationship({...edge,fact:'blue'});
  await db.close();
  db=await createClient();
  ops=createKnowledgeOperations(db);
  expect(await ops.getRelationships({source:'archive'})).toMatchObject([{fact:'blue'}]);
  for (const fact of ['blue','green','blue']) await ops.createRelationship({...edge,fact,validAt:null});
  expect(await current()).toMatchObject([{fact:'blue'}]);
  expect(await ops.getRelationships({source:'archive'})).toEqual([]);
  await expect(ops.createRelationship({...edge,correction:true,validAt:null})).rejects.toThrow(/replaces/);
});

it('R2-12 R2-13 validates each row before sending parameters',async()=>{
  const input=[{...edge,type:''},{...edge,fact:'bad\0value'},edge];
  const result=await ops.importEntitiesAndRelationships([{...head,text:'x\0y'},{...head,text:'fine'}],input,'batch');
  expect(result.outcomes?.map(r=>[r.index,r.stored])).toEqual([[0,false],[1,true],[0,false],[1,false],[2,true]]);
  expect(await current()).toHaveLength(1);
});

it('does not reuse proof from before a gap even if every assertion has the same wording', async () => {
  await ops.createRelationship({ ...edge, verification: 'verified', evidence: 'old', source: 'old' });
  await ops.createRelationship({ ...edge, validAt: 200, invalidAt: 250, source: 'bounded' });
  await ops.createRelationship({ ...edge, validAt: 300, source: 'new' });
  expect(await ops.queryAtPointInTime(275)).toEqual([]);
  expect(await ops.getRelationships({ at: 350, source: 'old' })).toEqual([]);
  expect(await ops.queryAtPointInTime(350)).toMatchObject([{ source: 'new', verification: 'unverified' }]);
});

it('inherits the effective start of an undated correction and refuses a conflicting replay', async () => {
  await ops.createRelationship({...edge, validAt:null});
  const [original] = await current();
  await new Promise(resolve => setTimeout(resolve, 10));
  const edit = {...edge, validAt:null, correction:true, replaces:original!.version!, fact:'changed'};
  await ops.createRelationship(edit);
  expect((await current())[0]?.effectiveAt).toBe(original!.effectiveAt);
  await expect(ops.createRelationship({...edit,fact:'different'})).rejects.toThrow(/already corrected/);
});

it('keeps original proof endpoints after moving an alias', async () => {
  await ops.createEntity({...head,text:'Alias'});
  await ops.createRelationship({...edge,headText:'Alias'});
  const endpoints = (await ops.getEntityTimeline('Alias'))[0]!.endpoints;
  await ops.mergeEntities(head.text,head.type,'Alias',head.type);
  expect((await current())[0]?.endpoints).toBe(endpoints);
});

it('distinguishes equal turn numbers in different sources', async () => {
  for (const source of ['first','second']) await ops.createRelationship({...edge,source,turnId:'1'});
  expect(await ops.getEntityTimeline(head.text)).toHaveLength(2);
});

it('rejects confidence just above one', async () => {
  await expect(ops.createRelationship({...edge,confidence:1.1})).rejects.toThrow(/confidence/);
});

it('selects a complete source assertion and identifies each supporting version', async () => {
  await ops.createRelationship({...edge,source:'early',confidence:0.2,reason:'first'});
  const [first]=await current();
  await ops.createRelationship({...edge,source:'late',confidence:0.8,reason:'second',validAt:200});
  expect(await ops.getRelationships({source:'early'})).toMatchObject([
    {version:first!.version,source:'early',reason:'first',validAt:100,confidence:0.2},
  ]);
  expect((await current())[0]?.proofs).toMatchObject([
    {source:'late',validAt:200,reason:'second'}, {version:first!.version,validAt:100,reason:'first'},
  ]);
});

it('rejects a stale clear of an inherited bound and preserves the original invalidation',async()=>{
  await ops.createRelationship(edge);
  await ops.invalidateRelationship(head.text,head.type,tail.text,tail.type,edge.type);
  const [old]=await ops.getEntityTimeline(head.text);
  const edit={...edge,correction:true,replaces:old!.version!,fact:'new'};
  await new Promise(resolve=>setTimeout(resolve,10));
  await ops.createRelationship(edit);
  expect.soft((await ops.getEntityTimeline(head.text))[0]?.expiredAt).toBe(old!.expiredAt);
  await expect(ops.createRelationship({...edit,invalidAt:null})).rejects.toThrow(/already corrected/);
});

it('validates provenance without promoting unknown origins',async()=>{
  for(const field of [{origin:42},{source:false}]) {
    await expect(ops.createRelationship(Object.assign({},edge,field))).rejects.toThrow();
  }
  await ops.createRelationship({...edge,origin:'unknown'});
  expect((await current())[0]?.origin).toBe('unknown');
});
