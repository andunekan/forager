import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Recipe } from '../../types/recipe';
import {
  exportRecipesToGoogleSheet,
  extractGoogleSheetId,
  importRecipesFromGoogleSheet,
  listDriveSpreadsheets,
  recipesToSheetRows,
} from '../googleSheets';
import { rowsToRecipes } from '../importers';
import { parseIngredient } from '../ingredientParser';

const SAMPLE_RECIPES: Recipe[] = [
  {
    id: 'r1',
    title: 'Miso Glazed Salmon',
    servings: 2,
    prepMinutes: 25,
    ingredients: [parseIngredient('2 fillets salmon'), parseIngredient('2 tbsp white miso')],
    steps: ['Brush salmon with miso glaze.', 'Bake at 400F for 13 minutes.'],
    notes: 'Serve with steamed rice.',
    sourceUrl: 'https://example.com/miso-salmon',
    sourceType: 'url',
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  },
  {
    id: 'r2',
    title: 'Golden Chickpea Curry',
    servings: 4,
    prepMinutes: 30,
    ingredients: [parseIngredient('2 cans chickpeas'), parseIngredient('1 can coconut milk')],
    steps: ['Bloom spices in oil.', 'Simmer chickpeas in coconut milk.'],
    notes: '',
    sourceType: 'manual',
    createdAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
  },
];

describe('googleSheets', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts spreadsheet IDs from Google Sheets URLs, Drive links, and raw IDs', () => {
    expect(
      extractGoogleSheetId(
        'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0',
      ),
    ).toBe('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');

    expect(
      extractGoogleSheetId(
        'https://drive.google.com/file/d/1AbC_dEf-1234567890_xyz/view?usp=sharing',
      ),
    ).toBe('1AbC_dEf-1234567890_xyz');

    expect(extractGoogleSheetId('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms')).toBe(
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
    );

    expect(extractGoogleSheetId('not a sheet link')).toBeNull();
  });

  it('serializes recipes to Google Sheet rows that round-trip cleanly through rowsToRecipes', () => {
    const rows = recipesToSheetRows(SAMPLE_RECIPES);
    expect(rows[0]).toEqual([
      'Title',
      'Servings',
      'Prep Minutes',
      'Protein',
      'Ingredients',
      'Instructions',
      'Notes',
      'Source URL',
    ]);
    expect(rows[1][0]).toBe('Miso Glazed Salmon');
    expect(rows[1][3]).toBe('Seafood');
    expect(rows[2][3]).toBe('Plant-based');

    const roundTripped = rowsToRecipes(rows);
    expect(roundTripped).toHaveLength(2);
    expect(roundTripped[0].title).toBe('Miso Glazed Salmon');
    expect(roundTripped[0].servings).toBe(2);
    expect(roundTripped[0].prepMinutes).toBe(25);
    expect(roundTripped[0].ingredients).toHaveLength(2);
    expect(roundTripped[0].steps).toEqual([
      'Brush salmon with miso glaze.',
      'Bake at 400F for 13 minutes.',
    ]);
    expect(roundTripped[0].sourceUrl).toBe('https://example.com/miso-salmon');
  });

  it('lists Google Sheets files from Google Drive with Bearer auth', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        files: [
          {
            id: 'sheet_123',
            name: 'Family Favorites',
            modifiedTime: '2026-11-27T18:00:00.000Z',
            webViewLink: 'https://docs.google.com/spreadsheets/d/sheet_123/edit',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const files = await listDriveSpreadsheets('oauth-token-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('googleapis.com/drive/v3/files');
    expect(url).toContain('spreadsheet');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer oauth-token-1');
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('Family Favorites');
  });

  it('imports recipes from a Google Sheet including rich cell hyperlinks', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        properties: { title: 'Weeknight Dinners' },
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/1SheetAbcDefGhiJkl12345/edit',
        sheets: [
          {
            properties: { title: 'Recipes' },
            data: [
              {
                rowData: [
                  {
                    values: [
                      { formattedValue: 'Title' },
                      { formattedValue: 'Servings' },
                      { formattedValue: 'Prep Minutes' },
                      { formattedValue: 'Ingredients' },
                      { formattedValue: 'Instructions' },
                      { formattedValue: 'Notes' },
                    ],
                  },
                  {
                    values: [
                      { formattedValue: 'Crispy Gnocchi with Sage' },
                      { formattedValue: '4' },
                      { formattedValue: '20' },
                      { formattedValue: '1 lb potato gnocchi\n3 tbsp butter\n10 sage leaves' },
                      { formattedValue: 'Brown butter with sage.\nPan-fry gnocchi until golden.' },
                      { formattedValue: 'Top with lemon zest.' },
                    ],
                  },
                  {
                    values: [
                      {
                        formattedValue: 'Honey Garlic Chicken',
                        hyperlink: 'https://example.com/honey-garlic-chicken',
                      },
                      { formattedValue: '' },
                      { formattedValue: '' },
                      { formattedValue: '' },
                      { formattedValue: '' },
                      { formattedValue: 'Make double sauce' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await importRecipesFromGoogleSheet(
      'https://docs.google.com/spreadsheets/d/1SheetAbcDefGhiJkl12345/edit#gid=0',
      'oauth-token-2',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.title).toBe('Weeknight Dinners');
    expect(result.recipes).toHaveLength(2);
    expect(result.recipes[0].title).toBe('Crispy Gnocchi with Sage');
    expect(result.recipes[0].ingredients).toHaveLength(3);
    expect(result.recipes[0].steps).toHaveLength(2);
    expect(result.recipes[1].title).toBe('Honey Garlic Chicken');
    expect(result.recipes[1].sourceUrl).toBe('https://example.com/honey-garlic-chicken');
    expect(result.recipes[1].notes).toBe('Make double sauce');
  });

  it('exports recipes by creating a formatted Google Sheet in the user Drive', async () => {
    const fetchMock = vi
      .fn()
      // 1. Create spreadsheet
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          spreadsheetId: 'new_sheet_99',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/new_sheet_99/edit',
          sheets: [{ properties: { sheetId: 0, title: 'Recipes' } }],
        }),
      })
      // 2. Write values
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ updatedRows: 3 }),
      })
      // 3. Apply header formatting
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({}),
      });
    vi.stubGlobal('fetch', fetchMock);

    const exported = await exportRecipesToGoogleSheet(
      SAMPLE_RECIPES,
      'oauth-token-3',
      'My Forager Cookbook',
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(exported.spreadsheetId).toBe('new_sheet_99');
    expect(exported.spreadsheetUrl).toBe(
      'https://docs.google.com/spreadsheets/d/new_sheet_99/edit',
    );
    expect(exported.title).toBe('My Forager Cookbook');
    expect(exported.count).toBe(2);

    const writeBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
      values: string[][];
    };
    expect(writeBody.values).toHaveLength(3); // 1 header + 2 recipes
    expect(writeBody.values[1][0]).toBe('Miso Glazed Salmon');
  });
});
