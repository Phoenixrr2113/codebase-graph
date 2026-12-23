/**
 * Bridge Linker — auto-creates ABOUT edges from knowledge entities to code graph nodes.
 *
 * Two linking strategies:
 *
 * 1. Name matching (linkEntitiesToCode):
 *    Runs at NLP extraction time. Checks entity text against code symbol names.
 *    Three tiers: exact (1.0), case-insensitive (0.95), contained (0.9).
 *
 * 2. Embedding similarity (linkByEmbedding):
 *    Batch/CLI mode. For entities that didn't match by name, generates embeddings
 *    and does vector search against code node HNSW indexes. Catches semantic
 *    matches like "payment retry bug" → retryWithBackoff().
 *
 * Usage:
 *   // Name matching (at extraction time)
 *   const linked = await linkEntitiesToCode(extractedEntities, client, kgOps);
 *
 *   // Embedding similarity (batch, CLI)
 *   const result = await linkByEmbedding(client, kgOps, { threshold: 0.8 });
 *   console.log(`Linked ${result.linked} entities via embedding similarity`);
 */

import type { GraphClient } from '@codegraph/graph';
import type { KnowledgeOperations, AboutEdgeInput } from '@codegraph/graph';
import { createOperations } from '@codegraph/graph';
import { createLogger } from '@codegraph/logger';
import { generateEmbedding, isEmbeddingAvailable } from './embeddings';
import { buildEntityEmbeddingText } from './embedding-text';
import { rerank } from './reranker';

const logger = createLogger({ namespace: 'nlp:bridge-linker' });

// ============================================================================
// Types
// ============================================================================

export interface BridgeLinkerInput {
  project?: string | undefined;
  /** Entity text (from NLP extraction) */
  text: string;
  /** Entity type (from NLP extraction, e.g., 'CodeEntity', 'Technology', 'Concept') */
  type: string;
}

export interface BridgeLinkResult {
  /** Total entities considered */
  total: number;
  /** Number of ABOUT edges created */
  linked: number;
  /** Number of entities skipped (no code match) */
  skipped: number;
  /** Details of each link created */
  links: Array<{
    project?: string | undefined;
    entityText: string;
    entityType: string;
    targetLabel: string;
    targetValue: string;
    targetId?: string;
    confidence: number;
  }>;
}

export interface BridgeLinkerConfig {
  /** Minimum confidence for creating a link (default: 0.85) */
  minConfidence?: number;
  /** Whether to skip Person/Organization entity types (default: true) */
  skipNonCodeTypes?: boolean;
  /** Maximum number of code nodes to query per batch (default: 500) */
  batchLimit?: number;
  /**
   * Document context for cross-encoder verification. When provided, the bridge
   * linker calls Voyage rerank-2 with (documentContext, [symbolDescriptions])
   * and persists each per-symbol relevance score as `crossEncoderScore` on
   * the ABOUT edge. When omitted (legacy callers), no rerank pass runs.
   *
   * Typical value: the chunk text the entities were extracted from.
   */
  documentContext?: string;
}

/**
 * Entity types that are unlikely to match code symbols.
 * These are skipped during bridge linking (name match + embedding).
 * Since the taxonomy is open (LLM can propose new types), this blocklist
 * is conservative — we only skip types we're confident aren't code references.
 */
const NON_CODE_ENTITY_TYPES = new Set([
  'Person',
  'Organization',
  'Event',
  'Document',
  'Lesson',
  'Goal',
  'Constraint',
  'Resource',
]);

/**
 * Common short / generic symbol names that match too many natural-language
 * sentences. The contained-match tier ignores symbols whose lowercased name
 * appears here. Curated for the Top-of-mind "every codebase has functions
 * called these" set across the languages we index.
 *
 * Add a name here when it's both (a) a frequent English word, and (b) a
 * commonly-used symbol name in production code. Don't add domain-specific
 * names like `ZodObject` or `resolve_redirects` — those are exactly the
 * names cross-modal retrieval should still match.
 */
const STOPWORD_SYMBOL_NAMES = new Set<string>([
  // Constructors / factories
  'new', 'create', 'build', 'make', 'init', 'default',
  // Accessors
  'get', 'set', 'has', 'fetch', 'find', 'load', 'read', 'value', 'name',
  // Mutators / lifecycle
  'add', 'remove', 'update', 'reset', 'close', 'open', 'start', 'stop',
  // Common verbs
  'send', 'recv', 'parse', 'format', 'render', 'apply', 'call', 'invoke',
  // Common control
  'run', 'main', 'index', 'self', 'this', 'that', 'item', 'list',
  // Logging / errors
  'log', 'warn', 'error', 'debug', 'info', 'trace', 'panic', 'check',
  // Generic
  'data', 'state', 'props', 'args', 'opts', 'config', 'options', 'result',
  'response', 'request',
]);

/** Code node labels we can link to, mapped to their identifying property */
const CODE_NODE_LABELS: Record<string, string> = {
  Function: 'name',
  Class: 'name',
  Interface: 'name',
  Component: 'name',
  Type: 'name',
  Variable: 'name',
  File: 'path',
};

// ============================================================================
// Code Symbol Index (batch-loaded from graph)
// ============================================================================

interface CodeSymbol {
  id?: string | undefined;
  label: string;
  name: string;       // the identifying value (name for most, path for File)
  nameLower: string;   // lowercase for case-insensitive matching
}

interface CodeSymbolWithPath extends CodeSymbol {
  filePath: string | null;
}

/**
 * Load all code symbol names (with filePath) from the graph in a batch query.
 * Used by the cross-encoder verification pass to build informative rerank
 * documents like "Function resolve_redirects in sessions.py".
 */
async function loadCodeSymbolsWithPath(
  client: GraphClient,
  limit: number,
): Promise<CodeSymbolWithPath[]> {
  const symbols: CodeSymbolWithPath[] = [];
  const labelQueries: Array<{ label: string; cypher: string }> = [
    { label: 'Function',  cypher: `MATCH (n:Function)  RETURN n.id AS id, n.name AS name, n.filePath AS filePath LIMIT ${limit}` },
    { label: 'Class',     cypher: `MATCH (n:Class)     RETURN n.id AS id, n.name AS name, n.filePath AS filePath LIMIT ${limit}` },
    { label: 'Interface', cypher: `MATCH (n:Interface) RETURN n.id AS id, n.name AS name, n.filePath AS filePath LIMIT ${limit}` },
    { label: 'Component', cypher: `MATCH (n:Component) RETURN n.id AS id, n.name AS name, n.filePath AS filePath LIMIT ${limit}` },
    { label: 'Type',      cypher: `MATCH (n:Type)      RETURN n.id AS id, n.name AS name, n.filePath AS filePath LIMIT ${limit}` },
    { label: 'Variable',  cypher: `MATCH (n:Variable)  RETURN n.id AS id, n.name AS name, n.filePath AS filePath LIMIT ${limit}` },
    { label: 'File',      cypher: `MATCH (n:File)      RETURN n.filePath AS name, n.filePath AS filePath LIMIT ${limit}` },
  ];

  for (const { label, cypher } of labelQueries) {
    try {
      const result = await client.roQuery<{ id?: string; name: string; filePath: string | null }>(cypher, { params: {} });
      for (const row of result.data) {
        if (row.name) {
          symbols.push({
            label,
            id: row.id, name: row.name,
            nameLower: row.name.toLowerCase(),
            filePath: row.filePath ?? null,
          });
        }
      }
    } catch {
      logger.debug(`No ${label} nodes found in graph`);
    }
  }
  return symbols;
}

/** Build a one-line rerank document for a code symbol. */
function symbolDescription(sym: CodeSymbolWithPath): string {
  const where = sym.filePath ? ` in ${sym.filePath}` : '';
  return `${sym.label} ${sym.name}${where}`;
}

// ============================================================================
// Matching Logic
// ============================================================================

interface Match<S extends CodeSymbol = CodeSymbol> {
  symbol: S;
  confidence: number;
}

/**
 * Find the best matching code symbol for an entity text.
 *
 * Returns the highest-confidence match, or null if none found.
 * Priority: exact > case-insensitive > contained.
 */
export function findBestMatch<S extends CodeSymbol>(
  entityText: string,
  symbols: S[],
  minConfidence: number,
): Match<S> | null {
  const textLower = entityText.toLowerCase();
  let tied = false;
  let bestMatch: Match<S> | null = null;

  for (const sym of symbols) {
    let confidence = 0;

    // Tier 1: Exact match
    if (entityText === sym.name) {
      confidence = 1.0;
    }
    // Tier 2: Case-insensitive match
    else if (textLower === sym.nameLower) {
      confidence = 0.95;
    }
    // Tier 3: Contained match (entity text contains symbol name, or vice versa)
    //
    // Conservative: only match when the symbol name is "distinctive" — at least
    // 5 chars long AND not a common English/coding word. Without this gate,
    // entities like "update runbook with new retry defaults" match every
    // function named `new`/`get`/`set` in the corpus (Rust ::new constructors,
    // Go getters, etc.), creating thousands of spurious ABOUT edges that
    // poison cross-modal retrieval.
    else if (sym.name.length >= 5 && !STOPWORD_SYMBOL_NAMES.has(sym.nameLower)) {
      if (textLower.includes(sym.nameLower) || sym.nameLower.includes(textLower)) {
        confidence = 0.9;
      }
    }

    if (confidence >= minConfidence && (!bestMatch || confidence > bestMatch.confidence)) {
      tied = false;
      bestMatch = { symbol: sym, confidence } as Match<S>;
    } else if (bestMatch && confidence === bestMatch.confidence) {
      tied = true;
    }
  }

  return tied ? null : bestMatch;
}

// ============================================================================
// Main Entry Point
// ============================================================================

/**
 * Link extracted knowledge entities to code graph nodes via ABOUT edges.
 *
 * Call this after `importEntitiesAndRelationships()` so that Entity nodes
 * exist in the graph and ABOUT edges can reference them.
 *
 * @param entities  - Entities from NLP extraction (text + type)
 * @param client    - GraphClient for querying code nodes
 * @param kgOps     - KnowledgeOperations for creating ABOUT edges
 * @param config    - Optional configuration
 * @returns Summary of links created
 */
export async function linkEntitiesToCode(
  entities: BridgeLinkerInput[],
  client: GraphClient,
  kgOps: KnowledgeOperations,
  config: BridgeLinkerConfig = {},
): Promise<BridgeLinkResult> {
  const minConfidence = config.minConfidence ?? 0.85;
  const skipNonCode = config.skipNonCodeTypes ?? true;
  const batchLimit = config.batchLimit ?? 500;
  const documentContext = config.documentContext;

  const result: BridgeLinkResult = {
    total: entities.length,
    linked: 0,
    skipped: 0,
    links: [],
  };

  if (entities.length === 0) return result;

  // Filter out non-code entity types (Person, Organization, etc.)
  const candidates = skipNonCode
    ? entities.filter((e) => !NON_CODE_ENTITY_TYPES.has(e.type))
    : entities;

  result.skipped = entities.length - candidates.length;

  if (candidates.length === 0) {
    logger.debug('No candidate entities for bridge linking (all non-code types)');
    return result;
  }

  // Batch-load all code symbol names (with filePath) from the graph
  const symbols = await loadCodeSymbolsWithPath(client, batchLimit);

  if (symbols.length === 0) {
    logger.debug('No code symbols in graph — skipping bridge linking');
    result.skipped = entities.length;
    return result;
  }

  // Pass 1: collect all (entity, match) pairs — no edges yet.
  type PendingLink = {
    entity: BridgeLinkerInput;
    match: Match<CodeSymbolWithPath>;
  };
  const pending: PendingLink[] = [];
  for (const entity of candidates) {
    const m = findBestMatch(entity.text, symbols, minConfidence);
    if (!m) {
      result.skipped++;
      continue;
    }
    pending.push({ entity, match: m });
  }

  // Pass 2: batch rerank (one call per document, only if documentContext given).
  let scores: number[] | null = null;
  if (documentContext && pending.length > 0) {
    const documents = pending.map((p) => symbolDescription(p.match.symbol));
    try {
      const ranked = await rerank(documentContext, documents);
      // rerank returns sorted-by-score; map back to per-index score.
      const indexed = new Array(documents.length).fill(0);
      for (const r of ranked) {
        if (r.index < indexed.length) {
          indexed[r.index] = r.relevanceScore;
        }
      }
      // rerank returns [] on fallback (provider unavailable, API error). When that
      // happens we treat the whole batch as unverified (score 1.0 per edge).
      scores = ranked.length === 0 ? null : indexed;
    } catch (err) {
      logger.warn(`Cross-encoder rerank failed: ${err}`);
      scores = null;
    }
  }

  // Pass 3: persist edges. crossEncoderScore comes from batch result (or 1.0
  // default on rerank fallback). When documentContext was not provided, the
  // field is omitted entirely (legacy callers — query-time defaults to 1.0).
  for (let i = 0; i < pending.length; i++) {
    const { entity, match } = pending[i]!;
    const targetKey = CODE_NODE_LABELS[match.symbol.label] ?? 'name';
    const crossEncoderScore = documentContext
      ? scores?.[i] ?? 1.0
      : undefined;

    const input: AboutEdgeInput = {
      entityText: entity.text,
      entityType: entity.type,
      targetLabel: match.symbol.label,
      targetKey,
      project: entity.project, targetValue: match.symbol.name,
      confidence: match.confidence,
      method: 'exact_match',
      ...(crossEncoderScore !== undefined ? { crossEncoderScore } : {}),
    };

    try {
      const created = await kgOps.createAboutEdge(input);
      if (created) {
        result.linked++;
        result.links.push({
          entityText: entity.text,
          entityType: entity.type,
          targetLabel: match.symbol.label,
          project: entity.project, targetValue: match.symbol.name,
          confidence: match.confidence,
        });
        logger.debug(
          `Linked: "${entity.text}" (${entity.type}) → ${match.symbol.label}:${match.symbol.name} ` +
          `[name=${match.confidence}${crossEncoderScore !== undefined ? `, ce=${crossEncoderScore.toFixed(2)}` : ''}]`,
        );
      }
    } catch (err) {
      logger.warn(`Failed to create ABOUT edge for "${entity.text}": ${err}`);
    }
  }

  logger.info(
    `Bridge linker: ${result.linked} linked, ${result.skipped} skipped, ${result.total} total` +
    (documentContext ? ` (cross-encoder verified)` : ''),
  );

  return result;
}

// ============================================================================
// Embedding Similarity Linker (Batch / CLI)
// ============================================================================

export interface EmbeddingLinkConfig {
  /** Minimum cosine similarity threshold (default: 0.8) */
  threshold?: number;
  /** Re-link all entities, even those that already have ABOUT edges (default: false) */
  force?: boolean;
  /** Whether to skip Person/Organization entity types (default: true) */
  skipNonCodeTypes?: boolean;
  /** Maximum entities to process per batch (default: 100) */
  batchSize?: number;
  /** Progress callback for CLI output */
  onProgress?: (current: number, total: number) => void;
}

export interface EmbeddingLinkResult {
  /** Total entities considered */
  total: number;
  /** Number of ABOUT edges created */
  linked: number;
  /** Entities skipped (already linked, below threshold, or no embedding) */
  skipped: number;
  /** Number that already had name-match ABOUT edges */
  alreadyLinked: number;
  /** Details of each link created */
  links: Array<{
    project?: string | undefined;
    entityText: string;
    entityType: string;
    targetLabel: string;
    targetValue: string;
    targetId?: string;
    confidence: number;
  }>;
}

/** Code node types that have HNSW vector indexes */
const VECTOR_NODE_TYPES = [
  'Function', 'Class', 'Interface', 'Component', 'Type', 'Variable',
] as const;

/**
 * Link knowledge entities to code nodes via embedding similarity.
 *
 * For each unlinked entity (or all with force=true):
 * 1. Generate an embedding for the entity text
 * 2. Vector search against each code node type's HNSW index
 * 3. If best match similarity > threshold → create ABOUT edge
 *
 * @param client - GraphClient for querying code nodes
 * @param kgOps  - KnowledgeOperations for entity queries and ABOUT edges
 * @param config - Optional configuration
 * @returns Summary of links created
 */
export async function linkByEmbedding(
  client: GraphClient,
  kgOps: KnowledgeOperations,
  config: EmbeddingLinkConfig = {},
): Promise<EmbeddingLinkResult> {
  const threshold = config.threshold ?? 0.8;
  const force = config.force ?? false;
  const skipNonCode = config.skipNonCodeTypes ?? true;
  const batchSize = config.batchSize ?? 100;

  const result: EmbeddingLinkResult = {
    total: 0,
    linked: 0,
    skipped: 0,
    alreadyLinked: 0,
    links: [],
  };

  // Check embedding availability
  if (!isEmbeddingAvailable()) {
    logger.warn('Embedding not available — cannot run embedding similarity linker');
    return result;
  }

  // Get all entities from the knowledge graph
  const allEntities = await kgOps.searchEntities({ limit: 10000 });
  result.total = allEntities.length;

  if (allEntities.length === 0) {
    logger.info('No entities in knowledge graph — nothing to link');
    return result;
  }

  // Filter candidates
  const candidates = allEntities.filter((e) => {
    // Skip non-code types
    if (skipNonCode && NON_CODE_ENTITY_TYPES.has(e.type)) {
      result.skipped++;
      return false;
    }
    return true;
  });

  // If not force mode, filter out entities that already have ABOUT edges
  const toProcess: typeof candidates = [];
  if (!force) {
    for (const entity of candidates) {
      const existing = await kgOps.getAboutEdgesForEntity(entity.text, entity.type, 10000, entity.project);
      if (existing.some(link => link.entityId === entity.id)) {
        result.alreadyLinked++;
        result.skipped++;
        continue;
      }
      toProcess.push(entity);
    }
  } else {
    toProcess.push(...candidates);
  }

  if (toProcess.length === 0) {
    logger.info(`No unlinked entities to process (${result.alreadyLinked} already linked)`);
    return result;
  }

  logger.info(
    `Embedding linker: processing ${toProcess.length} entities (threshold: ${threshold}, force: ${force})`,
  );

  const ops = createOperations(client);

  // Bounded concurrency for embedding generation + vector search
  const EMBED_BATCH_SIZE = 5;

  // Process in batches
  for (let i = 0; i < toProcess.length; i += batchSize) {
    const batch = toProcess.slice(i, i + batchSize);

    // Within each batch, process entities in parallel with bounded concurrency
    for (let j = 0; j < batch.length; j += EMBED_BATCH_SIZE) {
      const concurrentSlice = batch.slice(j, j + EMBED_BATCH_SIZE);

      const settled = await Promise.allSettled(
        concurrentSlice.map(async (entity) => {
          // Generate embedding for the entity text
          const embText = buildEntityEmbeddingText({ text: entity.text, type: entity.type });
          const embResult = await generateEmbedding(embText);

          if (!embResult) {
            return { entity, status: 'no-embedding' as const };
          }

          // Vector search across all code node types, find the best match
          let bestMatch: { id: string; nodeType: string; name: string; similarity: number } | null = null;

          for (const nodeType of VECTOR_NODE_TYPES) {
            const hits = await ops.searchByVector(nodeType, embResult.embedding, 1);
            if (hits.length > 0) {
              const hit = hits[0]!;
              // FalkorDB vector search returns cosine distance (lower = closer)
              // Convert to similarity: similarity = 1 - distance
              const similarity = 1 - hit.distance;

              if (similarity >= threshold && (!bestMatch || similarity > bestMatch.similarity)) {
                bestMatch = {
                  nodeType,
                  id: hit.id, name: hit.name,
                  similarity,
                };
              }
            }
          }

          return { entity, bestMatch, status: 'ok' as const };
        }),
      );

      // Process results from the concurrent slice
      for (const outcome of settled) {
        if (outcome.status === 'rejected') {
          // Promise itself rejected — extract entity text from the error if possible
          logger.warn(`Embedding link failed: ${outcome.reason}`);
          result.skipped++;
          continue;
        }

        const { entity, status } = outcome.value;

        if (status === 'no-embedding') {
          result.skipped++;
          continue;
        }

        const bestMatch = outcome.value.bestMatch;

        if (!bestMatch) {
          result.skipped++;
          continue;
        }

        // Create ABOUT edge with embedding_similarity method
        const targetKey = 'id';

        const aboutInput: AboutEdgeInput = {
          entityText: entity.text,
          entityType: entity.type,
          targetLabel: bestMatch.nodeType,
          targetKey,
          project: entity.project, targetValue: bestMatch.id,
          confidence: bestMatch.similarity,
          method: 'embedding_similarity',
        };

        try {
          const created = await kgOps.createAboutEdge(aboutInput);
          if (created) {
            result.linked++;
            result.links.push({
              entityText: entity.text,
              entityType: entity.type,
              targetLabel: bestMatch.nodeType,
              project: entity.project, targetValue: bestMatch.name, targetId: bestMatch.id,
              confidence: bestMatch.similarity,
            });
            logger.debug(
              `Embedding linked: "${entity.text}" (${entity.type}) → ${bestMatch.nodeType}:${bestMatch.name} [${bestMatch.similarity.toFixed(3)}]`,
            );
          }
        } catch (err) {
          logger.warn(`Failed to create ABOUT edge for "${entity.text}": ${err}`);
          result.skipped++;
        }
      }

      // Progress callback — report after each concurrent slice completes
      const processed = Math.min(i + j + concurrentSlice.length, toProcess.length);
      config.onProgress?.(processed, toProcess.length);
    }
  }

  logger.info(
    `Embedding linker: ${result.linked} linked, ${result.skipped} skipped, ${result.alreadyLinked} already linked, ${result.total} total`,
  );

  return result;
}
