// Passive, privacy-first Walmart Order History observer for Forager.
// Runs only when the user opens walmart.com/orders or walmart.com/my-items
// and automatically saves newly visible purchased SKUs for the Forager Side Panel.
(() => {
  const PENDING_KEY = 'forager.pendingWalmartSync';
  const MESSAGE_TYPE = 'FORAGER_WALMART_AUTO_SYNC';
  const seenOnPage = new Set();
  let debounceTimer = null;

  function slugToName(slug) {
    try {
      return decodeURIComponent(slug).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    } catch {
      return slug.replace(/[-_]+/g, ' ').trim();
    }
  }

  function extractPackage(name) {
    const m = name.match(/\b(\d+(?:\.\d+)?\s*(?:fl\s*oz|oz|lb|lbs|gal|ct|count|pack|pk|qt|pt|ml|l|g|kg))\b/i);
    return m ? m[1] : undefined;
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
        (node.productInfo && typeof node.productInfo.name === 'string' ? node.productInfo.name : '');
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

    document.querySelectorAll('a[href*="/ip/"]').forEach((anchor) => {
      const href = anchor.getAttribute('href') || '';
      const match = href.match(/\/ip\/([^/?#]+)\/(\d{5,14})/);
      if (!match) return;
      const text = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
      const name = text.length >= 4 ? text : slugToName(match[1]);
      add(match[2], name, 1);
    });

    return Array.from(byId.values());
  }

  async function flushNewItems() {
    const allItems = collectVisibleItems();
    const freshItems = allItems.filter((item) => !seenOnPage.has(item.walmartItemId));
    if (freshItems.length === 0) return;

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
      chrome.runtime.sendMessage({ type: MESSAGE_TYPE, items: freshItems }, () => {
        // Ignore if Side Panel is currently closed
      });
    } catch {
      // Ignore
    }
  }

  function scheduleScan() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void flushNewItems();
    }, 1200);
  }

  scheduleScan();
  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
