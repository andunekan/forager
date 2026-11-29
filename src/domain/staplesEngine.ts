import type { GroceryAisle, GroceryItem } from '../types/recipe';
import { categorizeAisle } from './groceryAggregator';
import {
  cleanIngredientForMatching,
  matchFromPurchaseHistory,
  normalizeIngredientSkuKey,
  type WalmartPurchaseItem,
} from './walmartOrderHistory';

export interface StaplePreference {
  id: string;
  walmartItemId?: string;
  productName: string;
  acceptedCount: number;
  dismissedCount: number;
  muted?: boolean;
  pinned?: boolean;
  /** Learned cadence in days, refined over time as the user selects or skips items. */
  learnedIntervalDays?: number;
  /** YYYY-MM-DD when the user last included this staple in a weekly order. */
  lastSelectedAt?: string;
  /** YYYY-MM-DD when the user last deselected/skipped this staple. */
  lastSkippedAt?: string;
  updatedAt?: string;
}

export type StaplesLearningMap = Record<string, StaplePreference>;

export interface ProposedStaple {
  id: string;
  walmartItemId?: string;
  name: string;
  aisle: GroceryAisle;
  packageLabel?: string;
  purchaseCount: number;
  intervalDays: number;
  cadenceLabel: string;
  daysSinceLast: number | null;
  dueThisWeek: boolean;
  coveredByRecipe: boolean;
  pinned: boolean;
  recommendedSelected: boolean;
  reasonLabel: string;
}

const NON_GROCERY_RE =
  /\b(binder|notebook|folder|loose\s*leaf|paper\s*clip|stapler|printer|ink\s*cartridge|toner|heels|stiletto|pumps|sneakers|boots|sandals|slippers|shoes|dress|shirt|t-?shirt|blouse|pants|jeans|shorts|jacket|coat|sweater|hoodie|socks|underwear|bra|pajamas|leggings|jewelry|earrings|necklace|bracelet|watch|handbag|purse|backpack|wallet|luggage|laptop|tablet|charger|cable|adapter|headphones|earbuds|speaker|keyboard|mouse|monitor|router|battery\s*pack|phone\s*case|screen\s*protector|lamp|bulb|pillow|blanket|sheet\s*set|comforter|curtain|rug|towel\s*set|hanger|storage\s*bin|furniture|chair|desk|shelf|lego|doll|action\s*figure|board\s*game|puzzle|toy|screwdriver|wrench|hammer|drill|motor\s*oil|wiper\s*blade|tire|mascara|lipstick|eyeliner|foundation|nail\s*polish|perfume|cologne|hair\s*dryer|curling\s*iron)\b/i;

const CORE_STAPLE_RE =
  /\b(milk|yogurt|greek\s*yogurt|kefir|butter|eggs?|cheese|cheddar|mozzarella|parmesan|cottage\s*cheese|cream\s*cheese|sour\s*cream|half\s*and\s*half|creamer|oat\s*milk|almond\s*milk|soy\s*milk|bread|sourdough|bagels?|english\s*muffins?|tortillas?|wraps?|rolls?|buns?|bananas?|apples?|berries|strawberries|blueberries|raspberries|blackberries|grapes?|oranges?|clementines?|mandarins?|lemons?|limes?|avocados?|pears?|peaches?|mangos?|pineapple|melon|watermelon|lettuce|spinach|arugula|kale|salad|tomatoes?|cucumbers?|carrots?|celery|peppers?|onions?|potatoes?|broccoli|mushrooms?|garlic|cereal|granola|oatmeal|oats|coffee|espresso|tea|orange\s*juice|apple\s*juice|juice|sparkling\s*water|seltzer|water|peanut\s*butter|almond\s*butter|jam|jelly|honey|maple\s*syrup|crackers?|chips?|pretzels?|popcorn|nuts|almonds?|cashews?|hummus|salsa|guacamole|deli|turkey|ham|bacon|sausage|chicken|ground\s*beef|salmon|tofu|pasta|rice|beans|olive\s*oil|toilet\s*paper|paper\s*towels?|tissues?|napkins?|trash\s*bags?|dish\s*soap|dishwasher|laundry|detergent|sponge|foil|parchment|ziploc|storage\s*bags?)\b/i;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const REAL_ORDER_ID_RE = /^\d{8,24}$/;

export function isLikelyGroceryStaple(productName: string): boolean {
  const name = productName.trim();
  if (name.length < 2) return false;
  if (NON_GROCERY_RE.test(name)) return false;
  if (CORE_STAPLE_RE.test(name)) return true;
  return categorizeAisle(name) !== 'Other';
}

export function formatCadenceLabel(intervalDays: number): string {
  if (intervalDays <= 9) return 'Every week';
  if (intervalDays <= 17) return 'Every 2 weeks';
  if (intervalDays <= 25) return 'Every 3 weeks';
  return 'Monthly';
}

function toDayIso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDayMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function computeTotalDistinctOrders(history: WalmartPurchaseItem[]): number {
  const realIds = new Set<string>();
  const uniqueDates = new Set<string>();
  let maxCount = 1;

  for (const item of history) {
    if (item.purchaseCount > maxCount) maxCount = item.purchaseCount;
    for (const id of item.orderIds ?? []) {
      if (REAL_ORDER_ID_RE.test(id)) realIds.add(id);
    }
    for (const d of item.purchaseDates ?? []) {
      uniqueDates.add(d);
    }
    if (item.lastPurchasedAt) {
      const ms = parseDayMs(item.lastPurchasedAt);
      if (ms !== null) uniqueDates.add(new Date(ms).toISOString().slice(0, 10));
    }
  }

  return Math.max(1, realIds.size, uniqueDates.size, maxCount);
}

/**
 * Infers the typical number of days between purchases for a Walmart history item.
 * Uses true inter-purchase date gaps when ≥ 2 purchase dates are recorded;
 * otherwise estimates cadence relative to total orders assuming a weekly rhythm.
 */
export function inferPurchaseIntervalDays(
  item: WalmartPurchaseItem,
  totalOrders = 4,
): number {
  const dateMsList = Array.from(
    new Set(
      [...(item.purchaseDates ?? []), ...(item.lastPurchasedAt ? [item.lastPurchasedAt] : [])]
        .map(parseDayMs)
        .filter((ms): ms is number => ms !== null),
    ),
  ).sort((a, b) => a - b);

  if (dateMsList.length >= 2) {
    const gaps: number[] = [];
    for (let i = 1; i < dateMsList.length; i += 1) {
      const days = Math.round((dateMsList[i] - dateMsList[i - 1]) / MS_PER_DAY);
      if (days >= 2) gaps.push(days);
    }
    if (gaps.length > 0) {
      gaps.sort((a, b) => a - b);
      const mid = Math.floor(gaps.length / 2);
      const median =
        gaps.length % 2 === 1 ? gaps[mid] : Math.round((gaps[mid - 1] + gaps[mid]) / 2);
      return clamp(median, 5, 42);
    }
  }

  const denominator = Math.max(1, totalOrders, item.purchaseCount || 1);
  const share = clamp((item.purchaseCount || 1) / denominator, 0.2, 1);
  return clamp(Math.round(7 / share), 7, 28);
}

function isCoveredByRecipeIngredients(
  stapleName: string,
  stapleWalmartId: string | undefined,
  recipeItems: GroceryItem[],
  coveredSkuIds: Set<string>,
): boolean {
  if (stapleWalmartId && coveredSkuIds.has(stapleWalmartId)) {
    return true;
  }

  const stapleKey = normalizeIngredientSkuKey(cleanIngredientForMatching(stapleName));
  const stapleTokens = new Set(stapleKey.split(/\s+/).filter((t) => t.length >= 3));
  if (stapleTokens.size === 0) return false;

  for (const gro of recipeItems) {
    if (gro.checked) continue;
    const groKey = normalizeIngredientSkuKey(cleanIngredientForMatching(gro.name));
    if (!groKey) continue;
    if (groKey === stapleKey || stapleKey.includes(groKey) || groKey.includes(stapleKey)) {
      return true;
    }
    const groTokens = groKey.split(/\s+/).filter((t) => t.length >= 3);
    if (groTokens.length === 0) continue;
    const overlap = groTokens.filter((t) => stapleTokens.has(t)).length;
    if (overlap === groTokens.length && groTokens.length >= 1) {
      return true;
    }
  }
  return false;
}

export interface ProposeWeeklyStaplesInput {
  purchaseHistory: WalmartPurchaseItem[];
  recipeGroceryItems: GroceryItem[];
  learning: StaplesLearningMap;
  now?: Date;
}

/**
 * Analyzes Walmart purchase history + user learning feedback to propose
 * weekly staples needed for the current week's order.
 */
export function proposeWeeklyStaples({
  purchaseHistory,
  recipeGroceryItems,
  learning,
  now = new Date(),
}: ProposeWeeklyStaplesInput): ProposedStaple[] {
  const nowMs = now.getTime();
  const totalOrders = computeTotalDistinctOrders(purchaseHistory);
  const coveredSkuIds = new Set<string>();
  for (const gro of recipeGroceryItems) {
    if (gro.checked) continue;
    if (gro.walmartItemId) coveredSkuIds.add(gro.walmartItemId);
    const matched = matchFromPurchaseHistory(gro.name, purchaseHistory);
    if (matched?.walmartItemId) coveredSkuIds.add(matched.walmartItemId);
  }
  const proposals: ProposedStaple[] = [];
  const handledIds = new Set<string>();

  const buildProposal = (params: {
    id: string;
    walmartItemId?: string;
    name: string;
    packageLabel?: string;
    purchaseCount: number;
    inferredIntervalDays: number;
    lastPurchasedAt?: string;
    pref?: StaplePreference;
  }): ProposedStaple => {
    const {
      id,
      walmartItemId,
      name,
      packageLabel,
      purchaseCount,
      inferredIntervalDays,
      lastPurchasedAt,
      pref,
    } = params;

    const intervalDays = clamp(
      Math.round(pref?.learnedIntervalDays ?? inferredIntervalDays),
      5,
      42,
    );

    const lastCandidates = [parseDayMs(lastPurchasedAt), parseDayMs(pref?.lastSelectedAt)].filter(
      (ms): ms is number => ms !== null,
    );
    const latestMs = lastCandidates.length > 0 ? Math.max(...lastCandidates) : null;
    const daysSinceLast =
      latestMs !== null ? Math.max(0, Math.floor((nowMs - latestMs) / MS_PER_DAY)) : null;

    const coveredByRecipe = isCoveredByRecipeIngredients(
      name,
      walmartItemId,
      recipeGroceryItems,
      coveredSkuIds,
    );
    const pinned = Boolean(pref?.pinned);

    // Determine whether this staple is likely needed for this week's order
    let dueThisWeek: boolean;
    if (daysSinceLast !== null) {
      // Due if we're within 2 days of the typical reorder cadence
      dueThisWeek = daysSinceLast >= Math.max(4, intervalDays - 2);
    } else {
      // No date on file yet: weekly/pinned staples are due; longer cadences depend on acceptance
      dueThisWeek = pinned || intervalDays <= 10 || (pref?.acceptedCount ?? 0) > (pref?.dismissedCount ?? 0);
    }

    // If user repeatedly skips an item without accepting, be gentler unless overdue
    if (
      !pinned &&
      pref &&
      pref.dismissedCount >= pref.acceptedCount + 2 &&
      (daysSinceLast === null || daysSinceLast < intervalDays + 3)
    ) {
      dueThisWeek = false;
    }

    const recommendedSelected = dueThisWeek && !coveredByRecipe;

    let reasonLabel: string;
    if (coveredByRecipe) {
      reasonLabel = 'Already in recipes';
    } else if (dueThisWeek) {
      if (daysSinceLast !== null && daysSinceLast >= 1) {
        reasonLabel = `Last bought ${daysSinceLast}d ago`;
      } else if (pinned && purchaseCount <= 1) {
        reasonLabel = 'Your weekly staple';
      } else {
        reasonLabel = 'Due this week';
      }
    } else if (daysSinceLast !== null) {
      const daysLeft = Math.max(1, intervalDays - daysSinceLast);
      reasonLabel = `Likely stocked · ~${daysLeft}d left`;
    } else {
      reasonLabel = `Bought ${purchaseCount}×`;
    }

    return {
      id,
      walmartItemId,
      name,
      aisle: categorizeAisle(name),
      packageLabel,
      purchaseCount,
      intervalDays,
      cadenceLabel: formatCadenceLabel(intervalDays),
      daysSinceLast,
      dueThisWeek,
      coveredByRecipe,
      pinned,
      recommendedSelected,
      reasonLabel,
    };
  };

  // 1. Evaluate items from Walmart purchase history
  for (const item of purchaseHistory) {
    const id = item.walmartItemId;
    if (!id) continue;
    const pref = learning[id];
    if (pref?.muted) {
      handledIds.add(id);
      continue;
    }

    const isPinned = Boolean(pref?.pinned);
    const hasLearnedInterest = Boolean(pref && pref.acceptedCount >= 1);
    const eligibleFromHistory =
      isLikelyGroceryStaple(item.productName) && item.purchaseCount >= 2;

    if (!isPinned && !hasLearnedInterest && !eligibleFromHistory) {
      continue;
    }

    handledIds.add(id);
    const inferredIntervalDays = inferPurchaseIntervalDays(item, totalOrders);
    proposals.push(
      buildProposal({
        id,
        walmartItemId: item.walmartItemId,
        name: item.productName,
        packageLabel: item.packageLabel,
        purchaseCount: item.purchaseCount,
        inferredIntervalDays,
        lastPurchasedAt: item.lastPurchasedAt,
        pref,
      }),
    );
  }

  // 2. Include user-pinned custom staples (even if not yet in Walmart order history)
  for (const pref of Object.values(learning)) {
    if (pref.muted || !pref.pinned || handledIds.has(pref.id)) continue;
    proposals.push(
      buildProposal({
        id: pref.id,
        walmartItemId: pref.walmartItemId,
        name: pref.productName,
        purchaseCount: Math.max(1, pref.acceptedCount),
        inferredIntervalDays: pref.learnedIntervalDays ?? 7,
        pref,
      }),
    );
  }

  return proposals.sort((a, b) => {
    if (a.recommendedSelected !== b.recommendedSelected) {
      return a.recommendedSelected ? -1 : 1;
    }
    if (a.dueThisWeek !== b.dueThisWeek) {
      return a.dueThisWeek ? -1 : 1;
    }
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (b.purchaseCount !== a.purchaseCount) {
      return b.purchaseCount - a.purchaseCount;
    }
    return a.name.localeCompare(b.name);
  });
}

/**
 * Records a user's immediate select/deselect decision on a proposed staple
 * so Forager adapts its cadence and preferences over time.
 */
export function recordStapleToggle(
  learning: StaplesLearningMap,
  staple: Pick<ProposedStaple, 'id' | 'walmartItemId' | 'name' | 'intervalDays'>,
  selected: boolean,
  now = new Date(),
): StaplesLearningMap {
  const prev = learning[staple.id];
  const today = toDayIso(now);
  const currentInterval = prev?.learnedIntervalDays ?? staple.intervalDays;

  if (selected) {
    // Selecting a staple reinforces it and nudges cadence slightly closer if previously stretched
    const nextInterval =
      prev && prev.dismissedCount > prev.acceptedCount
        ? clamp(currentInterval - 2, 7, 42)
        : currentInterval;
    return {
      ...learning,
      [staple.id]: {
        id: staple.id,
        walmartItemId: staple.walmartItemId ?? prev?.walmartItemId,
        productName: prev?.productName || staple.name,
        acceptedCount: (prev?.acceptedCount ?? 0) + 1,
        dismissedCount: prev?.dismissedCount ?? 0,
        muted: false,
        pinned: prev?.pinned,
        learnedIntervalDays: nextInterval,
        lastSelectedAt: prev?.lastSelectedAt,
        lastSkippedAt: prev?.lastSkippedAt,
        updatedAt: now.toISOString(),
      },
    };
  }

  // Deselecting a staple nudges its learned interval slightly longer (e.g., weekly -> every 10-14d)
  const nextInterval = clamp(currentInterval + 3, 7, 35);
  return {
    ...learning,
    [staple.id]: {
      id: staple.id,
      walmartItemId: staple.walmartItemId ?? prev?.walmartItemId,
      productName: prev?.productName || staple.name,
      acceptedCount: prev?.acceptedCount ?? 0,
      dismissedCount: (prev?.dismissedCount ?? 0) + 1,
      muted: false,
      pinned: prev?.pinned,
      learnedIntervalDays: nextInterval,
      lastSelectedAt: prev?.lastSelectedAt,
      lastSkippedAt: today,
      updatedAt: now.toISOString(),
    },
  };
}

/**
 * Called when the user sends their weekly order to Walmart Cart:
 * records `lastSelectedAt` and refines each staple's cadence via EMA.
 */
export function recordConfirmedOrderStaples(
  learning: StaplesLearningMap,
  proposedStaples: ProposedStaple[],
  selectedIds: Set<string>,
  now = new Date(),
): StaplesLearningMap {
  const next: StaplesLearningMap = { ...learning };
  const today = toDayIso(now);
  const nowMs = now.getTime();

  for (const staple of proposedStaples) {
    const prev = next[staple.id];
    const baseInterval = prev?.learnedIntervalDays ?? staple.intervalDays;

    if (selectedIds.has(staple.id)) {
      const prevMs = parseDayMs(prev?.lastSelectedAt);
      let refinedInterval = baseInterval;
      if (prevMs !== null) {
        const elapsedDays = Math.round((nowMs - prevMs) / MS_PER_DAY);
        if (elapsedDays >= 4 && elapsedDays <= 45) {
          refinedInterval = clamp(Math.round(baseInterval * 0.65 + elapsedDays * 0.35), 5, 42);
        }
      }

      next[staple.id] = {
        id: staple.id,
        walmartItemId: staple.walmartItemId ?? prev?.walmartItemId,
        productName: prev?.productName || staple.name,
        acceptedCount: (prev?.acceptedCount ?? 0) + 1,
        dismissedCount: prev?.dismissedCount ?? 0,
        muted: false,
        pinned: prev?.pinned,
        learnedIntervalDays: refinedInterval,
        lastSelectedAt: today,
        lastSkippedAt: prev?.lastSkippedAt,
        updatedAt: now.toISOString(),
      };
    } else if (staple.dueThisWeek && !staple.coveredByRecipe) {
      next[staple.id] = {
        id: staple.id,
        walmartItemId: staple.walmartItemId ?? prev?.walmartItemId,
        productName: prev?.productName || staple.name,
        acceptedCount: prev?.acceptedCount ?? 0,
        dismissedCount: (prev?.dismissedCount ?? 0) + 1,
        muted: false,
        pinned: prev?.pinned,
        learnedIntervalDays: clamp(baseInterval + 2, 7, 35),
        lastSelectedAt: prev?.lastSelectedAt,
        lastSkippedAt: today,
        updatedAt: now.toISOString(),
      };
    }
  }

  return next;
}

export function muteStaple(
  learning: StaplesLearningMap,
  staple: Pick<ProposedStaple, 'id' | 'walmartItemId' | 'name'>,
  now = new Date(),
): StaplesLearningMap {
  const prev = learning[staple.id];
  return {
    ...learning,
    [staple.id]: {
      id: staple.id,
      walmartItemId: staple.walmartItemId ?? prev?.walmartItemId,
      productName: prev?.productName || staple.name,
      acceptedCount: prev?.acceptedCount ?? 0,
      dismissedCount: (prev?.dismissedCount ?? 0) + 1,
      muted: true,
      pinned: false,
      learnedIntervalDays: prev?.learnedIntervalDays,
      lastSelectedAt: prev?.lastSelectedAt,
      lastSkippedAt: toDayIso(now),
      updatedAt: now.toISOString(),
    },
  };
}

export function addCustomStaple(
  learning: StaplesLearningMap,
  productName: string,
  options?: { walmartItemId?: string; intervalDays?: number; now?: Date },
): { learning: StaplesLearningMap; stapleId: string } {
  const cleanName = productName.trim();
  const normalized = normalizeIngredientSkuKey(cleanName) || cleanName.toLowerCase();
  const stapleId = options?.walmartItemId || `custom:${normalized}`;
  const prev = learning[stapleId];
  const now = options?.now ?? new Date();

  return {
    stapleId,
    learning: {
      ...learning,
      [stapleId]: {
        id: stapleId,
        walmartItemId: options?.walmartItemId ?? prev?.walmartItemId,
        productName: cleanName,
        acceptedCount: Math.max(1, prev?.acceptedCount ?? 1),
        dismissedCount: prev?.dismissedCount ?? 0,
        muted: false,
        pinned: true,
        learnedIntervalDays: clamp(options?.intervalDays ?? prev?.learnedIntervalDays ?? 7, 5, 42),
        lastSelectedAt: prev?.lastSelectedAt,
        lastSkippedAt: prev?.lastSkippedAt,
        updatedAt: now.toISOString(),
      },
    },
  };
}

export function mergeStaplesLearning(
  local: StaplesLearningMap | undefined,
  cloud: StaplesLearningMap | undefined,
): StaplesLearningMap {
  const merged: StaplesLearningMap = { ...(cloud ?? {}) };
  for (const [key, localPref] of Object.entries(local ?? {})) {
    const cloudPref = merged[key];
    if (!cloudPref) {
      merged[key] = localPref;
      continue;
    }
    const localTime = Date.parse(localPref.updatedAt || '') || 0;
    const cloudTime = Date.parse(cloudPref.updatedAt || '') || 0;
    const newer = localTime > cloudTime ? localPref : cloudPref;
    const older = localTime > cloudTime ? cloudPref : localPref;
    merged[key] = {
      ...older,
      ...newer,
      acceptedCount: Math.max(localPref.acceptedCount || 0, cloudPref.acceptedCount || 0),
      dismissedCount: Math.max(localPref.dismissedCount || 0, cloudPref.dismissedCount || 0),
    };
  }
  return merged;
}

/**
 * Converts selected weekly staples into GroceryItems so they flow directly
 * into Walmart Cart matching and batch checkout alongside recipe ingredients.
 */
export function staplesToGroceryItems(
  proposedStaples: ProposedStaple[],
  selectedIds: Set<string>,
): GroceryItem[] {
  return proposedStaples
    .filter((staple) => selectedIds.has(staple.id))
    .map((staple) => ({
      id: `staple-${staple.id}`,
      name: staple.name,
      quantity: 1,
      unit: '',
      aisle: staple.aisle,
      checked: false,
      sources: ['Weekly staple'],
      custom: true,
      walmartItemId: staple.walmartItemId,
    }));
}

export const QUICK_STAPLE_SUGGESTIONS = [
  'Whole milk',
  'Greek yogurt',
  'Bananas',
  'Sourdough bread',
  'Eggs',
  'Coffee',
];
