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
});
