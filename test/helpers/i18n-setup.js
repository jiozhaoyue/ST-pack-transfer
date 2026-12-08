/**
 * 测试期 locale 锁定（全局 setup）。
 *
 * ## 为什么必须有这个文件
 *
 * `src/i18n/index.js` 的语言解析优先级是
 * `?lang=` > **localStorage** > **navigator.language** > `zh-CN`。
 * 而 Node 的 `navigator.language` 直接跟随宿主 `LANG` 环境变量：
 * 本地 zh_CN 得到 `zh-CN`，GitHub Actions 的 Ubuntu runner 得到 `en-US`。
 *
 * 大量测试按契约断言**具体文案**（如 `resumedNote()` 必须含「沿用断点」、
 * `cloud.demoNoSave` 必须等于「演示模式不保存配置」）。这些断言本身是对的
 * ——它们保证文案 key 接线正确——但只要运行环境语言不同，同一个提交就会
 * 本地全绿、CI 全红。2026-12-08 的 v1.0.0 就因此被 release gate 挡住：
 * `checks.yml` 在 en-US 下 5 项失败，`release.yml` 判 gate failure 拒绝发布。
 *
 * ## 为什么必须同时钉三个点（缺一层就会漏）
 *
 * 踩过的坑：只在 setup 里调 `setLocale('zh-CN')` **不够**。
 * `test/cloud-config-persist.test.js` 等文件用
 *
 * ```js
 * vi.resetModules();
 * const mod = await import('../src/ui/workbench-view.js');
 * ```
 *
 * 模拟「刷新页面」。这会**重新求值** `src/i18n`，模块级 `current` 归 null，
 * 于是 `resolveLocale()` 又走回 `navigator.language` = `en-US`。
 * 结果：静态 `import { t }`（setup 锁定的实例）拿到中文，
 * 动态 import 里的 `t()` 拿到英文，同一个断言两边不一致。
 *
 * 所以三层都要钉死，任何一层被重置都还有兜底：
 *
 * 1. `navigator.language` —— 环境源头。`defineProperty` 覆盖原型上的可配置
 *    getter，`resetModules` 无法影响全局对象，这是最硬的一层。
 * 2. `localStorage` —— `resolveLocale` 的第二优先级，模块重建后仍能读到。
 * 3. `setLocale()` —— 直接钉住当前进程已加载的实例。
 *
 * ## 修法边界（为什么不是改断言、不是改产品代码）
 *
 * - **不改断言**：断言表达的是真实契约，放宽它等于放弃对文案接线的保护。
 * - **不改产品代码**：语言跟随宿主是正确行为，产品不该为测试让步。
 * - **只锁测试环境**：测试需要确定的语言基准，否则断言不可能稳定。这与
 *   「固定时区 / 固定随机种子」同类——属于测试基础设施，不是产品逻辑。
 */
import { setLocale } from '../../src/i18n/index.js';

const LOCKED_LOCALE = 'zh-CN';

/* ── 第 1 层：环境源头。覆盖 navigator.language 的可配置 getter。 ── */
try {
  if (typeof navigator !== 'undefined' && 'language' in navigator) {
    Object.defineProperty(navigator, 'language', {
      value: LOCKED_LOCALE,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, 'languages', {
      value: Object.freeze([LOCKED_LOCALE]),
      configurable: true,
      writable: true,
    });
  }
} catch {
  /* 某些运行时 navigator 属性不可配置：跳过，靠下面两层兜底 */
}

/* ── 第 2 层：localStorage。模块被 resetModules 重建后仍能读到。 ── */
try {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('st-pack-transfer:locale', LOCKED_LOCALE);
  }
} catch {
  /* 隐私模式 / 无 localStorage：跳过 */
}

/* ── 第 3 层：当前已加载实例。 ── */
setLocale(LOCKED_LOCALE);
