# Red Pushpin MCP package

## Changes since 0.1.0

- Give an entity a `project` to separate identical titles. Omit it for shared knowledge. Supply `headProject` and `tailProject` independently on relationships. Missing or ambiguous endpoints fail. Imports report each row, including invalid vectors, and keep valid fact vectors.
- Searches return stable IDs and projects. IDs cannot identify different keys. Resolution, merges, conflict checks, search and the dashboard distinguish projects. Reads span the graph by default. A project filter includes shared knowledge and provides no access control. Code paths also constrain results reached through ABOUT.
- Source, type, text and time filters combine before the limit. Source errors surface. Stores keep source labels. Reads flatten nested sources and the next write removes duplicates. Resolution respects the selected source.
- Recall follows both directions and keeps the original head and tail. Use `direction` to narrow it. Validity starts inclusively and ends at invalidation, forgetting or expiry. Timelines show activity under the same rule, including incoming facts.
- Repeating a fact adds evidence. Changes, backfills and reactivations preserve history. A closed source replay stays closed. Set `correction: true` to replace a mistaken assertion while keeping its dates.
- Conversation `turns` accept `id`, `text`, optional `speaker` and `time`. Facts and SAID links keep source and turn details. Missing dates stay unknown. Speaker results describe mentions only and imply neither agreement nor ownership.
- Origin distinguishes stated and extracted claims. Both start unverified regardless of confidence. Verification requires explicit evidence. Old trust fields read as unknown.
- ABOUT uses symbol IDs, file paths or a unique name. Merges keep edge metadata in both directions. Full reindex recovers links even after interruption and reports unresolved targets. Removing a project discards its links. Git credits introductions only when the declaration appears in the change.
- Typed recall refreshes relevance. Use `query` for read-only Cypher. The watcher follows known files. Run incremental reindex for new files or commits.

Embedded storage also starts on Apple silicon with macOS 27.

**Saved graphs** automatically adopt the new key during index setup. Existing entities stay shared. Keep a copy before opening an older graph. Previously merged identities, missing facts and lost links require original evidence to reconstruct.
