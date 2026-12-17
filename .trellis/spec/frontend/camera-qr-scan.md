# 摄像头与二维码扫描防崩溃契约

> 适用范围：`src/ui/qr.js`、`src/ui/lan-scan-controller.js`、`src/ui/workbench-view.js` 的扫码层接线。所有条目均来自 2026-12-09 用户实测「打开摄像头浏览器就闪退」的根因与 2026-12-15 复核。

## 1. 取流与播放必须有界

- `getUserMedia` 与 `video.play()` 一律用有界等待（`CAMERA_START_TIMEOUT_MS` / `CAMERA_PLAY_TIMEOUT_MS`），超时走 `onError({ reason: 'busy' })` 并切 `fallback`，不允许永久停在 `starting`。
- 取消（`AbortSignal`）或超时后，迟到的 `MediaStream` 仍须通过 `track.stop()` 全部回收；`video.srcObject` 必须置空、`pause()` 调用。
- 约束只带 `ideal` 偏好（`facingMode: 'environment'`、`width.ideal=1920`、`height.ideal=1080`、`frameRate.ideal=30`），**不设 `max` 硬上限、不拦截 4K/8K**：硬上限会误杀竖屏 720×1280 / 1080×1920 并剥夺高分辨率机型的选择权；`OverconstrainedError` 时退回仅 `facingMode` 重试一次，不直接判死。
- 挂流后若 `enumerateDevices()` 的 label 可读（如 `camera2 0, facing back`），必须识别并排除超广角/广角/微距/景深/长焦等定焦副摄：当前落到副摄或存在明确主摄标签时，停掉旧流并以 `deviceId: { exact }` 重开主摄；标签为空不猜测；主摄切流失败恢复默认后置流。判据：`pickMainRearCamera(devices, current)` 纯函数单测。

## 2. 轨道级清晰度调优 + 统一降采样画布

- 挂流后**不得对分辨率/帧率发任何降采样 `applyConstraints`**（不拦截 4K/8K，也不对竖屏正常流强制降档）；已是 1080p 及以上的流不发分辨率约束。仅当实际长边低于 `CAMERA_TARGET_LONG_SIDE=1920`（480p/720p）且能力允许时，按当前横竖屏方向发一次只带 `ideal` 的向上协商约束（1080p 级别，不设 `min`/`max`）；失败或超时静默保留原流。防内存峰值只靠绘制侧统一把帧缩到 `FRAME_MAX_SIDE=640` 复用画布。
- 连续自动对焦：能力表支持 `focusMode: 'continuous'` 或能力表缺失（Android WebView 常见）且当前未开启时均须尝试；先 `applyConstraints({ advanced: [{ focusMode: 'continuous' }] })`，被拒再试顶层 `{ focusMode: 'continuous' }`；能力表明确不含 `continuous` 时跳过。每次尝试有界等待并响应 `AbortSignal`，失败静默忽略，不阻塞检测循环。
- 每帧只绘制一次到复用 canvas，画布边长锁在 `FRAME_MAX_SIDE=640` 以内；原生 `BarcodeDetector` 与 `jsQR` 共用这张画布。
  - 纯 `jsQR` 模式统一使用固定 640×640 画布：偶帧全画幅等比居中留黑边（覆盖取景任意位置），奇帧中心 1:1 裁切铺满（高密度码保留锐度）；源图短边不足 640 时不裁切，按等比 fit 绘制。不得奇偶帧切换画布尺寸导致逐帧重建缓冲。
  - 原生检测模式按 `fitImageSize(width, height, 640)` 等比缩放（同一视频尺寸下恒定）。
- 仅当原生未命中且 `window.jsQR` 已就绪时才调用 `getImageData` 读回像素；不允许每帧按原始 `videoWidth/videoHeight` 全量读回。
- 检测循环按 `DETECT_INTERVAL_MS = 80` 节流到约 12fps，与分辨率无关。

## 3. 会话清理与幂等

- 关闭/取消时必须：停止全部轨道、置空 `srcObject`、`pause()`、`cancelAnimationFrame`、解绑 `abort` 监听、隐藏 `<video>` 与兜底区。
- 命中结算必须幂等：同一帧同时触发 `onDetect` 与 `onResult` 时只回调一次 `onResult`，重开扫码时重置幂等标记。
- 相机失败（含非安全上下文、权限拒绝、占用、超时）一律落 `fallback` 且扫码层不关闭，拍照/选图按钮保持可见。

## 4. 两层验证

- 声明层 + 会话逻辑单测：`test/lan-scan-controller.test.js`、`test/qr-camera-session.test.js`。
- 渲染层实机：`node tooling/scan-camera-cdp-check.cjs`（无头 Chromium 假摄像头；桌面 1440×900、手机 390×844、4032×3024 假流、权限拒绝；断言零 pageerror、画布 ≤640、关闭后无 live 轨道）。
