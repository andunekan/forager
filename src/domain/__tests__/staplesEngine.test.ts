import { describe, expect, it } from 'vitest';
import type { GroceryItem } from '../../types/recipe';
import type { WalmartPurchaseItem } from '../walmartOrderHistory';
import {
  addCustomStaple,
  formatCadenceLabel,
  inferPurchaseIntervalDays,
  isLikelyGroceryStaple,
  mergeStaplesLearning,
  muteStaple,
  proposeWeeklyStaples,
  recordConfirmedOrderStaples,
  recordStapleToggle,
  staplesToGroceryItems,
  type StaplesLearningMap,
} from '../staplesEngine';

describe('staplesEngine', () => {
  it('distinguishes grocery/household staples from non-grocery Walmart items', () => {
    expect(isLikelyGroceryStaple('Horizon Organic Whole Milk, 64 fl oz')).toBe(true);
    expect(isLikelyGroceryStaple('Chobani Plain Greek Yogurt, 32 oz')).toBe(true);
    expect(isLikelyGroceryStaple('Fresh Organic Bananas, Bunch')).toBe(true);
    expect(isLikelyGroceryStaple('Marketside Sliced Sourdough Bread, 24 oz')).toBe(true);
    expect(isLikelyGroceryStaple('Charmin Ultra Gentle Toilet Paper, 18 Mega Rolls')).toBe(true);

    // Non-grocery merchandise should never be suggested as weekly food staples
    expect(isLikelyGroceryStaple('2 Pack Leather 3 Ring Binder Fits 8.5x11 Paper')).toBe(false);
    expect(isLikelyGroceryStaple('Bocca Women Pointed Toe Ankle Strap Heels, Stiletto Pumps')).toBe(
      false,
    );
    expect(isLikelyGroceryStaple('USB-C Fast Charger Cable 6ft')).toBe(false);
  });

  it('infers cadence from purchaseDates median interval and falls back to order share when dates are absent', () => {
    const weeklyMilk: WalmartPurchaseItem = {
      walmartItemId: '10450114',
      productName: 'Horizon Organic Whole Milk, 64 fl oz',
      purchaseCount: 4,
      purchaseDates: ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22'],
      lastPurchasedAt: '2026-11-22',
    };
    expect(inferPurchaseIntervalDays(weeklyMilk, 4)).toBe(7);
    expect(formatCadenceLabel(7)).toBe('Every week');

    const biweeklyCoffee: WalmartPurchaseItem = {
      walmartItemId: '22001122',
      productName: 'Peets Major Dickasons Ground Coffee, 18 oz',
      purchaseCount: 3,
      purchaseDates: ['2026-10-25', '2026-11-08', '2026-11-22'],
      lastPurchasedAt: '2026-11-22',
    };
    expect(inferPurchaseIntervalDays(biweeklyCoffee, 6)).toBe(14);
    expect(formatCadenceLabel(14)).toBe('Every 2 weeks');

    // Without dates: bought in 3 of 6 weekly orders => ~14 days
    const undatedYogurt: WalmartPurchaseItem = {
      walmartItemId: '33001122',
      productName: 'Chobani Greek Yogurt, 32 oz',
      purchaseCount: 3,
      orderIds: ['20001111111111', '20002222222222', '20003333333333'],
    };
    expect(inferPurchaseIntervalDays(undatedYogurt, 6)).toBe(14);
  });

  it('proposes weekly staples due this week, flags recipe duplicates, and hides non-grocery/one-off items', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const history: WalmartPurchaseItem[] = [
      {
        walmartItemId: '10450114',
        productName: 'Horizon Organic Whole Milk, 64 fl oz',
        purchaseCount: 4,
        purchaseDates: ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22'],
        lastPurchasedAt: '2026-11-22', // 7d ago => due this week
      },
      {
        walmartItemId: '33001122',
        productName: 'Chobani Greek Yogurt, 32 oz',
        purchaseCount: 4,
        purchaseDates: ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22'],
        lastPurchasedAt: '2026-11-22', // 7d ago => due this week, but covered by recipe
      },
      {
        walmartItemId: '22001122',
        productName: 'Peets Ground Coffee, 18 oz',
        purchaseCount: 3,
        purchaseDates: ['2026-10-28', '2026-11-11', '2026-11-25'],
        lastPurchasedAt: '2026-11-25', // 4d ago on a 14d cadence => likely stocked
      },
      {
        walmartItemId: '99111111',
        productName: '2 Pack Leather 3 Ring Binder',
        purchaseCount: 3,
        lastPurchasedAt: '2026-11-20',
      },
      {
        walmartItemId: '88222222',
        productName: 'Specialty Truffle Hot Sauce',
        purchaseCount: 1, // bought only once => not a regular staple
        lastPurchasedAt: '2026-11-15',
      },
    ];

    const recipeItems: GroceryItem[] = [
      {
        id: 'gro-yogurt',
        name: 'greek yogurt',
        quantity: 1,
        unit: 'cup',
        aisle: 'Dairy & Eggs',
        checked: false,
        sources: ['Berry Almond Oats'],
      },
    ];

    const proposals = proposeWeeklyStaples({
      purchaseHistory: history,
      recipeGroceryItems: recipeItems,
      learning: {},
      now,
    });

    // Binder & 1x hot sauce excluded
    expect(proposals.map((p) => p.walmartItemId)).toEqual(['10450114', '33001122', '22001122']);

    const milk = proposals.find((p) => p.walmartItemId === '10450114')!;
    expect(milk.dueThisWeek).toBe(true);
    expect(milk.recommendedSelected).toBe(true);
    expect(milk.cadenceLabel).toBe('Every week');

    const yogurt = proposals.find((p) => p.walmartItemId === '33001122')!;
    expect(yogurt.coveredByRecipe).toBe(true);
    expect(yogurt.recommendedSelected).toBe(false);
    expect(yogurt.reasonLabel).toBe('Already in recipes');

    const coffee = proposals.find((p) => p.walmartItemId === '22001122')!;
    expect(coffee.dueThisWeek).toBe(false);
    expect(coffee.recommendedSelected).toBe(false);
    expect(coffee.reasonLabel).toContain('Likely stocked');
  });

  it('learns over time when the user skips, selects, mutes, pins, or confirms an order', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const history: WalmartPurchaseItem[] = [
      {
        walmartItemId: '10450114',
        productName: 'Horizon Organic Whole Milk, 64 fl oz',
        purchaseCount: 4,
        lastPurchasedAt: '2026-11-22',
      },
      {
        walmartItemId: '46652451',
        productName: 'Marketside Sliced Sourdough Loaf, 24 oz',
        purchaseCount: 3,
        lastPurchasedAt: '2026-11-22',
      },
    ];

    let learning: StaplesLearningMap = {};
    const initial = proposeWeeklyStaples({
      purchaseHistory: history,
      recipeGroceryItems: [],
      learning,
      now,
    });

    const bread = initial.find((p) => p.walmartItemId === '46652451')!;
    // User deselects bread twice => learned interval stretches out
    learning = recordStapleToggle(learning, bread, false, now);
    learning = recordStapleToggle(learning, bread, false, now);
    expect(learning['46652451'].learnedIntervalDays).toBeGreaterThan(bread.intervalDays);
    expect(learning['46652451'].dismissedCount).toBe(2);

    // User adds a custom staple ("Organic Bananas")
    const added = addCustomStaple(learning, 'Organic Bananas', { now });
    learning = added.learning;
    const withCustom = proposeWeeklyStaples({
      purchaseHistory: history,
      recipeGroceryItems: [],
      learning,
      now,
    });
    expect(withCustom.some((p) => p.name === 'Organic Bananas' && p.recommendedSelected)).toBe(
      true,
    );

    // Confirming an order updates lastSelectedAt for selected staples & converts them to GroceryItems
    const selectedIds = new Set(['10450114', added.stapleId]);
    const groceryStaples = staplesToGroceryItems(withCustom, selectedIds);
    expect(groceryStaples).toHaveLength(2);
    expect(groceryStaples[0].sources).toEqual(['Weekly staple']);

    learning = recordConfirmedOrderStaples(learning, withCustom, selectedIds, now);
    expect(learning['10450114'].lastSelectedAt).toBe('2026-11-29');

    // Muting removes the item from future proposals
    learning = muteStaple(learning, bread, now);
    const afterMute = proposeWeeklyStaples({
      purchaseHistory: history,
      recipeGroceryItems: [],
      learning,
      now,
    });
    expect(afterMute.some((p) => p.walmartItemId === '46652451')).toBe(false);

    // Cloud learning merge preserves both sides without losing counts
    const mergedLearning = mergeStaplesLearning(learning, {
      '10450114': {
        id: '10450114',
        walmartItemId: '10450114',
        productName: 'Horizon Organic Whole Milk, 64 fl oz',
        acceptedCount: 5,
        dismissedCount: 0,
        updatedAt: '2026-11-28T00:00:00Z',
      },
    });
    expect(mergedLearning['10450114'].acceptedCount).toBe(5);
    expect(mergedLearning['46652451'].muted).toBe(true);
  });
});
