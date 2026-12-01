const settleSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Flushes microtasks and macrotasks after advancing the virtual clock,
 * waiting briefly only when in-flight fetch/XHR I/O was triggered.
 */
export async function settleVirtualTick(page, { maxWaitMs = 60 } = {}) {
  const first = await page.evaluate(() => {
    // Compare against the sequence observed at the end of the previous settle, so I/O started
    // while the virtual clock was advanced (before this call) is still noticed.
    const seqBefore = window.__UI_PROBE_IO_SEEN__ ?? 0;
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        const inFlight = window.__UI_PROBE_INFLIGHT__ || 0;
        const seqAfter = window.__UI_PROBE_IO_SEQ__ || 0;
        if (inFlight === 0) window.__UI_PROBE_IO_SEEN__ = seqAfter;
        resolve({ inFlight, ioChanged: seqAfter !== seqBefore });
      };
      ch.port2.postMessage(null);
    });
  }).catch(() => ({ inFlight: 0, ioChanged: false }));

  if (first.inFlight === 0 && !first.ioChanged) return;

  if (first.inFlight > 0) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await settleSleep(8);
      const active = await page.evaluate(() => window.__UI_PROBE_INFLIGHT__ || 0).catch(() => 0);
      if (active === 0) break;
    }
  }

  await page.evaluate(() => new Promise((resolve) => {
    const ch1 = new MessageChannel();
    const ch2 = new MessageChannel();
    ch1.port1.onmessage = () => ch2.port2.postMessage(null);
    ch2.port1.onmessage = () => {
      if ((window.__UI_PROBE_INFLIGHT__ || 0) === 0) {
        window.__UI_PROBE_IO_SEEN__ = window.__UI_PROBE_IO_SEQ__ || 0;
      }
      resolve();
    };
    ch1.port2.postMessage(null);
  })).catch(() => {});
}

export const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Installs shared DOM inspection helpers onto window.__uiProbeHelpers inside the page.
 */
export async function ensureBrowserHelpers(page) {
  await page.evaluate((interactiveSelector) => {
    if (window.__uiProbeHelpers) return;

    function cssEscape(str) {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(str);
      }
      return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
    }

    function describeSelector(el) {
      if (!el || el.nodeType !== 1) return '(non-element)';
      let sel = el.tagName.toLowerCase();
      if (el.id) {
        sel += '#' + cssEscape(el.id);
      }
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('__ui_probe')).slice(0, 2)
        : [];
      if (cls.length) sel += '.' + cls.map(cssEscape).join('.');
      if (el.dataset && el.dataset.sid) {
        const escapedSid = String(el.dataset.sid).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        sel += `[data-sid="${escapedSid}"]`;
      }
      return sel;
    }

    const SKIP_INTERNAL_CLIP_TAGS = new Set([
      'INPUT',
      'TEXTAREA',
      'SELECT',
      'SVG',
      'IMG',
      'VIDEO',
      'CANVAS',
      'IFRAME',
    ]);

    function compileIgnoreSelector(ignoreSelectors = []) {
      const valid = [];
      for (const s of ignoreSelectors) {
        if (!s || typeof s !== 'string') continue;
        try {
          document.documentElement.matches(s);
          valid.push(s);
        } catch {
          // ignore malformed user selector
        }
      }
      return valid.length ? valid.join(', ') : '';
    }

    function isIgnored(el, ignoreSelectors = []) {
      if (!el || el.nodeType !== 1) return false;
      if (el.id && el.id.startsWith('__ui_probe')) return true;
      for (const s of ignoreSelectors) {
        if (!s) continue;
        try {
          if (el.matches(s) || el.closest(s)) return true;
        } catch {
          // ignore malformed user selector
        }
      }
      return false;
    }

    function hasVisibleOpacity(el) {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        if (Number(cs.opacity) <= 0.01) return false;
      }
      return true;
    }

    function isClickablePointer(el) {
      if (!el || el.nodeType !== 1 || el === document.body || el === document.documentElement) return false;
      const cs = getComputedStyle(el);
      if (cs.cursor !== 'pointer') return false;
      const p = el.parentElement;
      if (p && p !== document.body && p !== document.documentElement && getComputedStyle(p).cursor === 'pointer') {
        return false;
      }
      return true;
    }

    function isVisibleElement(el, ignoreSelectors = []) {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      if (isIgnored(el, ignoreSelectors)) return false;
      if (!hasVisibleOpacity(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh) return false;
      return true;
    }

    function checkLayoutIssues(ignoreSelectors = [], rootEl = document.body) {
      const issues = [];
      if (!document.body || !rootEl || !rootEl.isConnected) return issues;

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rootCs = getComputedStyle(document.documentElement);
      const bodyCs = getComputedStyle(document.body);
      const rootScrollsY =
        (/(auto|scroll)/.test(rootCs.overflowY) && document.documentElement.scrollHeight > vh + 2) ||
        (/(auto|scroll)/.test(bodyCs.overflowY) && document.body.scrollHeight > vh + 2) ||
        (rootCs.overflowY === 'visible' && bodyCs.overflowY === 'visible' && document.documentElement.scrollHeight > vh + 2);

      const combinedIgnore =
        typeof ignoreSelectors === 'string' ? ignoreSelectors : compileIgnoreSelector(ignoreSelectors);
      const matchesIgnore = (el) =>
        Boolean((el.id && el.id.startsWith('__ui_probe')) || (combinedIgnore && el.matches(combinedIgnore)));

      if (
        document.documentElement.hasAttribute('data-allow-overflow') ||
        matchesIgnore(document.documentElement) ||
        rootCs.display === 'none' ||
        rootCs.visibility === 'hidden' ||
        Number(rootCs.opacity) <= 0.01
      ) {
        return issues;
      }

      let initScrollX = /(auto|scroll)/.test(rootCs.overflowX);
      let initScrollY = rootScrollsY || /(auto|scroll)/.test(rootCs.overflowY);
      let initEllipsis = rootCs.textOverflow === 'ellipsis' || rootCs.webkitLineClamp !== 'none';

      if (rootEl !== document.body) {
        for (let p = rootEl.parentElement; p && p !== document.documentElement; p = p.parentElement) {
          if (p.hasAttribute('data-allow-overflow') || matchesIgnore(p)) return issues;
          const pcs = p === document.body ? bodyCs : getComputedStyle(p);
          if (pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) <= 0.01) {
            return issues;
          }
          if (/(auto|scroll)/.test(pcs.overflowX)) initScrollX = true;
          if (/(auto|scroll)/.test(pcs.overflowY)) initScrollY = true;
          if (pcs.textOverflow === 'ellipsis' || pcs.webkitLineClamp !== 'none') initEllipsis = true;
        }
      }

      function visit(el, insideScrollX, insideScrollY, insideEllipsis) {
        if (issues.length >= 16) return;
        if (el.hasAttribute('data-allow-overflow') || matchesIgnore(el)) return;

        const cs = el === document.body ? bodyCs : getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01) return;

        const scrollsX = /(auto|scroll)/.test(cs.overflowX);
        const scrollsY = /(auto|scroll)/.test(cs.overflowY);
        const r = el.getBoundingClientRect();

        if (r.width !== 0 || r.height !== 0) {
          const over = [];
          const overAxes = [];
          if (!insideScrollX && !insideEllipsis) {
            if (r.right > vw + 1.5) {
              over.push(`right by ${Math.round(r.right - vw)}px`);
              overAxes.push('right');
            }
            if (r.left < -1.5) {
              over.push(`left by ${Math.round(-r.left)}px`);
              overAxes.push('left');
            }
          }
          if (!insideScrollY) {
            if (r.bottom > vh + 1.5) {
              over.push(`bottom by ${Math.round(r.bottom - vh)}px`);
              overAxes.push('bottom');
            }
            if (r.top < -1.5) {
              over.push(`top by ${Math.round(-r.top)}px`);
              overAxes.push('top');
            }
          }

          if (over.length) {
            const selector = describeSelector(el);
            issues.push({
              key: `viewport:${selector}:${overAxes.join(',')}`,
              selector,
              message: `${selector} extends past viewport (${over.join(', ')})`,
            });
            return;
          }

          if (
            !SKIP_INTERNAL_CLIP_TAGS.has(el.tagName) &&
            !(scrollsX && scrollsY) &&
            cs.display !== 'inline' &&
            el.clientWidth !== 0
          ) {
            const dx = scrollsX || insideEllipsis ? 0 : el.scrollWidth - el.clientWidth;
            const dy = scrollsY ? 0 : el.scrollHeight - el.clientHeight;
            const clipsX = !scrollsX && cs.overflowX !== 'visible';
            const clipsY = !scrollsY && cs.overflowY !== 'visible';

            const badX =
              dx > 2 &&
              !(clipsX && (cs.textOverflow === 'ellipsis' || cs.webkitLineClamp !== 'none'));
            // For overflow-y: visible elements inside a roomy container, ignore tiny vertical
            // baseline/glyph-ascender overhangs (e.g. Blink vs WebKit font metrics on line-height: 1).
            const minY = clipsY ? 2 : 8;
            const badY =
              dy > minY &&
              !(clipsY && cs.webkitLineClamp !== 'none');

            if (badX || badY) {
              const isClipped = (badX && clipsX) || (badY && clipsY);
              const amount = [badX ? `${Math.round(dx)}px wide` : '', badY ? `${Math.round(dy)}px tall` : '']
                .filter(Boolean)
                .join(', ');
              const selector = describeSelector(el);
              issues.push({
                key: `${isClipped ? 'clipped' : 'spills'}:${selector}`,
                selector,
                message: isClipped
                  ? `${selector} clips ${amount} of its content`
                  : `${selector} content spills ${amount} past its box`,
              });
              return;
            }
          }
        }

        const childScrollX = insideScrollX || scrollsX;
        const childScrollY = insideScrollY || scrollsY;
        const childEllipsis =
          insideEllipsis || cs.textOverflow === 'ellipsis' || cs.webkitLineClamp !== 'none';
        for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
          if (issues.length >= 16) break;
          visit(c, childScrollX, childScrollY, childEllipsis);
        }
      }

      visit(rootEl, initScrollX, initScrollY, initEllipsis);
      return issues;
    }

    window.__uiProbeHelpers = {
      INTERACTIVE_SELECTOR: interactiveSelector,
      describeSelector,
      compileIgnoreSelector,
      isIgnored,
      isVisibleElement,
      isClickablePointer,
      checkLayoutIssues,
    };
  }, INTERACTIVE_SELECTOR);
}
