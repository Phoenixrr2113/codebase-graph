# Red Pushpin MCP package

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

Index code into a graph for MCP agents or explore it in the browser dashboard. Node.js 22 or newer is required.

## Agent-first with MCP

Add this configuration to an MCP client to start the server:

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

On a fresh database, the `codebase` status action returns `configured: false` and `setupRequired: true`. Configure an absolute project path, then run a full reindex:

```json
{"action":"configure","projectAction":"set","projects":["/absolute/path/to/project"]}
```

```json
{"action":"reindex","mode":"full","scope":"/absolute/path/to/project"}
```

Configuration saves the project. Reindexing parses structure and finishes embeddings.

## Knowledge

Structured store accepts a code reference with project, path and optional symbol. A relationship can include a reason and start date. Use the version returned by recall as the replaces argument with correction set to true. A correction takes its target’s place. Use details set to true for full proof and IDs, and pass nextOffset as offset to continue a page.

## Dashboard-first in a browser

Start the dashboard directly from this package:

```bash
npx -y -p @agntk/codegraph-mcp@0.2.0 codegraph-dashboard
```

Open the URL printed by the process. A fresh database opens on setup. Confirm storage and embeddings, use Browse to choose a folder, then select Index project. The page shows download and indexing progress before opening the explorer.

## Platform and storage

| Platform | Storage | Prerequisites |
| --- | --- | --- |
| Linux x64 | Embedded FalkorDBLite | Node.js 22 or newer |
| macOS Apple silicon | Embedded FalkorDBLite | Node.js 22 or newer |
| macOS Intel | External FalkorDB | Node.js 22 or newer |
| Windows x64 | External FalkorDB | Node.js 22 or newer |
| Linux arm64 | External FalkorDB | Node.js 22 or newer |

For external FalkorDB, set `CODEGRAPH_DRIVER=falkordb` with `FALKORDB_URL`, or with `FALKORDB_HOST` and `FALKORDB_PORT`.

One database server runs per data directory; a second Red Pushpin process attaches to it.

## Embeddings

| Provider | Model | Dimensions | Configuration |
| --- | --- | --- | --- |
| Local | `nomic-ai/nomic-embed-text-v1.5` | 768 | Default when no provider or provider key is set |
| Voyage | `voyage-code-3` | 1024 | `CODEGRAPH_EMBEDDING_PROVIDER=voyage` and `VOYAGE_API_KEY` |
| OpenRouter | `openai/text-embedding-3-small` | 1536 | `CODEGRAPH_EMBEDDING_PROVIDER=openrouter` and `OPENROUTER_API_KEY` |
| None | No model | 0 | `CODEGRAPH_EMBEDDING_PROVIDER=none` |

The first local run downloads approximately 132 MiB. The measured first-run download was 138,011,417 bytes (131.6 MiB). Progress is visible and the model is cached afterward. If the provider, model, or dimension changes, Red Pushpin requires this remedy: `Run an explicit re-embed migration or a full reindex before using the requested embedding profile.`

## MCP tools

The public tools are `analyze`, `codebase`, `knowledge`, `query`, and `search`.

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

## Project links

- [Source and quickstart](https://github.com/Phoenixrr2113/codebase-graph#choose-how-to-start)
- [Configuration and environment variables](https://github.com/Phoenixrr2113/codebase-graph#configuration)
- [Issue tracker](https://github.com/Phoenixrr2113/codebase-graph/issues)
- [Web app](https://v0-landing-page-build-kappa-virid.vercel.app)

## Package maintainers

Create the complete, validated publishable tarball from the repository root:

```bash
pnpm pack:npm
```

Packing from `packages/npm-package` is intentionally blocked because that source
directory does not contain the staged server and dashboard payload.

The installed-tarball smoke verifies both binaries, all five MCP tools, setup-safe empty storage, Browse, indexing, persistence, shared embedded ownership, and the tarball hash. Registry resolution for the two `npx` entry paths is verified only after publication.

## License

Red Pushpin is licensed under the [MIT License](LICENSE). The embedded database is FalkorDB. It is not included in this package. It installs separately from FalkorDB’s own npm packages under their terms. FalkorDB publishes the database under [SSPL v1](https://github.com/FalkorDB/FalkorDB/blob/master/LICENSE.txt).
