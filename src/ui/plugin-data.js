/**
 * 整个插件的配置数据导入导出（不含数据包 / 产物 / 日志）。
 *
 * 收录：设置（含 Git 账号与安装登记）、图表偏好、图表布局、S3 与 WebDAV 配置。
 * 凭据默认不导出；勾选后也只带普通令牌，OAuth 令牌需要再勾一次才跟随。
 */
import { loadSettings, saveSettings } from './settings-store.js';
import { loadChartPrefs, saveChartPrefs } from './chart-prefs.js';

const EXTRA_KEYS = Object.freeze({
  layout: 'stpt.chartLayout',
  cloud: 'st-pack-transfer:s3',
  webdav: 'st-pack-transfer:webdav',
});

function readJson(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export const PLUGIN_DATA_KIND = 'stpt.plugin-data';

/** 未勾选「包含登录凭据」时剥离 S3 配置中的密钥字段（保留非凭据字段）。 */
function stripCloudSecrets(config) {
  if (!config || typeof config !== 'object') return null;
  return { ...config, accessKeyId: '', secretAccessKey: '', passphrase: '' };
}

/** 未勾选「包含登录凭据」时剥离 WebDAV 配置中的登录字段（保留非凭据字段）。 */
function stripWebdavSecrets(config) {
  if (!config || typeof config !== 'object') return null;
  return { ...config, username: '', password: '', passphrase: '' };
}

export function buildPluginData({ includeCredentials = false, includeOAuth = false } = {}) {
  const settings = loadSettings();
  const accounts = Array.isArray(settings.gitAccounts) ? settings.gitAccounts : [];
  const exportedAccounts = includeCredentials
    ? accounts
      .filter((a) => a.authKind !== 'oauth' || includeOAuth)
      .map((a) => ({
        site: a.site, baseUrl: a.baseUrl, host: a.host, username: a.username, label: a.label,
        authKind: a.authKind, isDefault: a.isDefault, createdAt: a.createdAt, secret: a.secret,
      }))
    : [];
  const cloudRaw = settings.s3CredentialStorage === 'server' ? (settings.s3Config || null) : readJson(EXTRA_KEYS.cloud);
  const webdavRaw = settings.webdavCredentialStorage === 'server' ? (settings.webdavConfig || null) : readJson(EXTRA_KEYS.webdav);
  const cloud = includeCredentials ? cloudRaw : stripCloudSecrets(cloudRaw);
  const webdav = includeCredentials ? webdavRaw : stripWebdavSecrets(webdavRaw);
  const exportedSettings = { ...settings, gitAccounts: exportedAccounts };
  if (!includeCredentials) {
    exportedSettings.s3Config = stripCloudSecrets(settings.s3Config);
    exportedSettings.webdavConfig = stripWebdavSecrets(settings.webdavConfig);
  }
  return {
    kind: PLUGIN_DATA_KIND,
    version: 1,
    exportedAt: new Date().toISOString(),
    /** 未勾选凭据时不写 accounts 内容，导入端据此判定是否覆盖账号。 */
    includeCredentials,
    includeOAuth: includeCredentials && includeOAuth,
    settings: exportedSettings,
    chartPrefs: loadChartPrefs(),
    chartLayout: readJson(EXTRA_KEYS.layout),
    /* 凭据在哪个位置就从哪里取：选「服务端」的读 settings，否则读本机。 */
    cloud,
    webdav,
  };
}

export function isPluginData(data) {
  return !!data && typeof data === 'object' && data.kind === PLUGIN_DATA_KIND;
}

/** 应用导入数据。账号只在导出明确包含凭据时覆盖，避免「没导凭据」被当成「清空账号」。 */
export function applyPluginData(data) {
  if (!isPluginData(data)) return { ok: false, reason: 'kind' };
  const incoming = data.settings && typeof data.settings === 'object' ? { ...data.settings } : {};
  if (data.includeCredentials !== true || !Array.isArray(incoming.gitAccounts)) {
    delete incoming.gitAccounts;
  }
  /* 未含凭据的导出文件不得覆盖现有凭据：s3Config/webdavConfig 里的空密钥是导出端的
     脱敏占位，直接落盘会把本机原有凭据清空。凭据存储位置等非敏感设置仍照常导入。 */
  if (data.includeCredentials !== true) {
    delete incoming.s3Config;
    delete incoming.webdavConfig;
  }
  const base = { ...loadSettings(), ...incoming };
  const s3Server = base.s3CredentialStorage === 'server';
  const wdServer = base.webdavCredentialStorage === 'server';
  const existingCloud = s3Server
    ? (loadSettings().s3Config || null)
    : readJson(EXTRA_KEYS.cloud);
  const existingWebdav = wdServer
    ? (loadSettings().webdavConfig || null)
    : readJson(EXTRA_KEYS.webdav);
  const cloud = data.includeCredentials === true ? (data.cloud ?? null) : existingCloud;
  const webdav = data.includeCredentials === true ? (data.webdav ?? null) : existingWebdav;
  saveSettings({
    ...base,
    s3Config: s3Server ? cloud : null,
    webdavConfig: wdServer ? webdav : null,
  });
  if (data.chartPrefs && typeof data.chartPrefs === 'object') saveChartPrefs(data.chartPrefs);
  writeJson(EXTRA_KEYS.layout, data.chartLayout ?? null);
  if (!s3Server) writeJson(EXTRA_KEYS.cloud, cloud);
  if (!wdServer) writeJson(EXTRA_KEYS.webdav, webdav);
  return {
    ok: true,
    accounts: Array.isArray(incoming.gitAccounts) ? incoming.gitAccounts.length : 0,
    hasCredentials: data.includeCredentials === true,
  };
}

export function downloadPluginData(data, name = 'stpt-plugin-data.json') {
  try {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a); // dom-scope:allow 下载锚点：临时 <a> 必须挂进文档 click() 才会触发下载，随后清理
    a.click();
    setTimeout(() => { try { a.remove(); } catch { /* 已移除 */ } }, 1000);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return true;
  } catch {
    return false;
  }
}
