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

    function checkLayoutIssues(ignoreSelectors = []) {
      const issues = [];
      if (!document.body) return issues;

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rootCs = getComputedStyle(document.documentElement);
      const bodyCs = getComputedStyle(document.body);
      const rootScrollsY =
        (/(auto|scroll)/.test(rootCs.overflowY) && document.documentElement.scrollHeight > vh + 2) ||
        (/(auto|scroll)/.test(bodyCs.overflowY) && document.body.scrollHeight > vh + 2) ||
        (rootCs.overflowY === 'visible' && bodyCs.overflowY === 'visible' && document.documentElement.scrollHeight > vh + 2);

      const flagged = [];
      const inFlagged = (el) => flagged.some((f) => f.contains(el));
      const all = [document.body, ...document.body.querySelectorAll('*')];

      for (const el of all) {
        if (issues.length >= 16) break;
        if (el.closest('[data-allow-overflow]') || isIgnored(el, ignoreSelectors) || inFlagged(el)) continue;

        const cs = getComputedStyle(el);
        if (!hasVisibleOpacity(el)) continue;

        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;

        let insideScrollX = false;
        let insideScrollY = rootScrollsY;
        let insideEllipsis = false;
        for (let p = el.parentElement; p; p = p.parentElement) {
          const pcs = getComputedStyle(p);
          if (/(auto|scroll)/.test(pcs.overflowX)) insideScrollX = true;
          if (/(auto|scroll)/.test(pcs.overflowY)) insideScrollY = true;
          if (pcs.textOverflow === 'ellipsis' || pcs.webkitLineClamp !== 'none') insideEllipsis = true;
        }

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
          flagged.push(el);
          continue;
        }

        const SKIP_INTERNAL_CLIP_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'SVG', 'IMG', 'VIDEO', 'CANVAS', 'IFRAME']);
        if (SKIP_INTERNAL_CLIP_TAGS.has(el.tagName)) continue;

        const scrollsX = /(auto|scroll)/.test(cs.overflowX);
        const scrollsY = /(auto|scroll)/.test(cs.overflowY);
        if ((scrollsX && scrollsY) || cs.display === 'inline') continue;

        const dx = scrollsX || insideEllipsis ? 0 : el.scrollWidth - el.clientWidth;
        const dy = scrollsY ? 0 : el.scrollHeight - el.clientHeight;
        if (el.clientWidth === 0) continue;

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

        if (!badX && !badY) continue;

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
        flagged.push(el);
      }

      return issues;
    }

    window.__uiProbeHelpers = {
      INTERACTIVE_SELECTOR: interactiveSelector,
      describeSelector,
      isIgnored,
      isVisibleElement,
      isClickablePointer,
      checkLayoutIssues,
    };
  }, INTERACTIVE_SELECTOR);
}
