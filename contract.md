# Red Pushpin

Red Pushpin helps developers trace code, changes and project knowledge. The website and guides use the public name. Preserve the existing package, commands, MCP tools, configuration and storage paths when changing the site or its dependencies. Keep local indexing and the dashboard usable without a hosted account.

## Embedded storage

Node.js 22 or newer runs the FalkorDB client. Pin the same exact client version in the graph package and the published optional dependencies so FalkorDBLite and the bundled external driver both return string metadata. FalkorDBLite supplies Valkey and the graph module on Apple silicon macOS and Linux x64. Keep one server per data path and preserve relocation for paths the server cannot use. Warn users about incompatible snapshots in both READMEs. Never replace an old snapshot automatically.

For external storage, setup waits for the connection attempt, reports the reason when it fails and checks again on a later request.

## Project indexing

Within one process, run one project index at a time for each resolved root path. A full reindex requested during configuration waits for the background run and returns its own result. Reject unreadable or oversized input before replacement. Refresh in place, report failed writes and stage watcher removals. Require a known Rust receiver and collect callers by declaration. Explain incomplete caller coverage.

## Maintenance

Changes go through review and the checks in [CI](.github/workflows/ci.yml). Keep dependency upgrades compatible with the [published manifest](packages/npm-package/lib/package-metadata.mjs). Check both the workspace and a fresh npm consumer because workspace overrides do not reach installed packages. Exercise the packed server and dashboard before merging distribution changes. Include the failed step’s reply in smoke diagnostics and redact credentials.

The npm bundle includes Cheerio. Keep the [domutils compatibility patch](patches/domutils@4.1.2.patch) while cheerio-select and css-select rely on its `isTag` export. Check HTML extraction from the packed bundle when changing this dependency.

CI runs on pushes and pull requests as configured in the workflows. This repository has no unattended business jobs. A product change does not authorize publication of a package, a change to user data or an external service commitment. The maintainer decides releases and changes to compatibility guarantees.

The [release workflow](.github/workflows/release.yml) waits up to about 15 minutes for npm to list a version. On a publish job rerun, skip publication only if the exact version matches the verified artifact. Stop on a mismatch, repeat registry verification and checksum generation on success, and preserve an existing GitHub release.

## Knowledge integrity

Keep shared knowledge available across projects. Project filters narrow reads and provide no access control. Preserve IDs, assertion history, turn evidence and verification separately from confidence. Commit entity proof and vector together. Refuse ambiguous writes and report per-row failures. Return one assertion’s version and attribution together and identify each supporting proof. Retry conflicting forget and correction writes once. Rebuild code links by stable identity and report unresolved targets. Attribute Git introductions only from declaration evidence. Test on disposable storage, including old keys, concurrent facts and interrupted rebuilds.

Append assertions atomically and resolve answers on read under the [fact rules](packages/graph/README.md#how-facts-are-read). Preserve every assertion through alias merges. Apply all filters together or refuse before acting. Limit writes to the selected project. Preserve both directions of code links across single-file and project refresh. Skip link work when unchanged. Report failed connections. Checkpoint Git only after successful writes.

Remove replaced versions before selecting by start time. Keep stated ends, invalidations and deadlines. Attribute speaker evidence only to the mention. Refuse unsupported maintenance inputs before mutation. Keep MCP knowledge replies compact with short correction IDs, counted continuations and full details on request. Keep decisions when code scope is ambiguous. Default links to the head or sole active project. Count pending requests and retain them for retry.
