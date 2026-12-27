import { defineConfig } from 'vitepress';

export default defineConfig({
  base: '/ST-pack-transfer/',
  cleanUrls: true,
  lastUpdated: true,
  ignoreDeadLinks: true,
  srcExclude: ['dev/**', 'public/**'],
  rewrites(id) {
    if (id.endsWith('.en.md')) {
      return `en/${id.replace(/\.en\.md$/, '.md')}`;
    }
    return id;
  },
  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      title: 'ST-pack-transfer',
      description: 'SillyTavern 跨设备加密打包迁移与局域网直传工具',
      themeConfig: {
        nav: [
          { text: '首页', link: '/' },
          { text: '更新日志', link: '/CHANGELOG' },
          { text: 'GitHub', link: 'https://github.com/jiozhaoyue/ST-pack-transfer' },
        ],
        sidebar: [
          {
            text: '文档导航',
            items: [
              { text: '项目概览', link: '/' },
              { text: '更新日志', link: '/CHANGELOG' },
            ],
          },
        ],
        socialLinks: [{ icon: 'github', link: 'https://github.com/jiozhaoyue/ST-pack-transfer' }],
        search: { provider: 'local' },
      },
    },
    en: {
      label: 'English',
      lang: 'en-US',
      link: '/en/',
      title: 'ST-pack-transfer',
      description: 'Cross-device encrypted pack transfer & LAN peer sync for SillyTavern',
      themeConfig: {
        nav: [
          { text: 'Home', link: '/en/' },
          { text: 'Changelog', link: '/en/CHANGELOG' },
          { text: 'GitHub', link: 'https://github.com/jiozhaoyue/ST-pack-transfer' },
        ],
        sidebar: [
          {
            text: 'Documentation',
            items: [
              { text: 'Overview', link: '/en/' },
              { text: 'Changelog', link: '/en/CHANGELOG' },
            ],
          },
        ],
        socialLinks: [{ icon: 'github', link: 'https://github.com/jiozhaoyue/ST-pack-transfer' }],
        search: { provider: 'local' },
      },
    },
  },
});
