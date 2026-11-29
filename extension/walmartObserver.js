// Passive, privacy-first Walmart Order History observer for Forager.
// Runs on walmart.com and only inspects /orders, /my-items, or /purchase-history
// pages (including SPA route changes) to automatically save newly visible
// purchased SKUs with exact order-ID deduplication so items are never over-counted.
(() => {
  const PENDING_KEY = 'forager.pendingWalmartSync';
  const STATUS_KEY = 'forager.walmartObserverStatus';
  const SYNC_MESSAGE_TYPE = 'FORAGER_WALMART_AUTO_SYNC';
  const STATUS_MESSAGE_TYPE = 'FORAGER_WALMART_OBSERVER_STATUS';

  const REAL_ORDER_ID_RE = /^\d{8,24}$/;
  const SKIP_JSON_KEY_RE =
    /recommend|carousel|sponsor|adunit|adverts?|beacons?|trending|related|similar|recentlyviewed|browsing|upsell|crosssell|peoplealso|inspired|promoted|seo|breadcrumbs?|navigation|header|footer|savedforlater|wishlist|registry|typeahead|suggestions|cartitems?/i;
  const EXCLUDED_DOM_SELECTOR =
    'header, footer, nav, [data-testid*="carousel" i], [data-testid*="recommend" i], [data-testid*="sponsor" i], [data-testid*="ad-" i], [aria-label*="recommended" i], [aria-label*="sponsored" i], [aria-label*="carousel" i]';

  // Keyed by `${sourceKey}:${itemId}` — persists across SPA route changes so
  // frozen __NEXT_DATA__ or revisited orders are NEVER counted more than once.
  const seenObservations = new Set();
  let nextDataParsed = false;
  let debounceTimer = null;

  function isOrdersOrItemsPage(url) {
    try {
      const parsed = new URL(url);
      return /^\/(orders|my-items|purchase-history)(\/|$)/i.test(parsed.pathname);
    } catch {
      return /\/(orders|my-items|purchase-history)(\/|$|\?)/i.test(url || '');
    }
  }

  function getPageSourceKey(url) {
    try {
      const parsed = new URL(url);
      const orderMatch = parsed.pathname.match(/^\/orders\/(\d{8,24})/i);
      if (orderMatch) return orderMatch[1];
      if (/^\/my-items/i.test(parsed.pathname)) return 'page:my-items';
      return 'page:orders';
    } catch {
      return 'page:orders';
    }
  }

  function isVerificationGate() {
    const sample = `${window.location.href}\n${(document.body?.innerText || '').slice(0, 2000)}`;
    return /\/blocked|robot\s+or\s+human|verify\s+you\s+are\s+human|perimeterx|px-captcha/i.test(
      sample,
    );
  }

  function slugToName(slug) {
    try {
      return decodeURIComponent(slug).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    } catch {
      return slug.replace(/[-_]+/g, ' ').trim();
    }
  }

  function extractPackage(name) {
    const m = name.match(
      /\b(\d+(?:\.\d+)?\s*(?:fl\s*oz|oz|lb|lbs|gal|ct|count|pack|pk|qt|pt|ml|l|g|kg))\b/i,
    );
    return m ? m[1] : undefined;
  }

  function computeCount(orderIds) {
    const real = orderIds.filter((id) => REAL_ORDER_ID_RE.test(id));
    return real.length > 0 ? real.length : 1;
  }

  function findEnclosingOrderId(el, fallbackSourceKey) {
    if (REAL_ORDER_ID_RE.test(fallbackSourceKey)) return fallbackSourceKey;
    let cur = el.parentElement;
    for (let depth = 0; cur && depth < 7; depth += 1) {
      const orderLink = cur.querySelector('a[href*="/orders/"]');
      if (orderLink) {
        const href = orderLink.getAttribute('href') || '';
        const m = href.match(/\/orders\/(\d{8,24})/);
        if (m) return m[1];
      }
      cur = cur.parentElement;
    }
    return fallbackSourceKey;
  }

  function countOrderLinks() {
    const orderIds = new Set();
    document.querySelectorAll('a[href*="/orders/"]').forEach((anchor) => {
      const href = anchor.getAttribute('href') || '';
      const m = href.match(/\/orders\/(\d{8,24})/);
      if (m) orderIds.add(m[1]);
    });
    const nextScript = document.getElementById('__NEXT_DATA__');
    if (nextScript && nextScript.textContent) {
      const idRe = /"(?:orderId|displayId|groupId)"\s*:\s*"(\d{10,24})"/g;
      let match;
      while ((match = idRe.exec(nextScript.textContent)) !== null) {
        orderIds.add(match[1]);
      }
    }
    return orderIds.size;
  }

  function detectOrderIdOnObject(node) {
    for (const key of ['orderId', 'displayId', 'groupId']) {
      const val = node[key];
      if (typeof val === 'string' && REAL_ORDER_ID_RE.test(val.trim())) {
        return val.trim();
      }
    }
    if (
      typeof node.id === 'string' &&
      REAL_ORDER_ID_RE.test(node.id.trim()) &&
      ('items' in node || 'orderDate' in node || 'groups' in node || 'status' in node)
    ) {
      return node.id.trim();
    }
    return undefined;
  }

  function collectVisibleItems(pageSourceKey) {
    const byId = new Map();

    const add = (id, name, sourceKey, date) => {
      if (!id || !name) return;
      const itemId = String(id).trim();
      const cleanName = String(name).replace(/\s+/g, ' ').trim();
      if (!/^\d{5,14}$/.test(itemId) || cleanName.length < 3) return;
      const key = sourceKey || pageSourceKey;
      const prev = byId.get(itemId);
      if (!prev) {
        const ids = [key];
        byId.set(itemId, {
          walmartItemId: itemId,
          productName: cleanName,
          packageLabel: extractPackage(cleanName),
          purchaseCount: computeCount(ids),
          lastPurchasedAt: typeof date === 'string' ? date : undefined,
          orderIds: ids,
        });
      } else {
        if (cleanName.length > prev.productName.length) {
          prev.productName = cleanName;
          prev.packageLabel = prev.packageLabel || extractPackage(cleanName);
        }
        if (!prev.orderIds.includes(key)) {
          prev.orderIds.push(key);
          prev.purchaseCount = computeCount(prev.orderIds);
        }
        if (typeof date === 'string' && !prev.lastPurchasedAt) {
          prev.lastPurchasedAt = date;
        }
      }
    };

    // Next.js __NEXT_DATA__ is static from initial SSR load — parse it at most ONCE!
    if (!nextDataParsed) {
      nextDataParsed = true;
      const nextScript = document.getElementById('__NEXT_DATA__');
      if (nextScript && nextScript.textContent) {
        const walk = (node, ctxOrderId, ctxDate) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) {
            node.forEach((child) => walk(child, ctxOrderId, ctxDate));
            return;
          }
          const nextOrderId = detectOrderIdOnObject(node) || ctxOrderId;
          const nextDate =
            (typeof node.orderDate === 'string' && node.orderDate) ||
            (typeof node.lastPurchasedAt === 'string' && node.lastPurchasedAt) ||
            ctxDate;

          const id = node.usItemId || node.itemId || node.catalogItemId || node.productId;
          const name =
            (typeof node.productName === 'string' && node.productName) ||
            (typeof node.name === 'string' && node.name) ||
            (node.productInfo && typeof node.productInfo.name === 'string'
              ? node.productInfo.name
              : '');
          if (id && name) {
            add(id, name, nextOrderId || pageSourceKey, nextDate);
          }

          Object.entries(node).forEach(([k, val]) => {
            if (SKIP_JSON_KEY_RE.test(k)) return;
            if (val && typeof val === 'object') walk(val, nextOrderId, nextDate);
          });
        };

        try {
          walk(JSON.parse(nextScript.textContent), undefined, undefined);
        } catch {
          // Ignore non-JSON script content
        }
      }
    }

    // Standard product links outside header/footer/nav/carousels/recommendations
    document.querySelectorAll('a[href*="/ip/"]').forEach((anchor) => {
      if (anchor.closest(EXCLUDED_DOM_SELECTOR)) return;
      const href = anchor.getAttribute('href') || '';
      const withSlug = href.match(/\/ip\/([^/?#]+)\/(\d{5,14})/);
      const bareId = !withSlug ? href.match(/\/ip\/(\d{5,14})(?:[/?#]|$)/) : null;
      const itemId = withSlug ? withSlug[2] : bareId ? bareId[1] : null;
      if (!itemId) return;

      const imgAlt = anchor.querySelector('img')?.getAttribute('alt') || '';
      const aria = anchor.getAttribute('aria-label') || '';
      const text = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
      const rawName =
        (text.length >= 4 && text) ||
        (aria.length >= 4 && aria) ||
        (imgAlt.length >= 4 && imgAlt) ||
        (withSlug ? slugToName(withSlug[1]) : '');
      if (rawName) {
        const orderKey = findEnclosingOrderId(anchor, pageSourceKey);
        add(itemId, rawName, orderKey);
      }
    });

    // Elements tagged with Walmart item ID data attributes outside carousels/ads
    document.querySelectorAll('[data-item-id], [data-us-item-id]').forEach((el) => {
      if (el.closest(EXCLUDED_DOM_SELECTOR)) return;
      const itemId = el.getAttribute('data-us-item-id') || el.getAttribute('data-item-id') || '';
      if (!/^\d{5,14}$/.test(itemId)) return;
      const imgAlt = el.querySelector('img')?.getAttribute('alt') || '';
      const heading = el.querySelector('h1,h2,h3,h4,a,span')?.textContent || '';
      const name = (imgAlt.length >= 4 ? imgAlt : heading).replace(/\s+/g, ' ').trim();
      if (name.length >= 4) {
        const orderKey = findEnclosingOrderId(el, pageSourceKey);
        add(itemId, name, orderKey);
      }
    });

    return Array.from(byId.values());
  }

  async function publishStatus(status) {
    try {
      if (chrome.storage && chrome.storage.local) {
        await chrome.storage.local.set({ [STATUS_KEY]: status });
      }
    } catch {
      // Ignore storage errors if extension reloaded
    }
    try {
      chrome.runtime.sendMessage({ type: STATUS_MESSAGE_TYPE, status }, () => {
        // Ignore if Side Panel is closed
      });
    } catch {
      // Ignore
    }
  }

  async function flushNewItems() {
    const currentUrl = window.location.href;
    if (!isOrdersOrItemsPage(currentUrl)) return;

    if (isVerificationGate()) {
      await publishStatus({
        state: 'verification_gate',
        url: currentUrl,
        pathname: window.location.pathname,
        visibleItemCount: 0,
        newItemCount: 0,
        orderLinksCount: 0,
        updatedAt: new Date().toISOString(),
      });
      return;
    }

    const pageSourceKey = getPageSourceKey(currentUrl);
    const allItems = collectVisibleItems(pageSourceKey);
    const orderLinksCount = countOrderLinks();

    // Only send items that have at least one unseen (orderKey, itemId) observation
    const freshItems = [];
    for (const item of allItems) {
      const ids = Array.isArray(item.orderIds) && item.orderIds.length > 0 ? item.orderIds : [pageSourceKey];
      const newIds = ids.filter((oid) => !seenObservations.has(`${oid}:${item.walmartItemId}`));
      if (newIds.length > 0) {
        newIds.forEach((oid) => seenObservations.add(`${oid}:${item.walmartItemId}`));
        freshItems.push({
          ...item,
          orderIds: ids,
          purchaseCount: computeCount(ids),
        });
      }
    }

    if (freshItems.length > 0) {
      // Merge idempotently into chrome.storage.local via orderIds union
      try {
        if (chrome.storage && chrome.storage.local) {
          const stored = await chrome.storage.local.get([PENDING_KEY]);
          const existing = Array.isArray(stored[PENDING_KEY]) ? stored[PENDING_KEY] : [];
          const map = new Map();
          existing.forEach((item) => {
            if (item && item.walmartItemId) map.set(item.walmartItemId, item);
          });
          freshItems.forEach((item) => {
            const prev = map.get(item.walmartItemId);
            if (!prev) {
              map.set(item.walmartItemId, item);
            } else {
              const mergedIds = Array.from(
                new Set([
                  ...(Array.isArray(prev.orderIds) ? prev.orderIds : []),
                  ...(Array.isArray(item.orderIds) ? item.orderIds : []),
                ]),
              );
              map.set(item.walmartItemId, {
                ...prev,
                productName:
                  item.productName.length > prev.productName.length
                    ? item.productName
                    : prev.productName,
                orderIds: mergedIds,
                purchaseCount: computeCount(mergedIds),
              });
            }
          });
          await chrome.storage.local.set({ [PENDING_KEY]: Array.from(map.values()) });
        }
      } catch {
        // Ignore storage errors if extension reloaded
      }

      // Notify the Side Panel immediately if it's currently open
      try {
        chrome.runtime.sendMessage({ type: SYNC_MESSAGE_TYPE, items: freshItems }, () => {
          // Ignore if Side Panel is currently closed
        });
      } catch {
        // Ignore
      }
    }

    await publishStatus({
      state: allItems.length > 0 ? 'captured' : 'watching',
      url: currentUrl,
      pathname: window.location.pathname,
      visibleItemCount: allItems.length,
      newItemCount: freshItems.length,
      orderLinksCount,
      updatedAt: new Date().toISOString(),
    });
  }

  function scheduleScan() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void flushNewItems();
    }, 900);
  }

  // Detect SPA route changes on walmart.com
  const origPushState = history.pushState;
  history.pushState = function (...args) {
    const result = origPushState.apply(this, args);
    scheduleScan();
    return result;
  };
  window.addEventListener('popstate', scheduleScan);

  scheduleScan();
  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
