/**
 * codebase persona (packages/mcp-server/src/personas/codebase.ts) `profile`
 * action tests.
 *
 * Guards against the phantom-property bug: the `profile` action's Cypher
 * queried `f.path` and `f.language` on File nodes, neither of which exists.
 * File nodes only carry `filePath` and `extension` (see
 * packages/graph/src/schema.ts `fileToNodeProps` and
 * packages/graph/src/operations.ts `UPSERT_FILE`), so those filters and
 * projections silently returned nothing instead of erroring.
 *
 * `@codegraph/core` is mocked so this never touches a real graph.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@codegraph/core', () => ({
  codeGraphService: { getGraphStats: vi.fn() },
  getGraphClient: vi.fn(),
  getSetupStatus: vi.fn(),
  readSourceFile: vi.fn(),
  indexProject: vi.fn(),
  indexSingleFile: vi.fn(),
  getActiveProjectPaths: vi.fn(),
}));

import { codeGraphService, getGraphClient, getSetupStatus, indexProject, getActiveProjectPaths } from '@codegraph/core';
import { handleIndex, indexPersonaDefinition } from '../personas/codebase';

/**
 * The true File node property set, as upserted by packages/graph/src/schema.ts
 * (fileToNodeProps) and packages/graph/src/operations.ts (UPSERT_FILE,
 * BATCH_UPSERT_FILES, BATCH_CREATE_FILES). File nodes have `filePath` and
 * `extension`, never `path` or `language`, which do not exist on the node.
 */
const REAL_FILE_PROPERTIES = [
  'filePath',
  'name',
  'extension',
  'loc',
  'lastModified',
  'hash',
  'sourcePipeline',
  'sourceTask',
  'processedAt',
];
const PHANTOM_FILE_PROPERTIES = ['f.path', 'f.language'];

const mockGetGraphStats = vi.mocked(codeGraphService.getGraphStats);
const mockGetGraphClient = vi.mocked(getGraphClient);
const mockGetSetupStatus = vi.mocked(getSetupStatus);
const mockIndexProject = vi.mocked(indexProject);

function makeRoQuery() {
  return vi.fn().mockImplementation(async (cypher: string) => {
    if (cypher.includes('importCount')) {
      return { data: [{ name: 'Logger', importCount: 25 }] };
    }
    if (cypher.includes('callCount')) {
      return { data: [{ name: 'parseProject', callCount: 12 }] };
    }
    if (cypher.includes('f.extension')) {
      return { data: [{ extension: 'ts', fileCount: 98 }] };
    }
    if (cypher.includes('lastModified')) {
      return { data: [{ filePath: '/src/x.ts', lastModified: '2026-08-01T00:00:00.000Z' }] };
    }
    if (cypher.includes('Entity')) {
      return { data: [{ text: 'JWT auth', type: 'Decision', createdAt: Date.now() }] };
    }
    return { data: [] };
  });
}

describe('codebase persona: profile action', () => {
  let roQuery: ReturnType<typeof makeRoQuery>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetGraphStats.mockResolvedValue({
      totalNodes: 2310,
      totalEdges: 5500,
      nodesByType: { File: 142 },
      edgesByType: {},
      largestFiles: [],
      mostConnected: [],
    } as never);
    roQuery = makeRoQuery();
    mockGetGraphClient.mockResolvedValue({ roQuery } as never);
  });

  it('returns stats, static, and dynamic sections', async () => {
    const result = (await handleIndex({ action: 'profile', projectPath: '/test' })) as {
      stats: { nodes: number; edges: number; files: number };
      static: { languages: Array<{ name: string; fileCount: number }> };
      dynamic: { recentFiles: Array<{ filePath: string; lastModified: string }> };
    };
    expect(result.stats.nodes).toBe(2310);
    expect(result.static).toBeDefined();
    expect(result.dynamic).toBeDefined();
  });

  it('maps the extension-grouped languages query to display names', async () => {
    const result = (await handleIndex({ action: 'profile', projectPath: '/test' })) as {
      static: { languages: Array<{ name: string; fileCount: number }> };
    };
    expect(result.static.languages[0]?.name).toBe('TypeScript');
    expect(result.static.languages[0]?.fileCount).toBe(98);
  });

  it('populates recentFiles with the real filePath property and string lastModified', async () => {
    const result = (await handleIndex({ action: 'profile', projectPath: '/test' })) as {
      dynamic: { recentFiles: Array<{ filePath: string; lastModified: string }> };
    };
    expect(result.dynamic.recentFiles[0]?.filePath).toBe('/src/x.ts');
    expect(result.dynamic.recentFiles[0]?.lastModified).toBe('2026-08-01T00:00:00.000Z');
  });

  it('never references phantom File properties (f.path, f.language) in generated Cypher', async () => {
    await handleIndex({ action: 'profile', projectPath: '/test' });
    for (const [cypher] of roQuery.mock.calls as [string, unknown][]) {
      for (const phantom of PHANTOM_FILE_PROPERTIES) {
        expect(cypher).not.toContain(phantom);
      }
    }
  });

  it('every f.<prop> reference in File-scoped queries is a real File node property', async () => {
    await handleIndex({ action: 'profile', projectPath: '/test' });
    for (const [cypher] of roQuery.mock.calls as [string, unknown][]) {
      if (!cypher.includes('(f:File)')) continue;
      const refs = cypher.match(/\bf\.(\w+)/g) ?? [];
      for (const ref of refs) {
        const prop = ref.slice(2);
        expect(REAL_FILE_PROPERTIES).toContain(prop);
      }
    }
  });
});

describe('codebase persona: empty status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports setup required without leaking the empty graph error', async () => {
    const setup = {
      storage: {
        driver: 'falkordblite',
        dataPath: '/private/tmp/codegraph-mcp-empty',
        ownerState: 'owned',
        embeddedSupported: true,
        externalGuidance: null,
        error: null,
      },
      embedding: {
        profile: { provider: 'local', model: 'nomic-ai/nomic-embed-text-v1.5', dimension: 768 },
        keyPresent: false,
        localModelCached: true,
        modelLoad: { state: 'ready', model: 'nomic-ai/nomic-embed-text-v1.5', cached: true },
        migration: null,
      },
      projects: { configured: false, count: 0 },
      index: {
        state: 'not-configured',
        progress: null,
        embeddingPass: { running: false, scope: null, startedAt: null },
      },
    } as const;
    mockGetSetupStatus.mockResolvedValue(setup);
    mockGetGraphStats.mockRejectedValue(new Error('ERR Invalid graph operation on empty key'));

    const result = await handleIndex({ action: 'status' }) as Record<string, unknown>;

    expect(result['setupRequired']).toBe(true);
    expect(result['configured']).toBe(false);
    expect(result['setup']).toEqual(setup);
    expect(JSON.stringify(result)).not.toContain('Invalid graph operation');
  });

  it('waits for an unsupported storage startup and reports the blocked setup contract', async () => {
    const startingSetup = {
      storage: {
        driver: 'falkordb',
        dataPath: null,
        ownerState: 'starting',
        embeddedSupported: false,
        externalGuidance: 'Embedded FalkorDBLite is unavailable on this platform. Set CODEGRAPH_DRIVER=falkordb and FALKORDB_URL, or configure FALKORDB_HOST and FALKORDB_PORT.',
        error: null,
      },
      embedding: {
        profile: { provider: 'none', model: null, dimension: 0 },
        keyPresent: false,
        localModelCached: false,
        modelLoad: null,
        migration: null,
      },
      projects: { configured: false, count: 0 },
      index: {
        state: 'not-configured',
        progress: null,
        embeddingPass: { running: false, scope: null, startedAt: null },
      },
    } as const;
    const blockedSetup = {
      ...startingSetup,
      storage: {
        ...startingSetup.storage,
        ownerState: 'blocked' as const,
        error: 'Embedded FalkorDBLite is unavailable on win32-x64.',
      },
    };
    mockGetSetupStatus
      .mockResolvedValueOnce(startingSetup)
      .mockResolvedValueOnce(blockedSetup);
    mockGetGraphClient.mockRejectedValue(
      new Error('Embedded FalkorDBLite is unavailable on win32-x64.'),
    );

    const result = await handleIndex({ action: 'status' }) as Record<string, unknown>;

    expect(result['configured']).toBe(false);
    expect(result['setupRequired']).toBe(true);
    expect(result['setup']).toEqual(blockedSetup);
    expect(result['error']).toBeUndefined();
    expect(mockGetSetupStatus).toHaveBeenCalledTimes(2);
  });
});

describe('codebase persona: profile action projectPath boundary safety', () => {
  let roQuery: ReturnType<typeof makeRoQuery>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetGraphStats.mockResolvedValue({
      totalNodes: 2310,
      totalEdges: 5500,
      nodesByType: { File: 142 },
      edgesByType: {},
      largestFiles: [],
      mostConnected: [],
    } as never);
    roQuery = makeRoQuery();
    mockGetGraphClient.mockResolvedValue({ roQuery } as never);
  });

  it('rejects a relative projectPath instead of returning a silently empty profile', async () => {
    const result = (await handleIndex({ action: 'profile', projectPath: 'relative/path' })) as {
      error?: string;
    };
    expect(result.error).toBeDefined();
    expect(result.error).toMatch(/absolute/i);
  });

  it('never touches the graph when projectPath is relative', async () => {
    await handleIndex({ action: 'profile', projectPath: 'relative/path' });
    expect(mockGetGraphClient).not.toHaveBeenCalled();
    expect(mockGetGraphStats).not.toHaveBeenCalled();
  });

  it('accepts an absolute projectPath', async () => {
    const result = (await handleIndex({ action: 'profile', projectPath: '/tmp/x/project' })) as {
      error?: string;
      stats?: unknown;
    };
    expect(result.error).toBeUndefined();
    expect(result.stats).toBeDefined();
  });

  it('normalizes a trailing slash before building the filter params', async () => {
    await handleIndex({ action: 'profile', projectPath: '/tmp/x/project/' });
    const fileCall = roQuery.mock.calls.find(([cypher]) => (cypher as string).includes('(f:File)'));
    expect(fileCall).toBeDefined();
    const [, options] = fileCall as [string, { params: Record<string, unknown> }];
    expect(options.params['projectPath']).toBe('/tmp/x/project');
    expect(options.params['projectPathPrefix']).toBe('/tmp/x/project/');
  });

  it('the generated filter cannot match a sibling directory sharing the same prefix', async () => {
    await handleIndex({ action: 'profile', projectPath: '/tmp/x/project' });
    const fileCall = roQuery.mock.calls.find(([cypher]) => (cypher as string).includes('(f:File)'));
    expect(fileCall).toBeDefined();
    const [, options] = fileCall as [string, { params: Record<string, unknown> }];
    const params = options.params;

    // Reproduces FalkorDB's `= $projectPath OR STARTS WITH $projectPathPrefix`
    // semantics against the exact params the code built, so this fails if the
    // implementation ever regresses to a plain STARTS WITH.
    const matchesFilter = (filePath: string): boolean =>
      filePath === params['projectPath'] || filePath.startsWith(params['projectPathPrefix'] as string);

    // The leak this guards against: a plain `STARTS WITH "/tmp/x/project"`
    // also matches the unrelated sibling directory "/tmp/x/project-extra".
    expect(matchesFilter('/tmp/x/project-extra/leaked.ts')).toBe(false);
    // A real file inside the project must still match.
    expect(matchesFilter('/tmp/x/project/src/index.ts')).toBe(true);
    // The project root itself must match too.
    expect(matchesFilter('/tmp/x/project')).toBe(true);
  });
});

describe('codebase persona: reindex history window', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIndexProject.mockResolvedValue({
      success: true,
      projectId: 'project',
      projectName: 'repo',
      stats: {
        files: 2,
        entities: 3,
        edges: 4,
        errors: 0,
        durationMs: 5,
        commitsProcessed: 7,
        gitEdges: 8,
        embedded: 0,
      },
      errorMessages: [],
    });
  });

  it('reports a failed unscoped reindex when the connection fails before the first file',async()=>{
    vi.mocked(getActiveProjectPaths).mockResolvedValueOnce(['/tmp']);
    mockIndexProject.mockResolvedValueOnce({success:false,projectId:'',projectName:'repo',
      stats:{files:0,entities:0,edges:0,errors:1,durationMs:0},errorMessages:['Connection refused']});
    expect(await handleIndex({action:'reindex'})).toMatchObject({success:false,filesProcessed:0,errors:['Connection refused']});
    vi.mocked(getActiveProjectPaths).mockResolvedValueOnce(['/tmp']);
    mockIndexProject.mockRejectedValueOnce(new Error('Connection refused'));
    expect(await handleIndex({action:'reindex'})).toMatchObject({success:false,filesProcessed:0});
  });

  it('declares both history inputs in the public schema', () => {
    expect(indexPersonaDefinition.inputSchema.properties).toMatchObject({
      historySince: { type: 'string' },
      historyMaxCommits: { type: 'number', minimum: 1, maximum: 100000 },
    });
  });

  it('forwards history options once and uses indexProject git counts as authoritative', async () => {
    const result = await handleIndex({
      action: 'reindex',
      mode: 'full',
      scope: '/tmp',
      historySince: '2025-01-01T00:00:00Z',
      historyMaxCommits: 2500,
    }) as Record<string, unknown>;

    expect(mockIndexProject).toHaveBeenCalledOnce();
    expect(mockIndexProject).toHaveBeenCalledWith('/tmp', expect.objectContaining({
      force: true,
      historySince: '2025-01-01T00:00:00Z',
      historyMaxCommits: 2500,
    }));
    expect(result['gitCommitsSynced']).toBe(7);
    expect(result['gitEdgesCreated']).toBe(8);
  });

  it.each([
    [{ historySince: '2026-02-30' }, 'historySince must be a valid ISO 8601 date or timestamp'],
    [{ historySince: '2026-02-30T00:00:00Z' }, 'historySince must be a valid ISO 8601 date or timestamp'],
    [{ historySince: '2026-04-31T12:00:00Z' }, 'historySince must be a valid ISO 8601 date or timestamp'],
    [{ historySince: '2025-02-29T00:00:00Z' }, 'historySince must be a valid ISO 8601 date or timestamp'],
    [{ historyMaxCommits: 0 }, 'historyMaxCommits must be a safe integer between 1 and 100000'],
    [{ historyMaxCommits: 100001 }, 'historyMaxCommits must be a safe integer between 1 and 100000'],
  ])('rejects invalid history input before indexing', async (extra, error) => {
    const result = await handleIndex({ action: 'reindex', scope: '/tmp', ...extra }) as Record<string, unknown>;

    expect(result['error']).toBe(error);
    expect(mockIndexProject).not.toHaveBeenCalled();
  });

  it('accepts a valid leap-day history timestamp', async () => {
    const result = await handleIndex({
      action: 'reindex',
      scope: '/tmp',
      historySince: '2024-02-29T00:00:00Z',
    }) as Record<string, unknown>;

    expect(result['error']).toBeUndefined();
    expect(mockIndexProject).toHaveBeenCalledWith('/tmp', expect.objectContaining({
      historySince: '2024-02-29T00:00:00Z',
    }));
  });
});
