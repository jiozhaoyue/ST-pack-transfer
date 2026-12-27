/**
 * 更新后「更新公告（What's New）」弹窗（完整复刻 Luker `public/scripts/whats-new.js`）。
 *
 * 严格使用 `document.createElement` 与 `textContent` 构建全部节点，零 `innerHTML` 拼接；
 * 挂载于 `#app.app-container` 内部原生 `<dialog class="wn-dialog">`，天然遵守 CSS 作用域隔离
 * 与顶层（top-layer）渲染，不受宿主 transform 影响。
 */

const DOCS_ORIGIN = 'https://github.com/jiozhaoyue/ST-pack-transfer';

function h(tag, attrs = null, children = null, doc = globalThis.document) {
  const el = doc.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      if (key === 'class') {
        el.className = String(val);
      } else if (key === 'text') {
        el.textContent = String(val);
      } else if (key === 'type' || key === 'href' || key === 'target' || key === 'rel' || key === 'title' || key === 'id') {
        el.setAttribute(key, String(val));
      } else if (key.startsWith('aria-') || key.startsWith('data-')) {
        el.setAttribute(key, String(val));
      } else if (key === 'onClick' && typeof val === 'function') {
        el.addEventListener('click', val);
      } else if (val === true) {
        el.setAttribute(key, '');
      }
    }
  }
  const appendItem = (item) => {
    if (item === null || item === undefined || item === false) return;
    if (Array.isArray(item)) {
      item.forEach(appendItem);
    } else if (typeof item === 'string' || typeof item === 'number') {
      el.appendChild(doc.createTextNode(String(item)));
    } else if (typeof item === 'object' && 'nodeType' in item) {
      el.appendChild(item);
    }
  };
  appendItem(children);
  return el;
}

export function resolveSafeHref(rawHref, baseOrigin = DOCS_ORIGIN) {
  const trimmed = String(rawHref || '').trim();
  if (!trimmed) return null;
  try {
    const url = trimmed.startsWith('/') && !trimmed.startsWith('//')
      ? new URL(trimmed, baseOrigin)
      : new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.href;
  } catch {
    return null;
  }
}

function renderInline(text, { allowBold = true, doc = globalThis.document, baseOrigin = DOCS_ORIGIN } = {}) {
  const out = [];
  const tokenRe = allowBold
    ? /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((?:[^()\s]+|\([^()\s]*\))+\)|https?:\/\/[^\s<>]+)/g
    : /(`[^`]+`|\[[^\]]+\]\((?:[^()\s]+|\([^()\s]*\))+\)|https?:\/\/[^\s<>]+)/g;
  let last = 0;
  let match;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    if (allowBold && token.startsWith('**') && token.endsWith('**')) {
      out.push(h('strong', null, renderInline(token.slice(2, -2), { allowBold: false, doc, baseOrigin }), doc));
    } else if (token.startsWith('`') && token.endsWith('`')) {
      out.push(h('code', { text: token.slice(1, -1) }, null, doc));
    } else if (token.startsWith('[')) {
      const splitIdx = token.indexOf('](');
      const label = token.slice(1, splitIdx);
      const rawHref = token.slice(splitIdx + 2, -1);
      const safeHref = resolveSafeHref(rawHref, baseOrigin);
      if (safeHref) {
        out.push(h('a', {
          class: 'wn-link',
          href: safeHref,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: label,
        }, null, doc));
      } else {
        out.push(label);
      }
    } else {
      let clean = token.replace(/[.,;:!?。，；：！？]+$/, '');
      while (clean.endsWith(')') && (clean.match(/\(/g)?.length || 0) < (clean.match(/\)/g)?.length || 0)) {
        clean = clean.slice(0, -1);
      }
      const trailing = token.slice(clean.length);
      const safeHref = resolveSafeHref(clean, baseOrigin);
      if (safeHref) {
        out.push(h('a', {
          class: 'wn-link',
          href: safeHref,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: clean,
        }, null, doc));
      } else {
        out.push(clean);
      }
      if (trailing) out.push(trailing);
    }
    last = match.index + token.length;
  }

  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function renderChangelogMarkdown(source, doc = globalThis.document, baseOrigin = DOCS_ORIGIN) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  const root = h('div', { class: 'wn-md' }, null, doc);
  const listRe = /^\s*([-*•]|\d+[.)、])\s+/;
  const headingRe = /^#{1,4}\s+/;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (headingRe.test(line)) {
      root.appendChild(h('h4', null, renderInline(line.replace(headingRe, '').trim(), { doc, baseOrigin }), doc));
      i += 1;
      continue;
    }
    if (listRe.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (i < lines.length && listRe.test(lines[i])) {
        items.push(lines[i].replace(listRe, ''));
        i += 1;
      }
      root.appendChild(h(
        ordered ? 'ol' : 'ul',
        null,
        items.map((item) => h('li', null, renderInline(item, { doc, baseOrigin }), doc)),
        doc,
      ));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !headingRe.test(lines[i]) && !listRe.test(lines[i])) {
      para.push(lines[i].trim());
      i += 1;
    }
    root.appendChild(h('p', null, renderInline(para.join(' '), { doc, baseOrigin }), doc));
  }

  return root;
}

function createCheckIcon(doc) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const poly = doc.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '20 6 9 17 4 12');
  svg.appendChild(poly);
  return svg;
}

export function showWhatsNewModal(payload, {
  t,
  host = null,
  showNeverOption = true,
  onAck = null,
  onOpenUpdateCenter = null,
} = {}) {
  const mountHost = host
    || (typeof document !== 'undefined' ? document.querySelector('#app.app-container') || document.body : null);
  if (!mountHost) return Promise.resolve();
  const doc = mountHost.ownerDocument || globalThis.document;

  const existing = mountHost.querySelector('dialog.wn-dialog');
  if (existing) {
    try { existing.close?.(); } catch { /* ignore */ }
    existing.remove();
  }

  const tr = typeof t === 'function' ? t : (k) => String(k || '');
  const isDev = payload?.kind === 'dev';
  const curVer = String(payload?.currentVersion || '').trim();
  const prevVer = String(payload?.previousVersion || '').trim();
  const curRev = String(payload?.currentRevision || '').trim();
  const prevRev = String(payload?.previousRevision || '').trim();

  const titleText = isDev
    ? tr('whatsNew.titleDev', { rev: curRev || curVer })
    : tr('whatsNew.titleRelease', { version: curVer });

  const pills = [];
  if (isDev && prevRev && curRev) {
    pills.push(h('span', { class: 'wn-pill wn-range-pill', text: ` → ` }, null, doc));
    if (curVer && curVer !== curRev) {
      pills.push(h('span', { class: 'wn-pill', text: `v` }, null, doc));
    }
  } else if (prevVer && curVer && prevVer !== curVer) {
    pills.push(h('span', { class: 'wn-pill wn-range-pill', text: `v → v` }, null, doc));
  } else if (curRev && isDev) {
    pills.push(h('span', { class: 'wn-pill wn-range-pill', text: curRev }, null, doc));
  }

  const allSections = [
    ...(Array.isArray(payload?.extraSections) ? payload.extraSections : []),
    ...(Array.isArray(payload?.sections) ? payload.sections : []),
  ];

  const bodyChildren = allSections.length > 0
    ? allSections.map((section) => {
      let headChildren;
      if (section.badge) {
        headChildren = [
          h('span', { class: 'wn-pill is-accent', text: section.badge }, null, doc),
          section.title ? h('span', { class: 'wn-version-label', text: section.title }, null, doc) : null,
          section.date ? h('span', { class: 'wn-version-date', text: section.date }, null, doc) : null,
        ];
      } else if (section.unreleased) {
        headChildren = [h('span', { class: 'wn-pill is-warn', text: tr('whatsNew.unreleased') }, null, doc)];
      } else if (section.commitDigest) {
        headChildren = [
          h('span', { class: 'wn-pill', text: tr('whatsNew.recentCommitsBadge') }, null, doc),
          section.date ? h('span', { class: 'wn-version-date', text: section.date }, null, doc) : null,
        ];
      } else {
        headChildren = [
          h('span', { class: 'wn-version-label', text: `v` }, null, doc),
          section.date ? h('span', { class: 'wn-version-date', text: section.date }, null, doc) : null,
        ];
      }
      return h('section', { class: section.badge ? 'wn-version is-injected' : 'wn-version' }, [
        h('div', { class: 'wn-version-head' }, headChildren, doc),
        renderChangelogMarkdown(section.markdown, doc),
      ], doc);
    })
    : [
      h('p', {
        class: 'wn-empty-note',
        text: isDev
          ? tr('whatsNew.emptyDev')
          : tr('whatsNew.emptyRelease', { version: curVer }),
      }, null, doc),
    ];

  const footerLinks = [];
  const safeChangelogUrl = resolveSafeHref(payload?.changelogUrl);
  if (safeChangelogUrl) {
    footerLinks.push(h('a', {
      class: 'wn-link wn-changelog-link',
      href: safeChangelogUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: ` ↗`,
    }, null, doc));
  }
  const safeCompareUrl = resolveSafeHref(payload?.compareUrl);
  if (safeCompareUrl) {
    footerLinks.push(h('a', {
      class: 'wn-link wn-compare-link',
      href: safeCompareUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: ` ↗`,
    }, null, doc));
  }
  if (Array.isArray(payload?.extraLinks)) {
    for (const lnk of payload.extraLinks) {
      const safe = resolveSafeHref(lnk?.href);
      if (safe && lnk?.label) {
        footerLinks.push(h('a', {
          class: 'wn-link',
          href: safe,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: ` ↗`,
        }, null, doc));
      }
    }
  }

  let settled = false;
  let neverCheckbox = null;

  return new Promise((resolve) => {
    const dlg = h('dialog', {
      class: 'wn-dialog',
      'aria-label': titleText,
    }, null, doc);

    const dismiss = async (opts = {}) => {
      if (settled) return;
      settled = true;
      const disableAuto = Boolean(neverCheckbox?.checked);
      try {
        if (typeof dlg.close === 'function' && dlg.open) dlg.close();
        else dlg.removeAttribute('open');
      } catch { /* ignore */ }
      dlg.remove();
      if (typeof onAck === 'function') {
        try {
          await onAck({ disableAuto });
        } catch (err) {
          console.error('[whats-new] Failed to acknowledge update notice:', err);
        }
      }
      if (opts.openUpdateCenter && typeof onOpenUpdateCenter === 'function') {
        onOpenUpdateCenter();
      }
      resolve();
    };

    const closeBtn = h('button', {
      type: 'button',
      class: 'icon-btn wn-close-btn',
      title: tr('header.close'),
      'aria-label': tr('header.close'),
      text: '×',
      onClick: () => { void dismiss(); },
    }, null, doc);

    const headerEl = h('header', { class: 'wn-head' }, [
      h('span', { class: 'wn-head-badge', 'aria-hidden': 'true' }, createCheckIcon(doc), doc),
      h('div', { class: 'wn-head-main' }, [
        h('h3', { class: 'wn-title', text: titleText }, null, doc),
        pills.length > 0 ? h('div', { class: 'wn-meta-pills' }, pills, doc) : null,
      ], doc),
      closeBtn,
    ], doc);

    const bodyEl = h('div', { class: 'wn-body' }, bodyChildren, doc);

    if (typeof onOpenUpdateCenter === 'function') {
      footerLinks.push(h('button', {
        type: 'button',
        class: 'wn-link-btn',
        text: tr('whatsNew.openUpdateCenter'),
        onClick: () => { void dismiss({ openUpdateCenter: true }); },
      }, null, doc));
    }

    let neverEl = null;
    if (showNeverOption) {
      neverCheckbox = h('input', { type: 'checkbox', id: 'wn-never-auto' }, null, doc);
      neverEl = h('label', { class: 'check wn-never' }, [
        neverCheckbox,
        ' ',
        tr('changelog.never'),
      ], doc);
    }

    const gotItBtn = h('button', {
      type: 'button',
      class: 'btn accent wn-got-it',
      text: tr('whatsNew.gotIt'),
      onClick: () => { void dismiss(); },
    }, null, doc);

    const footerEl = h('footer', { class: 'wn-foot' }, [
      h('div', { class: 'wn-foot-left' }, [
        footerLinks.length > 0 ? h('div', { class: 'wn-foot-links' }, footerLinks, doc) : null,
        neverEl,
      ], doc),
      gotItBtn,
    ], doc);

    dlg.appendChild(headerEl);
    dlg.appendChild(bodyEl);
    dlg.appendChild(footerEl);

    dlg.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      void dismiss();
    });
    dlg.addEventListener('click', (ev) => {
      if (ev.target === dlg) void dismiss();
    });

    mountHost.appendChild(dlg);
    if (typeof dlg.showModal === 'function') {
      dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
  });
}
