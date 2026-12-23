import { expect, it } from 'vitest';
import { ConstraintType, EntityType } from 'falkordb';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { createClient, type GraphClient } from '../client';
import { createKnowledgeOperations } from '../knowledge-operations';

let db: GraphClient;
useEmbeddedSandbox(async () => db?.close());

it('upgrades the pair key in place and keeps legacy identities across two restarts', async () => {
  db = await createClient();
  await db.query("CREATE (a:Entity {text:'Plan',type:'Decision',id:'old',sampleIds:['one',['two']]})-[:RELATES_TO {type:'USES'}]->(:Entity {id:'tool',type:'Tool',text:'Quartz'})");
  await db.query('CREATE INDEX FOR (n:Entity) ON (n.text,n.type)');
  await db.graph!.constraintCreate(ConstraintType.UNIQUE, EntityType.NODE, 'Entity','text','type');
  for (let i = 0; i < 2; i++) {
    await db.close();
    db = await createClient();
    await db.ensureIndexes();
    const ops = createKnowledgeOperations(db);
    expect(await ops.createEntity({ text: 'Plan', type: 'Decision', sampleId: 'three' })).toBe('old');
    expect(await ops.createEntity({ text: 'Plan', type: 'Decision', project: 'east', id: 'east' })).toBe('east');
    expect(await ops.searchEntitiesBySource('two')).toMatchObject([{ id: 'old', project: '', verification: 'unknown' }]);
    expect(await ops.getRelationships({})).toMatchObject([{ headId: 'old', tailId: 'tool', verification: 'unknown' }]);
    expect((await db.roQuery("MATCH (e:Entity {id:'old'}) RETURN e.sampleIds AS ids")).data).toEqual([{ ids: ['one','two','three'] }]);
    expect((await db.roQuery('CALL db.constraints()')).data).toEqual(expect.arrayContaining([
      expect.objectContaining({ properties: expect.arrayContaining(['scope','text','type']), status:'OPERATIONAL' }),
    ]));
  }
});

it('keeps the old uniqueness guarantee if two legacy keys share one id', async () => {
  const legacy = await createClient({ driver: 'falkordblite', databasePath: process.cwd() + '/mixed' });
  try {
    await legacy.query("CREATE (:Entity {text:'One',type:'Decision',id:'dup'}),(:Entity {text:'Two',type:'Decision',id:'dup'})");
    await legacy.query('CREATE INDEX FOR (e:Entity) ON (e.text,e.type)');
    await legacy.graph!.constraintCreate(ConstraintType.UNIQUE, EntityType.NODE, 'Entity', 'text', 'type');
    await expect(legacy.ensureIndexes()).rejects.toThrow(/id.*retained/i);
    expect((await legacy.roQuery('CALL db.constraints()')).data).toEqual(expect.arrayContaining([
      expect.objectContaining({ properties: ['text','type'], status: 'OPERATIONAL' }),
    ]));
  } finally {
    await legacy.close();
  }
});

it('K15 accepts a finished concurrent migration after losing the drop race',async()=>{
  await db?.close();
  db=await createClient({driver:'falkordblite',databasePath:process.cwd()+'/race'});
  await db.query('CREATE INDEX FOR (e:Entity) ON (e.text,e.type)');
  await db.graph!.constraintCreate(ConstraintType.UNIQUE,EntityType.NODE,'Entity','text','type');
  const second=await createClient({driver:'falkordblite',databasePath:process.cwd()+'/race'});
  const drop=db.graph!.constraintDrop.bind(db.graph!);
  db.graph!.constraintDrop=async (...args)=>{
    await second.ensureIndexes();
    return drop(...args);
  };
  try {await db.ensureIndexes();} finally {await second.close();}
  expect((await db.roQuery('CALL db.constraints()')).data).toHaveLength(2);
});
