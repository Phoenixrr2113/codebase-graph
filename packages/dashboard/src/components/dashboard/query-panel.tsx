import { useState, useCallback, useRef, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'

export type QueryMode = 'cypher' | 'search' | 'natural'

export interface QueryWorkspace {
  input: string
  results: unknown[] | null
  meta: Record<string, unknown> | null
  error: string | null
  loading: boolean
  durationMs: number | null
}

export type QueryWorkspaces = Record<QueryMode, QueryWorkspace>

export function createQueryWorkspaces(): QueryWorkspaces {
  const empty = (): QueryWorkspace => ({
    input: '',
    results: null,
    meta: null,
    error: null,
    loading: false,
    durationMs: null,
  })
  return { cypher: empty(), search: empty(), natural: empty() }
}

interface QueryPanelProps {
  apiUrl: string
  workspaces?: QueryWorkspaces
  onWorkspacesChange?: (updater: (current: QueryWorkspaces) => QueryWorkspaces) => void
}

interface ResultItem {
  name: string
  type: string
  source?: string
  score?: number
  filePath?: string
  [key: string]: unknown
}

interface QueryRequestManagerOptions {
  apiUrl: string
  fetchImpl?: typeof fetch
  onLoading: (loading: boolean) => void
  onError: (error: string | null) => void
  onResults: (results: unknown[] | null) => void
  onMeta: (meta: Record<string, unknown> | null) => void
  onDuration: (durationMs: number | null) => void
}

export interface QueryRequestManager {
  execute: (mode: QueryMode, query: string) => Promise<void>
  cancel: () => void
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError'
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Query returned an invalid response')
  }
  return value as Record<string, unknown>
}

function resultArray(value: unknown): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('Query returned an invalid response')
  return value
}

function responseError(data: Record<string, unknown>, status: number): string | null {
  if (typeof data.error === 'string') return data.error
  return status >= 200 && status < 300 ? null : `HTTP ${status}`
}

export function createQueryRequestManager({
  apiUrl,
  fetchImpl = fetch,
  onLoading,
  onError,
  onResults,
  onMeta,
  onDuration,
}: QueryRequestManagerOptions): QueryRequestManager {
  let generation = 0
  let activeController: AbortController | null = null

  const cancel = (): void => {
    generation += 1
    activeController?.abort()
    activeController = null
    onLoading(false)
  }

  return {
    async execute(mode: QueryMode, query: string): Promise<void> {
      const trimmed = query.trim()
      if (!trimmed) return

      generation += 1
      const requestGeneration = generation
      activeController?.abort()
      const controller = new AbortController()
      activeController = controller
      onLoading(true)
      onError(null)
      onResults(null)
      onMeta(null)
      onDuration(null)

      const start = Date.now()
      try {
        let response: Response
        if (mode === 'cypher') {
          response = await fetchImpl(`${apiUrl}/api/query/cypher`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: trimmed, params: {} }),
            signal: controller.signal,
          })
        } else if (mode === 'search') {
          response = await fetchImpl(
            `${apiUrl}/api/search?q=${encodeURIComponent(trimmed)}&limit=20`,
            { signal: controller.signal },
          )
        } else {
          response = await fetchImpl(`${apiUrl}/api/query/natural`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ question: trimmed }),
            signal: controller.signal,
          })
        }

        const data = asRecord(await response.json())
        if (requestGeneration !== generation) return

        const error = responseError(data, response.status)
        const reportedDuration = asFiniteNumber(data.durationMs)
        onDuration(reportedDuration ?? Date.now() - start)
        if (error) {
          onError(error)
          return
        }

        onResults(resultArray(data.results))
        if (mode === 'search') {
          onMeta({ total: data.total })
        } else if (mode === 'natural') {
          onMeta({
            routedTo: data.routedTo,
            iterations: data.iterations,
            queries: data.queries,
            total: data.total,
          })
        }
      } catch (error) {
        if (requestGeneration !== generation || isAbortError(error)) return
        onDuration(Date.now() - start)
        onError(error instanceof Error ? error.message : 'Query failed')
      } finally {
        if (requestGeneration === generation) {
          onLoading(false)
          if (activeController === controller) activeController = null
        }
      }
    },
    cancel,
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string')
    ? value
    : []
}

export function QueryPanel({ apiUrl, workspaces: controlledWorkspaces, onWorkspacesChange }: QueryPanelProps) {
  const [localWorkspaces, setLocalWorkspaces] = useState<QueryWorkspaces>(createQueryWorkspaces)
  const [mode, setMode] = useState<QueryMode>('cypher')
  const [copied, setCopied] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const requestManagersRef = useRef<Record<QueryMode, QueryRequestManager> | null>(null)
  const workspaces = controlledWorkspaces ?? localWorkspaces
  const workspace = workspaces[mode]

  const updateWorkspaces = useCallback((updater: (current: QueryWorkspaces) => QueryWorkspaces): void => {
    if (onWorkspacesChange) {
      onWorkspacesChange(updater)
      return
    }
    setLocalWorkspaces(updater)
  }, [onWorkspacesChange])

  const updateWorkspace = useCallback((targetMode: QueryMode, patch: Partial<QueryWorkspace>): void => {
    updateWorkspaces((current) => ({
      ...current,
      [targetMode]: { ...current[targetMode], ...patch },
    }))
  }, [updateWorkspaces])

  useEffect(() => {
    textareaRef.current?.focus()
  }, [mode])

  useEffect(() => {
    const createManager = (targetMode: QueryMode): QueryRequestManager => createQueryRequestManager({
      apiUrl,
      onLoading: (loading) => updateWorkspace(targetMode, { loading }),
      onError: (error) => updateWorkspace(targetMode, { error }),
      onResults: (results) => updateWorkspace(targetMode, { results }),
      onMeta: (meta) => updateWorkspace(targetMode, { meta }),
      onDuration: (durationMs) => updateWorkspace(targetMode, { durationMs }),
    })
    const managers: Record<QueryMode, QueryRequestManager> = {
      cypher: createManager('cypher'),
      search: createManager('search'),
      natural: createManager('natural'),
    }
    requestManagersRef.current = managers
    return () => {
      Object.values(managers).forEach((manager) => manager.cancel())
      if (requestManagersRef.current === managers) requestManagersRef.current = null
    }
  }, [apiUrl, updateWorkspace])

  const handleExecute = useCallback(async () => {
    const trimmed = workspace.input.trim()
    if (!trimmed) return
    await requestManagersRef.current?.[mode].execute(mode, trimmed)
  }, [workspace.input, mode])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        handleExecute()
      }
    },
    [handleExecute],
  )

  const handleCopy = useCallback(async () => {
    if (!workspace.results) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(workspace.results, null, 2))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (error) {
      console.warn('Unable to copy query results', error)
    }
  }, [workspace.results])

  const placeholders: Record<QueryMode, string> = {
    cypher: 'MATCH (n:Function) RETURN n.name LIMIT 10',
    search: 'createUser authentication handler',
    natural: 'What functions call createOrder? Why does payment retry 3 times?',
  }
  const routedTo = asString(workspace.meta?.routedTo)
  const iterations = asFiniteNumber(workspace.meta?.iterations)
  const queries = asStringArray(workspace.meta?.queries)
  const total = asFiniteNumber(workspace.meta?.total)

  return (
    <div className="flex h-full min-h-0 flex-col border-t border-border bg-card">
      {/* Header with mode tabs */}
      <div className="shrink-0 border-b border-border p-3">
        <div className="mb-2 flex items-center gap-1">
          {([
            { value: 'cypher' as const, label: 'Cypher', desc: 'Raw graph queries' },
            { value: 'search' as const, label: 'Search', desc: 'Code symbol search' },
            { value: 'natural' as const, label: 'Ask', desc: 'Natural language' },
          ]).map((m) => (
            <button
              key={m.value}
              onClick={() => {
                setMode(m.value)
              }}
              className={`px-2.5 py-1 text-xs rounded-md transition-colors ${
                mode === m.value
                  ? 'bg-primary/20 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground hover:bg-accent/50'
              }`}
              title={m.desc}
            >
              {m.label}
            </button>
          ))}
          <span className="ml-2 text-[10px] text-muted-foreground">
            {mode === 'cypher' && 'Read-only Cypher queries'}
            {mode === 'search' && 'Vector + reranker search'}
            {mode === 'natural' && 'Auto-routes to best strategy (unified or chain-of-thought)'}
          </span>
        </div>

        <textarea
          ref={textareaRef}
          aria-label="Query"
          value={workspace.input}
          onChange={(e) => updateWorkspace(mode, { input: e.target.value })}
          onKeyDown={handleKeyDown}
          placeholder={placeholders[mode]}
          className="w-full h-16 px-3 py-2 text-sm font-mono bg-background border border-border rounded-md text-foreground placeholder:text-muted-foreground/50 resize-none focus:outline-none focus:ring-1 focus:ring-ring"
        />

        <div className="mt-1.5 flex items-center justify-between">
          <span className="text-[10px] text-muted-foreground">
            {mode === 'cypher' ? 'Ctrl+Enter to run' : 'Ctrl+Enter or press Enter'}
          </span>
          <Button
            onClick={handleExecute}
            disabled={!workspace.input.trim()}
            size="sm"
            className="h-7 text-xs"
          >
            {workspace.loading ? 'Running...' : mode === 'natural' ? 'Ask' : 'Execute'}
          </Button>
        </div>
      </div>

      {/* Error */}
      <div
        role="alert"
        className={workspace.error ? 'shrink-0 border-b border-border bg-red-500/10 p-3' : 'sr-only'}
      >
        <div className="text-sm text-red-400">{workspace.error ?? ''}</div>
      </div>

      {/* Results */}
      <div className="flex-1 overflow-auto p-3">
        {workspace.results !== null ? (
          <div className="space-y-2">
            {/* Meta info (routing, iterations) */}
            {routedTo && (
              <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                <Badge variant="outline" className="text-[10px]">{routedTo}</Badge>
                {iterations !== undefined && <span>{iterations} iterations</span>}
                {workspace.durationMs != null && <span>{workspace.durationMs}ms</span>}
              </div>
            )}
            {queries.length > 1 && (
              <div className="text-[10px] text-muted-foreground/70">
                Queries: {queries.map((q, i) => (
                  <span key={i}>{i > 0 && ' → '}<span className="text-muted-foreground">{q}</span></span>
                ))}
              </div>
            )}

            {/* Result count + copy */}
            <div className="flex items-center justify-between">
              <div className="text-xs text-muted-foreground">
                {total ?? workspace.results.length} result{(total ?? workspace.results.length) !== 1 ? 's' : ''}
                {workspace.durationMs != null && !routedTo && <span className="ml-2 text-muted-foreground/60">{workspace.durationMs}ms</span>}
              </div>
              <button
                onClick={handleCopy}
                className={`flex items-center gap-1 px-2 py-1 text-xs rounded transition-colors ${
                  copied ? 'text-emerald-400 bg-emerald-500/10' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                {copied ? 'Copied' : 'Copy JSON'}
              </button>
            </div>

            {/* Render results based on mode */}
            {workspace.results.length > 0 ? (
              mode === 'cypher' ? (
                <pre className="text-xs text-foreground/80 font-mono bg-background p-3 rounded border border-border overflow-x-auto max-h-[300px]">
                  {JSON.stringify(workspace.results, null, 2)}
                </pre>
              ) : (
                <div className="space-y-1">
                  {(workspace.results as ResultItem[]).map((r, i) => (
                    <div key={asString(r.id) ?? i} className="flex items-center gap-2 rounded-md border border-border/50 px-3 py-1.5 hover:bg-accent/30 transition-colors">
                      <Badge variant="outline" className="text-[10px] shrink-0">{asString(r.nodeType) ?? r.type}</Badge>
                      {r.source && <Badge variant="outline" className="text-[9px] shrink-0 text-muted-foreground">{r.source}</Badge>}
                      <span className="text-sm font-medium truncate">{r.name}{asString(r.project) ? ` (${asString(r.project)})` : ''}</span>
                      {r.filePath && (
                        <span className="ml-auto text-[10px] text-muted-foreground truncate max-w-[200px]">
                          {(r.filePath as string).replace(/^.*\/packages\//, '').replace(/^.*\/apps\//, '')}
                        </span>
                      )}
                      {r.score != null && (
                        <span className="text-[10px] text-muted-foreground/60 shrink-0">
                          {(r.score as number).toFixed(3)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div className="text-xs text-muted-foreground text-center py-4">
                Query returned no results
              </div>
            )}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground text-center py-6">
            {mode === 'cypher' && 'Enter a Cypher query and press Execute'}
            {mode === 'search' && 'Search for code symbols by name or description'}
            {mode === 'natural' && 'Ask a question in plain English: it will auto-route to the best search strategy'}
          </div>
        )}
      </div>
    </div>
  )
}
