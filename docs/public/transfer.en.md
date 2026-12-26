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
- **Cross-network & LAN direct P2P (visible & editable STUN / optional custom TURN & 6-digit room code)**: two account-free public STUN servers (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`, NAT traversal only, zero payload relay) are prefilled and **visibly displayed right on the collapsed Cross-Network P2P Settings bar**. Expand the bar to: (1) edit, add, or remove STUN URLs, or click **Clear STUN (LAN only)** for strict offline LAN-only mode (**zero hidden hardcoded fallback**); (2) add a custom TURN server for strict symmetric NAT; or (3) set a self-hosted Cloudflare Worker signaling URL (`tooling/signaling-worker/`) to automatically exchange **6-digit room codes** (**enabling default public STUN alone does NOT generate 6-digit room codes** — without a signaling URL, peers still exchange the pairing code or QR code once). If `LAN_NO_RTC` (`secure=1 rtc=0`) occurs on HTTPS or loopback, check whether a browser privacy extension (such as `WebRTC Control`) is blocking WebRTC.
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
| Luker desktop (Tauri local shell, Windows / macOS) | ✅ | ✅ | ✅ | System WebView2 / WKWebView provides WebRTC; fully supported |
| Luker desktop (Tauri Linux / WebKitGTK engine) | ✅ | Engine-dependent | ✅ | WebKitGTK does not expose `RTCPeerConnection` to pages, so LAN direct reports "this browser does not support direct connection"; open the same HTTPS address in Chrome / Edge / Firefox, or use cloud / album scanning |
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

## LAN transfer environment matrix (self-signed HTTPS, remote tunnels and virtual LANs)

### Two-step check: secure context first, then WebRTC

1. **Secure context** `window.isSecureContext`: browsers trust only **HTTPS** (including pages reached after clicking "Advanced → Proceed" on a self-signed certificate warning) and the **loopback address**. `http://<LAN-IP>:<port>` is not trusted.
2. **WebRTC available**: `typeof RTCPeerConnection === 'function'` and the constructor succeeds. In a non-secure context Chromium hides the interface per `[SecureContext]`, so the plugin checks the secure context first and reports "this address is not a secure context" (`LAN_INSECURE_CONTEXT`); only when the context is secure but the API is still missing or throws does it report "this browser does not support direct connection" (`LAN_NO_RTC`).

### Scenario matrix

| Scenario | Example | Secure context | P2P direct | How to get full support / notes |
| --- | --- | --- | --- | --- |
| Local loopback HTTP | `http://<loopback-host-or-address>:<port>` | ✅ (browser loopback exemption) | ✅ | Fully supported; if the Luker container only publishes the HTTPS port, use the HTTPS entry below |
| Local loopback HTTPS (trusted or self-signed) | `https://<loopback-host>:<https-port>` | ✅ (trusted cert, or after "Advanced → Proceed") | ✅ | Fully supported; import the self-signed CA into the system or browser trust store to avoid repeated warnings |
| LAN HTTPS (trusted certificate) | `https://<internal-hostname>:<port>` | ✅ | ✅ | Fully supported (both peers must be reachable on the same L2 subnet or the same virtual LAN) |
| LAN HTTPS (self-signed / name mismatch) | `https://<LAN-IP>:<port>` | Browser stops at the certificate warning; ✅ after "Advanced → Proceed" | ✅ (after proceeding) | Fully supported; while the error page is shown the plugin never loads. Prefer a certificate whose SAN matches the hostname or a trusted internal CA |
| LAN HTTP | `http://<LAN-IP>:<port>` | ❌ | ❌ (API hidden) | Browser hard limit; no front-end workaround. Put HTTPS / a trusted reverse proxy in front; or add the origin in Chromium's `chrome://flags/#unsafely-treat-insecure-origin-as-secure` (Edge uses the same flag at `edge://flags`) and restart; for the local machine only, forward the remote port over SSH to loopback; otherwise fall back to cloud or album scanning |
| Remote tunnel / Cloud tavern (Cloudflare Tunnel / frp / VPS HTTPS) | `https://<public-domain>` | ✅ | ✅ (default public STUN) | The HTTPS domain provides a secure context; payloads travel directly peer-to-peer over WebRTC without storing data on any server. Default public STUN handles most NATs; for strict symmetric NAT add a custom TURN server in Cross-Network P2P Settings, and optionally wire a self-hosted signaling Worker for 6-digit room-code handshakes |
| Virtual LAN (Tailscale, ZeroTier, WireGuard, OpenVPN) | HTTPS overlay hostname | ✅ once HTTPS is configured | Usually ✅ | Tailscale works with a MagicDNS hostname plus HTTPS certificates / `tailscale serve`; ZeroTier / WireGuard need their own trusted TLS (`http://<overlay-IP>` is still not a secure context). Without camera / microphone permission the browser may emit only mDNS `.local` candidates that cannot be resolved across subnets, so grant the scanner camera permission first; allow UDP/ICMP on the overlay and verify routing between peers |
| Mobile APK / native WebView shell | HTTPS page inside the shell | ✅ (HTTPS) | Engine-dependent | Use the two-step console check; if the engine lacks WebRTC, open the same HTTPS address in an external Chrome / Edge / Firefox, or use album scanning / cloud |
| Desktop Tauri shell (Linux / WebKitGTK) | Built-in window loading an HTTPS page | ✅ | ❌ | WebKitGTK does not expose `RTCPeerConnection` to pages; open the same HTTPS address in Chrome / Edge / Firefox |

### Check the log first

If direct transfer is unavailable, mounting the LAN panel writes one `WARN` log entry in this shape:

```text
LAN direct unavailable: <reason> (code=LAN_INSECURE_CONTEXT|LAN_NO_RTC secure=1/0 rtc=1/0 origin=<origin> ua=<user agent>)
```

| Code | Meaning | Next step |
| --- | --- | --- |
| `LAN_INSECURE_CONTEXT` | `isSecureContext=false`: the origin is not trusted (HTTP LAN IP, or still on the certificate warning page) | Follow the four ways out above: trusted HTTPS certificate, browser origin allowlist, loopback / SSH forwarding, cloud or album scanning |
| `LAN_NO_RTC` | Secure context is fine, but `RTCPeerConnection` is missing or construction failed (`rtc=0`) | Switch to Chrome / Edge / Firefox; leave the WebKitGTK / Tauri built-in shell; disable extensions that block WebRTC; check `edge://policy` / `chrome://policy` and launch flags; otherwise use cloud or album scanning |

Verify both steps directly in the browser DevTools Console:

```js
({ secure: window.isSecureContext, rtc: typeof RTCPeerConnection })
```

## Local self-signed HTTPS (Docker / HTTPS port) troubleshooting

Local Docker deployments of Luker commonly expose a self-signed HTTPS port (for example mapped to host `8443`). Check in this order:

1. **Confirm the scheme**: the URL must be `https://`; the same port normally speaks TLS only, so plain `http://` fails.
2. **Handle the certificate warning**: on first visit the browser shows a privacy warning. Click "Advanced → Proceed" for a temporary trusted page, or import the self-signed CA into the system / browser trust store and restart the browser to remove the warning permanently.
3. **Check certificate coverage**: the subject and SAN must cover the hostname you open. Opening a bare LAN IP often mismatches the certificate name (you can still proceed, but a hostname or a certificate with that IP in its SAN is recommended).
4. **Container check**: confirm the Docker deployment mounts the certificate directory and maps the host HTTPS port to the container HTTPS port, then restart the container.
5. **Console check**: run `({ secure, rtc })` from above in the page Console.
   - `secure` is `false`: you are still on the certificate warning page or the origin is not HTTPS / loopback; follow the four secure-context ways out.
   - `secure` is `true` but `rtc` is not `function`: the engine does not expose WebRTC. Linux Edge / Chrome / Firefox support it; if you are inside a Linux Tauri (WebKitGTK) built-in shell, open the same HTTPS address in the system browser; also check privacy extensions that block WebRTC and browser policy / launch flags.
6. **Read plugin logs**: search the log panel or exported log for `LAN_INSECURE_CONTEXT` or `LAN_NO_RTC` and compare `secure=0/1`, `rtc=0/1`, `origin`, `ua`. For any other code, continue with the panel's `?` help / Docs / Show log guides.
7. **Page loads but transfer fails**: the secure-context and WebRTC checks passed, so the issue is the network path. Verify both peers are on the same router / Wi-Fi / virtual LAN, AP isolation is off, firewalls allow UDP, and that camera permission was granted when crossing a virtual LAN so usable ICE candidates are exposed.
