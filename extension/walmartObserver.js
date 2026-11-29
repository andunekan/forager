// Passive, privacy-first Walmart Order History observer for Forager.
// Runs on walmart.com and only inspects /orders, /my-items, or /purchase-history
// pages (including SPA route changes) to automatically save newly visible
// purchased SKUs with exact order-ID deduplication, purchase dates, and unit prices.
(() => {
  const PENDING_KEY = 'forager.pendingWalmartSync';
  const STATUS_KEY = 'forager.walmartObserverStatus';
  const DISCOVERED_ORDERS_KEY = 'forager.walmartDiscoveredOrders';
  const SCANNED_ORDERS_KEY = 'forager.walmartScannedOrderIds';
  const SYNC_MESSAGE_TYPE = 'FORAGER_WALMART_AUTO_SYNC';
  const STATUS_MESSAGE_TYPE = 'FORAGER_WALMART_OBSERVER_STATUS';

  const REAL_ORDER_ID_RE = /^\d{8,24}$/;
  const DATE_TEXT_RE =
    /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4})\b/i;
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

  function parsePrice(raw) {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw <= 0 || raw > 5000) return undefined;
      return Math.round(raw * 100) / 100;
    }
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/,/g, '').trim();
      const match = cleaned.match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
      if (!match) return undefined;
      const num = Number.parseFloat(match[1]);
      if (!Number.isFinite(num) || num <= 0 || num > 5000) return undefined;
      return Math.round(num * 100) / 100;
    }
    if (raw && typeof raw === 'object') {
      return (
        parsePrice(raw.value) ??
        parsePrice(raw.price) ??
        parsePrice(raw.amount) ??
        parsePrice(raw.priceString) ??
        parsePrice(raw.displayValue)
      );
    }
    return undefined;
  }

  function extractPriceFromNode(node) {
    const info = node.priceInfo && typeof node.priceInfo === 'object' ? node.priceInfo : null;
    const direct =
      parsePrice(node.lastPrice) ??
      parsePrice(node.unitPrice) ??
      parsePrice(node.itemPrice) ??
      parsePrice(node.currentPrice) ??
      (info
        ? parsePrice(info.unitPrice) ?? parsePrice(info.itemPrice) ?? parsePrice(info.currentPrice)
        : undefined);
    if (direct !== undefined) return direct;

    const line =
      (info ? parsePrice(info.linePrice) : undefined) ??
      parsePrice(node.linePrice) ??
      parsePrice(node.price);
    if (line === undefined) return undefined;

    const qty = Math.max(1, parseInt(String(node.quantity || node.qty || 1), 10) || 1);
    if (qty > 1 && ((info && info.linePrice !== undefined) || node.linePrice !== undefined)) {
      return Math.round((line / qty) * 100) / 100;
    }
    return line;
  }

  function extractPriceNearElement(el) {
    let cur = el;
    for (let depth = 0; cur && depth < 4; depth += 1) {
      const priceEl = cur.querySelector('[data-automation-id*="price" i], [itemprop="price"]');
      if (priceEl) {
        const parsed = parsePrice(priceEl.getAttribute('content') || priceEl.textContent || '');
        if (parsed !== undefined) return parsed;
      }
      const text = (cur.textContent || '').trim();
      if (text.length <= 240) {
        const dollarMatch = text.match(/\$\s*(\d+(?:\.\d{2})?)/);
        if (dollarMatch) {
          const parsed = parsePrice(dollarMatch[1]);
          if (parsed !== undefined) return parsed;
        }
      }
      cur = cur.parentElement;
    }
    return undefined;
  }

  function extractPageFallbackDate() {
    const sample = (document.body?.innerText || '').slice(0, 4000);
    const m = sample.match(
      /\b(?:ordered|purchased|placed|delivered|picked\s*up)\s+(?:on\s+)?([A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4})\b/i,
    );
    if (!m) return undefined;
    const ms = Date.parse(m[1]);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString().slice(0, 10);
  }

  function normalizeDateDay(raw) {
    if (!raw || typeof raw !== 'string') return undefined;
    const ms = Date.parse(raw.trim());
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString().slice(0, 10);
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

  function findDateNearElement(el) {
    let cur = el;
    for (let depth = 0; cur && depth < 6; depth += 1) {
      const text = (cur.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length > 0 && text.length <= 420) {
        const m = text.match(DATE_TEXT_RE);
        if (m) {
          const normalized = normalizeDateDay(m[1]);
          if (normalized) return normalized;
        }
      }
      cur = cur.parentElement;
    }
    return undefined;
  }

  function extractDiscoveredOrders(pageSourceKey) {
    const byId = new Map();
    const record = (orderId, orderDate) => {
      if (!orderId || !REAL_ORDER_ID_RE.test(orderId)) return;
      const cleanDate = normalizeDateDay(orderDate);
      const prev = byId.get(orderId);
      if (!prev) {
        byId.set(orderId, { orderId, orderDate: cleanDate });
      } else if (cleanDate && (!prev.orderDate || cleanDate > prev.orderDate)) {
        byId.set(orderId, { orderId, orderDate: cleanDate });
      }
    };

    if (REAL_ORDER_ID_RE.test(pageSourceKey)) {
      record(pageSourceKey, extractPageFallbackDate());
    }

    document.querySelectorAll('a[href*="/orders/"]').forEach((anchor) => {
      if (anchor.closest(EXCLUDED_DOM_SELECTOR)) return;
      const href = anchor.getAttribute('href') || '';
      const m = href.match(/\/orders\/(\d{8,24})/);
      if (m) {
        record(m[1], findDateNearElement(anchor));
      }
    });

    const nextScript = document.getElementById('__NEXT_DATA__');
    if (nextScript && nextScript.textContent) {
      try {
        const walkOrders = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) {
            node.forEach(walkOrders);
            return;
          }
          const oid = detectOrderIdOnObject(node);
          if (oid) {
            record(oid, detectOrderDateOnObject(node));
          }
          Object.entries(node).forEach(([k, val]) => {
            if (SKIP_JSON_KEY_RE.test(k)) return;
            if (val && typeof val === 'object') walkOrders(val);
          });
        };
        walkOrders(JSON.parse(nextScript.textContent));
      } catch {
        const idRe = /"(?:orderId|displayId|groupId)"\s*:\s*"(\d{10,24})"/g;
        let match;
        while ((match = idRe.exec(nextScript.textContent)) !== null) {
          record(match[1], undefined);
        }
      }
    }

    return Array.from(byId.values());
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

  function detectOrderDateOnObject(node) {
    for (const key of [
      'orderDate',
      'createdDate',
      'purchaseDate',
      'placedDate',
      'deliveredDate',
      'fulfillmentDate',
      'lastPurchasedAt',
    ]) {
      const normalized = normalizeDateDay(node[key]);
      if (normalized) return normalized;
    }
    return undefined;
  }

  function collectVisibleItems(pageSourceKey) {
    const byId = new Map();
    const pageFallbackDate = REAL_ORDER_ID_RE.test(pageSourceKey)
      ? extractPageFallbackDate()
      : undefined;

    const add = (id, name, sourceKey, date, price) => {
      if (!id || !name) return;
      const itemId = String(id).trim();
      const cleanName = String(name).replace(/\s+/g, ' ').trim();
      if (!/^\d{5,14}$/.test(itemId) || cleanName.length < 3) return;
      const key = sourceKey || pageSourceKey;
      const cleanDate = normalizeDateDay(date) || pageFallbackDate;
      const cleanPrice = parsePrice(price);
      const prev = byId.get(itemId);
      if (!prev) {
        const ids = [key];
        const dates = cleanDate ? [cleanDate] : [];
        byId.set(itemId, {
          walmartItemId: itemId,
          productName: cleanName,
          packageLabel: extractPackage(cleanName),
          purchaseCount: computeCount(ids),
          lastPrice: cleanPrice,
          lastPurchasedAt: cleanDate,
          purchaseDates: dates.length > 0 ? dates : undefined,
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
        if (cleanDate) {
          const set = new Set(prev.purchaseDates || []);
          set.add(cleanDate);
          const sorted = Array.from(set).sort();
          prev.purchaseDates = sorted;
          prev.lastPurchasedAt = sorted[sorted.length - 1];
        }
        if (cleanPrice !== undefined && prev.lastPrice === undefined) {
          prev.lastPrice = cleanPrice;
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
          const nextDate = detectOrderDateOnObject(node) || ctxDate;

          const id = node.usItemId || node.itemId || node.catalogItemId || node.productId;
          const name =
            (typeof node.productName === 'string' && node.productName) ||
            (typeof node.name === 'string' && node.name) ||
            (node.productInfo && typeof node.productInfo.name === 'string'
              ? node.productInfo.name
              : '');
          if (id && name) {
            add(id, name, nextOrderId || pageSourceKey, nextDate, extractPriceFromNode(node));
          }

          Object.entries(node).forEach(([k, val]) => {
            if (SKIP_JSON_KEY_RE.test(k)) return;
            if (val && typeof val === 'object') walk(val, nextOrderId, nextDate);
          });
        };

        try {
          walk(JSON.parse(nextScript.textContent), undefined, pageFallbackDate);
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
        const price = extractPriceNearElement(anchor);
        add(itemId, rawName, orderKey, pageFallbackDate, price);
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
        const price = extractPriceNearElement(el);
        add(itemId, name, orderKey, pageFallbackDate, price);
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
    const discoveredOrders = extractDiscoveredOrders(pageSourceKey);
    const orderLinksCount = discoveredOrders.length;
    const activeOrderId = REAL_ORDER_ID_RE.test(pageSourceKey) ? pageSourceKey : undefined;
    const pageHasRenderedContent =
      allItems.length > 0 || (document.body?.innerText || '').trim().length > 200;
    const completedOrderId =
      activeOrderId && (allItems.length > 0 || (document.readyState === 'complete' && pageHasRenderedContent))
        ? activeOrderId
        : undefined;

    // Persist discovered orders & scanned order IDs so progress survives even when the Side Panel is closed
    try {
      if (chrome.storage && chrome.storage.local && (discoveredOrders.length > 0 || completedOrderId)) {
        const stored = await chrome.storage.local.get([DISCOVERED_ORDERS_KEY, SCANNED_ORDERS_KEY]);
        const existingOrders = Array.isArray(stored[DISCOVERED_ORDERS_KEY])
          ? stored[DISCOVERED_ORDERS_KEY]
          : [];
        const orderMap = new Map();
        existingOrders.forEach((entry) => {
          if (entry && REAL_ORDER_ID_RE.test(entry.orderId)) {
            orderMap.set(entry.orderId, entry);
          }
        });
        discoveredOrders.forEach((entry) => {
          const prev = orderMap.get(entry.orderId);
          if (!prev) {
            orderMap.set(entry.orderId, entry);
          } else if (entry.orderDate && (!prev.orderDate || entry.orderDate > prev.orderDate)) {
            orderMap.set(entry.orderId, { ...prev, orderDate: entry.orderDate });
          }
        });

        const existingScanned = Array.isArray(stored[SCANNED_ORDERS_KEY])
          ? stored[SCANNED_ORDERS_KEY]
          : [];
        const scannedSet = new Set(existingScanned.filter((id) => REAL_ORDER_ID_RE.test(id)));
        if (completedOrderId) {
          scannedSet.add(completedOrderId);
        }

        await chrome.storage.local.set({
          [DISCOVERED_ORDERS_KEY]: Array.from(orderMap.values()).slice(0, 250),
          [SCANNED_ORDERS_KEY]: Array.from(scannedSet),
        });
      }
    } catch {
      // Ignore storage errors if extension reloaded
    }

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
              const mergedDates = Array.from(
                new Set([
                  ...(Array.isArray(prev.purchaseDates) ? prev.purchaseDates : []),
                  ...(Array.isArray(item.purchaseDates) ? item.purchaseDates : []),
                ]),
              ).sort();
              map.set(item.walmartItemId, {
                ...prev,
                productName:
                  item.productName.length > prev.productName.length
                    ? item.productName
                    : prev.productName,
                lastPrice: item.lastPrice ?? prev.lastPrice,
                lastPurchasedAt:
                  mergedDates.length > 0
                    ? mergedDates[mergedDates.length - 1]
                    : item.lastPurchasedAt || prev.lastPurchasedAt,
                purchaseDates: mergedDates.length > 0 ? mergedDates : undefined,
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
      discoveredOrders,
      activeOrderId,
      completedOrderId,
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
