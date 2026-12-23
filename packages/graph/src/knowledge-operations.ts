import { transition, start, type Version, type FactEvent } from './fact-timeline';
import { knowledgeTime } from '@codegraph/types';
/**
 * @codegraph/graph - Knowledge Graph Operations
 *
 * CRUD + temporal memory operations for the knowledge graph layer (NLC merger).
 * These operations target the Entity node table and RELATES_TO edge table.
 *
 * Engine: FalkorDB (primary), FalkorDBLite (local)
 * Cypher: FalkorDB-compatible (coalesce + list concat, IN operator)
 *
 * Key design decisions:
 * - Uses codebase-graph's GraphClient interface (driver-agnostic)
 * - Single RELATES_TO table with type property (Graphiti pattern)
 * - Deterministic default Entity ids derived from the Entity merge key
 * - Atomic upserts via MERGE (entities) and conditional interval transitions (relationships)
 * - Embedding vectors passed in from caller (inference layer handles generation)
 * - Bi-temporal fields on edges (valid_at, invalid_at, created_at, expired_at)
 */

import type { GraphClient, QueryParams } from './client';
import { createLogger, trace, toErrorMessage } from '@codegraph/logger';

const logger = createLogger({ namespace: 'graph:knowledge-operations' });

export function deriveEntityId(text: string, type: string, project = ''): string {
  if (project) return `ScopedEntity:${JSON.stringify([project, type, text])}`;
  if (type.includes(':') || text.includes(':')) return `SharedEntity:${JSON.stringify([type, text])}`;
  return `Entity:${type}:${text}`;
}

// ============================================================================
// Types
// ============================================================================

interface Evidence {
  origin?: 'extracted' | 'stated' | 'unknown';
  verification?: 'verified' | 'unverified' | 'unknown';
  evidence?: string | null;
}

function trust(input: Evidence & { properties?: Record<string, unknown> }): QueryParams {
  const origin = input.origin === 'extracted' ? 'extracted' : 'stated';
  const evidence = input.evidence ?? input.properties?.['evidence'];
  const verified = (input.verification ?? input.properties?.['verification']) === 'verified';
  if (verified && (typeof evidence !== 'string' || !evidence.trim())) throw new Error('Verification requires evidence');
  return { origin, verification: verified ? 'verified' : 'unverified', evidence: verified ? String(evidence) : null };
}

export interface KnowledgeEntity extends Evidence {
  project?: string | undefined;
  id?: string;
  text: string;
  type: string;
  confidence?: number;
  embedding?: number[] | null;
  sampleId?: string;
  properties?: Record<string, unknown>;
}

export interface KnowledgeRelationship extends Evidence {
  headProject?: string | undefined;
  tailProject?: string | undefined;
  correction?: boolean;
  replaces?: number;
  turnId?: string | undefined;
  source?: string | undefined;
  headText: string;
  headType: string;
  tailText: string;
  tailType: string;
  type: string;
  confidence?: number;
  fact?: string;
  factEmbedding?: number[] | null;
  sampleId?: string;
  validAt?: number | null;
  invalidAt?: number | null;
  properties?: Record<string, unknown>;
  /**
   * ISO 8601 timestamp after which this fact is no longer valid.
   * Stored as epoch ms on the edge. Filtered from recall results after expiry
   * unless `includeExpired: true` is passed to getRelationships.
   */
  forgetAfter?: string | null;
  /** Short phrase explaining why the fact expires (e.g., "scheduled event"). */
  forgetReason?: string | null;
}

export interface DecayConfig {
  /** How much to reduce relevanceScore per run (e.g. 0.013 = 1.3%) */
  decayRate: number;
  /** Minimum age in ms before decay starts (e.g. 604800000 = 7 days) */
  minAge: number;
  /** Minimum relevanceScore to keep (below this, entity can be pruned) */
  minRelevance: number;
}

export interface MemoryStats {
  totalEntities: number;
  avgRelevance: number;
  lowRelevanceCount: number;
  oldestAccess: number | null;
  newestAccess: number | null;
}

export interface EntitySearchResult extends Evidence {
  project?: string;
  score?: number;
  id: string;
  text: string;
  type: string;
  confidence: number;
  relevanceScore: number;
  createdAt: number;
  lastAccessedAt: number;
  sampleIds?: string[] | undefined;
  embedding?: number[] | undefined;
}

export interface RelationshipResult extends Evidence {
  effectiveAt?: number;
  withdrawn?: boolean;
  version?: number;
  forgetReason?: string | null;
  headId?: string;
  headProject?: string;
  tailId?: string;
  tailProject?: string;
  headText: string;
  headType: string;
  tailText: string;
  tailType: string;
  relationType: string;
  confidence: number;
  fact: string | null;
  sampleIds?: string[];
  source?: string | undefined;
  turnId?: string | undefined;
  turns?: { source: string; turnId: string; time: number | null }[] | undefined;
  validAt?: number | null | undefined;
  invalidAt?: number | null;
  expiredAt?: number | null;
  forgetAfter?: number | null;
}

export type SpeakerMention = EntitySearchResult & Pick<RelationshipResult, 'source' | 'turnId' | 'turns' | 'validAt'> & {
  fact?: string | null;
};

export interface TemporalQueryResult extends RelationshipResult {
  validAt: number | null;
  invalidAt: number | null;
}

export interface TemporalChangeResult extends TemporalQueryResult {
  change: 'established' | 'superseded';
}

export interface FactSearchResult extends TemporalQueryResult { score: number }
export interface TimelineEntry extends TemporalQueryResult { isActive: boolean }

export interface EntityFilter {
  exactProject?: boolean;
  project?: string | undefined;
  type?: string | undefined;
  textContains?: string | undefined;
  source?: string | undefined;
  at?: number | undefined;
  minRelevance?: number | undefined;
  since?: number | undefined;
  limit?: number | undefined;
}

export interface RelationshipFilter {
  textContains?: string | undefined;
  entityText?: string | undefined;
  entityType?: string | undefined;
  relationType?: string | undefined;
  direction?: 'incoming' | 'outgoing' | 'both' | undefined;
  project?: string | undefined;
  source?: string | undefined;
  limit?: number | undefined;
  includeInvalidated?: boolean;
  includeExpired?: boolean;
  at?: number | undefined;
}

export interface ImportResult {
  entities: number;
  relationships: number;
  outcomes?: Array<{ kind: 'entity' | 'relationship'; index: number; turnId?: string; stored: boolean; id?: string; error?: string }>;
}

/**
 * ABOUT edge linking method — how the bridge was created.
 */
export type AboutLinkMethod = 'exact_match' | 'embedding_similarity' | 'llm_verified' | 'manual';

/**
 * Input for creating an ABOUT edge (Entity → Code Node).
 */
export interface AboutEdgeInput {
  project?: string | undefined;
  /** Text of the knowledge entity */
  entityText: string;
  /** Type of the knowledge entity */
  entityType: string;
  /** Label of the target code node (Function, Class, File, etc.) */
  targetLabel: string;
  /** Property name used to identify the target (e.g., 'name' for Function, 'path' for File) */
  targetKey: string;
  /** Value of the identifying property */
  targetValue: string;
  /** Match confidence (0.0–1.0) — name-match tier confidence */
  confidence: number;
  /**
   * Cross-encoder relevance score (0.0–1.0) from rerank verification, where the
   * pair is (document_context, "${label} ${name} in ${filePath}").
   * Optional: when missing, query-time code treats this edge as fully confident
   * (effective weight 1.0). Set by bridge-linker after rerank.
   */
  crossEncoderScore?: number;
  /** How the link was created */
  method: AboutLinkMethod;
}

/**
 * Result when querying ABOUT edges.
 */
export interface AboutEdgeResult {
  entityId?: string;
  project?: string;
  targetId?: string;
  /** Entity text */
  entityText: string;
  /** Entity type */
  entityType: string;
  /** Target node label (Function, Class, File, etc.) */
  targetLabel: string;
  /** Target identifying value (name or path) */
  targetValue: string;
  /** Match confidence */
  confidence: number;
  /** Linking method */
  method: string;
  /** ISO timestamp when the link was created */
  createdAt: string;
}

// ============================================================================
// Defaults
// ============================================================================

const DEFAULT_DECAY_CONFIG: DecayConfig = {
  decayRate: 0.013,        // 1.3% decay per run (~6 months to reach 0.1 from 1.0)
  minAge: 604800000,       // 7 days before decay starts
  minRelevance: 0.1,       // Keep if relevance >= 10%
};

/**
 * Result of a mergeEntities call. See mergeEntities' doc comment for the
 * partial-failure contract this shape exists to support.
 */
export interface MergeEntitiesResult {
  /** Count of RELATES_TO edges (outgoing + incoming) moved to the canonical entity */
  transferredRelationships: number;
  /** Count of ABOUT edges moved to the canonical entity */
  transferredAboutEdges: number;
  /** True only when every transfer step succeeded and the duplicate was deleted */
  success: boolean;
  /** True if the duplicate entity node was deleted (always false when success is false) */
  deleted: boolean;
  /** Human-readable descriptions of any step that failed, in the order they occurred */
  errors: string[];
}

// ============================================================================
// Knowledge Graph Operations Interface
// ============================================================================

export interface KnowledgeOperations {
  // --- Entity CRUD ---
  createEntity(entity: KnowledgeEntity): Promise<string>;
  searchEntities(query: EntityFilter): Promise<EntitySearchResult[]>;

  // --- Relationship CRUD ---
  createRelationship(rel: KnowledgeRelationship): Promise<void>;
  getRelationships(query: RelationshipFilter): Promise<RelationshipResult[]>;
  /** Invalidate a relationship by setting invalid_at to now. Used by conflict resolution. */
  invalidateRelationship(headText: string, headType: string, tailText: string, tailType: string, relationType: string, headProject?: string, tailProject?: string, expectedFact?: string | null): Promise<boolean>;

  // --- Batch Import ---
  importEntitiesAndRelationships(
    entities: KnowledgeEntity[],
    relationships: KnowledgeRelationship[],
    sampleId: string
  ): Promise<ImportResult>;

  // --- Temporal Memory ---
  touchEntity(text: string, type: string, project?: string, ids?: string[]): Promise<boolean>;
  decayRelevance(config?: Partial<DecayConfig>): Promise<{ decayed: number }>;
  pruneOldEntities(threshold?: number): Promise<{ pruned: number }>;
  getMemoryStats(): Promise<MemoryStats>;

  // --- Vector Search ---
  searchEntitiesByVector(embedding: number[], limit?: number, filter?: EntityFilter): Promise<EntitySearchResult[]>;

  // --- ABOUT Edges (Entity → Code Node bridge) ---
  createAboutEdge(input: AboutEdgeInput): Promise<boolean>;
  getAboutEdgesForEntity(entityText: string, entityType: string, limit?: number, project?: string): Promise<AboutEdgeResult[]>;
  // --- Entity Resolution ---
  /**
   * Merge duplicate entity into canonical: transfer relationships and ABOUT edges,
   * then delete the duplicate.
   *
   * Entities are identified by text and type within one project or shared scope. Nothing about that key requires the caller to
   * supply node identity, which means this function refuses up front,
   * before touching the graph, whenever the key does not unambiguously name
   * exactly two distinct physical nodes:
   *   - `canonicalText`/`canonicalType` equal `duplicateText`/`duplicateType`
   *     (a self-merge - also what a caller ends up asking for if two
   *     physical nodes happen to share a key, since text+type cannot tell
   *     them apart to name one as canonical and the other as duplicate).
   *   - either key currently matches more than one physical node.
   * Both cases return `success: false` with `errors` explaining why, and
   * touch nothing.
   *
   * Past that gate, the duplicate is only deleted when every transfer step
   * succeeds and both entities are confirmed to exist. If a transfer step
   * throws, or the canonical entity turns out not to exist (its edges would
   * have nowhere to go), the duplicate is left in place with `success:
   * false` and `errors` describing what went wrong, so the merge can be
   * retried. If the duplicate no longer exists (someone else already merged
   * it), that is treated as a no-op success: `success: true`, `deleted:
   * false`. Callers must check `success` rather than assuming the promise
   * resolving means the merge completed.
   */
  mergeEntities(canonicalText: string, canonicalType: string, duplicateText: string, duplicateType: string, project?: string): Promise<MergeEntitiesResult>;

  // --- Speaker Queries ---
  /** Get entities mentioned by a speaker (via SAID relationships) */
  getEntitiesBySpeaker(speakerText: string, limit?: number, filter?: RelationshipFilter): Promise<SpeakerMention[]>;

  // --- Fact Search ---
  /** Search relationships by fact embedding similarity */
  searchFactsByVector(embedding: number[], limit?: number, filter?: RelationshipFilter): Promise<FactSearchResult[]>;

  // --- Provenance ---
  /** Search entities by sampleId prefix */
  searchEntitiesBySource(sourcePrefix: string, limit?: number, filter?: EntityFilter): Promise<EntitySearchResult[]>;

  // --- Temporal Queries ---
  /** Reconstruct knowledge state at a specific point in time */
  queryAtPointInTime(timestamp: number, filter?: RelationshipFilter): Promise<TemporalQueryResult[]>;
  /** Find facts established or superseded within a time range */
  queryChangesInRange(from: number, to: number, filter?: RelationshipFilter): Promise<TemporalChangeResult[]>;
  /** Get full chronological history of an entity's relationships */
  getEntityTimeline(entityText: string, entityType?: string, filter?: RelationshipFilter): Promise<TimelineEntry[]>;
  /** Search entities by relevance score and last access time */
  searchByRelevance(opts: EntityFilter): Promise<EntitySearchResult[]>;

}

// ============================================================================
// Cypher Templates (FalkorDB-compatible)
// ============================================================================

// Legacy writers appended a list as a single element. The number of opening
// brackets bounds nesting depth. Keep first occurrence order on reads and writes.
export function sources(value: string): string {
  return `reduce(ids = [], item IN
    reduce(items = coalesce(${value}, []), depth IN range(1, size(split(toJSON(coalesce(${value}, [])), '[')) - 2) |
      reduce(flat = [], part IN items | flat + part))
    | CASE WHEN typeOf(item) = 'String' AND NOT item IN ids THEN ids + [item] ELSE ids END)`;
}

export function activeFact(edge = 'r', at = '$now'): string {
  return `NOT coalesce(${edge}.withdrawn,false) AND coalesce(${edge}.effective_at,${edge}.valid_at,${edge}.created_at,0) <= ${at}
    AND (${edge}.invalid_at IS NULL OR ${edge}.invalid_at > ${at})
    AND (${edge}.forget_after IS NULL OR ${edge}.forget_after > ${at})
    AND (${edge}.expired_at IS NULL OR ${edge}.expired_at > ${at})`;
}

const ENTITY_FIELDS = `n.id AS id, n.text AS text, n.type AS type, CASE WHEN coalesce(n.scope,-1)=-1 THEN '' ELSE n.scope END AS project,
  n.confidence AS confidence, n.relevanceScore AS relevanceScore, n.createdAt AS createdAt,
  n.lastAccessedAt AS lastAccessedAt, ${sources('n.sampleIds')} AS sampleIds,
  coalesce(n.origin,'unknown') AS origin, coalesce(n.verification,'unknown') AS verification, n.evidence AS evidence, n.proofs AS proofs`;
const FACT_FIELDS = `h.id AS headId, h.text AS headText, h.type AS headType, CASE WHEN coalesce(h.scope,-1)=-1 THEN '' ELSE h.scope END AS headProject,
  t.id AS tailId, t.text AS tailText, t.type AS tailType, CASE WHEN coalesce(t.scope,-1)=-1 THEN '' ELSE t.scope END AS tailProject,
  r.type AS relationType, r.confidence AS confidence, r.fact AS fact,
  id(r) AS version, coalesce(r.withdrawn,false) AS withdrawn, r.forget_reason AS forgetReason,
  coalesce(r.effective_at,r.valid_at,r.created_at,0) AS effectiveAt,r.valid_at AS validAt, r.invalid_at AS invalidAt, r.expired_at AS expiredAt, r.forget_after AS forgetAfter,
  r.source AS source, r.turnId AS turnId,
  [item IN coalesce(r.turns,[]) | {source:item[0], turnId:item[1], time:CASE WHEN item[2] <> '' THEN item[2] END}] AS turns, r.sampleIds AS sampleIds,
  coalesce(r.origin,'unknown') AS origin, coalesce(r.verification,'unknown') AS verification, r.evidence AS evidence, r.citations AS citations`;

const PAIR = `
    MATCH (h:Entity {text:$headText,type:$headType})
    WHERE coalesce(h.scope,-1)=$headProject
    WITH collect(h) AS heads WHERE size(heads)=1
    MATCH (t:Entity {text:$tailText,type:$tailType})
    WHERE coalesce(t.scope,-1)=$tailProject
    WITH heads, collect(t) AS tails WHERE size(tails)=1
    WITH heads[0] AS h, tails[0] AS t
`;
const VERSION = `{edge:id(r), fact:r.fact, valid_at:r.valid_at,
  effective_at:coalesce(r.effective_at,r.valid_at,r.created_at,0), created_at:r.created_at,
  invalid_at:r.invalid_at, expired_at:r.expired_at, withdrawn:coalesce(r.withdrawn,false),
  forget_after:r.forget_after, forget_reason:r.forget_reason, source:r.source, turnId:r.turnId,
  turns:coalesce(r.turns,[]),sampleIds:${sources('r.sampleIds')}, origin:r.origin,
  evidence:r.evidence,verification:r.verification,citations:coalesce(r.citations,[]),
  events:coalesce(r.events,[]),replaces:r.replaces}`;

const KG_CYPHER = {
  // --- Entity operations ---

  /**
   * Upsert entity — atomic MERGE replaces check-then-insert (QUAL.2).
   * ON CREATE: initializes all fields for a new entity.
   * ON MATCH: bumps access count and relevance for existing entity.
   * Embedding is set separately (see UPSERT_ENTITY_EMBEDDING) since vecf32()
   * can't be used inside MERGE ON CREATE SET.
   */
  UPSERT_ENTITY: `
    OPTIONAL MATCH (legacy:Entity {text:$text,type:$type}) WHERE legacy.scope IS NULL AND $scope=-1
    SET legacy.scope=-1
    WITH count(legacy) AS migrated
    MERGE (n:Entity {scope: $scope, text: $text, type: $type})
    ON CREATE SET
      n.id = $id,
      n.confidence = $confidence,
      n.createdAt = $now,
      n.lastAccessedAt = $now,
      n.accessCount = 1,
      n.relevanceScore = 1.0,
      n.origin = $origin, n.verification = $verification, n.evidence = $evidence,
      n.sampleIds = [$sampleId],
      n.properties = $properties
    ON MATCH SET
      n.id = coalesce(n.id, $id),
      n.lastAccessedAt = $now,
      n.accessCount = n.accessCount + 1,
      n.relevanceScore = CASE
        WHEN n.relevanceScore < 1.0 THEN n.relevanceScore + 0.1
        ELSE 1.0
      END,
      n.sampleIds = ${sources('coalesce(n.sampleIds,[]) + [$sampleId]')},
      n.verification = CASE WHEN $verification = 'verified' THEN $verification ELSE n.verification END,
      n.evidence = coalesce($evidence,n.evidence)
    RETURN n.id as id
  `,

  /** Set embedding vector on entity (must use vecf32 outside MERGE) */
  UPSERT_ENTITY_EMBEDDING: `
    MATCH (n:Entity {scope: $scope, text: $text, type: $type})
    SET n.embedding = vecf32($embedding)
    RETURN n.id as id
  `,

  // --- Temporal Memory ---

  /** Touch entity — refresh relevance on access */
  TOUCH_ENTITY: `
    MATCH (n:Entity)
    WHERE n.text = $text AND n.type = $type AND ($project IS NULL OR coalesce(n.scope,-1) IN [-1, $project])
      AND ($ids IS NULL OR n.id IN $ids)
    SET n.lastAccessedAt = $now,
        n.accessCount = n.accessCount + 1,
        n.relevanceScore = CASE
          WHEN n.relevanceScore < 1.0 THEN n.relevanceScore + 0.1
          ELSE 1.0
        END
    RETURN n.id as id
  `,

  /** Decay relevance for old entities */
  DECAY_RELEVANCE: `
    MATCH (n:Entity)
    WHERE n.lastAccessedAt < $cutoff AND n.relevanceScore > $minRelevance
    SET n.relevanceScore = n.relevanceScore * (1.0 - $decayRate)
    RETURN count(n) as count
  `,

  /** Count entities below threshold */
  COUNT_LOW_RELEVANCE: `
    MATCH (n:Entity)
    WHERE n.relevanceScore < $threshold
    RETURN count(n) as count
  `,

  /** Prune entities below threshold */
  PRUNE_ENTITIES: `
    MATCH (n:Entity)
    WHERE n.relevanceScore < $threshold
    DETACH DELETE n
  `,

  /** Memory stats */
  MEMORY_STATS: `
    MATCH (n:Entity)
    RETURN
      count(n) as total,
      avg(n.relevanceScore) as avgRel,
      sum(CASE WHEN n.relevanceScore < 0.3 THEN 1 ELSE 0 END) as lowCount,
      min(n.lastAccessedAt) as oldest,
      max(n.lastAccessedAt) as newest
  `,

  /** Get all ABOUT edges for a knowledge entity (entity → code nodes) */
  GET_ABOUT_FOR_ENTITY: `
    MATCH (e:Entity)-[r:ABOUT]->(t)
    WHERE e.text = $entityText AND e.type = $entityType AND NOT t:PendingAbout
      AND ($project IS NULL OR coalesce(e.scope,-1) IN [-1, $project])
    RETURN e.text AS entityText, e.type AS entityType, e.id AS entityId, CASE WHEN coalesce(e.scope,-1)=-1 THEN '' ELSE e.scope END AS project, t.id AS targetId,
           labels(t)[0] AS targetLabel,
           CASE
             WHEN t:File THEN t.filePath
             ELSE t.name
           END AS targetValue,
           r.confidence AS confidence, r.method AS method,
           r.created_at AS createdAt
    ORDER BY r.confidence DESC
    LIMIT $limit
  `,

};

// ============================================================================
// Implementation
// ============================================================================

// Compact positional rows avoid repeating field names in every Cypher parameter.
const columns = ['index','id','text','type','scope','confidence','sampleId','properties','origin','verification','evidence'];
const BATCH_ENTITIES = 'UNWIND $batch AS row ' + KG_CYPHER.UPSERT_ENTITY
  .slice(KG_CYPHER.UPSERT_ENTITY.indexOf('MERGE (n:Entity'))
  .replace('RETURN n.id', 'RETURN row[0] AS index, n.id')
  .replace(/\$(\w+)/g,(token,key:string)=>key==='now'?token:`row[${columns.indexOf(key)}]`);

class KnowledgeOperationsImpl implements KnowledgeOperations {
  constructor(private readonly client: GraphClient) {}

  // --- Entity CRUD ---

  private async vectorDimension(field: 'embedding' | 'fact_embedding'): Promise<number | undefined> {
    const label = field === 'embedding' ? 'Entity' : 'RELATES_TO';
    const indexes = await this.client.roQuery<{options: Record<string,{dimension?:number}>}>(
      'CALL db.indexes() YIELD label, options WHERE label=$label RETURN options', {params:{label}});
    return indexes.data.find(row => row.options?.[field]?.dimension)?.options[field]?.dimension;
  }

  private async validateVector(vector: number[], field: 'embedding' | 'fact_embedding'): Promise<void> {
    const dim = await this.vectorDimension(field);
    if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite) || (dim && dim !== vector.length)) {
      throw new Error(`Invalid ${field === 'embedding' ? 'entity' : 'fact'} vector size or values, expected ${dim ?? 'finite numbers'}`);
    }
  }

  private entityParams(entity: KnowledgeEntity): QueryParams {
    const {text,type,project} = entity;
    const id = entity.id ?? deriveEntityId(text,type,project);
    if (!text || !type || !id) throw new Error('Entity id, text and type must be nonempty');
    for (const [field,value] of Object.entries({text,type,project:project ?? '',id})) {
      if (typeof value !== 'string' || Buffer.byteLength(value) > 4096 || value.includes('\0'))
        throw new Error(`Entity ${field} must be a string without NUL and at most 4096 UTF-8 bytes`);
    }
    return {id,text,type,scope:project || -1, confidence:entity.confidence ?? 1, now:Date.now(),
      sampleId:entity.sampleId ?? 'unknown', ...trust(entity), properties:JSON.stringify(entity.properties ?? {})};
  }

  @trace()
  async createEntity(entity: KnowledgeEntity): Promise<string> {
    const params = this.entityParams(entity);
    if (entity.embedding) await this.validateVector(entity.embedding,'embedding');
    if (entity.id) {
      const conflict = await this.client.roQuery(
        `MATCH (e:Entity {id:$id}) WHERE e.text<>$text OR e.type<>$type OR coalesce(e.scope,-1)<>$scope RETURN e.id LIMIT 1`,
        { params });
      if (conflict.data.length) throw new Error('Entity id is already assigned to another key');
    }
    const result = await this.client.query<{id:string}>(KG_CYPHER.UPSERT_ENTITY,{params});
    const id = result.data[0]?.id;
    if (!id) throw new Error('Entity id is already assigned to another key');
    if (entity.embedding) await this.client.query(KG_CYPHER.UPSERT_ENTITY_EMBEDDING,
      {params:{...params,embedding:entity.embedding}});
    return id;
  }

  @trace()
  async searchEntities(query: EntityFilter): Promise<EntitySearchResult[]> {
    return this.findEntities(query);
  }

  private async findEntities(q: EntityFilter, vector?: number[]): Promise<EntitySearchResult[]> {
    const conditions: string[] = [];
    const params: QueryParams = { limit: q.limit ?? 50 };
    if (q.type) { conditions.push('n.type=$type'); params.type = q.type; }
    if (q.textContains) { conditions.push('n.text CONTAINS $text'); params.text = q.textContains; }
    if (q.project !== undefined) { conditions.push(q.exactProject ? 'coalesce(n.scope,-1)=$project' : 'coalesce(n.scope,-1) IN [-1, $project]'); params.project = q.project || -1; }
    if (q.source) { conditions.push(`any(s IN ${sources('n.sampleIds')} WHERE s STARTS WITH $source)`); params.source = q.source; }
    if (q.minRelevance !== undefined) { conditions.push('n.relevanceScore >= $min'); params.min = q.minRelevance; }
    if (q.since !== undefined) { conditions.push('n.lastAccessedAt >= $since'); params.since = q.since; }
    let match = 'MATCH (n:Entity)';
    let extra = ', n.embedding AS embedding';
    let order = 'n.relevanceScore DESC';
    if (vector) {
      params.vector = vector;
      order = 'score ASC';
      if (!conditions.length && q.at === undefined) {
        match = "CALL db.idx.vector.queryNodes('Entity','embedding',$limit,vecf32($vector)) YIELD node,score WITH node AS n,score";
        extra = ', score';
      } else {
        conditions.push('n.embedding IS NOT NULL');
        extra = ', vec.cosineDistance(n.embedding,vecf32($vector)) AS score';
      }
    }
    if (q.at !== undefined) {
      match += '-[r:RELATES_TO]-(other:Entity)';
      conditions.push(activeFact());
      if (q.project !== undefined) conditions.push("coalesce(other.scope,-1) IN [-1, $project]");
      params.now = q.at;
    }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    return (await this.client.roQuery<EntitySearchResult>(
      `${match}${where} ${q.at !== undefined ? 'WITH DISTINCT n' : ''}
       RETURN ${ENTITY_FIELDS}${extra} ORDER BY ${order} LIMIT $limit`, { params },
    )).data;
  }

  private async changePair(rel:KnowledgeRelationship,event:FactEvent):Promise<boolean> {
    const params = {
      headText:rel.headText,headType:rel.headType,headProject:rel.headProject || -1,
      tailText:rel.tailText,tailType:rel.tailType,tailProject:rel.tailProject || -1,relType:rel.type,
    };
    for (let attempt=0;attempt<64;attempt++) {
      const snapshot = await this.client.roQuery<{revision:number;versions:Version[]}>(`${PAIR}
        OPTIONAL MATCH (h)-[r:RELATES_TO]->(t) WHERE r.type=$relType
        RETURN coalesce(h.factRevision,0) AS revision,
          collect(CASE WHEN r IS NOT NULL THEN ${VERSION} END) AS versions`,{params});
      const row = snapshot.data[0];
      if (!row) {
        const matches = await this.client.roQuery<{text:string;project:string}>(
          `MATCH (e:Entity) WHERE (e.text=$headText AND e.type=$headType) OR (e.text=$tailText AND e.type=$tailType)
           RETURN e.text AS text, CASE WHEN coalesce(e.scope,-1)=-1 THEN '' ELSE e.scope END AS project`,{params});
        const names = matches.data.map(m=>`${m.text} (${m.project || 'shared'})`);
        throw new Error(`Missing or ambiguous endpoint for ${rel.headText} -> ${rel.tailText}. Available: ${names.join(', ') || 'none'}`);
      }
      const after = transition(row.versions,event);
      if (after===row.versions) return false;
      const changed = after.filter(v=>!row.versions.includes(v));
      const updates = changed.filter(v=>v.edge>=0).map(({edge,...props})=>({edge,props}));
      const additions = changed.filter(v=>v.edge<0).map(({edge: _edge,...props})=>({
        ...props,type:rel.type,confidence:rel.confidence ?? 1,properties:JSON.stringify(rel.properties ?? {}),
      }));
      // Compare and swap under the graph writer lock. Both endpoints change
      // revision so a concurrent alias move also invalidates this snapshot.
      const written = await this.client.query(`${PAIR}
        WITH h,t WHERE coalesce(h.factRevision,0)=$revision
        OPTIONAL MATCH (h)-[r:RELATES_TO]->(t) WHERE r.type=$relType
        WITH h,t,collect(r) AS edges
        FOREACH (u IN $updates |
          FOREACH (old IN [x IN edges WHERE id(x)=u.edge] |
            SET old += u.props
            FOREACH (i IN CASE WHEN $vector IS NOT NULL AND size($additions)=0 THEN [1] ELSE [] END |
              SET old.fact_embedding=vecf32($vector))))
        FOREACH (v IN $additions |
          CREATE (h)-[fresh:RELATES_TO]->(t) SET fresh=v
          FOREACH (i IN CASE WHEN $vector IS NOT NULL THEN [1] ELSE [] END |
            SET fresh.fact_embedding=vecf32($vector)))
        SET h.factRevision=$revision+1,t.factRevision=coalesce(t.factRevision,0)+1
        RETURN true AS applied`,{params:{...params,revision:row.revision,updates,additions,vector:rel.factEmbedding ?? null}});
      if (written.data.length) return true;
    }
    throw new Error('Concurrent fact updates prevented the write. Retry this row.');
  }

  @trace()
  async createRelationship(rel: KnowledgeRelationship): Promise<void> {
    const now=Date.now();
    const valid=rel.validAt==null ? null : knowledgeTime(rel.validAt);
    const effective=valid ?? now;
    const deadline=rel.forgetAfter==null ? rel.forgetAfter : knowledgeTime(rel.forgetAfter);
    if (rel.invalidAt!=null) knowledgeTime(rel.invalidAt);
    if (rel.factEmbedding) await this.validateVector(rel.factEmbedding,'fact_embedding');
    const sample=rel.sampleId ?? rel.source ?? 'unknown';
    const source=rel.source ?? rel.sampleId ?? null;
    const turn=rel.turnId ?? '';
    const proof=trust(rel);
    const key=JSON.stringify([source,turn,rel.fact ?? null,valid,rel.invalidAt,deadline,rel.correction ?? false,rel.replaces]);
    const value:Version={
      edge:-1,created_at:now,valid_at:valid,effective_at:effective,fact:rel.fact ?? null,
      ...(rel.invalidAt!==undefined && {invalid_at:rel.invalidAt}),
      ...(deadline!==undefined && {forget_after:deadline}),
      ...(rel.forgetReason!==undefined && {forget_reason:rel.forgetReason}),
      source,turnId:rel.turnId ?? null,sampleIds:[sample],...proof,
      turns:turn ? [[source ?? sample,turn,valid ?? '']] : [],
      citations:[[source ?? sample,turn,valid ?? '',sample,effective,String(proof.evidence ?? ''),
        String(proof.origin),JSON.stringify([rel.headProject,rel.headType,rel.headText,rel.tailProject,rel.tailType,rel.tailText]),deadline ?? '',rel.forgetReason ?? '']],
    };
    await this.changePair(rel,{kind:'write',value,correction:!!rel.correction,key,target:rel.replaces});
  }

  @trace()
  async invalidateRelationship(
    headText:string,headType:string,tailText:string,tailType:string,type:string,
    headProject='',tailProject='',expectedFact?:string|null,
  ):Promise<boolean> {
    return this.changePair({headText,headType,tailText,tailType,type,headProject,tailProject},
      {kind:'invalidate',at:Date.now(),expected:expectedFact});
  }

  @trace()
  async getRelationships(query: RelationshipFilter): Promise<RelationshipResult[]> {
    return this.facts(query);
  }

  private async facts<T extends RelationshipResult>(
    q: RelationshipFilter, mode: 'current' | 'timeline' | 'point' | 'established' | 'superseded' = 'current',
    vector?: number[], range?: { from: number; to: number },
  ): Promise<T[]> {
    const params: QueryParams = { now: q.at ?? Date.now(), limit: q.limit ?? 50 };
    const where: string[] = [];
    let match = '(h:Entity)-[r:RELATES_TO]->(t:Entity)';
    // With both predicates, anchor the index lookup on the selective title.
    // Scanning a common type first can touch every entity in the graph.
    const endpoint = (node: string): string => [
      q.textContains && node + '.text CONTAINS $contains', q.entityText && node + '.text=$entityText', q.entityType && (q.entityText ? 'coalesce('+node+'.type,null)=$entityType' : node+'.type=$entityType'),
    ].filter(Boolean).join(' AND ');
    if (q.entityText || q.entityType || q.textContains) {
      params.contains = q.textContains ?? null;
      params.entityText = q.entityText ?? null;
      params.entityType = q.entityType ?? null;
      if (q.direction === 'outgoing') where.push(endpoint('h'));
      else if (q.direction === 'incoming') where.push(endpoint('t'));
      else {
        match = '(n:Entity)-[r:RELATES_TO]-(other:Entity)';
        where.push(endpoint('n'));
      }
    }
    if (q.relationType) { where.push('r.type=$kind'); params.kind = q.relationType; }
    const citation = `[c IN coalesce(r.citations,[]) WHERE
      (c[0] STARTS WITH $source OR c[3] STARTS WITH $source)
      AND (c[4] <= $now OR $history)]`;
    if (q.source) {
      params.source = q.source;
      params.history = mode==='timeline' || !!q.includeInvalidated || !!range;
      where.push(`CASE WHEN size(coalesce(r.citations,[]))>0 THEN size(${citation})>0
        ELSE r.source STARTS WITH $source OR any(s IN ${sources('r.sampleIds')} WHERE s STARTS WITH $source) END`);
    }
    if (q.project !== undefined) {
      params.project = q.project;
      for (const node of match.startsWith('(n:') ? ['n','other'] : ['h','t']) where.push(`coalesce(${node}.scope,-1) IN [-1, $project]`);
    }
    let order = '';
    let extra = '';
    if (range) {
      const field = mode === 'established' ? 'coalesce(r.effective_at,r.valid_at,r.created_at,0)' : 'r.invalid_at';
      where.push(`${field} >= $from AND ${field} <= $to`);
      Object.assign(params, range);
      order = `ORDER BY ${field} ASC`;
      extra = `, '${mode}' AS change`;
    } else if (mode === 'timeline') {
      extra = `, (${activeFact()}) AS isActive`;
      order = 'ORDER BY coalesce(r.effective_at,r.valid_at,r.created_at,0) ASC, r.created_at ASC';
    } else if (!q.includeInvalidated) {
      where.push(q.includeExpired ? 'NOT coalesce(r.withdrawn,false) AND coalesce(r.effective_at,r.valid_at,r.created_at,0) <= $now AND (r.invalid_at IS NULL OR r.invalid_at > $now)' : activeFact());
      if (mode === 'point') order = 'ORDER BY r.valid_at DESC';
    }
    if (vector) {
      where.push('r.fact_embedding IS NOT NULL');
      params.vector = vector;
      extra = ', vec.cosineDistance(r.fact_embedding,vecf32($vector)) AS score';
      order = 'ORDER BY score ASC';
    }
    if (vector) { params.k = params.limit!; delete params.limit; }
    const directed = match.startsWith('(n:') ? 'WITH DISTINCT r, startNode(r) AS h, endNode(r) AS t' : '';
    const fields = q.source ? FACT_FIELDS.replace('r.source AS source, r.turnId AS turnId',
      `coalesce(${citation}[0][0],r.source) AS source, coalesce(${citation}[0][1],r.turnId) AS turnId`)
      .replace('coalesce(r.turns,[])',`[c IN ${citation} WHERE c[1]<>'' | [c[0],c[1],c[2]]]`) : FACT_FIELDS;
    const query = `MATCH ${match} ${where.length ? 'WHERE '+where.join(' AND ') : ''} ${directed}
      RETURN ${fields}${extra} ${order} LIMIT ${vector ? '$k' : '$limit'}`;
    const rows = (await this.client.roQuery<T>(query, { params })).data;
    for (const row of rows) row.sampleIds = [...new Set((row.sampleIds ?? []).flat(Infinity).filter(s=>typeof s==='string'))];
    return rows;
  }

  @trace()
  async importEntitiesAndRelationships(entities: KnowledgeEntity[], relationships: KnowledgeRelationship[], sampleId: string): Promise<ImportResult> {
    const outcomes: NonNullable<ImportResult['outcomes']> = [];
    let nodes = 0;
    let edges = 0;
    // A legacy writer may have added unscoped records since setup.
    if (entities.length) await this.client.query('MATCH (e:Entity) WHERE e.scope IS NULL SET e.scope=-1');
    const batch: QueryParams[] = [];
    const seen = new Set<string>();
    const storeOne = async (index: number): Promise<void> => {
      const entity = entities[index]!;
      try {
        const id = await this.createEntity({...entity,sampleId:entity.sampleId ?? sampleId});
        outcomes.push({ kind:'entity',index,stored:true,id });
        nodes++;
      } catch (error) {
        outcomes.push({ kind:'entity',index,stored:false,error:toErrorMessage(error) });
      }
    };
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      try {
        const result = await this.client.query<{index:number;id:string}>(BATCH_ENTITIES,{params:{batch:batch.map(row=>columns.map(key=>row[key])),now:Date.now()}});
        if (result.data.length !== batch.length) throw new Error('Incomplete entity batch');
        for (const {index,id} of result.data) outcomes.push({kind:'entity',index,id,stored:true});
        nodes += batch.length;
      } catch (error) {
        logger.warn(`Retrying individual entities: ${toErrorMessage(error)}`);
        for (const row of batch) await storeOne(Number(row.index));
      }
      batch.length = 0;
      seen.clear();
    };
    for (const [index,entity] of entities.entries()) {
      if (entity.id || entity.embedding) {
        await flush();
        await storeOne(index);
        continue;
      }
      try {
        const params = this.entityParams({...entity,sampleId:entity.sampleId ?? sampleId});
        const key = String(params.id);
        if (batch.length >= 500 || seen.has(key)) await flush();
        seen.add(key);
        batch.push({...params,index});
      } catch (error) {
        outcomes.push({kind:'entity',index,stored:false,error:toErrorMessage(error)});
      }
    }
    await flush();
    outcomes.sort((a,b)=>a.index-b.index);
    for (const [index, rel] of relationships.entries()) {
      try {
        await this.createRelationship({ ...rel, sampleId: rel.sampleId ?? sampleId });
        outcomes.push({ kind: 'relationship', index, stored: true });
        edges++;
      } catch (error) {
        outcomes.push({ kind: 'relationship', index, stored: false, error: toErrorMessage(error) });
      }
    }
    return { entities: nodes, relationships: edges, outcomes };
  }

  // --- Temporal Memory ---

  @trace()
  async touchEntity(text: string, type: string, project?: string, ids?: string[]): Promise<boolean> {
    const now = Date.now();
    const result = await this.client.query<{ id: string }>(
      KG_CYPHER.TOUCH_ENTITY,
      { params: { text, type, now, project: project ?? null, ids: ids ?? null } }
    );
    return result.data.length > 0;
  }

  @trace()
  async decayRelevance(config: Partial<DecayConfig> = {}): Promise<{ decayed: number }> {
    const cfg = { ...DEFAULT_DECAY_CONFIG, ...config };
    const cutoff = Date.now() - cfg.minAge;

    const result = await this.client.query<{ count: number }>(
      KG_CYPHER.DECAY_RELEVANCE,
      {
        params: {
          cutoff,
          decayRate: cfg.decayRate,
          minRelevance: cfg.minRelevance,
        },
      }
    );

    return { decayed: result.data[0]?.count ?? 0 };
  }

  @trace()
  async pruneOldEntities(threshold: number = 0.1): Promise<{ pruned: number }> {
    // First count what will be pruned
    const countResult = await this.client.roQuery<{ count: number }>(
      KG_CYPHER.COUNT_LOW_RELEVANCE,
      { params: { threshold } }
    );
    const pruned = countResult.data[0]?.count ?? 0;

    if (pruned > 0) {
      await this.client.query(KG_CYPHER.PRUNE_ENTITIES, { params: { threshold } });
    }

    return { pruned };
  }

  @trace()
  async getMemoryStats(): Promise<MemoryStats> {
    const result = await this.client.roQuery<{
      total: number;
      avgRel: number;
      lowCount: number;
      oldest: number | null;
      newest: number | null;
    }>(KG_CYPHER.MEMORY_STATS, { params: {} });

    const stats = result.data[0];
    return {
      totalEntities: stats?.total ?? 0,
      avgRelevance: stats?.avgRel ?? 0,
      lowRelevanceCount: stats?.lowCount ?? 0,
      oldestAccess: stats?.oldest ?? null,
      newestAccess: stats?.newest ?? null,
    };
  }

  // --- Speaker Queries ---

  @trace()
  async getEntitiesBySpeaker(speakerText: string, limit = 50, filter: RelationshipFilter = {}): Promise<SpeakerMention[]> {
    const mentions = await this.getRelationships({ ...filter, entityText: speakerText, entityType:'Person', direction: 'outgoing', relationType: 'SAID', limit });
    if (!mentions.length) return [];
    const result = await this.client.roQuery<EntitySearchResult>(`MATCH (n:Entity) WHERE n.id IN $ids RETURN ${ENTITY_FIELDS}`,
      { params: { ids: mentions.map(m => m.tailId) } });
    const byId = new Map(result.data.map(e => [e.id,e]));
    return mentions.flatMap(m => {
      const entity = byId.get(m.tailId ?? '');
      return entity ? [{ ...entity, fact: m.fact, source: m.source ?? m.sampleIds?.[0], turnId: m.turnId, turns: m.turns, validAt: m.validAt }] : [];
    });
  }

  async searchFactsByVector(embedding: number[], limit = 10, filter: RelationshipFilter = {}): Promise<FactSearchResult[]> {
    try {
      return await this.facts<FactSearchResult>({ ...filter, limit }, 'current', embedding);
    } catch (error) {
      if (!filter?.source && /vector index not supported/i.test(String(error))) return [];
      throw error;
    }
  }

  async searchEntitiesBySource(sourcePrefix: string, limit = 50, filter: EntityFilter = {}): Promise<EntitySearchResult[]> {
    return this.findEntities({ ...filter, source: sourcePrefix, limit });
  }

  async queryAtPointInTime(timestamp: number, filter?: RelationshipFilter): Promise<TemporalQueryResult[]> {
    return this.facts({ limit: 100, ...filter, at: timestamp }, 'point');
  }

  async queryChangesInRange(from: number, to: number, filter?: RelationshipFilter): Promise<TemporalChangeResult[]> {
    const q = { limit: 2147483647, ...filter };
    const all = (await Promise.all((['established','superseded'] as const).map(mode =>
      this.facts<TemporalChangeResult>(q, mode, undefined, { from, to })))).flat();
    const time = (r: TemporalChangeResult): number => (r.change === 'established' ? r.effectiveAt : r.invalidAt) ?? 0;
    return all.sort((a,b) => time(a)-time(b)).slice(0,q.limit);
  }

  async getEntityTimeline(entityText: string, entityType?: string, filter?: RelationshipFilter): Promise<TimelineEntry[]> {
    return this.facts({ limit: 200, ...filter, entityText, entityType }, 'timeline');
  }

  async searchByRelevance(opts: EntityFilter): Promise<EntitySearchResult[]> {
    return this.findEntities({ minRelevance: 0.5, since: 0, ...opts });
  }

  async searchEntitiesByVector(embedding: number[], limit = 10, filter?: EntityFilter): Promise<EntitySearchResult[]> {
    if (!filter && !await this.vectorDimension('embedding')) return [];
    return this.findEntities({ ...filter, limit }, embedding);
  }

  // --- ABOUT Edges (Entity → Code Node bridge) ---

  /** Valid target labels for ABOUT edges (labels can't be parameterized in Cypher) */
  private static readonly VALID_ABOUT_LABELS = new Set([
    'Function', 'Class', 'Interface', 'Component', 'Type', 'File', 'Variable',
  ]);

  /** Build ABOUT edge Cypher for a given target label */
  private static buildCreateAboutQuery(label: string, key: string): string {
    const matchProp = label === 'File' ? 't.filePath' : key === 'id' ? 't.id' : 't.name';
    return `
      MATCH (e:Entity)
      WHERE e.text = $entityText AND e.type = $entityType AND coalesce(e.scope,-1)=$project
      WITH collect(e) AS entities WHERE size(entities)=1
      MATCH (t:${label}) WHERE ${matchProp} = $targetValue
      WITH entities, collect(t) AS targets WHERE size(targets)=1
      WITH entities[0] AS e, targets[0] AS t
      MERGE (e)-[r:ABOUT]->(t)
      ON CREATE SET r.confidence = $confidence, r.crossEncoderScore = $crossEncoderScore, r.method = $method, r.created_at = $createdAt
      ON MATCH SET r.confidence = CASE WHEN $confidence > r.confidence THEN $confidence ELSE r.confidence END, r.crossEncoderScore = $crossEncoderScore
      RETURN type(r) AS relType
    `;
  }

  @trace()
  async createAboutEdge(input: AboutEdgeInput): Promise<boolean> {
    if (!KnowledgeOperationsImpl.VALID_ABOUT_LABELS.has(input.targetLabel)) {
      throw new Error(`createAboutEdge: unsupported target label '${input.targetLabel}'. ` +
        `Supported: ${[...KnowledgeOperationsImpl.VALID_ABOUT_LABELS].join(', ')}`);
    }

    const cypher = KnowledgeOperationsImpl.buildCreateAboutQuery(input.targetLabel, input.targetKey);
    const result = await this.client.query<{ relType: string }>(cypher, {
      params: {
        entityText: input.entityText, project: input.project || -1,
        entityType: input.entityType,
        targetValue: input.targetValue,
        confidence: input.confidence,
        crossEncoderScore: input.crossEncoderScore ?? null,
        method: input.method,
        createdAt: new Date().toISOString(),
      },
    });

    return result.data.length > 0;
  }

  @trace()
  async getAboutEdgesForEntity(
    entityText: string,
    entityType: string,
    limit = 50, project?: string,
  ): Promise<AboutEdgeResult[]> {
    const result = await this.client.roQuery<AboutEdgeResult>(
      KG_CYPHER.GET_ABOUT_FOR_ENTITY,
      { params: { entityText, entityType, limit, project: project ?? null } },
    );
    return result.data;
  }

  // --- Entity Resolution ---

  @trace()
  async mergeEntities(
    canonicalText: string,
    canonicalType: string,
    duplicateText: string,
    duplicateType: string, scope = '',
  ): Promise<MergeEntitiesResult> {
    const project = scope || -1;
    let transferredRelationships = 0;
    let transferredAboutEdges = 0;
    const errors: string[] = [];
    const mergeLabel = `"${duplicateText}" (${duplicateType}) -> "${canonicalText}" (${canonicalType})`;

    // 0. Refuse a self-merge: canonical and duplicate name the same key.
    //
    // This function identifies entities by {text, type} because every other
    // read/write path in this file does (UPSERT_ENTITY, touchEntity,
    // getRelationships, createAboutEdge, ...) - {text, type} is this
    // subsystem's established identity key, not a shortcut invented here.
    // The schema is meant to back that key with a uniqueness constraint (see
    // ensureSchemaImpl), but FalkorDB constraints apply asynchronously and
    // silently stay unenforced if conflicting data already exists when the
    // constraint is created, so a graph can still end up with more than one
    // physical node sharing a key. When that happens, the only way to name
    // either physical node is the shared key - text+type cannot tell them
    // apart - so calling mergeEntities with that key on both sides is
    // indistinguishable from asking to merge an entity into itself: dup and
    // canon both bind to the same node(s), the transfer steps cross-join
    // (inflating counts), and DETACH DELETE removes every node carrying that
    // key, including the one meant to survive. Refusing outright, before any
    // query runs, is correct for both shapes this can take: one physical
    // node merged into itself (trivially nothing to do), and several
    // physical nodes sharing a key (ambiguous - resolving them safely needs
    // node identity, which this call does not have).
    if (canonicalText === duplicateText && canonicalType === duplicateType) {
      const message =
        'canonical and duplicate resolve to the same key: cannot merge an entity into itself ' +
        '(if this key currently matches more than one physical node, text+type cannot tell them ' +
        'apart - they need to be resolved by node identity)';
      logger.error(`mergeEntities ${mergeLabel}: ${message}`);
      return { transferredRelationships, transferredAboutEdges, success: false, deleted: false, errors: [message] };
    }

    // 0.5 Refuse if either key is ambiguous: more than one physical node
    // currently carries it. This is the general case of the same schema gap
    // - two distinct keys, but one of them happens to match several nodes.
    // It runs before any transfer step for the same reason as the self-merge
    // guard above: letting a transfer query run against an ambiguous key is
    // what produces the cross-join (every matching dup node paired with
    // every matching canon node gets a CREATE), not just the eventual
    // delete. This is intentionally separate from the duplicate/canonical
    // *absence* check further below (0 matches, not >1) - that check's
    // no-op-vs-failure distinction is unaffected by this one.
    //
    // MUST count(DISTINCT ...), not count(...): the two OPTIONAL MATCH
    // clauses share no variable, so FalkorDB cross-joins them (every dup row
    // paired with every canon row). A plain count(dup) or count(canon) then
    // reports dupCardinality * canonCardinality on BOTH sides, not each
    // side's own cardinality - e.g. dup matching exactly 1 node and canon
    // matching 3 reports count(dup)=3 (wrong, dup only matches 1) and
    // count(canon)=3 (correct by coincidence). Since the dupCardinality > 1
    // check below runs first, that wrong count(dup) trips it and blames the
    // duplicate key as ambiguous when the canonical key is the one that
    // actually has more than one physical node. DISTINCT dedupes each side
    // before counting, independent of the other side's cardinality, so it
    // reports the true cardinality of each and the message names the
    // correct side.
    const cardinality = await this.client.query<{ dupCount: number; canonCount: number; dupRev:number; canonRev:number }>(`
      OPTIONAL MATCH (dup:Entity { text: $dupText, type: $dupType }) WHERE coalesce(dup.scope,-1)=$project
      OPTIONAL MATCH (canon:Entity { text: $canonText, type: $canonType }) WHERE coalesce(canon.scope,-1)=$project
      RETURN count(DISTINCT dup) AS dupCount, count(DISTINCT canon) AS canonCount, max(coalesce(dup.factRevision,0)) AS dupRev,max(coalesce(canon.factRevision,0)) AS canonRev
    `, {
      params: {
        dupText: duplicateText, dupType: duplicateType, project,
        canonText: canonicalText, canonType: canonicalType,
      },
    });
    const dupCardinality = cardinality.data[0]?.dupCount ?? 0;
    const canonCardinality = cardinality.data[0]?.canonCount ?? 0;

    if (dupCardinality > 1) {
      const message = `duplicate key matches ${dupCardinality} physical nodes, refusing to merge (ambiguous - needs node-identity cleanup, not a text+type merge)`;
      logger.error(`mergeEntities ${mergeLabel}: ${message}`);
      return { transferredRelationships, transferredAboutEdges, success: false, deleted: false, errors: [message] };
    }
    if (canonCardinality > 1) {
      const message = `canonical key matches ${canonCardinality} physical nodes, refusing to merge (ambiguous - needs node-identity cleanup, not a text+type merge)`;
      logger.error(`mergeEntities ${mergeLabel}: ${message}`);
      return { transferredRelationships, transferredAboutEdges, success: false, deleted: false, errors: [message] };
    }

    const params = {dupText:duplicateText,dupType:duplicateType,project,canonText:canonicalText,canonType:canonicalType};
    const dup = '(dup:Entity { text: $dupText, type: $dupType })';
    const canon = '(canon:Entity { text: $canonText, type: $canonType })';
    type Row = {pair:string; version:Version};
    const moved = new Map<number,Row>();
    const key = `toJSON([id(CASE WHEN startNode(r)=dup THEN canon ELSE startNode(r) END),
      id(CASE WHEN endNode(r)=dup THEN canon ELSE endNode(r) END),r.type])`;
    // Read both orientations before changing anything. A self-loop appears twice.
    for (const direction of ['outgoing','incoming']) {
      const outgoing = direction==='outgoing';
      try {
        const result = await this.client.roQuery<{count:number;rows:Row[]}>(`
          MATCH ${outgoing ? dup : '(other:Entity)'}-[r:RELATES_TO]->${outgoing ? '(other:Entity)' : dup}
          MATCH ${canon}
          WHERE coalesce(dup.scope,-1)=$project AND coalesce(canon.scope,-1)=$project
          RETURN count(r) AS count,collect({pair:${key},version:${VERSION}}) AS rows`,{params});
        transferredRelationships += result.data[0]?.count ?? 0;
        for (const row of result.data[0]?.rows ?? []) moved.set(row.version.edge,row);
      } catch (error) {
        errors.push(`${direction} RELATES_TO transfer failed: ${toErrorMessage(error)}`);
      }
    }
    try {
      const result = await this.client.roQuery<{count:number}>(`
        MATCH ${dup}-[a:ABOUT]-(target),${canon}
        WHERE coalesce(dup.scope,-1)=$project AND coalesce(canon.scope,-1)=$project
        RETURN count(DISTINCT a) AS count`,{params});
      transferredAboutEdges = result.data[0]?.count ?? 0;
    } catch (error) {
      errors.push(`ABOUT transfer failed: ${toErrorMessage(error)}`);
    }
    if (errors.length) return {transferredRelationships,transferredAboutEdges,success:false,deleted:false,errors};

    const existence = await this.client.roQuery<{dupCount:number;canonCount:number; rows:Row[]}>(`
      OPTIONAL MATCH ${dup} WHERE coalesce(dup.scope,-1)=$project
      OPTIONAL MATCH ${canon} WHERE coalesce(canon.scope,-1)=$project
      OPTIONAL MATCH (canon)-[r:RELATES_TO]-(other:Entity) WHERE other<>dup
      RETURN count(DISTINCT dup) AS dupCount,count(DISTINCT canon) AS canonCount,
        collect(DISTINCT CASE WHEN r IS NOT NULL THEN {pair:${key},version:${VERSION}} END) AS rows`,{params});
    const present = existence.data[0];
    if (!present?.dupCount) return {transferredRelationships,transferredAboutEdges,success:true,deleted:false,errors};
    if (!present.canonCount) return {transferredRelationships,transferredAboutEdges,success:false,deleted:false,
      errors:['The canonical entity does not exist']};

    try {
      const pairs = new Map<string,Version[]>();
      for (const {pair,version} of present.rows ?? []) {
        const versions = pairs.get(pair) ?? [];
        versions.push(version);
        pairs.set(pair,versions);
      }
      const now = Date.now();
      for (const {pair,version} of [...moved.values()].sort((a,b)=>start(a.version)-start(b.version))) {
        pairs.set(pair,transition(pairs.get(pair) ?? [],{kind:'merge',value:version,now}));
      }
      const updates = [];
      const copies = [];
      const seen = new Set<number>();
      for (const versions of pairs.values()) {
        for (const {edge,...props} of versions) {
          if (moved.has(edge) || seen.has(edge)) copies.push({edge,props});
          else updates.push({edge,props});
          seen.add(edge);
        }
      }
      // All checks and transfers commit together. Copy original properties
      // inside the graph to preserve vector types and unrecognized metadata.
      const snapshot = cardinality.data[0]!;
      const deletion = await this.client.query(`
        MATCH (e:Entity { text:$dupText,type:$dupType }),${canon}
        WHERE coalesce(e.scope,-1)=$project AND coalesce(canon.scope,-1)=$project
          AND coalesce(e.factRevision,0)=$dupRev AND coalesce(canon.factRevision,0)=$canonRev
        OPTIONAL MATCH (e)-[a]-(target)
        WITH e,canon,collect(DISTINCT a) AS links
        WHERE all(x IN links WHERE type(x) IN ['ABOUT','RELATES_TO'])
          AND size([x IN links WHERE type(x)='RELATES_TO'])=$count
        OPTIONAL MATCH (canon)-[r:RELATES_TO]-(other)
        WITH e,canon,links,collect(DISTINCT r) AS peers
        FOREACH (u IN $updates |
          FOREACH (old IN [x IN peers WHERE id(x)=u.edge] | SET old += u.props))
        FOREACH (u IN $copies |
          FOREACH (old IN [x IN links+[y IN peers WHERE NOT y IN links] WHERE id(x)=u.edge] |
            FOREACH (h IN [CASE WHEN startNode(old)=e THEN canon ELSE startNode(old) END] |
              FOREACH (t IN [CASE WHEN endNode(old)=e THEN canon ELSE endNode(old) END] |
                CREATE (h)-[fresh:RELATES_TO]->(t) SET fresh=properties(old) SET fresh += u.props))))
        FOREACH (bridge IN [x IN links WHERE type(x)='ABOUT'] |
          FOREACH (h IN [CASE WHEN startNode(bridge)=e THEN canon ELSE startNode(bridge) END] |
            FOREACH (t IN [CASE WHEN endNode(bridge)=e THEN canon ELSE endNode(bridge) END] |
              CREATE (h)-[link:ABOUT]->(t) SET link=properties(bridge))))
        FOREACH (old IN links | DELETE old)
        SET canon.factRevision=$canonRev+1,
            canon.sampleIds=${sources('coalesce(canon.sampleIds,[]) + coalesce(e.sampleIds,[])')},
            canon.proofs=coalesce(canon.proofs,CASE WHEN canon.evidence IS NULL THEN [] ELSE [[canon.id,canon.evidence,canon.origin,canon.sampleIds]] END)
              + coalesce(e.proofs,CASE WHEN e.evidence IS NULL THEN [] ELSE [[e.id,e.evidence,e.origin,e.sampleIds]] END),
            canon.verification=CASE WHEN e.verification='verified' THEN 'verified' ELSE canon.verification END,
            canon.evidence=coalesce(canon.evidence,e.evidence)
        DELETE e RETURN true AS deleted`,{params:{...params,updates,copies,count:moved.size,
          dupRev:snapshot.dupRev,canonRev:snapshot.canonRev}});
      if (!deletion.data.length) throw new Error('Entity changed during merge or has unsupported links');
      transferredRelationships = moved.size || transferredRelationships;
    } catch (error) {
      return {transferredRelationships:0,transferredAboutEdges:0,success:false,deleted:false,errors:[toErrorMessage(error)]};
    }
    return { transferredRelationships, transferredAboutEdges, success: true, deleted: true, errors };
  }

}

// ============================================================================
// Factory
// ============================================================================

export function createKnowledgeOperations(client: GraphClient): KnowledgeOperations {
  return new KnowledgeOperationsImpl(client);
}
