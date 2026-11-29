import { describe, expect, it } from 'vitest';
import {
  cleanIngredientForMatching,
  extractWalmartOrderLinks,
  findPreferredSkuCandidates,
  matchFromPurchaseHistory,
  mergePurchaseHistory,
  mergeSyncedPurchaseHistory,
  normalizeIngredientSkuKey,
  parseWalmartOrdersCsv,
  parseWalmartOrdersHtml,
  parseWalmartOrdersJson,
  parseWalmartOrdersPageSinglePass,
  parseWalmartOrdersText,
  WALMART_BOOKMARKLET_HREF,
  type WalmartPurchaseItem,
} from '../walmartOrderHistory';

describe('walmartOrderHistory', () => {
  it('cleans noisy parenthetical package sizes from recipe ingredient names', () => {
    expect(cleanIngredientForMatching('(1 1/4 ounce) package dried italian salad dressing mix')).toBe(
      'dried italian salad dressing mix',
    );
    expect(cleanIngredientForMatching('1 (15 oz) can chickpeas, drained')).toBe('chickpeas');
  });

  it('parses a saved Walmart HTML order page via __NEXT_DATA__ and /ip/ links', () => {
    const html = `
      <html>
        <body>
          <script id="__NEXT_DATA__" type="application/json">
            {
              "props": {
                "pageProps": {
                  "orders": [
                    {
                      "items": [
                        { "usItemId": "10291641", "name": "Good Seasons Italian Salad Dressing & Recipe Mix, 0.7 oz" },
                        { "usItemId": "10450114", "name": "Horizon Organic Whole Milk, 64 fl oz" }
                      ]
                    }
                  ]
                }
              }
            }
          </script>
          <a href="https://www.walmart.com/ip/Kerrygold-Pure-Irish-Unsalted-Butter-8-oz/17777211">
            Kerrygold Pure Irish Unsalted Butter, 8 oz
          </a>
        </body>
      </html>
    `;

    const items = parseWalmartOrdersHtml(html);
    expect(items).toHaveLength(3);
    expect(items.find((i) => i.walmartItemId === '10291641')?.productName).toContain(
      'Italian Salad Dressing',
    );
    expect(items.find((i) => i.walmartItemId === '17777211')?.productName).toContain('Kerrygold');
  });

  it('parses CSV and JSON Walmart order exports', () => {
    const csv = [
      'Order Date,Product Name,Item ID,Quantity',
      '2026-10-12,"Good Seasons Italian Salad Dressing Mix, 0.7 oz",10291641,2',
      '2026-11-01,"Kerrygold Unsalted Butter, 8 oz",https://www.walmart.com/ip/Kerrygold/17777211,1',
    ].join('\n');

    const csvItems = parseWalmartOrdersCsv(csv);
    expect(csvItems).toHaveLength(2);
    expect(csvItems[0].walmartItemId).toBe('10291641');
    expect(csvItems[0].purchaseCount).toBe(2);
    expect(csvItems[1].walmartItemId).toBe('17777211');

    const json = JSON.stringify([
      { walmartItemId: '10291641', productName: 'Good Seasons Italian Salad Dressing Mix', purchaseCount: 3 },
    ]);
    const jsonItems = parseWalmartOrdersJson(json);
    expect(jsonItems).toHaveLength(1);
    expect(jsonItems[0].purchaseCount).toBe(3);
  });

  it('parses pasted Walmart product URLs from receipts', () => {
    const pasted = `
      https://www.walmart.com/ip/Good-Seasons-Italian-Salad-Dressing-Mix/10291641
      https://www.walmart.com/ip/Kerrygold-Unsalted-Butter/17777211
    `;
    const items = parseWalmartOrdersText(pasted);
    expect(items).toHaveLength(2);
    expect(items[0].productName.toLowerCase()).toContain('italian salad dressing');
  });

  it('merges duplicate purchases and ranks frequently bought personal items highest', () => {
    const first: WalmartPurchaseItem[] = [
      { walmartItemId: '10450114', productName: 'Great Value Whole Milk', purchaseCount: 1 },
      { walmartItemId: '99900011', productName: 'Horizon Organic Whole Milk', purchaseCount: 5 },
    ];
    const second: WalmartPurchaseItem[] = [
      { walmartItemId: '10291641', productName: 'Good Seasons Italian Salad Dressing Mix, 0.7 oz', purchaseCount: 2 },
      { walmartItemId: '99900011', productName: 'Horizon Organic Whole Milk', purchaseCount: 2 },
    ];

    const merged = mergePurchaseHistory(first, second);
    expect(merged.find((i) => i.walmartItemId === '99900011')?.purchaseCount).toBe(7);

    // Prefers the milk bought 7 times over the one bought once
    const bestMilk = matchFromPurchaseHistory('whole milk', merged);
    expect(bestMilk?.walmartItemId).toBe('99900011');

    // Matches the specialty salad dressing packet even with noisy recipe text
    const dressing = matchFromPurchaseHistory(
      '(1 1/4 ounce) package dried italian salad dressing mix',
      merged,
    );
    expect(dressing?.walmartItemId).toBe('10291641');
  });

  it('exposes a valid javascript: bookmarklet for walmart.com/orders', () => {
    expect(WALMART_BOOKMARKLET_HREF.startsWith('javascript:')).toBe(true);
    expect(WALMART_BOOKMARKLET_HREF).toContain('walmart-past-orders.json');
  });

  it('extracts unique Walmart order detail links and deduplicates items within a single page pass', () => {
    const ordersHtml = `
      <html><body>
        <a href="/orders/20001234567890">Order #1</a>
        <a href="https://www.walmart.com/orders/20001234567890?tab=items">Duplicate link</a>
        <a href="/orders/20009876543210">Order #2</a>
        <script id="__NEXT_DATA__" type="application/json">
          { "props": { "pageProps": { "orders": [{ "id": "20005555555555", "items": [{ "usItemId": "17777211", "name": "Kerrygold Pure Irish Unsalted Butter, 8 oz", "quantity": 1 }] }] } } }
        </script>
        <a href="/ip/Kerrygold-Unsalted-Butter/17777211">Kerrygold Butter</a>
        <a href="/ip/Kerrygold-Unsalted-Butter/17777211">Kerrygold Butter</a>
      </body></html>
    `;

    const orderLinks = extractWalmartOrderLinks(ordersHtml);
    expect(orderLinks).toContain('/orders/20001234567890');
    expect(orderLinks).toContain('/orders/20009876543210');
    expect(orderLinks).toContain('/orders/20005555555555');
    expect(orderLinks).toHaveLength(3);

    const singlePass = parseWalmartOrdersPageSinglePass(ordersHtml);
    expect(singlePass).toHaveLength(1);
    expect(singlePass[0].walmartItemId).toBe('17777211');
    expect(singlePass[0].productName).toBe('Kerrygold Pure Irish Unsalted Butter, 8 oz');
    expect(singlePass[0].purchaseCount).toBe(1);
  });

  it('normalizes canonical ingredient keys and ranks preferred SKU candidates from purchase history', () => {
    expect(normalizeIngredientSkuKey('2 tbsp unsalted butter, softened')).toBe('unsalted butter');
    expect(normalizeIngredientSkuKey('(15 oz) can chickpeas, drained')).toBe('chickpeas');

    const history: WalmartPurchaseItem[] = [
      { walmartItemId: '11111111', productName: 'Great Value Unsalted Butter, 16 oz', purchaseCount: 2 },
      { walmartItemId: '17777211', productName: 'Kerrygold Pure Irish Unsalted Butter, 8 oz', purchaseCount: 6 },
      { walmartItemId: '99999999', productName: 'Raos Homemade Marinara Sauce, 24 oz', purchaseCount: 5 },
    ];

    const candidates = findPreferredSkuCandidates('unsalted butter', history);
    expect(candidates.map((c) => c.walmartItemId)).toEqual(['17777211', '11111111']);
  });

  it('deduplicates re-scanned orders and /my-items idempotently, skips recommendation carousels, and heals legacy inflated counts', () => {
    const order1Html = `
      <html><body>
        <header><a href="/ip/Header-Promo-Shoes/99988877">Header Promo Shoes</a></header>
        <script id="__NEXT_DATA__" type="application/json">
          {
            "props": {
              "pageProps": {
                "order": {
                  "orderId": "20001111111111",
                  "items": [
                    { "usItemId": "17777211", "name": "Kerrygold Pure Irish Unsalted Butter, 8 oz" },
                    { "usItemId": "19909572", "name": "2 Pack Leather 3 Ring Binder" }
                  ]
                },
                "recommendedCarousel": [
                  { "usItemId": "18884270", "name": "Bocca Pointed Toe Heels" }
                ]
              }
            }
          }
        </script>
      </body></html>
    `;
    const order2Html = `
      <html><body>
        <script id="__NEXT_DATA__" type="application/json">
          {
            "props": {
              "pageProps": {
                "order": {
                  "orderId": "20002222222222",
                  "items": [
                    { "usItemId": "17777211", "name": "Kerrygold Pure Irish Unsalted Butter, 8 oz" }
                  ]
                }
              }
            }
          }
        </script>
      </body></html>
    `;
    const myItemsHtml = `
      <html><body>
        <a href="/ip/2-Pack-Leather-3-Ring-Binder/19909572">2 Pack Leather 3 Ring Binder</a>
        <a href="/ip/Kerrygold-Unsalted-Butter/17777211">Kerrygold Pure Irish Unsalted Butter, 8 oz</a>
      </body></html>
    `;

    const p1 = parseWalmartOrdersPageSinglePass(order1Html, '20001111111111');
    // Skips header link and recommendedCarousel item
    expect(p1.map((i) => i.walmartItemId).sort()).toEqual(['17777211', '19909572']);

    const p2 = parseWalmartOrdersPageSinglePass(order2Html, '20002222222222');
    const myItems = parseWalmartOrdersPageSinglePass(myItemsHtml, 'page:my-items');

    // Start with a legacy pre-fix inflated record (47x, no orderIds)
    let state: WalmartPurchaseItem[] = [
      { walmartItemId: '19909572', productName: '2 Pack Leather 3 Ring Binder', purchaseCount: 47 },
    ];

    // Scan multiple times in a row — counts MUST stay exact (never inflate!)
    for (let i = 0; i < 5; i += 1) {
      state = mergeSyncedPurchaseHistory(state, p1);
      state = mergeSyncedPurchaseHistory(state, p2);
      state = mergeSyncedPurchaseHistory(state, myItems);
    }

    expect(state.find((i) => i.walmartItemId === '17777211')?.purchaseCount).toBe(2);
    expect(state.find((i) => i.walmartItemId === '19909572')?.purchaseCount).toBe(1);
    expect(state.find((i) => i.walmartItemId === '18884270')).toBeUndefined();
    expect(state.find((i) => i.walmartItemId === '99988877')).toBeUndefined();
  });

  it('extracts and stores unit prices and purchase dates from Walmart orders JSON, HTML, and CSV, keeping the newest price on merge', () => {
    const olderOrderHtml = `
      <html><body>
        <p>Ordered Nov 5, 2026</p>
        <script id="__NEXT_DATA__" type="application/json">
          {
            "props": {
              "pageProps": {
                "order": {
                  "orderId": "20001000000001",
                  "createdDate": "2026-11-05T14:20:00Z",
                  "items": [
                    {
                      "usItemId": "17777211",
                      "name": "Kerrygold Pure Irish Unsalted Butter, 8 oz",
                      "quantity": 2,
                      "priceInfo": { "linePrice": { "value": 8.48 } }
                    }
                  ]
                }
              }
            }
          }
        </script>
      </body></html>
    `;
    const newerOrderHtml = `
      <html><body>
        <p>Delivered Nov 19, 2026</p>
        <script id="__NEXT_DATA__" type="application/json">
          {
            "props": {
              "pageProps": {
                "order": {
                  "orderId": "20001000000002",
                  "items": [
                    {
                      "usItemId": "17777211",
                      "name": "Kerrygold Pure Irish Unsalted Butter, 8 oz",
                      "priceInfo": { "unitPrice": { "displayValue": "$4.48" } }
                    }
                  ]
                }
              }
            }
          }
        </script>
      </body></html>
    `;

    const olderItems = parseWalmartOrdersPageSinglePass(olderOrderHtml, '20001000000001');
    expect(olderItems[0].lastPrice).toBe(4.24); // $8.48 / 2 qty
    expect(olderItems[0].lastPurchasedAt).toBe('2026-11-05');

    const newerItems = parseWalmartOrdersPageSinglePass(newerOrderHtml, '20001000000002');
    expect(newerItems[0].lastPrice).toBe(4.48);
    expect(newerItems[0].lastPurchasedAt).toBe('2026-11-19'); // extracted from "Delivered Nov 19, 2026"

    // Merging older after newer still preserves the newer order's price and both dates
    let merged = mergeSyncedPurchaseHistory([], newerItems);
    merged = mergeSyncedPurchaseHistory(merged, olderItems);
    expect(merged[0].purchaseCount).toBe(2);
    expect(merged[0].lastPrice).toBe(4.48);
    expect(merged[0].lastPurchasedAt).toBe('2026-11-19');
    expect(merged[0].purchaseDates).toEqual(['2026-11-05', '2026-11-19']);

    // CSV Price & Order ID parsing
    const csv = [
      'Order ID,Order Date,Product Name,Item ID,Quantity,Price',
      '20001000000003,2026-11-26,"Horizon Organic Whole Milk, 64 fl oz",10450114,1,$5.48',
    ].join('\n');
    const csvParsed = parseWalmartOrdersCsv(csv);
    expect(csvParsed[0].lastPrice).toBe(5.48);
    expect(csvParsed[0].orderIds).toEqual(['20001000000003']);
  });
});
