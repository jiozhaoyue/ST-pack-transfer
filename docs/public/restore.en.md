---
title: Restore write-back
layout: default
alt_url: restore.html
alt_lang: zh-CN
lang: en
---

# Restore write-back

Write a converted data pack back into the current tavern. The entry lives in the export area of the workbench, under "Upload / restore".

<div class="callout callout-note" markdown="1">
**Current state**

Only **Luker** can restore a whole package. **SillyTavern has no bulk endpoint, but it does support per-category item restore**. TauriTavern and PureTavern expose no browser-reachable write endpoint, so they rely on the host's native import.
</div>

## Two restore modes (clearing up a common misconception)

Short version: restore has **no "incremental / full" pair**. What the docs call two restore modes are really two **write strategies** — merge and overwrite. Both write the whole package across every category; the only difference is whether the target directory is rebuilt first.

| Mode | Write behaviour | When to use |
| --- | --- | --- |
| **Merge** | Update files with the same name, keep everything else in the tavern | Daily sync, or updating some characters and chats |
| **Overwrite** | Rebuild the directory, then write (needs a second confirmation) | **Not reachable from the UI**: the main path is fixed to merge; overwrite exists only at the endpoint layer |

## Restore capability across the four hosts (single source of truth)

Restore must be read in three states, never as a plain supported / unsupported flag. The table below is rendered from the plugin's built-in knowledge base, the same data the in-plugin `?` help uses:

{% include capability-matrix.html scope="restore" lang="en" %}

{% include kb-block.html id="chart.hosts" lang="en" showPoints="true" %}

### SillyTavern: no bulk endpoint, but item restore works

This is the most misread case. SillyTavern has **no** endpoint that unpacks a zip into place for you, so bulk restore is impossible there. But it **does** ship per-category write endpoints covering ten data kinds, callable with normal user permissions, and the plugin uses them for item restore:

- Restorable: characters, chats, groups, world info, presets, themes, quick replies, backgrounds, user avatars, settings.
- Not restored with the package: attachments (`assets/`, `user/files/`), global extensions, thumbnails, vector indexes, `backups/`.
- Settings is a **whole-file overwrite** endpoint, so the plugin reads your current settings, deep-merges, then writes back — it will **not** wipe your existing settings.

Item restore reports success / skipped / failed per category; it never reduces everything to a single "done".

### TauriTavern and PureTavern: native import only

- **TauriTavern** is a desktop WebView2 project with no browser-callable HTTP write endpoint; restore goes through the host's native data migration.
- **PureTavern** keeps its native archive as an internal module model, `/api/*` is only an in-page patched route, and there is no server-side write endpoint; restore goes through the data management panel.

## Restore mechanics, from the user's side

What actually happens during a restore, without implementation details.

### 1. Entry and platform routing

<figure class="diagram">
  <img src="assets/diagrams/restore-flow.svg" alt="Restore write-back flow: after the pre-write gates, packages route by host capability into Luker bulk restore, SillyTavern item restore, or native import for TauriTavern and PureTavern" loading="lazy">
  <figcaption>Figure 1: the full path of one restore. Gates come before writing; capability routing decides the destination.</figcaption>
</figure>

After you press "Upload / restore" in the export area, the plugin first confirms it is running inside a host plugin (standalone web cannot restore), then routes by platform:

- **Luker**: uses the bulk restore endpoint.
- **SillyTavern**: uses item restore, calling native write endpoints category by category.
- **TauriTavern / PureTavern**: the entry is disabled and points you to the host's native import.

> The main path always uses the merge strategy. Overwrite is invisible in the UI because it exists only at the endpoint layer and is never exposed as a button.

### 2. Three gates before anything is written

Before writing, the plugin runs three checks in order. Failing any one rejects the **whole batch** with a reason — it never silently drops a single package:

1. **Host capability gate**: whether the current host has the matching restore capability. This also runs in the controller, so bypassing the button and calling restore directly still cannot write.
2. **Layout compatibility gate**: the package layout must belong to the same family as the current host. SillyTavern and Luker are in the flat family; TauriTavern and PureTavern are in the prefixed family. Cross-family or unrecognised layouts get a prompt to convert first.
3. **Single-package gate**: one package, or one split group sharing a `splitId`, per restore. Selecting several unrelated packages is rejected.

### 3. How split groups are handled

A split group is one package boxed into several zips by size. On restore the UI automatically submits every part of the group, and the controller writes them one by one:

- If one part fails, the report marks it and continues with the remaining parts;
- All parts together form the data of one package, so **any failed part leaves that package incomplete** — there is no such thing as an independently restorable unit here.

### 4. Write scope: why checked categories do not change restore

Category selection acts at **package generation time**, not at restore time:

- When the package is generated, unchecked categories never enter it (entries are filtered per category);
- At restore time the host is **insensitive** to the category flags in the request; what decides the restored content is the entries inside the package;
- So "restore writes the whole package" and "selection affects restored content" are consistent: the package has already been trimmed.

### 5. Incremental patch restore & unified frontend merge pipeline (all hosts)

{% include kb-block.html id="transfer.restoreMode" lang="en" showPoints="true" %}

An incremental patch (`.delta.zip`) comes from the "restore mode → incremental" option and carries a change list. **All hosts (Luker / ST / TT / PT) share one pure-frontend composable `PULL → MERGE → PUSH` pipeline** — no separate Luker-only merge path:

- **Automatic detection & unified frontend merge**: the plugin reads the delta manifest, merges the same-target base archive with the patch/overlay purely in the browser (stripping `_delta_manifest.json`, applying deletions, deep-merging `settings.json`) into a complete target ZIP; if no base exists, it warns and falls back without faking an empty merge;
- **Luker**: pushes the merged full ZIP directly to the bulk restore endpoint;
- **SillyTavern**: after merging, you can **pause and export the merged full ZIP** (stop ST and extract to `data/default-user/` for offline hosts or full mirrors with extension files/attachments), or resume one-click pure-frontend **per-category item restore** (resumable via checkpoint; drops extension files, `assets/`, `user/files/`, etc., so always choose **Extension Manifest** for packages intended for ST);
- **TauriTavern / PureTavern**: no browser-reachable write endpoint; run frontend `Pull + Merge` to produce a merged full ZIP in the export zone, then import via TT native migration or the PT Data Management panel.

## Write safety checks

Before writing, the plugin verifies the safety state:

- A usable backup file exists;
- The backup's freshness and the target environment's stability;
- The current operation has legitimate write permission.

If the environment changed or no valid backup exists, the plugin pauses and prompts instead of overwriting your history.

## Switching storage engines

When you restore across database and plain-file formats, the plugin cleans up database dump intermediates before writing so primary keys do not collide. Engine-only dump packages are skipped entirely and noted in the report.

## Batch restore and fault tolerance

> Consistent with the single-package gate: one package, or one split group sharing a `splitId`, per restore. So "per-package isolation" only applies **inside a split group**.

- **Result report**: when everything finishes, a report lists what succeeded and what was skipped;
- **Progress is display-only**: the progress record is written but never read back, so a dropped connection or a page refresh does **not** resume a restore — start it again;
- **No silent failures**: a failed part or a failed category is always named in the report.

## Automatic chunking for large packages

On hosts that support chunked restore (**Luker only**), the plugin splits very large packages into fixed-size chunks before uploading, working around common single-request size limits.

> SillyTavern has no chunked restore endpoint and no longer attempts chunking; TauriTavern and PureTavern never enter the chunked branch. When the chunked endpoint is unavailable the plugin falls back to a whole-package upload.

## After restore

- On success, the notice bar offers a "Refresh page" button; refresh to see the restored content;
- If the package carries an extension list, the plugin walks you through installing those extensions;
- See [Extension manager and packaging](extensions.en.md) for details.
