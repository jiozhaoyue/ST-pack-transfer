# Changelog

This changelog covers every ST-pack-transfer release from v0.5.0 to the current development build.

## Unreleased

### What's New Modal
- Added a Luker-style post-update "What's New" modal supporting multi-version release aggregation, dev build revision pills (`oldSha → newSha`), safe structured Markdown rendering, GitHub commit compare links, and acknowledgment on dismiss.
- Added bilingual structured changelogs (`docs/CHANGELOG.md` and `docs/CHANGELOG.en.md`) synced automatically for both bundled builds and direct host installs.

### Host Compatibility
- Modeled PureLuker (PL) as an overlay badge on top of the base Luker / SillyTavern host and fixed host verification downgrading PL to ST.
- Treated PureLuker as Luker-equivalent across restore compatibility and entry-point branches.

### LAN Transfer & UI
- Improved LAN peer-to-peer transfer throughput with throttled UI repaints, event-driven backpressure (`bufferedAmountLowThreshold`), and 4 MiB read-ahead chunk streaming.
- Refined action bar copy and feedback with a swap icon for LAN transfer, toast feedback, and automatic scroll focus to the send control.

### Security & Quality
- Hardened offline bundle `<script>` stripping, issue report Markdown table escaping, and settings link protocol validation (`http/https` only).

## v1.0.2 (2026-12-15)

### Package Detection & TauriTavern Compatibility
- Removed all filename-based host layout heuristics; package detection now relies 100% on internal archive structure and manifest metadata.
- Fixed multiple breakpoints causing TauriTavern (TT) imports and cloud restores to be saved as unknown packages, with automatic startup self-healing for existing `unknown` records.
- Aligned TT detection and conversion for Windows backslashes, `./` prefixes, custom `data/<handle>/` user roots, subset packs, and single-folder wrappers.

### Auto-Update & Export
- Fixed `startAutoUpdateScheduler` commit SHA extraction, `remoteManifest` conditional caching, and `applyUpdate(ctx)` argument unpacking.
- Added missing `target` metadata to incremental packs and preserved real layout codes in private container exports.

## v1.0.1 (2026-12-09)

### QR Scanner & Extension Manager
- Fixed mobile QR camera crashes with explicit stream constraints, a reused 640px canvas, and ~12fps scan throttling.
- Restored single-line ellipsis truncation for extension rows and repository URLs on desktop.

### Update Center
- Configured CI builds to fetch full Git history (`fetch-depth: 0`) and fixed shallow-clone artifacts reporting false behind-commit counts.

## v1.0.0 (2026-12-08)

### Architecture & Reliability
- Consolidated timeout racing, usage bar palettes, PEM redaction, and extension install report exports into single sources of truth.
- Wired LAN receive guards and session registry into production paths so mismatched byte counts never finalize.
- Fixed weak ETag resume re-uploads, same-second cloud snapshot collisions, and AWS SigV4 credential redaction.
- Fixed tutorial overlay `Esc` dismissal and completed 39 missing bilingual i18n keys.

## v0.7.0 (2026-11-22)

### Host Push & Split Archives
- Enforced strict layout compatibility checks on host push with single selection and atomic split-group handling.
- Added `target` field to split manifests and moved restore capability guards down to the controller layer.

## v0.6.0 (2026-11-18)

### Performance & Security
- Switched split thresholds to measured output bytes with a lazy-descriptor pipeline, cutting peak memory on GB-scale packs.
- Fixed queue resume losing checkpoints and same-second cloud snapshot overwrites.
- Upgraded LAN receive to batched writes with credit-based flow control and hardened escaping for user-controlled strings.

## v0.5.3 (2026-11-17)

### Extensions & Workbench
- Enabled dual selection for full and manifest extension modes and migrated LAN QR rendering to a bundled ESM encoder.
- Added automatic release-note popups, full commit history viewer, and queue pause/resume/reorder controls.

## v0.5.2 (2026-11-17)

### Extensions & Docs
- Added per-extension full/manifest dual mode, in-archive `.git` commit parsing, and custom docs site templates.

## v0.5.1 (2026-11-16)

### Release Patch
- Patched versioning and release pipeline metadata.

## v0.5.0 (2026-11-16)

### Initial Release
- Initial public release with `/docs` site entry, interactive tutorial links, and CI documentation guards.
