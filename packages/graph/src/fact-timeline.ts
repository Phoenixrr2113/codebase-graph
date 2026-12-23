import type { RelationshipFilter, TemporalQueryResult } from './knowledge-operations';

export interface Assertion extends TemporalQueryResult {
  version: string;
  recordedAt: number;
  effectiveAt: number;
  score?: number;
  endpoints: string;
}

function compare(a: Assertion, b: Assertion): number {
  return (
    a.effectiveAt - b.effectiveAt ||
    a.recordedAt - b.recordedAt ||
    (a.version > b.version ? 1 : a.version < b.version ? -1 : 0)
  );
}

function matches(row: Assertion, source?: string): boolean {
  return !source || !!row.source?.startsWith(source) || !!row.sampleIds?.some((s) => s.startsWith(source));
}

function end(row: Assertion, includeExpired = false): number {
  return Math.min(
    row.invalidAt ?? Infinity,
    row.expiredAt ?? Infinity,
    includeExpired ? Infinity : (row.forgetAfter ?? Infinity),
  );
}

/** Resolve one directed, typed pair. Select before filtering by proof or expiration. */
export function resolveFacts(
  records: Assertion[],
  at: number,
  filter: RelationshipFilter = {},
  history = false,
  range?: { from: number; to: number },
): TemporalQueryResult[] {
  const rows = history || range ? [...records].sort(compare) : records;
  // A replacement that starts earlier already covers the withdrawn boundary.
  const replacements = new Map(rows.filter((r) => r.replaces).map((r) => [r.replaces, r.effectiveAt]));
  const visible = rows.filter((r) => !r.withdrawn || (replacements.get(r.version) ?? Infinity) > r.effectiveAt);
  let winner: Assertion | undefined;
  for (const row of visible) {
    if (row.effectiveAt > at) continue;
    if (!winner || compare(row, winner) > 0) winner = row;
  }
  const active = winner && !winner.withdrawn && at < end(winner, filter.includeExpired);
  if (history || range) {
    const boundaries = new Map(visible.map((r, i) => [r, visible[i + 1]?.effectiveAt]));
    return rows.flatMap((row): (TemporalQueryResult & { change?: string })[] => {
      if (!matches(row, filter.source)) return [];
      const next = boundaries.get(row) ?? Infinity;
      const until = Math.min(next, row.invalidAt ?? Infinity);
      const entry = { ...row, isActive: !!active && row === winner, invalidAt: Number.isFinite(until) ? until : null };
      if (!range) return [entry];
      const stop = end(entry);
      if (row.withdrawn || stop <= row.effectiveAt) return [];
      const inside = (t: number): boolean => range.from <= t && t <= range.to;
      return [
        ...(inside(row.effectiveAt) ? [{ ...entry, change: 'established' }] : []),
        ...(inside(stop) ? [{ ...entry, change: 'superseded', invalidAt: stop }] : []),
      ];
    });
  }
  if (!winner || !active) return [];
  // Walk backwards through uninterrupted matching assertions. A bounded
  // winner can leave a gap even when every version says the same thing.
  const support: Assertion[] = [];
  let nextStart = at;
  for (const row of visible.sort((a, b) => compare(b, a))) {
    if (row.effectiveAt > at) continue;
    const stop = end(row, filter.includeExpired);
    if (row.withdrawn || row.fact !== winner.fact || stop < nextStart) break;
    if (at < stop && matches(row, filter.source)) support.push(row);
    nextStart = row.effectiveAt;
  }
  const primary = support.find((r) => r.verification === 'verified' && r.evidence) ?? support[0];
  if (!primary) return [];
  return [
    {
      ...winner,
      source: primary.source,
      turnId: primary.turnId,
      origin: primary.origin ?? 'unknown',
      verification:
        primary.verification === 'verified' && !primary.evidence ? 'unverified' : (primary.verification ?? 'unknown'),
      evidence: primary.evidence ?? null,
      sampleIds: [...new Set(support.flatMap((r) => r.sampleIds ?? []))],
      turns: support.flatMap((r) => (r.turnId ? [{ source: r.source ?? '', turnId: r.turnId, time: r.validAt }] : [])),
      proofs: support.map((r) => ({
        version: r.version,
        source: r.source ?? null,
        sampleIds: r.sampleIds ?? [],
        evidence: r.evidence ?? null,
        endpoints: r.endpoints,
        turnId: r.turnId ?? null,
      })),
    },
  ];
}
