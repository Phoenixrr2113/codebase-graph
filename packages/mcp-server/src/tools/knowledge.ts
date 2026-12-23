/**
 * Knowledge Graph MCP Tools
 *
 * 7 tools for persistent knowledge graph memory:
 *
 * - store_entity:       Create/upsert an entity
 * - store_relationship:  Create a relationship between entities
 * - store_fact:          Extract entities/relationships from text via LLM and store
 * - query_knowledge:     Search entities by type, text, or both
 * - recall:              Get all relationships for an entity ("what do I know about X?")
 * - decay_and_prune:     Run temporal decay + prune stale entities
 * - get_knowledge_stats: Memory statistics (counts, relevance, age)
 */

import { linkDecision, knowledgeTime, knowledgeService, getKnowledgeOps } from '@codegraph/core';
import { generateEmbedding, isEmbeddingAvailable } from '@codegraph/plugin-nlp';
import { createLogger, toErrorMessage } from '@codegraph/logger';
import type { ToolDefinition } from './router';

const logger = createLogger({ namespace: 'MCP:Knowledge' });

// ============================================================================
// Tool Definitions
// ============================================================================

export const scopeFields = {
  project: { type: 'string', description: 'Knowledge project. Reads include shared entities. This filter does not control access.' },
};
export const writeFields = {
  reason: {type:'string',description:'Why this fact was chosen.'},
  code: {type:'object',description:'Link the entity or relationship head to indexed code. Missing or ambiguous targets stay pending.',
    properties:{path:{type:'string'},symbol:{type:'string'},project:{type:'string'}},required:['path']},
  id: { type: 'string', description: 'Stable entity ID. Reuse only for the same project, text and type.' },
  requestId: { type:'string', description:'Retry identity for a relationship write.' },
  turnId: { type:'string', description:'Turn within the supplied source.' },
  headProject: { type: 'string', description: 'Head project. Omit for a shared head.' },
  tailProject: { type: 'string', description: 'Tail project. Omit for a shared tail.' },
  validAt: { type: 'string', description: 'ISO effective date. Earlier assertions fill historical intervals.' },
  invalidAt: { type: 'string', description: 'Exclusive ISO end of the assertion.' },
  forgetAfter: { type: 'string', description: 'ISO forgetting deadline.' },
  forgetReason: { type: 'string', description: 'Why the fact should be forgotten.' },
  replaces: { type:'string', description:'Version from the timeline to correct. With a version, validAt supplies a replacement start.' },
  correction: { type: 'boolean', description: 'Correct a version. Use replaces from the timeline when several versions exist.' },
  verification: { type: 'string', enum: ['verified','unverified'], description: 'Defaults to unverified. Verification requires evidence, independent of confidence.' },
  evidence: { type: 'string', description: 'Reference to evidence checked by the caller.' },
};
export const directionField = { type: 'string', enum: ['incoming','outgoing','both'], description: 'Both directions by default. Results preserve stored direction.' };
export const turnsField = {
  type: 'array', description: 'Structured conversation instead of text. Missing times remain unknown.',
  items: { type: 'object', required: ['id','text'], properties: {
    id: { type: 'string' }, text: { type: 'string' }, speaker: { type: 'string' }, time: { type: 'string', format: 'date-time' },
  } },
};

export const storeEntityToolDefinition: ToolDefinition = {
  name: 'store_entity',
  description: 'Store a shared or project entity. The first ID for the same project, text and type is kept.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields, code: writeFields.code, id: writeFields.id, verification: writeFields.verification, evidence: writeFields.evidence, source: { type: 'string' },
      text: {
        type: 'string',
        description: 'Entity text/name (e.g., "Randy", "Project Alpha", "Use Kuzu for storage")',
      },
      type: {
        type: 'string',
        description: 'Entity type. Common types: Person, Organization, Project, Document, Decision, Convention, Observation, Lesson, Concept, Task, Goal, Constraint, Event, Resource, Technology, Dependency, Service, Pattern, Bug, TechnicalDebt, CodeEntity, Requirement. You may also use custom types when these don\'t fit.',
      },
      confidence: {
        type: 'number',
        description: 'Confidence score 0-1 (default: 0.9)',
      },
      properties: {
        type: 'object',
        description: 'Optional additional properties as key-value pairs',
      },
    },
    required: ['text', 'type'],
  },
};

export const storeRelationshipToolDefinition: ToolDefinition = {
  name: 'store_relationship',
  description: 'Store a fact between existing entities. Missing or ambiguous endpoints fail. Changes keep history and retries add sources.',
  inputSchema: {
    type: 'object',
    properties: {
      ...writeFields, source: { type: 'string' }, properties: { type: 'object' },
      headText: {
        type: 'string',
        description: 'Source entity text (e.g., "Randy")',
      },
      headType: {
        type: 'string',
        description: 'Source entity type (e.g., "Person")',
      },
      tailText: {
        type: 'string',
        description: 'Target entity text (e.g., "Use Kuzu")',
      },
      tailType: {
        type: 'string',
        description: 'Target entity type (e.g., "Decision")',
      },
      type: {
        type: 'string',
        description: 'Relationship type. Common types: RELATES_TO, PART_OF, CONTAINS, DEPENDS_ON, USES, REQUIRES, CREATED, OWNS, WORKS_FOR, KNOWS, CAUSED_BY, LED_TO, SOLVES, BLOCKS, ENABLES, SUPERSEDES, EVOLVED_FROM, DECIDED, SUPPORTS, CONTRADICTS, APPLIES, DOCUMENTED_IN, LEARNED_FROM. You may also use custom types when these don\'t fit.',
      },
      confidence: {
        type: 'number',
        description: 'Confidence score 0-1 (default: 0.9)',
      },
      fact: {
        type: 'string',
        description: 'Optional human-readable fact describing this relationship',
      },
    },
    required: ['headText', 'headType', 'tailText', 'tailType', 'type'],
  },
};

export const storeFactToolDefinition: ToolDefinition = {
  name: 'store_fact',
  description: 'Extract entities and relationships from natural language text using an LLM, then store them in the knowledge graph. Requires an LLM provider (CEREBRAS_API_KEY or OPENROUTER_API_KEY). Use this to remember information from conversations, documents, or any unstructured text.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields, source: { type: 'string' },
      text: {
        type: 'string',
        description: 'Natural language text to extract knowledge from (e.g., "Randy decided to use Kuzu for graph storage because it supports vector search")',
      },
      model: {
        type: 'string',
        description: 'LLM model to use for extraction (default: auto-selected based on provider)',
      },
    },
    required: ['text'],
  },
};

export const queryKnowledgeToolDefinition: ToolDefinition = {
  name: 'query_knowledge',
  description:
    'Search the knowledge graph for entities. Filter by type, text content, source/provenance, ' +
    'or use semantic search to find entities by meaning. Returns matching entities with their ' +
    'ID, project, origin, verification, confidence and relevance. Filters combine before the limit. A failed source lookup returns an error.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields, direction: directionField, relationType: { type: 'string' },
      type: {
        type: 'string',
        description: 'Filter by entity type (e.g., "Person", "Decision", "Project")',
      },
      textContains: {
        type: 'string',
        description: 'Filter by text content (case-sensitive substring match)',
      },
      semanticQuery: {
        type: 'string',
        description:
          'Natural language query for semantic search — finds entities by meaning, ' +
          'not just exact text. Requires embeddings to be available.',
      },
      source: {
        type: 'string',
        description: 'Filter by provenance — returns only entities whose sampleIds contain this prefix (e.g., "meeting-2024-01-15", "slack-engineering")',
      },
      searchFacts: {
        type: 'string',
        description: 'Semantic search on relationship facts/explanations (not entity names). Finds relationships by meaning, e.g. "who decided to use JWT?" searches the fact embeddings on RELATES_TO edges.',
      },
      at: {
        type: 'string',
        description:
          'ISO time. Require an active fact at this instant. Validity includes the start and excludes invalidation, forgetting and expiry.',
      },
      limit: {
        type: 'number',
        description: 'Maximum results to return (default: 20)',
      },
    },
  },
};

export const recallToolDefinition: ToolDefinition = {
  name: 'recall',
  description: 'Typed recall refreshes relevance. Use query for read-only Cypher. Read current facts in both directions. Use `at` for an instant, `from` and `to` for changes, or `timeline` for history. Speaker results show mentions and do not imply agreement or ownership.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields, direction: directionField, source: { type: 'string' },
      text: {
        type: 'string',
        description: 'Entity text to recall (e.g., "Randy", "Project Alpha")',
      },
      type: {
        type: 'string',
        description: 'Optional entity type filter',
      },
      relationType: {
        type: 'string',
        description: 'Optional relationship type filter (e.g., "DECIDED", "CREATED")',
      },
      limit: {
        type: 'number',
        description: 'Maximum relationships to return (default: 50)',
      },
      includeHistory: {
        type: 'boolean',
        description: 'If true, also return invalidated/superseded facts (default: false — only current facts)',
      },
      includeExpired: {
        type: 'boolean',
        description: 'If true, also return facts that have passed their forgetAfter expiration timestamp (default: false — expired facts are hidden)',
      },
      at: {
        type: 'string',
        description: 'ISO timestamp for point-in-time query — returns only facts valid at this moment (e.g., "2026-03-01T00:00:00Z")',
      },
      from: {
        type: 'string',
        description: 'ISO timestamp for range query start — used with `to` to find facts established or superseded in this period',
      },
      to: {
        type: 'string',
        description: 'ISO timestamp for range query end — used with `from`',
      },
      timeline: {
        type: 'boolean',
        description: 'If true, return the full chronological timeline of this entity including superseded facts with timestamps',
      },
      minRelevance: {
        type: 'number',
        description: 'Minimum relevance score (0-1) for relevance-weighted entity search',
      },
      speaker: {
        type: 'string',
        description: 'Query by speaker — shows mentions and their source, without implying agreement or ownership (e.g., "Alice")',
      },
    },
    required: ['text'],
  },
};

export const decayAndPruneToolDefinition: ToolDefinition = {
  name: 'decay_and_prune',
  description: 'Run temporal memory maintenance: decay relevance scores for old entities and optionally prune entities below the threshold. Keeps the knowledge graph fresh by deprioritizing stale information.',
  inputSchema: {
    type: 'object',
    properties: {
      prune: {
        type: 'boolean',
        description: 'If true, also delete entities with relevance below threshold (default: false — decay only)',
      },
      decayRate: {
        type: 'number',
        description: 'Decay rate per run, e.g. 0.013 = 1.3% (default: 0.013)',
      },
      minAge: {
        type: 'number',
        description: 'Minimum age in milliseconds before decay starts (default: 604800000 = 7 days)',
      },
      minRelevance: {
        type: 'number',
        description: 'Minimum relevance threshold for pruning (default: 0.1)',
      },
    },
  },
};

export const ingestConversationToolDefinition: ToolDefinition = {
  name: 'ingest_conversation',
  description:
    'Ingest a multi-turn conversation into the knowledge graph. Runs the full episodic pipeline: ' +
    'chunk into episodes → extract entities/relationships per episode with sliding context for ' +
    'pronoun resolution → store with embeddings → deduplicate via entity resolution. ' +
    'Supply text or turns with id, text, optional speaker and time. Missing times stay unknown. SAID records a mention only.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields, turns: turnsField,
      text: {
        type: 'string',
        description:
          'Full conversation text. Supports multiple formats:\n' +
          '- Chat: "Alice: hello\\nBob: hi there"\n' +
          '- Timestamped: "[2024-01-15 09:00] Alice: hello"\n' +
          '- Paragraphs: plain text separated by blank lines\n' +
          '- Auto-detected if format is not specified',
      },
      format: {
        type: 'string',
        description: 'Conversation format: "chat", "timestamped", "paragraphs", or "auto" (default: "auto")',
      },
      source: {
        type: 'string',
        description: 'Optional source label for provenance tracking (e.g., "slack-engineering", "meeting-2024-01-15")',
      },
      model: {
        type: 'string',
        description: 'Optional LLM model override for extraction (default: auto-selected based on provider)',
      },
    },

  },
};

export const resolveEntitiesToolDefinition: ToolDefinition = {
  name: 'resolve_entities',
  description: 'Resolve duplicates within each project, optionally restricted to a source. Uses 3-tier matching: exact text → embedding similarity → LLM verification. Merges duplicate entities by transferring relationships and ABOUT edges to the canonical entity.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields, source: { type: 'string' },
      autoMergeThreshold: {
        type: 'number',
        description: 'Minimum similarity for automatic merge without LLM (default: 0.95)',
      },
      candidateThreshold: {
        type: 'number',
        description: 'Minimum similarity to consider as candidate for LLM verification (default: 0.85)',
      },
    },
  },
};

export const addDocumentToolDefinition: ToolDefinition = {
  name: 'add',
  description:
    'Ingest any content into the knowledge graph. Accepts file paths (PDF, DOCX, HTML, CSV, ' +
    'or any text file), URLs (fetches and extracts), or raw text. Auto-detects format, ' +
    'chunks into LLM-friendly pieces, extracts entities/relationships, and stores with provenance.',
  inputSchema: {
    type: 'object',
    properties: {
      ...scopeFields,
      input: {
        type: 'string',
        description: 'File path, URL, or raw text to ingest',
      },
      inputType: {
        type: 'string',
        description: 'Override auto-detection: "file", "url", or "text"',
        enum: ['file', 'url', 'text'],
      },
      source: {
        type: 'string',
        description: 'Source label for provenance tracking (e.g., "quarterly-report-q1")',
      },
      maxTokens: {
        type: 'number',
        description: 'Max tokens per chunk (default: 512)',
      },
      model: {
        type: 'string',
        description: 'LLM model for entity extraction',
      },
    },
    required: ['input'],
  },
};

export const getKnowledgeStatsToolDefinition: ToolDefinition = {
  name: 'get_knowledge_stats',
  description: 'Get statistics about the knowledge graph: total entities, average relevance, low-relevance count, oldest/newest access timestamps.',
  inputSchema: {
    type: 'object',
    properties: {},
  },
};

// ============================================================================
// All tool definitions for registration
// ============================================================================

export const knowledgeToolDefinitions: ToolDefinition[] = [
  storeEntityToolDefinition,
  storeRelationshipToolDefinition,
  storeFactToolDefinition,
  addDocumentToolDefinition,
  ingestConversationToolDefinition,
  queryKnowledgeToolDefinition,
  recallToolDefinition,
  resolveEntitiesToolDefinition,
  decayAndPruneToolDefinition,
  getKnowledgeStatsToolDefinition,
];

// ============================================================================
// Tool Handlers
// ============================================================================

function optionalText(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('Expected a nonempty string');
  return value;
}

function evidenceFields(args: Record<string, unknown>): {
  sampleId?: string; verification?: 'verified' | 'unverified'; evidence?: string; properties?: Record<string, unknown>;
} {
  const source = optionalText(args.source);
  const evidence = optionalText(args.evidence);
  const verification = args.verification;
  if (verification !== undefined && verification !== 'verified' && verification !== 'unverified') throw new Error('Invalid verification');
  return { ...(source ? { sampleId: source } : {}), ...(evidence ? { evidence } : {}),
    ...(verification ? { verification } : {}), ...(args.properties ? { properties: args.properties as Record<string,unknown> } : {}) };
}

function relationshipFilters(args: Record<string, unknown>, search=false): NonNullable<Parameters<typeof knowledgeService.queryAtPointInTime>[1]> {
  const has=(...names:string[]):boolean=>names.some(name=>args[name]!=null && args[name]!==false);
  const range=has('from','to');
  const speaker=has('speaker');
  const relations=has('relationType','direction');
  if (range && (args.from==null || args.to==null)) throw new Error('A range requires from and to');
  if ([range,speaker,!!args.timeline,has('minRelevance')].filter(Boolean).length>1 ||
      (has('at') && (range || !!args.timeline || has('minRelevance'))) ||
      (has('includeHistory','includeExpired') && (search || has('at','speaker','timeline','minRelevance') || range)) ||
      (search && (range || has('timeline','speaker','minRelevance') || (!args.searchFacts && relations))) ||
      (!search && has('semanticQuery','searchFacts')) || (speaker && has('direction')) ||
      (has('minRelevance') && (relations || (has('text') && has('textContains')))) ||
      (args.timeline && !args.text) || (search && has('text') && has('textContains')))
    throw new Error('Unsupported combination of knowledge filters');
  const direction = args.direction;
  if (direction != null && direction !== 'both' && direction !== 'incoming' && direction !== 'outgoing') throw new Error('Invalid direction');
  return {
    ...(args.textContains != null ? {textContains:optionalText(args.textContains)} : {}),
    ...(args.project != null ? { project: optionalText(args.project) } : {}),
    ...(args.source != null ? { source: optionalText(args.source) } : {}),
    ...(args.relationType != null ? { relationType: optionalText(args.relationType) } : {}),
    ...(direction ? { direction } : {}),
    ...(args.limit != null ? { limit: args.limit as number } : {}),
  };
}

function codeReference(args: Record<string,unknown>): Parameters<typeof linkDecision>[3] | undefined {
  if (args.code === undefined) return;
  if (!args.code || typeof args.code !== 'object') throw new Error('Expected code path and project');
  const input = args.code as Record<string,unknown>;
  const project = optionalText(input.project ?? args.project ?? args.headProject);
  const path = optionalText(input.path);
  const symbol = optionalText(input.symbol);
  if (!project || !path || path.split('/').includes('..')) throw new Error('Expected code path and project');
  return {project,path,...(symbol && {symbol})};
}

async function withCode<T extends object>(stored:T, code:ReturnType<typeof codeReference>,
  text:string,type:string,scope?:string):Promise<T & {code?:unknown}> {
  if (!code) return stored;
  try {
    return {...stored,code:await linkDecision(text,type,scope,code)};
  } catch (error) {
    return {...stored,code:{...code,status:'error',reason:toErrorMessage(error)}};
  }
}

export async function handleStoreEntity(args: Record<string, unknown>) {
  try {
    const opts: NonNullable<Parameters<typeof knowledgeService.storeEntity>[2]> = {
      ...evidenceFields(args), project: optionalText(args.project),
    };
    if (args.id != null) opts.id = optionalText(args.id)!;
    if (args.confidence != null) opts.confidence = args.confidence as number;
    if (args.properties != null) opts.properties = args.properties as Record<string, unknown>;
    const code=codeReference(args);
    const result = await knowledgeService.storeEntity(args.text as string, args.type as string, opts);
    return withCode({ stored: true, ...result },code,result.text,result.type,opts.project);
  } catch (error) {
    logger.error('store_entity failed', error);
    return { error: toErrorMessage(error) };
  }
}

export async function handleStoreRelationship(args: Record<string, unknown>) {
  try {
    const opts: NonNullable<Parameters<typeof knowledgeService.storeRelationship>[5]> = {
      ...evidenceFields(args), headProject: optionalText(args.headProject), tailProject: optionalText(args.tailProject),
    };
    const project=optionalText(args.project);
    if (project) {
      if ((opts.headProject && opts.headProject!==project) || (opts.tailProject && opts.tailProject!==project))
        throw new Error('Endpoint conflicts with project');
      opts.headProject=opts.tailProject=project;
    }
    if (args.requestId!=null) opts.requestId=optionalText(args.requestId)!;
    if (args.turnId!=null) opts.turnId=optionalText(args.turnId)!;
    if (args.validAt != null) opts.validAt = knowledgeTime(args.validAt);
    if (args.invalidAt !== undefined) opts.invalidAt = args.invalidAt===null ? null : knowledgeTime(args.invalidAt);
    if (args.forgetAfter !== undefined) opts.forgetAfter = args.forgetAfter===null ? null : new Date(knowledgeTime(args.forgetAfter)).toISOString();
    if (args.forgetReason != null) opts.forgetReason = optionalText(args.forgetReason)!;
    if (args.correction != null && typeof args.correction !== 'boolean') throw new Error('Invalid correction flag');
    opts.correction = args.correction === true;
    if (args.replaces != null) opts.replaces = optionalText(args.replaces)!;
    if (args.confidence != null) opts.confidence = args.confidence as number;
    if (args.fact != null) opts.fact = args.fact as string;
    if (args.reason != null) opts.reason=optionalText(args.reason)!;
    const code=codeReference(args);
    const result=await knowledgeService.storeRelationship(
      args.headText as string, args.headType as string,
      args.tailText as string, args.tailType as string,
      args.type as string, opts,
    );
    return withCode(result,code,args.headText as string,args.headType as string,opts.headProject);
  } catch (error) {
    logger.error('store_relationship failed', error);
    return { error: toErrorMessage(error) };
  }
}

export async function handleStoreFact(args: Record<string, unknown>) {
  try {
    // Dynamic import to avoid requiring @codegraph/plugin-nlp when not using this tool
    const { extractAndStore } = await import('@codegraph/plugin-nlp');
    const opts: { model?: string; project?: string; source?: string } = {};
    if (args.source != null) opts.source = optionalText(args.source)!;
    if (args.project != null) opts.project = optionalText(args.project)!;
    if (args.model != null) opts.model = args.model as string;
    return await knowledgeService.storeFact(args.text as string, extractAndStore, opts);
  } catch (error) {
    const msg = toErrorMessage(error);
    if (msg.includes('API key') || msg.includes('API_KEY') || msg.includes('not configured')) {
      return { error: 'LLM provider is not configured. Set CEREBRAS_API_KEY (recommended) or OPENROUTER_API_KEY to use LLM extraction.' };
    }
    logger.error('store_fact failed', error);
    return { error: msg };
  }
}

export async function handleQueryKnowledge(args: Record<string, unknown>) {
  try {
    const filters=relationshipFilters(args,true);
    const limit = filters.limit ?? 20;

    const filter = {
      type: optionalText(args.type), textContains: optionalText(args.textContains ?? args.text),
      project:filters.project, source:filters.source,
      ...(args.at != null ? { at: knowledgeTime(args.at) } : {}),
    };
    if (args.searchFacts != null && args.semanticQuery != null) throw new Error('Choose entity or fact semantic search');
    const requested=optionalText(args.semanticQuery ?? args.searchFacts);
    const semantic=requested && !args.searchFacts && filter.textContains && !isEmbeddingAvailable() ? undefined : requested;
    if (semantic && !isEmbeddingAvailable()) throw new Error('Semantic search requires embeddings');
    if (args.searchFacts != null && semantic) {
      const { embedding } = await generateEmbedding(semantic);
      const facts = await (await getKnowledgeOps()).searchFactsByVector(embedding, limit, {
        ...filters, entityType: filter.type, textContains: filter.textContains, at: filter.at,
      });
      return { count: facts.length, searchFacts: semantic, facts: facts.map(f => ({
        ...f, head: `${f.headText} (${f.headType})`, tail: `${f.tailText} (${f.tailType})`, type: f.relationType,
        validAt: f.validAt != null ? new Date(f.validAt).toISOString() : null,
      })) };
    }
    const results = semantic
      ? await (await getKnowledgeOps()).searchEntitiesByVector((await generateEmbedding(semantic)).embedding, limit, filter)
      : filter.source
        ? await (await getKnowledgeOps()).searchEntitiesBySource(filter.source, limit,
          ...(filter.type || filter.textContains || filter.project || filter.at !== undefined ? [filter] : []))
        : await knowledgeService.queryKnowledge({ ...filter, limit });
    return {
      count: results.length, ...(filter.source ? { source: filter.source } : {}),
      ...(semantic ? { semantic: true } : {}), ...(filter.at !== undefined ? { at: args.at, temporalFiltered: true } : {}),
      entities: results.map(e => ({
        id: e.id, project: e.project, text: e.text, type: e.type, sampleIds: e.sampleIds,
        origin: e.origin, verification: e.verification, evidence: e.evidence, proofs: e.proofs,
        confidence: e.confidence, relevance: e.relevanceScore, ...(semantic ? { source: 'semantic' } : {}),
        createdAt: e.createdAt == null ? null : new Date(e.createdAt).toISOString(),
        lastAccessed: e.lastAccessedAt == null ? null : new Date(e.lastAccessedAt).toISOString(),
      })),
    };
  } catch (error) {
    logger.error('query_knowledge failed', error);
    return { error: toErrorMessage(error) };
  }
}

export async function handleRecall(args: Record<string, unknown>) {
  try {
    const filters = relationshipFilters(args);
    const temporal = { ...filters, entityText: optionalText(args.text), ...(args.type ? { entityType: optionalText(args.type) } : {}) };
    // --- Temporal query: point-in-time ---
    if (args.at != null && !args.speaker) {
      const timestamp = knowledgeTime(args.at);
      const results = await knowledgeService.queryAtPointInTime(timestamp, temporal);
      return {
        mode: 'point_in_time',
        at: args.at,
        count: results.length,
        facts: results.map(r => ({
          ...r,
          head: `${r.headText} (${r.headType})`,
          tail: `${r.tailText} (${r.tailType})`,
          type: r.relationType,
          confidence: r.confidence,
          fact: r.fact,
          validAt: r.validAt != null ? new Date(r.validAt).toISOString() : null,
        })),
      };
    }

    // --- Temporal query: range ---
    if (args.from != null && args.to != null) {
      const from = knowledgeTime(args.from);
      const to = knowledgeTime(args.to);
      const results = await knowledgeService.queryChangesInRange(from, to, temporal);
      return {
        mode: 'range',
        from: args.from,
        to: args.to,
        count: results.length,
        changes: results.map(r => ({
          ...r,
          change: r.change,
          head: `${r.headText} (${r.headType})`,
          tail: `${r.tailText} (${r.tailType})`,
          type: r.relationType,
          confidence: r.confidence,
          fact: r.fact,
          validAt: r.validAt != null ? new Date(r.validAt).toISOString() : null,
          invalidAt: r.invalidAt != null ? new Date(r.invalidAt).toISOString() : null,
        })),
      };
    }

    // --- Temporal query: entity timeline ---
    if (args.timeline === true) {
      const results = await knowledgeService.getEntityTimeline(
        args.text as string,
        args.type as string | undefined, ...(Object.keys(filters).length ? [filters] : []),
      );
      return {
        mode: 'timeline',
        entity: args.text,
        count: results.length,
        timeline: results.map(r => ({
          ...r,
          head: `${r.headText} (${r.headType})`,
          tail: `${r.tailText} (${r.tailType})`,
          type: r.relationType,
          confidence: r.confidence,
          fact: r.fact,
          validAt: r.validAt != null ? new Date(r.validAt).toISOString() : null,
          invalidAt: r.invalidAt != null ? new Date(r.invalidAt).toISOString() : null,
          isActive: r.isActive,
        })),
      };
    }

    // --- Speaker query: what did this person say? ---
    if (args.speaker != null) {
      const results = await knowledgeService.queryBySpeaker(optionalText(args.speaker)!, filters.limit ?? 50, { ...temporal, ...(args.at != null ? { at: knowledgeTime(args.at) } : {}) });
      return {
        mode: 'speaker',
        speaker: args.speaker,
        count: results.length,
        entities: results.map(e => ({
          ...e,
          text: e.text,
          type: e.type,
          confidence: e.confidence,
          relevance: e.relevanceScore,
          createdAt: new Date(e.createdAt).toISOString(),
        })),
      };
    }

    // --- Relevance-weighted search ---
    if (args.minRelevance != null) {
      const results = await knowledgeService.searchByRelevance({
        project: filters.project, source: filters.source, type: optionalText(args.type), textContains:optionalText(args.textContains ?? args.text),
        minRelevance: args.minRelevance as number,
        limit: (args.limit as number | undefined) ?? 50,
      });
      return {
        mode: 'relevance',
        minRelevance: args.minRelevance,
        count: results.length,
        entities: results.map(e => ({
          ...e,
          id: e.id,
          text: e.text,
          type: e.type,
          confidence: e.confidence,
          relevance: e.relevanceScore,
          createdAt: new Date(e.createdAt).toISOString(),
          lastAccessed: new Date(e.lastAccessedAt).toISOString(),
        })),
      };
    }

    // --- Default: standard recall with ABOUT edge enrichment ---
    const opts: { type?: string; includeHistory?: boolean } & typeof filters = { ...filters };
    if (args.type != null) opts.type = args.type as string;
    if (args.relationType != null) opts.relationType = args.relationType as string;
    if (args.limit != null) opts.limit = args.limit as number;
    if (args.includeHistory != null) opts.includeHistory = args.includeHistory as boolean;
    if (args.includeExpired != null) opts.includeExpired = args.includeExpired as boolean;
    const result = await knowledgeService.recall(args.text as string, opts);

    // Enrich with ABOUT edges (knowledge → code bridges) if entity type is known
    if (args.type != null && args.text != null) {
      try {
        const kgOps = await getKnowledgeOps();
        const filtered=filters.source || filters.relationType || filters.direction || filters.textContains;
        const ids=new Set(result.relationships.flatMap(r=>[r.headId,r.tailId]));
        const links=filtered || filters.project || filters.limit
          ? await kgOps.getAboutEdgesForEntity(args.text as string,args.type as string,filtered?2147483647:filters.limit,filters.project)
          : await kgOps.getAboutEdgesForEntity(args.text as string,args.type as string);
        const bridges=filtered ? links.filter(link=>ids.has(link.entityId)).slice(0,filters.limit ?? 50) : links;
        if (bridges.length || filtered) return {...result,bridges};
      } catch (error) {
        logger.warn(`ABOUT enrichment failed: ${toErrorMessage(error)}`);
      }
    }

    return result;
  } catch (error) {
    logger.error('recall failed', error);
    return { error: toErrorMessage(error) };
  }
}

export async function handleDecayAndPrune(args: Record<string, unknown>) {
  for (const [key,value] of Object.entries(args)) {
    if (!Object.hasOwn(decayAndPruneToolDefinition.inputSchema.properties ?? {},key))
      return {error:'Unsupported maintenance argument: '+key};
    if (key==='prune' ? typeof value!=='boolean' :
        typeof value!=='number' || !Number.isFinite(value) || value<0 || (key!=='minAge' && value>1))
      return {error:'Invalid maintenance argument: '+key};
  }
  try {
    const result = await knowledgeService.decayAndPrune(args);
    return {
      ...result,
      message: `Decayed ${result.decayed} entities${args.prune ? `, pruned ${result.pruned}` : ''}`,
    };
  } catch (error) {
    logger.error('decay_and_prune failed', error);
    return { error: toErrorMessage(error) };
  }
}

export async function handleIngestConversation(args: Record<string, unknown>): Promise<unknown> {
  try {
    const text = optionalText(args.text) ?? '';
    if (!text && (!Array.isArray(args.turns) || !args.turns.length)) {
      return { error: 'Conversation text is required' };
    }

    // Dynamic import to avoid requiring @codegraph/plugin-nlp when not using this tool
    const nlp = await import('@codegraph/plugin-nlp');
    const opts: NonNullable<Parameters<typeof knowledgeService.ingestConversation>[2]> = {};
    if (args.project != null) opts.project = optionalText(args.project)!;
    if (args.turns != null) {
      if (!Array.isArray(args.turns)) throw new Error('Expected structured turns');
      opts.turns = args.turns.map((item: unknown,index:number) => {
        try {
        if (!item || typeof item !== 'object' || !('id' in item) || !('text' in item)) throw new Error('Expected turn id and text');
        const turn = item as Record<string,unknown>;
        const speaker = optionalText(turn.speaker);
        const timestamp = optionalText(turn.time ?? turn.timestamp);
        if (timestamp) knowledgeTime(timestamp);
        return { id: optionalText(turn.id)!, text: optionalText(turn.text)!, ...(speaker ? { speaker } : {}), ...(timestamp ? { time: timestamp } : {}) };
        } catch(error) { throw new Error('Turn '+(index+1)+': '+toErrorMessage(error)); }
      });
    }
    if (args.format != null) opts.format = args.format as string;
    if (args.source != null) opts.source = args.source as string;
    if (args.model != null) opts.model = args.model as string;

    // Wrap ingestConversation to match IngestConversationFn signature
    const ingestFn = async (
      t: string,
      ops: Parameters<typeof nlp.ingestConversation>[1],
      config?: { format?: string; source?: string; model?: string; contextWindow?: number },
    ) => {
      return nlp.ingestConversation(t, ops, config);
    };

    return await knowledgeService.ingestConversation(text, ingestFn, opts);
  } catch (error) {
    const msg = toErrorMessage(error);
    if (msg.includes('API key') || msg.includes('API_KEY') || msg.includes('not configured')) {
      return { error: 'LLM provider is not configured. Set CEREBRAS_API_KEY (recommended) or OPENROUTER_API_KEY to use LLM extraction.' };
    }
    logger.error('ingest_conversation failed', error);
    return { error: msg };
  }
}

export async function handleAdd(args: Record<string, unknown>) {
  try {
    const { add } = await import('@codegraph/core');
    const input = args.input as string;
    if (!input || input.trim().length === 0) {
      return { error: 'Input is required (file path, URL, or text)' };
    }

    const opts: { project?: string; inputType?: 'file' | 'url' | 'text'; source?: string; maxTokens?: number; model?: string } = {};
    if (args.project != null) opts.project = optionalText(args.project)!;
    if (args.inputType != null) opts.inputType = args.inputType as 'file' | 'url' | 'text';
    if (args.source != null) opts.source = args.source as string;
    if (args.maxTokens != null) opts.maxTokens = args.maxTokens as number;
    if (args.model != null) opts.model = args.model as string;

    const result = await add(input, opts);
    return {
      ...result,
      message: `Ingested ${result.entities} entities and ${result.relationships} relationships from ${result.chunks} chunks (${result.inputType}: ${result.metadata.format ?? 'text'})`,
    };
  } catch (error) {
    const msg = toErrorMessage(error);
    if (msg.includes('API key') || msg.includes('API_KEY') || msg.includes('not configured')) {
      return { error: 'LLM provider is not configured. Set CEREBRAS_API_KEY (recommended) or OPENROUTER_API_KEY to use document ingestion.' };
    }
    logger.error('add failed', error);
    return { error: msg };
  }
}

export async function handleResolveEntities(args: Record<string, unknown>) {
  try {
    // Dynamic import to avoid requiring @codegraph/plugin-nlp when not using this tool
    const { resolveEntities } = await import('@codegraph/plugin-nlp');
    const kgOps = await getKnowledgeOps();
    const config: Record<string, unknown> = { project: optionalText(args.project), sampleIdFilter: optionalText(args.source) };
    if (args.autoMergeThreshold != null) config.autoMergeThreshold = args.autoMergeThreshold as number;
    if (args.candidateThreshold != null) config.candidateThreshold = args.candidateThreshold as number;
    const result = await resolveEntities(kgOps, config);
    return {
      total: result.total,
      merged: result.merged,
      kept: result.kept,
      tier1Merges: result.tier1Merges,
      tier2Merges: result.tier2Merges,
      tier3Merges: result.tier3Merges,
      llmCalls: result.llmCalls,
      merges: result.merges.map((m: { canonical: string; duplicate: string; tier: number; similarity?: number | undefined }) => ({
        ...m, canonical: m.canonical,
        duplicate: m.duplicate,
        tier: m.tier,
        similarity: m.similarity ?? null,
      })),
    };
  } catch (error) {
    const msg = toErrorMessage(error);
    if (msg.includes('API key') || msg.includes('API_KEY') || msg.includes('not configured')) {
      return { error: 'LLM provider is not configured. Entity resolution tier 3 (LLM verification) requires CEREBRAS_API_KEY or OPENROUTER_API_KEY. Tiers 1-2 (exact + embedding) may still work.' };
    }
    logger.error('resolve_entities failed', error);
    return { error: msg };
  }
}

export async function handleGetKnowledgeStats(args: Record<string,unknown>={}) {
  if (args.project!=null) return {error:'Project-scoped statistics are unsupported'};
  try {
    return await knowledgeService.getKnowledgeStats();
  } catch (error) {
    logger.error('get_knowledge_stats failed', error);
    return { error: toErrorMessage(error) };
  }
}

// ============================================================================
// Handler map (for consolidated.ts)
// ============================================================================

export const knowledgeHandlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
  store_entity: handleStoreEntity,
  store_relationship: handleStoreRelationship,
  store_fact: handleStoreFact,
  add: handleAdd,
  ingest_conversation: handleIngestConversation,
  query_knowledge: handleQueryKnowledge,
  recall: handleRecall,
  resolve_entities: handleResolveEntities,
  decay_and_prune: handleDecayAndPrune,
  get_knowledge_stats: handleGetKnowledgeStats,
};
