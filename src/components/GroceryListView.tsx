import { useState } from 'react';
import {
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Minus,
  Plus,
  RefreshCw,
  ShoppingBag,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { AISLE_ORDER } from '../domain/groceryAggregator';
import { formatQuantity, formatUnit } from '../domain/ingredientParser';
import {
  QUICK_STAPLE_SUGGESTIONS,
  staplesToGroceryItems,
  type ProposedStaple,
} from '../domain/staplesEngine';
import {
  buildWalmartCartBatches,
  extractWalmartItemId,
  matchWalmartProducts,
  WALMART_BATCH_LIMIT,
  type WalmartFulfillment,
} from '../domain/walmartCart';
import {
  findPreferredSkuCandidates,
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
  isChromeExtension,
  openWalmartCartBatchesInChrome,
  openWalmartOrdersTab,
  syncFullWalmartOrderHistory,
} from '../extension/chromeBridge';
import type { FirebaseUserSummary } from '../firebase/firebaseClient';
import type { GroceryItem } from '../types/recipe';

interface GroceryListViewProps {
  items: GroceryItem[];
  proposedStaples?: ProposedStaple[];
  selectedStapleIds?: Set<string>;
  fulfillment: WalmartFulfillment;
  storeId: string;
  purchaseHistory: WalmartPurchaseItem[];
  preferredSkus?: Record<string, string>;
  firebaseEnabled?: boolean;
  firebaseUser?: FirebaseUserSummary | null;
  onSignInWithGoogle?: () => Promise<void>;
  onFulfillmentChange: (mode: WalmartFulfillment) => void;
  onStoreIdChange: (storeId: string) => void;
  onImportHistory: (items: WalmartPurchaseItem[]) => void;
  onRemoveHistoryItem: (walmartItemId: string) => void;
  onClearHistory: () => void;
  onToggleChecked: (id: string) => void;
  onAddExtraItem: (rawText: string) => void;
  onRemoveExtraItem: (id: string) => void;
  onSetWalmartItemId: (groceryId: string, itemId: string) => void;
  onSetPreferredSku?: (ingredientName: string, itemId: string, groceryId?: string) => void;
  onRemovePreferredSku?: (ingredientKey: string) => void;
  onToggleStaple?: (staple: ProposedStaple, nextSelected: boolean) => void;
  onMuteStaple?: (staple: ProposedStaple) => void;
  onAddCustomStaple?: (name: string, walmartItemId?: string) => void;
  onResetStapleSelection?: (mode: 'due' | 'none') => void;
  onConfirmWeeklyOrder?: () => void;
  onOpenOrders?: () => void;
  onGoToWeek: () => void;
}

type WalmartSheetTab = 'cart' | 'orders';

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

export function GroceryListView({
  items,
  proposedStaples = [],
  selectedStapleIds = new Set<string>(),
  fulfillment,
  storeId,
  purchaseHistory,
  preferredSkus = {},
  firebaseEnabled = false,
  firebaseUser = null,
  onSignInWithGoogle,
  onFulfillmentChange,
  onStoreIdChange,
  onImportHistory,
  onRemoveHistoryItem,
  onClearHistory,
  onToggleChecked,
  onAddExtraItem,
  onRemoveExtraItem,
  onSetWalmartItemId,
  onSetPreferredSku,
  onRemovePreferredSku,
  onToggleStaple,
  onMuteStaple,
  onAddCustomStaple,
  onResetStapleSelection,
  onConfirmWeeklyOrder,
  onOpenOrders,
  onGoToWeek,
}: GroceryListViewProps) {
  const [extraInput, setExtraInput] = useState('');
  const [showWalmartModal, setShowWalmartModal] = useState(false);
  const [sheetTab, setSheetTab] = useState<WalmartSheetTab>('cart');
  const [copied, setCopied] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [qtyOverrides, setQtyOverrides] = useState<Record<string, number>>({});
  const [editingLinkId, setEditingLinkId] = useState<string | null>(null);
  const [customLinkInput, setCustomLinkInput] = useState('');
  const [sentBatches, setSentBatches] = useState<Record<number, boolean>>({});
  const [orderPaste, setOrderPaste] = useState('');
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [syncingHistory, setSyncingHistory] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [showStockedStaples, setShowStockedStaples] = useState(false);
  const [showAddStapleForm, setShowAddStapleForm] = useState(false);
  const [newStapleInput, setNewStapleInput] = useState('');

  const remainingRecipe = items.filter((i) => !i.checked);
  const selectedStapleItems = staplesToGroceryItems(proposedStaples, selectedStapleIds);
  const combinedCartItems = [...items, ...selectedStapleItems];
  const totalRemainingCount = remainingRecipe.length + selectedStapleItems.length;

  const dueStaples = proposedStaples.filter(
    (s) => s.dueThisWeek || selectedStapleIds.has(s.id) || s.coveredByRecipe,
  );
  const stockedStaples = proposedStaples.filter(
    (s) => !s.dueThisWeek && !selectedStapleIds.has(s.id) && !s.coveredByRecipe,
  );

  const walmartLines = matchWalmartProducts(
    combinedCartItems,
    fulfillment,
    purchaseHistory,
    preferredSkus,
  ).map((line) => ({
    ...line,
    packageQuantity: qtyOverrides[line.groceryId] ?? line.packageQuantity,
  }));

  const batches = buildWalmartCartBatches(walmartLines, { fulfillment, storeId });
  const mappedCount = walmartLines.filter(
    (l) => Boolean(l.walmartItemId) && l.packageQuantity > 0,
  ).length;
  const historyMatchCount = walmartLines.filter(
    (l) => l.matchSource === 'history' || l.matchSource === 'linked',
  ).length;
  const unmappedCount = walmartLines.length - mappedCount;
  const modeLabel = fulfillment === 'delivery' ? 'Delivery' : 'Pickup';
  const preferredEntries = Object.entries(preferredSkus);

  const groupedByAisle = AISLE_ORDER.map((aisle) => ({
    aisle,
    items: items.filter((item) => item.aisle === aisle),
  })).filter((group) => group.items.length > 0);

  const filteredHistory = purchaseHistory.filter((item) =>
    item.productName.toLowerCase().includes(historySearch.trim().toLowerCase()),
  );

  const stapleHistoryMatches =
    newStapleInput.trim().length >= 2
      ? purchaseHistory
          .filter((item) =>
            item.productName.toLowerCase().includes(newStapleInput.trim().toLowerCase()),
          )
          .slice(0, 4)
      : [];

  const handleCopyList = async () => {
    const recipeLines = remainingRecipe.map((item) => {
      const qty = formatQuantity(item.quantity);
      const unit = formatUnit(item.unit, item.quantity);
      return `- ${[qty, unit, item.name].filter(Boolean).join(' ')}`;
    });
    const stapleLines = selectedStapleItems.map((item) => `- ${item.name}`);

    const sections: string[] = [];
    if (recipeLines.length > 0) {
      sections.push(
        stapleLines.length > 0
          ? `Recipe ingredients:\n${recipeLines.join('\n')}`
          : recipeLines.join('\n'),
      );
    }
    if (stapleLines.length > 0) {
      sections.push(`Weekly staples:\n${stapleLines.join('\n')}`);
    }

    try {
      await navigator.clipboard.writeText(sections.join('\n\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in some environments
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

  const handleOrderFileUpload = async (file: File | undefined) => {
    if (!file) return;
    setImportFeedback(null);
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
        setImportFeedback(
          'No Walmart items found in that file. Try a saved walmart.com/orders page, JSON, or CSV export.',
        );
      } else {
        onImportHistory(parsed);
        setImportFeedback(`Imported ${parsed.length} item${parsed.length === 1 ? '' : 's'} into your personal catalog.`);
      }
    } catch {
      setImportFeedback('Could not read that file. Try .html, .json, .csv, or .xlsx.');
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

  const renderStapleRow = (staple: ProposedStaple) => {
    const isSelected = selectedStapleIds.has(staple.id);
    return (
      <li
        key={staple.id}
        className={`staple-row ${isSelected ? 'selected' : ''} ${staple.coveredByRecipe ? 'covered' : ''}`}
      >
        <label className="grocery-check-label">
          <input
            type="checkbox"
            className="grocery-checkbox"
            checked={isSelected}
            aria-label={`Include ${staple.name} in this week's order`}
            onChange={() => onToggleStaple?.(staple, !isSelected)}
          />
          <span className="grocery-item-text">
            <span className="grocery-item-main">{staple.name}</span>
            <span className="staple-meta-row">
              <span className="staple-cadence-pill">{staple.cadenceLabel}</span>
              <span className="grocery-item-source">{staple.reasonLabel}</span>
            </span>
          </span>
        </label>

        {onMuteStaple && (
          <button
            type="button"
            className="icon-btn"
            aria-label={`Hide ${staple.name} from weekly staples`}
            title="Not a weekly staple"
            onClick={() => onMuteStaple(staple)}
          >
            <X size={14} />
          </button>
        )}
      </li>
    );
  };

  if (items.length === 0 && proposedStaples.length === 0) {
    return (
      <section className="empty-state" aria-label="Grocery list">
        <h2>Your list is clear</h2>
        <p>Plan a few meals for the week and every ingredient gathers here automatically.</p>
        <button
          type="button"
          className="btn btn-sage"
          style={{ marginTop: '1rem' }}
          onClick={onGoToWeek}
        >
          Plan your week
        </button>
      </section>
    );
  }

  return (
    <section aria-label="Grocery list">
      <div className="view-header">
        <div>
          <h1 className="view-title">Grocery list</h1>
          <p className="view-subtitle">
            {totalRemainingCount} item{totalRemainingCount === 1 ? '' : 's'} for this week’s order (
            {remainingRecipe.length} from recipes · {selectedStapleItems.length} staple
            {selectedStapleItems.length === 1 ? '' : 's'})
          </p>
        </div>

        <div className="library-controls">
          <button type="button" className="btn btn-surface" onClick={() => void handleCopyList()}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
            {copied ? 'Copied' : 'Copy list'}
          </button>
        </div>
      </div>

      <div className="grocery-layout">
        <div className="grocery-main-groups">
          {/* Group 1: Recipe ingredients */}
          <section className="list-group" aria-label="Recipe ingredients">
            <div className="list-group-header">
              <div>
                <h2 className="list-group-title">Recipe ingredients</h2>
                <p className="list-group-sub">
                  {remainingRecipe.length} of {items.length} left from your planned meals
                </p>
              </div>
              {items.length === 0 && (
                <button type="button" className="btn btn-surface btn-sm" onClick={onGoToWeek}>
                  Plan your week
                </button>
              )}
            </div>

            {groupedByAisle.length > 0 ? (
              <div className="grocery-aisles">
                {groupedByAisle.map((group) => (
                  <div key={group.aisle} className="aisle-card">
                    <h3 className="aisle-title">{group.aisle}</h3>
                    <ul className="grocery-items">
                      {group.items.map((item) => {
                        const qtyStr = formatQuantity(item.quantity);
                        const unitStr = formatUnit(item.unit, item.quantity);
                        const amountLabel = [qtyStr, unitStr].filter(Boolean).join(' ');

                        return (
                          <li
                            key={item.id}
                            className={`grocery-row ${item.checked ? 'checked' : ''}`}
                          >
                            <label className="grocery-check-label">
                              <input
                                type="checkbox"
                                className="grocery-checkbox"
                                checked={item.checked}
                                onChange={() => onToggleChecked(item.id)}
                              />
                              <span className="grocery-item-text">
                                <span className="grocery-item-main">
                                  {amountLabel && (
                                    <span className="grocery-item-qty">{amountLabel}</span>
                                  )}
                                  {item.name}
                                </span>
                                {item.sources.length > 0 && (
                                  <span className="grocery-item-source">
                                    {item.sources.join(', ')}
                                  </span>
                                )}
                              </span>
                            </label>

                            {item.custom && (
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`Remove ${item.name}`}
                                onClick={() => onRemoveExtraItem(item.id)}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              <div className="staples-empty-inline">
                No meals planned for this week yet — add recipes in Week view and their ingredients
                will gather here automatically.
              </div>
            )}
          </section>

          {/* Group 2: Weekly staples */}
          <section className="list-group list-group-staples" aria-label="Weekly staples">
            <div className="list-group-header">
              <div>
                <h2 className="list-group-title">
                  <Sparkles size={16} aria-hidden="true" />
                  Weekly staples
                </h2>
                <p className="list-group-sub">
                  {proposedStaples.length > 0
                    ? `${selectedStapleIds.size} of ${proposedStaples.length} selected · inferred from your regular purchases`
                    : 'Regular groceries apart from recipes · learns from what you order'}
                </p>
              </div>

              <div className="list-group-actions">
                {proposedStaples.length > 0 && onResetStapleSelection && (
                  <>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onResetStapleSelection('due')}
                    >
                      Select due
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onResetStapleSelection('none')}
                    >
                      Clear
                    </button>
                  </>
                )}
                {onAddCustomStaple && (
                  <button
                    type="button"
                    className="btn btn-surface btn-sm"
                    onClick={() => setShowAddStapleForm((prev) => !prev)}
                  >
                    <Plus size={13} />
                    Add staple
                  </button>
                )}
              </div>
            </div>

            {showAddStapleForm && onAddCustomStaple && (
              <div className="add-staple-drawer">
                <form
                  className="extra-item-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newStapleInput.trim()) return;
                    onAddCustomStaple(newStapleInput.trim());
                    setNewStapleInput('');
                    setShowAddStapleForm(false);
                  }}
                >
                  <input
                    type="text"
                    className="field-input"
                    value={newStapleInput}
                    onChange={(e) => setNewStapleInput(e.target.value)}
                    placeholder="e.g. Whole milk, Greek yogurt, Bananas, Bread…"
                    aria-label="Add weekly staple"
                  />
                  <button
                    type="submit"
                    className="btn btn-sage btn-sm"
                    disabled={!newStapleInput.trim()}
                  >
                    Add
                  </button>
                </form>

                {stapleHistoryMatches.length > 0 && (
                  <div className="sku-candidate-list">
                    <div className="sku-picker-label">From your Walmart orders</div>
                    {stapleHistoryMatches.map((item) => (
                      <button
                        key={item.walmartItemId}
                        type="button"
                        className="sku-candidate-btn"
                        onClick={() => {
                          onAddCustomStaple(item.productName, item.walmartItemId);
                          setNewStapleInput('');
                          setShowAddStapleForm(false);
                        }}
                      >
                        <span className="sku-candidate-name">{item.productName}</span>
                        <span className="sku-candidate-meta">Bought {item.purchaseCount}×</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {proposedStaples.length > 0 ? (
              <div className="aisle-card staples-card">
                {dueStaples.length > 0 ? (
                  <ul className="grocery-items">{dueStaples.map(renderStapleRow)}</ul>
                ) : (
                  <p className="staples-all-stocked-note">
                    All of your regular staples look stocked for this week — expand below if you’re
                    running low early.
                  </p>
                )}

                {stockedStaples.length > 0 && (
                  <div className="staples-stocked-section">
                    <button
                      type="button"
                      className="staples-stocked-toggle"
                      aria-expanded={showStockedStaples}
                      onClick={() => setShowStockedStaples((prev) => !prev)}
                    >
                      {showStockedStaples ? (
                        <ChevronDown size={14} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={14} aria-hidden="true" />
                      )}
                      {stockedStaples.length} other regular item
                      {stockedStaples.length === 1 ? '' : 's'} (likely stocked)
                    </button>

                    {showStockedStaples && (
                      <ul className="grocery-items" style={{ marginTop: '0.45rem' }}>
                        {stockedStaples.map(renderStapleRow)}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="aisle-card staples-onboarding-card">
                <p className="staples-onboarding-text">
                  Sync your Walmart order history in <strong>Orders</strong> so Forager can infer
                  the milk, yogurt, fruit, bread, and essentials you buy regularly — or tap a few
                  staples to start teaching it now:
                </p>
                {onAddCustomStaple && (
                  <div className="staples-quick-chips">
                    {QUICK_STAPLE_SUGGESTIONS.map((label) => (
                      <button
                        key={label}
                        type="button"
                        className="transform-chip"
                        onClick={() => onAddCustomStaple(label)}
                      >
                        + {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        <aside className="grocery-sidebar">
          <div className="walmart-panel">
            <h2>Walmart {modeLabel}</h2>
            <p>
              {mappedCount} of {totalRemainingCount} items matched
              {selectedStapleItems.length > 0
                ? ` (${remainingRecipe.length} recipe + ${selectedStapleItems.length} staple${selectedStapleItems.length === 1 ? '' : 's'})`
                : ''}
              {historyMatchCount > 0 ? ` · ${historyMatchCount} from your orders` : ''}.
            </p>
            <button
              type="button"
              className="btn btn-mist"
              onClick={() => {
                setSentBatches({});
                setSheetTab('cart');
                setImportFeedback(null);
                setShowWalmartModal(true);
              }}
              disabled={totalRemainingCount === 0}
            >
              <ShoppingBag size={15} />
              Review &amp; add to Walmart Cart
            </button>
            {onOpenOrders && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ justifyContent: 'flex-start', paddingLeft: 0 }}
                onClick={onOpenOrders}
              >
                {purchaseHistory.length > 0
                  ? `Browse ${purchaseHistory.length} saved past orders →`
                  : 'Browse & sync order history →'}
              </button>
            )}
          </div>

          <div className="extra-item-card">
            <h3 className="section-heading" style={{ marginBottom: 0 }}>
              Add an extra
            </h3>
            <form
              className="extra-item-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!extraInput.trim()) return;
                onAddExtraItem(extraInput.trim());
                setExtraInput('');
              }}
            >
              <input
                type="text"
                className="field-input"
                value={extraInput}
                onChange={(e) => setExtraInput(e.target.value)}
                placeholder="e.g. 1 bag coffee beans"
                aria-label="Add extra grocery item"
              />
              <button type="submit" className="btn btn-sage btn-sm" aria-label="Add item">
                <Plus size={15} />
              </button>
            </form>
          </div>
        </aside>
      </div>

      {/* Walmart Grocery Cart Sheet */}
      {showWalmartModal && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowWalmartModal(false);
          }}
        >
          <div
            className="modal-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Walmart Grocery Cart"
          >
            <div className="modal-header">
              <div>
                <h2 style={{ fontSize: '1.3rem' }}>Walmart Grocery Cart</h2>
                <p className="recipe-card-meta">
                  {mappedCount} matched{unmappedCount > 0 ? ` · ${unmappedCount} need search` : ''}
                </p>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close"
                onClick={() => setShowWalmartModal(false)}
              >
                <X size={18} />
              </button>
            </div>

            <div className="modal-body">
              <div className="walmart-controls-bar">
                <div className="import-tabs" role="tablist" aria-label="Walmart cart sections">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sheetTab === 'cart'}
                    className="import-tab"
                    onClick={() => setSheetTab('cart')}
                  >
                    Cart
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sheetTab === 'orders'}
                    className="import-tab"
                    onClick={() => setSheetTab('orders')}
                  >
                    Past orders{purchaseHistory.length > 0 ? ` (${purchaseHistory.length})` : ''}
                  </button>
                </div>

                {sheetTab === 'cart' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <div className="import-tabs" role="group" aria-label="Order fulfillment">
                      <button
                        type="button"
                        aria-pressed={fulfillment === 'pickup'}
                        className={`import-tab ${fulfillment === 'pickup' ? 'active-tab' : ''}`}
                        onClick={() => onFulfillmentChange('pickup')}
                      >
                        Pickup
                      </button>
                      <button
                        type="button"
                        aria-pressed={fulfillment === 'delivery'}
                        className={`import-tab ${fulfillment === 'delivery' ? 'active-tab' : ''}`}
                        onClick={() => onFulfillmentChange('delivery')}
                      >
                        Delivery
                      </button>
                    </div>

                    <input
                      type="text"
                      className="field-input"
                      style={{ width: '145px', padding: '0.4rem 0.7rem', fontSize: '0.82rem' }}
                      value={storeId}
                      onChange={(e) => onStoreIdChange(e.target.value.replace(/[^\d]/g, ''))}
                      placeholder="Store # (optional)"
                      aria-label="Walmart store number"
                    />
                  </div>
                )}
              </div>

              {sheetTab === 'cart' ? (
                <>
                  {/* Batched Cart Actions (chunks of 10 so Walmart never truncates large lists) */}
                  {batches.length > 0 && (
                    <div className="walmart-batches-box">
                      {batches.length > 1 && isChromeExtension() && (
                        <button
                          type="button"
                          className="btn btn-sage"
                          onClick={async () => {
                            const ok = await openWalmartCartBatchesInChrome(
                              batches.map((b) => b.url),
                            );
                            if (ok) {
                              const allDone: Record<number, boolean> = {};
                              batches.forEach((b) => {
                                allDone[b.index] = true;
                              });
                              setSentBatches(allDone);
                              onConfirmWeeklyOrder?.();
                            }
                          }}
                        >
                          <ShoppingBag size={14} />
                          Add all {mappedCount} items to Walmart {modeLabel} Cart
                        </button>
                      )}
                      {batches.length > 1 && (
                        <p className="walmart-batch-hint">
                          Walmart adds up to {WALMART_BATCH_LIMIT} items per link. Open each batch in
                          order — every click adds into the same {modeLabel.toLowerCase()} cart.
                        </p>
                      )}
                      <div className="walmart-batch-buttons">
                        {batches.map((batch) => {
                          const done = Boolean(sentBatches[batch.index]);
                          const label =
                            batches.length === 1
                              ? `Open Walmart ${modeLabel} Cart (${batch.lines.length} items)`
                              : `Batch ${batch.index + 1} of ${batch.totalBatches} · ${modeLabel} Cart (${batch.lines.length} items)`;

                          return (
                            <a
                              key={batch.index}
                              href={batch.url}
                              target="_blank"
                              rel="noreferrer"
                              className={`btn ${done ? 'btn-sage' : 'btn-mist'}`}
                              style={{ textDecoration: 'none' }}
                              onClick={() => {
                                setSentBatches((prev) => ({ ...prev, [batch.index]: true }));
                                if (batch.index === 0) onConfirmWeeklyOrder?.();
                              }}
                            >
                              {done ? <Check size={14} /> : <ShoppingBag size={14} />}
                              {label}
                              <ExternalLink size={13} />
                            </a>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="cart-lines">
                    {walmartLines.map((line) => {
                      const isEditing = editingLinkId === line.groceryId;
                      const isPreferred = Boolean(preferredSkus[line.ingredientKey]);
                      const isStapleLine = line.groceryId.startsWith('staple-');
                      const query = customLinkInput.trim();
                      const queryLooksLikeIdOrUrl = Boolean(extractWalmartItemId(query));
                      const skuCandidates = isEditing
                        ? query && !queryLooksLikeIdOrUrl
                          ? [...purchaseHistory]
                              .filter((item) =>
                                item.productName.toLowerCase().includes(query.toLowerCase()),
                              )
                              .sort((a, b) => b.purchaseCount - a.purchaseCount)
                              .slice(0, 6)
                          : findPreferredSkuCandidates(line.groceryName, purchaseHistory, 5)
                        : [];

                      return (
                        <div
                          key={line.groceryId}
                          className="cart-line"
                          style={{ flexDirection: 'column', alignItems: 'stretch' }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.75rem',
                            }}
                          >
                            <div className="cart-line-info">
                              <div className="cart-line-product">{line.productName}</div>
                              <div className="cart-line-need">
                                {isStapleLine ? 'Weekly staple' : `Need ${line.neededLabel}`}
                                {line.walmartItemId ? ` · ${line.packageLabel}` : ' · not yet linked'}
                                {line.matchSource === 'linked' && (
                                  <span className="history-whisper">
                                    {isPreferred ? ' · preferred SKU' : ' · linked SKU'}
                                  </span>
                                )}
                                {line.matchSource === 'history' && (
                                  <span className="history-whisper">
                                    {' '}
                                    · from your orders
                                    {line.purchaseCount && line.purchaseCount > 1
                                      ? ` (${line.purchaseCount}×)`
                                      : ''}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="cart-line-actions">
                              {line.walmartItemId && (
                                <div className="servings-stepper" aria-label="Package quantity">
                                  <button
                                    type="button"
                                    aria-label={`Decrease quantity for ${line.groceryName}`}
                                    onClick={() =>
                                      setQtyOverrides((prev) => ({
                                        ...prev,
                                        [line.groceryId]: Math.max(0, line.packageQuantity - 1),
                                      }))
                                    }
                                  >
                                    <Minus size={11} />
                                  </button>
                                  <span>{line.packageQuantity}</span>
                                  <button
                                    type="button"
                                    aria-label={`Increase quantity for ${line.groceryName}`}
                                    onClick={() =>
                                      setQtyOverrides((prev) => ({
                                        ...prev,
                                        [line.groceryId]: line.packageQuantity + 1,
                                      }))
                                    }
                                  >
                                    <Plus size={11} />
                                  </button>
                                </div>
                              )}

                              <a
                                href={line.searchUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-link"
                              >
                                {line.walmartItemId ? 'Swap ↗' : `Find for ${modeLabel} ↗`}
                              </a>

                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                aria-label={`Pick Walmart SKU for ${line.groceryName}`}
                                onClick={() => {
                                  setEditingLinkId(isEditing ? null : line.groceryId);
                                  setCustomLinkInput('');
                                }}
                              >
                                Pick SKU
                              </button>
                            </div>
                          </div>

                          {isEditing && (
                            <div className="sku-picker-drawer">
                              {skuCandidates.length > 0 && (
                                <div className="sku-candidate-list">
                                  <div className="sku-picker-label">
                                    {query && !queryLooksLikeIdOrUrl
                                      ? 'Matching items from your Walmart orders'
                                      : 'Suggested from your Walmart orders'}
                                  </div>
                                  {skuCandidates.map((candidate) => {
                                    const active = candidate.walmartItemId === line.walmartItemId;
                                    return (
                                      <button
                                        key={candidate.walmartItemId}
                                        type="button"
                                        className={`sku-candidate-btn ${active ? 'active' : ''}`}
                                        onClick={() => {
                                          if (onSetPreferredSku) {
                                            onSetPreferredSku(
                                              line.groceryName,
                                              candidate.walmartItemId,
                                              line.groceryId,
                                            );
                                          } else {
                                            onSetWalmartItemId(
                                              line.groceryId,
                                              candidate.walmartItemId,
                                            );
                                          }
                                          setEditingLinkId(null);
                                          setCustomLinkInput('');
                                        }}
                                      >
                                        <span className="sku-candidate-name">
                                          {candidate.productName}
                                        </span>
                                        <span className="sku-candidate-meta">
                                          #{candidate.walmartItemId} · {candidate.purchaseCount}×
                                          {active ? ' · selected' : ''}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}

                              <form
                                style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  const extracted = extractWalmartItemId(customLinkInput);
                                  if (extracted) {
                                    if (onSetPreferredSku) {
                                      onSetPreferredSku(
                                        line.groceryName,
                                        extracted,
                                        line.groceryId,
                                      );
                                    } else {
                                      onSetWalmartItemId(line.groceryId, extracted);
                                    }
                                    setEditingLinkId(null);
                                    setCustomLinkInput('');
                                  }
                                }}
                              >
                                <input
                                  type="text"
                                  className="field-input"
                                  style={{ flex: 1, minWidth: '180px' }}
                                  value={customLinkInput}
                                  onChange={(e) => setCustomLinkInput(e.target.value)}
                                  placeholder="Search saved orders or paste Walmart URL / SKU…"
                                />
                                <button
                                  type="submit"
                                  className="btn btn-mist btn-sm"
                                  disabled={!extractWalmartItemId(customLinkInput)}
                                >
                                  Save SKU
                                </button>
                                {isPreferred && onRemovePreferredSku && (
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => {
                                      onRemovePreferredSku(line.ingredientKey);
                                      setEditingLinkId(null);
                                      setCustomLinkInput('');
                                    }}
                                  >
                                    Reset
                                  </button>
                                )}
                              </form>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.75rem',
                      flexWrap: 'wrap',
                      paddingTop: '0.5rem',
                      borderTop: '1px solid var(--border-hairline)',
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void handleCopyList()}
                    >
                      {copied ? <Check size={14} /> : <Copy size={14} />}
                      {copied ? 'Copied' : 'Copy list'}
                    </button>

                    {batches.length === 0 && (
                      <a
                        href="https://www.walmart.com/cp/groceries-essentials/1735450"
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-mist"
                        style={{ textDecoration: 'none' }}
                      >
                        Open Walmart {modeLabel}
                        <ExternalLink size={14} />
                      </a>
                    )}
                  </div>
                </>
              ) : (
                <div className="form-grid">
                  <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--ink-secondary)' }}>
                    Build a personal Walmart product database from your past orders so Forager
                    automatically matches ingredients to your preferred SKUs on every future list.
                  </p>

                  {isChromeExtension() ? (
                    <div className="guided-sync-card">
                      <div className="guided-sync-header">
                        <div className="guided-sync-title">Guided Walmart Order Sync</div>
                        <p className="guided-sync-sub">
                          Automatic capture is active — whenever you open or scroll{' '}
                          <code>walmart.com/orders</code> or <code>walmart.com/my-items</code>,
                          Forager quietly saves newly seen products into your database.
                        </p>
                      </div>

                      <ol className="guided-sync-steps">
                        <li>
                          <span>1. Open your Walmart Purchase History (sign in if needed):</span>
                          <button
                            type="button"
                            className="btn btn-surface btn-sm"
                            onClick={() => void openWalmartOrdersTab()}
                          >
                            <ExternalLink size={13} />
                            Open Walmart Orders
                          </button>
                        </li>
                        <li>
                          <span>
                            2. Scan your visible history, Buy It Again, and recent orders in one
                            pass:
                          </span>
                          <button
                            type="button"
                            className="btn btn-sage btn-sm"
                            disabled={syncingHistory}
                            onClick={async () => {
                              setSyncingHistory(true);
                              setImportFeedback(
                                'Scanning your Walmart order history and Buy It Again items…',
                              );
                              try {
                                const result = await syncFullWalmartOrderHistory();
                                if (result.items.length > 0) {
                                  onImportHistory(result.items);
                                }
                                if (result.stoppedByVerification) {
                                  setImportFeedback(
                                    result.error ||
                                      'Walmart requested human verification — scan paused safely.',
                                  );
                                } else if (result.items.length > 0) {
                                  setImportFeedback(
                                    `Synced ${result.items.length} item${result.items.length === 1 ? '' : 's'} across ${result.pagesScanned} Walmart page${result.pagesScanned === 1 ? '' : 's'}.`,
                                  );
                                } else {
                                  setImportFeedback(
                                    result.error ||
                                      'No items found yet — scroll your Walmart orders page and try again.',
                                  );
                                }
                              } finally {
                                setSyncingHistory(false);
                              }
                            }}
                          >
                            <RefreshCw size={14} />
                            {syncingHistory ? 'Scanning Walmart orders…' : 'Scan Walmart order history'}
                          </button>
                        </li>
                        <li>
                          <span>3. Forager account backup:</span>
                          {firebaseUser ? (
                            <span className="sync-account-pill">
                              <CheckCircle2 size={14} />
                              Synced to {firebaseUser.email || firebaseUser.displayName || 'your account'}
                            </span>
                          ) : firebaseEnabled && onSignInWithGoogle ? (
                            <button
                              type="button"
                              className="btn btn-mist btn-sm"
                              onClick={() => void onSignInWithGoogle()}
                            >
                              Sign in to sync
                            </button>
                          ) : (
                            <span className="sync-account-note">Saved locally in this browser</span>
                          )}
                        </li>
                      </ol>
                    </div>
                  ) : (
                    (firebaseUser || (firebaseEnabled && onSignInWithGoogle)) && (
                      <div className="guided-sync-account-bar">
                        {firebaseUser ? (
                          <span className="sync-account-pill">
                            <CheckCircle2 size={14} />
                            Order history &amp; preferred SKUs sync privately to{' '}
                            {firebaseUser.email || firebaseUser.displayName || 'your Forager account'}
                          </span>
                        ) : (
                          <>
                            <span className="sync-account-note">
                              Sign in to save your Walmart order database and preferred SKUs to your
                              Forager account.
                            </span>
                            <button
                              type="button"
                              className="btn btn-mist btn-sm"
                              onClick={() => void onSignInWithGoogle?.()}
                            >
                              Sign in
                            </button>
                          </>
                        )}
                      </div>
                    )
                  )}

                  {preferredEntries.length > 0 && (
                    <div className="form-grid" style={{ gap: '0.5rem' }}>
                      <div className="field-label" style={{ marginBottom: 0 }}>
                        Preferred SKU matches ({preferredEntries.length})
                      </div>
                      <div className="cart-lines" style={{ maxHeight: '180px', overflowY: 'auto' }}>
                        {preferredEntries.map(([ingredientKey, skuId]) => {
                          const matched = purchaseHistory.find(
                            (item) => item.walmartItemId === skuId,
                          );
                          return (
                            <div key={ingredientKey} className="cart-line">
                              <div className="cart-line-info">
                                <div className="cart-line-product">
                                  {ingredientKey} → {matched?.productName ?? `Walmart #${skuId}`}
                                </div>
                                <div className="cart-line-need">
                                  SKU #{skuId} · used automatically on future lists
                                </div>
                              </div>
                              {onRemovePreferredSku && (
                                <button
                                  type="button"
                                  className="icon-btn"
                                  aria-label={`Remove preferred SKU for ${ingredientKey}`}
                                  onClick={() => onRemovePreferredSku(ingredientKey)}
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* File upload */}
                  <label className="dropzone">
                    <Upload size={20} color="var(--mist-ink)" />
                    <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>
                      Upload Walmart order file
                    </span>
                    <span style={{ fontSize: '0.78rem', color: 'var(--ink-muted)' }}>
                      Accepts saved walmart.com/orders pages (.html), .json, .csv, or .xlsx
                    </span>
                    <input
                      type="file"
                      accept=".html,.htm,.json,.csv,.tsv,.xlsx,.xls,text/csv,application/json,text/html"
                      className="sr-only"
                      aria-label="Upload Walmart order file"
                      onChange={(e) => void handleOrderFileUpload(e.target.files?.[0])}
                    />
                  </label>

                  {/* Bookmarklet helper */}
                  <div className="bookmarklet-card">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
                      <div>
                        <div style={{ fontWeight: 500, fontSize: '0.88rem' }}>
                          Export directly from walmart.com/orders
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
                          Drag this bookmarklet to your bookmarks bar, open your Walmart Purchase
                          History, and click it to download a JSON file.
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                        <a
                          href={WALMART_BOOKMARKLET_HREF}
                          className="btn btn-lavender btn-sm"
                          style={{ textDecoration: 'none' }}
                          onClick={(e) => e.preventDefault()}
                          title="Drag to your bookmarks bar"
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

                  {/* Paste links or receipt text */}
                  <div className="form-grid" style={{ gap: '0.5rem' }}>
                    <label className="field-label" htmlFor="walmart-order-paste">
                      Or paste Walmart product links / receipt text
                    </label>
                    <div style={{ display: 'flex', gap: '0.5rem' }}>
                      <input
                        id="walmart-order-paste"
                        type="text"
                        className="field-input"
                        value={orderPaste}
                        onChange={(e) => setOrderPaste(e.target.value)}
                        placeholder="Paste walmart.com/ip/... links or exported JSON"
                      />
                      <button
                        type="button"
                        className="btn btn-sage btn-sm"
                        disabled={!orderPaste.trim()}
                        onClick={() => {
                          const parsed = parseWalmartOrdersText(orderPaste);
                          if (parsed.length === 0) {
                            setImportFeedback('No Walmart product links found in pasted text.');
                          } else {
                            onImportHistory(parsed);
                            setOrderPaste('');
                            setImportFeedback(`Imported ${parsed.length} item${parsed.length === 1 ? '' : 's'}.`);
                          }
                        }}
                      >
                        Add
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={handleDownloadSampleOrders}
                    >
                      <Download size={14} />
                      Download sample orders CSV
                    </button>

                    {purchaseHistory.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={onClearHistory}
                      >
                        Clear saved history
                      </button>
                    )}
                  </div>

                  {importFeedback && (
                    <div className="transform-feedback">
                      <span>{importFeedback}</span>
                    </div>
                  )}

                  {purchaseHistory.length > 0 && (
                    <div className="form-grid" style={{ gap: '0.6rem' }}>
                      <input
                        type="search"
                        className="field-input"
                        value={historySearch}
                        onChange={(e) => setHistorySearch(e.target.value)}
                        placeholder={`Filter ${purchaseHistory.length} saved items…`}
                        aria-label="Filter saved Walmart items"
                      />
                      <div className="cart-lines" style={{ maxHeight: '240px', overflowY: 'auto' }}>
                        {filteredHistory.map((item) => (
                          <div key={item.walmartItemId} className="cart-line">
                            <div className="cart-line-info">
                              <div className="cart-line-product">{item.productName}</div>
                              <div className="cart-line-need">
                                #{item.walmartItemId} · bought {item.purchaseCount}×
                              </div>
                            </div>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Remove ${item.productName}`}
                              onClick={() => onRemoveHistoryItem(item.walmartItemId)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
