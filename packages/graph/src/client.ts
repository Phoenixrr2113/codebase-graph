/**
 * @codegraph/graph - Graph Client
 * Connection management for CodeGraph — driver-agnostic
 */

import type { Graph } from 'falkordb';
import { existsSync } from 'node:fs';
import { trace, toErrorMessage } from '@codegraph/logger';
import type { DatabaseDriver, DriverConfig, CypherDialect } from './driver';
import { FalkorDBDriver } from './drivers/falkordb';
import { FalkorDBLiteDriver, resolveEmbeddedDataPath } from './drivers/falkordblite';
import {
  EMBEDDING_MIGRATION_REMEDY,
  EmbeddingProfileMismatchError,
  type EmbeddingIndexProfile,
  type EnsureSchemaOptions,
} from './drivers/falkordb-shared';

export type { EmbeddingIndexProfile, EnsureSchemaOptions } from './drivers/falkordb-shared';

/**
 * FalkorDB connection configuration (backward-compatible alias)
 */
export interface FalkorConfig {
  /** Full connection URL - takes priority if set (env: FALKORDB_URL) */
  url?: string;
  /** FalkorDB host (default: localhost, env: FALKORDB_HOST) */
  host?: string;
  /** FalkorDB port (default: 6379, env: FALKORDB_PORT) */
  port?: number;
  /** Graph name (default: codegraph, env: FALKORDB_GRAPH) */
  graphName?: string;
  /** Connection username (optional, env: FALKORDB_USERNAME) */
  username?: string;
  /** Connection password (optional, env: FALKORDB_PASSWORD) */
  password?: string;
}

/**
 * Unified graph config — FalkorDB primary, FalkorDBLite embedded
 */
export interface GraphConfig {
  driver?: 'falkordb' | 'falkordblite';
  // FalkorDB-specific (remote)
  url?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  // FalkorDBLite — local data path
  databasePath?: string;
  readOnly?: boolean;
  // Shared
  graphName?: string;
}

/**
 * Query parameters type for graph operations
 */
export type QueryParams = Record<string, string | number | boolean | null | Array<unknown>>;

/**
 * Query options for graph operations
 */
export interface QueryOptions {
  params: QueryParams;
  timeout?: number;
}

/**
 * Query result from graph database
 */
export interface QueryResult<T> {
  data: T[];
  metadata: string[];
}

export interface GraphStorageRuntime {
  driver: 'falkordb' | 'falkordblite';
  dataPath: string | null;
  ownerState: 'owned' | 'attached';
}

function sanitizeQueryParamValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map(sanitizeQueryParamValue);
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, sanitizeQueryParamValue(item)]),
  );
}

function sanitizeQueryParams(params: QueryParams | undefined): QueryParams | undefined {
  if (params === undefined) return undefined;
  return sanitizeQueryParamValue(params) as QueryParams;
}

function isEmptyGraphError(error: unknown): boolean {
  return toErrorMessage(error).includes('ERR Invalid graph operation on empty key');
}

/**
 * Graph client error types
 */
export class GraphClientError extends Error {
  constructor(
    message: string,
    public readonly code: 'CONNECTION_FAILED' | 'QUERY_FAILED' | 'INDEX_FAILED' | 'INDEX_DIM_CONFLICT' | 'EMBEDDING_PROFILE_MISMATCH' | 'UNKNOWN',
    public readonly details?: {
      storedProfile: EmbeddingIndexProfile;
      requestedProfile: EmbeddingIndexProfile;
      remedy: string;
    },
  ) {
    super(message);
    this.name = 'GraphClientError';
  }
}

/**
 * GraphClient interface for typed graph operations
 */
export interface GraphClient {
  /** The underlying FalkorDB Graph instance (null for non-FalkorDB drivers) */
  readonly graph: Graph | null;
  /** Graph name */
  readonly graphName: string;
  /** Cypher dialect for this driver */
  readonly dialect: CypherDialect;
  /** Runtime storage identity used by setup and diagnostics. */
  readonly storage: GraphStorageRuntime;

  /**
   * Execute a Cypher query with optional parameters
   */
  query<T>(cypher: string, options?: QueryOptions): Promise<QueryResult<T>>;

  /**
   * Execute a read-only Cypher query (uses replica if available)
   */
  roQuery<T>(cypher: string, options?: QueryOptions): Promise<QueryResult<T>>;

  /**
   * Ensure all required indexes/schema exist.
   * @param opts.embeddingDim - Optional embedding dimension override. Threads through
   *   to ensureSchemaImpl. See driver.ts for details.
   */
  ensureIndexes(opts?: EnsureSchemaOptions): Promise<void>;

  /**
   * Close the client connection
   */
  close(): Promise<void>;
}

/**
 * Driver-based GraphClient implementation
 */
class GraphClientImpl implements GraphClient {
  readonly graphName: string;
  private schemaCreated = false;
  /** The embeddingDim used when the schema was first created, if any. */
  private firstEmbeddingDim: number | undefined = undefined;
  private firstEmbeddingProfile: EmbeddingIndexProfile | undefined;

  constructor(
    private readonly driver: DatabaseDriver,
    graphName: string,
    readonly storage: GraphStorageRuntime,
  ) {
    this.graphName = graphName;
  }

  /** Backward-compatible graph accessor — returns FalkorDB Graph or null */
  get graph(): Graph | null {
    if (this.driver instanceof FalkorDBDriver) {
      return this.driver.getGraph();
    }
    if (this.driver instanceof FalkorDBLiteDriver) {
      return this.driver.getGraph();
    }
    return null;
  }

  get dialect(): CypherDialect {
    return this.driver.dialect;
  }

  @trace()
  async query<T>(cypher: string, options?: QueryOptions): Promise<QueryResult<T>> {
    try {
      return await this.driver.query<T>(cypher, sanitizeQueryParams(options?.params), options?.timeout);
    } catch (error) {
      if (isEmptyGraphError(error)) return { data: [], metadata: [] };
      throw new GraphClientError(
        `Query failed: ${toErrorMessage(error)}`,
        'QUERY_FAILED'
      );
    }
  }

  @trace()
  async roQuery<T>(cypher: string, options?: QueryOptions): Promise<QueryResult<T>> {
    try {
      return await this.driver.roQuery<T>(cypher, sanitizeQueryParams(options?.params), options?.timeout);
    } catch (error) {
      if (isEmptyGraphError(error)) return { data: [], metadata: [] };
      throw new GraphClientError(
        `Read-only query failed: ${toErrorMessage(error)}`,
        'QUERY_FAILED'
      );
    }
  }

  @trace()
  async ensureIndexes(opts?: EnsureSchemaOptions): Promise<void> {
    // Schema is created exactly once per client lifetime. Repeat calls with
    // different `opts` are no-ops by design — re-applying schema with a
    // different embeddingDim would require dropping vector indexes first.
    if (this.schemaCreated) {
      const requestedDimension = opts?.embeddingDim ?? opts?.embeddingProfile?.dimension;
      const profileChanged = opts?.embeddingProfile !== undefined
        && this.firstEmbeddingProfile !== undefined
        && (
          opts.embeddingProfile.provider !== this.firstEmbeddingProfile.provider
          || opts.embeddingProfile.model !== this.firstEmbeddingProfile.model
          || opts.embeddingProfile.dimension !== this.firstEmbeddingProfile.dimension
        );
      const profileNeedsInitialization = opts?.embeddingProfile !== undefined
        && this.firstEmbeddingProfile === undefined;
      if (profileChanged && !opts?.allowEmbeddingMigration) {
        throw new GraphClientError(
          `Embedding profile mismatch. ${EMBEDDING_MIGRATION_REMEDY}`,
          'EMBEDDING_PROFILE_MISMATCH',
          {
            storedProfile: this.firstEmbeddingProfile!,
            requestedProfile: opts.embeddingProfile!,
            remedy: EMBEDDING_MIGRATION_REMEDY,
          },
        );
      }
      // Guard: if the caller passes a different embeddingDim than was used at
      // creation time, throw rather than silently no-op. Silently accepting a
      // conflicting dim would leave the vector index at the wrong dimension.
      if (
        requestedDimension !== undefined &&
        this.firstEmbeddingDim !== undefined &&
        requestedDimension !== this.firstEmbeddingDim
      ) {
        if (opts?.allowEmbeddingMigration) {
          await this.driver.ensureSchema(opts);
          this.firstEmbeddingDim = requestedDimension;
          this.firstEmbeddingProfile = opts.embeddingProfile;
          return;
        }
        throw new GraphClientError(
          `ensureIndexes called with embeddingDim=${requestedDimension} but schema was created with embeddingDim=${this.firstEmbeddingDim}. ` +
          `Close and recreate the client to change dimension.`,
          'INDEX_DIM_CONFLICT',
        );
      }
      if (profileChanged && opts?.allowEmbeddingMigration) {
        await this.driver.ensureSchema(opts);
        this.firstEmbeddingDim = requestedDimension;
        this.firstEmbeddingProfile = opts.embeddingProfile;
      }
      if (profileNeedsInitialization) {
        await this.driver.ensureSchema(opts);
        this.firstEmbeddingDim = requestedDimension;
        this.firstEmbeddingProfile = opts.embeddingProfile;
      }
      return;
    }
    try {
      await this.driver.ensureSchema(opts);
      this.schemaCreated = true;
      this.firstEmbeddingDim = opts?.embeddingDim ?? opts?.embeddingProfile?.dimension;
      this.firstEmbeddingProfile = opts?.embeddingProfile;
    } catch (error) {
      if (error instanceof EmbeddingProfileMismatchError) {
        throw new GraphClientError(error.message, error.code, {
          storedProfile: error.storedProfile,
          requestedProfile: error.requestedProfile,
          remedy: EMBEDDING_MIGRATION_REMEDY,
        });
      }
      const errorMessage = toErrorMessage(error);
      // FalkorDB says "already indexed"
      if (!errorMessage.includes('Index already exists') && !errorMessage.includes('already indexed')) {
        throw new GraphClientError(`Index creation failed: ${errorMessage}`, 'INDEX_FAILED');
      }
      this.schemaCreated = true;
      this.firstEmbeddingDim = opts?.embeddingDim ?? opts?.embeddingProfile?.dimension;
      this.firstEmbeddingProfile = opts?.embeddingProfile;
    }
  }

  @trace()
  async close(): Promise<void> {
    await this.driver.close();
  }
}

/**
 * Create a new graph client connection.
 *
 * Defaults to FalkorDB using FALKORDB_* env vars.
 * Supports FalkorConfig for simple use or GraphConfig for driver selection.
 *
 * @example
 * ```typescript
 * // FalkorDB remote (default)
 * const client = await createClient();
 *
 * // FalkorDB explicit host/port
 * const client = await createClient({ host: 'localhost', port: 6379 });
 *
 * // FalkorDBLite embedded (no Docker needed)
 * const client = await createClient({ driver: 'falkordblite' });
 * const client = await createClient({ driver: 'falkordblite', databasePath: '.codegraph/falkordb' });
 *
 * ```
 */
/**
 * Load config from .codegraph/config.json if it exists.
 * Falls back to env vars and defaults.
 */
async function loadConfigFile(): Promise<Partial<GraphConfig>> {
  try {
    const { readFile } = await import('node:fs/promises');
    const { resolve, isAbsolute } = await import('node:path');

    // Search for .codegraph/config.json in cwd and up to 5 parent dirs
    let dir = process.cwd();
    for (let i = 0; i < 6; i++) {
      const configPath = resolve(dir, '.codegraph', 'config.json');
      try {
        const raw = await readFile(configPath, 'utf-8');
        const config = JSON.parse(raw) as Partial<GraphConfig>;

        // Resolve relative databasePath against the dir that contains .codegraph/
        if (config.databasePath && !isAbsolute(config.databasePath)) {
          config.databasePath = resolve(dir, config.databasePath);
        }

        return config;
      } catch {
        // not found, try parent
        const parent = resolve(dir, '..');
        if (parent === dir) break; // reached root
        dir = parent;
      }
    }
  } catch {
    // fs not available or other error — return empty
  }
  return {};
}

/** Report the same location as createClient while the embedded driver is starting or blocked. */
export async function getConfiguredEmbeddedDataPath(): Promise<string> {
  const path = process.env['CODEGRAPH_DB_PATH'] ?? (await loadConfigFile()).databasePath;
  return resolveEmbeddedDataPath(path ?? '.codegraph/falkordb').dataPath;
}

/**
 * Detect the best default driver. Prefers FalkorDBLite (embedded, no Docker)
 * when the package is installed; falls back to FalkorDB (remote) otherwise.
 */
export function supportsEmbeddedPlatform(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
  fileExists: (path: string) => boolean = existsSync,
): boolean {
  if (platform === 'linux' && architecture === 'x64') return true;
  if (platform !== 'darwin' || architecture !== 'arm64') return false;

  return [
    '/opt/homebrew/opt/libomp/lib/libomp.dylib',
    '/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib',
    '/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib',
  ].every(fileExists);
}

async function detectDefaultDriver(): Promise<'falkordb' | 'falkordblite'> {
  // If remote connection is configured, use the remote driver
  if (process.env['FALKORDB_URL'] || process.env['FALKORDB_HOST']) {
    return 'falkordb';
  }
  if (!supportsEmbeddedPlatform()) {
    return 'falkordb';
  }
  try {
    await import('falkordblite');
    return 'falkordblite';
  } catch {
    return 'falkordb';
  }
}

// Redis logs the actual dyld error after its startup banner. Preserve continuation
// lines such as the list of paths searched for a missing library.
export function embeddedConnectionMessage(
  message: string,
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
): string {
  if (platform !== 'darwin' || architecture !== 'arm64') return message;
  const cause = message.split('falkordb.so failed to load: ')[1]?.split(/\n.*# Can't load module/)[0];
  return cause ? `FalkorDB module failed to load: ${cause.trim()}` : message;
}

/**
 * A startup timeout and a missing package both surface as a connect failure,
 * and they need opposite advice. Suggesting an install to someone whose only
 * problem is a large snapshot sends them the wrong way entirely.
 */
export function embeddedConnectionHint(message: string): string {
  if (message.includes('Embedded database path')) return '';
  if (message.startsWith('FalkorDB module failed to load:')) {
    return '\nHint: Verify the Apple silicon runtime libraries (brew install libomp openssl@3) ' +
      'or use external FalkorDB with CODEGRAPH_DRIVER=falkordb.';
  }
  if (/did not become ready/i.test(message)) {
    return (
      '\nHint: the embedded database ran out of startup time. A large graph takes ' +
      'longer to load; raise CODEGRAPH_DB_STARTUP_TIMEOUT_MS (milliseconds) and retry.'
    );
  }
  return '\nHint: Is falkordblite installed? Try: pnpm add falkordblite';
}

export async function createClient(config?: FalkorConfig | GraphConfig): Promise<GraphClient> {
  // Layer config: explicit arg > config file > env vars > default (FalkorDB)
  const fileConfig = await loadConfigFile();

  const driverType: 'falkordb' | 'falkordblite' = (config as GraphConfig)?.driver
    ?? process.env['CODEGRAPH_DRIVER'] as 'falkordb' | 'falkordblite' | undefined
    ?? fileConfig.driver
    ?? await detectDefaultDriver();

  const graphName = config?.graphName
    ?? process.env['FALKORDB_GRAPH']
    ?? fileConfig.graphName
    ?? 'codegraph';

  const driverConfig: DriverConfig = {
    driver: driverType,
    graphName,
    // FalkorDB fields
    url: config?.url ?? fileConfig.url,
    host: (config as FalkorConfig)?.host ?? fileConfig.host,
    port: (config as FalkorConfig)?.port ?? fileConfig.port,
    username: (config as FalkorConfig)?.username ?? fileConfig.username,
    password: (config as FalkorConfig)?.password ?? fileConfig.password,
    // Embedded driver data path
    databasePath: (config as GraphConfig)?.databasePath
      ?? process.env['CODEGRAPH_DB_PATH']
      ?? fileConfig.databasePath,
    readOnly: (config as GraphConfig)?.readOnly ?? fileConfig.readOnly,
  };

  let driver: DatabaseDriver;

  if (driverType === 'falkordblite') {
    // Embedded FalkorDB — no Docker needed
    driver = new FalkorDBLiteDriver();
  } else {
    // Remote FalkorDB (default)
    driver = new FalkorDBDriver();
  }

  try {
    await driver.connect(driverConfig);
    const storage: GraphStorageRuntime = driverType === 'falkordblite'
      ? {
          driver: driverType,
          dataPath: resolveEmbeddedDataPath(driverConfig.databasePath ?? '.codegraph/falkordb').dataPath,
          ownerState: driver instanceof FalkorDBLiteDriver && driver.isEmbeddedOwner()
            ? 'owned'
            : 'attached',
        }
      : { driver: driverType, dataPath: null, ownerState: 'attached' };
    return new GraphClientImpl(driver, graphName, storage);
  } catch (error) {
    let msg = toErrorMessage(error);
    let hint = '';
    if (driverType === 'falkordb') {
      hint = '\nHint: Is FalkorDB running? Try: docker compose up -d falkordb';
    } else if (driverType === 'falkordblite') {
      msg = embeddedConnectionMessage(msg);
      hint = embeddedConnectionHint(msg);
    }
    throw new GraphClientError(
      `Failed to connect (${driverType}): ${msg}${hint}`,
      'CONNECTION_FAILED'
    );
  }
}
