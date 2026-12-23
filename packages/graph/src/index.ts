/**
 * @codegraph/graph
 * Graph database operations for CodeGraph: FalkorDB primary engine
 */

// Client exports
export {
  createClient,
  getConfiguredEmbeddedDataPath,
  supportsEmbeddedPlatform,
  type GraphClient,
  type FalkorConfig,
  type GraphConfig,
  type QueryOptions,
  type QueryResult,
  type GraphStorageRuntime,
  type EmbeddingIndexProfile,
  type EnsureSchemaOptions,
  GraphClientError,
} from './client';
export { EMBEDDING_MIGRATION_REMEDY } from './drivers/falkordb-shared';

// Driver exports
export {
  type DatabaseDriver,
  type DriverConfig,
  type CypherDialect,
} from './driver';

// FalkorDB driver (primary: remote, Docker)
export { FalkorDBDriver, falkorDialect } from './drivers/falkordb';

// FalkorDBLite driver (embedded: no Docker needed)
export {
  FalkorDBLiteDriver,
  resolveEmbeddedBinaryPaths,
  type FalkorDBLiteConfig,
} from './drivers/falkordblite';

// Driver registry (pluggable driver system)
export { registerDriver, createDriver, getRegisteredDrivers, type DriverFactory } from './driver-registry';

// Auto-register built-in drivers on import
import './drivers/index';

// Operations exports
export { codePathFilter, createOperations, type GraphOperations, type VectorSearchResult } from './operations';

// Query exports
export {
  createQueries,
  REFERENCE_EDGE_TYPES,
  type GraphQueries,
  type GraphWindowResult,
  type GraphWindowNode,
  type GraphWindowEdge,
  type FileGraphNode,
  type FileGraphResult,
  type NodeNeighborsResult,
  type ReferenceEdgeType,
  type SymbolReference,
  type SymbolReferenceQuery,
  type SymbolReferencesResult,
} from './queries';

// Read-only analysis queries
export {
  createAnalysisQueries,
  AnalysisQueryInputError,
  type AnalysisQueries,
  type AnalysisSymbol,
  type BlastRadiusInput,
  type NormalizedBlastRadiusInput,
  type BlastRadiusItem,
  type BlastRadiusResult,
  type ImportCyclesInput,
  type NormalizedImportCyclesInput,
  type ImportCycle,
  type ImportCyclesResult,
  type CallHierarchyDirection,
  type CallHierarchyInput,
  type NormalizedCallHierarchyInput,
  type CallHierarchyItem,
  type CallHierarchyResult,
  type UnreferencedExportsInput,
  type NormalizedUnreferencedExportsInput,
  type UnreferencedExportItem,
  type UnreferencedExportsResult,
  type HotspotScore,
  type HotspotsInput,
  type NormalizedHotspotsInput,
  type HotspotItem,
  type HotspotsResult,
  type ChangeCouplingInput,
  type NormalizedChangeCouplingInput,
  type ChangeCouplingItem,
  type ChangeCouplingResult,
} from './analysis-queries';
export { createOwnershipQuery, type OwnershipQuery } from './ownership-queries';

// Knowledge graph exports (NLC merger)
export {
  createKnowledgeOperations, deriveEntityId, activeFact, sources as knowledgeSources, type EntityFilter, type RelationshipFilter, type ImportResult,
  type KnowledgeOperations,
  type KnowledgeEntity,
  type KnowledgeRelationship,
  type DecayConfig,
  type MemoryStats,
  type EntitySearchResult,
  type RelationshipResult,
  type AboutEdgeInput,
  type AboutEdgeResult,
  type AboutLinkMethod,
  type TemporalQueryResult,
  type TemporalChangeResult,
  type TimelineEntry,
  type FactSearchResult,
} from './knowledge-operations';

// File tree exports
export { buildFileTree, getIndexSummary, type FileTreeOptions } from './fileTree';

// Schema exports
export {
  // Node property types
  type FileNodeProps,
  type FunctionNodeProps,
  type ClassNodeProps,
  type InterfaceNodeProps,
  type VariableNodeProps,
  type TypeNodeProps,
  type ComponentNodeProps,
  type MarkdownDocumentNodeProps,
  type SectionNodeProps,
  type CodeBlockNodeProps,
  type LinkNodeProps,
  // Entity to node mappers
  fileToNodeProps,
  functionToNodeProps,
  classToNodeProps,
  interfaceToNodeProps,
  variableToNodeProps,
  typeToNodeProps,
  componentToNodeProps,
  markdownDocumentToNodeProps,
  sectionToNodeProps,
  codeBlockToNodeProps,
  linkToNodeProps,
  // ID generation
  generateNodeId,
  generateFileNodeId,
  generateEdgeId,
  // Parsed file type
  type ParsedFileEntities,
} from './schema';

// Re-export types from @codegraph/types for convenience
export type {
  FileEntity,
  FunctionEntity,
  ClassEntity,
  InterfaceEntity,
  VariableEntity,
  TypeEntity,
  ComponentEntity,
  ImportEntity,
  NodeLabel,
  EdgeLabel,
  GraphData,
  SubgraphData,
  GraphStats,
  SearchResult,
  HistoryCoverage,
  OwnershipInput,
  NormalizedOwnershipInput,
  OwnershipContributor,
  FileOwnershipItem,
  OwnershipResult,
} from '@codegraph/types';
