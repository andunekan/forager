import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Recipe } from '../../types/recipe';
import { parseIngredient } from '../ingredientParser';
import {
  enrichSpreadsheetRecipesFromLinks,
  fetchRecipeFromUrl,
} from '../recipeFetcher';

const SAMPLE_RECIPE_HTML = `
  <html>
    <head>
      <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@type": "Recipe",
          "name": "One-Pan Lemon Garlic Chicken",
          "recipeYield": "4 servings",
          "totalTime": "PT30M",
          "image": "https://example.com/chicken.jpg",
          "recipeIngredient": [
            "1 1/2 lbs chicken thighs",
            "4 cloves garlic, minced",
            "1 lemon, juiced"
          ],
          "recipeInstructions": [
            { "@type": "HowToStep", "text": "Sear chicken thighs until golden." },
            { "@type": "HowToStep", "text": "Add garlic and lemon juice and simmer." }
          ]
        }
      </script>
    </head>
    <body></body>
  </html>
`;

describe('recipeFetcher', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ignores SPA HTML fallback on /api/fetch-recipe and falls back to CORS HTML proxy to parse JSON-LD', async () => {
    const fetchMock = vi
      .fn()
      // 1. /api/fetch-recipe returns Firebase Hosting SPA index.html (200 text/html)
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        text: async () => '<!doctype html><html><title>Forager</title></html>',
      })
      // 2. First CORS proxy returns actual recipe page HTML
      .mockResolvedValueOnce({
        ok: true,
        text: async () => SAMPLE_RECIPE_HTML,
      });
    vi.stubGlobal('fetch', fetchMock);

    const recipe = await fetchRecipeFromUrl('https://example.com/lemon-garlic-chicken');
    expect(recipe).not.toBeNull();
    expect(recipe?.title).toBe('One-Pan Lemon Garlic Chicken');
    expect(recipe?.ingredients).toHaveLength(3);
    expect(recipe?.steps).toHaveLength(2);
    expect(recipe?.image).toBe('https://example.com/chicken.jpg');
    expect(recipe?.prepMinutes).toBe(30);
  });

  it('hydrates link-only spreadsheet rows while preserving custom notes and skipping rows that already have ingredients', async () => {
    const existingWithIngredients: Recipe = {
      id: 'rec_complete',
      title: 'Already Complete Pasta',
      servings: 4,
      ingredients: [parseIngredient('1 lb pasta')],
      steps: ['Boil pasta.'],
      notes: 'Family classic',
      sourceUrl: 'https://example.com/should-not-refetch',
      sourceType: 'spreadsheet',
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
    };

    const linkOnlyRow: Recipe = {
      id: 'rec_link_only',
      title: 'Lemon Garlic Chicken',
      servings: 4,
      ingredients: [],
      steps: ['Prepare ingredients and cook to taste.'],
      notes: 'Use boneless thighs',
      sourceUrl: 'https://example.com/lemon-garlic-chicken',
      sourceType: 'spreadsheet',
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
    };

    const unreachableRow: Recipe = {
      id: 'rec_broken',
      title: 'Paywalled Recipe',
      servings: 4,
      ingredients: [],
      steps: ['Prepare ingredients and cook to taste.'],
      notes: 'Try later',
      sourceUrl: 'https://example.com/blocked',
      sourceType: 'spreadsheet',
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
    };

    const customFetcher = vi.fn(async (url: string): Promise<Recipe | null> => {
      if (url.includes('lemon-garlic-chicken')) {
        return {
          id: 'fetched_1',
          title: 'One-Pan Lemon Garlic Chicken',
          image: 'https://example.com/chicken.jpg',
          servings: 6,
          prepMinutes: 30,
          ingredients: [parseIngredient('2 lbs chicken thighs'), parseIngredient('1 lemon')],
          steps: ['Sear chicken.', 'Simmer with lemon.'],
          notes: '',
          sourceUrl: url,
          sourceType: 'url',
          createdAt: '2026-11-28T00:00:00Z',
          updatedAt: '2026-11-28T00:00:00Z',
        };
      }
      return null;
    });

    const progressEvents: Array<{ done: number; total: number }> = [];
    const results = await enrichSpreadsheetRecipesFromLinks(
      [existingWithIngredients, linkOnlyRow, unreachableRow],
      {
        fetcher: customFetcher,
        onProgress: (info) => progressEvents.push({ done: info.completed, total: info.total }),
      },
    );

    // Only the 2 rows missing ingredients should be fetched
    expect(customFetcher).toHaveBeenCalledTimes(2);
    expect(progressEvents[progressEvents.length - 1]).toEqual({ done: 2, total: 2 });

    expect(results[0].status).toBe('complete');
    expect(results[0].recipe.title).toBe('Already Complete Pasta');

    expect(results[1].status).toBe('fetched');
    expect(results[1].recipe.title).toBe('One-Pan Lemon Garlic Chicken');
    expect(results[1].recipe.ingredients).toHaveLength(2);
    expect(results[1].recipe.image).toBe('https://example.com/chicken.jpg');
    expect(results[1].recipe.notes).toBe('Use boneless thighs');
    expect(results[1].recipe.sourceUrl).toBe('https://example.com/lemon-garlic-chicken');

    expect(results[2].status).toBe('failed');
    expect(results[2].recipe.title).toBe('Paywalled Recipe');
    expect(results[2].recipe.sourceUrl).toBe('https://example.com/blocked');
  });

  it('parses Pinch of Yum style Markdown from defuddle.md cleanly (ignoring blog overview & iframes)', async () => {
    const pinchOfYumMd = `---
title: "Quick Homemade Ramen"
source: "https://pinchofyum.com/quick-homemade-ramen"
---

## Ingredients You'll Need For This Recipe

- Ramen noodles
- Garlic and ginger
- Broth

[![Image of Ceramic Soup Spoons](https://m.media-amazon.com/images/I/314z9PcHm3L._SL500_.jpg)](https://www.amazon.com/dp/123)

![Close-up of Quick Homemade Ramen](https://pinchofyum.com/tachyon/Homemade-Ramen-4-3.jpg?resize=1200%2C1800&zoom=1)

## Quick Homemade Ramen

- Total Time: 25 minutes
- Yield: makes 6 heaping 1-cup servings 1x

---

- [ ] 1 tablespoon **sesame oil**
- [ ] 3 teaspoons grated **ginger**
- [ ] 4 cups **broth** *(I used chicken, but vegetable would also work)*
- [ ] 2 packages **instant ramen** *(noodles only!)*
- [ ] 1/2 cup chopped **scallions or chives**

---

### Instructions

1. Heat the sesame oil in a large skillet over medium low heat.
\t<iframe title="Step 1" src="https://player.vimeo.com/video/522884678"></iframe>
2. Add the broth and simmer for 10 minutes.

### Notes

To make **crunchy golden panko crumbs**, toast panko in oil until golden brown.

% Daily Value
- Total Fat 7.7g
`;

    const fetchMock = vi
      .fn()
      // 1. /api/fetch-recipe returns Firebase SPA index.html
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<!doctype html><html><title>Forager</title></html>',
      })
      // 2. defuddle.md returns clean Markdown
      .mockResolvedValueOnce({
        ok: true,
        text: async () => pinchOfYumMd,
      });
    vi.stubGlobal('fetch', fetchMock);

    const recipe = await fetchRecipeFromUrl('https://pinchofyum.com/quick-homemade-ramen');
    expect(recipe).not.toBeNull();
    expect(recipe?.title).toBe('Quick Homemade Ramen');
    expect(recipe?.servings).toBe(6);
    expect(recipe?.prepMinutes).toBe(25);
    expect(recipe?.image).toBe(
      'https://pinchofyum.com/tachyon/Homemade-Ramen-4-3.jpg?resize=1200%2C1800&zoom=1',
    );
    expect(recipe?.ingredients).toHaveLength(5);
    expect(recipe?.ingredients[2].name).toBe(
      'broth (I used chicken, but vegetable would also work)',
    );
    expect(recipe?.steps).toEqual([
      'Heat the sesame oil in a large skillet over medium low heat.',
      'Add the broth and simmer for 10 minutes.',
    ]);
    expect(recipe?.notes).toContain('crunchy golden panko crumbs');
  });

  it('fetches full recipe HTML directly without proxies when running inside the Chrome extension', async () => {
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'forager-ext-test' },
      tabs: { query: vi.fn(), create: vi.fn() },
      scripting: { executeScript: vi.fn() },
    };

    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      url: 'https://pinchofyum.com/quick-homemade-ramen',
      text: async () => SAMPLE_RECIPE_HTML,
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const recipe = await fetchRecipeFromUrl('https://pinchofyum.com/quick-homemade-ramen');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://pinchofyum.com/quick-homemade-ramen',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(recipe?.title).toBe('One-Pan Lemon Garlic Chicken');
      expect(recipe?.ingredients).toHaveLength(3);
    } finally {
      delete (globalThis as Record<string, unknown>).chrome;
    }
  });

  it('handles mixed "and" fractions and leading adjective commas cleanly in parseIngredient', () => {
    const flour = parseIngredient('2 and 1/4 cups all-purpose flour');
    expect(flour.quantity).toBeCloseTo(2.25);
    expect(flour.unit).toBe('cup');
    expect(flour.name).toBe('all-purpose flour');

    const chicken = parseIngredient('2 boneless, skinless chicken breasts');
    expect(chicken.quantity).toBe(2);
    expect(chicken.name).toBe('boneless, skinless chicken breasts');
    expect(chicken.preparation).toBeUndefined();
  });
});
