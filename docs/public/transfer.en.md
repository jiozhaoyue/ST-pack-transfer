---
title: Transfer & backup
layout: default
lang: en
alt_url: transfer.html
alt_lang: zh-CN
---

# Transfer & backup

Open **Migration & backup** from the view switch at the top of the panel. Select the packages you want to transfer or back up in the package list on the left.

<figure class="shot-figure">
  <img src="assets/shots/desktop-07-transfer-lan.png" alt="Direct LAN transfer interface" width="1440" height="900" loading="lazy">
  <figcaption>LAN transfer: scan a code for a peer-to-peer link</figcaption>
</figure>

<figure class="shot-figure">
  <img src="assets/shots/desktop-08-transfer-cloud.png" alt="Cloud S3-compatible storage backup configuration" width="1440" height="900" loading="lazy">
  <figcaption>Cloud backup: S3-compatible object storage</figcaption>
</figure>

<figure class="shot-figure">
  <img src="assets/shots/desktop-09-transfer-webdav.png" alt="WebDAV backup configuration" width="1440" height="900" loading="lazy">
  <figcaption>WebDAV backup: cloud drives and private NAS</figcaption>
</figure>

<figure class="shot-figure">
  <img src="assets/shots/mobile-06-transfer.png" alt="Mobile migration and backup interface" width="390" height="844" loading="lazy">
  <figcaption>Mobile migration and backup entry</figcaption>
</figure>

## Direct LAN transfer

- **Scan and connect**: if the phone and computer are on the same Wi-Fi/LAN, scanning the QR code establishes a direct peer-to-peer connection. Scanning opens a full-screen viewfinder: the framing box tells you whether the code is aligned, and a successful scan connects automatically.
- **Private and fast**: data travels directly between the two devices without an external server. Browsers cannot actively scan for nearby devices; connection info is exchanged once via QR code or copy-and-paste.
- **Resume support**: large packages are transferred in chunks and resume automatically after network hiccups.
- **Secure-context requirement**: the peer-to-peer link relies on browser WebRTC, available only in a **secure context** (`https` or the machine's loopback address). Opening the tavern via `http://<LAN-IP>` is not a secure context, so the browser rejects the direct connection and the plugin says so honestly. See the next section for the four ways out.
- **Same L2 subnet only (no external STUN)**: the plugin never contacts a public STUN / TURN server, so both devices must sit behind **the same router or the same Wi-Fi**. When a connection fails, the plugin asks you to check two things: whether both devices are on the same network, and whether the router has **AP isolation** enabled — that feature makes devices on the same Wi-Fi invisible to each other. In that case use cloud transfer or a USB drive instead.
- **Integrity-check limit**: the transfer digest is a whole-file SHA-256, but a single file over **512 MB** cannot be digested by the browser; it falls back to a byte-level check and the UI honestly marks "digest not checked".

## How QR scanning works and camera availability

The QR scanner uses two fully offline decoding paths with no external servers:

1. **Live camera viewfinder**: uses native `BarcodeDetector` when supported and automatically falls back to local `jsQR` frame decoding.
2. **Photo / album image fallback**: opens the system camera capture or picks an existing QR image from the album and decodes it locally in memory — **requiring neither a secure context nor a live video stream permission**.

**Key rule**: opening a tavern over **`http://192.168.x.x` (LAN IP)** in a mobile or desktop browser hard-disables `getUserMedia` (live camera) and WebRTC; use **photo / album scanning** or switch to a secure access route. Standalone shells and `https://` deployments are not blocked by browser LAN restrictions:

| Access route | Secure context | Live camera | Photo / album fallback | Notes |
| --- | --- | --- | --- | --- |
| Any `https://` domain | ✅ | ✅ | ✅ | Fully supported |
| Loopback address | ✅ | ✅ | ✅ | Fully supported |
| `http://192.168.x.x` (LAN IP) | ❌ | ❌ (hard-disabled by browser) | ✅ | Use photo / album scan or put HTTPS in front |
| Mobile APK / native WebView shell (custom backend URL) | Shell-dependent | ✅ if camera permission granted | ✅ | Bypasses browser LAN block; falls back to album if ungranted |
| Luker desktop (Tauri local shell) | ✅ | ✅ | ✅ | Local desktop window provides a secure context |
| PureTavern Pages front-end (`https://`) | ✅ | ✅ | ✅ | Fully supported |

## Cloud backup: S3-compatible object storage

Back up packages directly to S3-compatible storage such as Alibaba Cloud OSS, Tencent Cloud COS, Cloudflare R2, or MinIO:

- **Clear configuration**: endpoint, region, bucket, path prefix, and access key / secret key.
- **Reliable transfer**: automatic chunked upload with resume.
- **Encryption**: if a backup password is set, chunks are encrypted locally before upload, so the cloud cannot read the plaintext.
- **Direct connection**: standard S3 request signing; the plugin talks to the object storage endpoint directly by default.

## Cloud and NAS backup: WebDAV

Back up packages to WebDAV drives or private NAS devices such as Synology, QNAP, Jianguoyun, or Alist:

- **Basic configuration**: WebDAV server URL, username, password, and target directory.
- **Large files**: chunked upload, resume, and password encryption.
- **Connection test**: **Test connection** verifies directory access, write, and read permissions and reports each result in the UI.

## One-click backup modes

Two backup strategies are available:

- **Full snapshot**: each backup creates an independent timestamped version; keep the latest N versions.
- **Incremental backup**: only new or changed content is synced, saving cloud space; each version can still be restored independently and completely.

## Credential safety

The cloud configuration page includes a help panel with the minimum permissions required by each service. S3 and WebDAV credentials are stored **only in the current browser's local storage (LocalStorage)** by default and are not written into the tavern configuration. See [Privacy & credentials](privacy.en.md).

## Network proxy

If Git or WebDAV access is slow on a particular network, set a dedicated CORS proxy in **Settings → Network**. Leave it empty to connect directly.

## What to do when it says "this address is not a secure context"

First, the cause: browsers treat only **`https://`** and **loopback** (the address reachable only from the machine itself) as secure
contexts. Opening the tavern through `http://<LAN-IP>:port` (for example `http://192.168.1.20:8000`) is not a
secure context, so the browser **disables** the capabilities that depend on it. The plugin reports that honestly
rather than pretending to fail.

Affected (LAN direct link and camera scanning need them):

- **WebRTC peer-to-peer direct link** (face-to-face transfer)
- **Live camera scanning** (album-image decoding is unaffected)

Unaffected (keep working as usual):

- Package conversion, compression and inspection
- Pull from host and restore back to host
- Cloud S3 / WebDAV backup and restore
- Album-image scanning, extension management and packing

Four ways out, pick one:

1. **Open through a loopback address**: on the machine running the tavern, use `http://<loopback>:port`. That is a secure context by definition; phones and other machines use one of the next three.
2. **Put an HTTPS reverse proxy in front**: issue a certificate with Caddy / Nginx and reverse-proxy the tavern, then always use the `https://` domain. Works for phones too.
3. **Allowlist the origin in the browser**: in Chrome, add `http://<LAN-IP>:port` to `chrome://flags/#unsafely-treat-insecure-origin-as-secure` and enable it; after restarting the browser that origin counts as a secure context (per machine, not portable).
4. **Use a channel that does not need a secure context**: switch to **cloud S3 / WebDAV backup**, or take a screenshot of the QR code and use **album-image scanning**. You can also forward the remote port over SSH to your local loopback and then open it via that loopback address.

<div class="callout callout-tip" markdown="1">
When you hit this message in the UI, use **`?` help** for the exact condition or **Docs** to come back to this
section; **Show log** pins the stage and error code if you want to confirm exactly which step was blocked.
</div>
