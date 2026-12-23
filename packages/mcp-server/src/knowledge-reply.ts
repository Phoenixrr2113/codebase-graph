type Row = Record<string, unknown>;

function date(value: unknown): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  return new Date(value).toISOString().replace(/T00:00:00\.000Z$/, '');
}

function summary(row: Row, subject: unknown, scope: unknown): Row {
  const { headText, tailText, headProject, tailProject, version, fact, reason, change, isActive } = row;
  const sources = [...new Set([row.source, ...(Array.isArray(row.sampleIds) ? row.sampleIds : [])])].filter(
    (s) => s && s !== 'unknown',
  );
  const proofs = Array.isArray(row.proofs) ? row.proofs : [];
  const receipts = proofs.slice(0,2).flatMap((p:Row)=>p.evidence ? [{source:p.source,evidence:p.evidence}] : []);
  const extra = sources.length > 2 || proofs.length > 2;
  return {
    ...(headText
      ? {
          head: headText !== subject ? headText : undefined,
          tail: tailText !== subject || headText === tailText ? tailText : undefined,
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
    ...(change || isActive !== undefined ? { invalidAt: date(row.invalidAt), forgetAfter: date(row.forgetAfter) } : {}),
    source: sources.length > 1 ? sources.slice(0, 2) : sources[0],
    verified: row.verification === 'verified',
    version: typeof version === 'string' ? version.replace(/^.*-([0-9a-f]{12})$/, '$1') : undefined,
    proofs: receipts.length ? receipts : undefined,
    moreSources: sources.length > 2 ? sources.length - 2 : undefined,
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
    if (['facts', 'timeline', 'changes', 'relationships', 'entities'].includes(key))
      return item.map((r: Row) => summary(r, subject, sharedScope));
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
