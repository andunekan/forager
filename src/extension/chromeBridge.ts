import { parseRecipeFromHtml } from '../domain/importers';
import {
  mergePurchaseHistory,
  mergeSyncedPurchaseHistory,
  parseWalmartOrdersHtml,
  parseWalmartOrdersPageSinglePass,
  type WalmartPurchaseItem,
} from '../domain/walmartOrderHistory';
import type { Recipe } from '../types/recipe';

interface ChromeTab {
  id?: number;
  url?: string;
}

interface ChromeExecuteResult<T> {
  result?: T;
}

interface ChromeApi {
  runtime?: {
    id?: string;
    getURL?: (path: string) => string;
    onMessage?: {
      addListener: (fn: (message: unknown) => void) => void;
      removeListener: (fn: (message: unknown) => void) => void;
    };
  };
  storage?: {
    local?: {
      get: (keys: string[]) => Promise<Record<string, unknown>>;
      remove: (keys: string[]) => Promise<void>;
    };
  };
  tabs?: {
    query: (queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
      url?: string;
    }) => Promise<ChromeTab[]>;
    create: (createProperties: { url: string; active?: boolean }) => Promise<ChromeTab>;
    onActivated?: {
      addListener: (fn: () => void) => void;
      removeListener: (fn: () => void) => void;
    };
    onUpdated?: {
      addListener: (fn: (tabId: number, changeInfo: { status?: string; url?: string }) => void) => void;
      removeListener: (fn: (tabId: number, changeInfo: { status?: string; url?: string }) => void) => void;
    };
  };
  scripting?: {
    executeScript: <T, A extends unknown[] = []>(injection: {
      target: { tabId: number };
      func: (...args: A) => T | Promise<T>;
      args?: A;
    }) => Promise<Array<ChromeExecuteResult<T>>>;
  };
}

export const PENDING_WALMART_SYNC_KEY = 'forager.pendingWalmartSync';
export const WALMART_AUTO_SYNC_MESSAGE = 'FORAGER_WALMART_AUTO_SYNC';
export const WALMART_OBSERVER_STATUS_KEY = 'forager.walmartObserverStatus';
export const WALMART_OBSERVER_STATUS_MESSAGE = 'FORAGER_WALMART_OBSERVER_STATUS';

export interface WalmartObserverStatus {
  state: 'captured' | 'watching' | 'verification_gate' | 'idle';
  url?: string;
  pathname?: string;
  visibleItemCount: number;
  newItemCount?: number;
  orderLinksCount?: number;
  updatedAt?: string;
  activeTabUrl?: string;
  onWalmartOrdersPage?: boolean;
}

function getChromeApi(): ChromeApi | undefined {
  return (globalThis as unknown as { chrome?: ChromeApi }).chrome;
}

export function isChromeExtension(): boolean {
  const api = getChromeApi();
  return Boolean(api?.runtime?.id && api?.tabs?.query && api?.scripting?.executeScript);
}

export async function openExtensionFullTab(): Promise<void> {
  const api = getChromeApi();
  if (!api?.tabs || !api?.runtime?.getURL) return;
  await api.tabs.create({ url: api.runtime.getURL('index.html'), active: true });
}

export async function openWalmartOrdersTab(): Promise<void> {
  const api = getChromeApi();
  const url = 'https://www.walmart.com/orders';
  if (api?.tabs?.create) {
    await api.tabs.create({ url, active: true });
  } else if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function importRecipeFromActiveTab(): Promise<{
  recipe?: Recipe;
  error?: string;
}> {
  const api = getChromeApi();
  if (!api?.tabs || !api?.scripting) {
    return { error: 'Open Forager as a browser extension to save directly from your current tab.' };
  }

  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
      return { error: 'Open a recipe webpage in your active tab first.' };
    }

    const results = await api.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        html: document.documentElement.outerHTML,
        url: window.location.href,
      }),
    });

    const payload = results[0]?.result;
    if (!payload?.html) {
      return { error: 'Could not read that page.' };
    }

    const recipe = parseRecipeFromHtml(payload.html, payload.url || tab.url);
    if (!recipe) {
      return { error: 'No structured recipe found on this tab.' };
    }

    return { recipe };
  } catch {
    return { error: 'Browser prevented reading this page. Try pasting the URL or recipe text instead.' };
  }
}

export async function syncWalmartOrdersFromActiveTab(): Promise<{
  items: WalmartPurchaseItem[];
  error?: string;
}> {
  const api = getChromeApi();
  if (!api?.tabs || !api?.scripting) {
    return {
      items: [],
      error: 'Open Forager as a browser extension to sync directly from a Walmart tab.',
    };
  }

  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || !/https?:\/\/(?:www\.)?walmart\.com/i.test(tab.url)) {
      return {
        items: [],
        error: 'Open walmart.com/orders or walmart.com/my-items in your active tab first, then click Sync.',
      };
    }

    const results = await api.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        html: document.documentElement.outerHTML,
      }),
    });

    const html = results[0]?.result?.html;
    if (!html) {
      return { items: [], error: 'Could not read items from this Walmart tab.' };
    }

    const items = parseWalmartOrdersHtml(html);
    if (items.length === 0) {
      return {
        items: [],
        error: 'No purchased items visible yet — scroll your Walmart orders page and click Sync again.',
      };
    }

    return { items };
  } catch {
    return {
      items: [],
      error: 'Could not access the active Walmart tab. Make sure you are on walmart.com/orders.',
    };
  }
}

export interface FullWalmartSyncResult {
  items: WalmartPurchaseItem[];
  pagesScanned: number;
  stoppedByVerification: boolean;
  error?: string;
}

/**
 * Reads the user's open walmart.com tab (Purchase History or My Items) AND
 * fetches recent individual order pages + /my-items using their existing
 * authenticated browser session. Stops immediately if Walmart presents any
 * human-verification or CAPTCHA gate.
 */
export async function syncFullWalmartOrderHistory(options?: {
  maxOrders?: number;
}): Promise<FullWalmartSyncResult> {
  const api = getChromeApi();
  if (!api?.tabs || !api?.scripting) {
    return {
      items: [],
      pagesScanned: 0,
      stoppedByVerification: false,
      error: 'Open Forager as a browser extension to scan your Walmart order history.',
    };
  }

  const maxOrders = Math.max(1, Math.min(20, options?.maxOrders ?? 12));

  try {
    const activeTabs = await api.tabs.query({ active: true, currentWindow: true });
    let targetTab = activeTabs.find(
      (t) => t.id && t.url && /https?:\/\/(?:www\.)?walmart\.com/i.test(t.url),
    );

    if (!targetTab) {
      const walmartTabs = await api.tabs.query({ url: 'https://www.walmart.com/*' });
      targetTab = walmartTabs.find((t) => t.id && /\/(orders|my-items)/i.test(t.url || '')) ?? walmartTabs[0];
    }

    if (!targetTab?.id) {
      return {
        items: [],
        pagesScanned: 0,
        stoppedByVerification: false,
        error: 'Open walmart.com/orders first, sign in to Walmart, then click Scan my Walmart history.',
      };
    }

    const results = await api.scripting.executeScript({
      target: { tabId: targetTab.id },
      args: [maxOrders],
      func: async (orderLimit: number) => {
        const currentHtml = document.documentElement.outerHTML;
        const currentPath = window.location.pathname || '/orders';
        const pages: Array<{ path: string; html: string }> = [
          { path: currentPath, html: currentHtml },
        ];
        let stoppedByVerification = false;

        const isVerificationGate = (html: string, url: string) =>
          /\/blocked|robot\s+or\s+human|verify\s+you\s+are\s+human|perimeterx|px-captcha/i.test(
            `${url}\n${html.slice(0, 6000)}`,
          );

        if (isVerificationGate(currentHtml, window.location.href)) {
          return { pages: [], stoppedByVerification: true };
        }

        // Collect recent order detail paths visible on the page
        const orderPaths = new Set<string>();
        document.querySelectorAll('a[href*="/orders/"]').forEach((a) => {
          const href = a.getAttribute('href') || '';
          const m = href.match(/\/orders\/(\d{10,22})/);
          if (m) orderPaths.add(`/orders/${m[1]}`);
        });

        const nextData = document.getElementById('__NEXT_DATA__')?.textContent || '';
        const idRe = /"(?:orderId|displayId|groupId)"\s*:\s*"(\d{10,22})"/g;
        let idMatch: RegExpExecArray | null;
        while ((idMatch = idRe.exec(nextData)) !== null) {
          orderPaths.add(`/orders/${idMatch[1]}`);
        }

        // Fetch Buy It Again (/my-items) + recent individual order detail pages
        const targets: string[] = [];
        if (!currentPath.startsWith('/my-items')) {
          targets.push('/my-items');
        }
        for (const path of Array.from(orderPaths).slice(0, orderLimit)) {
          if (path !== currentPath) {
            targets.push(path);
          }
        }

        for (const path of targets) {
          try {
            const resp = await fetch(path, {
              credentials: 'include',
              headers: { Accept: 'text/html,application/xhtml+xml' },
            });
            if (resp.status === 403 || resp.status === 429) {
              stoppedByVerification = true;
              break;
            }
            if (!resp.ok) continue;
            const html = await resp.text();
            if (isVerificationGate(html, resp.url)) {
              stoppedByVerification = true;
              break;
            }
            if (html.length > 500) {
              pages.push({ path, html });
            }
          } catch {
            // Stop gracefully on network interruption
            break;
          }
        }

        return { pages, stoppedByVerification };
      },
    });

    const payload = results[0]?.result as
      | {
          pages?: Array<{ path: string; html: string }>;
          pagesHtml?: string[];
          stoppedByVerification: boolean;
        }
      | undefined;

    if (!payload) {
      return {
        items: [],
        pagesScanned: 0,
        stoppedByVerification: false,
        error: 'Could not read your Walmart tab. Make sure you are signed in on walmart.com/orders.',
      };
    }

    const deriveSourceKey = (path: string): string => {
      const orderMatch = path.match(/\/orders\/(\d{8,24})/i);
      if (orderMatch) return orderMatch[1];
      if (/\/my-items/i.test(path)) return 'page:my-items';
      return 'page:orders';
    };

    let merged: WalmartPurchaseItem[] = [];
    let pagesScanned = 0;

    if (Array.isArray(payload.pages)) {
      pagesScanned = payload.pages.length;
      for (const page of payload.pages) {
        const sourceKey = deriveSourceKey(page.path);
        const pageItems = parseWalmartOrdersPageSinglePass(page.html, sourceKey);
        merged = mergeSyncedPurchaseHistory(merged, pageItems);
      }
    } else if (Array.isArray(payload.pagesHtml)) {
      pagesScanned = payload.pagesHtml.length;
      for (const html of payload.pagesHtml) {
        const pageItems = parseWalmartOrdersPageSinglePass(html);
        merged = mergePurchaseHistory(merged, pageItems);
      }
    }

    if (merged.length === 0) {
      return {
        items: [],
        pagesScanned,
        stoppedByVerification: payload.stoppedByVerification,
        error: payload.stoppedByVerification
          ? 'Walmart asked for human verification — complete it in your Walmart tab, scroll your orders, and scan again.'
          : 'No purchased items found yet — scroll your Walmart orders or open an order and try again.',
      };
    }

    return {
      items: merged,
      pagesScanned,
      stoppedByVerification: payload.stoppedByVerification,
    };
  } catch {
    return {
      items: [],
      pagesScanned: 0,
      stoppedByVerification: false,
      error: 'Could not access your Walmart tab. Open walmart.com/orders and try again.',
    };
  }
}

/**
 * Subscribes to passive Walmart order captures sent by `walmartObserver.js`
 * while the user scrolls through walmart.com/orders or walmart.com/my-items,
 * and drains any items captured while the Side Panel was closed.
 */
export function subscribeAutoSyncedWalmartOrders(
  onItems: (items: WalmartPurchaseItem[]) => void,
): () => void {
  const api = getChromeApi();
  if (!api?.runtime?.id) return () => {};

  // 1. Drain any pending captures saved while the Side Panel was closed
  if (api.storage?.local?.get) {
    void api.storage.local
      .get([PENDING_WALMART_SYNC_KEY])
      .then((data) => {
        const pending = data[PENDING_WALMART_SYNC_KEY];
        if (Array.isArray(pending) && pending.length > 0) {
          onItems(pending as WalmartPurchaseItem[]);
          void api.storage?.local?.remove([PENDING_WALMART_SYNC_KEY]);
        }
      })
      .catch(() => {
        // Ignore storage read errors
      });
  }

  // 2. Listen for live captures as the user browses Walmart orders
  const listener = (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const msg = message as { type?: string; items?: WalmartPurchaseItem[] };
    if (msg.type === WALMART_AUTO_SYNC_MESSAGE && Array.isArray(msg.items) && msg.items.length > 0) {
      onItems(msg.items);
      void api.storage?.local?.remove([PENDING_WALMART_SYNC_KEY]).catch(() => {});
    }
  };

  api.runtime.onMessage?.addListener(listener);
  return () => {
    api.runtime?.onMessage?.removeListener(listener);
  };
}

function isWalmartOrdersUrl(url?: string): boolean {
  if (!url) return false;
  return /https?:\/\/(?:www\.)?walmart\.com\/(orders|my-items|purchase-history)(\/|$|\?)/i.test(url);
}

/**
 * Inspects the active browser tab + the latest telemetry written by
 * `walmartObserver.js` so the Orders view can display clear live reading status.
 */
export async function getWalmartObserverStatus(): Promise<WalmartObserverStatus> {
  const api = getChromeApi();
  if (!api?.runtime?.id) {
    return { state: 'idle', visibleItemCount: 0, onWalmartOrdersPage: false };
  }

  let activeTabUrl: string | undefined;
  try {
    if (api.tabs?.query) {
      const [activeTab] = await api.tabs.query({ active: true, currentWindow: true });
      activeTabUrl = activeTab?.url;
    }
  } catch {
    // Ignore tab query errors
  }

  const onWalmartOrdersPage = isWalmartOrdersUrl(activeTabUrl);
  let storedStatus: Partial<WalmartObserverStatus> | null = null;

  try {
    if (api.storage?.local?.get) {
      const data = await api.storage.local.get([WALMART_OBSERVER_STATUS_KEY]);
      const raw = data[WALMART_OBSERVER_STATUS_KEY];
      if (raw && typeof raw === 'object') {
        storedStatus = raw as Partial<WalmartObserverStatus>;
      }
    }
  } catch {
    // Ignore storage read errors
  }

  if (storedStatus && storedStatus.state) {
    return {
      state: storedStatus.state,
      url: storedStatus.url,
      pathname: storedStatus.pathname,
      visibleItemCount: typeof storedStatus.visibleItemCount === 'number' ? storedStatus.visibleItemCount : 0,
      newItemCount: typeof storedStatus.newItemCount === 'number' ? storedStatus.newItemCount : undefined,
      orderLinksCount: typeof storedStatus.orderLinksCount === 'number' ? storedStatus.orderLinksCount : undefined,
      updatedAt: storedStatus.updatedAt,
      activeTabUrl,
      onWalmartOrdersPage,
    };
  }

  return {
    state: onWalmartOrdersPage ? 'watching' : 'idle',
    url: activeTabUrl,
    visibleItemCount: 0,
    activeTabUrl,
    onWalmartOrdersPage,
  };
}

/**
 * Subscribes to live status updates from `walmartObserver.js` and active tab changes.
 */
export function subscribeWalmartObserverStatus(
  onStatus: (status: WalmartObserverStatus) => void,
): () => void {
  const api = getChromeApi();
  if (!api?.runtime?.id) return () => {};

  const refresh = () => {
    void getWalmartObserverStatus().then(onStatus);
  };

  refresh();

  const messageListener = (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const msg = message as { type?: string; status?: WalmartObserverStatus };
    if (msg.type === WALMART_OBSERVER_STATUS_MESSAGE && msg.status) {
      onStatus({
        ...msg.status,
        onWalmartOrdersPage: isWalmartOrdersUrl(msg.status.url),
        activeTabUrl: msg.status.url,
      });
    }
  };

  const tabActivatedListener = () => refresh();
  const tabUpdatedListener = (_tabId: number, changeInfo: { status?: string; url?: string }) => {
    if (changeInfo.url || changeInfo.status === 'complete') {
      refresh();
    }
  };

  api.runtime.onMessage?.addListener(messageListener);
  api.tabs?.onActivated?.addListener(tabActivatedListener);
  api.tabs?.onUpdated?.addListener(tabUpdatedListener);

  return () => {
    api.runtime?.onMessage?.removeListener(messageListener);
    api.tabs?.onActivated?.removeListener(tabActivatedListener);
    api.tabs?.onUpdated?.removeListener(tabUpdatedListener);
  };
}

export async function openWalmartCartBatchesInChrome(
  urls: string[],
  delayMs = 900,
): Promise<boolean> {
  const api = getChromeApi();
  if (!api?.tabs || urls.length === 0) return false;

  for (let i = 0; i < urls.length; i += 1) {
    const isLast = i === urls.length - 1;
    await api.tabs.create({ url: urls[i], active: isLast });
    if (!isLast && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return true;
}
