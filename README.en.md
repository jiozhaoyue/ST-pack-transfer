# ST-pack-transfer

Move, convert, back up and restore data packs between **SillyTavern / Luker / TauriTavern / PureTavern**.

> Restore is graded per host: **bulk restore only on Luker**; **SillyTavern has no bulk endpoint and uses per-category item restore**; TauriTavern / PureTavern expose no browser-reachable write endpoint and rely on the host's native import. See [Restore write-back](https://jiozhaoyue.github.io/ST-pack-transfer/docs/restore.en.html).

Pure front end: inside a tavern it is a feature panel, and it also runs as a standalone web page with no backend of its own.

[Online](https://jiozhaoyue.github.io/ST-pack-transfer/) · [Documentation](https://jiozhaoyue.github.io/ST-pack-transfer/docs/) · [GitHub](https://github.com/jiozhaoyue/ST-pack-transfer/)

## Screenshots

| Desktop workbench | Mobile |
| :---: | :---: |
| ![Desktop workbench: charts, pack list and quota](docs/public/assets/shots/desktop-03-workbench-demo.png) | ![Mobile workbench and drawer](docs/public/assets/shots/mobile-03-workbench-demo.png) |

| Extension manager | Transfer and backup |
| :---: | :---: |
| ![Extension manager: host and in-pack extension lists](docs/public/assets/shots/desktop-05-extension-manager.png) | ![LAN and cloud transfer panel](docs/public/assets/shots/desktop-08-transfer-cloud.png) |

All screenshots come from the tutorial demo mode and contain no real data.

## Core features

- **Four-way conversion**: SillyTavern, Luker, TauriTavern and PureTavern in any direction
- **Private file preservation**: host-specific config is sealed into a sandbox on the target and unpacked on the way back
- **Git policy**: per extension, keep full history or manifest only; chart volume accounts for stripped content
- **Luker engine conversion**: filesystem, PostgreSQL, MySQL and SQLite
- **One-click auto backup**: manual trigger; automatically pulls from the host, converts and uploads to the cloud, then prunes old snapshots to the retention you set
- **Cross-network / LAN P2P transfer**: peer connections (pairing code / QR scan, persistent connection, bidirectional task queues) with a single-shot fallback mode; **public STUN is enabled by default** (Cloudflare / Google, account-free NAT traversal only, zero data relay) for direct cross-network P2P transfers, with in-panel controls to switch back to offline LAN-only mode, configure custom TURN servers, or wire a self-hosted Cloudflare Worker (`tooling/signaling-worker/`) for **6-digit room-code** handshakes
- **Cloud channel**: S3 / WebDAV upload, listing and snapshot restore; credentials persist, nothing lost on reload
- **Tutorial demo mode**: standalone placeholder data, zero real writes; "Skip" exits the demo and restores real data
- **Storage inspector**: usage by category, drill down level by level
- **Pending export area**: every artifact lands in a queue, nothing downloads automatically; save into the workspace with filename-template preview
- **Panel help**: every panel header carries a `?` help entry that opens the usage of the current view
- **Three-route failure guidance**: every failure, block or error message offers `?` help, the docs site and Show log at once, and states the cause plus the next step; the log panel can export a redacted log in one click, and feedback channels (including the community extension thread and the standard Issue flow in settings) are rendered from the built-in knowledge base instead of hardcoded addresses
- **Sanitized share and upload guard**: one-click sanitized share pack (character cards physically removed, chats kept, `settings.json` cleaned via an AST whitelist); before any server upload a content-level local hard guard scans the actual ZIP entries and text — a character card or plaintext credential blocks the upload, with no external marker files
- **Dual-channel upstream tracing**: naturally covers fork derivatives and this repo's changelog, and dynamically traces the original official upstream (jiozhaoyue) through the GitHub API source chain, falling back to the built-in default repo on parse failure — no Git history walking; dual-track issue submission and direct doc links
- **Issue reports**: one-click, sanitized environment reports you can copy to the clipboard or export as local Markdown — with key-level redaction that folds token/secret/password values; no repository URL to fill in, platform and account picked from dropdowns; attached logs are level- and count-selectable with a safe-minimum default and a clear notice of what is collected; over-long content or a URL past the 8000-character guard falls back to copy; preview toggles between raw and rendered views; form fields follow the GitHub issue template; two required checkboxes must be confirmed before submitting; one-click links to issue lists and docs for both this repo and the upstream
- **Restore format validation**: before restoring, each pack's format is checked against the current host; incompatible packs prompt to convert first; split packs are handled as a whole group — one pack or one split group at a time
- **Content-only layout detection (no filename heuristics)**: imported, LAN-received, and cloud-restored packs are identified 100% by internal directory and manifest structure (including custom TT user handles, extensions-only subsets, and single outer wrapper folders) rather than filenames, with automatic self-healing on reload for legacy unrecognized entries

## Features that need the network

Pure conversion, analysis, splitting, manifesting and LAN transfer (peer-to-peer) all work offline, with no network needed.

- **Automatic network access by default**: opening the issue-report panel calls the GitHub API to trace upstream coordinates and fetch issue templates (only when missing locally); failures degrade silently without affecting the main UI.
- **User-triggered only**: checking updates, per-extension auto update (rules required first), cloud commit log, issue submission, tutorial sample list sync, S3 / WebDAV cloud repos and OAuth authorization — each needs a manual action or configured credentials.

The full list with endpoints, triggers and fallback behavior is documented in the local network functions list (local test artifact, not tracked in Git or published to the docs site).

## Installation

### Into a tavern

In the tavern's extension manager, choose install from URL and paste:

```text
https://github.com/jiozhaoyue/ST-pack-transfer.git
```

Or clone into `public/scripts/extensions/third-party/`, reload the page, expand the data pack transfer extension in the extension list and open the panel.

### Single-file web page

Download [ST-pack-transfer-offline.html from GitHub Release](https://github.com/jiozhaoyue/ST-pack-transfer/releases/latest/download/ST-pack-transfer-offline.html) and open it directly. No Node and no local server required. The file is distributed via Release and is not tracked in the repository.

The `index.html` at the repository root is a development skeleton and cannot be opened on its own.

### Local development

```bash
git clone https://github.com/jiozhaoyue/ST-pack-transfer.git
cd ST-pack-transfer
npm install
npm run dev            # dev server, fixed at http://localhost:3040
npm run build          # outputs dist/
npm run build:offline  # outputs the single-file HTML
npm test               # unit tests
```

The local port is configured in one place: `LOCAL_PORT` in `vite.config.js` (default 3040), or the `PORT` environment variable before starting.

## Supported hosts

| Host | Layout code | Notes |
| --- | --- | --- |
| SillyTavern | `st` | The backup endpoint has no per-user selection; the plugin filters |
| Luker | `l` | Selection-capable backup; multiple storage engines |
| TauriTavern | `tt` | Uses the Tauri-side data layout |
| PureTavern | `pt` | Modular record structure |

## Privacy and credentials

The plugin has no server of its own and never sends credentials to third parties.

By default stored only in this browser's localStorage; can be switched to server `settings.json` in Settings.

Credentials are only needed for external services; every other feature works without them.

## Development and quality

```bash
npm test                    # unit tests
npm run verify:rules        # rule verification
npm run verify:release      # verify GitHub release, workflows, offline asset & Pages live HTTP 200
npm run check:css-scope     # CSS scope guard
npm run check:dom-injection # DOM injection guard
npm run check:dom-refs      # bidirectional DOM ref guard
npm run check:i18n          # hardcoded-copy guard
npm run docs:verify         # documentation sync check
npm run docs:build          # build the docs site into dist/docs (same contract as CI)
npm run check:docs-render   # docs render guard (no unparsed Markdown in the body)
```

### Reliability & UI architecture highlights

- **Dual-engine QR & photo fallback**: Native `BarcodeDetector` first with `jsQR` fallback; camera acquisition and playback are timeout-guarded, camera constraints set no hard resolution cap (4K/8K streams are not blocked), after permission the scanner excludes fixed-focus secondary lenses (ultra-wide/macro/depth) by device label and switches back to the main rear camera, low-resolution streams are only upgraded toward 1080p (high-resolution streams are never downscaled), continuous autofocus is enabled when supported, and pure-`jsQR` mode alternates full-frame and center 1:1 crop on a fixed 640×640 canvas for both coverage and sharpness, with all media tracks stopped on close; over `http://192.168.x.x` LAN IPs browsers hard-disable live camera (`getUserMedia`) and WebRTC, so the scanner keeps photo / album offline decoding active, or works with live camera via `https://`, loopback, mobile APK / Tauri native shells, or PureTavern Pages (see [Transfer & backup](docs/public/transfer.en.md)).
- **Split pre-flight & structured failure diagnostics**: Detects missing split parts before conversion when total/index metadata indicates missing volumes; surfaces stage, entry name, reason, and hint directly in the task queue.
- **Decoupled mobile navigation & micro-strip bars**: Primary view switch and secondary transfer subbar use separate slots; queue rows resist flex clipping; bar charts shrink down to a `12px` color-preserving strip instead of vanishing.
- **Shared contracts, one implementation**: every usage bar is modelled by one pure function, `buildUsageBarModel()` (minimum visible width for tiny slices, Top-N folding, ok/warn/danger grading); byte and time formatting live only in `format-model.js` / `logger.js`; whether a tutorial action is rehearsable or requires leaving demo mode is decided by a single declarative `TUTORIAL_GUARD_POLICY` table instead of scattered branches in the views.

Architecture and change guidance: [docs/dev/DEVELOPER-GUIDE.md](docs/dev/DEVELOPER-GUIDE.md).

## Documentation

- [Documentation site](https://jiozhaoyue.github.io/ST-pack-transfer/docs/)
- [Developer guide](docs/dev/DEVELOPER-GUIDE.md)
- [FAQ](docs/public/faq.md)
- [中文 README](README.md)

## License

[AGPL-3.0-or-later](LICENSE)

## Third-party notices

Every third-party source used, ported, or vendored by this repository — **down to
individual files** — is listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md),
together with license terms and the exact porting locations.

Key points:

- The update center's three release rings, state machine, and ahead/behind comparison
  are ported from `public/scripts/update-center.js` (`buildTransitionPill` /
  `getHeaderDescriptor` / `getFooterLinkMeta` / `VALID_RINGS` / `ACTIONABLE_STATUSES`) in
  [Luker](https://github.com/funnycups/Luker)
  (AGPL-3.0-or-later, Copyright (C) 2026 FunnyCups). Landing point:
  `src/core/update-check.js`. Desktop/APK/Docker installers are **not** ported; see
  [Developer guide](docs/dev/DEVELOPER-GUIDE.md) for the full module breakdown.
- **Vendored libraries**: zip.js (BSD-3-Clause), fzstd (MIT), jsQR (Apache-2.0),
  qrcode-generator (MIT), SQLite WASM (MIT), Font Awesome (CC BY 4.0 / MIT / OFL 1.1),
  all under `src/vendor/` with zero runtime CDN.

