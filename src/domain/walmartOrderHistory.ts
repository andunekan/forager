import * as XLSX from 'xlsx';

export interface WalmartPurchaseItem {
  walmartItemId: string;
  productName: string;
  packageLabel?: string;
  purchaseCount: number;
  /** Most recently observed unit/item price in USD (e.g. 4.98). */
  lastPrice?: number;
  lastPurchasedAt?: string;
  /** Distinct purchase date strings (YYYY-MM-DD or ISO), sorted ascending. */
  purchaseDates?: string[];
  /** Distinct Walmart order IDs (or page source keys) where this SKU was observed. */
  orderIds?: string[];
}

const MATCH_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'the',
  'of',
  'for',
  'with',
  'in',
  'to',
  'or',
  'by',
  'each',
  'oz',
  'fl',
  'lb',
  'lbs',
  'ct',
  'count',
  'pack',
  'pkg',
  'package',
  'packages',
  'can',
  'cans',
  'jar',
  'jars',
  'bag',
  'bags',
  'box',
  'boxes',
  'bottle',
  'bottles',
  'pouch',
  'packet',
  'envelope',
  'ounce',
  'ounces',
  'pound',
  'pounds',
  'cup',
  'cups',
  'tbsp',
  'tsp',
  'fresh',
  'dried',
  'organic',
  'great',
  'value',
  'marketside',
  'original',
  'classic',
  'pure',
  'all',
  'natural',
  'real',
  'finely',
  'roughly',
  'thinly',
  'chopped',
  'minced',
  'diced',
  'sliced',
  'grated',
  'shredded',
  'drained',
  'rinsed',
  'softened',
  'melted',
  'mix',
]);

function normalizeToken(word: string): string {
  const lower = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!lower) return '';
  if (lower.length > 4 && lower.endsWith('ies')) {
    return `${lower.slice(0, -3)}y`;
  }
  if (lower.length > 4 && lower.endsWith('es') && /(s|x|z|ch|sh|o)es$/.test(lower)) {
    return lower.slice(0, -2);
  }
  if (lower.length > 3 && lower.endsWith('s') && !lower.endsWith('ss')) {
    return lower.slice(0, -1);
  }
  return lower;
}

export function cleanIngredientForMatching(raw: string): string {
  let cleaned = raw.trim().toLowerCase();
  // Remove parenthetical packaging/weights like "(1 1/4 ounce)" or "(15 oz)"
  cleaned = cleaned.replace(/\([^)]*\)/g, ' ');
  // Remove preparation suffix after comma (", drained", ", chopped")
  cleaned = cleaned.replace(/,.*$/, '');
  // Remove leading numbers/fractions and packaging words ("1 package", "2 cans")
  cleaned = cleaned.replace(
    /^\s*(?:\d+(?:\s+\d+\/\d+|\.\d+|\/\d+)?\s*)?(?:package|packages|pkg|can|cans|jar|jars|bag|bags|box|boxes|bottle|bottles|pouch|packet|envelope|bunch|bunches|head|heads|clove|cloves|slice|slices|sprig|sprigs|cup|cups|tbsp|tsp|oz|ounce|ounces|lb|lbs)\b\s*(?:of\s+)?/i,
    '',
  );
  // Strip any leftover leading bare number
  cleaned = cleaned.replace(/^\s*\d+(?:\.\d+|\/\d+)?\s+/, '');
  return cleaned.replace(/\s+/g, ' ').trim();
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map(normalizeToken)
    .filter((t) => t.length > 1 && !MATCH_STOP_WORDS.has(t) && !/^\d+$/.test(t));
}

function extractItemId(input: unknown): string | null {
  if (typeof input === 'number' && Number.isInteger(input)) {
    const str = String(input);
    return /^\d{5,14}$/.test(str) ? str : null;
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^\d{5,14}$/.test(trimmed)) return trimmed;
  const urlMatch = trimmed.match(/\/ip\/(?:[^/?#]+\/)?(\d{5,14})(?:[/?#]|$)/i);
  if (urlMatch) return urlMatch[1];
  const paramMatch = trimmed.match(/[?&]itemId=(\d{5,14})/i);
  if (paramMatch) return paramMatch[1];
  return null;
}

function slugToProductName(slug: string): string {
  return decodeURIComponent(slug)
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPackageFromName(name: string): string | undefined {
  const match = name.match(
    /\b(\d+(?:\.\d+)?\s*(?:fl\s*oz|oz|lb|lbs|gal|ct|count|pack|pk|qt|pt|ml|l|g|kg))\b/i,
  );
  return match ? match[1] : undefined;
}

const REAL_ORDER_ID_RE = /^\d{8,24}$/;

const SKIP_JSON_KEY_RE =
  /recommend|carousel|sponsor|adunit|adverts?|beacons?|trending|related|similar|recentlyviewed|browsing|upsell|crosssell|peoplealso|inspired|promoted|seo|breadcrumbs?|navigation|header|footer|savedforlater|wishlist|registry|typeahead|suggestions|cartitems?/i;

function normalizeOrderIds(orderIds?: string[]): string[] {
  if (!Array.isArray(orderIds) || orderIds.length === 0) return [];
  const unique = new Set<string>();
  for (const id of orderIds) {
    if (typeof id === 'string' && id.trim()) {
      unique.add(id.trim());
    }
  }
  return Array.from(unique);
}

function computePurchaseCountFromOrderIds(orderIds: string[], fallbackCount: number): number {
  const realOrders = orderIds.filter((id) => REAL_ORDER_ID_RE.test(id));
  if (realOrders.length > 0) return realOrders.length;
  if (orderIds.length > 0) return 1;
  return Math.max(1, fallbackCount || 1);
}

function normalizePurchaseDates(
  dates?: string[],
  singleDate?: string,
): string[] {
  const unique = new Map<string, number>();
  const add = (raw?: string) => {
    if (!raw || typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) return;
    const dayKey = new Date(ms).toISOString().slice(0, 10);
    if (!unique.has(dayKey)) unique.set(dayKey, ms);
  };
  if (Array.isArray(dates)) {
    for (const d of dates) add(d);
  }
  add(singleDate);
  return Array.from(unique.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([dayKey]) => dayKey);
}

export function parsePriceValue(raw: unknown): number | undefined {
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
    const obj = raw as Record<string, unknown>;
    return (
      parsePriceValue(obj.value) ??
      parsePriceValue(obj.price) ??
      parsePriceValue(obj.amount) ??
      parsePriceValue(obj.priceString) ??
      parsePriceValue(obj.displayValue)
    );
  }
  return undefined;
}

export function formatUsdPrice(price?: number): string | null {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null;
  return `$${price.toFixed(2)}`;
}

function pickLatestPrice(
  prevPrice: number | undefined,
  prevDate: string | undefined,
  incomingPrice: number | undefined,
  incomingDate: string | undefined,
): number | undefined {
  const pPrev = parsePriceValue(prevPrice);
  const pNext = parsePriceValue(incomingPrice);
  if (pNext === undefined) return pPrev;
  if (pPrev === undefined) return pNext;
  const prevMs = prevDate ? Date.parse(prevDate) : Number.NaN;
  const nextMs = incomingDate ? Date.parse(incomingDate) : Number.NaN;
  if (!Number.isNaN(prevMs) && !Number.isNaN(nextMs) && prevMs > nextMs) {
    return pPrev;
  }
  return pNext;
}

function mergeTwoItems(
  prev: WalmartPurchaseItem,
  incoming: WalmartPurchaseItem,
  idempotentWhenNoOrderIds: boolean,
): WalmartPurchaseItem {
  const cleanName = incoming.productName.trim();
  const bestName = cleanName.length > prev.productName.length ? cleanName : prev.productName;
  const prevIds = normalizeOrderIds(prev.orderIds);
  const nextIds = normalizeOrderIds(incoming.orderIds);
  const mergedIds = normalizeOrderIds([...prevIds, ...nextIds]);
  const mergedDates = normalizePurchaseDates(
    [...(prev.purchaseDates ?? []), ...(incoming.purchaseDates ?? [])],
    undefined,
  );
  const allDates = normalizePurchaseDates(
    [...mergedDates, ...(prev.lastPurchasedAt ? [prev.lastPurchasedAt] : [])],
    incoming.lastPurchasedAt,
  );
  const latestDate =
    allDates.length > 0
      ? allDates[allDates.length - 1]
      : incoming.lastPurchasedAt || prev.lastPurchasedAt;

  let purchaseCount: number;
  if (mergedIds.length > 0) {
    // Exact order-ID-backed count — re-scanning the same order or page is strictly idempotent
    purchaseCount = computePurchaseCountFromOrderIds(mergedIds, 1);
  } else if (idempotentWhenNoOrderIds) {
    // Cloud/device sync without orderIds must be idempotent (never double on reload)
    purchaseCount = Math.max(prev.purchaseCount || 1, incoming.purchaseCount || 1);
  } else {
    // Manual CSV/JSON import with duplicate rows without orderIds adds quantities
    purchaseCount = (prev.purchaseCount || 1) + Math.max(1, incoming.purchaseCount || 1);
  }

  return {
    walmartItemId: prev.walmartItemId,
    productName: bestName,
    packageLabel: prev.packageLabel ?? incoming.packageLabel ?? extractPackageFromName(bestName),
    purchaseCount,
    lastPrice: pickLatestPrice(
      prev.lastPrice,
      prev.lastPurchasedAt,
      incoming.lastPrice,
      incoming.lastPurchasedAt,
    ),
    lastPurchasedAt: latestDate,
    purchaseDates: allDates.length > 0 ? allDates : undefined,
    orderIds: mergedIds.length > 0 ? mergedIds : undefined,
  };
}

function mergeHistoryCore(
  existing: WalmartPurchaseItem[],
  incoming: WalmartPurchaseItem[],
  idempotentWhenNoOrderIds: boolean,
): WalmartPurchaseItem[] {
  const map = new Map<string, WalmartPurchaseItem>();

  for (const item of existing) {
    if (!item.walmartItemId) continue;
    const ids = normalizeOrderIds(item.orderIds);
    const dates = normalizePurchaseDates(item.purchaseDates, item.lastPurchasedAt);
    const price = parsePriceValue(item.lastPrice);
    map.set(item.walmartItemId, {
      ...item,
      purchaseCount:
        ids.length > 0
          ? computePurchaseCountFromOrderIds(ids, item.purchaseCount)
          : Math.max(1, item.purchaseCount || 1),
      lastPrice: price,
      lastPurchasedAt: dates.length > 0 ? dates[dates.length - 1] : item.lastPurchasedAt,
      purchaseDates: dates.length > 0 ? dates : undefined,
      orderIds: ids.length > 0 ? ids : undefined,
    });
  }

  for (const item of incoming) {
    if (!item.walmartItemId) continue;
    const prev = map.get(item.walmartItemId);
    const cleanName = item.productName.trim();
    const ids = normalizeOrderIds(item.orderIds);
    const dates = normalizePurchaseDates(item.purchaseDates, item.lastPurchasedAt);
    const price = parsePriceValue(item.lastPrice);
    if (!prev) {
      map.set(item.walmartItemId, {
        walmartItemId: item.walmartItemId,
        productName: cleanName || `Walmart item #${item.walmartItemId}`,
        packageLabel: item.packageLabel ?? extractPackageFromName(cleanName),
        purchaseCount:
          ids.length > 0
            ? computePurchaseCountFromOrderIds(ids, item.purchaseCount)
            : Math.max(1, item.purchaseCount || 1),
        lastPrice: price,
        lastPurchasedAt: dates.length > 0 ? dates[dates.length - 1] : item.lastPurchasedAt,
        purchaseDates: dates.length > 0 ? dates : undefined,
        orderIds: ids.length > 0 ? ids : undefined,
      });
    } else {
      map.set(item.walmartItemId, mergeTwoItems(prev, item, idempotentWhenNoOrderIds));
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (b.purchaseCount !== a.purchaseCount) return b.purchaseCount - a.purchaseCount;
    return a.productName.localeCompare(b.productName);
  });
}

export function mergePurchaseHistory(
  existing: WalmartPurchaseItem[],
  incoming: WalmartPurchaseItem[],
): WalmartPurchaseItem[] {
  return mergeHistoryCore(existing, incoming, false);
}

/**
 * Strictly idempotent merge used for Cloud Sync, passive Walmart tab observation,
 * and repeated guided scans so re-reading the same pages or reloading the app
 * never inflates purchase frequency.
 */
export function mergeSyncedPurchaseHistory(
  existing: WalmartPurchaseItem[],
  incoming: WalmartPurchaseItem[],
): WalmartPurchaseItem[] {
  return mergeHistoryCore(existing, incoming, true);
}

interface JsonWalkContext {
  orderId?: string;
  orderDate?: string;
}

function detectOrderIdOnObject(obj: Record<string, unknown>): string | undefined {
  for (const key of ['orderId', 'displayId', 'groupId']) {
    const val = obj[key];
    if (typeof val === 'string' && REAL_ORDER_ID_RE.test(val.trim())) {
      return val.trim();
    }
  }
  if (
    typeof obj.id === 'string' &&
    REAL_ORDER_ID_RE.test(obj.id.trim()) &&
    ('items' in obj || 'orderDate' in obj || 'groups' in obj || 'status' in obj)
  ) {
    return obj.id.trim();
  }
  return undefined;
}

function detectOrderDateOnObject(obj: Record<string, unknown>): string | undefined {
  for (const key of [
    'orderDate',
    'createdDate',
    'purchaseDate',
    'placedDate',
    'deliveredDate',
    'fulfillmentDate',
    'lastPurchasedAt',
  ]) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() && !Number.isNaN(Date.parse(val.trim()))) {
      return val.trim();
    }
  }
  return undefined;
}

function extractPriceFromJsonObject(obj: Record<string, unknown>): number | undefined {
  const priceInfo =
    obj.priceInfo && typeof obj.priceInfo === 'object'
      ? (obj.priceInfo as Record<string, unknown>)
      : undefined;

  const directUnit =
    parsePriceValue(obj.lastPrice) ??
    parsePriceValue(obj.unitPrice) ??
    parsePriceValue(obj.itemPrice) ??
    parsePriceValue(obj.currentPrice) ??
    (priceInfo
      ? parsePriceValue(priceInfo.unitPrice) ??
        parsePriceValue(priceInfo.itemPrice) ??
        parsePriceValue(priceInfo.currentPrice)
      : undefined);

  if (directUnit !== undefined) return directUnit;

  const lineTotal =
    (priceInfo ? parsePriceValue(priceInfo.linePrice) : undefined) ??
    parsePriceValue(obj.linePrice) ??
    parsePriceValue(obj.price);

  if (lineTotal === undefined) return undefined;

  const qtyRaw = obj.quantity ?? obj.qty;
  const qty =
    typeof qtyRaw === 'number' || typeof qtyRaw === 'string'
      ? Math.max(1, parseInt(String(qtyRaw), 10) || 1)
      : 1;
  if (qty > 1 && (priceInfo?.linePrice !== undefined || obj.linePrice !== undefined)) {
    return Math.round((lineTotal / qty) * 100) / 100;
  }
  return lineTotal;
}

function collectFromJsonNode(
  node: unknown,
  out: WalmartPurchaseItem[],
  context: JsonWalkContext = {},
): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) collectFromJsonNode(child, out, context);
    return;
  }
  if (typeof node !== 'object') return;

  const obj = node as Record<string, unknown>;
  const nextOrderId = detectOrderIdOnObject(obj) ?? context.orderId;
  const nextOrderDate = detectOrderDateOnObject(obj) ?? context.orderDate;

  const idCandidate =
    obj.walmartItemId ??
    obj.usItemId ??
    obj.itemId ??
    obj.catalogItemId ??
    obj.productId ??
    obj.canonicalUrl ??
    obj.url;
  const itemId = extractItemId(idCandidate);

  const rawName =
    (typeof obj.productName === 'string' && obj.productName) ||
    (typeof obj.name === 'string' && obj.name) ||
    (typeof obj.title === 'string' && obj.title) ||
    (typeof obj.description === 'string' && obj.description) ||
    (obj.productInfo &&
    typeof obj.productInfo === 'object' &&
    typeof (obj.productInfo as Record<string, unknown>).name === 'string'
      ? ((obj.productInfo as Record<string, unknown>).name as string)
      : '');

  if (itemId && rawName && rawName.trim().length >= 3) {
    const explicitPurchaseCount =
      typeof obj.purchaseCount === 'number' || typeof obj.purchaseCount === 'string'
        ? Math.max(1, parseInt(String(obj.purchaseCount), 10) || 1)
        : 1;
    const itemOrderIds = Array.isArray(obj.orderIds)
      ? normalizeOrderIds(obj.orderIds as string[])
      : nextOrderId
        ? [nextOrderId]
        : undefined;
    const itemPrice = extractPriceFromJsonObject(obj);

    out.push({
      walmartItemId: itemId,
      productName: rawName.trim(),
      packageLabel:
        typeof obj.packageLabel === 'string'
          ? obj.packageLabel
          : extractPackageFromName(rawName),
      purchaseCount:
        itemOrderIds && itemOrderIds.length > 0
          ? computePurchaseCountFromOrderIds(itemOrderIds, explicitPurchaseCount)
          : explicitPurchaseCount,
      lastPrice: itemPrice,
      lastPurchasedAt: nextOrderDate,
      orderIds: itemOrderIds,
    });
  }

  for (const [key, val] of Object.entries(obj)) {
    if (SKIP_JSON_KEY_RE.test(key)) continue;
    if (val && typeof val === 'object') {
      collectFromJsonNode(val, out, { orderId: nextOrderId, orderDate: nextOrderDate });
    }
  }
}

export function parseWalmartOrdersJson(jsonText: string): WalmartPurchaseItem[] {
  try {
    const data = JSON.parse(jsonText);
    const collected: WalmartPurchaseItem[] = [];
    collectFromJsonNode(data, collected);
    return mergePurchaseHistory([], collected);
  } catch {
    return [];
  }
}

export function normalizeIngredientSkuKey(ingredientName: string): string {
  const cleaned = cleanIngredientForMatching(ingredientName);
  return (cleaned || ingredientName)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectOrderIdsFromNode(node: unknown, out: Set<string>): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) collectOrderIdsFromNode(child, out);
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;

  for (const key of ['orderId', 'displayId', 'groupId']) {
    const val = obj[key];
    if (typeof val === 'string' && /^\d{10,22}$/.test(val.trim())) {
      out.add(val.trim());
    }
  }
  if (
    typeof obj.id === 'string' &&
    /^\d{10,22}$/.test(obj.id.trim()) &&
    ('items' in obj || 'orderDate' in obj || 'groups' in obj || 'status' in obj)
  ) {
    out.add(obj.id.trim());
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectOrderIdsFromNode(val, out);
    }
  }
}

export function extractWalmartOrderLinks(html: string): string[] {
  const orderIds = new Set<string>();

  const hrefRegex = /href=["'](?:https?:\/\/(?:www\.)?walmart\.com)?\/orders\/(\d{10,22})(?:[/?#"']|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRegex.exec(html)) !== null) {
    orderIds.add(match[1]);
  }

  const nextDataRegex = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = nextDataRegex.exec(html)) !== null) {
    try {
      const json = JSON.parse(scriptMatch[1].trim());
      collectOrderIdsFromNode(json, orderIds);
    } catch {
      // ignore invalid JSON
    }
  }

  return Array.from(orderIds).map((id) => `/orders/${id}`);
}

function extractOrderDateFromHtmlText(html: string): string | undefined {
  const sample = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');
  const m = sample.match(
    /\b(?:ordered|purchased|placed|delivered|picked\s*up)\s+(?:on\s+)?([A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4})\b/i,
  );
  if (!m) return undefined;
  const ms = Date.parse(m[1]);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString().slice(0, 10);
}

function extractRawItemsFromHtml(html: string, sourceKey?: string): WalmartPurchaseItem[] {
  const collected: WalmartPurchaseItem[] = [];
  const defaultOrderId = sourceKey && REAL_ORDER_ID_RE.test(sourceKey) ? sourceKey : undefined;
  const fallbackPageDate = defaultOrderId ? extractOrderDateFromHtmlText(html) : undefined;

  // 1. Extract from Walmart's Next.js embedded state (__NEXT_DATA__)
  const nextDataRegex = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = nextDataRegex.exec(html)) !== null) {
    try {
      const json = JSON.parse(scriptMatch[1].trim());
      collectFromJsonNode(json, collected, {
        orderId: defaultOrderId,
        orderDate: fallbackPageDate,
      });
    } catch {
      // Ignore invalid JSON script blocks
    }
  }

  // 2. Extract from standard /ip/<slug>/<id> product anchor links outside chrome/nav chrome
  const strippedHtml = html
    .replace(/<header\b[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, ' ');

  const anchorRegex =
    /<a\b[^>]*href=["']([^"']*\/ip\/([^"'/?#]+)\/(\d{5,14})[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let anchorMatch: RegExpExecArray | null;
  while ((anchorMatch = anchorRegex.exec(strippedHtml)) !== null) {
    const slug = anchorMatch[2];
    const itemId = anchorMatch[3];
    const innerText = anchorMatch[4]
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();

    const productName = innerText.length >= 4 ? innerText : slugToProductName(slug);
    if (productName) {
      collected.push({
        walmartItemId: itemId,
        productName,
        packageLabel: extractPackageFromName(productName),
        purchaseCount: 1,
        lastPurchasedAt: fallbackPageDate,
        orderIds: sourceKey ? [sourceKey] : undefined,
      });
    }
  }

  return collected;
}

/**
 * Parses a single Walmart page (e.g. one order detail page or one /my-items page)
 * and deduplicates repeated DOM/JSON occurrences of the same SKU within that page
 * while preserving exact distinct orderIds, dates, and lastPrice.
 */
export function parseWalmartOrdersPageSinglePass(
  html: string,
  sourceKey?: string,
): WalmartPurchaseItem[] {
  const collected = extractRawItemsFromHtml(html, sourceKey);
  const byId = new Map<string, WalmartPurchaseItem>();

  for (const item of collected) {
    if (!item.walmartItemId) continue;
    const itemIds = normalizeOrderIds(
      item.orderIds && item.orderIds.length > 0
        ? item.orderIds
        : sourceKey
          ? [sourceKey]
          : undefined,
    );
    const itemDates = normalizePurchaseDates(item.purchaseDates, item.lastPurchasedAt);
    const itemPrice = parsePriceValue(item.lastPrice);
    const prev = byId.get(item.walmartItemId);
    if (!prev) {
      byId.set(item.walmartItemId, {
        ...item,
        purchaseCount:
          itemIds.length > 0
            ? computePurchaseCountFromOrderIds(itemIds, item.purchaseCount)
            : Math.max(1, item.purchaseCount || 1),
        lastPrice: itemPrice,
        lastPurchasedAt: itemDates.length > 0 ? itemDates[itemDates.length - 1] : item.lastPurchasedAt,
        purchaseDates: itemDates.length > 0 ? itemDates : undefined,
        orderIds: itemIds.length > 0 ? itemIds : undefined,
      });
    } else {
      const bestName =
        item.productName.length > prev.productName.length ? item.productName : prev.productName;
      const mergedIds = normalizeOrderIds([...(prev.orderIds ?? []), ...itemIds]);
      const mergedDates = normalizePurchaseDates(
        [...(prev.purchaseDates ?? []), ...itemDates],
        undefined,
      );
      byId.set(item.walmartItemId, {
        walmartItemId: prev.walmartItemId,
        productName: bestName,
        packageLabel: prev.packageLabel ?? item.packageLabel ?? extractPackageFromName(bestName),
        purchaseCount:
          mergedIds.length > 0
            ? computePurchaseCountFromOrderIds(mergedIds, 1)
            : Math.max(prev.purchaseCount, item.purchaseCount || 1),
        lastPrice: pickLatestPrice(
          prev.lastPrice,
          prev.lastPurchasedAt,
          itemPrice,
          itemDates.length > 0 ? itemDates[itemDates.length - 1] : item.lastPurchasedAt,
        ),
        lastPurchasedAt:
          mergedDates.length > 0
            ? mergedDates[mergedDates.length - 1]
            : item.lastPurchasedAt || prev.lastPurchasedAt,
        purchaseDates: mergedDates.length > 0 ? mergedDates : undefined,
        orderIds: mergedIds.length > 0 ? mergedIds : undefined,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (b.purchaseCount !== a.purchaseCount) return b.purchaseCount - a.purchaseCount;
    return a.productName.localeCompare(b.productName);
  });
}

export function parseWalmartOrdersHtml(html: string): WalmartPurchaseItem[] {
  return parseWalmartOrdersPageSinglePass(html);
}

function parseCsvMatrix(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

function rowsToPurchaseItems(rows: string[][]): WalmartPurchaseItem[] {
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.toLowerCase().trim());

  const findCol = (aliases: string[]) =>
    headers.findIndex((h) => aliases.some((a) => h.includes(a)));

  const nameCol = findCol(['product', 'item name', 'title', 'name', 'description']);
  const idCol = findCol(['item id', 'itemid', 'usitemid', 'product id', 'sku', 'url', 'link', 'id']);
  const orderCol = findCol(['order id', 'orderid', 'order #', 'order number']);
  const qtyCol = findCol(['qty', 'quantity', 'count']);
  const priceCol = findCol(['unit price', 'item price', 'price', 'cost']);
  const dateCol = findCol(['date', 'purchased']);

  const collected: WalmartPurchaseItem[] = [];

  for (const row of rows.slice(1)) {
    const rawId = idCol >= 0 ? row[idCol] : '';
    let itemId = extractItemId(rawId);

    // Fallback: scan any cell in the row for a Walmart /ip/ URL or numeric ID
    if (!itemId) {
      for (const cell of row) {
        const found = extractItemId(cell);
        if (found) {
          itemId = found;
          break;
        }
      }
    }
    if (!itemId) continue;

    const productName =
      (nameCol >= 0 ? row[nameCol] : '')?.trim() ||
      row.find((cell) => cell.length > 4 && !extractItemId(cell) && !/^\d{4}-\d{2}-\d{2}/.test(cell)) ||
      `Walmart item #${itemId}`;

    const qty = qtyCol >= 0 ? Math.max(1, parseInt(row[qtyCol], 10) || 1) : 1;
    const lastPurchasedAt = dateCol >= 0 ? row[dateCol]?.trim() || undefined : undefined;
    const lastPrice = priceCol >= 0 ? parsePriceValue(row[priceCol]) : undefined;
    const rawOrderId = orderCol >= 0 ? row[orderCol]?.trim() : '';
    const orderIds = rawOrderId && REAL_ORDER_ID_RE.test(rawOrderId) ? [rawOrderId] : undefined;

    collected.push({
      walmartItemId: itemId,
      productName,
      packageLabel: extractPackageFromName(productName),
      purchaseCount: qty,
      lastPrice,
      lastPurchasedAt,
      orderIds,
    });
  }

  return mergePurchaseHistory([], collected);
}

export function parseWalmartOrdersCsv(csvText: string): WalmartPurchaseItem[] {
  return rowsToPurchaseItems(parseCsvMatrix(csvText));
}

export function parseWalmartOrdersSpreadsheet(buffer: ArrayBuffer): WalmartPurchaseItem[] {
  const wb = XLSX.read(buffer, { type: 'array' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return [];
  const rawRows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], {
    header: 1,
    defval: '',
  });
  const matrix = rawRows.map((r) =>
    (Array.isArray(r) ? r : []).map((cell) => String(cell ?? '').trim()),
  );
  return rowsToPurchaseItems(matrix);
}

export function parseWalmartOrdersText(rawText: string): WalmartPurchaseItem[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const fromJson = parseWalmartOrdersJson(trimmed);
    if (fromJson.length > 0) return fromJson;
  }

  if (/<a\b|<script\b|<html\b/i.test(trimmed)) {
    const fromHtml = parseWalmartOrdersHtml(trimmed);
    if (fromHtml.length > 0) return fromHtml;
  }

  const collected: WalmartPurchaseItem[] = [];
  const urlRegex = /https?:\/\/(?:www\.)?walmart\.com\/ip\/([^/\s?#"']+)\/(\d{5,14})/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(trimmed)) !== null) {
    const productName = slugToProductName(match[1]);
    collected.push({
      walmartItemId: match[2],
      productName,
      packageLabel: extractPackageFromName(productName),
      purchaseCount: 1,
    });
  }

  if (collected.length > 0) {
    return mergePurchaseHistory([], collected);
  }

  return parseWalmartOrdersCsv(trimmed);
}

export function matchFromPurchaseHistory(
  ingredientName: string,
  history: WalmartPurchaseItem[],
): WalmartPurchaseItem | null {
  if (history.length === 0) return null;

  const cleanedQuery = cleanIngredientForMatching(ingredientName);
  const queryTokens = tokenize(cleanedQuery);
  if (queryTokens.length === 0) return null;

  let bestItem: WalmartPurchaseItem | null = null;
  let bestScore = 0;

  for (const item of history) {
    const prodLower = item.productName.toLowerCase();
    const prodTokens = tokenize(item.productName);
    if (prodTokens.length === 0) continue;

    const prodTokenSet = new Set(prodTokens);
    let matchedCount = 0;
    for (const qt of queryTokens) {
      if (prodTokenSet.has(qt) || prodTokens.some((pt) => pt.includes(qt) || qt.includes(pt))) {
        matchedCount += 1;
      }
    }

    if (matchedCount === 0) continue;

    const recall = matchedCount / queryTokens.length;
    const precision = matchedCount / prodTokens.length;
    const exactPhraseBonus = cleanedQuery.length >= 4 && prodLower.includes(cleanedQuery) ? 0.35 : 0;

    // Require strong recall so generic 1-word partial overlaps don't falsely match unrelated products
    const minRecall = queryTokens.length === 1 ? 1.0 : queryTokens.length === 2 ? 0.75 : 0.6;
    if (recall < minRecall && exactPhraseBonus === 0) continue;

    const frequencyBonus = Math.min(0.28, Math.log2(item.purchaseCount + 1) * 0.09);
    const score = recall * 0.72 + precision * 0.08 + exactPhraseBonus + frequencyBonus;

    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  return bestScore >= 0.58 ? bestItem : null;
}

export function findPreferredSkuCandidates(
  ingredientName: string,
  history: WalmartPurchaseItem[],
  limit = 6,
): WalmartPurchaseItem[] {
  if (history.length === 0) return [];

  const cleanedQuery = cleanIngredientForMatching(ingredientName);
  const queryTokens = tokenize(cleanedQuery);
  if (queryTokens.length === 0) {
    return history.slice(0, limit);
  }

  const scored: Array<{ item: WalmartPurchaseItem; score: number }> = [];

  for (const item of history) {
    const prodLower = item.productName.toLowerCase();
    const prodTokens = tokenize(item.productName);
    if (prodTokens.length === 0) continue;

    const prodTokenSet = new Set(prodTokens);
    let matchedCount = 0;
    for (const qt of queryTokens) {
      if (prodTokenSet.has(qt) || prodTokens.some((pt) => pt.includes(qt) || qt.includes(pt))) {
        matchedCount += 1;
      }
    }
    if (matchedCount === 0) continue;

    const recall = matchedCount / queryTokens.length;
    const precision = matchedCount / prodTokens.length;
    const exactPhraseBonus = cleanedQuery.length >= 4 && prodLower.includes(cleanedQuery) ? 0.35 : 0;
    const frequencyBonus = Math.min(0.32, Math.log2(item.purchaseCount + 1) * 0.11);
    const score = recall * 0.7 + precision * 0.08 + exactPhraseBonus + frequencyBonus;

    scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}

export const SAMPLE_WALMART_ORDERS_CSV = [
  'Order Date,Product Name,Item ID,Quantity,Price',
  '2026-11-12,"Good Seasons Italian Salad Dressing & Recipe Mix, 0.7 oz",10291641,3,$1.48',
  '2026-11-12,"Kerrygold Pure Irish Unsalted Butter, 8 oz",17777211,4,$4.24',
  '2026-11-05,"Horizon Organic Whole Vitamin D Milk, 64 fl oz",10450114,5,$5.48',
  '2026-11-05,"Raos Homemade Marinara Sauce, 24 oz",31008715,2,$6.88',
  '2026-10-28,"Marketside Sliced Sourdough Loaf, 24 oz",46652451,3,$4.98',
].join('\n');

// Clean, user-run snippet for walmart.com/orders or walmart.com/my-items
export const WALMART_BOOKMARKLET_CODE = `(()=>{const m=new Map();const add=(id,n)=>{if(!id||!n)return;const s=String(id).trim(),t=String(n).replace(/\\s+/g,' ').trim();if(!/^\\d{5,14}$/.test(s)||t.length<3)return;const p=m.get(s);m.set(s,{walmartItemId:s,productName:p&&p.productName.length>t.length?p.productName:t,purchaseCount:(p?p.purchaseCount:0)+1})};const walk=o=>{if(!o||typeof o!=='object')return;if(Array.isArray(o)){o.forEach(walk);return}const id=o.usItemId||o.itemId||o.productId;const n=o.name||o.productName||(o.productInfo&&o.productInfo.name);if(id&&typeof n==='string')add(id,n);Object.values(o).forEach(walk)};const nd=document.getElementById('__NEXT_DATA__');if(nd){try{walk(JSON.parse(nd.textContent||''))}catch{}}document.querySelectorAll('a[href*="/ip/"]').forEach(a=>{const h=a.getAttribute('href')||'';const x=h.match(/\\/ip\\/([^/?#]+)\\/(\\d{5,14})/);if(x){const t=(a.textContent||'').trim()||x[1].replace(/-/g,' ');add(x[2],t)}});const out=[...m.values()];if(!out.length){alert('No Walmart items found on this page. Open walmart.com/orders or walmart.com/my-items first.');return}const b=new Blob([JSON.stringify(out,null,2)],{type:'application/json'});const u=URL.createObjectURL(b);const l=document.createElement('a');l.href=u;l.download='walmart-past-orders.json';l.click();URL.revokeObjectURL(u);alert('Exported '+out.length+' Walmart items to walmart-past-orders.json — drop it into Forager!')})();`;

export const WALMART_BOOKMARKLET_HREF = `javascript:${WALMART_BOOKMARKLET_CODE}`;
