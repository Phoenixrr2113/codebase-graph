import { createHash, randomUUID } from 'node:crypto';
import { resolveFacts, type Assertion } from './fact-timeline';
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
 * - Atomic upserts for entities and append-only relationship assertions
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
  if ('confidence' in input && input.confidence!=null && (typeof input.confidence !== 'number' || !(input.confidence >= 0 && input.confidence <= 1))) throw new Error('Invalid confidence');
  if ('source' in input && input.source !== undefined) validateStrings({source:input.source});
  const origin = input.origin === undefined ? 'stated' : input.origin;
  if (!['stated','extracted','unknown'].includes(origin)) throw new Error('Invalid origin');
  const evidence = input.evidence ?? input.properties?.['evidence'];
  if (evidence!=null) validateStrings({evidence});
  const status = input.verification ?? input.properties?.['verification'];
  if (status !== undefined && (typeof status !== 'string' || !['verified','unknown','unverified'].includes(status))) throw new Error('Invalid verification');
  const verified = status === 'verified';
  if (verified && (typeof evidence !== 'string' || !evidence.trim())) throw new Error('Verification requires evidence');
  return { origin, verification: status ?? 'unverified', evidence: verified ? String(evidence) : null };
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
  requestId?: string;
  replaces?: string;
  turnId?: string | undefined;
  source?: string | undefined;
  headText: string;
  headType: string;
  tailText: string;
  tailType: string;
  type: string;
  confidence?: number;
  fact?: string;
  reason?: string;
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
  proofs?: {id:string; evidence:string; origin:string; sampleIds:string[]}[];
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
  reason?: string | null;
  recordedAt?: number;
  endpoints?: string;
  effectiveAt?: number;
  withdrawn?: boolean;
  version?: string;
  replaces?: string;
  proofs?: {
    origin?:string; verification?:string;
    version:string; endpoints:string; validAt?:number|null|undefined; invalidAt?:number|null; confidence:number; reason?:string|null;
    source:string|null; sampleIds:string[]; evidence:string|null; turnId:string|null;
  }[];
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

export type SpeakerMention = Omit<EntitySearchResult,'proofs'> & RelationshipResult;

export interface TemporalQueryResult extends RelationshipResult {
  validAt: number | null;
  invalidAt: number | null;
}

export interface TemporalChangeResult extends TemporalQueryResult {
  change: 'established' | 'superseded';
}

export interface FactSearchResult extends TemporalQueryResult { score: number }
export interface TimelineEntry extends TemporalQueryResult { isActive: boolean }

interface ReadPage { offset: number; remaining: number; matchingIds?: Set<string | undefined> }
function pageOf<T>(rows:T[], limit:number, page?:ReadPage): T[] {
  const start=page?.offset ?? 0;
  if (page) page.remaining=Math.max(0,rows.length-start-limit);
  return rows.slice(start,start+limit);
}

export interface EntityFilter {
  page?: ReadPage;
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
  page?: ReadPage;
  textContains?: string | undefined;
  entityIds?: string[];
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
  sourceMatches?: boolean;
  entityId?: string;
  project?: string;
  targetId?: string;
  path?: string;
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
  /** Mark the selected version expired without changing its stated dates. Used by conflict resolution. */
  invalidateRelationship(headText: string, headType: string, tailText: string, tailType: string, relationType: string, headProject?: string, tailProject?: string, expectedFact?: string | null, expectedVersion?:string): Promise<boolean>;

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
  getAboutEdgesForEntity(entityText: string, entityType: string, limit?: number, project?: string, recall?: {source?:string|undefined}): Promise<AboutEdgeResult[]>;
  // --- Entity Resolution ---
  /** Move both directions atomically. An absent duplicate is a no-op. Ambiguous keys fail. */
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

function validateStrings(fields:Record<string,unknown>, key = false):void {
  for (const [name,value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0') || (key && Buffer.byteLength(value)>4096))
      throw new Error(name+' must be a nonempty string without NUL'+(key?' and at most 4096 UTF-8 bytes':''));
  }
}

const ENTITY_FIELDS = `n.id AS id, n.text AS text, n.type AS type, CASE WHEN coalesce(n.scope,-1)=-1 THEN '' ELSE n.scope END AS project,
  n.confidence AS confidence, n.relevanceScore AS relevanceScore, n.createdAt AS createdAt,
  n.lastAccessedAt AS lastAccessedAt, ${sources('n.sampleIds')} AS sampleIds,
  coalesce(n.origin,'unknown') AS origin, coalesce(n.verification,'unknown') AS verification, n.evidence AS evidence, [p IN coalesce(n.proofs,[]) | {id:p[0],evidence:p[1],origin:p[2],sampleIds:p[3]}] AS proofs`;
const FACT_FIELDS = `h.id AS headId, h.text AS headText, h.type AS headType, CASE WHEN coalesce(h.scope,-1)=-1 THEN '' ELSE h.scope END AS headProject,
  t.id AS tailId, t.text AS tailText, t.type AS tailType, CASE WHEN coalesce(t.scope,-1)=-1 THEN '' ELSE t.scope END AS tailProject,
  r.type AS relationType, r.confidence AS confidence, r.fact AS fact, r.reason AS reason,
  coalesce(r.version,'legacy:'+toString(id(r))) AS version, coalesce(r.created_at,0) AS recordedAt,
  coalesce(r.endpoints,toJSON([h.id,t.id])) AS endpoints, r.replaces AS replaces, coalesce(r.withdrawn,false) AS withdrawn, r.forget_reason AS forgetReason,
  coalesce(r.effective_at,r.valid_at,r.created_at,0) AS effectiveAt,r.valid_at AS validAt, r.invalid_at AS invalidAt, r.expired_at AS expiredAt, r.forget_after AS forgetAfter,
  r.source AS source, r.turnId AS turnId,
  r.sampleIds AS sampleIds, coalesce(r.origin,'unknown') AS origin,
  coalesce(r.verification,'unknown') AS verification, r.evidence AS evidence`;

let sequence = 0;
const PAIR = `
    MATCH (h:Entity {text:$headText})
    WHERE coalesce(h.type,null)=$headType AND coalesce(h.scope,-1)=$headProject
    WITH collect(h) AS heads WHERE size(heads)=1
    MATCH (t:Entity {text:$tailText})
    WHERE coalesce(t.type,null)=$tailType AND coalesce(t.scope,-1)=$tailProject
    WITH heads, collect(t) AS tails WHERE size(tails)=1
    WITH heads[0] AS h, tails[0] AS t
`;
const KG_CYPHER = {
  // --- Entity operations ---

  /**
   * Upsert entity — atomic MERGE replaces check-then-insert (QUAL.2).
   * ON CREATE: initializes all fields for a new entity.
   * ON MATCH: bumps access count and relevance for existing entity.
   */
  UPSERT_ENTITY: `
    MERGE (n:Entity {text: $text, type: $type, scope: $scope})
    ON CREATE SET
      n.id = $id,
      n.confidence = $confidence,
      n.createdAt = $now,
      n.lastAccessedAt = $now,
      n.accessCount = 1,
      n.relevanceScore = 1.0,
      n.origin = $origin, n.verification = $verification, n.evidence = $evidence,
      n.sampleIds = [$sampleId],
      n.proofs = CASE WHEN $evidence IS NULL THEN [] ELSE [[$id,$evidence,$origin,[$sampleId]]] END,
      n.properties = $properties
    ON MATCH SET
      n.id = coalesce(n.id, $id),
      n.lastAccessedAt = $now,
      n.accessCount = n.accessCount + 1,
      n.relevanceScore = CASE
        WHEN n.relevanceScore < 1.0 THEN n.relevanceScore + 0.1
        ELSE 1.0
      END,
      n.proofs = coalesce(n.proofs,CASE WHEN n.evidence IS NULL THEN [] ELSE [[n.id,n.evidence,n.origin,n.sampleIds]] END)
        + CASE WHEN $evidence IS NULL THEN [] ELSE [[n.id,$evidence,$origin,[$sampleId]]] END,
      n.sampleIds = ${sources('coalesce(n.sampleIds,[]) + [$sampleId]')},
      n.verification = CASE WHEN $verification = 'verified' THEN $verification ELSE n.verification END,
      n.evidence = coalesce($evidence,n.evidence)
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
    WHERE e.text = $entityText AND e.type = $entityType AND ($pending OR NOT t:PendingAbout)
      AND ($project IS NULL OR coalesce(e.scope,-1) IN [-1, $project])
    RETURN ($source IS NOT NULL AND any(s IN ${sources('e.sampleIds')} WHERE s STARTS WITH $source)) AS sourceMatches,
           e.text AS entityText, e.type AS entityType, e.id AS entityId, CASE WHEN coalesce(e.scope,-1)=-1 THEN '' ELSE e.scope END AS project, t.id AS targetId, t.filePath AS path,
           labels(t)[0] AS targetLabel,
           CASE
             WHEN t:File THEN t.filePath
             ELSE t.name
           END AS targetValue,
           r.confidence AS confidence, r.method AS method,
           r.created_at AS createdAt
    ORDER BY r.confidence DESC, t.id, t.filePath
    LIMIT $limit
  `,

};

// ============================================================================
// Implementation
// ============================================================================

// Compact positional rows avoid repeating field names in every Cypher parameter.
const columns = ['index','id','text','type','scope','confidence','sampleId','properties','origin','verification','evidence'];
const BATCH_ENTITIES = 'UNWIND $batch AS row ' + KG_CYPHER.UPSERT_ENTITY
  .replace(/\$(\w+)/g,(token,key:string)=>key==='now'?token:`row[${columns.indexOf(key)}]`) + ' RETURN row[0] AS index, n.id AS id';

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
    validateStrings({text,type,...(project != null && project!=='' && {project})},true);
    const id = entity.id ?? deriveEntityId(text,type,project);
    validateStrings({id},true);
    validateStrings({sampleId:entity.sampleId ?? 'unknown',...(entity.evidence!=null && {evidence:entity.evidence})});
    return {id,text,type,scope:project || -1, confidence:entity.confidence ?? 1, now:Date.now(),
      sampleId:entity.sampleId ?? 'unknown', ...trust(entity), properties:JSON.stringify(entity.properties ?? {})};
  }

  @trace()
  async createEntity(entity: KnowledgeEntity): Promise<string> {
    const params = this.entityParams(entity);
    if (entity.embedding!=null) await this.validateVector(entity.embedding,'embedding');
    if (entity.id) {
      const conflict = await this.client.roQuery(
        `MATCH (e:Entity {id:$id}) WHERE e.text<>$text OR e.type<>$type OR coalesce(e.scope,-1)<>$scope RETURN e.id LIMIT 1`,
        { params });
      if (conflict.data.length) throw new Error('Entity id is already assigned to another key');
    }
    const result = await this.client.query<{id:string}>(`
      OPTIONAL MATCH (legacy:Entity {text:$text,type:$type}) WHERE legacy.scope IS NULL AND $scope=-1
      SET legacy.scope=-1
      WITH count(legacy) AS migrated
      ${KG_CYPHER.UPSERT_ENTITY}
      ${entity.embedding ? 'WITH n SET n.embedding = vecf32($embedding)' : ''}
      RETURN n.id AS id`,{params:{...params,embedding:entity.embedding ?? null}});
    const id = result.data[0]?.id;
    if (!id) throw new Error('Entity id is already assigned to another key');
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
      if (!conditions.length && q.at === undefined && !q.page) {
        match = "CALL db.idx.vector.queryNodes('Entity','embedding',$limit,vecf32($vector)) YIELD node,score WITH node AS n,score";
        extra = ', score';
      } else {
        conditions.push('n.embedding IS NOT NULL');
        extra = ', vec.cosineDistance(n.embedding,vecf32($vector)) AS score';
      }
    }
    if (q.at !== undefined) {
      knowledgeTime(q.at);
      const facts = await this.getRelationships({at:q.at,project:q.project,source:q.source,limit:Number.MAX_SAFE_INTEGER});
      const ids = new Set(facts.flatMap(r=>[r.headId,r.tailId]));
      if (!ids.size) return [];
      params.ids = [...ids];
      conditions.push('n.id IN $ids');
    }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const skip=q.page ? ' SKIP $offset' : '';
    if (q.page) params.offset=q.page.offset;
    const rows = (await this.client.roQuery<EntitySearchResult>(
      `${match}${where} ${q.at !== undefined ? 'WITH DISTINCT n' : ''}
       RETURN ${ENTITY_FIELDS}${extra} ORDER BY ${order}, n.id${skip} LIMIT $limit`, { params },
    )).data;
    if (q.page && rows.length === params.limit) {
      const count=await this.client.roQuery<{total:number}>(`${match}${where} RETURN count(n) AS total`,{params});
      q.page.remaining=Math.max(0,(count.data[0]?.total ?? 0)-q.page.offset-rows.length);
    }
    const source=q.source;
    if (source) for (const row of rows) {
      const proof=row.proofs?.find(p=>p.sampleIds.some(id=>id.startsWith(source)));
      if (row.proofs?.length) {
        row.evidence=proof?.evidence ?? null;
        row.verification=proof ? 'verified' : 'unverified';
      }
    }
    return rows;
  }

  @trace()
  async createRelationship(rel: KnowledgeRelationship): Promise<void> {
    return this.append(rel, true);
  }

  private async append(rel: KnowledgeRelationship, retryOnce: boolean): Promise<void> {
    const {headText,headType,tailText,tailType,type,headProject,tailProject,turnId,requestId,replaces}=rel;
    validateStrings({headText,headType,tailText,tailType,type,...(headProject!=null && headProject!=='' && {headProject}),
      ...(tailProject!=null && tailProject!=='' && {tailProject})},true);
    const source=rel.source ?? rel.sampleId ?? null;
    for (const [name,value] of Object.entries({source,turnId,requestId,replaces,fact:rel.fact,sampleId:rel.sampleId,
      evidence:rel.evidence,forgetReason:rel.forgetReason})) if (value!=null) validateStrings({[name]:value});
    if (replaces && !rel.correction) throw new Error('A version can only be specified for a correction');
    let rationale=rel.reason ?? rel.properties?.reason;
    if (rationale!=null) validateStrings({reason:rationale});
    const proof=trust(rel);
    if (typeof rel.correction!=='undefined' && typeof rel.correction!=='boolean') throw new Error('Invalid correction flag');
    if (rel.factEmbedding!=null) await this.validateVector(rel.factEmbedding,'fact_embedding');
    const now=Date.now();
    let valid=rel.validAt==null ? null : knowledgeTime(rel.validAt);
    let effective=valid ?? now;
    let invalid=rel.invalidAt==null ? null : knowledgeTime(rel.invalidAt);
    let deadline=rel.forgetAfter==null ? null : knowledgeTime(rel.forgetAfter);
    let reason=rel.forgetReason ?? null;
    const params={headText,headType,tailText,tailType,headProject:headProject || -1,tailProject:tailProject || -1,relType:type};
    const endpoints=JSON.stringify([headProject ?? '',headType,headText,tailProject ?? '',tailType,tailText]);
    const identity=requestId ? ['request',requestId] : source && turnId ? ['turn',source,turnId] : null;
    const retryKey=identity && createHash('sha256').update(JSON.stringify([type,identity])).digest('hex');
    const correction=rel.correction ? createHash('sha256').update(JSON.stringify([rel.fact,source,turnId,
      rel.sampleId,valid,rel.invalidAt===null ? "clear" : invalid,rel.forgetAfter===null ? "clear" : deadline,reason,proof,rel.confidence,rel.properties,rel.factEmbedding,...(rel.reason ? [rel.reason] : [])])).digest('hex') : null;
    let target=replaces;
    let guard='';
    if (rel.correction) {
      const rows=await this.pair(params);
      if (retryKey && rows.some(r=>r.retry===retryKey)) {
        if (rows.some(r=>r.retry===retryKey && r.request===correction && (!target || r.replaces===target || r.replaces?.endsWith('-'+target)))) return;
        throw new Error('Conflicting correction retry');
      }
      const live=rows.filter(r=>!r.withdrawn);
      const candidates=target ? rows.filter(r=>r.version===target || (/^[a-f0-9]{12}$/.test(target!) && r.version.endsWith(target!)))
        : live.length===1 ? live : live.filter(r=>r.validAt===valid && valid!==null);
      if (candidates.length!==1) throw new Error('Name the version to correct with replaces from the timeline');
      const old=candidates[0]!;
      target=old.version;
      rationale ??= old.reason;
      if (valid==null) { valid=old.validAt; effective=old.effectiveAt; }
      if (rel.invalidAt===undefined) invalid=old.expiredAt==null ? old.invalidAt : Math.min(old.invalidAt ?? Infinity,old.expiredAt);
      if (rel.forgetAfter===undefined) deadline=old.forgetAfter ?? null;
      if (rel.forgetReason===undefined) reason=old.forgetReason ?? null;
      if (old.withdrawn) {
        if (rows.some(r=>r.replaces===target && r.request===correction)) return;
        throw new Error('Version already corrected. Name a live version with replaces');
      }
      const uniqueRetry=retryKey ? `OPTIONAL MATCH (h)-[seen:RELATES_TO {retry:$key}]->(t)
        WITH h,t,count(seen) AS retries WHERE retries=0` : '';
      const match = replaces ? (replaces===target ? '' : `MATCH (h)-[candidate:RELATES_TO]->(t)
        WHERE candidate.type=$relType AND candidate.version ENDS WITH $suffix
        WITH h,t,count(candidate) AS matches WHERE matches=1`) : `MATCH (h)-[candidate:RELATES_TO]->(t)
        WHERE candidate.type=$relType AND NOT coalesce(candidate.withdrawn,false)
        WITH h,t,collect(candidate) AS live
        WHERE size(live)=1 OR ($sameStart AND size([r IN live WHERE r.valid_at=$stated])=1)`;
      guard=`${uniqueRetry} ${match} MATCH (h)-[old:RELATES_TO]->(t) WHERE coalesce(old.version,'legacy:'+toString(id(old)))=$target
        AND old.type=$relType AND NOT coalesce(old.withdrawn,false)
        AND coalesce(old.expired_at,-1)=$expiry
        SET old.withdrawn=true,old.expired_at=coalesce(old.expired_at,$now) WITH h,t`;
      Object.assign(params,{suffix:replaces ?? null,stated:rel.validAt ?? null,sameStart:old.validAt!=null && old.validAt===rel.validAt,expiry:old.expiredAt ?? -1});
    }
    if (Math.min(invalid ?? Infinity,deadline ?? Infinity)<=effective) throw new Error('Invalid validity interval');
    const version=now.toString(36)+'-'+String(++sequence).padStart(12,'0')+'-'+randomUUID();
    const value={version,created_at:now,valid_at:valid,effective_at:effective,invalid_at:invalid,forget_after:deadline,
      forget_reason:reason,reason:rationale ?? null,type,confidence:rel.confidence ?? 1,fact:rel.fact ?? null,source,turnId:turnId ?? null,
      sampleIds:[rel.sampleId ?? source ?? 'unknown'],endpoints,...proof,properties:JSON.stringify(rel.properties ?? {}),
      replaces:target ?? null,request:correction,retry:retryKey};
    const retry=retryKey && !target ? `OPTIONAL MATCH ()-[seen:RELATES_TO {retry:$key}]->()
        WHERE startNode(seen)=h AND endNode(seen)=t
        WITH h,t, count(seen)=0 AS add` : 'WITH h,t,true AS add';
    const result=await this.client.query(`${PAIR} ${guard} ${retry}
      FOREACH (value IN CASE WHEN add THEN $values ELSE [] END |
        CREATE (h)-[fresh:RELATES_TO]->(t) SET fresh=value
        ${rel.factEmbedding ? 'SET fresh.fact_embedding=vecf32($vector)' : ''})
      RETURN add`,{params:{...params,values:[value],now,target:target ?? null,version,
        key:value.retry,vector:rel.factEmbedding ?? null}});
    if (!result.data.length) {
      if (target && retryOnce) return this.append({...rel,replaces:target}, false);
      const names=await this.client.roQuery<{scope:string|null|number}>('MATCH (e:Entity) WHERE e.text IN [$headText,$tailText] RETURN DISTINCT e.scope AS scope',{params});
      const scopes=names.data.map(n=>typeof n.scope==='string' && n.scope ? n.scope : 'shared');
      throw new Error('Missing or ambiguous endpoint or changed version. Available projects: '+(scopes.join(', ') || 'none'));
    }
  }

  private async pair(params:QueryParams):Promise<(Assertion & {request?:string;retry?:string})[]> {
    return (await this.client.roQuery<Assertion>(`${PAIR} MATCH (h)-[r:RELATES_TO]->(t)
      WHERE r.type=$relType RETURN ${FACT_FIELDS},r.request AS request,r.retry AS retry`,{params})).data;
  }

  async invalidateRelationship(headText:string,headType:string,tailText:string,tailType:string,relType:string,
    headProject='',tailProject='',expectedFact?:string|null,expectedVersion?:string):Promise<boolean> {
    const params={headText,headType,tailText,tailType,relType,headProject:headProject || -1,tailProject:tailProject || -1};
    for (let attempt=0;attempt<2;attempt++) {
      const now=Date.now();
      const [row]=resolveFacts(await this.pair(params),now);
      if (!row || (expectedVersion && expectedVersion!==row.version) || (expectedFact!==undefined && row.fact!==expectedFact)) return false;
      const result=await this.client.query(`${PAIR} MATCH (h)-[r:RELATES_TO]->(t)
        WHERE coalesce(r.version,'legacy:'+toString(id(r)))=$version AND NOT coalesce(r.withdrawn,false)
          AND coalesce(r.expired_at,-1)=$expiry
        SET r.expired_at=$now RETURN true`,{params:{...params,version:row.version!,expiry:row.expiredAt ?? -1,now}});
      if (result.data.length) return true;
    }
    return false;
  }

  async getRelationships(query: RelationshipFilter): Promise<RelationshipResult[]> {
    return this.facts(query);
  }

  private async facts<T extends TemporalQueryResult>(
    q: RelationshipFilter, mode: 'current' | 'timeline' | 'point' | 'range' = 'current',
    vector?: number[], range?: { from: number; to: number },
  ): Promise<T[]> {
    const now=knowledgeTime(q.at ?? Date.now());
    const params: QueryParams = {};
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
    if (q.entityIds) {
      params.ids=q.entityIds;
      where.push(match.startsWith('(n:') ? 'n.id IN $ids' : '(h.id IN $ids OR t.id IN $ids)');
    }
    if (q.relationType) { where.push('r.type=$kind'); params.kind = q.relationType; }
    if (q.project !== undefined) {
      params.project = q.project;
      for (const node of match.startsWith('(n:') ? ['n','other'] : ['h','t']) where.push(`coalesce(${node}.scope,-1) IN [-1, $project]`);
    }
    if (vector) params.vector=vector;
    const directed=match.startsWith('(n:') ? 'WITH DISTINCT r, startNode(r) AS h, endNode(r) AS t' : '';
    const query=`MATCH ${match} ${where.length ? 'WHERE '+where.join(' AND ') : ''} ${directed}
      RETURN ${FACT_FIELDS}${vector ? ', CASE WHEN r.fact_embedding IS NOT NULL THEN vec.cosineDistance(r.fact_embedding,vecf32($vector)) END AS score' : ''}`;
    const rows=(await this.client.roQuery<Assertion>(query,{params})).data;
    const pairs=new Map<string,Assertion[]>();
    for (const row of rows) {
      row.sampleIds=[...new Set((row.sampleIds ?? []).flat(Infinity).filter(s=>typeof s==='string'))];
      if (!row.evidence && row.verification==='verified') row.verification='unverified';
      const key=JSON.stringify([row.headId,row.tailId,row.relationType]);
      if (!pairs.has(key)) pairs.set(key,[]);
      pairs.get(key)!.push(row);
    }
    const results=[...pairs.values()].flatMap(pair=>resolveFacts(pair,now,q,mode==='timeline'||!!q.includeInvalidated,range));
    if (q.page) {
      results.sort((a,b)=>(a.version ?? '').localeCompare(b.version ?? ''));
      if (mode==='current' && !vector) q.page.matchingIds=new Set(results.flatMap(r=>[r.headId,r.tailId]));
    }
    if (vector) return pageOf((results as FactSearchResult[]).filter(r=>r.score!=null).sort((a,b)=>a.score-b.score),q.limit ?? 50,q.page) as unknown as T[];
    if (mode==='timeline' || mode==='point') results.sort((a,b)=>((a.effectiveAt ?? 0)-(b.effectiveAt ?? 0))*(mode==='point'?-1:1));
    return pageOf(results,q.limit ?? 50,q.page) as T[];
  }

  @trace()
  async importEntitiesAndRelationships(entities: KnowledgeEntity[], relationships: KnowledgeRelationship[], sampleId: string): Promise<ImportResult> {
    const outcomes: NonNullable<ImportResult['outcomes']> = [];
    let nodes = 0;
    let edges = 0;
    // ensureIndexes upgrades unscoped legacy nodes once, before serving imports.
    const batch: QueryParams[] = [];
    const seen = new Set<string>();
    const storeOne = async (index: number): Promise<void> => {
      const entity = entities[index]!;
      try {
        const id = await this.createEntity({...entity,sampleId:entity.sampleId ?? sampleId});
        outcomes.push({ kind:'entity',index,stored:true,id });
        nodes++;
      } catch (error) {
        outcomes.push({ kind:'entity',index,stored:false,error:'Row '+(index+1)+': '+toErrorMessage(error) });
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
      if (entity?.id!=null || entity?.embedding!=null) {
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
        outcomes.push({kind:'entity',index,stored:false,error:'Row '+(index+1)+': '+toErrorMessage(error)});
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
        outcomes.push({ kind: 'relationship', index, stored: false, error: 'Row '+(index+1)+': '+toErrorMessage(error) });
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
    if (filter.direction && filter.direction!=='outgoing') throw new Error('Speaker lookup requires outgoing SAID');
    if (filter.relationType && filter.relationType!=='SAID') return [];
    const all = await this.getRelationships({project:filter.project,source:filter.source,at:filter.at,
      entityText:speakerText,entityType:'Person',direction:'outgoing',relationType:'SAID',limit:Number.MAX_SAFE_INTEGER});
    const mentions=pageOf(all.filter(r=>(!filter.entityType || r.tailType===filter.entityType) &&
      (!filter.entityText || r.tailText===filter.entityText) && (!filter.textContains || r.tailText.includes(filter.textContains))),limit,filter.page);
    if (!mentions.length) return [];
    const result = await this.client.roQuery<EntitySearchResult>(`MATCH (n:Entity) WHERE n.id IN $ids RETURN ${ENTITY_FIELDS}`,
      { params: { ids: mentions.map(m => m.tailId) } });
    const byId = new Map(result.data.map(e => [e.id,e]));
    return mentions.flatMap(m => {
      const entity = byId.get(m.tailId ?? '');
      return entity ? [{ ...entity, ...m, proofs: m.proofs ?? [], sampleIds: m.sampleIds ?? [], source: m.source ?? m.sampleIds?.[0] }] : [];
    });
  }

  async searchFactsByVector(embedding: number[], limit = 10, filter: RelationshipFilter = {}): Promise<FactSearchResult[]> {
    try {
      if (!await this.vectorDimension('fact_embedding')) return [];
      return await this.facts<FactSearchResult>({ ...filter, limit }, 'current', embedding);
    } catch (error) {
      if (/vector index not supported/i.test(String(error))) return [];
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
    if (knowledgeTime(from)>knowledgeTime(to)) throw new Error('Invalid date range');
    const {page,...rest}=filter ?? {};
    const all = await this.facts<TemporalChangeResult>({...rest,limit:Number.MAX_SAFE_INTEGER},'range',undefined,{from,to});
    const time = (r: TemporalChangeResult): number => (r.change === 'established' ? r.effectiveAt : r.invalidAt) ?? 0;
    return pageOf(all.sort((a,b) => time(a)-time(b)),filter?.limit ?? 100,page);
  }

  async getEntityTimeline(entityText: string, entityType?: string, filter?: RelationshipFilter): Promise<TimelineEntry[]> {
    return this.facts({ limit: 200, ...filter, entityText, entityType }, 'timeline');
  }

  async searchByRelevance(opts: EntityFilter): Promise<EntitySearchResult[]> {
    return this.findEntities({ minRelevance: 0.5, since: 0, ...opts });
  }

  async searchEntitiesByVector(embedding: number[], limit = 10, filter?: EntityFilter): Promise<EntitySearchResult[]> {
    if (!await this.vectorDimension('embedding')) return [];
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
    limit = 50, project?: string, recall?: {source?:string|undefined},
  ): Promise<AboutEdgeResult[]> {
    const result = await this.client.roQuery<AboutEdgeResult>(
      KG_CYPHER.GET_ABOUT_FOR_ENTITY,
      { params: { entityText, entityType, limit, project: project ?? null, pending:!!recall, source:recall?.source ?? null } },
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

    const params={dupText:duplicateText,dupType:duplicateType,project,canonText:canonicalText,canonType:canonicalType};
    const fail=(message:string):MergeEntitiesResult=>({transferredRelationships:0,transferredAboutEdges:0,
      success:false,deleted:false,errors:[message]});
    if (canonicalText===duplicateText && canonicalType===duplicateType)
      return fail('Same key: cannot merge an entity into itself (ambiguous physical nodes)');
    try {
      const result=await this.client.query<{duplicates:number;canonical:number;facts:number;bridges:number;safe:boolean}>(`
        OPTIONAL MATCH (d:Entity {text:$dupText,type:$dupType}) WHERE coalesce(d.scope,-1)=$project
        WITH collect(d) AS duplicates
        OPTIONAL MATCH (c:Entity {text:$canonText,type:$canonType}) WHERE coalesce(c.scope,-1)=$project
        WITH duplicates,collect(c) AS canonical
        WITH duplicates,canonical,duplicates[0] AS e,canonical[0] AS canon
        OPTIONAL MATCH (e)-[a]-(target)
        WITH duplicates,canonical,e,canon,collect(DISTINCT a) AS links
        WITH e,canon,size(duplicates) AS nd,size(canonical) AS nc,links,
          [x IN links WHERE type(x)='ABOUT'] AS bridges,[x IN links WHERE type(x)='RELATES_TO'] AS facts
        WITH *,nd=1 AND nc=1 AND size(links)=size(bridges)+size(facts) AS safe,
          coalesce(canon.proofs,CASE WHEN canon.evidence IS NULL THEN [] ELSE [[canon.id,canon.evidence,canon.origin,canon.sampleIds]] END)
          + coalesce(e.proofs,CASE WHEN e.evidence IS NULL THEN [] ELSE [[e.id,e.evidence,e.origin,e.sampleIds]] END) AS proofs
        FOREACH (ok IN CASE WHEN safe THEN [1] ELSE [] END |
          FOREACH (old IN facts |
            FOREACH (h IN [CASE WHEN startNode(old)=e THEN canon ELSE startNode(old) END] |
              FOREACH (t IN [CASE WHEN endNode(old)=e THEN canon ELSE endNode(old) END] |
                CREATE (h)-[fresh:RELATES_TO]->(t) SET fresh=properties(old)
                SET fresh.version=coalesce(old.version,'legacy:'+toString(id(old))),
                    fresh.endpoints=coalesce(old.endpoints,toJSON([startNode(old).id,endNode(old).id])))))
          FOREACH (bridge IN bridges |
            FOREACH (h IN [CASE WHEN startNode(bridge)=e THEN canon ELSE startNode(bridge) END] |
              FOREACH (t IN [CASE WHEN endNode(bridge)=e THEN canon ELSE endNode(bridge) END] |
                CREATE (h)-[link:ABOUT]->(t) SET link=properties(bridge))))
          FOREACH (old IN links | DELETE old)
          SET canon.proofs=proofs,canon.sampleIds=${sources('coalesce(canon.sampleIds,[]) + coalesce(e.sampleIds,[])')},
              canon.verification=CASE WHEN e.verification='verified' THEN 'verified' ELSE canon.verification END,
              canon.evidence=coalesce(canon.evidence,e.evidence)
          DELETE e)
        RETURN nd AS duplicates,nc AS canonical,size(facts) AS facts,size(bridges) AS bridges,safe`,{params});
      const row=result.data[0];
      if (!row) return fail('Merge returned no result');
      if (row.duplicates>1) return fail(`duplicate key matches ${row.duplicates} physical nodes`);
      if (row.canonical>1) return fail(`canonical key matches ${row.canonical} physical nodes`);
      if (row.duplicates && !row.canonical) return fail('The canonical entity does not exist');
      if (row.duplicates && !row.safe) return fail('Unsupported links on duplicate');
      return {success:true,deleted:row.safe,transferredRelationships:row.facts,transferredAboutEdges:row.bridges,errors:[]};
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  }

}

// ============================================================================
// Factory
// ============================================================================

export function createKnowledgeOperations(client: GraphClient): KnowledgeOperations {
  return new KnowledgeOperationsImpl(client);
}
