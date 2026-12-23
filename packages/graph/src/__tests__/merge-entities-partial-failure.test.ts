/**
 * Regression test: mergeEntities must not delete the duplicate entity when a
 * relationship/edge transfer step fails, or when a transfer step silently
 * finds nothing to move because one of the two entities is missing.
 *
 * Bug 1 (fixed): each transfer step (outgoing RELATES_TO, incoming RELATES_TO,
 * ABOUT) was wrapped in a bare `catch {}` that swallowed any error, and the
 * DETACH DELETE of the duplicate ran unconditionally afterward, outside every
 * try block. A failed transfer meant the duplicate's un-transferred edges were
 * destroyed by the delete, with no copy ever having been made: permanent,
 * silent data loss. Callers (packages/plugin-nlp/src/entity-resolution.ts)
 * discarded the return value and counted the merge as a success regardless.
 *
 * Bug 2 (fixed): a Cypher MATCH that finds no matching node does not throw,
 * it just returns zero rows. Each transfer query MATCHes both the duplicate
 * and the canonical entity, so if the canonical entity does not exist at call
 * time (e.g. it was already deleted by an earlier merge in the same
 * resolveEntities run - see packages/plugin-nlp/src/entity-resolution.ts,
 * where the same entity can appear in two Tier 3 candidate pairs), all three
 * transfer steps quietly report "0 edges moved" with no exception. The old
 * code could not tell that apart from "the duplicate legitimately had no
 * edges to move," so it went on to delete a duplicate whose edges had nowhere
 * to go: the exact same data loss as Bug 1, reached by a path that never
 * throws. The fix checks entity existence explicitly instead of inferring it
 * from transfer row counts, and treats the two absences differently: a
 * missing duplicate means the merge already happened (no-op success), while a
 * missing canonical means the edges have nowhere to go (hard failure, delete
 * aborted).
 *
 * Exercise the atomic write on the real database. A refused link in either
 * direction must leave every other link intact for the retry.
 */
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createKnowledgeOperations, type KnowledgeOperations } from '../knowledge-operations';
import { createClient, type GraphClient } from '../client';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';

let db: GraphClient;
let ops: KnowledgeOperations;
useEmbeddedSandbox(async () => db?.close());
beforeAll(async () => {
  db = await createClient();
  await db.ensureIndexes();
  ops = createKnowledgeOperations(db);
});
const merge = () => ops.mergeEntities('A', 'T', 'B', 'T');
const read = async () =>
  (await db.roQuery('MATCH (a)-[r]->(b) RETURN a.text AS a,type(r) AS kind,b.text AS b ORDER BY kind,a')).data;
beforeEach(async () => {
  await db.query('MATCH (n) DETACH DELETE n');
  await ops.importEntitiesAndRelationships(
    ['A', 'B', 'C'].map((text) => ({ text, type: 'T' })),
    [],
    'test',
  );
  await db.query(`MATCH (b:Entity {text:'B'}),(c:Entity {text:'C'})
    CREATE (b)-[:RELATES_TO {type:'uses'}]->(c)-[:RELATES_TO {type:'needs'}]->(b)-[:ABOUT]->(:File)`);
});

it('does not delete the duplicate when the incoming-edge transfer fails', async () => {
  const before = await read();
  await db.query("MATCH (b:Entity {text:'B'}) CREATE (:File)-[:OTHER]->(b)");
  expect(await merge()).toMatchObject({ success: false, deleted: false });
  expect(await read()).toEqual(expect.arrayContaining(before));
  expect((await read()).length).toBe(before.length + 1);
});

it.each(['outgoing', 'incoming', 'about'])('reports failure to the caller for %s transfer', async (step) => {
  const before = await read();
  const spy = vi.spyOn(db, 'query').mockRejectedValueOnce(new Error(step + ' failed'));
  const result = await merge();
  expect(spy).toHaveBeenCalledTimes(1);
  spy.mockRestore();
  expect(result).toMatchObject({
    success: false,
    deleted: false,
    transferredRelationships: 0,
    errors: [step + ' failed'],
  });
  expect(await read()).toEqual(before);
});

it('leaves all edges untouched when a transfer fails, so a retry is idempotent', async () => {
  const before = await read();
  await db.query("MATCH (b:Entity {text:'B'}) CREATE (b)-[:OTHER]->(:File)");
  expect((await merge()).success).toBe(false);
  await db.query('MATCH ()-[r:OTHER]->() DELETE r');
  expect(await read()).toEqual(before);
  expect((await merge()).deleted).toBe(true);
  expect((await merge()).deleted).toBe(false);
  expect(await read()).toHaveLength(3);
});

it('deletes the duplicate only when every transfer step succeeds', async () => {
  const spy = vi.spyOn(db, 'query');
  expect(await merge()).toMatchObject({
    success: true,
    deleted: true,
    transferredRelationships: 2,
    transferredAboutEdges: 1,
  });
  expect(spy).toHaveBeenCalledTimes(1);
  spy.mockRestore();
  expect(await ops.searchEntities({ textContains: 'B' })).toEqual([]);
  expect(await read()).toEqual([
    {a:'A',kind:'ABOUT',b:null},
    {a:'A',kind:'RELATES_TO',b:'C'},
    {a:'C',kind:'RELATES_TO',b:'A'},
  ]);
});

it('does not delete the duplicate when the canonical entity does not exist', async () => {
  await db.query("MATCH (a:Entity {text:'A'}) DELETE a");
  const before = await read();
  expect(await merge()).toMatchObject({
    success: false,
    deleted: false,
    errors: [expect.stringContaining('canonical')],
  });
  expect(await read()).toEqual(before);
});

it('treats an already-gone duplicate as a no-op success, not a failure', async () => {
  await db.query("MATCH (b:Entity {text:'B'}) DETACH DELETE b");
  expect(await merge()).toMatchObject({
    success: true,
    deleted: false,
    transferredRelationships: 0,
    transferredAboutEdges: 0,
  });
});
