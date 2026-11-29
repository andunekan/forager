import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getWalmartObserverStatus,
  importRecipeFromActiveTab,
  isChromeExtension,
  openWalmartCartBatchesInChrome,
  openWalmartOrderInTab,
  subscribeWalmartObserverStatus,
  syncFullWalmartOrderHistory,
  syncWalmartOrdersFromActiveTab,
  WALMART_DISCOVERED_ORDERS_KEY,
  WALMART_OBSERVER_STATUS_KEY,
  WALMART_OBSERVER_STATUS_MESSAGE,
  WALMART_SCANNED_ORDERS_KEY,
} from '../chromeBridge';

type MockChrome = {
  runtime?: {
    id?: string;
    onMessage?: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  storage?: {
    local?: {
      get: ReturnType<typeof vi.fn>;
      remove?: ReturnType<typeof vi.fn>;
    };
  };
  tabs?: {
    query: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update?: ReturnType<typeof vi.fn>;
    onActivated?: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
    onUpdated?: {
      addListener: ReturnType<typeof vi.fn>;
      removeListener: ReturnType<typeof vi.fn>;
    };
  };
  scripting?: {
    executeScript: ReturnType<typeof vi.fn>;
  };
};

const g = globalThis as unknown as { chrome?: MockChrome };

describe('chromeBridge', () => {
  afterEach(() => {
    delete g.chrome;
  });

  it('detects web vs Chrome extension environment', () => {
    expect(isChromeExtension()).toBe(false);

    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: { query: vi.fn(), create: vi.fn() },
      scripting: { executeScript: vi.fn() },
    };
    expect(isChromeExtension()).toBe(true);
  });

  it('imports a structured recipe directly from the active browser tab', async () => {
    const sampleHtml = `
      <html><head>
        <script type="application/ld+json">
          {
            "@type": "Recipe",
            "name": "Brown Butter Sage Gnocchi",
            "recipeYield": "4",
            "totalTime": "PT20M",
            "recipeIngredient": ["1 lb potato gnocchi", "3 tbsp unsalted butter", "10 fresh sage leaves"],
            "recipeInstructions": ["Pan-fry gnocchi in browned butter with crisp sage."]
          }
        </script>
      </head><body></body></html>
    `;

    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 42, url: 'https://cooking.example.com/gnocchi' }]),
        create: vi.fn(),
      },
      scripting: {
        executeScript: vi.fn().mockResolvedValue([
          { result: { html: sampleHtml, url: 'https://cooking.example.com/gnocchi' } },
        ]),
      },
    };

    const result = await importRecipeFromActiveTab();
    expect(result.error).toBeUndefined();
    expect(result.recipe?.title).toBe('Brown Butter Sage Gnocchi');
    expect(result.recipe?.ingredients).toHaveLength(3);
    expect(result.recipe?.sourceUrl).toBe('https://cooking.example.com/gnocchi');
  });

  it('syncs past Walmart orders directly from an active walmart.com tab', async () => {
    const walmartHtml = `
      <html><body>
        <a href="/ip/Good-Seasons-Italian-Salad-Dressing-Mix/10291641">
          Good Seasons Italian Salad Dressing Mix, 0.7 oz
        </a>
        <a href="/ip/Kerrygold-Unsalted-Butter/17777211">
          Kerrygold Pure Irish Unsalted Butter, 8 oz
        </a>
      </body></html>
    `;

    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 9, url: 'https://www.walmart.com/orders' }]),
        create: vi.fn(),
      },
      scripting: {
        executeScript: vi.fn().mockResolvedValue([{ result: { html: walmartHtml } }]),
      },
    };

    const result = await syncWalmartOrdersFromActiveTab();
    expect(result.error).toBeUndefined();
    expect(result.items).toHaveLength(2);
    expect(result.items[0].walmartItemId).toBeTruthy();
  });

  it('guides the user cleanly if Sync Walmart Orders is clicked on a non-Walmart tab', async () => {
    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 7, url: 'https://example.com/blog' }]),
        create: vi.fn(),
      },
      scripting: { executeScript: vi.fn() },
    };

    const result = await syncWalmartOrdersFromActiveTab();
    expect(result.items).toHaveLength(0);
    expect(result.error).toMatch(/walmart\.com/i);
  });

  it('opens multiple Walmart cart batch URLs in Chrome tabs without popup blocking', async () => {
    const createMock = vi.fn().mockResolvedValue({ id: 1 });
    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: { query: vi.fn(), create: createMock },
      scripting: { executeScript: vi.fn() },
    };

    const urls = [
      'https://www.walmart.com/sc/cart/addToCart?items=1,2&fulfillmentIntent=PICKUP',
      'https://www.walmart.com/sc/cart/addToCart?items=3,4&fulfillmentIntent=PICKUP',
    ];
    await openWalmartCartBatchesInChrome(urls, 0);

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock).toHaveBeenNthCalledWith(1, { url: urls[0], active: false });
    expect(createMock).toHaveBeenNthCalledWith(2, { url: urls[1], active: true });
  });

  it('deep-scans multiple Walmart order pages and accurately counts repeat purchases across orders', async () => {
    const order1Html = `
      <html><body>
        <a href="/ip/Kerrygold-Pure-Irish-Unsalted-Butter-8-oz/17777211">Kerrygold Pure Irish Unsalted Butter, 8 oz</a>
        <a href="/ip/Horizon-Organic-Whole-Milk-64-oz/10450114">Horizon Organic Whole Milk, 64 fl oz</a>
      </body></html>
    `;
    const order2Html = `
      <html><body>
        <a href="/ip/Kerrygold-Pure-Irish-Unsalted-Butter-8-oz/17777211">Kerrygold Pure Irish Unsalted Butter, 8 oz</a>
        <a href="/ip/Good-Seasons-Italian-Dressing-Mix/10291641">Good Seasons Italian Salad Dressing Mix, 0.7 oz</a>
      </body></html>
    `;

    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 12, url: 'https://www.walmart.com/orders' }]),
        create: vi.fn(),
      },
      scripting: {
        executeScript: vi.fn().mockResolvedValue([
          {
            result: {
              pagesHtml: [order1Html, order2Html],
              stoppedByVerification: false,
            },
          },
        ]),
      },
    };

    const result = await syncFullWalmartOrderHistory();
    expect(result.error).toBeUndefined();
    expect(result.pagesScanned).toBe(2);
    expect(result.stoppedByVerification).toBe(false);
    expect(result.items).toHaveLength(3);
    expect(result.items.find((i) => i.walmartItemId === '17777211')?.purchaseCount).toBe(2);
    expect(result.items.find((i) => i.walmartItemId === '10291641')?.purchaseCount).toBe(1);
  });

  it('reports live Walmart observer status from active tab, storage, and runtime broadcasts', async () => {
    let runtimeListener: ((msg: unknown) => void) | null = null;
    g.chrome = {
      runtime: {
        id: 'forager-ext-id',
        onMessage: {
          addListener: vi.fn((fn: (msg: unknown) => void) => {
            runtimeListener = fn;
          }),
          removeListener: vi.fn(),
        },
      },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({
            [WALMART_OBSERVER_STATUS_KEY]: {
              state: 'watching',
              url: 'https://www.walmart.com/orders',
              pathname: '/orders',
              visibleItemCount: 0,
              orderLinksCount: 5,
              updatedAt: '2026-11-28T17:30:00.000Z',
            },
          }),
        },
      },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 12, url: 'https://www.walmart.com/orders' }]),
        create: vi.fn(),
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };

    const initial = await getWalmartObserverStatus();
    expect(initial.state).toBe('watching');
    expect(initial.onWalmartOrdersPage).toBe(true);
    expect(initial.orderLinksCount).toBe(5);

    const received: unknown[] = [];
    const unsub = subscribeWalmartObserverStatus((status) => received.push(status));
    expect(runtimeListener).not.toBeNull();

    runtimeListener!({
      type: WALMART_OBSERVER_STATUS_MESSAGE,
      status: {
        state: 'captured',
        url: 'https://www.walmart.com/orders/20001234567890',
        pathname: '/orders/20001234567890',
        visibleItemCount: 11,
        newItemCount: 11,
        orderLinksCount: 0,
        updatedAt: '2026-11-28T17:31:00.000Z',
      },
    });

    expect(received).toContainEqual(
      expect.objectContaining({
        state: 'captured',
        visibleItemCount: 11,
        onWalmartOrdersPage: true,
      }),
    );

    unsub();
    expect(g.chrome.runtime?.onMessage?.removeListener).toHaveBeenCalled();
  });

  it('navigates the existing Walmart tab in-place when opening the next order', async () => {
    const updateMock = vi.fn().mockResolvedValue({ id: 19 });
    const createMock = vi.fn().mockResolvedValue({ id: 20 });
    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 19, url: 'https://www.walmart.com/orders' }]),
        update: updateMock,
        create: createMock,
      },
      scripting: { executeScript: vi.fn() },
    };

    const ok = await openWalmartOrderInTab('20001234567890');
    expect(ok).toBe(true);
    expect(updateMock).toHaveBeenCalledWith(19, {
      url: 'https://www.walmart.com/orders/20001234567890',
      active: true,
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('hydrates discovered orders and scanned order IDs stored while the panel was closed', async () => {
    g.chrome = {
      runtime: { id: 'forager-ext-id' },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({
            [WALMART_OBSERVER_STATUS_KEY]: {
              state: 'watching',
              url: 'https://www.walmart.com/orders',
              pathname: '/orders',
              visibleItemCount: 0,
            },
            [WALMART_DISCOVERED_ORDERS_KEY]: [
              { orderId: '20003333333333', orderDate: '2026-11-24' },
              { orderId: '20002222222222', orderDate: '2026-11-17' },
            ],
            [WALMART_SCANNED_ORDERS_KEY]: ['20003333333333'],
          }),
        },
      },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 12, url: 'https://www.walmart.com/orders' }]),
        create: vi.fn(),
      },
    };

    const status = await getWalmartObserverStatus();
    expect(status.discoveredOrders).toHaveLength(2);
    expect(status.scannedOrderIds).toEqual(['20003333333333']);
  });
});
