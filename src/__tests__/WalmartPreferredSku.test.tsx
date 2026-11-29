import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GroceryListView } from '../components/GroceryListView';
import type { GroceryItem } from '../types/recipe';
import type { WalmartPurchaseItem } from '../domain/walmartOrderHistory';

const SAMPLE_ITEMS: GroceryItem[] = [
  {
    id: 'g1',
    name: 'olive oil',
    quantity: 2,
    unit: 'tbsp',
    aisle: 'Pantry',
    checked: false,
    sources: ['Lemon Herb Orzo'],
  },
];

const SAMPLE_HISTORY: WalmartPurchaseItem[] = [
  {
    walmartItemId: '99112233',
    productName: 'Great Value Classic Olive Oil 17 oz',
    purchaseCount: 5,
  },
  {
    walmartItemId: '44556677',
    productName: 'California Olive Ranch Extra Virgin Olive Oil',
    purchaseCount: 2,
  },
];

describe('GroceryListView Preferred SKU picker & Guided Walmart Order Sync', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).chrome;
    vi.restoreAllMocks();
  });

  it('lets the user pick a preferred SKU from past Walmart orders and remove it from Past orders', async () => {
    const user = userEvent.setup();
    const onSetPreferredSku = vi.fn();
    const onRemovePreferredSku = vi.fn();

    const { rerender } = render(
      <GroceryListView
        items={SAMPLE_ITEMS}
        fulfillment="pickup"
        storeId=""
        purchaseHistory={SAMPLE_HISTORY}
        preferredSkus={{}}
        onFulfillmentChange={vi.fn()}
        onStoreIdChange={vi.fn()}
        onImportHistory={vi.fn()}
        onRemoveHistoryItem={vi.fn()}
        onClearHistory={vi.fn()}
        onToggleChecked={vi.fn()}
        onAddExtraItem={vi.fn()}
        onRemoveExtraItem={vi.fn()}
        onSetWalmartItemId={vi.fn()}
        onSetPreferredSku={onSetPreferredSku}
        onRemovePreferredSku={onRemovePreferredSku}
        onGoToWeek={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /review & add to walmart cart/i }));
    const dialog = screen.getByRole('dialog', { name: /walmart/i });

    await user.click(within(dialog).getByRole('button', { name: /pick walmart sku for olive oil/i }));
    expect(within(dialog).getByText(/suggested from your walmart orders/i)).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', {
        name: /california olive ranch extra virgin olive oil/i,
      }),
    );

    expect(onSetPreferredSku).toHaveBeenCalledWith('olive oil', '44556677', 'g1');

    // Re-render with the saved preferred SKU and verify badge + management in Past orders tab
    rerender(
      <GroceryListView
        items={SAMPLE_ITEMS}
        fulfillment="pickup"
        storeId=""
        purchaseHistory={SAMPLE_HISTORY}
        preferredSkus={{ 'olive oil': '44556677' }}
        onFulfillmentChange={vi.fn()}
        onStoreIdChange={vi.fn()}
        onImportHistory={vi.fn()}
        onRemoveHistoryItem={vi.fn()}
        onClearHistory={vi.fn()}
        onToggleChecked={vi.fn()}
        onAddExtraItem={vi.fn()}
        onRemoveExtraItem={vi.fn()}
        onSetWalmartItemId={vi.fn()}
        onSetPreferredSku={onSetPreferredSku}
        onRemovePreferredSku={onRemovePreferredSku}
        onGoToWeek={vi.fn()}
      />,
    );

    expect(within(dialog).getByText(/preferred sku/i)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/california olive ranch extra virgin olive oil/i),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('tab', { name: /past orders/i }));
    expect(within(dialog).getByText(/preferred sku matches \(1\)/i)).toBeInTheDocument();

    await user.click(
      within(dialog).getByRole('button', { name: /remove preferred sku for olive oil/i }),
    );
    expect(onRemovePreferredSku).toHaveBeenCalledWith('olive oil');
  });

  it('shows the guided Walmart Order History Sync card and Forager account status in extension mode', async () => {
    const user = userEvent.setup();
    const createTab = vi.fn().mockResolvedValue({ id: 42 });
    const queryTabs = vi
      .fn()
      .mockResolvedValue([{ id: 7, url: 'https://www.walmart.com/orders' }]);
    const executeScript = vi.fn().mockResolvedValue([
      {
        result: {
          pagesHtml: [
            '<a href="/ip/Organic-Honeycrisp-Apples/55443322">Organic Honeycrisp Apples 3 lb</a>',
          ],
          stoppedByVerification: false,
        },
      },
    ]);

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'forager-ext-test' },
      tabs: { query: queryTabs, create: createTab, update: vi.fn() },
      scripting: { executeScript },
    };

    const onImportHistory = vi.fn();

    render(
      <GroceryListView
        items={SAMPLE_ITEMS}
        fulfillment="pickup"
        storeId=""
        purchaseHistory={[]}
        preferredSkus={{}}
        firebaseEnabled={true}
        firebaseUser={{
          uid: 'u1',
          email: 'cook@example.com',
          displayName: 'Home Cook',
          photoURL: null,
        }}
        onSignInWithGoogle={vi.fn()}
        onFulfillmentChange={vi.fn()}
        onStoreIdChange={vi.fn()}
        onImportHistory={onImportHistory}
        onRemoveHistoryItem={vi.fn()}
        onClearHistory={vi.fn()}
        onToggleChecked={vi.fn()}
        onAddExtraItem={vi.fn()}
        onRemoveExtraItem={vi.fn()}
        onSetWalmartItemId={vi.fn()}
        onSetPreferredSku={vi.fn()}
        onRemovePreferredSku={vi.fn()}
        onGoToWeek={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /review & add to walmart cart/i }));
    const dialog = screen.getByRole('dialog', { name: /walmart/i });
    await user.click(within(dialog).getByRole('tab', { name: /past orders/i }));

    expect(within(dialog).getByText(/guided walmart order sync/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/synced to cook@example\.com/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /open walmart orders/i }));
    expect(createTab).toHaveBeenCalledWith({
      url: 'https://www.walmart.com/orders',
      active: true,
    });

    await user.click(within(dialog).getByRole('button', { name: /scan walmart order history/i }));
    expect(onImportHistory).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ walmartItemId: '55443322' }),
      ]),
    );
    expect(within(dialog).getByText(/synced 1 item across 1 walmart page/i)).toBeInTheDocument();
  });
});
