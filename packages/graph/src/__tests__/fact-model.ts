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
  const events: Event[] = [];
  function apply(e: Event): Event | undefined {
    if (e.kind === 'retry') return;
    let previous: Event | undefined;
    if (e.kind === 'invalidate') {
      previous = slots[e.now];
      if (previous) previous.end = e.now;
    } else {
      if (e.kind === 'correct') {
        previous = events.slice().reverse().find(row => !row.end && !row.deadline);
        if (!previous) return;
        events.splice(events.indexOf(previous), 1);
      }
      events.push(e);
    }
    slots.fill(undefined);
    for (const row of [...events].sort((a,b) => (a.date ?? a.now) - (b.date ?? b.now))) {
      const start = row.date ?? row.now;
      slots.fill(undefined, start);
      slots.fill(row, start, Math.min(row.end ?? ticks.length, row.deadline ?? ticks.length));
    }
    return previous;
  }
  return { slots, apply };
}
