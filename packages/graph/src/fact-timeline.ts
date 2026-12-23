// Names mirror the edge properties. The database keeps opaque properties and
// vectors on the original edge, including while moving it to another endpoint.
export type Citation = [
  source: string,
  turn: string,
  time: number | '',
  sample: string,
  effective: number,
  proof: string,
  origin: string,
  from: string,
  deadline: number | '',
  reason: string,
];

export interface Version {
  edge: number;
  fact?: string | null;
  valid_at?: number | null;
  effective_at?: number;
  invalid_at?: number | null;
  created_at?: number;
  expired_at?: number | null;
  withdrawn?: boolean;
  forget_after?: number | null;
  forget_reason?: string | null;
  sampleIds?: string[];
  source?: string | null;
  turnId?: string | null;
  turns?: [string, string, number | ''][];
  citations?: Citation[];
  evidence?: string | null;
  verification?: string;
  origin?: string;
  events?: string[];
  version?: string;
  replaces?: string;
}

export type FactEvent =
  | { kind: 'invalidate'; at: number; expected?: string | null | undefined }
  | { kind: 'write'; value: Version; correction: boolean; key: string; target?: string | undefined }
  | { kind: 'merge'; value: Version; now: number };

export function start(v: Version): number {
  return v.effective_at ?? v.valid_at ?? v.created_at ?? 0;
}

function end(v: Version): number {
  return Math.min(v.invalid_at ?? Infinity, v.forget_after ?? Infinity, v.expired_at ?? Infinity);
}

function unique<T>(items: T[]): T[] {
  return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
}

function combine(a: Version, b: Version): Version {
  return {
    ...a,
    sampleIds: unique([...(a.sampleIds ?? []), ...(b.sampleIds ?? [])]),
    turns: unique([...(a.turns ?? []), ...(b.turns ?? [])]),
    citations: unique([...(a.citations ?? []), ...(b.citations ?? [])]),
    events: unique([...(a.events ?? []), ...(b.events ?? [])]),
    ...(b.evidence && !a.evidence ? { evidence: b.evidence, verification: 'verified' } : {}),
  };
}

/** A write cuts the preceding period permanently. No wall clock or I/O here. */
export function transition(versions: Version[], event: FactEvent): Version[] {
  const live = versions.filter((v) => !v.withdrawn);
  const at = event.kind === 'invalidate' ? event.at : start(event.value);
  const prior = live.find((v) => start(v) <= at && at < end(v));
  if (event.kind === 'invalidate') {
    if (!prior || (event.expected !== undefined && event.expected !== (prior.fact ?? null))) return versions;
    return versions.map((v) => (v === prior ? { ...v, invalid_at: at } : v));
  }
  let value = event.value;
  if (event.kind === 'merge' && (value.withdrawn || end(value) <= at)) return [...versions, value];
  if (event.kind === 'write') {
    const retry = versions.find(
      (v) => v.events?.includes(event.key) && (event.target === undefined || event.target === v.replaces),
    );
    if (retry) return versions;
    value = { ...value, events: [event.key] };
    if (event.correction) {
      const old = event.target === undefined ? prior : live.find((v) => v.version === event.target);
      if (!old) throw new Error('No assertion to correct');
      value = {
        ...value,
        ...(old.version && { replaces: old.version }),
        valid_at: event.target && value.valid_at != null ? value.valid_at : (old.valid_at ?? null),
        effective_at: event.target && value.valid_at != null ? value.valid_at : start(old),
        invalid_at: value.invalid_at === undefined ? (old.invalid_at ?? null) : value.invalid_at,
        forget_after: value.forget_after === undefined ? (old.forget_after ?? null) : value.forget_after,
        forget_reason: value.forget_reason === undefined ? (old.forget_reason ?? null) : value.forget_reason,
      };
      if (end(value) <= start(value)) throw new Error('Invalid validity interval');
      if (start(value) < start(old) && live.some((v) => v !== old && start(v) < start(old) && end(v) > start(value)))
        throw new Error('Correction overlaps an earlier assertion');
      const next = live.filter((v) => v !== old && start(v) > start(value)).map(start);
      if (end(value) > Math.min(...next)) throw new Error('Correction overlaps a later assertion');
      return [
        ...versions.map((v) => (v === old ? { ...v, withdrawn: true, expired_at: value.created_at! } : v)),
        value,
      ];
    }
    if (end(value) <= at) throw new Error('Invalid validity interval');
    // A source already on a closed assertion cannot implicitly reactivate it.
    const closed = versions.find(
      (v) =>
        v.fact === value.fact &&
        end(v) <= at &&
        value.source &&
        v.citations?.some((c) => c[0] === value.source && c[1] === (value.turnId ?? '')),
    );
    if (closed) return versions;
  }
  const next = Math.min(...live.filter((v) => start(v) > at).map(start));
  if (
    prior &&
    prior.fact === value.fact &&
    (value.invalid_at ?? prior.invalid_at) === prior.invalid_at &&
    (value.forget_after ?? prior.forget_after) === prior.forget_after
  ) {
    const combined = combine(prior, value);
    // Retain the moved edge and its original metadata in history.
    const result = versions.map((v) => (v === prior ? combined : v));
    if (event.kind === 'merge') result.push({ ...value, invalid_at: at });
    return result;
  }
  if (next < (value.invalid_at ?? Infinity)) value = { ...value, invalid_at: next };
  const result = versions.map((v) => {
    if (v.withdrawn) return v;
    if (start(v) === next && v.fact === value.fact && event.kind === 'write') return combine(v, value);
    if (start(v) <= at && at < (v.invalid_at ?? Infinity)) return { ...v, invalid_at: at };
    return v;
  });
  // An already forgotten alias is historical evidence only. Preserve the
  // canonical assertion outside that window, never past an explicit end.
  if (
    prior &&
    event.kind === 'merge' &&
    value.forget_after != null &&
    value.forget_after <= event.now &&
    value.forget_after < (value.invalid_at ?? Infinity) &&
    value.forget_after < end(prior)
  ) {
    result.push({ ...prior, effective_at: value.forget_after });
  }
  return [...result, value];
}
