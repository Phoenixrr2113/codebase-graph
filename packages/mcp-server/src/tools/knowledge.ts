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

import { getActiveProjectPaths, linkDecision, knowledgeTime, knowledgeService, getKnowledgeOps } from '@codegraph/core';
import { generateEmbedding, isEmbeddingAvailable } from '@codegraph/plugin-nlp';
import { createLogger, toErrorMessage } from '@codegraph/logger';
import type { ToolDefinition } from './router';

const logger = createLogger({ namespace: 'MCP:Knowledge' });

// ============================================================================
// Tool Definitions
// ============================================================================

export const readFields = {
  details: { type:'boolean', description:'Include full IDs, all sources, proof, timestamps and metadata.' },
  offset: { type:'integer', minimum:0, description:'Continue at nextOffset with the same filters.' },
};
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

export const knowledgeFields = {
  ...scopeFields, ...readFields, ...writeFields, direction: directionField, turns: turnsField,
  // Common
  text: { type: 'string', description: 'Entity text, fact text, conversation, or recall query' },
  type: { type: 'string', description: 'Entity type (Person, Project, Decision, Concept, etc.) or relationship type' },
  // Store: entity
  confidence: { type: 'number', description: 'Confidence score 0-1 (default: 0.9)' },
  properties: { type: 'object', description: 'Additional key-value properties' },
  // Store: relationship
  headText: { type: 'string', description: 'Source entity text' },
  headType: { type: 'string', description: 'Source entity type' },
  tailText: { type: 'string', description: 'Target entity text' },
  tailType: { type: 'string', description: 'Target entity type' },
  fact: { type: 'string', description: 'Human-readable relationship description' },
  // Store: extract / ingest
  extract: { type: 'boolean', description: 'Extract entities from text via LLM' },
  format: {
    type: 'string',
    enum: ['chat', 'timestamped', 'paragraphs', 'auto'],
    description: 'Conversation format (triggers conversation ingestion)',
  },
  source: { type: 'string', description: 'Source label on write or source prefix on read' },
  model: { type: 'string', description: 'LLM model override for extraction (used by store extract, add, ingest_conversation)' },
  // Recall
  textContains: { type: 'string', description: 'Substring match filter' },
  semanticQuery: { type: 'string', description: 'Natural language semantic search' },
  relationType: { type: 'string', description: 'Filter by relationship type' },
  limit: { type: 'integer', minimum:1, maximum:1000, description: 'Page size (default 20). Repeat with offset set to nextOffset.' },
  includeHistory: { type: 'boolean', description: 'Include invalidated facts' },
  from: { type: 'string', description: 'ISO timestamp for range query start, used with `to` to find facts established or superseded in this period (recall)' },
  to: { type: 'string', description: 'ISO timestamp for range query end, used with `from` (recall)' },
  timeline: { type: 'boolean', description: 'If true, return the chronological timeline of this entity including superseded facts (recall)' },
  speaker: { type: 'string', description: 'Query by speaker, returns entities mentioned by this person during conversation ingestion, e.g. "Alice" (recall)' },
  includeExpired: { type: 'boolean', description: 'If true, also return facts past their forgetAfter expiration timestamp (recall, default: false)' },
  // Add
  input: { type: 'string', description: 'File path, URL, or raw text to ingest (required for action: "add")' },
  inputType: {
    type: 'string',
    enum: ['file', 'url', 'text'],
    description: 'Override auto-detection for action: "add" (default: auto-detected)',
  },
  maxTokens: { type: 'number', description: 'Max tokens per chunk for action: "add" (default: 512)' },
  // Query_knowledge
  searchFacts: { type: 'string', description: 'Semantic search on relationship facts/explanations, e.g. "who decided to use JWT?" (query_knowledge)' },
  at: { type: 'string', description: 'ISO timestamp for point-in-time query. Standalone for recall (returns only facts valid at this moment); combined with semanticQuery for query_knowledge' },
  // Resolve_entities
  autoMergeThreshold: { type: 'number', description: 'Minimum similarity for automatic merge without LLM (resolve_entities, default: 0.95)' },
  candidateThreshold: { type: 'number', description: 'Minimum similarity to consider as an LLM-verification candidate (resolve_entities, default: 0.85)' },
  // Decay_and_prune
  prune: { type: 'boolean', description: 'If true, also delete entities below the relevance threshold (decay_and_prune, default: false)' },
  decayRate: { type: 'number', description: 'Decay rate per run, e.g. 0.013 = 1.3% (decay_and_prune, default: 0.013)' },
  minAge: { type: 'number', description: 'Minimum age in ms before decay starts (decay_and_prune, default: 604800000 = 7 days)' },
  minRelevance: { type: 'number', description: 'Minimum relevance threshold: pruning cutoff for decay_and_prune (default: 0.1), or relevance-weighted search filter for recall' },
};

type Field = keyof typeof knowledgeFields;
function tool(name:string, description:string, fields:Field[], required:Field[]=[]): ToolDefinition {
  const properties=Object.fromEntries([...required,...fields,'details' as const].map(key=>[key,knowledgeFields[key]]));
  return {name,description,inputSchema:{type:'object',properties,required}};
}

const provenance:Field[]=['source','confidence','verification','evidence','properties','project','code'];
const filters:Field[]=['text','type','source','project','direction','relationType','at','limit','offset','textContains'];
export const storeEntityToolDefinition=tool('store_entity',
  'Store an entity. The first ID for the same project, text and type is kept.',
  [...provenance,'id'],['text','type']);
export const storeRelationshipToolDefinition=tool('store_relationship',
  'Append a fact between existing entities. A correction replaces the named version.',
  [...provenance,'fact','reason','headProject','tailProject','turnId','requestId','validAt','invalidAt','forgetAfter','forgetReason','replaces','correction'],
  ['headText','headType','tailText','tailType','type']);
export const storeFactToolDefinition=tool('store_fact','Extract and store facts using a configured LLM.',
  ['project','source','model'],['text']);
export const queryKnowledgeToolDefinition=tool('query_knowledge',
  'Search entities and facts. Filters combine before pagination. Semantic queries need embeddings.',
  [...filters,'semanticQuery','searchFacts']);
export const recallToolDefinition=tool('recall',
  'Typed recall refreshes relevance. Request details for full evidence. Speaker results show mentions only.',
  [...filters,'includeExpired','includeHistory','timeline','speaker','minRelevance','from','to']);
export const decayAndPruneToolDefinition=tool('decay_and_prune',
  'Global maintenance. Filters are refused. Optionally delete entities below the relevance threshold.',
  ['prune','decayRate','minAge','minRelevance']);
export const ingestConversationToolDefinition=tool('ingest_conversation',
  'Supply text or turns with id, text, optional speaker and time. Requires an LLM.',
  ['project','turns','text','format','source','model']);
export const resolveEntitiesToolDefinition=tool('resolve_entities',
  'Resolve duplicates within each project by text, embedding and LLM. Merges preserve links.',
  ['project','source','autoMergeThreshold','candidateThreshold']);
export const addDocumentToolDefinition=tool('add',
  'Chunk a document, URL or text and extract entities and relationships using an LLM.',
  ['project','inputType','source','maxTokens','model'],['input']);
export const getKnowledgeStatsToolDefinition=tool('get_knowledge_stats',
  'Global entity counts, relevance and access times.',[]);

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

async function codeReference(args: Record<string,unknown>): Promise<Parameters<typeof linkDecision>[3]> {
  if (!args.code || typeof args.code !== 'object') throw new Error('Expected code path and project');
  const input = args.code as Record<string,unknown>;
  let project = optionalText(input.project ?? args.headProject ?? args.project);
  if (!project) {
    const active = await getActiveProjectPaths();
    if (active.length !== 1) throw new Error('Specify code.project when there is no single active project');
    project = active[0];
  }
  const path = optionalText(input.path);
  const symbol = optionalText(input.symbol);
  if (!project || !path || path.split('/').includes('..')) throw new Error('Expected code path and project');
  return {project,path,...(symbol && {symbol})};
}

async function withCode<T extends object>(stored:T, args:Record<string,unknown>,
  text:string,type:string,scope?:string):Promise<T & {code?:unknown}> {
  if (args.code === undefined) return stored;
  try {
    const code=await codeReference(args);
    return {...stored,code:await linkDecision(text,type,scope,code)};
  } catch (error) {
    return {...stored,code:{status:'error',reason:toErrorMessage(error)}};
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
    const result = await knowledgeService.storeEntity(args.text as string, args.type as string, opts);
    return withCode({ stored: true, ...result },args,result.text,result.type,opts.project);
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
    const result=await knowledgeService.storeRelationship(
      args.headText as string, args.headType as string,
      args.tailText as string, args.tailType as string,
      args.type as string, opts,
    );
    return withCode(result,args,args.headText as string,args.headType as string,opts.headProject);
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

type Page = {offset:number; remaining:number; bridges:number; matchingIds?:Set<string|undefined>};
export async function handleQueryKnowledge(args: Record<string, unknown>, page?: Page) {
  try {
    const filters=relationshipFilters(args,true);
    if (page) filters.page=page;
    const limit = filters.limit ?? 20;

    const filter = {
      type: optionalText(args.type), textContains: optionalText(args.textContains ?? args.text),
      project:filters.project, source:filters.source, ...(page && {page}),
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
      return { count: facts.length, searchFacts: semantic, facts: facts.map(dated) };
    }
    const results = semantic
      ? await (await getKnowledgeOps()).searchEntitiesByVector((await generateEmbedding(semantic)).embedding, limit, filter)
      : filter.source
        ? await (await getKnowledgeOps()).searchEntitiesBySource(filter.source, limit,
          ...(page || filter.type || filter.textContains || filter.project || filter.at !== undefined ? [filter] : []))
        : await knowledgeService.queryKnowledge({ ...filter, limit });
    const source=filter.source;
    if (source) for (const entity of results) {
      entity.sampleIds=entity.sampleIds?.filter(id=>id.startsWith(source)) ?? [];
      entity.proofs=entity.proofs?.filter(proof=>proof.sampleIds.some(id=>id.startsWith(source))) ?? [];
    }
    return {
      count: results.length, ...(filter.source ? { source: filter.source } : {}),
      ...(semantic ? { semantic: true } : {}), ...(filter.at !== undefined ? { at: args.at, temporalFiltered: true } : {}),
      entities: results.map(e => ({
        id: e.id, project: e.project, text: e.text, type: e.type, sampleIds: e.sampleIds,
        origin: e.origin, verification: e.verification, evidence: e.evidence, proofs: e.proofs,
        confidence: e.confidence, relevance: e.relevanceScore,
        createdAt: e.createdAt == null ? null : new Date(e.createdAt).toISOString(),
        lastAccessed: e.lastAccessedAt == null ? null : new Date(e.lastAccessedAt).toISOString(),
      })),
    };
  } catch (error) {
    logger.error('query_knowledge failed', error);
    return { error: toErrorMessage(error) };
  }
}

function dated(r:{headText:string;headType:string;tailText:string;tailType:string;relationType:string;validAt?:number|null|undefined;invalidAt?:number|null}) {
  return {...r,head:`${r.headText} (${r.headType})`,tail:`${r.tailText} (${r.tailType})`,type:r.relationType,
    validAt:r.validAt==null?null:new Date(r.validAt).toISOString(),invalidAt:r.invalidAt==null?null:new Date(r.invalidAt).toISOString()};
}

export async function handleRecall(args: Record<string, unknown>, page?: Page) {
  try {
    const filters = relationshipFilters(args);
    if (page) filters.page=page;
    const temporal = { ...filters, entityText: optionalText(args.text), ...(args.type ? { entityType: optionalText(args.type) } : {}) };
    // --- Temporal query: point-in-time ---
    if (args.at != null && !args.speaker) {
      const timestamp = knowledgeTime(args.at);
      const results = await knowledgeService.queryAtPointInTime(timestamp, temporal);
      return {
        mode: 'point_in_time',
        at: args.at,
        count: results.length,
        facts: results.map(dated),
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
        changes: results.map(dated),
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
        timeline: results.map(dated),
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
          relevance: e.relevanceScore,
          createdAt: new Date(e.createdAt).toISOString(),
        })),
      };
    }

    // --- Relevance-weighted search ---
    if (args.minRelevance != null) {
      const results = await knowledgeService.searchByRelevance({
        ...(page && {page}),project: filters.project, source: filters.source, type: optionalText(args.type), textContains:optionalText(args.textContains ?? args.text),
        minRelevance: args.minRelevance as number,
        limit: (args.limit as number | undefined) ?? 50,
      });
      return {
        mode: 'relevance',
        minRelevance: args.minRelevance,
        count: results.length,
        entities: results.map(e => ({
          ...e,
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
        const relational=filters.relationType || filters.direction || filters.textContains;
        const filtered=filters.source || relational;
        const ids=page?.matchingIds ?? new Set(result.relationships.flatMap(r=>[r.headId,r.tailId]));
        const links=page || filtered || filters.project || filters.limit
          ? await kgOps.getAboutEdgesForEntity(args.text as string,args.type as string,page || filtered?2147483647:filters.limit,filters.project,{source:filters.source})
          : await kgOps.getAboutEdgesForEntity(args.text as string,args.type as string);
        const eligible=filtered ? links.filter(link=>ids.has(link.entityId) || (!relational && link.sourceMatches)) : links;
        const matched=eligible.filter(link=>link.targetLabel!=='PendingAbout');
        const pendingLinks=eligible.length-matched.length;
        const start=page?.offset ?? 0, stop=start+(filters.limit ?? 50);
        const bridges=matched.slice(start,stop);
        if (page) page.bridges=Math.max(0,matched.length-stop);
        if (filters.source || filters.project) {
          const touched=new Set(result.relationships.flatMap(r=>[r.headId,r.tailId]));
          const extra=bridges.map(b=>b.entityId).filter((id):id is string=>!!id && !touched.has(id));
          if (extra.length) await kgOps.touchEntity(args.text as string,args.type as string,filters.project,extra);
        }
        if (bridges.length || filtered || pendingLinks) return {...result,bridges,...(pendingLinks && {pendingLinks})};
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
    if (!Object.hasOwn(decayAndPruneToolDefinition.inputSchema.properties,key))
      return {error:'Unsupported maintenance argument: '+key};
    if (key==='details' || key==='prune' ? typeof value!=='boolean' :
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
        const unknown = Object.keys(turn).find(key=>!Object.hasOwn(turnsField.items.properties,key) && key!=='timestamp');
        if (unknown) throw new Error('Unsupported argument: '+unknown);
        const speaker = optionalText(turn.speaker);
        const timestamp = optionalText(turn.time ?? turn.timestamp);
        if (timestamp) knowledgeTime(timestamp);
        return { id: optionalText(turn.id)!, text: optionalText(turn.text)!, ...(speaker ? { speaker } : {}), ...(timestamp ? { time: timestamp } : {}) };
        } catch(error) { throw new Error('Turn '+(index+1)+': '+toErrorMessage(error)); }
      });
    }
    if (args.format != null) opts.format = args.format as string;
    if (args.source != null) opts.source = optionalText(args.source)!;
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
    if (args.source != null) opts.source = optionalText(args.source)!;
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

function paged(handler:(args:Record<string,unknown>,page?:Page)=>Promise<object>) {
  return async (args:Record<string,unknown>):Promise<object> => {
    const {offset=0,limit=20}=args;
    if (typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0 ||
        typeof limit!=='number' || !Number.isSafeInteger(limit) || limit<1) return {error:'Invalid offset or limit'};
    const page={offset,remaining:0,bridges:0};
    const size=Math.min(1000,limit);
    const result=await handler({...args,limit:size},page);
    return {...result,...(page.remaining && {remaining:page.remaining}),...(page.bridges && {remainingBridges:page.bridges}),
      ...((page.remaining || page.bridges) && {nextOffset:offset+size})};
  };
}

type Handler = (args: Record<string, unknown>) => Promise<unknown>;
const handlers: Record<string, Handler> = {
  store_entity: handleStoreEntity,
  store_relationship: handleStoreRelationship,
  store_fact: handleStoreFact,
  add: handleAdd,
  ingest_conversation: handleIngestConversation,
  query_knowledge: paged(handleQueryKnowledge),
  recall: paged(handleRecall),
  resolve_entities: handleResolveEntities,
  decay_and_prune: handleDecayAndPrune,
  get_knowledge_stats: handleGetKnowledgeStats,
};

// Both grouped and raw calls use the selected action's advertised fields.
export const knowledgeHandlers: Record<string, Handler> = Object.fromEntries(
  knowledgeToolDefinitions.map(({name,inputSchema}) => [name, async (args:Record<string,unknown>) => {
    const unsupported = Object.keys(args).filter(key => !Object.hasOwn(inputSchema.properties,key));
    if (args.code && typeof args.code === 'object') {
      const fields = writeFields.code.properties;
      for (const key of Object.keys(args.code)) if (!Object.hasOwn(fields,key)) unsupported.push('code.'+key);
    }
    if (args.source !== undefined && typeof args.source !== 'string') return {error:'Invalid source'};
    if (unsupported.length) return {error:'Unsupported arguments for '+name+': '+unsupported.join(', ')};
    return handlers[name]!(args);
  }]),
);
