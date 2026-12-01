import { ensureBrowserHelpers } from './helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Layer 0: Observe DOM mutations while idle to detect unnecessary node teardown & recreation.
 */
export async function runLayer0(page, job) {
  await ensureBrowserHelpers(page);

  await page.evaluate((ignoreSelectors) => {
    const H = window.__uiProbeHelpers;
    const interactiveSel = H.INTERACTIVE_SELECTOR;
    const combinedIgnore = H.compileIgnoreSelector(ignoreSelectors);
    const matchesIgnore = (el) =>
      Boolean((el.id && el.id.startsWith('__ui_probe')) || (combinedIgnore && el.matches(combinedIgnore)));

    function normText(el) {
      return (el.textContent || '')
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\d+/g, '#')
        .slice(0, 120);
    }

    const trackedNodes = new WeakSet();

    function recordTrackedSubtree(root) {
      if (!root || root.nodeType !== 1 || !root.isConnected || matchesIgnore(root)) return;
      const p = root.parentElement;
      const startParentCursor =
        p && p !== document.body && p !== document.documentElement ? getComputedStyle(p).cursor : 'auto';

      function visit(el, parentCursor) {
        if (matchesIgnore(el)) return;
        const cs = getComputedStyle(el);
        const isAnimated = Boolean(
          cs.animationName && cs.animationName !== 'none' && cs.animationPlayState !== 'paused'
        );
        const isPointer =
          el !== document.body &&
          el !== document.documentElement &&
          cs.cursor === 'pointer' &&
          parentCursor !== 'pointer';
        if (isAnimated || isPointer) {
          trackedNodes.add(el);
        }
        const nextCursor = el === document.body || el === document.documentElement ? 'auto' : cs.cursor;
        for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
          visit(c, nextCursor);
        }
      }

      visit(root, startParentCursor);
    }

    function hasTracked(el) {
      if (trackedNodes.has(el)) return true;
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (!matchesIgnore(c) && hasTracked(c)) return true;
      }
      return false;
    }

    function isFlagWorthy(el) {
      if (!el || el.nodeType !== 1 || matchesIgnore(el)) return false;
      if (el.matches(interactiveSel)) return true;
      if (!combinedIgnore) {
        if (el.querySelector(interactiveSel) !== null) return true;
      } else {
        for (const child of el.querySelectorAll(interactiveSel)) {
          if (!H.isIgnored(child, ignoreSelectors)) return true;
        }
      }
      return hasTracked(el);
    }

    const EXPLICIT_KEY_ATTRS = ['data-sid', 'data-id', 'data-key', 'data-testid', 'id'];
    const EXPLICIT_KEY_SELECTOR = '[data-sid],[data-id],[data-key],[data-testid],[id]';

    function extractExplicitKey(el) {
      for (const attr of EXPLICIT_KEY_ATTRS) {
        const v = el.getAttribute(attr);
        if (v) return `${attr}=${v}`;
      }
      if (!el.firstElementChild) return null;
      const firstAny = el.querySelector(EXPLICIT_KEY_SELECTOR);
      if (!firstAny) return null;
      const fastSid = firstAny.getAttribute('data-sid');
      if (fastSid) return `child:data-sid=${fastSid}`;
      for (const attr of EXPLICIT_KEY_ATTRS) {
        const child = el.querySelector(`[${attr}]`);
        if (child) {
          const v = child.getAttribute(attr);
          if (v) return `child:${attr}=${v}`;
        }
      }
      return null;
    }

    function getSignature(el) {
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(Boolean).sort().join('.')
        : '';
      const tagCls = `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}`;
      const explicit = extractExplicitKey(el);
      const rawNorm = normText(el);
      if (explicit) {
        return {
          key: `key:${explicit}`,
          hasExplicitKey: true,
          tagCls,
          rawNorm,
          selector: H.describeSelector(el),
        };
      }
      const label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      return {
        key: `struct:${tagCls}|${label.replace(/\d+/g, '#')}|${rawNorm}`,
        hasExplicitKey: false,
        tagCls,
        rawNorm,
        selector: H.describeSelector(el),
      };
    }

    const removedPool = new Map(); // parentElement -> { byKey: Map, byTagCls: Map }
    const events = [];
    let lastPruneAt = 0;

    function pushToQueue(bucketMap, key, entry) {
      let q = bucketMap.get(key);
      if (!q) {
        q = { list: [], head: 0 };
        bucketMap.set(key, q);
      }
      q.list.push(entry);
    }

    function popFromQueue(bucketMap, key, now) {
      const q = bucketMap.get(key);
      if (!q) return null;
      const { list } = q;
      while (q.head < list.length) {
        const item = list[q.head++];
        if (!item.used && now - item.removedAt <= 300) {
          item.used = true;
          if (q.head >= list.length) bucketMap.delete(key);
          return item;
        }
      }
      bucketMap.delete(key);
      return null;
    }

    function pruneQueueMap(bucketMap, now) {
      for (const [key, q] of bucketMap) {
        while (q.head < q.list.length) {
          const item = q.list[q.head];
          if (!item.used && now - item.removedAt <= 300) break;
          q.head += 1;
        }
        if (q.head >= q.list.length) {
          bucketMap.delete(key);
        } else if (q.head > 64) {
          q.list = q.list.slice(q.head);
          q.head = 0;
        }
      }
    }

    function prunePool(now) {
      if (now - lastPruneAt < 300) return;
      lastPruneAt = now;
      for (const [parent, bucket] of removedPool) {
        pruneQueueMap(bucket.byKey, now);
        pruneQueueMap(bucket.byTagCls, now);
        if (bucket.byKey.size === 0 && bucket.byTagCls.size === 0) {
          removedPool.delete(parent);
        }
      }
    }

    const observer = new MutationObserver((records) => {
      const now = performance.now();
      prunePool(now);

      for (const rec of records) {
        if (rec.type !== 'childList' || !rec.removedNodes.length) continue;
        const parent = rec.target;
        if (!parent || parent.nodeType !== 1 || matchesIgnore(parent)) continue;

        let bucket = removedPool.get(parent);
        for (const node of rec.removedNodes) {
          if (node.nodeType !== 1 || !isFlagWorthy(node)) continue;
          const sig = getSignature(node);
          const entry = { ...sig, removedAt: now, used: false };
          if (!bucket) {
            bucket = { byKey: new Map(), byTagCls: new Map() };
            removedPool.set(parent, bucket);
          }
          pushToQueue(bucket.byKey, sig.key, entry);
          if (!sig.hasExplicitKey) {
            pushToQueue(bucket.byTagCls, sig.tagCls, entry);
          }
        }
      }

      for (const rec of records) {
        if (rec.type !== 'childList' || !rec.addedNodes.length) continue;
        const parent = rec.target;
        if (!parent || parent.nodeType !== 1 || matchesIgnore(parent)) continue;

        for (const node of rec.addedNodes) {
          if (node.nodeType === 1 && node.isConnected) {
            recordTrackedSubtree(node);
          }
        }

        const bucket = removedPool.get(parent);
        if (!bucket || (bucket.byKey.size === 0 && bucket.byTagCls.size === 0)) continue;

        let containerSel = null;
        for (const node of rec.addedNodes) {
          if (node.nodeType !== 1 || !isFlagWorthy(node)) continue;
          const sig = getSignature(node);
          let matched = popFromQueue(bucket.byKey, sig.key, now);
          if (!matched && !sig.hasExplicitKey) {
            matched = popFromQueue(bucket.byTagCls, sig.tagCls, now);
          }
          if (matched) {
            if (!containerSel) containerSel = H.describeSelector(parent);
            events.push({
              container: containerSel,
              childTagCls: sig.tagCls,
              selector: sig.selector,
              key: sig.key,
              unchanged: matched.rawNorm === sig.rawNorm,
              tickBucket: Math.floor(now / 250),
            });
          }
        }
      }
    });

    if (document.body) {
      recordTrackedSubtree(document.body);
      observer.observe(document.body, { childList: true, subtree: true });
    }

    window.__uiProbeL0 = {
      collect() {
        observer.disconnect();
        return events;
      },
    };
  }, job.ignore);

  const stepMs = 500;
  if (job.clock === 'virtual') {
    let remaining = job.dwellMs;
    while (remaining > 0) {
      const chunk = Math.min(stepMs, remaining);
      await page.clock.runFor(chunk);
      await sleep(15);
      remaining -= chunk;
    }
  } else {
    await sleep(job.dwellMs);
  }

  const events = await page.evaluate(() => {
    return window.__uiProbeL0 ? window.__uiProbeL0.collect() : [];
  });

  if (!events.length) return [];

  const groups = new Map();
  for (const ev of events) {
    const groupKey = `${ev.container}::${ev.childTagCls}`;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        container: ev.container,
        childTagCls: ev.childTagCls,
        selector: `${ev.container} > ${ev.selector}`,
        recreatedCount: 0,
        unchangedCount: 0,
        ticks: new Set(),
        sampleKeys: [],
      });
    }
    const g = groups.get(groupKey);
    g.recreatedCount += 1;
    if (ev.unchanged) g.unchangedCount += 1;
    g.ticks.add(ev.tickBucket);
    if (g.sampleKeys.length < 4 && !g.sampleKeys.includes(ev.key)) {
      g.sampleKeys.push(ev.key);
    }
  }

  const findings = [];
  for (const g of groups.values()) {
    const unchangedRatio = Number((g.unchangedCount / g.recreatedCount).toFixed(2));
    findings.push({
      layer: 0,
      rule: 'dom-churn-recreate',
      severity: 'error',
      container: g.container,
      selector: g.selector,
      message: `${g.childTagCls} inside ${g.container} was destroyed and recreated ${g.recreatedCount} time(s) across ${g.ticks.size} tick(s) during idle observation`,
      evidence: {
        recreatedCount: g.recreatedCount,
        ticksAffected: g.ticks.size,
        unchangedRatio,
        sampleKeys: g.sampleKeys,
      },
      hint: 'Patch existing DOM nodes in place (keyed reconciliation) instead of replaceChildren() or innerHTML.',
    });
  }

  return findings;
}
