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

Use `project` on entities and `headProject` or `tailProject` on endpoints. Without a project, omitted endpoints mean shared entities. A project on a knowledge action limits writes to that project. Reads also include shared knowledge. Global maintenance and statistics refuse a project. Imports report failures by row. Indexed identities and each component must fit in 4,096 UTF-8 bytes and cannot contain NUL.

## How facts are read

- Each assertion adds one record for a directed pair and relationship type. A request ID or a source and turn identify a retry on that pair. Wording alone never does. Blue, green, blue ends in blue.
- Choose the latest start at or before the requested time. Break ties by later recording time, then greater version ID. An undated assertion starts at recording and keeps its stated date unknown.
- A stored end, withdrawal from that time or forgetting deadline excludes that instant and everything after it. Even an old stored end counts. Earlier values never resume. Only an explicit request to include forgotten facts ignores the forgetting deadline.
- Each source keeps its own proof. Only matching, unexpired records since the last change of wording support the answer. Filter sources within that set. The newest matching assertion supplies the whole answer. Each supporting proof carries its own version and attribution. Verification needs evidence on the same record. Apply limits after resolving the answer.
- To correct a mistake, pass `correction: true` and the timeline `version` in `replaces`. Without a version the target must be unique or have a unique matching stated start. The replacement inherits dates and forgetting policy unless changed. An identical retry has no effect. Clearing an end differs from inheriting it. Correction leaves an existing invalidation time intact. Only history shows the withdrawn record.
- Each correction stands in for its target. Remove all replaced versions before choosing the latest start or assembling proof. If blue began Monday and green moves from Tuesday to Thursday, blue answers through Wednesday. Correcting green again to Sunday places it before blue, so Monday onward is blue. Ends, invalidations and forgetting deadlines still apply.
- MCP accepts a short version or the full ID from `details: true`. If the short ID is ambiguous use the full one. Replaced records have `withdrawn: true` in history. Page results with `offset` set to `nextOffset`. A project common to all returned relationships appears once.
- A merge moves each assertion unchanged in one statement. Original endpoints stay with its proof. If an endpoint disappears before an add, the add fails.

ABOUT accepts a stable ID, file path or unique name. MCP structured store can request a link by code project and path, optionally narrowing to a symbol. Refresh and watcher removal stage both link directions before replacing or removing targets. Restore by key first. A renamed function can also match by file, declaration line and unchanged body. Unresolved targets remain pending.
