import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  logger,
  installGlobalErrorCapture,
  shouldCaptureGlobalError,
  shouldCaptureGlobalRejection,
} from '../src/core/logger.js';

const BASE_URL = 'https://127.0.0.1:8443/scripts/extensions/third-party/ST-pack-transfer/';

describe('全局异常捕获归属过滤（屏蔽宿主/第三方扩展噪音）', () => {
  describe('shouldCaptureGlobalError', () => {
    it('宿主模式下忽略跨域盲错 Script error.（无 source/line/col/stack/error）', () => {
      const event = {
        message: 'Script error.',
        filename: '',
        lineno: 0,
        colno: 0,
        error: null,
      };
      expect(shouldCaptureGlobalError(event, { isPlugin: true, baseUrl: BASE_URL })).toBe(false);
    });

    it('独立页模式下同样忽略跨域盲错 Script error.', () => {
      const event = {
        message: 'Script error.',
        filename: '',
        lineno: 0,
        colno: 0,
        error: null,
      };
      expect(shouldCaptureGlobalError(event, { isPlugin: false, baseUrl: BASE_URL })).toBe(false);
    });

    it('宿主模式下忽略其他第三方插件脚本错误（如 inject.js / shujuku-rebuild）', () => {
      const err = new SyntaxError("Identifier 'SPresetSettings' has already been declared");
      err.stack = "SyntaxError: Identifier 'SPresetSettings' has already been declared\n    at https://127.0.0.1:8443/scripts/extensions/third-party/other-ext/inject.js:1:1";
      const event = {
        message: err.message,
        filename: 'https://127.0.0.1:8443/scripts/extensions/third-party/other-ext/inject.js',
        lineno: 1,
        colno: 1,
        error: err,
      };
      expect(shouldCaptureGlobalError(event, { isPlugin: true, baseUrl: BASE_URL })).toBe(false);
    });

    it('任意模式下忽略浏览器扩展协议错误（chrome-extension:// 等）', () => {
      const err = new Error('extension failed');
      err.stack = 'Error: extension failed\n    at content (chrome-extension://abcdef/content.js:12:3)';
      const event = {
        message: err.message,
        filename: 'chrome-extension://abcdef/content.js',
        lineno: 12,
        colno: 3,
        error: err,
      };
      expect(shouldCaptureGlobalError(event, { isPlugin: true, baseUrl: BASE_URL })).toBe(false);
      expect(shouldCaptureGlobalError(event, { isPlugin: false, baseUrl: BASE_URL })).toBe(false);
    });

    it('宿主模式下忽略非本插件的资源加载失败', () => {
      const target = {
        tagName: 'IMG',
        src: 'https://127.0.0.1:8443/characters/avatar.png',
        closest: () => null,
      };
      const event = { target, error: null };
      expect(shouldCaptureGlobalError(event, { isPlugin: true, baseUrl: BASE_URL })).toBe(false);
    });

    it('宿主模式下正常捕获本插件脚本错误（按 filename 或 stack 命中）', () => {
      const byFilename = {
        message: 'boom',
        filename: `${BASE_URL}src/ui/workbench-view.js`,
        lineno: 42,
        colno: 7,
        error: new TypeError('boom'),
      };
      expect(shouldCaptureGlobalError(byFilename, { isPlugin: true, baseUrl: BASE_URL })).toBe(true);

      const errWithStack = new Error('inner boom');
      errWithStack.stack = `Error: inner boom\n    at run (${BASE_URL}index.js:123:4)`;
      const byStack = {
        message: 'inner boom',
        filename: '',
        lineno: 0,
        colno: 0,
        error: errWithStack,
      };
      expect(shouldCaptureGlobalError(byStack, { isPlugin: true, baseUrl: BASE_URL })).toBe(true);
    });

    it('宿主模式下正常捕获本插件 DOM 容器内或本插件 URL 的资源加载失败', () => {
      const targetInsideOwnDom = {
        tagName: 'IMG',
        src: 'https://127.0.0.1:8443/some-preview.png',
        closest: (sel) => (sel.includes('#st-converter-modal-overlay') ? {} : null),
      };
      expect(shouldCaptureGlobalError({ target: targetInsideOwnDom, error: null }, { isPlugin: true, baseUrl: BASE_URL })).toBe(true);

      const targetOwnUrl = {
        tagName: 'SCRIPT',
        src: `${BASE_URL}vendor/missing.js`,
        closest: () => null,
      };
      expect(shouldCaptureGlobalError({ target: targetOwnUrl, error: null }, { isPlugin: true, baseUrl: BASE_URL })).toBe(true);
    });

    it('独立页模式下正常捕获同源页面异常', () => {
      const event = {
        message: 'standalone crash',
        filename: 'https://pure.example/app.js',
        lineno: 10,
        colno: 2,
        error: new Error('standalone crash'),
      };
      expect(shouldCaptureGlobalError(event, { isPlugin: false, baseUrl: BASE_URL })).toBe(true);
    });
  });

  describe('shouldCaptureGlobalRejection', () => {
    it('宿主模式下忽略其他插件的未处理 Promise 拒绝及无归属裸字符串拒绝', () => {
      const otherErr = new Error('other plugin failed');
      otherErr.stack = 'Error: other plugin failed\n    at https://127.0.0.1:8443/scripts/extensions/third-party/other/index.js:9:1';
      expect(shouldCaptureGlobalRejection({ reason: otherErr }, { isPlugin: true, baseUrl: BASE_URL })).toBe(false);
      expect(shouldCaptureGlobalRejection({ reason: 'random host rejection' }, { isPlugin: true, baseUrl: BASE_URL })).toBe(false);
    });

    it('宿主模式下正常捕获本插件堆栈或诊断码的 Promise 拒绝', () => {
      const ownErr = new Error('pack failed');
      ownErr.stack = `Error: pack failed\n    at convert (${BASE_URL}src/core/worker-client.js:88:11)`;
      expect(shouldCaptureGlobalRejection({ reason: ownErr }, { isPlugin: true, baseUrl: BASE_URL })).toBe(true);

      const codedErr = { message: 'zip corrupted', errorCode: 'ZIP_INVALID' };
      expect(shouldCaptureGlobalRejection({ reason: codedErr }, { isPlugin: true, baseUrl: BASE_URL })).toBe(true);
    });
  });

  describe('installGlobalErrorCapture 集成行为', () => {
    let listeners;
    let fakeTarget;
    let uninstall;
    let errorSpy;

    beforeEach(() => {
      listeners = new Map();
      fakeTarget = {
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type, fn) => {
          if (listeners.get(type) === fn) listeners.delete(type);
        },
      };
      errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      uninstall = installGlobalErrorCapture({
        target: fakeTarget,
        isPlugin: true,
        baseUrl: BASE_URL,
      });
    });

    afterEach(() => {
      uninstall?.();
      errorSpy.mockRestore();
    });

    it('宿主模式下第三方 Script error. 不写入 logger.error，本插件错误正常写入', () => {
      const onError = listeners.get('error');
      onError({ message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null });
      expect(errorSpy).not.toHaveBeenCalled();

      onError({
        message: 'own failure',
        filename: `${BASE_URL}index.js`,
        lineno: 10,
        colno: 1,
        error: new Error('own failure'),
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });
});
