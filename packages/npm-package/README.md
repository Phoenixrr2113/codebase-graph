# Red Pushpin MCP package

## Changes since 0.1.0

- Give an entity a `project` to separate identical titles. Omit it for shared knowledge. Supply `headProject` and `tailProject` independently on relationships. Missing or ambiguous endpoints fail. Imports batch distinct keys and report invalid entity or fact vectors by row. Each indexed field, including the generated ID, must fit in 4,096 UTF-8 bytes. Existing IDs stay unchanged. New shared keys with colons use an unambiguous tuple.
- Searches return stable IDs and projects. IDs cannot identify different keys. Resolution, merges, conflict checks, search and the dashboard distinguish projects. Reads span the graph by default. A project filter includes shared knowledge and provides no access control. Code paths also constrain results reached through ABOUT.
- Source, type, text and time filters combine before the limit. Source errors surface. Stores keep source labels. Reads flatten nested sources and the next write removes duplicates. Resolution respects the selected source. Project-scoped resolution leaves shared entities alone. Graph detail and neighbors preserve parallel edges and their direction.
- Recall follows both directions and keeps the original head and tail. Use `direction` to narrow it. Validity starts inclusively and ends at invalidation, forgetting or expiry. Timelines show activity under the same rule, including incoming facts.
- Each assertion keeps its own dates and evidence. Use a unique `requestId` or source and turn for retries. Use `correction: true` with the timeline version in `replaces` to correct a specific record. Read `proofs` for the supporting sources.
- Scoped writes respect the project. Global maintenance and statistics reject a project filter. Unsupported filter combinations fail explicitly. Text search remains available offline.
- Conversation `turns` accept `id`, `text`, optional `speaker` and `time`. Facts and SAID links keep source and turn details. Missing dates stay unknown in `validAt`. The separate `effectiveAt` uses recording time. Replaying a turn is safe. Source filters return matching evidence. Speaker results describe Person mentions only and imply neither agreement nor ownership.
- Origin distinguishes stated and extracted claims. Both start unverified regardless of confidence. Verification requires explicit evidence. Old trust fields read as unknown.
- ABOUT uses symbol IDs, file paths or a unique name. Merges preserve sources, turns and separate proofs. Single-file, incremental and full refresh preserve links in both directions, report missing targets and retry until they return. Removing a project discards its links. Git credits introductions only when the declaration appears in the change. Failed Git writes retry from the last successful commit. Reindex reports connection failures.
- Filtered typed recall refreshes only matching identities. Vector lookup without an index returns an empty list. Use `query` for read-only Cypher. The watcher follows known files. Run incremental reindex for new files or commits.

Embedded storage also starts on Apple silicon with macOS 27.

**Compatible graphs** adopt the new key during index setup. This requires a readable database. The old embedded 0.1.0 snapshot requires a fresh index. Existing entities stay shared. Keep a copy before opening an older graph. Previously merged identities, missing facts and lost links require original evidence to reconstruct.
