---
title: 传输与备份
layout: default
alt_url: transfer.en.html
alt_lang: en
---

# 传输与备份

功能入口：在面板顶部的切换栏中点击「迁移与备份」，即可打开专属面板。在左侧数据包列表中勾选你想要传输或备份的数据包即可开始操作。

<figure class="shot-figure">
  <img src="assets/shots/desktop-07-transfer-lan.png" alt="局域网面对面互传界面" width="1440" height="900" loading="lazy">
  <figcaption>局域网互传：扫码建立点对点直连</figcaption>
</figure>

<figure class="shot-figure">
  <img src="assets/shots/desktop-08-transfer-cloud.png" alt="云端 S3 兼容对象存储备份配置界面" width="1440" height="900" loading="lazy">
  <figcaption>云端备份：S3 兼容对象存储配置</figcaption>
</figure>

<figure class="shot-figure">
  <img src="assets/shots/desktop-09-transfer-webdav.png" alt="WebDAV 备份配置界面" width="1440" height="900" loading="lazy">
  <figcaption>WebDAV 备份：网盘与私有 NAS</figcaption>
</figure>

<figure class="shot-figure">
  <img src="assets/shots/mobile-06-transfer.png" alt="手机端迁移备份界面" width="390" height="844" loading="lazy">
  <figcaption>手机端迁移与备份入口</figcaption>
</figure>

## 局域网面对面互传

- **扫码即连**：只要手机和电脑连接在同一个 Wi-Fi 或局域网下，扫码即可直接建立点对点直连，开始传输数据包；扫码使用全屏取景器，识别框会提示是否对准了本工具的二维码，识别成功自动进入连接；
- **私密快速**：传输数据直接在两台设备之间对传，不经过任何外部服务器，速度快且完全私密；浏览器环境无法主动扫描附近的设备，连接信息通过扫码或复制粘贴一次交换；
- **断点续传支持**：支持大体积数据包分块传输，遇到网络波动时可自动续传；
- **直连前提**：点对点直连依赖浏览器 WebRTC，只在**安全上下文**（`https` 或本机回环地址访问）可用；用 `http://<局域网IP>` 打开酒馆时浏览器会拒绝直连，插件会如实提示「当前地址不是安全上下文」。四种解决办法见下节。
- **跨公网 + 局域网直连（STUN 外显可调 / 可选自定义 TURN & 6 位房间码）**：初始预填两个免账号公共 STUN（`stun:stun.cloudflare.com:3478`、`stun:stun.l.google.com:19302`，仅做 NAT 打洞、不触碰任何数据包），并在「跨网直连配置」折叠栏外**实时直接展示当前生效的 STUN 地址**。展开后支持：① 自由增删改 STUN 列表或一键「清空 STUN（纯局域网）」退回纯离线局域网（**清空后严格零隐式硬编码回退**）；② 填入自定义 TURN 服务器应对极端双对称 NAT；③ 填入自建 Cloudflare Worker 信令地址（模板见 `tooling/signaling-worker/`），生成互联码时才会自动换取 **6 位短房间码**，对端输入 6 位码即可自动完成握手（**仅开启默认公共 STUN 不会生成 6 位房间码**，此时仍通过复制完整互联码或扫码完成一次握手）；若在 HTTPS / 本机回环下仍报 `LAN_NO_RTC`（`secure=1 rtc=0`），请检查是否安装了禁用 WebRTC 的浏览器隐私扩展（如 `WebRTC Control`）；
- **完整性校验边界**：传输摘要采用 SHA-256 整块核对，但单个文件超过 **512 MB** 时浏览器无法整块计算摘要，会自动降级为字节核对并在界面如实标注「未核对摘要」。

## 扫码机制与实时摄像头可用性

扫码模块内置双解码路径，不依赖外网服务：

1. **实时摄像头取景**：浏览器优先尝试 `BarcodeDetector` 原生硬件解码，不支持时自动回退到本地 `jsQR` 逐帧解码。
2. **拍照 / 相册图片扫码兜底**：直接调用系统拍照或选取本地二维码图片在浏览器内存中离线解码，**不依赖安全上下文，也不依赖实时视频流权限**。

**关键事实**：只有在手机或电脑浏览器里通过 **`http://192.168.x.x`（局域网 IP）** 打开酒馆时，浏览器会硬禁用 `getUserMedia`（实时摄像头）与 WebRTC，此时必须改用**拍照 / 相册扫码**或切换安全访问路径；脱离浏览器的原生壳与 `https://` 部署不受此限：

| 访问方式 | 安全上下文 | 实时摄像头取景 | 相册 / 拍照兜底 | 说明 |
| --- | --- | --- | --- | --- |
| `https://` 任意域名 | ✅ | ✅ | ✅ | 完整可用 |
| 本机回环地址访问 | ✅ | ✅ | ✅ | 完整可用 |
| `http://192.168.x.x`（局域网 IP） | ❌ | ❌（浏览器硬禁用） | ✅ | 实时取景被拒，走拍照 / 相册扫码或改配 HTTPS |
| 手机 APK / 原生 WebView 壳（自填后端 URL） | 依壳配置 | 壳授相机权限即 ✅ | ✅ | 脱离浏览器限制；壳未授权限时自动降级相册扫码 |
| Luker 桌面端（Tauri 本机壳，Windows / macOS） | ✅ | ✅ | ✅ | 系统 WebView2 / WKWebView 提供 WebRTC，完整可用 |
| Luker 桌面端（Tauri Linux / WebKitGTK 内核） | ✅ | 依内核 | ✅ | WebKitGTK 不向网页暴露 `RTCPeerConnection`，局域网直连会报「本浏览器不支持直连」；请改用 Chrome / Edge / Firefox 打开同一 HTTPS 地址，或走云端 / 相册扫码 |
| PureTavern 纯前端 Pages 部署（`https://`） | ✅ | ✅ | ✅ | 完整可用 |

## 云端备份：S3 兼容对象存储

支持将数据包直接备份到各大云服务商的 S3 兼容对象存储（如阿里云 OSS、腾讯云 COS、Cloudflare R2、MinIO 等）：

- **配置项清晰**：填写节点地址、存储区域、存储桶名称、目录前缀以及访问密钥（Access Key / Secret Key）；
- **可靠传输**：大文件自动切片上传并支持断点续传；
- **安全加密**：如果设置了备份密码，插件会在本地对数据切片进行加密后再上传，云端也无法查看未解密内容；
- **直连保障**：S3 通信采用标准签名校验，默认直接与对象存储服务节点通信。

## 云端与 NAS 备份：WebDAV

支持将数据包备份到支持 WebDAV 协议的网盘或私有 NAS（如群晖、威联通、坚果云、Alist 等）：

- **基本配置**：填写 WebDAV 服务器地址、用户名、密码以及目标保存目录；
- **大文件支持**：同样支持切片上传、断点续传与密码加密保护；
- **一键测试连接**：点击「测试连接」按钮，插件会快速验证目录访问、文件写入与读取权限，并在界面上实时反馈各项测试结果，帮助你快速确认配置是否正确。

## 一键备份模式

插件提供两种灵活的备份策略，满足不同阶段的备份需求：

- **完整快照模式**：每次备份生成一个带有时间戳的独立版本，可按需保留最近的 N 份备份，历史记录一目了然；
- **增量备份模式**：每次仅同步新增或修改的内容，极大节省云端存储空间，而且每个版本依然能随时独立完整恢复。

## 凭据安全说明

在公网配置页面的右上角配有详细的帮助说明，清晰列出各服务所需的最小权限建议。所有 S3 和 WebDAV 凭据默认**仅保存在当前浏览器的本地存储（LocalStorage）中**，不会随酒馆配置落盘，充分保障账户安全。详见 [隐私与凭据](privacy.md)。

## 网络代理设置

如果你在特定网络环境下访问外网 Git 或 WebDAV 服务较慢，可以在「设置 → 网络」中配置专用的 CORS 代理地址；留空时默认采用直连。

## 提示「当前地址不是安全上下文」怎么办

先说原因：浏览器只把 **`https://`** 与 **回环地址（loopback，只有本机能访问的那个地址）** 视为安全上下文。
用 `http://<局域网IP>:端口`（例如 `http://192.168.1.20:8000`）打开酒馆时，页面不是安全上下文，
浏览器会**直接禁用**依赖它的能力，插件只能如实告诉你，而不是假装失败。

受影响（局域网直连与摄像头扫码需要它们）：

- **WebRTC 点对点直连**（面对面互传）
- **摄像头取景扫码**（相册图片扫码不受影响）

不受影响（可以照常用）：

- 数据包转换、压缩与检视
- 从宿主拉取、恢复写回
- 云端 S3／WebDAV 备份与恢复
- 相册图片扫码、扩展管理与打包

四种解决办法，任选其一：

1. **改用回环地址打开**：在部署酒馆的那台机器上，用 `http://<回环地址>:端口` 访问，天生就是安全上下文；手机与另一台电脑则走下面三种。
2. **套一层 HTTPS 反向代理**：用 Caddy／Nginx 等给酒馆签发证书并反代，之后统一用 `https://` 域名访问，手机端同样成立。
3. **把该地址加入浏览器安全来源白名单**：Chrome 在 `chrome://flags/#unsafely-treat-insecure-origin-as-secure` 里填入 `http://<局域网IP>:端口` 并启用，重启浏览器后该来源被当作安全上下文（仅限你自己的机器，换设备要重配）。
4. **换一条不依赖安全上下文的通道**：改用**云端 S3／WebDAV 备份**互通，或把二维码**截图后走「相册图片扫码」**；也可以先用 SSH 端口转发把远端端口映射到本机回环地址，再以回环地址访问。

<div class="callout callout-tip" markdown="1">
在界面上遇到这条提示时，直接点提示里的「`?` 帮助」看判定条件，或点「文档站」回到本节；
想确认到底哪一步被拦，点「看日志」即可定位到具体阶段与错误码。
</div>

## 局域网传输环境矩阵（含自签 HTTPS、远程隧道与虚拟局域网）

### 两步判定：先看安全上下文，再看 WebRTC

1. **安全上下文** `window.isSecureContext`：浏览器只把 **HTTPS**（含自签证书点击「继续前往」后进入的页面）与**本机回环地址**视为受信来源；`http://<局域网IP>:<端口>` 不是。
2. **WebRTC 可用**：`typeof RTCPeerConnection === 'function'` 且能成功构造。非安全上下文下 Chromium 会按 `[SecureContext]` 直接隐藏该接口，因此插件先判安全上下文，报「当前地址不是安全上下文」（错误码 `LAN_INSECURE_CONTEXT`）；只有安全上下文下仍缺失或构造抛错，才报「本浏览器不支持直连」（错误码 `LAN_NO_RTC`）。

### 场景支持矩阵

| 场景 | 访问方式示例 | 安全上下文 | 点对点直连 | 如何完整支持 / 说明 |
| --- | --- | --- | --- | --- |
| 本机回环 HTTP | `http://<回环主机名或回环地址>:<端口>` | ✅（浏览器对回环的天然豁免） | ✅ | 完整支持；Luker 容器若只发布 HTTPS 端口，请改走下面的 HTTPS 入口 |
| 本机回环 HTTPS（受信或自签） | `https://<回环主机名>:<HTTPS端口>` | ✅（信任证书或浏览器点「高级 → 继续前往」后） | ✅ | 完整支持；建议把自签 CA 导入系统或浏览器受信根，避免每次告警 |
| 局域网 HTTPS（受信证书） | `https://<内网域名或主机>:<端口>` | ✅ | ✅ | 完整支持（两端需同一二层网段或同一虚拟局域网可达） |
| 局域网 HTTPS（自签证书 / 证书名称不匹配） | `https://<局域网IP>:<端口>` | 浏览器先停证书警告页；点「高级 → 继续前往」后为 ✅ | ✅（继续访问后） | 完整支持；未继续访问时停在错误页，插件不会加载；建议用带正确 SAN 的证书或受信内网 CA |
| 局域网 HTTP | `http://<局域网IP>:<端口>` | ❌ | ❌（接口被浏览器隐藏） | 浏览器硬限制，前端无法绕过。改用 HTTPS 反向代理 / 受信证书；或在 Chromium 系浏览器打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`（Edge 同项在 `edge://flags`）填入来源并重启；仅本机可 SSH 端口转发到回环；否则走云端或相册扫码兜底 |
| 远程隧道 / 公网云酒馆（Cloudflare Tunnel / frp / VPS HTTPS） | `https://<公网域名>` | ✅ | ✅（默认公共 STUN 打洞） | 隧道/公网域名提供 HTTPS 安全上下文；数据面通过浏览器 WebRTC 点对点直传，**不经过公网存数据**。默认公共 STUN 覆盖绝大多数 NAT，仅极端双对称 NAT 需在「跨网直连配置」中补充自定义 TURN；配置自建信令 Worker 后可用 6 位房间码免粘贴完成握手 |
| 虚拟局域网（Tailscale、ZeroTier、WireGuard、OpenVPN 等） | HTTPS 覆盖网域名 | 配好 HTTPS 后 ✅ | 通常 ✅ | Tailscale 可直接用 MagicDNS 域名配合 HTTPS 证书 / `tailscale serve`；ZeroTier / WireGuard 需自备受信 TLS（`http://<覆盖网IP>` 仍不是安全上下文）。无相机 / 麦克风授权时浏览器可能只发 mDNS `.local` 候选，跨网段无法解析，请先授权扫码取景权限；同时放行覆盖网 UDP/ICMP，并确认两端路由互通 |
| 移动端 APK / 原生 WebView 壳 | 壳内加载 HTTPS 页面 | ✅（HTTPS） | 依内核 | 用控制台两步判定确认；内核缺失 WebRTC 时换外部 Chrome / Edge / Firefox 打开同一 HTTPS 地址，或走相册扫码 / 云端 |
| 桌面 Tauri 壳（Linux / WebKitGTK） | 内置窗口打开 HTTPS 页面 | ✅ | ❌ | WebKitGTK 未向网页暴露 `RTCPeerConnection`；请改用 Chrome / Edge / Firefox 打开同一 HTTPS 地址 |

### 排障先看日志

局域网面板挂载时若不可直连，会写入一条 `WARN` 日志，格式如下：

```text
局域网直连不可用：<原因>（code=LAN_INSECURE_CONTEXT|LAN_NO_RTC secure=1/0 rtc=1/0 origin=<来源> ua=<浏览器标识>）
```

| 错误码 | 含义 | 下一步 |
| --- | --- | --- |
| `LAN_INSECURE_CONTEXT` | `isSecureContext=false`：当前来源不是受信上下文（HTTP 局域网 IP，或证书警告页未继续） | 按上一节四条出路处理：HTTPS 受信证书、浏览器白名单、回环 / SSH 转发、云端或相册扫码兜底 |
| `LAN_NO_RTC` | 安全上下文正常，但 `RTCPeerConnection` 不存在或构造失败（`rtc=0`） | 换 Chrome / Edge / Firefox；退出 WebKitGTK / Tauri 内置壳；停用拦截 WebRTC 的扩展；检查 `edge://policy` / `chrome://policy` 与启动参数；仍不可用则走云端或相册扫码 |

在浏览器开发者工具 Console 中可直接复核两步判定：

```js
({ secure: window.isSecureContext, rtc: typeof RTCPeerConnection })
```

## 本地自签 HTTPS（Docker / HTTPS 端口）排错步骤

本地 Docker 部署 Luker 时常用自签证书把 HTTPS 端口（例如映射到宿主 `8443`）暴露出来；按以下顺序排查：

1. **确认协议**：访问地址必须是 `https://`，同一端口通常只提供 TLS；用 `http://` 访问会失败。
2. **处理证书警告页**：首次访问会看到「您的连接不是私密连接」。点「高级 → 继续前往」即可临时进入受信页面；或在系统 / 浏览器受信根中导入这张自签 CA 后重启浏览器，永久消除告警。
3. **核对证书覆盖范围**：证书主体与 SAN 必须覆盖当前访问的主机名；用裸局域网 IP 访问常见证书名称不匹配（仍可点「继续前往」，但更推荐统一用域名访问，或签发带该 IP 的证书）。
4. **容器检查**：确认 Docker 部署挂载了证书目录与 HTTPS 端口映射（宿主机端口 → 容器 HTTPS 端口）一致；容器重启后再访问。
5. **控制台复核**：在页面 Console 执行上面的 `({ secure, rtc })`。
   - `secure` 为 `false`：仍停留在证书警告页或来源不是 HTTPS / 回环，按「当前地址不是安全上下文」四条处理。
   - `secure` 为 `true` 但 `rtc` 不是 `function`：当前内核未暴露 WebRTC。Linux Edge / Chrome / Firefox 本身支持；若你用的是 Linux Tauri（WebKitGTK）内置壳，请改用系统浏览器打开同一 HTTPS 地址；同时检查是否安装了拦截 WebRTC 的隐私扩展，或浏览器策略 / 启动参数禁用了 WebRTC。
6. **看插件日志**：在日志面板或导出的日志中搜索 `LAN_INSECURE_CONTEXT` 或 `LAN_NO_RTC`，对照 `secure=0/1`、`rtc=0/1`、`origin`、`ua` 定位；若日志里出现的是其他错误码，按面板「`?` 帮助 / 文档站 / 看日志」三联引导继续查。
7. **页面能开但传输连不上**：说明安全上下文与 WebRTC 判定已通过，问题在网络路径。检查两端是否在同一路由器 / 同一 Wi-Fi / 同一虚拟局域网，路由器是否开启 AP 隔离，防火墙是否放行 UDP，以及跨虚拟局域网时是否正确授权扫码取景权限以暴露可用 ICE 候选。
