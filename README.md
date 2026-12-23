# ![Pin and thread](apps/web/public/icon.svg) Red Pushpin (formerly CodeGraph)

> **Upgrade warning.** Red Pushpin 0.2.0 requires Node.js 22 or newer. It cannot open embedded databases saved by 0.1.0. Stop every process using the database and copy the old database folder. Set `CODEGRAPH_DB_PATH` to a new, empty folder, start 0.2.0 and run a full reindex of your code. Reindexing only restores code. Add saved facts, decisions and documents again from their original sources.

## What's new in 0.2.0

- Keep facts about the same name separate across projects, or share them.
- See who mentioned a topic and which conversation turn supports a fact.
- Correct a fact without losing earlier versions or their sources.
- Find relationships in either direction and see what was true on a given date.
- Link decisions to files or symbols. Reindexing retries links it could not resolve.
- Page through short replies and request the full evidence when you need it.

## Known limits

- Conversation import can report success even if every turn failed. Check the individual turn results.
- Offline knowledge search can return no results without explaining why.
- Some PDFs cannot be read. For scanned pages, extract the text first.

The name changed from CodeGraph to Red Pushpin. Keep your MCP configuration and the existing `codegraph-mcp` and `codegraph-dashboard` commands.

[![CI](https://github.com/Phoenixrr2113/codebase-graph/actions/workflows/ci.yml/badge.svg)](https://github.com/Phoenixrr2113/codebase-graph/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Phoenixrr2113/codebase-graph/actions/workflows/codeql.yml/badge.svg)](https://github.com/Phoenixrr2113/codebase-graph/actions/workflows/codeql.yml)
[![GitHub stars](https://img.shields.io/github/stars/Phoenixrr2113/codebase-graph?style=flat)](https://github.com/Phoenixrr2113/codebase-graph/stargazers)
[![npm version](https://img.shields.io/npm/v/%40agntk%2Fcodegraph-mcp?style=flat)](https://www.npmjs.com/package/@agntk/codegraph-mcp)
[![npm downloads](https://img.shields.io/npm/dw/%40agntk%2Fcodegraph-mcp?style=flat)](https://www.npmjs.com/package/@agntk/codegraph-mcp)
[![MIT license](https://img.shields.io/github/license/Phoenixrr2113/codebase-graph)](LICENSE)

Red Pushpin turns source code and project knowledge into a searchable graph for AI agents and developers. It parses code with tree-sitter, stores structural and temporal relationships in FalkorDB, and exposes five focused tools through the Model Context Protocol (MCP).

## Access the project

- [Landing page](https://v0-landing-page-build-kappa-virid.vercel.app)
- [npm package](https://www.npmjs.com/package/@agntk/codegraph-mcp)
- [Source code](https://github.com/Phoenixrr2113/codebase-graph)
- [Issues](https://github.com/Phoenixrr2113/codebase-graph/issues)
- [Discussions](https://github.com/Phoenixrr2113/codebase-graph/discussions)
- [Contribution guide](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [MIT license](LICENSE)

The public npm package is `@agntk/codegraph-mcp`. Version `0.2.0` provides the `codegraph-mcp` and `codegraph-dashboard` bins.

## What it does

- Searches code by symbol, structure, and meaning.
- Extracts functions, classes, interfaces, variables, types, imports, calls, and other relationships.
- Stores project facts with `valid_at` and `invalid_at` timestamps for point-in-time queries.
- Supports first-class TypeScript, JavaScript, Python, Go, Rust, and Markdown parsing, with generic tree-sitter support for additional languages.
- Runs with embedded FalkorDBLite on Linux x64 and Apple silicon macOS, or an external FalkorDB service on any supported Node.js platform.
- Explores exact graph totals in Files or Symbols view with most-connected-first windows, Previous/Next paging, append-style loading, in-place neighbor expansion, and a Files-view toggle for unresolved external modules.
- Exposes `analyze`, `codebase`, `knowledge`, `query`, and `search` MCP tools.

## Changes since 0.1.0

- Give an entity a `project` to separate identical titles. Omit it for shared knowledge. Supply `headProject` and `tailProject` independently on relationships. Missing or ambiguous endpoints fail. Imports batch distinct keys and report invalid entity or fact vectors by row. Each indexed field, including the generated ID, must fit in 4,096 UTF-8 bytes. Existing IDs stay unchanged. New shared keys with colons use an unambiguous tuple.
- Use `details: true` for stable entity IDs, all supporting sources, proof and metadata. IDs cannot identify different keys. Resolution, merges, conflict checks, search and the dashboard distinguish projects. Reads span the graph by default. A project filter includes shared knowledge and provides no access control. Code paths also constrain results reached through ABOUT.
- Source, type, text and time filters combine before the limit. Source errors surface. Stores keep source labels. Reads flatten nested sources and the next write removes duplicates. Resolution respects the selected source. Project-scoped resolution leaves shared entities alone. Graph detail and neighbors preserve parallel edges and their direction.
- Recall follows both directions. With a named subject, the other endpoint appears as `head` or `tail`. Use `direction` to narrow it. Validity starts inclusively and ends at invalidation, forgetting or expiry. Timelines show activity under the same rule, including incoming facts.
- Each source keeps its own version, dates, reason, confidence and evidence. A source filter selects the matching version for correction. Use a unique `requestId` or source and turn for retries. For corrections, pass `correction: true` and the returned `version` in `replaces`. Only the final replacement competes by start time. Moving green from Tuesday to Thursday leaves Monday’s blue in effect until Thursday. Explicit ends and forgetting deadlines still leave gaps.
- Knowledge replies use compact JSON. Reads default to 20 rows. Repeat with `offset` set to `nextOffset` for the remaining rows or links. Source and proof previews cover up to two per result. Use `details: true` for all of them. Speaker evidence comes from the mention.
- On structured store, pass `code: {project: "app", path: "src/limits.ts", symbol: "cap"}` to link the entity or relationship head. Omit the symbol for a file. The code project defaults to the entity or head project, then to the sole active project. Otherwise only the link is refused. Typed recall reports the pending count. Missing or ambiguous references stay pending for a later index. Relationships accept `reason` and `validAt` alongside `fact` and `source`.
- Scoped writes respect the project. Maintenance is global and rejects filters before any change. Statistics reject filters. Unsupported argument names are reported. Text search remains available offline.
- Conversation `turns` accept `id`, `text`, optional `speaker` and `time`. Facts and SAID links keep source and turn details. Missing dates stay unknown in `validAt`. In detailed results `effectiveAt` uses recording time for undated facts. Replaying a turn is safe. Source filters return matching evidence. Speaker results describe Person mentions only and imply neither agreement nor ownership.
- Origin distinguishes stated and extracted claims. Both start unverified regardless of confidence. Verification requires explicit evidence. Old trust fields read as unknown.
- ABOUT uses symbol IDs, file paths or a unique name. Merges preserve sources, turns and separate proofs. Single-file, incremental and full refresh preserve links in both directions, report missing targets and retry until they return. Watcher deletes stage links for recovery. Deactivation keeps the graph. Deleting the indexed project discards its links. Git credits introductions only when the declaration appears in the change. Failed Git writes retry from the last successful commit. Unreadable folders and files over 512 KiB stop refresh before replacement. A full refresh updates files in place. Failed file and Git writes return errors. Reindex reports connection failures. Rust method lookup requires a known receiver and a unique matching declaration. Caller lists may be incomplete.
- Filtered typed recall refreshes only matching identities. Vector lookup without an index returns an empty list. Use `query` for read-only Cypher. The watcher follows known files. Run incremental reindex for new files or commits.

Embedded storage also starts on Apple silicon with macOS 27.

**Compatible graphs** adopt the new key during index setup. This requires a readable database. The old embedded 0.1.0 snapshot requires a fresh index. Existing entities stay shared. Keep a copy before opening an older graph. Previously merged identities, missing facts and lost links require original evidence to reconstruct.

## Choose how to start

Red Pushpin requires Node.js 22 or newer. The npm commands below install the public `@agntk/codegraph-mcp` package from the registry.

### Agent-first with MCP

Add this server configuration to an MCP client:

```json
{
  "mcpServers": {
    "codegraph": {
      "command": "npx",
      "args": ["-y", "@agntk/codegraph-mcp@0.2.0"]
    }
  }
}
```

In the first conversation, ask the agent to check Red Pushpin status:

```json
{"method":"tools/call","params":{"name":"codebase","arguments":{"action":"status"}}}
```

On a fresh install, `codebase` status returns `configured: false` and `setupRequired: true`. An empty database is a valid first run. Configure one absolute project path, then start a full index:

```json
{"method":"tools/call","params":{"name":"codebase","arguments":{"action":"configure","projectAction":"set","projects":["/absolute/path/to/project"]}}}
```

```json
{"method":"tools/call","params":{"name":"codebase","arguments":{"action":"reindex","mode":"full","scope":"/absolute/path/to/project"}}}
```

Configuration saves the project but does not index it. The full reindex parses structure first and then finishes embeddings. With the local provider, `codebase` status includes model load and indexing state while work is running.

### Dashboard-first in a browser

Start the dashboard directly from the package:

```bash
npx -y -p @agntk/codegraph-mcp@0.2.0 codegraph-dashboard
```

Open the URL printed by the process. A fresh database opens on the setup flow. Confirm storage and embeddings, choose Browse to select a folder, then select Index project. The page shows model download and indexing progress, finishes remaining embeddings automatically, and reports file, symbol, edge, and embedding counts before opening the graph explorer.

The dashboard and MCP server are separate entry points. They can run at the same time against the same data path.

## Platform and storage

| Platform | Default driver | Prerequisites | Configuration |
| --- | --- | --- | --- |
| Linux x64 | Embedded FalkorDBLite | Node.js 22 or newer | No database configuration when the embedded package is available |
| macOS Apple silicon | Embedded FalkorDBLite | Node.js 22 or newer | No database configuration when the embedded package is available |
| macOS Intel | External FalkorDB | Node.js 22 or newer | Set the external variables below |
| Windows x64 | External FalkorDB | Node.js 22 or newer | Set the external variables below |
| Linux arm64 and other platforms | External FalkorDB | Node.js 22 or newer | Set the external variables below |

An explicit `CODEGRAPH_DRIVER` always wins. Without it, a configured `FALKORDB_URL` or `FALKORDB_HOST` selects external FalkorDB. Otherwise Red Pushpin selects embedded FalkorDBLite on Linux x64 and Apple silicon macOS, and falls back to external FalkorDB if the embedded package cannot load. All other platforms default to external FalkorDB.

`CODEGRAPH_DATA_DIR` defaults to `~/.codegraph`; the MCP project configuration is stored at `~/.codegraph/mcp-context.json`. Embedded database storage separately defaults to `<current working directory>/.codegraph/falkordb`. If the resolved path is too long for a Unix socket or contains whitespace or single or double quotes, Red Pushpin uses `~/.codegraph/graphs/<12-hex-digest>` instead. If the home path also contains whitespace or quotes, set `CODEGRAPH_DB_PATH` to a short absolute path without those characters. Set `CODEGRAPH_DATA_DIR` to a writable directory for MCP configuration, and set `CODEGRAPH_DB_PATH` to a writable directory for embedded database files.

For external FalkorDB, set either a URL:

```text
CODEGRAPH_DRIVER=falkordb
FALKORDB_URL=host:6379
```

Or set a host and port:

```text
CODEGRAPH_DRIVER=falkordb
FALKORDB_HOST=host
FALKORDB_PORT=6379
```

One database server runs per data directory; a second Red Pushpin process attaches to it.

## Embeddings and privacy

| Provider | Model and dimensions | Configuration | First run |
| --- | --- | --- | --- |
| Local | `nomic-ai/nomic-embed-text-v1.5`, 768 | No key and no provider override | Default no-key path. Downloads approximately 132 MiB, measured as 138,011,417 bytes (131.6 MiB), shows progress, then caches the model locally. |
| Voyage | `voyage-code-3`, 1024 | `CODEGRAPH_EMBEDDING_PROVIDER=voyage` and `VOYAGE_API_KEY` | Sends embedding inputs to Voyage. |
| OpenRouter | `openai/text-embedding-3-small`, 1536 | `CODEGRAPH_EMBEDDING_PROVIDER=openrouter` and `OPENROUTER_API_KEY` | Sends embedding inputs to OpenRouter. |
| None | No model, 0 | `CODEGRAPH_EMBEDDING_PROVIDER=none` | Explicit structural-only mode. Semantic similarity search is unavailable. |

If no provider is set, a configured Voyage key selects Voyage, a configured OpenRouter key selects OpenRouter, and no key selects local. Set `CODEGRAPH_EMBEDDING_PROVIDER` explicitly when you need to pin the choice.

Provider, model, and dimension are stored with the graph. If any of them changes, Red Pushpin blocks graph mutation with this remedy: `Run an explicit re-embed migration or a full reindex before using the requested embedding profile.`

## MCP tools

| Tool | Purpose |
| --- | --- |
| `analyze` | Inspect impact, call hierarchy, cycles, dead-code candidates, hotspots, change coupling, and ownership inferred from indexed git history |
| `search` | Find code and project knowledge by name, structure, or meaning |
| `knowledge` | Store and recall entities, relationships, facts, and documents |
| `codebase` | Configure projects, index code, inspect status, and read source |
| `query` | Run read-only Cypher queries against the graph |

Set `CODEGRAPH_RAW_TOOLS=true` to expose lower-level handlers alongside the five grouped tools.

## Configuration

| Variable | Purpose |
| --- | --- |
| `CODEGRAPH_DRIVER` | `falkordblite` for embedded storage or `falkordb` for an external service; defaults by platform as described above |
| `CODEGRAPH_DATA_DIR` | MCP configuration directory, default `~/.codegraph`; must be writable by the Red Pushpin process |
| `CODEGRAPH_DB_PATH` | Embedded FalkorDBLite data path, default `<current working directory>/.codegraph/falkordb`; must be writable by the Red Pushpin process |
| `FALKORDB_URL` | External FalkorDB host and port |
| `FALKORDB_HOST` | External FalkorDB host, default `localhost` |
| `FALKORDB_PORT` | External FalkorDB port, default `6379` |
| `FALKORDB_GRAPH` | Graph name, default `codegraph` |
| `CODEGRAPH_EMBEDDING_PROVIDER` | `local`, `voyage`, `openrouter`, or `none`; when unset, resolves Voyage key, then OpenRouter key, then local |
| `VOYAGE_API_KEY` | Voyage embeddings and optional reranking |
| `OPENROUTER_API_KEY` | OpenRouter embeddings or LLM features |
| `CEREBRAS_API_KEY` | Optional LLM-backed knowledge extraction |
| `API_PORT` | Dashboard and REST API port, default `3001`; use the printed URL |
| `CODEGRAPH_BROWSE_ROOTS` | Additional absolute dashboard Browse roots, separated by commas |
| `CODEGRAPH_RAW_TOOLS` | Set to the literal value `true` to expose raw handlers alongside the five grouped MCP tools |

Never commit provider keys. Put secrets in the MCP client's protected environment configuration or a local ignored `.env` file.

## Release verification

The canonical package command is:

```bash
pnpm pack:npm
```

It builds and validates one publishable tarball under `tmp/release`. The complete release gate is:

```bash
pnpm release:check
```

The basic installed-tarball smoke proves the package installs in a clean consumer, both binaries start, all five MCP tools are present, a fresh database is setup-safe, Browse and indexing work, data survives restarts, the dashboard and MCP process share one embedded server, and the exact tarball hash is reported. The release CI runs that installed artifact with embedded storage on Linux x64 and Apple silicon, and checks external FalkorDB guidance on Windows x64. An opt-in local-provider lane proves cold model download progress and a usable 768-dimension vector index.

A clean-consumer local tarball proof verifies that bare `npx -y @agntk/codegraph-mcp` selects the `codegraph-mcp` bin and that `npx -y -p @agntk/codegraph-mcp codegraph-dashboard` selects the dashboard bin. Both forms also resolve and boot from the public npm registry.

## Development

```bash
pnpm install --frozen-lockfile
pnpm audit:prod
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm docker:db
pnpm test:integration
pnpm test:scripts
pnpm build:mcpb
pnpm release:check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the pull request workflow and required evidence.
FalkorDBLite's Linux x64 and Apple silicon macOS binaries are installed with the workspace dependencies.

## Packages

| Package | Responsibility |
| --- | --- |
| [`@codegraph/core`](packages/core/) | Indexing, search pipelines, services, and git synchronization |
| [`@codegraph/graph`](packages/graph/) | FalkorDB and FalkorDBLite drivers, graph queries, and knowledge operations |
| [`@codegraph/plugin-nlp`](packages/plugin-nlp/) | Embeddings, reranking, entity resolution, and document ingestion |
| [`@codegraph/mcp-server`](packages/mcp-server/) | MCP transport and the five public tool groups |
| [`@codegraph/cli`](packages/cli/) | Source-checkout command-line tools |
| [`@agntk/codegraph-mcp`](packages/npm-package/) | Public npm distribution staging and entry point |
| [`@codegraph/mcpb`](packages/mcpb/) | Platform-local MCPB desktop extension build |
| [`@codegraph/api`](packages/api/) | REST API consumed by the dashboard |
| [`@codegraph/dashboard`](packages/dashboard/) | Static dashboard UI served by the API |

The marketing site lives in [`apps/web`](apps/web/), and the reproducible search benchmark lives in [`benchmarks/cgbench-v1`](benchmarks/cgbench-v1/).

## License

Red Pushpin is licensed under the [MIT License](LICENSE). The embedded database is FalkorDB. It is not included in this package. It installs separately from FalkorDB’s own npm packages under their terms. FalkorDB publishes the database under [SSPL v1](https://github.com/FalkorDB/FalkorDB/blob/master/LICENSE.txt).
