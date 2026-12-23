type Row = Record<string, unknown>;

function date(value: unknown): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  return new Date(value).toISOString().replace(/T00:00:00\.000Z$/, '');
}

function shortId(version: unknown): string | undefined {
  return typeof version === 'string' ? version.replace(/^.*-([0-9a-f]{12})$/, '$1') : undefined;
}

function summary(row: Row, subject: unknown, scope: unknown, ambiguous: Set<unknown>): Row {
  const { headText, tailText, headProject, tailProject, version, fact, reason, change, isActive } = row;
  const proofs: Row[] = Array.isArray(row.proofs) ? row.proofs : [];
  const sources = [...new Set([row.source, ...(Array.isArray(row.sampleIds) ? row.sampleIds : [])]
    .filter(s => s && s !== 'unknown'))];
  const sourceCount = new Set([...sources,...proofs.map(p=>p.source).filter(s=>s && s!=='unknown')]).size;
  const receipts = proofs.slice(0,2).flatMap(p=>{
    if (!p.evidence && proofs.length===1) return [];
    return [{source:p.source, evidence:p.evidence, version:shortId(p.version), reason:p.reason,
      validAt:date(p.validAt), invalidAt:date(p.invalidAt), confidence:p.confidence,
      verified:p.verification===undefined ? undefined : p.verification==='verified'}];
  });
  const extra = sourceCount > 2 || proofs.length > 2;
  return {
    ...(headText
      ? {
          head: headText !== subject ? headText : undefined,
          tail: tailText !== subject || headText === tailText ? tailText : undefined,
          headType: ambiguous.has(headText) ? row.headType : undefined,
          tailType: ambiguous.has(tailText) ? row.tailType : undefined,
          type: row.relationType,
          ...(headProject === tailProject
            ? { project: scope ? undefined : headProject }
            : { headProject, tailProject }),
        }
      : { text: row.text, type: row.type, project: row.project }),
    fact,
    reason,
    validAt: date(row.validAt),
    change,
    isActive,
    withdrawn: row.withdrawn || undefined,
    invalidAt: date(row.invalidAt),
    forgetAfter: date(row.forgetAfter),
    expired: typeof row.forgetAfter === 'number' && row.forgetAfter <= Date.now() || undefined,
    source: sources.length > 1 ? sources.slice(0, 2) : sources[0],
    verified: row.verification === 'verified',
    version: shortId(version),
    proofs: receipts.length ? receipts : undefined,
    moreSources: sourceCount > 2 ? sourceCount - 2 : undefined,
    moreProofs: proofs.length > 2 ? proofs.length - 2 : undefined,
    ...(extra && { more: 'details:true' }),
  };
}

/** Serialize once at the MCP boundary. Keep full rows for internal consumers. */
export function knowledgeReply(value: unknown, details: boolean): string {
  if (details || !value || typeof value !== 'object') return JSON.stringify(value);
  const row = value as Row;
  const subject = row.entity ?? row.speaker;
  const facts: Row[] = Array.isArray(row.relationships) ? row.relationships : [];
  const scope = facts[0]?.headProject;
  const sharedScope =
    scope && facts.every((r: Row) => r.headProject === scope && r.tailProject === scope) ? scope : undefined;
  return JSON.stringify({ ...row, project: sharedScope || row.project }, (key, item: unknown) => {
    if (
      item == null ||
      item === '' ||
      ['_meta', 'entityId', 'id', 'relationshipCount', 'count', 'message', 'metadata', 'extracted'].includes(key)
    )
      return;
    if (!Array.isArray(item)) return item;
    if (['facts', 'timeline', 'changes', 'relationships', 'entities'].includes(key)) {
      const types = new Map<unknown,unknown>();
      const ambiguous = new Set<unknown>();
      for (const row of item) for (const side of ['head','tail']) {
        const name = row[side+'Text'], type = row[side+'Type'];
        if (types.has(name) && types.get(name)!==type) ambiguous.add(name);
        types.set(name,type);
      }
      return item.map((r: Row) => summary(r, subject, sharedScope, ambiguous));
    }
    if (key === 'bridges')
      return item.map((r: Row) => ({
        project: r.project === sharedScope ? undefined : r.project,
        path: r.path ?? (r.targetLabel === 'File' ? r.targetValue : undefined),
        symbol: r.targetLabel !== 'File' ? r.targetValue : undefined,
      }));
    if (key === 'outcomes') {
      const failures = item.filter((r: Row) => !r.stored);
      return failures.length ? failures : undefined;
    }
    return item;
  });
}
