import { describe, expect, it } from 'vitest';
import type { WalmartPurchaseItem } from '../walmartOrderHistory';
import {
  EMPTY_ORDER_QUEUE,
  extractWalmartOrderIdFromUrl,
  formatShortOrderId,
  getOrderQueueSummary,
  markOrderSkipped,
  markOrdersScanned,
  mergeDiscoveredOrders,
  mergeOrderQueueState,
  syncScannedFromHistory,
  unskipOrder,
} from '../walmartOrderQueue';

describe('walmartOrderQueue', () => {
  it('merges discovered orders idempotently, sorts newest-first, and ignores non-order IDs', () => {
    let state = mergeDiscoveredOrders(EMPTY_ORDER_QUEUE, [
      { orderId: '20001111111111', orderDate: '2026-10-12' },
      { orderId: '20003333333333', orderDate: '2026-11-24' },
      { orderId: 'page:orders', orderDate: '2026-11-25' },
      { orderId: '123', orderDate: '2026-11-25' },
    ]);

    expect(state.discoveredOrders.map((o) => o.orderId)).toEqual([
      '20003333333333',
      '20001111111111',
    ]);

    // Merging same order with a date enriches it without duplicating
    state = mergeDiscoveredOrders(state, [
      { orderId: '20002222222222', orderDate: 'Nov 10, 2026' },
      { orderId: '20003333333333', orderDate: '2026-11-24' },
    ]);
    expect(state.discoveredOrders.map((o) => o.orderId)).toEqual([
      '20003333333333',
      '20002222222222',
      '20001111111111',
    ]);
    expect(state.discoveredOrders[1].orderDate).toBe('2026-11-10');
  });

  it('tracks scanned and skipped orders and points to the next unscanned order', () => {
    let state = mergeDiscoveredOrders(EMPTY_ORDER_QUEUE, [
      { orderId: '20003333333333', orderDate: '2026-11-24' },
      { orderId: '20002222222222', orderDate: '2026-11-17' },
      { orderId: '20001111111111', orderDate: '2026-11-10' },
    ]);

    // Initially newest order is next
    let summary = getOrderQueueSummary(state);
    expect(summary.total).toBe(3);
    expect(summary.scannedCount).toBe(0);
    expect(summary.remainingCount).toBe(3);
    expect(summary.nextOrder?.orderId).toBe('20003333333333');
    expect(summary.items[0].status).toBe('next');

    // Mark newest order scanned -> advances to 20002222222222
    state = markOrdersScanned(state, ['20003333333333']);
    summary = getOrderQueueSummary(state);
    expect(summary.scannedCount).toBe(1);
    expect(summary.remainingCount).toBe(2);
    expect(summary.nextOrder?.orderId).toBe('20002222222222');
    expect(summary.items[0].status).toBe('scanned');
    expect(summary.items[1].status).toBe('next');

    // Skip 20002222222222 -> advances to 20001111111111
    state = markOrderSkipped(state, '20002222222222');
    summary = getOrderQueueSummary(state);
    expect(summary.skippedCount).toBe(1);
    expect(summary.remainingCount).toBe(1);
    expect(summary.nextOrder?.orderId).toBe('20001111111111');

    // Scanning a previously skipped order promotes it to scanned
    state = markOrdersScanned(state, ['20002222222222']);
    expect(state.skippedOrderIds).not.toContain('20002222222222');
    expect(state.scannedOrderIds).toContain('20002222222222');

    // Unskipping works cleanly
    state = markOrderSkipped(state, '20001111111111');
    expect(getOrderQueueSummary(state).nextOrder).toBeNull();
    state = unskipOrder(state, '20001111111111');
    expect(getOrderQueueSummary(state).nextOrder?.orderId).toBe('20001111111111');
  });

  it('automatically derives already-scanned orders from existing Walmart purchase history', () => {
    const history: WalmartPurchaseItem[] = [
      {
        walmartItemId: '17777211',
        productName: 'Kerrygold Butter',
        purchaseCount: 2,
        lastPurchasedAt: '2026-11-24',
        orderIds: ['20003333333333', 'page:my-items'],
      },
    ];

    const discovered = mergeDiscoveredOrders(EMPTY_ORDER_QUEUE, [
      { orderId: '20003333333333', orderDate: '2026-11-24' },
      { orderId: '20002222222222', orderDate: '2026-11-17' },
    ]);

    const synced = syncScannedFromHistory(discovered, history);
    const summary = getOrderQueueSummary(synced);
    expect(summary.scannedCount).toBe(1);
    expect(summary.nextOrder?.orderId).toBe('20002222222222');
  });

  it('merges local and cloud queue state idempotently across devices', () => {
    const local = markOrdersScanned(
      mergeDiscoveredOrders(EMPTY_ORDER_QUEUE, [
        { orderId: '20003333333333', orderDate: '2026-11-24' },
        { orderId: '20002222222222', orderDate: '2026-11-17' },
      ]),
      ['20003333333333'],
    );
    const cloud = markOrderSkipped(
      mergeDiscoveredOrders(EMPTY_ORDER_QUEUE, [
        { orderId: '20002222222222', orderDate: '2026-11-17' },
        { orderId: '20001111111111', orderDate: '2026-11-10' },
      ]),
      '20002222222222',
    );

    const merged = mergeOrderQueueState(local, cloud);
    expect(merged.discoveredOrders).toHaveLength(3);
    expect(merged.scannedOrderIds).toEqual(['20003333333333']);
    expect(merged.skippedOrderIds).toEqual(['20002222222222']);
    expect(getOrderQueueSummary(merged).nextOrder?.orderId).toBe('20001111111111');
  });

  it('extracts order IDs from Walmart URLs and formats compact labels', () => {
    expect(extractWalmartOrderIdFromUrl('https://www.walmart.com/orders/20001234567890')).toBe(
      '20001234567890',
    );
    expect(extractWalmartOrderIdFromUrl('/orders/20001234567890?groupId=1')).toBe('20001234567890');
    expect(extractWalmartOrderIdFromUrl('/orders')).toBeUndefined();
    expect(formatShortOrderId('20001234567890')).toBe('#…567890');
  });
});
