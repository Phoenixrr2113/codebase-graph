// Independent oracle. Paint a separate slot for every millisecond, including gaps.
export type Event = {
  kind: 'add' | 'merge' | 'retry' | 'correct' | 'invalidate';
  now: number;
  date: number | null;
  fact: string;
  id: string;
  end?: number;
  deadline?: number;
};
export const ticks = Array.from({ length: 72 }, (_, i) => i);

export function scenario(seed: number): Event[] {
  let state = seed;
  const draw = (n: number): number =>
    Math.floor(((state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 4294967296) * n);
  const steps: Event[] = [];
  for (let i = 0; i < 10; i++) {
    const now = 40 + i,
      date = 5 + 5 * draw(6),
      choice = i ? draw(10) : 0;
    if (choice === 7) {
      steps.push({ ...steps[0]!, kind: 'retry' });
      continue;
    }
    steps.push({
      now,
      date: choice === 1 ? null : date,
      fact: ['blue', 'green', 'red'][draw(3)]!,
      id: String(i),
      kind: choice === 4 ? 'invalidate' : choice === 5 ? 'correct' : choice >= 6 ? 'merge' : 'add',
      ...(choice === 2 || choice === 8 ? { end: date + 1 + draw(10) } : {}),
      ...(choice === 3 || choice === 9 ? { deadline: date + 1 + draw(10) } : {}),
    });
  }
  return steps;
}

export function model(): { slots: (Event | undefined)[]; apply: (e: Event) => Event | undefined } {
  const slots: (Event | undefined)[] = ticks.map(() => undefined);
  const starts = new Set<number>();
  function apply(e: Event): Event | undefined {
    if (e.kind === 'retry') return;
    const start = e.kind === 'invalidate' ? e.now : (e.date ?? e.now);
    const prev = slots[start];
    if (e.kind === 'invalidate' || e.kind === 'correct') {
      if (!prev) return;
      for (const t of ticks)
        if (slots[t] === prev) {
          if (e.kind === 'correct') slots[t] = e;
          else if (t >= start) slots[t] = undefined;
        }
      return prev;
    }
    starts.add(start);
    const stop = ticks.find((t) => t > start && starts.has(t)) ?? ticks.length;
    slots.fill(undefined, start, stop);
    slots.fill(e, start, Math.min(stop, e.end ?? Infinity, e.deadline ?? Infinity));
    return;
  }
  return { slots, apply };
}
