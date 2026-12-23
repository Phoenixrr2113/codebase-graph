# @codegraph/graph

Private workspace package for Red Pushpin storage drivers, graph operations, read queries, analysis queries, and knowledge operations.

## Driver selection

`createClient()` accepts an explicit `falkordblite` or `falkordb` driver. Without an explicit driver, configured external connection variables select FalkorDB. Otherwise Red Pushpin selects embedded FalkorDBLite on Linux x64 and Apple silicon macOS when the package is available, then falls back to external FalkorDB.

Embedded platform packages bundle both `valkey-server` and the FalkorDB module binary. Users do not install a separate database server for FalkorDBLite.

External FalkorDB remains available through `FALKORDB_URL` or host and port settings for unsupported embedded platforms and managed services.

## Embedded lifecycle

- One process acquires the data-path lease and owns the embedded server.
- Later processes using the same data path attach through the published Unix socket.
- Closing an attached process does not release the owner's lease or stop the server.
- If the resolved Unix data path exceeds the socket limit or contains whitespace or single or double quotes, the driver uses `~/.codegraph/graphs/<12-hex-digest>`.
- The owner closes the embedded database, persists its final snapshot, and releases the lease.

## Main interfaces

- `GraphClient`: query, read-only query, schema setup, connection close, and dialect access.
- `createOperations()`: graph writes, indexing primitives, vector search, and project cleanup.
- `createQueries()`: graph windows, statistics, context, source relationships, and git-backed analysis.
- `createKnowledgeOperations()`: temporal knowledge entities, relationships, facts, recall, and maintenance.
- `createOwnershipQuery()`: per-file authorship ranking from indexed git history.

## Embedding schema profile

Schema setup persists the embedding provider, model, and dimension. A later request with a different profile is rejected unless an explicit migration path is used. `none` has dimension 0; the default local profile has dimension 768. This guard prevents vectors created for incompatible profiles from sharing one index.

## Configuration inputs

The graph name defaults to `codegraph`. `CODEGRAPH_DB_PATH` selects embedded storage. `FALKORDB_URL`, `FALKORDB_HOST`, and `FALKORDB_PORT` configure an external service. A project `.codegraph/config.json` may also provide driver settings, and relative database paths in that file resolve from the config directory.

## Knowledge and indexing

`ensureIndexes` backfills the shared scope, verifies both unique keys and only then retires the old pair key. FalkorDB 4.16 can crash on empty strings in composite keys. Shared entities therefore store numeric `-1` and return an empty project. Project names are strings.

Use `project` on entities and `headProject` or `tailProject` on endpoints. Omitted endpoints resolve only to shared entities. ABOUT requires a stable ID, file path or unique name. Imports return row outcomes, retain valid vectors and normalize old sources on write. Changes and backfills retain intervals, corrections withdraw the old version from all answers and keep its dates and forgetting policy by default. Reads include the start and exclude invalidation, forgetting and expiry.

Each indexed identity component, including the generated ID, is limited to 4,096 UTF-8 bytes for compatibility with FalkorDB 4.16. A fact without a date keeps a null `valid_at` and takes effect at the separately stored `effective_at`. A bounded replacement ends permanently. The answer stays unknown until another fact starts. When merging an already forgotten alias, preserve the canonical fact outside the alias evidence window. An explicit end never restores an earlier fact.

Read a timeline to inspect withdrawn versions. Pass its `version` as `replaces` to correct a specific assertion. Source and turn evidence is in `citations`. Merged entity proofs retain the original ID and sources. The storage layer checks endpoint revisions inside the atomic write and retries concurrent edits.
