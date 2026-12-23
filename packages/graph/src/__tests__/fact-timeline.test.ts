import { expect, it, vi } from 'vitest';
import { useEmbeddedSandbox } from '../../../../scripts/__tests__/embedded-sandbox';
import { createClient, type GraphClient } from '../client';
import { start, transition, type Version } from '../fact-timeline';
import { activeFact, createKnowledgeOperations } from '../knowledge-operations';

let db: GraphClient;
useEmbeddedSandbox(async () => db?.close());

type Step = {
  kind: 'write' | 'invalidate' | 'correction' | 'merge';
  at: number | null;
  now: number;
  fact: string;
  end?: number;
  forget?: number;
};
const ticks = Array.from({ length: 72 }, (_, i) => i);

// Independent reference: paint individual milliseconds. A change wipes out
// the suffix up to the next start, even when the new fact ends sooner.
function paint(cells: string[], starts: Set<number>, step: Step): void {
  const at = step.at ?? step.now;
  if (step.kind === 'correction' || step.kind === 'invalidate') {
    const prior = cells[at];
    if (!prior) return;
    for (const t of ticks)
      if (cells[t] === prior && (step.kind === 'correction' || t >= at))
        cells[t] = step.kind === 'correction' ? step.fact : '';
    return;
  }
  const next = ticks.find((t) => t > at && starts.has(t)) ?? ticks.length;
  starts.add(at);
  cells.fill('', at, next);
  cells.fill(step.fact, at, Math.min(next, step.end ?? Infinity, step.forget ?? Infinity));
}

function sequence(seed: number): Step[] {
  let n = seed;
  const draw = (max: number): number => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    return Math.floor((n / 4294967296) * max);
  };
  const steps: Step[] = [];
  for (let i = 0; i < 10; i++) {
    const now = 40 + i;
    const at = draw(6) * 5 + 5;
    const fact = 'v' + i;
    const base = { at, now, fact };
    const pick = i === 0 ? 0 : draw(9);
    if (pick === 1) steps.push({ ...base, kind: 'write', at: null });
    else if (pick === 2) steps.push({ ...base, kind: 'write', end: at + 1 + draw(10) });
    else if (pick === 3) steps.push({ ...base, kind: 'write', forget: at + 1 + draw(10) });
    else if (pick === 4) steps.push({ ...base, kind: 'invalidate', at: now });
    else if (pick === 5) steps.push({ ...base, kind: 'correction' });
    else if (pick === 6) steps.push({ ...base, kind: 'merge' });
    else if (pick === 7) steps.push(steps[0]!);
    else steps.push({ ...base, kind: 'write' });
  }
  return steps;
}

it('compares 3000 fixed seeds, including 300 persisted sequences, at every millisecond', async () => {
  db = await createClient();
  await db.ensureIndexes();
  const ops = createKnowledgeOperations(db);
  for (let seed = 1; seed <= 3000; seed++) {
    const persist = seed % 10 === 0;
    const steps = sequence(seed);
    const cells = ticks.map(() => '');
    const seen = new Set<string>();
    const starts = new Set<number>();
    let versions: Version[] = [];
    const pair = { headText: 'A', headType: 'T', tailText: 'B', tailType: 'T', type: 'USES' };
    if (persist) {
      await db.query('MATCH (n) DETACH DELETE n');
      await ops.importEntitiesAndRelationships(
        [
          { text: 'A', type: 'T' },
          { text: 'B', type: 'T' },
        ],
        [],
        'fixture',
      );
    }
    for (const [i, step] of steps.entries()) {
      try {
        const { at, now, fact, kind } = step;
        const value: Version = {
          edge: i,
          fact,
          valid_at: at,
          created_at: now,
          ...(step.end && { invalid_at: step.end }),
          ...(step.forget && { forget_after: step.forget }),
        };
        const missing = kind === 'correction' && !cells[at ?? now];
        const apply = () =>
          transition(
            versions,
            kind === 'invalidate'
              ? { kind, at: now }
              : kind === 'merge'
                ? { kind, value, now }
                : { kind: 'write', correction: kind === 'correction', key: fact, value },
          );
        if (missing) expect(apply).toThrow(/correct/);
        else versions = apply();
        if (!seen.has(fact)) paint(cells, starts, step);
        seen.add(fact);
        for (const t of ticks) {
          const answers = versions.filter(
            (v) =>
              !v.withdrawn && start(v) <= t && (v.invalid_at ?? Infinity) > t && (v.forget_after ?? Infinity) > t,
          );
          if (answers.length > 1 || (answers[0]?.fact ?? '') !== cells[t]) throw new Error('model mismatch at ' + t);
        }
        if (!persist) continue;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
        try {
          const write = {
            ...pair,
            fact,
            validAt: at,
            sampleId: fact,
            correction: kind === 'correction',
            ...(step.end && { invalidAt: step.end }),
            ...(step.forget && { forgetAfter: new Date(step.forget).toISOString() }),
          };
          if (kind === 'invalidate') await ops.invalidateRelationship('A', 'T', 'B', 'T', 'USES');
          else if (kind === 'merge') {
            await ops.createEntity({ text: 'Alias', type: 'T' });
            await ops.createRelationship({ ...write, headText: 'Alias' });
            const result = await ops.mergeEntities('A', 'T', 'Alias', 'T');
            if (!result.deleted) throw new Error(result.errors.join(', '));
          } else if (missing) await expect(ops.createRelationship(write)).rejects.toThrow(/correct/);
          else await ops.createRelationship(write);
        } finally {
          clock.mockRestore();
        }
        const rows = await db.roQuery<{ t: number; fact: string }>(`
          MATCH (:Entity {text:'A'})-[r:RELATES_TO]->(:Entity {text:'B'})
          UNWIND range(0,71) AS t WITH r,t WHERE ${activeFact('r', 't')} RETURN t,r.fact AS fact`);
        const actual = ticks.map(() => '');
        for (const { t, fact } of rows.data) {
          if (actual[t]) throw new Error('database overlap at ' + t);
          actual[t] = fact;
        }
        const bad = ticks.find((t) => actual[t] !== cells[t]);
        if (bad !== undefined) throw new Error(`database mismatch at ${bad}: ${actual[bad]} vs ${cells[bad]}`);
      } catch (error) {
        throw new Error(
          `seed ${seed}, first failing prefix ${JSON.stringify(steps.slice(0, i + 1))}: ${String(error)}`,
        );
      }
    }
  }
}, 59000);
