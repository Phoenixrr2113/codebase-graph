/**
 * Knowledge Persona — Simplified to store + recall
 *
 * store: Put knowledge in (entities, relationships, facts, conversations)
 * recall: Get knowledge out (semantic search, query, relationship traversal)
 */

import type { ToolDefinition } from '../tools/router';
import { knowledgeHandlers, knowledgeFields } from '../tools/knowledge';
import { clampLimit } from './validation';
import { createLogger } from '@codegraph/logger';

const logger = createLogger({ namespace: 'MCP:Persona:Knowledge' });

export const knowledgePersonaDefinition: ToolDefinition = {
  name: 'knowledge',
  description: `Store and recall knowledge - decisions, entities, relationships, and conversations.

Use details:true for all proof and metadata. Continue with offset:nextOffset. Typed recall refreshes relevance. Use query for read-only Cypher. Project filters include shared knowledge and do not control access.
Use headProject and tailProject for scoped endpoints. Explicit ends leave gaps. Undated changes take effect at recording. Use correction:true with replaces set to the returned version. The new record takes the place of the old one. Only history shows withdrawn versions. Speaker results are mentions, not agreement or ownership. Extracted and stated facts start unverified.

**Actions:**
- **store**: Store knowledge in the graph. Auto-detects what to store based on params:
  - Entity: { action: "store", text: "Use FalkorDB", type: "Decision" }
  - Relationship: { action: "store", headText: "CodeGraph", headType: "Project", tailText: "FalkorDB", tailType: "Technology", type: "USES" }
  - Extract from text (LLM): { action: "store", text: "We decided to use JWT for auth", extract: true }
  - Ingest conversation (LLM): { action: "store", text: "Alice: Use Redis\\nBob: Agreed", format: "chat" }

- **add**: Ingest a document, URL, or raw text (auto-chunked, entities extracted via LLM):
  - From a file: { action: "add", input: "/path/to/spec.pdf", source: "product-spec-v2" }
  - From a URL: { action: "add", input: "https://docs.example.com/api", source: "api-docs" }

- **recall**: Retrieve knowledge from the graph:
  - By entity: { action: "recall", text: "CodeGraph" }
  - By type: { action: "recall", type: "Decision", limit: 10 }
  - Semantic search: { action: "recall", semanticQuery: "authentication decisions" }
  - Point-in-time: { action: "recall", text: "payment system", at: "2026-01-15T00:00:00Z" }
  - By speaker: { action: "recall", speaker: "Alice" }

- **query_knowledge**: Search entities directly by type, text, source, or fact meaning:
  - By fact meaning: { action: "query_knowledge", searchFacts: "who decided to use JWT?" }
  - By provenance: { action: "query_knowledge", source: "meeting-2024-01-15" }

- **ingest_conversation**: Ingest a multi-turn conversation with speaker attribution (LLM):
  - { action: "ingest_conversation", text: "Alice: let's use Redis\\nBob: agreed", source: "standup" }

- **resolve_entities**: Run on-demand entity deduplication (3-tier: exact, embedding, LLM):
  - { action: "resolve_entities" }

- **decay_and_prune**: Global maintenance. Rejects filters:
  - { action: "decay_and_prune", prune: true, minRelevance: 0.1 }

- **get_knowledge_stats**: Memory statistics (entity counts, relevance, access times):
  - { action: "get_knowledge_stats" }`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'store',
          'add',
          'recall',
          'query_knowledge',
          'ingest_conversation',
          'resolve_entities',
          'decay_and_prune',
          'get_knowledge_stats',
        ],
        description: 'store = put knowledge in, recall = get knowledge out, add = ingest a document/URL/text, query_knowledge = search entities directly, ingest_conversation = ingest a transcript directly, resolve_entities = dedupe entities, decay_and_prune = temporal memory maintenance, get_knowledge_stats = memory statistics',
      },
      ...knowledgeFields,
    },
    required: ['action'],
  },
};

/**
 * Auto-detect which store handler to use based on params.
 */
function detectStoreHandler(args: Record<string, unknown>): string {
  if (args.format || args.turns) return 'ingest_conversation';
  if (args.extract) return 'store_fact';
  if (args.headText != null || args.tailText != null || args.headType != null || args.tailType != null) return 'store_relationship';
  return 'store_entity';
}

/**
 * Auto-detect which recall handler to use based on params.
 */
function detectRecallHandler(args: Record<string, unknown>): string {
  if (args.speaker != null || args.timeline || args.from != null || args.to != null || args.minRelevance != null) return 'recall';
  if (!args.searchFacts && !args.semanticQuery && (args.relationType || args.direction || args.includeHistory || args.includeExpired)) return 'recall';
  if (args.searchFacts || args.semanticQuery || args.textContains || (args.type && !args.text)) return 'query_knowledge';
  return 'recall';
}

/**
 * Actions that route straight through to the matching handler in
 * `knowledgeHandlers`, with no auto-detection needed (the action name
 * IS the handler name).
 */
const DIRECT_ACTIONS = new Set([
  'add',
  'query_knowledge',
  'ingest_conversation',
  'resolve_entities',
  'decay_and_prune',
  'get_knowledge_stats',
]);

export async function handleKnowledge(args: Record<string, unknown>): Promise<unknown> {
  const action = args.action as string;
  const start = Date.now();

  let handlerName: string;

  if (action === 'store') {
    handlerName = detectStoreHandler(args);
  } else if (action === 'recall') {
    handlerName = detectRecallHandler(args);
  } else if (DIRECT_ACTIONS.has(action)) {
    handlerName = action;
  } else {
    return {
      error: `Unknown knowledge action: ${action}. Use: store, add, recall, query_knowledge, ingest_conversation, resolve_entities, decay_and_prune, get_knowledge_stats`,
    };
  }

  const handler = knowledgeHandlers[handlerName];
  if (!handler) {
    return { error: `Handler not found: ${handlerName}` };
  }

  const { action: _action, extract: _extract, ...forwardArgs } = args;
  if (action === 'decay_and_prune' && 'extract' in args) return { error: 'Unsupported maintenance argument: extract' };
  if (forwardArgs.limit !== undefined) {
    forwardArgs.limit = clampLimit(forwardArgs.limit as number | undefined);
  }
  const result = await handler(forwardArgs);

  const durationMs = Date.now() - start;
  logger.debug('Knowledge persona completed', { action, handlerName, durationMs });

  return {
    ...(result as object),
    _meta: { action, toolUsed: handlerName, durationMs },
  };
}
