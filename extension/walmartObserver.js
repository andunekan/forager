// Passive, privacy-first Walmart Order History observer for Forager.
// Runs on walmart.com and only inspects /orders, /my-items, or /purchase-history
// pages (including SPA route changes) to automatically save newly visible
// purchased SKUs and publish live reading status to the Forager Side Panel.
(() => {
  const PENDING_KEY = 'forager.pendingWalmartSync';
  const STATUS_KEY = 'forager.walmartObserverStatus';
  const SYNC_MESSAGE_TYPE = 'FORAGER_WALMART_AUTO_SYNC';
  const STATUS_MESSAGE_TYPE = 'FORAGER_WALMART_OBSERVER_STATUS';

  const seenOnPage = new Set();
  let lastTrackedUrl = '';
  let debounceTimer = null;

  function isOrdersOrItemsPage(url) {
    try {
      const parsed = new URL(url);
      return /^\/(orders|my-items|purchase-history)(\/|$)/i.test(parsed.pathname);
    } catch {
      return /\/(orders|my-items|purchase-history)(\/|$|\?)/i.test(url || '');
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

  function collectVisibleItems() {
    const byId = new Map();

    const add = (id, name, qty, date) => {
      if (!id || !name) return;
      const itemId = String(id).trim();
      const cleanName = String(name).replace(/\s+/g, ' ').trim();
      if (!/^\d{5,14}$/.test(itemId) || cleanName.length < 3) return;
      const prev = byId.get(itemId);
      if (!prev) {
        byId.set(itemId, {
          walmartItemId: itemId,
          productName: cleanName,
          packageLabel: extractPackage(cleanName),
          purchaseCount: Math.max(1, parseInt(String(qty || 1), 10) || 1),
          lastPurchasedAt: typeof date === 'string' ? date : undefined,
        });
      } else if (cleanName.length > prev.productName.length) {
        prev.productName = cleanName;
        prev.packageLabel = prev.packageLabel || extractPackage(cleanName);
      }
    };

    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const id = node.usItemId || node.itemId || node.catalogItemId || node.productId;
      const name =
        (typeof node.productName === 'string' && node.productName) ||
        (typeof node.name === 'string' && node.name) ||
        (node.productInfo && typeof node.productInfo.name === 'string'
          ? node.productInfo.name
          : '');
      if (id && name) {
        add(id, name, node.quantity || node.qty || 1, node.orderDate || node.lastPurchasedAt);
      }
      Object.values(node).forEach((val) => {
        if (val && typeof val === 'object') walk(val);
      });
    };

    const nextScript = document.getElementById('__NEXT_DATA__');
    if (nextScript && nextScript.textContent) {
      try {
        walk(JSON.parse(nextScript.textContent));
      } catch {
        // Ignore non-JSON script content
      }
    }

    // Standard product links: /ip/<slug>/<id> or /ip/<id>
    document.querySelectorAll('a[href*="/ip/"]').forEach((anchor) => {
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
        add(itemId, rawName, 1);
      }
    });

    // Elements tagged with Walmart item ID data attributes
    document.querySelectorAll('[data-item-id], [data-us-item-id]').forEach((el) => {
      const itemId = el.getAttribute('data-us-item-id') || el.getAttribute('data-item-id') || '';
      if (!/^\d{5,14}$/.test(itemId)) return;
      const imgAlt = el.querySelector('img')?.getAttribute('alt') || '';
      const heading = el.querySelector('h1,h2,h3,h4,a,span')?.textContent || '';
      const name = (imgAlt.length >= 4 ? imgAlt : heading).replace(/\s+/g, ' ').trim();
      if (name.length >= 4) {
        add(itemId, name, 1);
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

    if (currentUrl !== lastTrackedUrl) {
      lastTrackedUrl = currentUrl;
      seenOnPage.clear();
    }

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

    const allItems = collectVisibleItems();
    const orderLinksCount = countOrderLinks();
    const freshItems = allItems.filter((item) => !seenOnPage.has(item.walmartItemId));

    if (freshItems.length > 0) {
      freshItems.forEach((item) => seenOnPage.add(item.walmartItemId));

      // Persist in chrome.storage.local in case the Forager Side Panel isn't open right now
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
              map.set(item.walmartItemId, {
                ...prev,
                productName:
                  item.productName.length > prev.productName.length
                    ? item.productName
                    : prev.productName,
                purchaseCount: (prev.purchaseCount || 1) + (item.purchaseCount || 1),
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
