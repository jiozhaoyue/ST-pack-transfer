/*
 * docs 站交互：深浅模式 + 中英切换 + 离线搜索 + 页内目录 + 灯箱。
 * 零依赖、零 CDN、零外部请求；任何一步失败都只降级，不阻塞阅读。
 */
(() => {
  /* 幂等护栏：本文件是文档站唯一的客户端初始化入口。被重复引入或重复执行时只允许跑一次，
     否则主题监听、上/下一页、页内目录、灯箱 dialog、搜索监听都会各自叠加一份。 */
  if (window.__stptDocsInit) return;
  window.__stptDocsInit = true;

  const root = document.documentElement;
  const themeKey = 'stpt.docs.theme';
  const scrollKey = 'stpt.docs.scrollY';
  const themeBtn = document.getElementById('docs-theme');
  const langBtn = document.getElementById('docs-lang');
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const isEn = root.lang === 'en';

  /* ---------- 主题 ---------- */
  const storedTheme = () => {
    try { return localStorage.getItem(themeKey); } catch { return null; }
  };

  const applyTheme = (theme, persist) => {
    const value = theme === 'dark' ? 'dark' : 'light';
    root.dataset.theme = value;
    if (persist) {
      try { localStorage.setItem(themeKey, value); } catch { /* ignore */ }
    }
    if (!themeBtn) return;
    const dark = value === 'dark';
    themeBtn.textContent = dark ? '☀️' : '🌙';
    const label = dark ? themeBtn.dataset.labelLight : themeBtn.dataset.labelDark;
    if (label) {
      themeBtn.setAttribute('aria-label', label);
      themeBtn.setAttribute('title', label);
    }
  };

  applyTheme(storedTheme() || (media.matches ? 'dark' : 'light'), false);

  themeBtn?.addEventListener('click', () => {
    applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark', true);
  });

  const onSystemTheme = (event) => {
    if (!storedTheme()) applyTheme(event.matches ? 'dark' : 'light', false);
  };
  if (typeof media.addEventListener === 'function') media.addEventListener('change', onSystemTheme);
  else if (typeof media.addListener === 'function') media.addListener(onSystemTheme);

  /* ---------- 语言切换：带 hash + 滚动位置，不回顶部 ---------- */
  langBtn?.addEventListener('click', (event) => {
    const alt = langBtn.dataset.altUrl || document.body.dataset.altUrl;
    if (!alt) return;
    event.preventDefault();
    try {
      sessionStorage.setItem(scrollKey, String(window.scrollY || 0));
      sessionStorage.setItem(`${scrollKey}:to`, alt);
    } catch { /* ignore */ }
    location.href = alt + (location.hash || '');
  });

  /* 回到同源目标页时恢复滚动位置（只在「确由本页切过去」时生效）。 */
  try {
    if (sessionStorage.getItem(`${scrollKey}:to`) === location.pathname.split('/').pop()) {
      const y = Number(sessionStorage.getItem(scrollKey) || 0);
      sessionStorage.removeItem(`${scrollKey}:to`);
      if (y > 0) requestAnimationFrame(() => window.scrollTo(0, y));
    }
  } catch { /* ignore */ }

  /* ---------- Callout：把 GFM 的 `> [!NOTE]` 转成带类型的提示框 ----------
     kramdown（GitHub Pages 的渲染器）不认 GFM alert 语法，会原样输出
     `<blockquote><p>[!NOTE] …</p></blockquote>`。这里在客户端把它变成
     `.callout .callout-note` 并把标记行去掉——纯离线、无第三方、无 FOUC 风险
     （标记行本身可读，最坏情况只是没上色）。 */
  const CALLOUT_TYPES = {
    NOTE: 'callout-note',
    TIP: 'callout-tip',
    IMPORTANT: 'callout-important',
    WARNING: 'callout-warning',
    CAUTION: 'callout-caution',
  };

  document.querySelectorAll('.doc-body blockquote').forEach((quote) => {
    const first = quote.querySelector('p');
    if (!first) return;
    const match = /^\s*\[!(\w+)\]\s*/.exec(first.textContent || '');
    if (!match) return;
    const type = CALLOUT_TYPES[match[1].toUpperCase()];
    if (!type) return;
    first.textContent = (first.textContent || '').replace(/^\s*\[!\w+\]\s*/, '');
    if (!first.textContent.trim()) first.remove();
    quote.classList.add('callout', type);
  });

  /* ---------- 侧栏高亮 + 上/下一页：由侧栏顺序推导，不依赖 Liquid 作用域 ---------- */
  const sideLinks = [...document.querySelectorAll('.side-link')];
  const here = location.pathname.split('/').pop() || 'index.html';
  let curIdx = -1;
  sideLinks.forEach((link, i) => {
    link.classList.remove('active');
    if (link.getAttribute('href') === here) { curIdx = i; link.classList.add('active'); }
  });
  const pager = document.getElementById('doc-pager');
  if (pager && curIdx >= 0) {
    const mk = (i, cls, prefix) => {
      const link = sideLinks[i];
      if (!link) return;
      const a = document.createElement('a');
      a.className = cls;
      a.href = link.getAttribute('href');
      a.textContent = prefix + '：' + link.textContent.trim();
      pager.appendChild(a);
    };
    mk(curIdx - 1, 'pager-prev', isEn ? '← Previous' : '← 上一篇');
    mk(curIdx + 1, 'pager-next', isEn ? 'Next →' : '下一篇 →');
  }

  /* ---------- 锚点偏移：按顶栏真实高度同步，不写死像素 ----------
     顶栏是 sticky 的，且手机端会因导航换行而长高（不同语言行数也不同）。
     固定 scroll-margin-top 会在矮屏/换行时把标题压在顶栏下面，所以这里按实测高度
     写回 CSS 变量；CSS 里保留兜底值，脚本不可用时仍可读。 */
  const header = document.querySelector('.site-header');
  if (header) {
    const syncHeaderOffset = () => {
      const height = Math.ceil(header.getBoundingClientRect().height);
      if (height > 0) root.style.setProperty('--header-offset', height + 8 + 'px');
    };
    syncHeaderOffset();
    if ('ResizeObserver' in window) new ResizeObserver(syncHeaderOffset).observe(header);
    else window.addEventListener('resize', syncHeaderOffset, { passive: true });
  }

  /* ---------- 页内目录：h2 / h3 / h4 三级 + 滚动高亮（唯一生成者） ---------- */
  const body = document.querySelector('.doc-body');
  const toc = document.getElementById('doc-toc');
  if (body && toc) {
    /* 生成前清空：脚本被重复执行或旧实现残留时，目录只会有一份，不会整页重复两遍。 */
    toc.replaceChildren();
    const heads = [...body.querySelectorAll('h2, h3, h4')];
    heads.forEach((h, i) => {
      if (!h.id) h.id = 'sec-' + i;
      const a = document.createElement('a');
      a.href = '#' + h.id;
      a.textContent = h.textContent.trim();
      const level = h.tagName.toLowerCase();
      a.className = level === 'h3' ? 'toc-lvl-3' : level === 'h4' ? 'toc-lvl-4' : 'toc-lvl-2';
      toc.appendChild(a);
    });

    const links = [...toc.children];
    if (links.length && 'IntersectionObserver' in window) {
      const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          links.forEach((link) => link.classList.toggle('active', link.hash === '#' + entry.target.id));
        }
      }, { rootMargin: '-84px 0px -70% 0px' });
      heads.forEach((h) => observer.observe(h));
    }
  }

  /* 窄屏浮动 TOC：点标题折叠 / 展开（默认折叠，避免遮住正文）。 */
  const tocWrap = document.querySelector('.toc-wrap');
  if (tocWrap) {
    const title = tocWrap.querySelector('.toc-title');
    const narrow = () => window.matchMedia('(max-width: 980px)').matches;
    const sync = () => {
      if (!narrow()) {
        tocWrap.removeAttribute('data-collapsed');
        return;
      }
      if (tocWrap.getAttribute('data-collapsed') === null) tocWrap.setAttribute('data-collapsed', 'true');
    };
    sync();
    window.addEventListener('resize', sync, { passive: true });
    title?.addEventListener('click', () => {
      if (!narrow()) return;
      const collapsed = tocWrap.getAttribute('data-collapsed') === 'true';
      tocWrap.setAttribute('data-collapsed', collapsed ? 'false' : 'true');
    });
    /* 点目录项后自动收起，避免浮动条挡住刚跳到的段落。 */
    toc?.addEventListener('click', (event) => {
      if (event.target.tagName === 'A' && narrow()) tocWrap.setAttribute('data-collapsed', 'true');
    });
  }

  /* ---------- 灯箱：Esc 关闭 + ←/→ 切换 + 焦点返回 ---------- */
  const shotImages = [...document.querySelectorAll('.doc-body img')];
  if (shotImages.length) {
    const dialog = document.createElement('dialog');
    dialog.className = 'lightbox';
    dialog.setAttribute('aria-modal', 'true');
    dialog.innerHTML = [
      '<button type="button" class="lb-close" aria-label="' + (isEn ? 'Close' : '关闭') + '">×</button>',
      '<button type="button" class="lb-prev" aria-label="' + (isEn ? 'Previous image' : '上一张') + '">‹</button>',
      '<img alt="">',
      '<button type="button" class="lb-next" aria-label="' + (isEn ? 'Next image' : '下一张') + '">›</button>',
    ].join('');
    document.body.appendChild(dialog);

    const big = dialog.querySelector('img');
    const prev = dialog.querySelector('.lb-prev');
    const next = dialog.querySelector('.lb-next');
    let index = 0;
    let opener = null;

    const show = (i) => {
      index = (i + shotImages.length) % shotImages.length;
      const img = shotImages[index];
      big.src = img.currentSrc || img.src;
      big.alt = img.alt || '';
      prev.hidden = shotImages.length < 2;
      next.hidden = shotImages.length < 2;
    };

    shotImages.forEach((img, i) => {
      img.classList.add('shot-zoom');
      img.setAttribute('tabindex', '0');
      img.setAttribute('role', 'button');
      const open = () => {
        opener = img;
        show(i);
        dialog.showModal();
      };
      img.addEventListener('click', open);
      img.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      });
    });

    prev.addEventListener('click', () => show(index - 1));
    next.addEventListener('click', () => show(index + 1));

    dialog.addEventListener('click', (event) => {
      if (event.target === dialog || event.target.classList.contains('lb-close')) dialog.close();
    });

    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dialog.close();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        show(index - 1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        show(index + 1);
      }
    });

    dialog.addEventListener('close', () => {
      big.removeAttribute('src');
      if (opener) opener.focus({ preventScroll: true });
    });
  }

  /* ---------- 离线搜索：聚焦才加载 search.json，2-gram 中文 + 词切英文 ---------- */
  const searchInput = document.getElementById('docs-search-input');
  const searchList = document.getElementById('docs-search-results');
  let searchIndex = null;
  let searchLoading = false;
  let searchFailed = false;

  const normalize = (text) => (text || '').toLowerCase();

  const buildIndex = (pages) => pages.map((page) => {
    const title = normalize(isEn ? page.title_en || page.title_zh : page.title_zh || page.title_en);
    const text = normalize((page.text || '') + ' ' + (page.headings || []).join(' '));
    return { page, title, text, haystack: title + ' ' + text };
  });

  const loadIndex = async () => {
    if (searchIndex || searchLoading || searchFailed) return;
    searchLoading = true;
    try {
      const res = await fetch('search.json', { cache: 'force-cache' });
      if (!res.ok) throw new Error(String(res.status));
      const pages = await res.json();
      searchIndex = buildIndex(Array.isArray(pages) ? pages : []);
    } catch {
      /* 索引缺失（本地未构建 / 旧产物）时静默降级：搜索框退回表单提交，不报错阻塞阅读。 */
      searchFailed = true;
    } finally {
      searchLoading = false;
    }
  };

  const snippetOf = (haystack, term) => {
    const at = haystack.indexOf(term);
    if (at < 0) return '';
    const start = Math.max(0, at - 40);
    return haystack.slice(start, at + term.length + 60).trim();
  };

  const renderResults = (term) => {
    if (!searchList) return;
    searchList.textContent = '';
    const q = normalize(term.trim());
    if (q.length < 2 || !searchIndex) return;

    const hits = [];
    for (const entry of searchIndex) {
      if (!entry.haystack.includes(q)) continue;
      hits.push(entry);
      if (hits.length >= 12) break;
    }

    for (const entry of hits) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = entry.page.url;
      const title = document.createElement('span');
      title.className = 'sr-title';
      title.textContent = entry.page[isEn ? 'title_en' : 'title_zh'] || entry.page.title_zh || entry.page.title_en || entry.page.url;
      a.appendChild(title);
      const snippet = snippetOf(entry.haystack, q);
      if (snippet) {
        const sn = document.createElement('span');
        sn.className = 'sr-snippet';
        const mark = document.createElement('mark');
        const at = snippet.indexOf(q);
        if (at >= 0) {
          sn.appendChild(document.createTextNode(snippet.slice(0, at)));
          mark.textContent = snippet.slice(at, at + q.length);
          sn.appendChild(mark);
          sn.appendChild(document.createTextNode(snippet.slice(at + q.length)));
        } else {
          sn.textContent = snippet;
        }
        a.appendChild(sn);
      }
      li.appendChild(a);
      searchList.appendChild(li);
    }
  };

  if (searchInput && searchList) {
    let timer = 0;
    searchInput.addEventListener('focus', () => { loadIndex(); });

    searchInput.addEventListener('input', () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        renderResults(searchInput.value);
      }, 120);
    });

    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        searchInput.value = '';
        searchList.textContent = '';
        searchInput.blur();
      } else if (event.key === 'Enter') {
        const first = searchList.querySelector('a');
        if (first) {
          event.preventDefault();
          first.click();
        }
      }
    });

    document.addEventListener('click', (event) => {
      if (!searchInput.contains(event.target) && !searchList.contains(event.target)) {
        searchList.textContent = '';
      }
    });
  }
})();
