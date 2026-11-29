import type { WalmartPurchaseItem } from './walmartOrderHistory';

export const REAL_WALMART_ORDER_ID_RE = /^\d{8,24}$/;

export interface DiscoveredWalmartOrder {
  orderId: string;
  orderDate?: string;
  discoveredAt?: string;
}

export interface WalmartOrderQueueState {
  discoveredOrders: DiscoveredWalmartOrder[];
  scannedOrderIds: string[];
  skippedOrderIds: string[];
}

export type OrderQueueItemStatus = 'scanned' | 'skipped' | 'active' | 'next' | 'pending';

export interface OrderQueueEntry {
  orderId: string;
  orderDate?: string;
  status: OrderQueueItemStatus;
}

export interface OrderQueueSummary {
  total: number;
  scannedCount: number;
  skippedCount: number;
  remainingCount: number;
  nextOrder: DiscoveredWalmartOrder | null;
  items: OrderQueueEntry[];
}

export const EMPTY_ORDER_QUEUE: WalmartOrderQueueState = {
  discoveredOrders: [],
  scannedOrderIds: [],
  skippedOrderIds: [],
};

export function isRealWalmartOrderId(value?: string | null): value is string {
  return typeof value === 'string' && REAL_WALMART_ORDER_ID_RE.test(value.trim());
}

function normalizeDateDay(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString().slice(0, 10);
}

function sortOrdersNewestFirst(orders: DiscoveredWalmartOrder[]): DiscoveredWalmartOrder[] {
  return [...orders].sort((a, b) => {
    const aDate = a.orderDate ?? '';
    const bDate = b.orderDate ?? '';
    if (aDate !== bDate) return bDate.localeCompare(aDate);
    // Higher numeric Walmart order IDs are generally newer
    if (a.orderId.length !== b.orderId.length) return b.orderId.length - a.orderId.length;
    return b.orderId.localeCompare(a.orderId);
  });
}

export function formatShortOrderId(orderId: string): string {
  const clean = orderId.trim();
  if (clean.length <= 6) return `#${clean}`;
  return `#…${clean.slice(-6)}`;
}

export function extractWalmartOrderIdFromUrl(urlOrPath?: string | null): string | undefined {
  if (!urlOrPath || typeof urlOrPath !== 'string') return undefined;
  const match = urlOrPath.match(/\/orders\/(\d{8,24})(?:[/?#]|$)/i);
  return match ? match[1] : undefined;
}

export function mergeDiscoveredOrders(
  state: WalmartOrderQueueState,
  incoming: DiscoveredWalmartOrder[],
): WalmartOrderQueueState {
  if (!incoming || incoming.length === 0) return state;

  const byId = new Map<string, DiscoveredWalmartOrder>();
  for (const order of state.discoveredOrders) {
    if (isRealWalmartOrderId(order.orderId)) {
      byId.set(order.orderId.trim(), {
        orderId: order.orderId.trim(),
        orderDate: normalizeDateDay(order.orderDate),
        discoveredAt: order.discoveredAt,
      });
    }
  }

  let changed = false;
  for (const order of incoming) {
    if (!order || !isRealWalmartOrderId(order.orderId)) continue;
    const id = order.orderId.trim();
    const cleanDate = normalizeDateDay(order.orderDate);
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, {
        orderId: id,
        orderDate: cleanDate,
        discoveredAt: order.discoveredAt || new Date().toISOString(),
      });
      changed = true;
    } else if (cleanDate && (!prev.orderDate || cleanDate > prev.orderDate)) {
      byId.set(id, { ...prev, orderDate: cleanDate });
      changed = true;
    }
  }

  if (!changed) return state;

  return {
    ...state,
    discoveredOrders: sortOrdersNewestFirst(Array.from(byId.values())),
  };
}

export function markOrdersScanned(
  state: WalmartOrderQueueState,
  orderIds: string[],
  orderDatesById?: Record<string, string | undefined>,
): WalmartOrderQueueState {
  const validIds = orderIds.map((id) => id.trim()).filter((id) => isRealWalmartOrderId(id));
  if (validIds.length === 0) return state;

  const withDiscovered = mergeDiscoveredOrders(
    state,
    validIds.map((orderId) => ({ orderId, orderDate: orderDatesById?.[orderId] })),
  );

  const scannedSet = new Set(withDiscovered.scannedOrderIds);
  let scannedChanged = false;
  for (const id of validIds) {
    if (!scannedSet.has(id)) {
      scannedSet.add(id);
      scannedChanged = true;
    }
  }

  const nextSkipped = withDiscovered.skippedOrderIds.filter((id) => !scannedSet.has(id));
  const skippedChanged = nextSkipped.length !== withDiscovered.skippedOrderIds.length;

  if (!scannedChanged && !skippedChanged && withDiscovered === state) return state;

  return {
    ...withDiscovered,
    scannedOrderIds: Array.from(scannedSet),
    skippedOrderIds: nextSkipped,
  };
}

export function markOrderSkipped(
  state: WalmartOrderQueueState,
  orderId: string,
): WalmartOrderQueueState {
  if (!isRealWalmartOrderId(orderId)) return state;
  const id = orderId.trim();
  if (state.scannedOrderIds.includes(id) || state.skippedOrderIds.includes(id)) {
    return state;
  }
  const withDiscovered = mergeDiscoveredOrders(state, [{ orderId: id }]);
  return {
    ...withDiscovered,
    skippedOrderIds: [...withDiscovered.skippedOrderIds, id],
  };
}

export function unskipOrder(
  state: WalmartOrderQueueState,
  orderId: string,
): WalmartOrderQueueState {
  const id = orderId.trim();
  if (!state.skippedOrderIds.includes(id)) return state;
  return {
    ...state,
    skippedOrderIds: state.skippedOrderIds.filter((item) => item !== id),
  };
}

/**
 * Ensures any real Walmart order ID already recorded on saved purchase history
 * items is marked scanned in the queue (and included in discovered orders).
 */
export function syncScannedFromHistory(
  state: WalmartOrderQueueState,
  purchaseHistory: WalmartPurchaseItem[],
): WalmartOrderQueueState {
  const orderIds: string[] = [];
  const datesById: Record<string, string | undefined> = {};

  for (const item of purchaseHistory) {
    if (!Array.isArray(item.orderIds)) continue;
    for (const rawId of item.orderIds) {
      if (!isRealWalmartOrderId(rawId)) continue;
      const id = rawId.trim();
      orderIds.push(id);
      if (item.lastPurchasedAt && !datesById[id]) {
        datesById[id] = item.lastPurchasedAt;
      }
    }
  }

  if (orderIds.length === 0) return state;
  return markOrdersScanned(state, orderIds, datesById);
}

export function getOrderQueueSummary(
  state: WalmartOrderQueueState,
  activeOrderId?: string | null,
): OrderQueueSummary {
  const scannedSet = new Set(state.scannedOrderIds);
  const skippedSet = new Set(state.skippedOrderIds);
  const cleanActiveId = isRealWalmartOrderId(activeOrderId) ? activeOrderId.trim() : undefined;

  const sortedOrders = sortOrdersNewestFirst(state.discoveredOrders);

  let nextOrder: DiscoveredWalmartOrder | null = null;
  for (const order of sortedOrders) {
    if (!scannedSet.has(order.orderId) && !skippedSet.has(order.orderId)) {
      nextOrder = order;
      break;
    }
  }

  let scannedCount = 0;
  let skippedCount = 0;
  let remainingCount = 0;

  const items: OrderQueueEntry[] = sortedOrders.map((order) => {
    if (scannedSet.has(order.orderId)) {
      scannedCount += 1;
      return { orderId: order.orderId, orderDate: order.orderDate, status: 'scanned' };
    }
    if (skippedSet.has(order.orderId)) {
      skippedCount += 1;
      return { orderId: order.orderId, orderDate: order.orderDate, status: 'skipped' };
    }
    remainingCount += 1;
    if (cleanActiveId && order.orderId === cleanActiveId) {
      return { orderId: order.orderId, orderDate: order.orderDate, status: 'active' };
    }
    if (nextOrder && order.orderId === nextOrder.orderId) {
      return { orderId: order.orderId, orderDate: order.orderDate, status: 'next' };
    }
    return { orderId: order.orderId, orderDate: order.orderDate, status: 'pending' };
  });

  return {
    total: sortedOrders.length,
    scannedCount,
    skippedCount,
    remainingCount,
    nextOrder,
    items,
  };
}

export function mergeOrderQueueState(
  local?: WalmartOrderQueueState,
  cloud?: WalmartOrderQueueState,
): WalmartOrderQueueState {
  const base = local ?? EMPTY_ORDER_QUEUE;
  const remote = cloud ?? EMPTY_ORDER_QUEUE;

  let merged = mergeDiscoveredOrders(base, remote.discoveredOrders);
  merged = markOrdersScanned(merged, [...base.scannedOrderIds, ...remote.scannedOrderIds]);

  const scannedSet = new Set(merged.scannedOrderIds);
  const mergedSkipped = Array.from(
    new Set([...base.skippedOrderIds, ...remote.skippedOrderIds]),
  ).filter((id) => isRealWalmartOrderId(id) && !scannedSet.has(id));

  return {
    ...merged,
    skippedOrderIds: mergedSkipped,
  };
}
