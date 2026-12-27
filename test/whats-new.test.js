import { describe, expect, it } from "vitest";
import {
  buildCompareUrl,
  collectCommitsBetween,
  compareSemver,
  evaluateWhatsNew,
  markSeenIdentity,
  parseChangelogMarkdown,
  readSeenIdentity,
  resolveBundledChangelog,
  WHATS_NEW_SEEN_KEY,
} from "../src/core/whats-new.js";
import { CHANGELOG_SEEN_KEY } from "../src/core/changelog.js";
import { resolveSafeHref } from "../src/ui/whats-new-modal.js";

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    _map: map,
  };
}

describe("whats-new · Luker 风格更新公告纯逻辑", () => {
  it("正确解析中英文结构化 CHANGELOG 并剥离 Full Changelog 页脚", () => {
    const zh = resolveBundledChangelog("zh-CN");
    const en = resolveBundledChangelog("en-US");
    expect(zh.unreleased).toBeTruthy();
    expect(en.unreleased).toBeTruthy();
    expect(zh.releases.length).toBeGreaterThanOrEqual(8);
    expect(en.releases.length).toBe(zh.releases.length);

    const parsed = parseChangelogMarkdown("## Unreleased\n- feat A\n**Full Changelog**: https://example.com\n## v1.0.2 (2026-12-15)\n- fix B\n");
    expect(parsed.unreleased.markdown).toBe("- feat A");
    expect(parsed.releases).toHaveLength(1);
    expect(parsed.releases[0].version).toBe("1.0.2");
    expect(parsed.releases[0].date).toBe("2026-12-15");
  });

  it("语义化版本比较支持正式版与预发布版", () => {
    expect(compareSemver("1.0.2", "1.0.1")).toBe(1);
    expect(compareSemver("1.0.2-rc.1", "1.0.2")).toBe(-1);
    expect(compareSemver("1.0.2-rc.2", "1.0.2-rc.1")).toBe(1);
    expect(compareSemver("1.0.2", "1.0.2")).toBe(0);
  });

  it("正式版跨多版本升级聚合全部区间节，降级则静默同步不弹窗", () => {
    const cl = parseChangelogMarkdown("## 未发布\n- dev\n## v1.2.0 (2026-12-27)\n- b\n## v1.1.0 (2026-12-20)\n- a\n## v1.0.0 (2026-12-08)\n- init\n");
    const up = evaluateWhatsNew({
      seen: { lastSeenVersion: "1.0.0", lastSeenRevision: "1111111" },
      current: { version: "1.2.0", revision: "2222222", kind: "release" },
      changelog: cl,
      enabled: true,
    });
    expect(up.payload.show).toBe(true);
    expect(up.payload.kind).toBe("release");
    expect(up.payload.sections.map((s) => (s.unreleased ? "unreleased" : s.version))).toEqual(["unreleased", "1.2.0", "1.1.0"]);
    expect(up.payload.compareUrl).toBe("https://github.com/jiozhaoyue/ST-pack-transfer/compare/1111111...2222222");

    const down = evaluateWhatsNew({
      seen: { lastSeenVersion: "1.2.0", lastSeenRevision: "2222222" },
      current: { version: "1.1.0", revision: "1111111", kind: "release" },
      changelog: cl,
      enabled: true,
    });
    expect(down.payload.show).toBe(false);
    expect(down.silentSync).toEqual({ version: "1.1.0", revision: "1111111" });
  });

  it("开发版提交变化时展示区间 commit 摘要并跳过 chore(ci): run report", () => {
    const commits = [
      { sha: "aaaa111", date: "2026-12-26", subject: "fix: old" },
      { sha: "bbbb222", date: "2026-12-27", subject: "chore(ci): run report [skip ci]" },
      { sha: "cccc333", date: "2026-12-27", subject: "feat: whats new modal" },
    ];
    const diff = collectCommitsBetween(commits, "aaaa111", "cccc333");
    expect(diff).toHaveLength(1);
    expect(diff[0].sha).toBe("cccc333");

    const res = evaluateWhatsNew({
      seen: { lastSeenVersion: null, lastSeenRevision: "aaaa111" },
      current: { version: "cccc333", revision: "cccc333", kind: "dev" },
      changelog: { unreleased: { version: null, date: null, unreleased: true, markdown: "- 公告" }, releases: [] },
      commits,
      enabled: true,
    });
    expect(res.payload.show).toBe(true);
    expect(res.payload.kind).toBe("dev");
    expect(res.payload.sections).toHaveLength(2);
    expect(res.payload.compareUrl).toContain("aaaa111...cccc333");
  });

  it("兼容迁移旧 CHANGELOG_SEEN_KEY 并在写入时双写", () => {
    const st = memStorage({ [CHANGELOG_SEEN_KEY]: "1.0.1" });
    expect(readSeenIdentity(st)).toEqual({ lastSeenVersion: "1.0.1", lastSeenRevision: null });
    expect(markSeenIdentity({ version: "1.0.2", revision: "9eb5fb2" }, st)).toBe(true);
    expect(readSeenIdentity(st)).toEqual({ lastSeenVersion: "1.0.2", lastSeenRevision: "9eb5fb2" });
    expect(JSON.parse(st.getItem(WHATS_NEW_SEEN_KEY))).toEqual({ version: "1.0.2", revision: "9eb5fb2" });
  });

  it("安全链接校验拦截 javascript:/data: 等非法协议", () => {
    expect(resolveSafeHref("https://github.com/jiozhaoyue/ST-pack-transfer")).toBe("https://github.com/jiozhaoyue/ST-pack-transfer");
    expect(resolveSafeHref("javascript:alert(1)")).toBeNull();
    expect(resolveSafeHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(buildCompareUrl("not-hex", "1234567")).toBeNull();
  });
});
