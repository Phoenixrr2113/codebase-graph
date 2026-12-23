import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { type GraphClient } from '@codegraph/graph';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { getGraphClient, closeGraphClient } from '../graphClient';
import { getKnowledgeOps, resetKnowledgeOps } from '../knowledgeClient';
import { knowledgeService } from '../knowledgeService';
import { indexProject, indexSingleFile } from '../indexer';
import { WatchService } from '../watchService';

let db: GraphClient;
useEmbeddedSandbox(async () => {
  resetKnowledgeOps();
  await closeGraphClient();
});
beforeAll(async () => {
  db = await getGraphClient();
  await getKnowledgeOps();
});
beforeEach(async () => {
  await db.query('MATCH (n) DETACH DELETE n');
});

it('refreshes relevance only on typed ordinary recall', async () => {
  await knowledgeService.storeEntity('Plan', 'Decision');
  await db.query('MATCH (e:Entity) SET e.relevanceScore = 0.5, e.lastAccessedAt = 1');
  const stats = async () => (await db.roQuery(
    'MATCH (e:Entity) RETURN e.accessCount AS count, e.relevanceScore AS score, e.lastAccessedAt AS touched',
  )).data;
  await knowledgeService.recall('Plan');
  expect(await stats()).toEqual([{ count: 1, score: 0.5, touched: 1 }]);
  await knowledgeService.recall('Plan', { type: 'Decision' });
  expect(await stats()).toMatchObject([{ count: 2, score: 0.6, touched: expect.any(Number) }]);
  expect(await stats()).not.toMatchObject([{ touched: 1 }]);
});

function git(root: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, env, encoding: 'utf8' }).trim();
}

function commit(root: string, message: string): string {
  git(root, 'add', '.');
  git(root, 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD');
}

async function refresh(root: string, force = false): Promise<void> {
  const result = await indexProject(root, { client: db, embeddings: false, force, concurrency: 1 });
  expect(result.success, result.errorMessages.join('\n')).toBe(true);
  expect(result.stats.errors).toBe(0);
}

const initial = 'export function prepare() { return 1; }\n';
async function project(name: string): Promise<string> {
  const root = process.cwd() + '/' + name;
  await mkdir(root);
  git(root, 'init', '-q');
  await writeFile(root + '/item.ts', initial);
  return root;
}

const functions = async () => (await db.roQuery<{ name: string; id: string }>(
  'MATCH (f:Function) RETURN f.name AS name, f.id AS id ORDER BY name',
)).data;

it.each([false, true])('retains manual links across refresh with force=%s', async force => {
  const root = await project('links-' + String(force));
  commit(root, 'Add item');
  await refresh(root);
  const before = await functions();
  expect(before).toEqual([{ name: 'prepare', id: expect.stringMatching(/^sym:v1:/) }]);
  const ops = await getKnowledgeOps();
  await ops.createEntity({ text: 'Plan', type: 'Decision' });
  expect(await ops.createAboutEdge({
    entityText: 'Plan', entityType: 'Decision', targetLabel: 'Function',
    targetKey: 'name', targetValue: 'prepare', method: 'manual', confidence: 0.8,
  })).toBe(true);
  const links = async () => (await db.roQuery(`
    MATCH (:Entity {text:'Plan'})-[r:ABOUT]->(f:Function)
    RETURN f.id AS id, r.method AS method, r.confidence AS confidence, r.created_at AS created
  `)).data;
  const saved = await links();
  expect(saved).toMatchObject([{ id: before[0]!.id, method: 'manual', confidence: 0.8 }]);
  await writeFile(root + '/item.ts', '\n' + initial);
  await refresh(root, force);
  expect(await functions()).toEqual(before);
  expect(await ops.searchEntities({ type: 'Decision' })).toHaveLength(1);
  expect(await links()).toEqual(saved);
});

it.each(['prepare', 'finish'])('attributes %s to the commit that added the declaration', async name => {
  const root = await project('history-' + name);
  const first = commit(root, 'Add item');
  await writeFile(root + '/item.ts', initial + 'export function finish() { return 2; }\n');
  const second = commit(root, 'Add finish');
  await refresh(root);
  const rows = (await db.roQuery<{ name: string; hash: string }>(`
    MATCH (f:Function)-[:INTRODUCED_IN]->(c:Commit) RETURN f.name AS name, c.hash AS hash
  `)).data;
  expect(rows.filter(row => row.name === name)).toEqual([{ name, hash: name === 'prepare' ? first : second }]);
});

it('watches known files and picks up new files and commits on project refresh', async () => {
  const root = await project('watch');
  commit(root, 'Add item');
  await refresh(root);
  const events: string[] = [];
  const watcher = new WatchService({
    projectPath: root, processInitial: true,
    onFileChanged: async path => {
      const result = await indexSingleFile(path, root, db, false);
      if (result.success) events.push(path);
      return result;
    },
  });
  const names = async () => (await functions()).map(f => f.name);
  const commits = async () => (await db.roQuery('MATCH (c:Commit) RETURN c.hash AS hash')).data;
  let latest: string;
  try {
    await watcher.start();
    await vi.waitFor(() => expect(events).toContain(root + '/item.ts'), { timeout: 5000 });
    await writeFile(root + '/new.ts', 'export function extra() { return 3; }\n');
    await writeFile(root + '/item.ts', initial + 'export function finish() { return 2; }\n');
    latest = commit(root, 'Add functions');
    await vi.waitFor(async () => expect(await names()).toContain('finish'), { timeout: 5000 });
    expect(await names()).toEqual(['finish', 'prepare']);
    expect(await commits()).not.toContainEqual({ hash: latest });
  } finally {
    await watcher.stop();
  }
  await refresh(root);
  expect(await names()).toEqual(['extra', 'finish', 'prepare']);
  expect(await commits()).toContainEqual({ hash: latest });
});

it('recovers file and symbol links after interruption, reports unresolved targets and honors removal', async () => {
  const root = await project('recovery');
  commit(root, 'Add declaration');
  await refresh(root);
  const ops = await getKnowledgeOps();
  await ops.createEntity({ text: 'Choice', type: 'Decision', project: 'east' });
  for (const [label, value] of [['Function', (await functions())[0]!.id], ['File', root + '/item.ts']] as const) {
    expect(await ops.createAboutEdge({
      entityText: 'Choice', entityType: 'Decision', project: 'east', targetLabel: label,
      targetKey: label === 'File' ? 'filePath' : 'id', targetValue: value,
      confidence: 1, method: 'manual', crossEncoderScore: 0.75,
    })).toBe(true);
  }
  const read = async () => (await db.roQuery(
    'MATCH (:Entity)-[a:ABOUT]->(t) RETURN labels(t)[0] AS label, properties(a) AS props ORDER BY label',
  )).data;
  const saved = await read();
  const write = db.query.bind(db);
  const stop = vi.spyOn(db, 'query').mockImplementation(async (query, options) => {
    const result = await write(query, options);
    if (query.includes('saved:ABOUT')) throw new Error('interrupted after staging');
    return result;
  });
  const failed = await indexProject(root, { client: db, force: true, embeddings: false, concurrency: 1 });
  stop.mockRestore();
  expect(failed.success).toBe(false);
  expect(await functions()).toMatchObject([{name:'prepare'}]);
  resetKnowledgeOps();
  await closeGraphClient();
  db = await getGraphClient();
  await refresh(root, true);
  expect(await read()).toEqual(saved);
  await writeFile(root + '/item.ts', 'export function changed() {}');
  const changed = await indexProject(root, { client: db, force: true, embeddings: false, concurrency: 1 });
  expect(changed.errorMessages.join(' ')).toContain('Unresolved ABOUT');
  const { createOperations } = await import('@codegraph/graph');
  await createOperations(db).deleteProject(changed.projectId);
  expect(await read()).toEqual([]);
});

it('K06 K07 restores both directions after a rebuild and an incremental rename', async () => {
  const root = await project('rename');
  commit(root, 'Add item');
  await refresh(root);
  await db.query("MATCH (f:Function) CREATE (f)-[:ABOUT {tag:'back'}]->(e:Entity {text:'Plan'})-[:ABOUT {tag:'forward'}]->(f)");
  const links = async () => (await db.roQuery('MATCH (a)-[r:ABOUT]->(b) RETURN labels(a)[0] AS src, labels(b)[0] AS dst, r.tag AS tag ORDER BY tag')).data;
  const saved = await links();
  expect(saved).toHaveLength(2);
  await refresh(root,true);
  expect.soft(await links()).toEqual(saved);
  const { rename } = await import('node:fs/promises');
  await rename(root+'/item.ts',root+'/other.ts');
  const moved = await indexProject(root, {client:db, embeddings:false, concurrency:1});
  expect.soft(moved.errorMessages.join(' ')).toContain('Unresolved ABOUT');
  await rename(root+'/other.ts',root+'/item.ts');
  await refresh(root);
  expect(await links()).toEqual(saved);
});

it('K16 retries a failed introduction on ordinary sync', async () => {
  const root = await project('retry');
  const hash = commit(root, 'Add item');
  await indexProject(root, {client:db, embeddings:false, gitSync:false, concurrency:1});
  const {syncGitHistory} = await import('../gitSync');
  const query = db.query.bind(db);
  const stop = vi.spyOn(db,'query').mockImplementation((q,o) => {
    if (q.includes('INTRODUCED_IN')) throw new Error('interrupted');
    return query(q,o);
  });
  const failed = await syncGitHistory(root,db);
  stop.mockRestore();
  expect.soft(failed.errors.join(' ')).toContain('interrupted');
  expect.soft(failed.commitsProcessed).toBe(0);
  await syncGitHistory(root,db);
  expect((await db.roQuery('MATCH (:Function)-[:INTRODUCED_IN]->(c) RETURN c.hash AS hash')).data).toEqual([{hash}]);
});

it('K19 K20 resolves stored ids and preserves parallel directed edges', async () => {
  const {getEntityWithConnectionsImpl:detail,getNeighborsImpl:neighbors} = await import('../services/graph-data-service');
  const ops = await getKnowledgeOps();
  await ops.createEntity({text:'first',type:'T',id:'custom'});
  const id = await ops.createEntity({text:'second',type:'T',project:'east',id:'Entity:T:first'});
  expect.soft((await detail(id))?.entity.displayName).toBe('second');
  for (const validAt of [100,200]) await ops.createRelationship({
    headText:'first',headType:'T',tailText:'second',tailType:'T',tailProject:'east',type:'USES',validAt,fact:String(validAt),
  });
  expect.soft((await detail('custom'))?.connections.outgoing).toHaveLength(2);
  expect((await neighbors(id)).edges.map(e=>[e.source,e.target])).toEqual([['custom',id],['custom',id]]);
});

it('K22 refreshes only returned identities', async () => {
  const ops = await getKnowledgeOps();
  await ops.createEntity({text:'Tool',type:'T'});
  for (const project of ['east','west','']) {
    await ops.createEntity({text:'Plan',type:'T',project});
    await ops.createRelationship({headText:'Plan',headType:'T',headProject:project,tailText:'Tool',tailType:'T',type:'USES',sampleId:project||'shared'});
  }
  await knowledgeService.recall('Plan',{type:'T',source:'east'});
  expect((await db.roQuery("MATCH (e:Entity) WHERE e.accessCount>1 RETURN e.scope AS project")).data).toEqual([{project:'east'}]);
});

it('R2-10 R2-18 follows a single-file rename, then skips all link work on an unchanged folder',async()=>{
  const root=await project('single');
  const path=root+'/item.ts';
  commit(root,'Add function');
  await refresh(root);
  await db.query("MATCH (f:Function) CREATE (f)-[:ABOUT {tag:'back'}]->(e:Entity {text:'Plan'})-[:ABOUT {tag:'forward'}]->(f)");
  await writeFile(path,initial.replace('prepare','finish'));
  expect(await indexSingleFile(path,undefined,db,false)).toMatchObject({success:true});
  const read=async()=> (await db.roQuery("MATCH (f:Function {name:'finish'})-[a:ABOUT]->(:Entity)-[b:ABOUT]->(f) RETURN a.tag AS a,b.tag AS b")).data;
  expect(await read()).toEqual([{a:'back',b:'forward'}]);
  const spy=vi.spyOn(db,'query');
  expect(await indexSingleFile(path,root,db,false)).toMatchObject({success:true});
  await refresh(root);
  expect(spy.mock.calls.some(([q])=>q.includes('ABOUT'))).toBe(false);
  spy.mockRestore();
  await refresh(root,true);
  expect(await read()).toEqual([{a:'back',b:'forward'}]);
});

it('resumes an interrupted restore even after the last file hash has been written', async () => {
  const root = await project('after-write');
  commit(root, 'Add function');
  await refresh(root);
  await db.query("MATCH (f:Function) CREATE (:Entity {text:'Plan'})-[:ABOUT]->(f)");
  const write = db.query.bind(db);
  const stop = vi.spyOn(db, 'query').mockImplementation(async (query, options) => {
    if (query.includes('DETACH DELETE p') && query.includes('saved:ABOUT')) throw new Error('before restore');
    return write(query, options);
  });
  const result = await indexProject(root, { client: db, force: true, embeddings: false });
  stop.mockRestore();
  expect(result.success).toBe(false);
  await refresh(root);
  expect((await db.roQuery('MATCH (:Entity)-[:ABOUT]->(f:Function) RETURN f.name AS name')).data).toEqual([{ name:'prepare' }]);
});

it('aborts a full rebuild before clearing unreadable files',async()=>{
  const root=await project('read-error');
  await refresh(root);
  const before=await functions();
  const {chmod}=await import('node:fs/promises');
  await chmod(root+'/item.ts',0);
  try {
    const result=await indexProject(root,{client:db,force:true,embeddings:false,gitSync:false});
    expect(result.success).toBe(false);
    expect(result.errorMessages.join()).toContain('item.ts');
    expect(await functions()).toEqual(before);
  } finally { await chmod(root+'/item.ts',0o600); }
});

it('finds seven cross-file Rust method callers and excludes unrelated free functions',async()=>{
  const root=await project('rust-calls');
  await writeFile(root+'/arg.rs','pub struct Arg; impl Arg { pub fn get_possible_values(&self) {} }');
  await writeFile(root+'/other.rs','pub fn get_possible_values() {} pub struct Other; impl Other { pub fn get_possible_values(&self) {} }');
  await writeFile(root+'/main.rs','mod arg; use arg::Arg;\n'+Array.from({length:7},(_,i)=>
    'fn caller'+i+'(a:&Arg){ a.get_possible_values(); }').join('\n'));
  await refresh(root,true);
  const calls=await db.roQuery<{name:string; path:string}>("MATCH (f:Function)-[:CALLS]->(g:Function {name:'get_possible_values'}) RETURN f.name AS name,g.filePath AS path ORDER BY name");
  expect(calls.data).toEqual(Array.from({length:7},(_,i)=>({name:'caller'+i,path:root+'/arg.rs'})));
});

it('refuses a failed file replacement without losing the old declaration or its link',async()=>{
  const root=await project('failed-write');
  await refresh(root);
  await db.query("MATCH (f:Function) CREATE (:Entity {text:'Plan'})-[:ABOUT]->(f)");
  await writeFile(root+'/item.ts','export function replacement(){}');
  const write=db.query.bind(db);
  const stop=vi.spyOn(db,'query').mockImplementation(async (query,options)=>{
    if (/(CREATE|MERGE)\s*\(\w+:File\b/i.test(query)) throw new Error('failed file write');
    return write(query,options);
  });
  try {
    const result=await indexProject(root,{client:db,force:true,embeddings:false,gitSync:false});
    expect.soft(result.success).toBe(false);
    expect((await db.roQuery('MATCH (:Entity)-[:ABOUT]->(f:Function) RETURN f.name AS name')).data)
      .toEqual([{name:'prepare'}]);
  } finally {stop.mockRestore();}
});

it('does not infer a method from a unique name or reuse a shadowed parameter',async()=>{
  const root=await project('rust-shadow');
  await writeFile(root+'/a.rs','struct A; impl A { fn len(&self){} }');
  await writeFile(root+'/b.rs','fn shadow(x:&A){let x=vec![1];x.len();} fn external(){let v=vec![1];v.len();}');
  await refresh(root,true);
  expect((await db.roQuery("MATCH (f:Function)-[:CALLS]->(:Function {name:'len'}) RETURN f.name")).data).toEqual([]);
});
