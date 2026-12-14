import { beforeEach, describe, expect, it } from 'vitest';
import { buildPluginData, applyPluginData } from '../src/ui/plugin-data.js';

function mockStorage() {
  const map = new Map();
  globalThis.localStorage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
  };
  return map;
}

describe('plugin-data 凭据导出口径', () => {
  let store;
  beforeEach(() => {
    store = mockStorage();
    delete globalThis.SillyTavern;
    delete globalThis.extension_settings;
    delete globalThis.saveSettingsDebounced;
    delete globalThis.saveSettings;
    store.set('st-pack-transfer:s3', JSON.stringify({
      endpoint: 'https://s3.example.test', bucket: 'b', accessKeyId: 'AKIA-TEST', secretAccessKey: 's3-secret-value',
    }));
    store.set('st-pack-transfer:webdav', JSON.stringify({
      baseUrl: 'https://dav.example.test', username: 'dav-user', password: 'dav-secret-value',
    }));
  });

  it('未勾选包含登录凭据时剥离 S3 / WebDAV 密钥字段', () => {
    const data = buildPluginData({ includeCredentials: false });
    expect(data.includeCredentials).toBe(false);
    expect(data.settings.gitAccounts).toEqual([]);
    expect(data.cloud?.accessKeyId).toBe('');
    expect(data.cloud?.secretAccessKey).toBe('');
    expect(data.webdav?.username).toBe('');
    expect(data.webdav?.password).toBe('');
    expect(JSON.stringify(data)).not.toContain('s3-secret-value');
    expect(JSON.stringify(data)).not.toContain('dav-secret-value');
  });

  it('勾选包含登录凭据时完整导出 S3 / WebDAV 配置', () => {
    const data = buildPluginData({ includeCredentials: true });
    expect(data.cloud?.secretAccessKey).toBe('s3-secret-value');
    expect(data.webdav?.password).toBe('dav-secret-value');
  });

  it('导入未含凭据的导出文件时不得清空本机已有 S3 / WebDAV 凭据', () => {
    const existingS3 = JSON.stringify({
      endpoint: 'https://s3.example.test', bucket: 'b', accessKeyId: 'AKIA-KEEP', secretAccessKey: 'keep-secret',
    });
    const existingWebdav = JSON.stringify({
      baseUrl: 'https://dav.example.test', username: 'keep-user', password: 'keep-pass',
    });
    store.set('st-pack-transfer:s3', existingS3);
    store.set('st-pack-transfer:webdav', existingWebdav);

    const exported = buildPluginData({ includeCredentials: false });
    expect(exported.cloud?.secretAccessKey).toBe('');
    const res = applyPluginData(exported);
    expect(res.ok).toBe(true);

    const afterS3 = JSON.parse(store.get('st-pack-transfer:s3'));
    const afterWebdav = JSON.parse(store.get('st-pack-transfer:webdav'));
    expect(afterS3.accessKeyId).toBe('AKIA-KEEP');
    expect(afterS3.secretAccessKey).toBe('keep-secret');
    expect(afterWebdav.username).toBe('keep-user');
    expect(afterWebdav.password).toBe('keep-pass');
  });

  it('导入含凭据的导出文件时正常覆盖 S3 / WebDAV 配置', () => {
    const exported = {
      kind: 'stpt.plugin-data', version: 1, includeCredentials: true,
      settings: {}, chartPrefs: null, chartLayout: null,
      cloud: { endpoint: 'https://s3.new.test', accessKeyId: 'AKIA-NEW', secretAccessKey: 'new-secret' },
      webdav: { baseUrl: 'https://dav.new.test', username: 'new-user', password: 'new-pass' },
    };
    const res = applyPluginData(exported);
    expect(res.ok).toBe(true);
    const afterS3 = JSON.parse(store.get('st-pack-transfer:s3'));
    const afterWebdav = JSON.parse(store.get('st-pack-transfer:webdav'));
    expect(afterS3.accessKeyId).toBe('AKIA-NEW');
    expect(afterWebdav.password).toBe('new-pass');
  });
});
