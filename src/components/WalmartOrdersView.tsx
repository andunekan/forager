import { useMemo, useState } from 'react';
import {
  ArrowRight,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShoppingBag,
  SkipForward,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  formatUsdPrice,
  normalizeIngredientSkuKey,
  parseWalmartOrdersCsv,
  parseWalmartOrdersHtml,
  parseWalmartOrdersJson,
  parseWalmartOrdersSpreadsheet,
  parseWalmartOrdersText,
  SAMPLE_WALMART_ORDERS_CSV,
  WALMART_BOOKMARKLET_CODE,
  WALMART_BOOKMARKLET_HREF,
  type WalmartPurchaseItem,
} from '../domain/walmartOrderHistory';
import {
  EMPTY_ORDER_QUEUE,
  formatShortOrderId,
  getOrderQueueSummary,
  type DiscoveredWalmartOrder,
  type WalmartOrderQueueState,
} from '../domain/walmartOrderQueue';
import {
  isChromeExtension,
  openWalmartOrderInTab,
  openWalmartOrdersTab,
  returnToWalmartOrdersList,
  syncFullWalmartOrderHistory,
  type WalmartObserverStatus,
} from '../extension/chromeBridge';
import type { FirebaseUserSummary } from '../firebase/firebaseClient';

export interface WalmartOrdersViewProps {
  purchaseHistory: WalmartPurchaseItem[];
  preferredSkus: Record<string, string>;
  observerStatus: WalmartObserverStatus | null;
  orderQueue?: WalmartOrderQueueState;
  lastSyncedAt: string | null;
  firebaseEnabled: boolean;
  firebaseUser: FirebaseUserSummary | null;
  onSignInWithGoogle: () => Promise<void>;
  onImportHistory: (items: WalmartPurchaseItem[]) => void;
  onReplaceHistory?: (items: WalmartPurchaseItem[]) => void;
  onResetCounts?: () => void;
  onRemoveHistoryItem: (walmartItemId: string) => void;
  onClearHistory: () => void;
  onSetPreferredSku: (ingredientName: string, itemId: string) => void;
  onRemovePreferredSku: (ingredientKey: string) => void;
  onAddItemToList: (item: WalmartPurchaseItem) => void;
  onRefreshObserverStatus?: () => Promise<void>;
  onRecordScanOrders?: (discovered: DiscoveredWalmartOrder[], scannedIds: string[]) => void;
  onSkipOrder?: (orderId: string) => void;
  onUnskipOrder?: (orderId: string) => void;
  onResetOrderQueue?: () => void;
}

type OrdersFilter = 'all' | 'frequent' | 'pinned';
type OrdersSort = 'frequency' | 'recent' | 'name';

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

function formatRelativeTime(iso?: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function suggestIngredientKey(productName: string): string {
  const cleaned = normalizeIngredientSkuKey(
    productName
      .replace(/,.*$/, '')
      .replace(/\b\d+(?:\.\d+)?\s*(?:fl\s*oz|oz|lb|lbs|gal|ct|count|pack|pk|qt|pt|ml|l|g|kg)\b/gi, '')
      .trim(),
  );
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length <= 3) return cleaned;
  return words.slice(-2).join(' ');
}

export function WalmartOrdersView({
  purchaseHistory,
  preferredSkus,
  observerStatus,
  orderQueue,
  lastSyncedAt,
  firebaseEnabled,
  firebaseUser,
  onSignInWithGoogle,
  onImportHistory,
  onReplaceHistory,
  onResetCounts,
  onRemoveHistoryItem,
  onClearHistory,
  onSetPreferredSku,
  onRemovePreferredSku,
  onAddItemToList,
  onRefreshObserverStatus,
  onRecordScanOrders,
  onSkipOrder,
  onUnskipOrder,
  onResetOrderQueue,
}: WalmartOrdersViewProps) {
  const inExtension = isChromeExtension();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<OrdersFilter>('all');
  const [sortBy, setSortBy] = useState<OrdersSort>('frequency');
  const [syncing, setSyncing] = useState(false);
  const [openingOrderId, setOpeningOrderId] = useState<string | null>(null);
  const [showOrderQueue, setShowOrderQueue] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pinningItemId, setPinningItemId] = useState<string | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [orderPaste, setOrderPaste] = useState('');
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const queueSummary = useMemo(
    () => getOrderQueueSummary(orderQueue ?? EMPTY_ORDER_QUEUE, observerStatus?.activeOrderId),
    [orderQueue, observerStatus?.activeOrderId],
  );
  const hasGuidedNext = Boolean(queueSummary.nextOrder);
  const progressPct =
    queueSummary.total > 0
      ? Math.round((queueSummary.scannedCount / queueSummary.total) * 100)
      : 0;

  const pinnedBySku = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [ingredientKey, skuId] of Object.entries(preferredSkus)) {
      const existing = map.get(skuId) ?? [];
      existing.push(ingredientKey);
      map.set(skuId, existing);
    }
    return map;
  }, [preferredSkus]);

  const preferredEntries = useMemo(() => Object.entries(preferredSkus), [preferredSkus]);

  const visibleHistory = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = purchaseHistory.filter((item) => {
      if (filter === 'frequent' && item.purchaseCount < 2) return false;
      if (filter === 'pinned' && !pinnedBySku.has(item.walmartItemId)) return false;
      if (!q) return true;
      const pinnedNames = (pinnedBySku.get(item.walmartItemId) ?? []).join(' ').toLowerCase();
      return (
        item.productName.toLowerCase().includes(q) ||
        item.walmartItemId.includes(q) ||
        pinnedNames.includes(q)
      );
    });

    list = [...list].sort((a, b) => {
      if (sortBy === 'name') {
        return a.productName.localeCompare(b.productName);
      }
      if (sortBy === 'recent') {
        const aTime = a.lastPurchasedAt ? Date.parse(a.lastPurchasedAt) || 0 : 0;
        const bTime = b.lastPurchasedAt ? Date.parse(b.lastPurchasedAt) || 0 : 0;
        if (bTime !== aTime) return bTime - aTime;
      }
      if (b.purchaseCount !== a.purchaseCount) return b.purchaseCount - a.purchaseCount;
      return a.productName.localeCompare(b.productName);
    });

    return list;
  }, [purchaseHistory, search, filter, sortBy, pinnedBySku]);

  const statusMeta = useMemo(() => {
    const updatedLabel = formatRelativeTime(observerStatus?.updatedAt || lastSyncedAt);

    if (!inExtension) {
      if (purchaseHistory.length > 0) {
        return {
          tone: 'active' as const,
          headline: `${purchaseHistory.length} Walmart product${purchaseHistory.length === 1 ? '' : 's'} in your personal database`,
          detail: updatedLabel
            ? `Last updated ${updatedLabel}. Items captured in the Forager browser extension sync here automatically.`
            : 'Items captured in the Forager browser extension sync here automatically when you are signed in.',
        };
      }
      return {
        tone: 'idle' as const,
        headline: 'No Walmart order history synced yet',
        detail:
          'Install the Forager browser extension and visit walmart.com/orders to capture automatically, or upload an order export below.',
      };
    }

    if (observerStatus?.state === 'verification_gate') {
      return {
        tone: 'paused' as const,
        headline: 'Paused — Walmart asked for human verification',
        detail:
          'Complete the verification prompt directly in your Walmart tab, then click Scan order history.',
      };
    }

    if (observerStatus?.onWalmartOrdersPage) {
      const pageLabel = observerStatus.pathname || '/orders';
      if (observerStatus.visibleItemCount > 0) {
        return {
          tone: 'active' as const,
          headline: `Reading ${pageLabel} · ${observerStatus.visibleItemCount} product${observerStatus.visibleItemCount === 1 ? '' : 's'} detected on page`,
          detail: updatedLabel
            ? `Active capture checked ${updatedLabel}. Scroll down or click Scan order history to fetch items inside individual orders.`
            : 'Scroll down or click Scan order history to fetch items inside individual orders.',
        };
      }
      if ((observerStatus.orderLinksCount ?? 0) > 0) {
        return {
          tone: 'watching' as const,
          headline: `Connected to ${pageLabel} · ${observerStatus.orderLinksCount} order${observerStatus.orderLinksCount === 1 ? '' : 's'} detected`,
          detail:
            'Walmart’s summary list hides individual product SKUs until opened. Click "Open next order" below to step through orders, or run a scan.',
        };
      }
      return {
        tone: 'watching' as const,
        headline: `Watching ${pageLabel} · waiting for order items to load`,
        detail:
          'Scroll through your orders, open a past order, or click "Scan order history" to pull in your recent purchases.',
      };
    }

    if (observerStatus?.state === 'captured' && observerStatus.visibleItemCount > 0) {
      return {
        tone: 'active' as const,
        headline: `Last read ${observerStatus.pathname || 'walmart.com/orders'} · ${observerStatus.visibleItemCount} item${observerStatus.visibleItemCount === 1 ? '' : 's'} seen`,
        detail: updatedLabel
          ? `Last extension activity ${updatedLabel}. Open walmart.com/orders anytime to capture newer orders.`
          : 'Open walmart.com/orders anytime to capture newer orders.',
      };
    }

    return {
      tone: 'idle' as const,
      headline:
        purchaseHistory.length > 0
          ? `Extension ready · ${purchaseHistory.length} Walmart product${purchaseHistory.length === 1 ? '' : 's'} saved`
          : 'Extension ready — open walmart.com/orders to start reading',
      detail:
        'Open your Walmart Purchase History tab and Forager will watch for purchased items automatically, or run a guided scan in one click.',
    };
  }, [inExtension, observerStatus, lastSyncedAt, purchaseHistory.length]);

  const handleOpenOrder = async (orderId: string) => {
    setOpeningOrderId(orderId);
    try {
      await openWalmartOrderInTab(orderId);
    } finally {
      setOpeningOrderId(null);
    }
  };

  const handleScanNow = async (replaceExisting = false) => {
    setSyncing(true);
    setFeedback(
      replaceExisting
        ? 'Rebuilding Walmart order history from scratch…'
        : 'Scanning your Walmart order history and Buy It Again items…',
    );
    try {
      const result = await syncFullWalmartOrderHistory();
      if (
        onRecordScanOrders &&
        ((result.discoveredOrders?.length ?? 0) > 0 || (result.scannedOrderIds?.length ?? 0) > 0)
      ) {
        onRecordScanOrders(result.discoveredOrders ?? [], result.scannedOrderIds ?? []);
      }
      if (result.items.length > 0) {
        if (replaceExisting && onReplaceHistory) {
          onReplaceHistory(result.items);
        } else {
          onImportHistory(result.items);
        }
      }
      if (result.stoppedByVerification) {
        setFeedback(
          result.error || 'Walmart requested human verification — scan paused safely.',
        );
      } else if (result.items.length > 0) {
        setFeedback(
          `${replaceExisting ? 'Rebuilt' : 'Synced'} ${result.items.length} item${result.items.length === 1 ? '' : 's'} across ${result.pagesScanned} Walmart page${result.pagesScanned === 1 ? '' : 's'}.`,
        );
      } else {
        setFeedback(
          result.error ||
            'No items found yet — open walmart.com/orders, scroll your orders, and try again.',
        );
      }
      await onRefreshObserverStatus?.();
    } finally {
      setSyncing(false);
    }
  };

  const handleOrderFileUpload = async (file: File | undefined) => {
    if (!file) return;
    setFeedback(null);
    try {
      const lower = file.name.toLowerCase();
      let parsed: WalmartPurchaseItem[] = [];

      if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
        const buffer = await file.arrayBuffer();
        parsed = parseWalmartOrdersSpreadsheet(buffer);
      } else {
        const text = await readFileAsText(file);
        if (lower.endsWith('.json')) {
          parsed = parseWalmartOrdersJson(text);
        } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
          parsed = parseWalmartOrdersHtml(text);
        } else if (lower.endsWith('.csv') || lower.endsWith('.tsv') || file.type === 'text/csv') {
          parsed = parseWalmartOrdersCsv(text);
        } else {
          parsed = parseWalmartOrdersText(text);
        }
      }

      if (parsed.length === 0) {
        setFeedback(
          'No Walmart items found in that file. Try a saved walmart.com/orders page, JSON, or CSV export.',
        );
      } else {
        onImportHistory(parsed);
        setFeedback(
          `Imported ${parsed.length} item${parsed.length === 1 ? '' : 's'} into your Walmart order database.`,
        );
      }
    } catch {
      setFeedback('Could not read that file. Try .html, .json, .csv, or .xlsx.');
    }
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(WALMART_BOOKMARKLET_CODE);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleDownloadSampleOrders = () => {
    const blob = new Blob([SAMPLE_WALMART_ORDERS_CSV], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sample-walmart-orders.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section aria-label="Walmart order history" className="orders-view">
      <div className="view-header">
        <div>
          <h1 className="view-title">Walmart orders</h1>
          <p className="view-subtitle">
            {purchaseHistory.length > 0
              ? `${purchaseHistory.length} saved product${purchaseHistory.length === 1 ? '' : 's'} · ${preferredEntries.length} preferred SKU${preferredEntries.length === 1 ? '' : 's'}`
              : 'Your personal Walmart grocery SKU database'}
          </p>
        </div>
      </div>

      {/* Live extension reading status & Forager account sync strip */}
      <div className="orders-status-card" role="status" aria-live="polite">
        <div className="orders-status-main">
          <div className="orders-status-row">
            <span
              className={`status-dot status-dot-${statusMeta.tone}`}
              aria-hidden="true"
            />
            <span className="orders-status-headline">{statusMeta.headline}</span>
          </div>
          {(statusMeta.tone === 'watching' ||
            statusMeta.tone === 'paused' ||
            purchaseHistory.length === 0) && (
            <p className="orders-status-detail">{statusMeta.detail}</p>
          )}
        </div>

        <div className="orders-status-actions">
          {inExtension && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void openWalmartOrdersTab()}
              >
                <ExternalLink size={13} />
                Open Walmart Orders
              </button>
              <button
                type="button"
                className={`btn btn-sm ${hasGuidedNext ? 'btn-surface' : 'btn-sage'}`}
                disabled={syncing}
                onClick={() => void handleScanNow(false)}
              >
                <RefreshCw size={13} />
                {syncing ? 'Scanning…' : 'Scan order history'}
              </button>
              {purchaseHistory.length > 0 && onReplaceHistory && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={syncing}
                  onClick={() => void handleScanNow(true)}
                >
                  Reset &amp; rescan
                </button>
              )}
              {onRefreshObserverStatus && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void onRefreshObserverStatus()}
                >
                  Check tab
                </button>
              )}
            </div>
          )}

          {firebaseUser ? (
            <span className="sync-account-pill">
              <CheckCircle2 size={13} />
              Synced to {firebaseUser.email || firebaseUser.displayName || 'your account'}
            </span>
          ) : firebaseEnabled ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void onSignInWithGoogle()}
            >
              Sign in to sync
            </button>
          ) : null}
        </div>

        {feedback && (
          <div className="transform-feedback" style={{ marginTop: '0.15rem' }}>
            <span>{feedback}</span>
          </div>
        )}
      </div>

      {/* Guided order-by-order walkthrough */}
      {queueSummary.total > 0 && (
        <div className="order-guide-card" aria-label="Order scan walkthrough">
          <div className="order-guide-top">
            <div className="order-guide-progress-text">
              {queueSummary.remainingCount > 0 ? (
                <>
                  <span className="order-guide-count">
                    {queueSummary.scannedCount} of {queueSummary.total} orders scanned
                  </span>
                  <span className="order-guide-meta">
                    · {queueSummary.remainingCount} left
                    {queueSummary.skippedCount > 0 ? ` · ${queueSummary.skippedCount} skipped` : ''}
                  </span>
                </>
              ) : (
                <>
                  <Check size={14} className="order-guide-done-icon" aria-hidden="true" />
                  <span className="order-guide-count">
                    All {queueSummary.total} discovered orders scanned
                  </span>
                  {queueSummary.skippedCount > 0 && (
                    <span className="order-guide-meta">· {queueSummary.skippedCount} skipped</span>
                  )}
                </>
              )}
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-expanded={showOrderQueue}
              onClick={() => setShowOrderQueue((prev) => !prev)}
            >
              {showOrderQueue ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              Queue ({queueSummary.total})
            </button>
          </div>

          <div
            className="order-guide-bar"
            role="progressbar"
            aria-label="Walmart orders scanned"
            aria-valuenow={queueSummary.scannedCount}
            aria-valuemin={0}
            aria-valuemax={queueSummary.total}
          >
            <div className="order-guide-bar-fill" style={{ width: `${progressPct}%` }} />
          </div>

          {queueSummary.nextOrder ? (
            <div className="order-guide-body">
              <div className="order-guide-next-info">
                {observerStatus?.activeOrderId === queueSummary.nextOrder.orderId &&
                observerStatus.state !== 'verification_gate' ? (
                  <span>
                    Reading <strong>{formatShortOrderId(queueSummary.nextOrder.orderId)}</strong>…
                    items save automatically
                  </span>
                ) : (
                  <span>
                    {observerStatus?.completedOrderId &&
                    observerStatus.completedOrderId !== queueSummary.nextOrder.orderId
                      ? `Saved ${formatShortOrderId(observerStatus.completedOrderId)} · `
                      : ''}
                    Next up:{' '}
                    <strong>{formatShortOrderId(queueSummary.nextOrder.orderId)}</strong>
                    {queueSummary.nextOrder.orderDate
                      ? ` · ${queueSummary.nextOrder.orderDate}`
                      : ''}
                  </span>
                )}
              </div>

              <div className="order-guide-actions">
                <button
                  type="button"
                  className="btn btn-sage btn-sm"
                  disabled={openingOrderId === queueSummary.nextOrder.orderId}
                  onClick={() => void handleOpenOrder(queueSummary.nextOrder!.orderId)}
                >
                  Open next order
                  <ArrowRight size={13} />
                </button>
                {onSkipOrder && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onSkipOrder(queueSummary.nextOrder!.orderId)}
                  >
                    <SkipForward size={12} />
                    Skip
                  </button>
                )}
                {observerStatus?.activeOrderId && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void returnToWalmartOrdersList()}
                  >
                    Orders list
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="order-guide-body">
              <span className="order-guide-next-info">
                Scroll or open the next page on Walmart Orders to discover older orders.
              </span>
              <button
                type="button"
                className="btn btn-surface btn-sm"
                onClick={() => void returnToWalmartOrdersList()}
              >
                <ExternalLink size={12} />
                Back to Orders list
              </button>
            </div>
          )}

          {showOrderQueue && (
            <div className="order-guide-queue">
              <div className="order-guide-queue-list">
                {queueSummary.items.map((entry) => (
                  <div
                    key={entry.orderId}
                    className={`order-guide-queue-row order-guide-status-${entry.status}`}
                  >
                    <div className="order-guide-queue-main">
                      <span className="order-guide-queue-mark" aria-hidden="true">
                        {entry.status === 'scanned' ? (
                          <Check size={12} />
                        ) : entry.status === 'next' ? (
                          <ArrowRight size={12} />
                        ) : entry.status === 'skipped' ? (
                          '—'
                        ) : (
                          '○'
                        )}
                      </span>
                      <span className="order-guide-queue-id">
                        {formatShortOrderId(entry.orderId)}
                      </span>
                      {entry.orderDate && (
                        <span className="order-guide-queue-date">{entry.orderDate}</span>
                      )}
                      <span className="order-guide-queue-label">
                        {entry.status === 'scanned'
                          ? 'Scanned'
                          : entry.status === 'next'
                            ? 'Next'
                            : entry.status === 'active'
                              ? 'Reading'
                              : entry.status === 'skipped'
                                ? 'Skipped'
                                : 'Pending'}
                      </span>
                    </div>
                    <div className="order-guide-queue-actions">
                      {entry.status === 'skipped' && onUnskipOrder && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => onUnskipOrder(entry.orderId)}
                        >
                          Restore
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-label={`Open order ${entry.orderId}`}
                        onClick={() => void handleOpenOrder(entry.orderId)}
                      >
                        Open
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {onResetOrderQueue && (
                <div className="order-guide-queue-footer">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={onResetOrderQueue}
                  >
                    Reset order queue
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Browsable order history list */}
      {purchaseHistory.length > 0 ? (
        <div className="orders-browser">
          <div className="orders-toolbar">
            <div className="search-wrap" style={{ flex: 1, minWidth: '180px' }}>
              <Search size={14} />
              <input
                type="search"
                className="search-input"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={`Search ${purchaseHistory.length} items or SKU #…`}
                aria-label="Search Walmart order history"
              />
            </div>

            <div className="orders-toolbar-right">
              <div className="orders-filter-pills" role="group" aria-label="Filter Walmart orders">
                <button
                  type="button"
                  className={`pill-btn ${filter === 'all' ? 'active' : ''}`}
                  onClick={() => setFilter('all')}
                >
                  All
                </button>
                <button
                  type="button"
                  className={`pill-btn ${filter === 'frequent' ? 'active' : ''}`}
                  onClick={() => setFilter('frequent')}
                >
                  Frequent (2+×)
                </button>
                <button
                  type="button"
                  className={`pill-btn ${filter === 'pinned' ? 'active' : ''}`}
                  onClick={() => setFilter('pinned')}
                >
                  Pinned ({preferredEntries.length})
                </button>
              </div>

              <select
                className="field-select orders-sort-select"
                aria-label="Sort Walmart order history"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as OrdersSort)}
              >
                <option value="frequency">Most bought</option>
                <option value="recent">Recently bought</option>
                <option value="name">Name A–Z</option>
              </select>
            </div>
          </div>

          {visibleHistory.length === 0 ? (
            <div className="empty-state" style={{ padding: '2rem 1rem' }}>
              <p>No saved Walmart products match your filter.</p>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setSearch('');
                  setFilter('all');
                }}
              >
                Reset filters
              </button>
            </div>
          ) : (
            <div className="orders-list">
              {visibleHistory.map((item) => {
                const pinnedIngredients = pinnedBySku.get(item.walmartItemId) ?? [];
                const isPinning = pinningItemId === item.walmartItemId;

                return (
                  <article key={item.walmartItemId} className="order-item-card">
                    <div className="order-item-row">
                      <div className="order-item-info">
                        <a
                          href={`https://www.walmart.com/ip/${item.walmartItemId}`}
                          target="_blank"
                          rel="noreferrer"
                          className="order-item-title"
                        >
                          <span className="order-item-title-text">{item.productName}</span>
                          <ExternalLink size={11} aria-hidden="true" className="order-ext-icon" />
                        </a>
                        <div className="order-item-meta">
                          <span>Bought {item.purchaseCount}×</span>
                          {formatUsdPrice(item.lastPrice) && (
                            <span>· {formatUsdPrice(item.lastPrice)}</span>
                          )}
                          <span>· #{item.walmartItemId}</span>
                          {item.packageLabel && <span>· {item.packageLabel}</span>}
                          {item.lastPurchasedAt && <span>· {item.lastPurchasedAt}</span>}
                        </div>
                        {pinnedIngredients.length > 0 && (
                          <div className="order-pinned-tags">
                            {pinnedIngredients.map((key) => (
                              <span key={key} className="order-pinned-pill">
                                <Pin size={10} aria-hidden="true" />
                                Preferred for: {key}
                                <button
                                  type="button"
                                  className="order-pinned-remove"
                                  aria-label={`Remove preferred SKU for ${key}`}
                                  onClick={() => onRemovePreferredSku(key)}
                                >
                                  ×
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="order-item-actions row-quiet-action">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={`Pin ${item.productName} for an ingredient`}
                          onClick={() => {
                            if (isPinning) {
                              setPinningItemId(null);
                              setPinInput('');
                            } else {
                              setPinningItemId(item.walmartItemId);
                              setPinInput(suggestIngredientKey(item.productName));
                            }
                          }}
                        >
                          <Pin size={12} />
                          Pin SKU
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={`Add ${item.productName} to grocery list`}
                          onClick={() => onAddItemToList(item)}
                        >
                          <Plus size={12} />
                          List
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Remove ${item.productName} from history`}
                          onClick={() => onRemoveHistoryItem(item.walmartItemId)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>

                    {isPinning && (
                      <form
                        className="order-pin-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = pinInput.trim();
                          if (!trimmed) return;
                          onSetPreferredSku(trimmed, item.walmartItemId);
                          setPinningItemId(null);
                          setPinInput('');
                        }}
                      >
                        <input
                          type="text"
                          className="field-input"
                          value={pinInput}
                          onChange={(e) => setPinInput(e.target.value)}
                          placeholder="Ingredient name (e.g. unsalted butter, whole milk)…"
                          aria-label={`Ingredient name for ${item.productName}`}
                        />
                        <button
                          type="submit"
                          className="btn btn-sage btn-sm"
                          disabled={!pinInput.trim()}
                        >
                          Save preferred SKU
                        </button>
                      </form>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="empty-state orders-empty-card">
          <ShoppingBag size={28} color="var(--sage-ink)" aria-hidden="true" />
          <h2>No Walmart orders captured yet</h2>
          <p>
            {inExtension
              ? 'Open walmart.com/orders and click "Scan order history", or scroll through a past order — captured items will appear right here as you browse.'
              : 'Use the Forager extension on walmart.com/orders to capture your history automatically, or import a saved order file below.'}
          </p>
          <div style={{ display: 'flex', gap: '0.6rem', justifyContent: 'center', flexWrap: 'wrap' }}>
            {inExtension ? (
              <>
                <button
                  type="button"
                  className="btn btn-sage"
                  onClick={() => void openWalmartOrdersTab()}
                >
                  <ExternalLink size={14} />
                  Open Walmart Orders
                </button>
                <button
                  type="button"
                  className="btn btn-surface"
                  disabled={syncing}
                  onClick={() => void handleScanNow()}
                >
                  <RefreshCw size={14} />
                  Scan order history
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-sage"
                onClick={() => {
                  const sample = parseWalmartOrdersCsv(SAMPLE_WALMART_ORDERS_CSV);
                  onImportHistory(sample);
                  setFeedback(`Loaded ${sample.length} sample Walmart products so you can try browsing and pinning SKUs.`);
                }}
              >
                Load sample Walmart orders
              </button>
            )}
          </div>
        </div>
      )}

      {/* Manual import / export / clear controls */}
      <details className="orders-import-details">
        <summary className="orders-import-summary">
          Import order file, paste links, or manage saved history
        </summary>
        <div className="form-grid" style={{ marginTop: '0.9rem' }}>
          <label className="dropzone">
            <Upload size={18} color="var(--mist-ink)" />
            <span style={{ fontSize: '0.88rem', fontWeight: 500 }}>Upload Walmart order file</span>
            <span style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
              Accepts saved walmart.com/orders pages (.html), .json, .csv, or .xlsx
            </span>
            <input
              type="file"
              accept=".html,.htm,.json,.csv,.tsv,.xlsx,.xls,text/csv,application/json,text/html"
              className="sr-only"
              aria-label="Upload Walmart order history file"
              onChange={(e) => void handleOrderFileUpload(e.target.files?.[0])}
            />
          </label>

          <div className="form-grid" style={{ gap: '0.45rem' }}>
            <label className="field-label" htmlFor="orders-view-paste">
              Paste Walmart product links or exported JSON
            </label>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <input
                id="orders-view-paste"
                type="text"
                className="field-input"
                value={orderPaste}
                onChange={(e) => setOrderPaste(e.target.value)}
                placeholder="Paste walmart.com/ip/... links or JSON"
              />
              <button
                type="button"
                className="btn btn-sage btn-sm"
                disabled={!orderPaste.trim()}
                onClick={() => {
                  const parsed = parseWalmartOrdersText(orderPaste);
                  if (parsed.length === 0) {
                    setFeedback('No Walmart product links found in pasted text.');
                  } else {
                    onImportHistory(parsed);
                    setOrderPaste('');
                    setFeedback(`Imported ${parsed.length} item${parsed.length === 1 ? '' : 's'}.`);
                  }
                }}
              >
                Add
              </button>
            </div>
          </div>

          <div className="bookmarklet-card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 500, fontSize: '0.86rem' }}>
                  Bookmarklet export from walmart.com/orders
                </div>
                <div style={{ fontSize: '0.76rem', color: 'var(--ink-secondary)' }}>
                  Drag to your bookmarks bar, open Walmart Purchase History, and click to export JSON.
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <a
                  href={WALMART_BOOKMARKLET_HREF}
                  className="btn btn-lavender btn-sm"
                  style={{ textDecoration: 'none' }}
                  onClick={(e) => e.preventDefault()}
                >
                  <Bookmark size={13} />
                  Export Walmart Orders
                </a>
                <button
                  type="button"
                  className="btn btn-surface btn-sm"
                  onClick={() => void handleCopySnippet()}
                >
                  {copiedSnippet ? <Check size={13} /> : <Copy size={13} />}
                  {copiedSnippet ? 'Copied' : 'Copy snippet'}
                </button>
              </div>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.5rem',
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleDownloadSampleOrders}
            >
              <Download size={14} />
              Download sample orders CSV
            </button>

            {purchaseHistory.length > 0 && (
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                {onResetCounts && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={onResetCounts}>
                    Reset counts
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm" onClick={onClearHistory}>
                  Clear saved history
                </button>
              </div>
            )}
          </div>
        </div>
      </details>
    </section>
  );
}
