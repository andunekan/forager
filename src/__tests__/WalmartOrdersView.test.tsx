import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import { WalmartOrdersView } from '../components/WalmartOrdersView';
import type { WalmartPurchaseItem } from '../domain/walmartOrderHistory';

const MOCK_HISTORY: WalmartPurchaseItem[] = [
  {
    walmartItemId: '17777211',
    productName: 'Kerrygold Pure Irish Unsalted Butter, 8 oz',
    packageLabel: '8 oz',
    purchaseCount: 6,
    lastPurchasedAt: '2026-11-20',
  },
  {
    walmartItemId: '10450114',
    productName: 'Horizon Organic Whole Milk, 64 fl oz',
    packageLabel: '64 fl oz',
    purchaseCount: 4,
    lastPurchasedAt: '2026-11-24',
  },
  {
    walmartItemId: '31008715',
    productName: 'Raos Homemade Marinara Sauce, 24 oz',
    packageLabel: '24 oz',
    purchaseCount: 1,
    lastPurchasedAt: '2026-10-15',
  },
];

describe('WalmartOrdersView — browsable order history & live extension status', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).chrome;
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('lets the user browse, search, filter, sort, pin preferred SKUs, and quick-add to list', async () => {
    const user = userEvent.setup();
    const onSetPreferredSku = vi.fn();
    const onAddItemToList = vi.fn();

    render(
      <WalmartOrdersView
        purchaseHistory={MOCK_HISTORY}
        preferredSkus={{ milk: '10450114' }}
        observerStatus={null}
        lastSyncedAt="2026-11-28T17:20:00.000Z"
        firebaseEnabled={true}
        firebaseUser={{
          uid: 'u1',
          email: 'cook@example.com',
          displayName: 'Home Cook',
          photoURL: null,
        }}
        onSignInWithGoogle={vi.fn()}
        onImportHistory={vi.fn()}
        onRemoveHistoryItem={vi.fn()}
        onClearHistory={vi.fn()}
        onSetPreferredSku={onSetPreferredSku}
        onRemovePreferredSku={vi.fn()}
        onAddItemToList={onAddItemToList}
      />,
    );

    expect(screen.getByRole('heading', { name: /walmart orders/i })).toBeInTheDocument();
    expect(screen.getByText(/synced to cook@example\.com/i)).toBeInTheDocument();
    expect(screen.getByText(/preferred for: milk/i)).toBeInTheDocument();

    // Filter to Frequent (2+x) hides single-purchase Marinara
    await user.click(screen.getByRole('button', { name: /frequent \(2\+×\)/i }));
    expect(screen.getByText(/kerrygold pure irish unsalted butter/i)).toBeInTheDocument();
    expect(screen.queryByText(/raos homemade marinara/i)).not.toBeInTheDocument();

    // Switch back to All and search by SKU
    await user.click(screen.getByRole('button', { name: /^all$/i }));
    await user.type(screen.getByLabelText(/search walmart order history/i), '31008715');
    expect(screen.getByText(/raos homemade marinara/i)).toBeInTheDocument();
    expect(screen.queryByText(/kerrygold pure irish unsalted butter/i)).not.toBeInTheDocument();

    // Clear search and pin Kerrygold for "unsalted butter"
    await user.clear(screen.getByLabelText(/search walmart order history/i));
    await user.click(
      screen.getByRole('button', {
        name: /pin kerrygold pure irish unsalted butter, 8 oz for an ingredient/i,
      }),
    );
    const ingredientInput = screen.getByLabelText(
      /ingredient name for kerrygold pure irish unsalted butter, 8 oz/i,
    );
    await user.clear(ingredientInput);
    await user.type(ingredientInput, 'unsalted butter');
    await user.click(screen.getByRole('button', { name: /save preferred sku/i }));
    expect(onSetPreferredSku).toHaveBeenCalledWith('unsalted butter', '17777211');

    // Quick-add Horizon milk directly to grocery list
    await user.click(
      screen.getByRole('button', {
        name: /add horizon organic whole milk, 64 fl oz to grocery list/i,
      }),
    );
    expect(onAddItemToList).toHaveBeenCalledWith(MOCK_HISTORY[1]);
  });

  it('shows live extension reading telemetry when walmart.com/orders is open', async () => {
    const user = userEvent.setup();
    const onRefreshObserverStatus = vi.fn().mockResolvedValue(undefined);

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'forager-ext-test' },
      tabs: {
        query: vi.fn().mockResolvedValue([{ id: 3, url: 'https://www.walmart.com/orders' }]),
        create: vi.fn(),
      },
      scripting: {
        executeScript: vi.fn().mockResolvedValue([
          { result: { pagesHtml: [], stoppedByVerification: false } },
        ]),
      },
    };

    render(
      <WalmartOrdersView
        purchaseHistory={MOCK_HISTORY}
        preferredSkus={{}}
        observerStatus={{
          state: 'watching',
          url: 'https://www.walmart.com/orders',
          pathname: '/orders',
          visibleItemCount: 0,
          orderLinksCount: 6,
          onWalmartOrdersPage: true,
          updatedAt: new Date().toISOString(),
        }}
        lastSyncedAt={null}
        firebaseEnabled={false}
        firebaseUser={null}
        onSignInWithGoogle={vi.fn()}
        onImportHistory={vi.fn()}
        onRemoveHistoryItem={vi.fn()}
        onClearHistory={vi.fn()}
        onSetPreferredSku={vi.fn()}
        onRemovePreferredSku={vi.fn()}
        onAddItemToList={vi.fn()}
        onRefreshObserverStatus={onRefreshObserverStatus}
      />,
    );

    expect(screen.getByText(/connected to \/orders · 6 orders detected/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /check tab/i }));
    expect(onRefreshObserverStatus).toHaveBeenCalled();
  });

  it('opens the browsable Orders tab directly from the main navigation bar', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /^orders/i }));
    expect(screen.getByRole('heading', { level: 1, name: /walmart orders/i })).toBeInTheDocument();

    // Load sample orders in web mode and immediately see them in the browsable view
    await user.click(screen.getByRole('button', { name: /load sample walmart orders/i }));
    expect(screen.getByText(/kerrygold pure irish unsalted butter/i)).toBeInTheDocument();
    expect(screen.getByText(/good seasons italian salad dressing/i)).toBeInTheDocument();
  });
});
