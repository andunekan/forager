import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  CalendarPlus,
  FileSpreadsheet,
  Leaf,
  LogIn,
  Maximize2,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { AddRecipeModal } from './components/AddRecipeModal';
import { ExportRecipesModal } from './components/ExportRecipesModal';
import { GroceryListView } from './components/GroceryListView';
import { RecipeDetailModal } from './components/RecipeDetailModal';
import { WalmartOrdersView } from './components/WalmartOrdersView';
import { WeekPlannerView } from './components/WeekPlannerView';
import { SEED_PLAN, SEED_RECIPES } from './data/seedRecipes';
import { aggregateGroceries, categorizeAisle } from './domain/groceryAggregator';
import { createId, parseIngredient } from './domain/ingredientParser';
import {
  DEFAULT_MEAL_SLOT,
  findNextOpenDay,
  moveMealToDay,
  suggestSerendipitousRecipe,
} from './domain/mealPlanner';
import { groupRecipesByProtein } from './domain/proteinClassifier';
import {
  addCustomStaple,
  muteStaple,
  proposeWeeklyStaples,
  recordConfirmedOrderStaples,
  recordStapleToggle,
  type ProposedStaple,
  type StaplesLearningMap,
} from './domain/staplesEngine';
import type { WalmartFulfillment } from './domain/walmartCart';
import {
  mergeSyncedPurchaseHistory,
  normalizeIngredientSkuKey,
  type WalmartPurchaseItem,
} from './domain/walmartOrderHistory';
import {
  EMPTY_ORDER_QUEUE,
  markOrderSkipped,
  markOrdersScanned,
  mergeDiscoveredOrders,
  syncScannedFromHistory,
  unskipOrder,
  type DiscoveredWalmartOrder,
  type WalmartOrderQueueState,
} from './domain/walmartOrderQueue';
import {
  clearStoredWalmartOrderProgress,
  getWalmartObserverStatus,
  isChromeExtension,
  openExtensionFullTab,
  subscribeAutoSyncedWalmartOrders,
  subscribeWalmartObserverStatus,
  type WalmartObserverStatus,
} from './extension/chromeBridge';
import {
  loadCloudState,
  mergeLocalAndCloudState,
  saveCloudState,
  subscribeCloudState,
  type ForagerUserState,
} from './firebase/cloudSync';
import {
  isFirebaseConfigured,
  signInWithGoogle,
  signOutUser,
  subscribeToAuth,
  type FirebaseUserSummary,
} from './firebase/firebaseClient';
import type { GroceryItem, PlannedMeal, Recipe } from './types/recipe';
import { loadFromStorage, saveToStorage } from './utils/storage';

type ActiveView = 'recipes' | 'week' | 'list' | 'orders';

const STORAGE_KEYS = {
  recipes: 'forager.recipes.v1',
  plan: 'forager.plan.v1',
  checked: 'forager.checked.v1',
  extras: 'forager.extras.v1',
  walmartIds: 'forager.walmartIds.v1',
  preferredSkus: 'forager.preferredSkus.v1',
  staplesLearning: 'forager.staplesLearning.v1',
  stapleSelections: 'forager.stapleSelections.v1',
  walmartHistory: 'forager.walmartHistory.v1',
  walmartOrderQueue: 'forager.walmartOrderQueue.v1',
  walmartLastSyncAt: 'forager.walmartLastSyncAt.v1',
  fulfillment: 'forager.walmartFulfillment.v1',
  storeId: 'forager.walmartStoreId.v1',
};

// Keep preloaded image bitmaps warm in memory so tab switches & recipe opens are instant
const preloadedImages = new Map<string, HTMLImageElement>();

function preloadImageUrls(urls: Array<string | undefined>) {
  if (typeof window === 'undefined' || typeof Image === 'undefined') return;
  for (const url of urls) {
    if (!url || preloadedImages.has(url)) continue;
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    preloadedImages.set(url, img);
  }
}

export default function App() {
  const [view, setView] = useState<ActiveView>('recipes');
  const [recipes, setRecipes] = useState<Recipe[]>(() =>
    loadFromStorage(STORAGE_KEYS.recipes, SEED_RECIPES, 'meadow.recipes.v1').map((r) =>
      r.image?.startsWith('/images/') ? { ...r, image: `.${r.image}` } : r,
    ),
  );
  const [plan, setPlan] = useState<PlannedMeal[]>(() =>
    loadFromStorage(STORAGE_KEYS.plan, SEED_PLAN, 'meadow.plan.v1'),
  );
  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>(() =>
    loadFromStorage(STORAGE_KEYS.checked, {}, 'meadow.checked.v1'),
  );
  const [extraItems, setExtraItems] = useState<GroceryItem[]>(() =>
    loadFromStorage(STORAGE_KEYS.extras, [], 'meadow.extras.v1'),
  );
  const [walmartItemIds, setWalmartItemIds] = useState<Record<string, string>>(() =>
    loadFromStorage(STORAGE_KEYS.walmartIds, {}, 'meadow.walmartIds.v1'),
  );
  const [preferredSkus, setPreferredSkus] = useState<Record<string, string>>(() =>
    loadFromStorage(STORAGE_KEYS.preferredSkus, {}),
  );
  const [staplesLearning, setStaplesLearning] = useState<StaplesLearningMap>(() =>
    loadFromStorage(STORAGE_KEYS.staplesLearning, {}),
  );
  const [stapleSelectionOverrides, setStapleSelectionOverrides] = useState<
    Record<string, boolean>
  >(() => loadFromStorage(STORAGE_KEYS.stapleSelections, {}));
  const [walmartHistory, setWalmartHistory] = useState<WalmartPurchaseItem[]>(() =>
    loadFromStorage(STORAGE_KEYS.walmartHistory, [], 'meadow.walmartHistory.v1'),
  );
  const [walmartOrderQueue, setWalmartOrderQueue] = useState<WalmartOrderQueueState>(() =>
    loadFromStorage(STORAGE_KEYS.walmartOrderQueue, EMPTY_ORDER_QUEUE),
  );
  const [walmartFulfillment, setWalmartFulfillment] = useState<WalmartFulfillment>(() =>
    loadFromStorage(STORAGE_KEYS.fulfillment, 'pickup', 'meadow.walmartFulfillment.v1'),
  );
  const [walmartStoreId, setWalmartStoreId] = useState<string>(() =>
    loadFromStorage(STORAGE_KEYS.storeId, '', 'meadow.walmartStoreId.v1'),
  );
  const [lastWalmartSyncAt, setLastWalmartSyncAt] = useState<string | null>(() =>
    loadFromStorage<string | null>(STORAGE_KEYS.walmartLastSyncAt, null),
  );
  const [observerStatus, setObserverStatus] = useState<WalmartObserverStatus | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [sortByProtein, setSortByProtein] = useState(false);
  const [selectedRecipeId, setSelectedRecipeId] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [spotlightId, setSpotlightId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUserSummary | null>(null);
  const [cloudReady, setCloudReady] = useState(false);
  const applyingRemoteRef = useRef(false);
  const firebaseEnabled = isFirebaseConfigured();

  const effectiveOrderQueue = useMemo(
    () => syncScannedFromHistory(walmartOrderQueue, walmartHistory),
    [walmartOrderQueue, walmartHistory],
  );

  const currentUserStateRef = useRef<ForagerUserState>({
    recipes,
    plan,
    checkedMap,
    extraItems,
    walmartItemIds,
    preferredSkus,
    staplesLearning,
    walmartHistory,
    walmartOrderQueue: effectiveOrderQueue,
    walmartFulfillment,
    walmartStoreId,
    updatedAt: '',
  });

  useEffect(() => {
    currentUserStateRef.current = {
      recipes,
      plan,
      checkedMap,
      extraItems,
      walmartItemIds,
      preferredSkus,
      staplesLearning,
      walmartHistory,
      walmartOrderQueue: effectiveOrderQueue,
      walmartFulfillment,
      walmartStoreId,
      updatedAt: new Date().toISOString(),
    };
  }, [
    recipes,
    plan,
    checkedMap,
    extraItems,
    walmartItemIds,
    preferredSkus,
    staplesLearning,
    walmartHistory,
    effectiveOrderQueue,
    walmartFulfillment,
    walmartStoreId,
  ]);

  useEffect(() => {
    preloadImageUrls(recipes.map((r) => r.image));
  }, [recipes]);

  useEffect(() => saveToStorage(STORAGE_KEYS.recipes, recipes), [recipes]);
  useEffect(() => saveToStorage(STORAGE_KEYS.plan, plan), [plan]);
  useEffect(() => saveToStorage(STORAGE_KEYS.checked, checkedMap), [checkedMap]);
  useEffect(() => saveToStorage(STORAGE_KEYS.extras, extraItems), [extraItems]);
  useEffect(() => saveToStorage(STORAGE_KEYS.walmartIds, walmartItemIds), [walmartItemIds]);
  useEffect(() => saveToStorage(STORAGE_KEYS.preferredSkus, preferredSkus), [preferredSkus]);
  useEffect(() => saveToStorage(STORAGE_KEYS.staplesLearning, staplesLearning), [staplesLearning]);
  useEffect(
    () => saveToStorage(STORAGE_KEYS.stapleSelections, stapleSelectionOverrides),
    [stapleSelectionOverrides],
  );
  useEffect(() => saveToStorage(STORAGE_KEYS.walmartHistory, walmartHistory), [walmartHistory]);
  useEffect(
    () => saveToStorage(STORAGE_KEYS.walmartOrderQueue, effectiveOrderQueue),
    [effectiveOrderQueue],
  );
  useEffect(
    () => saveToStorage(STORAGE_KEYS.walmartLastSyncAt, lastWalmartSyncAt),
    [lastWalmartSyncAt],
  );
  useEffect(() => saveToStorage(STORAGE_KEYS.fulfillment, walmartFulfillment), [walmartFulfillment]);
  useEffect(() => saveToStorage(STORAGE_KEYS.storeId, walmartStoreId), [walmartStoreId]);

  // Automatically merge Walmart order items & live observer status while browsing walmart.com/orders
  useEffect(() => {
    if (!isChromeExtension()) return;
    const applyObserverQueueUpdates = (status: WalmartObserverStatus) => {
      const discovered = status.discoveredOrders ?? [];
      const scanned: string[] = [
        ...(status.scannedOrderIds ?? []),
        ...(status.completedOrderId ? [status.completedOrderId] : []),
      ];
      if (discovered.length === 0 && scanned.length === 0) return;
      setWalmartOrderQueue((prev) => {
        let next = mergeDiscoveredOrders(prev, discovered);
        if (scanned.length > 0) {
          next = markOrdersScanned(next, scanned);
        }
        return next;
      });
    };

    const unsubItems = subscribeAutoSyncedWalmartOrders((incoming) => {
      if (incoming.length === 0) return;
      setWalmartHistory((prev) => mergeSyncedPurchaseHistory(prev, incoming));
      setLastWalmartSyncAt(new Date().toISOString());
      setToast(
        `Synced ${incoming.length} Walmart item${incoming.length === 1 ? '' : 's'} from your order history`,
      );
      window.setTimeout(() => {
        setToast((current) => (current?.startsWith('Synced ') ? null : current));
      }, 2800);
    });
    const unsubStatus = subscribeWalmartObserverStatus((status) => {
      setObserverStatus(status);
      applyObserverQueueUpdates(status);
    });
    return () => {
      unsubItems();
      unsubStatus();
    };
  }, []);

  // Subscribe to Firebase Auth state
  useEffect(() => {
    if (!firebaseEnabled) return;
    return subscribeToAuth((user) => {
      setFirebaseUser(user);
      if (!user) setCloudReady(false);
    });
  }, [firebaseEnabled]);

  // Load, merge, and subscribe to private Firestore state when signed in
  useEffect(() => {
    if (!firebaseUser) return;
    let active = true;
    let unsubscribeSnapshot: (() => void) | null = null;

    const applyState = (next: ForagerUserState) => {
      applyingRemoteRef.current = true;
      setRecipes(
        next.recipes.map((r) => (r.image?.startsWith('/images/') ? { ...r, image: `.${r.image}` } : r)),
      );
      setPlan(next.plan);
      setCheckedMap(next.checkedMap || {});
      setExtraItems(next.extraItems || []);
      setWalmartItemIds(next.walmartItemIds || {});
      setPreferredSkus(next.preferredSkus || {});
      setStaplesLearning(next.staplesLearning || {});
      setWalmartHistory(next.walmartHistory || []);
      setWalmartOrderQueue(next.walmartOrderQueue || EMPTY_ORDER_QUEUE);
      setWalmartFulfillment(next.walmartFulfillment || 'pickup');
      setWalmartStoreId(next.walmartStoreId || '');
      window.setTimeout(() => {
        applyingRemoteRef.current = false;
      }, 50);
    };

    void (async () => {
      try {
        const cloud = await loadCloudState(firebaseUser.uid);
        if (!active) return;
        if (cloud) {
          const merged = mergeLocalAndCloudState(currentUserStateRef.current, cloud);
          applyState(merged);
          await saveCloudState(firebaseUser.uid, merged);
        } else {
          await saveCloudState(firebaseUser.uid, currentUserStateRef.current);
        }
        if (!active) return;
        setCloudReady(true);

        unsubscribeSnapshot = subscribeCloudState(firebaseUser.uid, (remote) => {
          if (!active) return;
          applyState(remote);
        });
      } catch {
        if (active) setCloudReady(false);
      }
    })();

    return () => {
      active = false;
      unsubscribeSnapshot?.();
    };
  }, [firebaseUser]);

  // Debounced sync to private Firestore document on any local edit while signed in
  useEffect(() => {
    if (!firebaseUser || !cloudReady || applyingRemoteRef.current) return;
    const timer = window.setTimeout(() => {
      void saveCloudState(firebaseUser.uid, currentUserStateRef.current).catch(() => {
        // Offline edits remain safe in localStorage and sync next time
      });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [
    firebaseUser,
    cloudReady,
    recipes,
    plan,
    checkedMap,
    extraItems,
    walmartItemIds,
    preferredSkus,
    staplesLearning,
    walmartHistory,
    walmartOrderQueue,
    walmartFulfillment,
    walmartStoreId,
  ]);

  const showToast = (message: string) => {
    setToast(message);
    window.setTimeout(() => {
      setToast((current) => (current === message ? null : current));
    }, 2400);
  };

  const handleGoogleSignIn = async () => {
    try {
      const user = await signInWithGoogle();
      if (user) {
        showToast(`Signed in as ${user.displayName || user.email || 'Google user'}`);
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message && !err.message.includes('popup-closed-by-user')
          ? err.message
          : 'Sign-in was cancelled or unavailable';
      showToast(message);
    }
  };

  const handleGoogleSignOut = async () => {
    await signOutUser();
    showToast('Signed out — data stays saved locally');
  };

  const selectedRecipe = useMemo(
    () => recipes.find((r) => r.id === selectedRecipeId) ?? null,
    [recipes, selectedRecipeId],
  );

  const groceryItems = useMemo(() => {
    const aggregated = aggregateGroceries(plan, recipes, checkedMap, walmartItemIds);
    const extrasWithState = extraItems.map((item) => ({
      ...item,
      checked: Boolean(checkedMap[item.id]),
      walmartItemId: walmartItemIds[item.id] ?? item.walmartItemId,
    }));
    return [...aggregated, ...extrasWithState];
  }, [plan, recipes, checkedMap, extraItems, walmartItemIds]);

  const proposedStaples = useMemo(
    () =>
      proposeWeeklyStaples({
        purchaseHistory: walmartHistory,
        recipeGroceryItems: groceryItems,
        learning: staplesLearning,
      }),
    [walmartHistory, groceryItems, staplesLearning],
  );

  const selectedStapleIds = useMemo(() => {
    const next = new Set<string>();
    for (const staple of proposedStaples) {
      const isSelected = stapleSelectionOverrides[staple.id] ?? staple.recommendedSelected;
      if (isSelected) next.add(staple.id);
    }
    return next;
  }, [proposedStaples, stapleSelectionOverrides]);

  const remainingGroceryCount = useMemo(
    () => groceryItems.filter((item) => !item.checked).length + selectedStapleIds.size,
    [groceryItems, selectedStapleIds],
  );

  const filteredRecipes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return recipes;
    return recipes.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.ingredients.some((i) => i.name.toLowerCase().includes(q)) ||
        r.notes.toLowerCase().includes(q),
    );
  }, [recipes, searchQuery]);

  const proteinGroups = useMemo(
    () => (sortByProtein ? groupRecipesByProtein(filteredRecipes) : []),
    [filteredRecipes, sortByProtein],
  );

  const spotlightRecipe = useMemo(
    () => (spotlightId ? recipes.find((r) => r.id === spotlightId) ?? null : null),
    [recipes, spotlightId],
  );

  const handleSurpriseMe = () => {
    const suggestion = suggestSerendipitousRecipe(recipes, plan, spotlightId ?? undefined);
    if (suggestion) {
      setSpotlightId(suggestion.recipe.id);
    }
  };

  const handleQuickPlanRecipe = (recipe: Recipe) => {
    const targetDay = findNextOpenDay(plan);
    const meal: PlannedMeal = {
      id: createId('meal'),
      dayIndex: targetDay,
      slot: DEFAULT_MEAL_SLOT,
      recipeId: recipe.id,
      servings: recipe.servings,
    };
    setPlan((prev) => [...prev, meal]);
    showToast(`Added "${recipe.title}" to your week`);
  };

  const handleAddRecipes = (incoming: Recipe[], addToWeek: boolean) => {
    setRecipes((prev) => [...incoming, ...prev]);

    if (addToWeek && incoming.length > 0) {
      setPlan((prev) => {
        const nextPlan = [...prev];
        for (const recipe of incoming) {
          const openDay = findNextOpenDay(nextPlan);
          nextPlan.push({
            id: createId('meal'),
            dayIndex: openDay,
            slot: DEFAULT_MEAL_SLOT,
            recipeId: recipe.id,
            servings: recipe.servings,
          });
        }
        return nextPlan;
      });
    }

    showToast(
      incoming.length === 1
        ? addToWeek
          ? `Added "${incoming[0].title}" to library & week`
          : `Added "${incoming[0].title}"`
        : `Imported ${incoming.length} recipes`,
    );
  };

  const handleUpdateRecipe = (updated: Recipe) => {
    setRecipes((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  };

  const handleDeleteRecipe = (id: string) => {
    setRecipes((prev) => prev.filter((r) => r.id !== id));
    setPlan((prev) => prev.filter((m) => m.recipeId !== id));
    if (spotlightId === id) setSpotlightId(null);
  };

  const handleAddMeal = (dayIndex: number, recipe: Recipe) => {
    const newMeal: PlannedMeal = {
      id: createId('meal'),
      dayIndex,
      slot: DEFAULT_MEAL_SLOT,
      recipeId: recipe.id,
      servings: recipe.servings,
    };
    setPlan((prev) => [...prev, newMeal]);
  };

  const handleUpdateMeal = (updated: PlannedMeal) => {
    setPlan((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
  };

  const handleRemoveMeal = (mealId: string) => {
    setPlan((prev) => prev.filter((m) => m.id !== mealId));
  };

  const handleMoveMeal = (mealId: string, targetDayIndex: number) => {
    setPlan((prev) => moveMealToDay(prev, mealId, targetDayIndex));
  };

  const handleToggleGrocery = (id: string) => {
    setCheckedMap((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleAddExtraItem = (rawText: string) => {
    const parsed = parseIngredient(rawText);
    const extra: GroceryItem = {
      id: createId('extra'),
      name: parsed.name,
      quantity: parsed.quantity,
      unit: parsed.unit,
      aisle: categorizeAisle(parsed.name),
      checked: false,
      sources: [],
      custom: true,
    };
    setExtraItems((prev) => [...prev, extra]);
  };

  const handleRemoveExtraItem = (id: string) => {
    setExtraItems((prev) => prev.filter((i) => i.id !== id));
  };

  const handleSetWalmartItemId = (groceryId: string, itemId: string) => {
    setWalmartItemIds((prev) => ({ ...prev, [groceryId]: itemId }));
    showToast('Linked Walmart product');
  };

  const handleSetPreferredSku = (ingredientName: string, itemId: string, groceryId?: string) => {
    const key = normalizeIngredientSkuKey(ingredientName);
    if (key) {
      setPreferredSkus((prev) => ({ ...prev, [key]: itemId }));
    }
    if (groceryId) {
      setWalmartItemIds((prev) => {
        const next = { ...prev };
        delete next[groceryId];
        return next;
      });
    }
    showToast(`Saved preferred Walmart SKU for "${key || ingredientName}"`);
  };

  const handleRemovePreferredSku = (ingredientKey: string) => {
    setPreferredSkus((prev) => {
      const next = { ...prev };
      delete next[ingredientKey];
      return next;
    });
    showToast('Removed preferred SKU preference');
  };

  const handleImportWalmartHistory = (incoming: WalmartPurchaseItem[]) => {
    if (incoming.length === 0) return;
    setWalmartHistory((prev) => mergeSyncedPurchaseHistory(prev, incoming));
    setLastWalmartSyncAt(new Date().toISOString());
    showToast(`Saved ${incoming.length} Walmart item${incoming.length === 1 ? '' : 's'} from your orders`);
  };

  const handleReplaceWalmartHistory = (freshItems: WalmartPurchaseItem[]) => {
    setWalmartHistory(mergeSyncedPurchaseHistory([], freshItems));
    setLastWalmartSyncAt(new Date().toISOString());
    showToast(
      `Rebuilt order history with ${freshItems.length} Walmart item${freshItems.length === 1 ? '' : 's'}`,
    );
  };

  const handleResetWalmartCounts = () => {
    setWalmartHistory((prev) =>
      prev.map((item) => {
        const realOrders = (item.orderIds ?? []).filter((id) => /^\d{8,24}$/.test(id));
        return {
          ...item,
          purchaseCount: realOrders.length > 0 ? realOrders.length : 1,
        };
      }),
    );
    showToast('Reset purchase counts from verified orders');
  };

  const handleRemoveWalmartHistoryItem = (walmartItemId: string) => {
    setWalmartHistory((prev) => prev.filter((item) => item.walmartItemId !== walmartItemId));
  };

  const handleClearWalmartHistory = () => {
    setWalmartHistory([]);
    setWalmartOrderQueue((prev) => ({ ...prev, scannedOrderIds: [] }));
    showToast('Cleared saved Walmart order history');
  };

  const handleRecordScanOrders = (
    discovered: DiscoveredWalmartOrder[],
    scannedIds: string[],
  ) => {
    setWalmartOrderQueue((prev) => {
      let next = mergeDiscoveredOrders(prev, discovered);
      if (scannedIds.length > 0) {
        next = markOrdersScanned(next, scannedIds);
      }
      return next;
    });
  };

  const handleSkipOrder = (orderId: string) => {
    setWalmartOrderQueue((prev) => markOrderSkipped(prev, orderId));
  };

  const handleUnskipOrder = (orderId: string) => {
    setWalmartOrderQueue((prev) => unskipOrder(prev, orderId));
  };

  const handleResetOrderQueue = () => {
    setWalmartOrderQueue(EMPTY_ORDER_QUEUE);
    void clearStoredWalmartOrderProgress();
    showToast('Reset Walmart order queue');
  };

  const handleAddHistoryItemToList = (item: WalmartPurchaseItem) => {
    const extra: GroceryItem = {
      id: createId('extra'),
      name: item.productName,
      quantity: 1,
      unit: '',
      aisle: categorizeAisle(item.productName),
      checked: false,
      sources: ['Walmart orders'],
      custom: true,
      walmartItemId: item.walmartItemId,
    };
    setExtraItems((prev) => [...prev, extra]);
    showToast(`Added "${item.productName}" to your grocery list`);
  };

  const handleRefreshObserverStatus = async () => {
    const status = await getWalmartObserverStatus();
    setObserverStatus(status);
    const discovered = status.discoveredOrders ?? [];
    const scanned: string[] = [
      ...(status.scannedOrderIds ?? []),
      ...(status.completedOrderId ? [status.completedOrderId] : []),
    ];
    if (discovered.length > 0 || scanned.length > 0) {
      handleRecordScanOrders(discovered, scanned);
    }
  };

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-inner">
          <button
            type="button"
            className="brand"
            onClick={() => setView('recipes')}
            aria-label="Forager home"
          >
            <span className="brand-mark" aria-hidden="true">
              <Leaf size={14} />
            </span>
            forager
          </button>

          <nav className="nav-tabs" aria-label="Main navigation">
            <button
              type="button"
              className={`nav-tab ${view === 'recipes' ? 'active' : ''}`}
              onClick={() => setView('recipes')}
            >
              Recipes
            </button>
            <button
              type="button"
              className={`nav-tab ${view === 'week' ? 'active' : ''}`}
              onClick={() => setView('week')}
            >
              Week
              {plan.length > 0 && <span className="nav-count">{plan.length}</span>}
            </button>
            <button
              type="button"
              className={`nav-tab ${view === 'list' ? 'active' : ''}`}
              onClick={() => setView('list')}
            >
              List
              {remainingGroceryCount > 0 && (
                <span className="nav-count">{remainingGroceryCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`nav-tab ${view === 'orders' ? 'active' : ''}`}
              onClick={() => setView('orders')}
            >
              {observerStatus?.onWalmartOrdersPage && (
                <span
                  className="nav-live-dot"
                  title="Extension is actively reading Walmart orders"
                  aria-hidden="true"
                />
              )}
              Orders
              {walmartHistory.length > 0 && (
                <span className="nav-count">{walmartHistory.length}</span>
              )}
            </button>
          </nav>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            {firebaseEnabled &&
              (firebaseUser ? (
                <button
                  type="button"
                  className="avatar-btn"
                  title={`${firebaseUser.displayName || firebaseUser.email || 'Account'} · synced privately (click to sign out)`}
                  aria-label="Sign out"
                  onClick={() => void handleGoogleSignOut()}
                >
                  {firebaseUser.photoURL ? (
                    <img src={firebaseUser.photoURL} alt="" className="avatar-img" />
                  ) : (
                    <span>{(firebaseUser.displayName || firebaseUser.email || 'U')[0].toUpperCase()}</span>
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-surface btn-sm"
                  onClick={() => void handleGoogleSignIn()}
                >
                  <LogIn size={14} />
                  Sign in
                </button>
              ))}
            {isChromeExtension() && (
              <button
                type="button"
                className="icon-btn"
                aria-label="Open Forager in full tab"
                title="Open in full tab"
                onClick={() => void openExtensionFullTab()}
              >
                <Maximize2 size={15} />
              </button>
            )}
            <button
              type="button"
              className="btn btn-sage"
              onClick={() => setShowAddModal(true)}
            >
              <Plus size={15} />
              Add
            </button>
          </div>
        </div>
      </header>

      <main className="main-content">
        {/* Keep Recipes mounted with `hidden` so decoded photos stay cached and switch instantaneously */}
        <section aria-label="Recipe library" hidden={view !== 'recipes'}>
          <div className="view-header">
            <div>
              <h1 className="view-title">Your table</h1>
              <p className="view-subtitle">{recipes.length} recipes</p>
            </div>

            <div className="library-controls">
              <div className="search-wrap">
                <Search size={14} />
                <input
                  type="search"
                  className="search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search recipes…"
                  aria-label="Search recipes"
                />
              </div>
              <button
                type="button"
                className={`btn btn-sm ${sortByProtein ? 'btn-sage' : 'btn-ghost'}`}
                aria-pressed={sortByProtein}
                onClick={() => setSortByProtein((prev) => !prev)}
              >
                <ArrowUpDown size={13} />
                By protein
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowExportModal(true)}
              >
                <FileSpreadsheet size={13} />
                Export
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={handleSurpriseMe}
              >
                <Sparkles size={13} />
                Surprise me
              </button>
            </div>
          </div>

          {spotlightRecipe && (
            <div className="discovery-whisper">
              <div className="discovery-left">
                {spotlightRecipe.image && (
                  <img
                    src={spotlightRecipe.image}
                    alt={spotlightRecipe.title}
                    className="discovery-thumb"
                    decoding="sync"
                  />
                )}
                <div>
                  <p className="discovery-eyebrow">A quiet idea for this week</p>
                  <p className="discovery-title">{spotlightRecipe.title}</p>
                </div>
              </div>
              <div className="discovery-actions">
                <button
                  type="button"
                  className="btn btn-surface btn-sm"
                  onClick={() => setSelectedRecipeId(spotlightRecipe.id)}
                >
                  Open
                </button>
                <button
                  type="button"
                  className="btn btn-sage btn-sm"
                  onClick={() => {
                    handleQuickPlanRecipe(spotlightRecipe);
                    setSpotlightId(null);
                  }}
                >
                  Add to week
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Dismiss suggestion"
                  onClick={() => setSpotlightId(null)}
                >
                  <X size={15} />
                </button>
              </div>
            </div>
          )}

          {filteredRecipes.length === 0 ? (
            <div className="empty-state">
              <h2>Nothing matched &ldquo;{searchQuery}&rdquo;</h2>
              <p>Try another ingredient or add something new to your library.</p>
            </div>
          ) : sortByProtein ? (
            <div className="protein-groups">
              {proteinGroups.map((group) => (
                <div key={group.protein} className="protein-group">
                  <div className="protein-group-header">
                    <h2 className="protein-group-heading">{group.protein}</h2>
                    <span className="protein-group-count">{group.recipes.length}</span>
                  </div>
                  <div className="recipe-grid">
                    {group.recipes.map((recipe) => (
                      <article
                        key={recipe.id}
                        className="recipe-card"
                        onClick={() => setSelectedRecipeId(recipe.id)}
                      >
                        <div className="recipe-card-media">
                          {recipe.image ? (
                            <img src={recipe.image} alt={recipe.title} decoding="sync" />
                          ) : (
                            <div className="recipe-card-fallback" aria-hidden="true">
                              {recipe.title.slice(0, 1)}
                            </div>
                          )}
                        </div>

                        <div className="recipe-card-body">
                          <h3 className="recipe-card-title">{recipe.title}</h3>
                          <p className="recipe-card-meta">
                            {[
                              recipe.prepMinutes ? `${recipe.prepMinutes} min` : null,
                              `${recipe.servings} servings`,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        </div>

                        <button
                          type="button"
                          className="recipe-quick-plan"
                          aria-label={`Add ${recipe.title} to week`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleQuickPlanRecipe(recipe);
                          }}
                        >
                          <CalendarPlus size={14} />
                          <span>Plan</span>
                        </button>
                      </article>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="recipe-grid">
              {filteredRecipes.map((recipe) => (
                <article
                  key={recipe.id}
                  className="recipe-card"
                  onClick={() => setSelectedRecipeId(recipe.id)}
                >
                  <div className="recipe-card-media">
                    {recipe.image ? (
                      <img src={recipe.image} alt={recipe.title} decoding="sync" />
                    ) : (
                      <div className="recipe-card-fallback" aria-hidden="true">
                        {recipe.title.slice(0, 1)}
                      </div>
                    )}
                  </div>

                  <div className="recipe-card-body">
                    <h2 className="recipe-card-title">{recipe.title}</h2>
                    <p className="recipe-card-meta">
                      {[
                        recipe.prepMinutes ? `${recipe.prepMinutes} min` : null,
                        `${recipe.servings} servings`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>

                  <button
                    type="button"
                    className="recipe-quick-plan"
                    aria-label={`Add ${recipe.title} to week`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleQuickPlanRecipe(recipe);
                    }}
                  >
                    <CalendarPlus size={14} />
                    <span>Plan</span>
                  </button>
                </article>
              ))}
            </div>
          )}
        </section>

        {view === 'week' && (
          <WeekPlannerView
            recipes={recipes}
            plan={plan}
            onAddMeal={handleAddMeal}
            onUpdateMeal={handleUpdateMeal}
            onRemoveMeal={handleRemoveMeal}
            onMoveMeal={handleMoveMeal}
            onOpenRecipe={(recipe) => setSelectedRecipeId(recipe.id)}
            onGoToList={() => setView('list')}
          />
        )}

        {view === 'list' && (
          <GroceryListView
            items={groceryItems}
            proposedStaples={proposedStaples}
            selectedStapleIds={selectedStapleIds}
            fulfillment={walmartFulfillment}
            storeId={walmartStoreId}
            purchaseHistory={walmartHistory}
            preferredSkus={preferredSkus}
            firebaseEnabled={firebaseEnabled}
            firebaseUser={firebaseUser}
            onSignInWithGoogle={handleGoogleSignIn}
            onFulfillmentChange={setWalmartFulfillment}
            onStoreIdChange={setWalmartStoreId}
            onImportHistory={handleImportWalmartHistory}
            onRemoveHistoryItem={handleRemoveWalmartHistoryItem}
            onClearHistory={handleClearWalmartHistory}
            onToggleChecked={handleToggleGrocery}
            onAddExtraItem={handleAddExtraItem}
            onRemoveExtraItem={handleRemoveExtraItem}
            onSetWalmartItemId={handleSetWalmartItemId}
            onSetPreferredSku={handleSetPreferredSku}
            onRemovePreferredSku={handleRemovePreferredSku}
            onToggleStaple={(staple: ProposedStaple, nextSelected: boolean) => {
              setStapleSelectionOverrides((prev) => ({ ...prev, [staple.id]: nextSelected }));
              setStaplesLearning((prev) => recordStapleToggle(prev, staple, nextSelected));
            }}
            onMuteStaple={(staple: ProposedStaple) => {
              setStaplesLearning((prev) => muteStaple(prev, staple));
              setStapleSelectionOverrides((prev) => {
                const next = { ...prev };
                delete next[staple.id];
                return next;
              });
              showToast(`Removed "${staple.name}" from weekly staples`);
            }}
            onAddCustomStaple={(name: string, walmartItemId?: string) => {
              const res = addCustomStaple(staplesLearning, name, { walmartItemId });
              setStaplesLearning(res.learning);
              setStapleSelectionOverrides((prev) => ({ ...prev, [res.stapleId]: true }));
              showToast(`Added "${name}" to your weekly staples`);
            }}
            onResetStapleSelection={(mode: 'due' | 'none') => {
              if (mode === 'due') {
                setStapleSelectionOverrides({});
              } else {
                const allFalse: Record<string, boolean> = {};
                for (const s of proposedStaples) allFalse[s.id] = false;
                setStapleSelectionOverrides(allFalse);
              }
            }}
            onConfirmWeeklyOrder={() => {
              setStaplesLearning((prev) =>
                recordConfirmedOrderStaples(prev, proposedStaples, selectedStapleIds),
              );
            }}
            onOpenOrders={() => setView('orders')}
            onGoToWeek={() => setView('week')}
          />
        )}

        {view === 'orders' && (
          <WalmartOrdersView
            purchaseHistory={walmartHistory}
            preferredSkus={preferredSkus}
            observerStatus={observerStatus}
            orderQueue={effectiveOrderQueue}
            lastSyncedAt={lastWalmartSyncAt}
            firebaseEnabled={firebaseEnabled}
            firebaseUser={firebaseUser}
            onSignInWithGoogle={handleGoogleSignIn}
            onImportHistory={handleImportWalmartHistory}
            onReplaceHistory={handleReplaceWalmartHistory}
            onResetCounts={handleResetWalmartCounts}
            onRemoveHistoryItem={handleRemoveWalmartHistoryItem}
            onClearHistory={handleClearWalmartHistory}
            onSetPreferredSku={(ingredientName, itemId) =>
              handleSetPreferredSku(ingredientName, itemId)
            }
            onRemovePreferredSku={handleRemovePreferredSku}
            onAddItemToList={handleAddHistoryItemToList}
            onRefreshObserverStatus={handleRefreshObserverStatus}
            onRecordScanOrders={handleRecordScanOrders}
            onSkipOrder={handleSkipOrder}
            onUnskipOrder={handleUnskipOrder}
            onResetOrderQueue={handleResetOrderQueue}
          />
        )}
      </main>

      {selectedRecipe && (
        <RecipeDetailModal
          recipe={selectedRecipe}
          onClose={() => setSelectedRecipeId(null)}
          onUpdate={handleUpdateRecipe}
          onDelete={handleDeleteRecipe}
          onAddToWeek={(rec) => {
            handleQuickPlanRecipe(rec);
            setSelectedRecipeId(null);
          }}
        />
      )}

      {showAddModal && (
        <AddRecipeModal
          firebaseEnabled={firebaseEnabled}
          firebaseUser={firebaseUser}
          onSignInWithGoogle={handleGoogleSignIn}
          onClose={() => setShowAddModal(false)}
          onAddRecipes={handleAddRecipes}
        />
      )}

      {showExportModal && (
        <ExportRecipesModal
          recipes={recipes}
          firebaseEnabled={firebaseEnabled}
          onClose={() => setShowExportModal(false)}
          onExported={(res) => showToast(`Exported ${res.count} recipes to Google Sheets`)}
        />
      )}

      {toast && (
        <div className="quiet-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
