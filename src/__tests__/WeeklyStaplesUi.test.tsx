import { afterEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../App';
import type { WalmartPurchaseItem } from '../domain/walmartOrderHistory';

describe('List View — Recipe ingredients & Weekly staples workflow', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('shows Recipe ingredients and inferred Weekly staples, flags recipe duplicates, learns select/deselect/hide decisions, and includes selected staples in Walmart Cart', async () => {
    const user = userEvent.setup();

    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const history: WalmartPurchaseItem[] = [
      {
        walmartItemId: '44390948',
        productName: 'Fresh Organic Bananas, Bunch',
        purchaseCount: 4,
        purchaseDates: [daysAgo(28), daysAgo(21), daysAgo(14), daysAgo(7)],
        lastPurchasedAt: daysAgo(7),
      },
      {
        walmartItemId: '55112233',
        productName: 'Vital Farms Pasture Raised Large Eggs, 12 ct',
        purchaseCount: 4,
        purchaseDates: [daysAgo(28), daysAgo(21), daysAgo(14), daysAgo(7)],
        lastPurchasedAt: daysAgo(7),
      },
      {
        walmartItemId: '66223344',
        productName: 'Tillamook Medium Cheddar Cheese, 8 oz',
        purchaseCount: 3,
        purchaseDates: [daysAgo(21), daysAgo(14), daysAgo(7)],
        lastPurchasedAt: daysAgo(7),
      },
      {
        // Already in SEED_PLAN (Berry & Toasted Almond Overnight Oats uses whole milk)
        walmartItemId: '10450114',
        productName: 'Horizon Organic Whole Milk, 64 fl oz',
        purchaseCount: 4,
        purchaseDates: [daysAgo(28), daysAgo(21), daysAgo(14), daysAgo(7)],
        lastPurchasedAt: daysAgo(7),
      },
      {
        walmartItemId: '22001122',
        productName: 'Peets Major Dickasons Ground Coffee, 18 oz',
        purchaseCount: 3,
        purchaseDates: [daysAgo(30), daysAgo(16), daysAgo(2)],
        lastPurchasedAt: daysAgo(2), // 14d cadence, bought 2d ago => likely stocked
      },
      {
        walmartItemId: '99111111',
        productName: '2 Pack Leather 3 Ring Binder Fits 8.5x11 Paper',
        purchaseCount: 3,
        lastPurchasedAt: daysAgo(7),
      },
    ];

    localStorage.setItem('forager.walmartHistory.v1', JSON.stringify(history));

    render(<App />);
    await user.click(screen.getByRole('button', { name: /^list/i }));

    // Both main groupings are present
    const recipeSection = screen.getByRole('region', { name: /recipe ingredients/i });
    const staplesSection = screen.getByRole('region', { name: /weekly staples/i });
    expect(within(recipeSection).getByRole('heading', { name: /recipe ingredients/i })).toBeInTheDocument();
    expect(within(staplesSection).getByRole('heading', { name: /weekly staples/i })).toBeInTheDocument();

    // Weekly staples not already in planned recipes are pre-selected; non-grocery binder is excluded
    const bananasCheckbox = within(staplesSection).getByRole('checkbox', {
      name: /include fresh organic bananas, bunch/i,
    });
    const eggsCheckbox = within(staplesSection).getByRole('checkbox', {
      name: /include vital farms pasture raised large eggs, 12 ct/i,
    });
    const cheddarCheckbox = within(staplesSection).getByRole('checkbox', {
      name: /include tillamook medium cheddar cheese, 8 oz/i,
    });
    const milkCheckbox = within(staplesSection).getByRole('checkbox', {
      name: /include horizon organic whole milk, 64 fl oz/i,
    });

    expect(bananasCheckbox).toBeChecked();
    expect(eggsCheckbox).toBeChecked();
    expect(cheddarCheckbox).toBeChecked();
    // Whole milk is already needed by Tuesday's planned oats recipe => unchecked by default
    expect(milkCheckbox).not.toBeChecked();
    expect(within(staplesSection).getByText(/already in recipes/i)).toBeInTheDocument();
    expect(within(staplesSection).queryByText(/leather 3 ring binder/i)).not.toBeInTheDocument();

    // Biweekly recently-bought coffee is tucked under "likely stocked"
    const stockedToggle = within(staplesSection).getByRole('button', {
      name: /1 other regular item \(likely stocked\)/i,
    });
    await user.click(stockedToggle);
    const coffeeCheckbox = within(staplesSection).getByRole('checkbox', {
      name: /include peets major dickasons ground coffee/i,
    });
    expect(coffeeCheckbox).not.toBeChecked();

    // Deselect cheddar -> unchecks and records learning feedback
    await user.click(cheddarCheckbox);
    expect(cheddarCheckbox).not.toBeChecked();
    const savedLearning = JSON.parse(localStorage.getItem('forager.staplesLearning.v1') || '{}');
    expect(savedLearning['66223344']?.dismissedCount).toBe(1);

    // Hide eggs ("Not a weekly staple") -> removed from Weekly staples
    await user.click(
      within(staplesSection).getByRole('button', {
        name: /hide vital farms pasture raised large eggs, 12 ct from weekly staples/i,
      }),
    );
    expect(
      within(staplesSection).queryByText(/vital farms pasture raised large eggs/i),
    ).not.toBeInTheDocument();

    // Add a custom staple ("Honeycrisp Apples")
    await user.click(within(staplesSection).getByRole('button', { name: /add staple/i }));
    await user.type(within(staplesSection).getByLabelText(/add weekly staple/i), 'Honeycrisp Apples');
    await user.click(within(staplesSection).getByRole('button', { name: /^add$/i }));
    expect(
      within(staplesSection).getByRole('checkbox', { name: /include honeycrisp apples/i }),
    ).toBeChecked();

    // Open Walmart Cart modal -> selected staples (bananas + apples) are included, deselected cheddar is not
    await user.click(screen.getByRole('button', { name: /review & add to walmart cart/i }));
    const dialog = screen.getByRole('dialog', { name: /walmart/i });
    expect(within(dialog).getByText(/fresh organic bananas, bunch/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/honeycrisp apples/i)).toBeInTheDocument();
    expect(within(dialog).getAllByText(/weekly staple/i).length).toBeGreaterThanOrEqual(2);
    expect(within(dialog).queryByText(/tillamook medium cheddar cheese/i)).not.toBeInTheDocument();
  });
});
