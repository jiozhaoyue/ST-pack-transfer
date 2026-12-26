/**
 * 全局前端 Git 鉴权接管拦截器（纯逻辑 + 幂等 fetch 包装，零耦合宿主源码）。
 *
 * 作用范围（仅前端，不碰后端）：
 * 1. 页面内任何模块（含宿主原生扩展面板）直接请求 api.github.com / gitlab / gitee / gitea
 *    时，若未携带 Authorization 头，自动从 pack Git 账号库匹配默认账号并注入
 *    `Authorization: Bearer <token>`；
 * 2. 页面内向宿主原生扩展路由（/api/extensions/install|update|version|branches|switch）
 *    发出的 POST JSON 请求，若未带 token 字段，自动从匹配账号补充可选 `token`
 *    （不支持该字段的后端会自动忽略，支持该字段的运行时直接受益，零副作用）。
 *
 * 安全红线：
 * - 绝不覆盖调用方已显式传入的 Authorization 或 body.token；
 * - 绝不修改非 Git 请求；
 * - 绝不在日志/错误中输出明文 token；
 * - 安装幂等（重复调用不会多层套娃），并提供 uninstall() 卸载句柄。
 */
import { findAccountFor } from './git-accounts.js';
import { SITES } from './git-url.js';

const INTERCEPTOR_TAG = Symbol.for('stpt.gitFetchInterceptor');

export const EXTENSION_GIT_API_PATHS = Object.freeze([
  '/api/extensions/install',
  '/api/extensions/update',
  '/api/extensions/version',
  '/api/extensions/branches',
  '/api/extensions/switch',
]);

function normalizeHost(rawUrl) {
  try {
    const base = typeof globalThis.location?.href === 'string'
      ? globalThis.location.href
      : 'https://localhost/';
    return new URL(String(rawUrl || ''), base);
  } catch {
    return null;
  }
}

/** 从 URL 判定对应的 Git 托管站点与 host（仅覆盖 API 端点）。 */
export function matchGitApiTarget(rawUrl) {
  const u = normalizeHost(rawUrl);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  if (host === 'api.github.com') return { site: SITES.GITHUB, host: 'github.com' };
  if (host === 'gitlab.com' && u.pathname.startsWith('/api/')) return { site: SITES.GITLAB, host: 'gitlab.com' };
  if (host === 'gitee.com' && u.pathname.startsWith('/api/')) return { site: SITES.GITEE, host: 'gitee.com' };
  if (u.pathname.startsWith('/api/v1/repos/')) return { site: SITES.GITEA, host };
  return null;
}

/** 从宿主扩展 API 的 POST JSON 体解析目标 Git 站点。 */
export function matchExtensionRepoTarget(bodyObj) {
  if (!bodyObj || typeof bodyObj !== 'object') return null;
  const rawUrl = typeof bodyObj.url === 'string' ? bodyObj.url.trim() : '';
  if (rawUrl) {
    const u = normalizeHost(rawUrl);
    if (u) {
      const host = u.hostname.toLowerCase();
      if (host === 'github.com') return { site: SITES.GITHUB, host: 'github.com' };
      if (host === 'gitlab.com') return { site: SITES.GITLAB, host: 'gitlab.com' };
      if (host === 'gitee.com') return { site: SITES.GITEE, host: 'gitee.com' };
      return { site: SITES.GITEA, host };
    }
  }
  // 无显式 url（例如 version / update / branches）时回退默认 GitHub 账号
  return { site: SITES.GITHUB, host: 'github.com' };
}

/** 判断 URL 是否属于宿主原生扩展 Git 管理路由。 */
export function isExtensionGitApiUrl(rawUrl) {
  const u = normalizeHost(rawUrl);
  if (!u) return false;
  const p = u.pathname.replace(/\/+$/, '');
  return EXTENSION_GIT_API_PATHS.includes(p);
}

/** 根据账号库匹配可注入的 Bearer Token；无匹配则返回空串。 */
export function resolveBearerTokenForTarget(accounts, target) {
  if (!target || !Array.isArray(accounts) || !accounts.length) return '';
  const acc = findAccountFor(accounts, target);
  const secret = typeof acc?.secret === 'string' ? acc.secret.trim() : '';
  return secret;
}

function hasHeader(headers, name) {
  const want = String(name || '').toLowerCase();
  if (!headers) return false;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.has(want);
  }
  if (Array.isArray(headers)) {
    return headers.some(([k]) => String(k || '').toLowerCase() === want);
  }
  if (typeof headers === 'object') {
    return Object.keys(headers).some((k) => k.toLowerCase() === want);
  }
  return false;
}

function withBearerHeader(headers, token) {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const next = new Headers(headers);
    if (!next.has('authorization')) next.set('Authorization', `Bearer ${token}`);
    return next;
  }
  if (Array.isArray(headers)) {
    return [...headers, ['Authorization', `Bearer ${token}`]];
  }
  return { ...(headers || {}), Authorization: `Bearer ${token}` };
}

/**
 * 安装全局前端 Git fetch 鉴权接管拦截器（幂等）。
 * @param {{
 *   getAccounts: () => Array<object>,
 *   target?: object,
 * }} opts
 * @returns {{ active: boolean, uninstall: () => void }}
 */
export function installGitFetchInterceptor({ getAccounts, target = globalThis } = {}) {
  if (!target || typeof target.fetch !== 'function' || typeof getAccounts !== 'function') {
    return { active: false, uninstall() {} };
  }
  if (target.fetch[INTERCEPTOR_TAG]) {
    // 已安装：只更新账号读取器引用，避免重复包裹
    target.fetch[INTERCEPTOR_TAG].getAccounts = getAccounts;
    return {
      active: true,
      uninstall: target.fetch[INTERCEPTOR_TAG].uninstall,
    };
  }

  const originalFetch = target.fetch;
  const state = {
    getAccounts,
    uninstall: () => {
      if (target.fetch && target.fetch[INTERCEPTOR_TAG] === state) {
        target.fetch = originalFetch;
      }
    },
  };

  const wrappedFetch = function stptGitFetchWrapper(input, init) {
    try {
      const urlStr = typeof input === 'string'
        ? input
        : (input && typeof input.url === 'string' ? input.url : String(input || ''));
      const accounts = state.getAccounts();
      if (!Array.isArray(accounts) || !accounts.length) {
        return originalFetch.call(this, input, init);
      }

      // 1. 直接请求 Git 托管平台 REST API：注入 Authorization: Bearer <token>
      const apiTarget = matchGitApiTarget(urlStr);
      if (apiTarget) {
        const token = resolveBearerTokenForTarget(accounts, apiTarget);
        if (token) {
          const existingHeaders = init?.headers ?? (input && input.headers);
          if (!hasHeader(existingHeaders, 'authorization')) {
            const nextInit = { ...(init || {}), headers: withBearerHeader(existingHeaders, token) };
            return originalFetch.call(this, input, nextInit);
          }
        }
        return originalFetch.call(this, input, init);
      }

      // 2. 宿主原生扩展 Git 管理路由：为 POST JSON 补充可选 token（不覆盖调用方已传字段）
      const method = String(init?.method || (input && input.method) || 'GET').toUpperCase();
      if (method === 'POST' && isExtensionGitApiUrl(urlStr) && typeof init?.body === 'string') {
        const trimmed = init.body.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !parsed.token) {
            const repoTarget = matchExtensionRepoTarget(parsed);
            const token = resolveBearerTokenForTarget(accounts, repoTarget);
            if (token) {
              const nextBody = JSON.stringify({ ...parsed, token });
              return originalFetch.call(this, input, { ...init, body: nextBody });
            }
          }
        }
      }
    } catch {
      // 任何解析异常均回退原始 fetch，绝不阻断宿主正常请求
    }
    return originalFetch.call(this, input, init);
  };

  wrappedFetch[INTERCEPTOR_TAG] = state;
  target.fetch = wrappedFetch;

  return { active: true, uninstall: state.uninstall };
}
