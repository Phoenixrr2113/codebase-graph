import { expect, it, vi } from 'vitest';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { createClient, type GraphClient } from '../client';
import { resolveFacts, type Assertion } from '../fact-timeline';
import { createKnowledgeOperations } from '../knowledge-operations';
import { model, scenario, ticks } from './fact-model';

let db: GraphClient;
useEmbeddedSandbox(async () => db?.close());
const pair = { headText: 'A', headType: 'T', tailText: 'B', tailType: 'T', type: 'USES' };

it('compares 3000 fixed seeds, including 300 persisted sequences, at every millisecond', async () => {
  db = await createClient();
  await db.ensureIndexes();
  const other = await createClient();
  const writers = [createKnowledgeOperations(db), createKnowledgeOperations(other)];
  try {
    for (let seed = 1; seed <= 3000; seed++) {
      const oracle = model(),
        steps = scenario(seed),
        rows: Assertion[] = [];
      const persist = seed % 10 === 0;
      if (persist) {
        await db.query('MATCH (n) DETACH DELETE n');
        await writers[0]!.importEntitiesAndRelationships(
          ['A', 'B'].map((text) => ({ text, type: 'T' })),
          [],
          'seed',
        );
      }
      for (const [i, e] of steps.entries()) {
        const ops = writers[i % 2]!;
        const previous = oracle.apply(e);
        const target = rows.find((r) => r.source === previous?.id);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(e.now);
        try {
          const write = {
            ...pair,
            fact: e.fact,
            source: e.id,
            requestId: e.id,
            validAt: e.date,
            ...(e.end && { invalidAt: e.end }),
            ...(e.deadline && { forgetAfter: new Date(e.deadline).toISOString() }),
          };
          if (e.kind === 'invalidate') {
            if (target) target.expiredAt = e.now;
            if (persist) expect(await ops.invalidateRelationship('A', 'T', 'B', 'T', 'USES')).toBe(!!target);
          } else if (e.kind === 'correct') {
            if (target) {
              if (persist)
                await ops.createRelationship({
                  ...pair,
                  source: e.id,
                  fact: e.fact,
                  validAt: e.date, correction: true,
                  replaces: target.version,
                });
              rows.push({
                ...target, validAt: e.date, effectiveAt: e.date!,
                source: e.id,
                version: e.id,
                replaces: target.version,
                fact: e.fact,
                recordedAt: e.now,
              });
              target.withdrawn = true;
            } else if (persist)
              await expect(ops.createRelationship({ ...pair, validAt: e.date, correction: true, replaces: 'missing' })).rejects.toThrow(
                /correct/,
              );
          } else {
            if (e.kind !== 'retry')
              rows.push({
                ...pair,
                relationType: 'USES',
                confidence: 1,
                endpoints: 'AB',
                source: e.id,
                version: e.id,
                fact: e.fact,
                validAt: e.date,
                effectiveAt: e.date ?? e.now,
                recordedAt: e.now,
                invalidAt: e.end ?? null,
                forgetAfter: e.deadline ?? null,
              });
            if (persist && e.kind === 'merge') {
              await ops.createEntity({ text: 'Alias', type: 'T' });
              await ops.createRelationship({ ...write, headText: 'Alias' });
              expect((await ops.mergeEntities('A', 'T', 'Alias', 'T')).deleted).toBe(true);
            } else if (persist) await ops.createRelationship(write);
          }
          if (persist) {
            // Read the stored dates, without replacing explicit bounds with projected timeline ends.
            const raw = await db.roQuery<Assertion>(`MATCH (:Entity {text:'A'})-[r:RELATES_TO]->(:Entity {text:'B'})
              RETURN r.source AS source,r.version AS version,r.replaces AS replaces,r.fact AS fact,r.created_at AS recordedAt,
                r.effective_at AS effectiveAt,r.withdrawn AS withdrawn,r.invalid_at AS invalidAt,
                r.expired_at AS expiredAt,r.forget_after AS forgetAfter`);
            expect(raw.data.length).toBe(rows.length);
            rows.splice(0, rows.length, ...raw.data);
          }
          for (const t of ticks) {
            const actual = resolveFacts(rows, t);
            if (
              actual.length > 1 ||
              actual[0]?.source !== oracle.slots[t]?.id ||
              actual[0]?.fact !== oracle.slots[t]?.fact
            )
              throw new Error('model mismatch at ' + t);
          }
        } catch (error) {
          throw new Error(
            `seed ${seed}, first failing prefix ${JSON.stringify(steps.slice(0, i + 1))}: ${String(error)}`,
          );
        } finally {
          clock.mockRestore();
        }
      }
    }
  } finally {
    await other.close();
  }
}, 59000);
