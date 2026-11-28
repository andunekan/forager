import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddRecipeModal } from '../components/AddRecipeModal';
import { ExportRecipesModal } from '../components/ExportRecipesModal';
import * as googleSheets from '../domain/googleSheets';
import { parseIngredient } from '../domain/ingredientParser';
import * as firebaseClient from '../firebase/firebaseClient';
import type { Recipe } from '../types/recipe';

const TEST_RECIPE: Recipe = {
  id: 'rec_sheet_1',
  title: 'Sheet Imported Risotto',
  servings: 4,
  prepMinutes: 30,
  ingredients: [parseIngredient('1 1/2 cups arborio rice')],
  steps: ['Simmer broth and fold into rice.'],
  notes: 'Creamy and bright.',
  sourceType: 'spreadsheet',
  createdAt: '2026-11-28T00:00:00Z',
  updatedAt: '2026-11-28T00:00:00Z',
};

describe('Google Sheets Drive import & export UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('browses Google Drive spreadsheets and imports recipes from a selected Google Sheet', async () => {
    vi.spyOn(firebaseClient, 'requestGoogleSheetsAccessToken').mockResolvedValue('tok-drive-1');
    vi.spyOn(googleSheets, 'listDriveSpreadsheets').mockResolvedValue([
      {
        id: 'sheet_drive_77',
        name: 'Summer Meal Ideas',
        modifiedTime: '2026-11-27T12:00:00Z',
      },
    ]);
    const importSpy = vi.spyOn(googleSheets, 'importRecipesFromGoogleSheet').mockResolvedValue({
      spreadsheetId: 'sheet_drive_77',
      title: 'Summer Meal Ideas',
      sheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_drive_77/edit',
      recipes: [TEST_RECIPE],
    });

    const onAddRecipes = vi.fn();
    const user = userEvent.setup();
    render(<AddRecipeModal firebaseEnabled onClose={vi.fn()} onAddRecipes={onAddRecipes} />);

    await user.click(screen.getByRole('tab', { name: /spreadsheet/i }));
    await user.click(screen.getByRole('button', { name: /browse google drive/i }));

    const sheetRow = await screen.findByRole('button', { name: /summer meal ideas/i });
    await user.click(sheetRow);

    await waitFor(() => {
      expect(importSpy).toHaveBeenCalledWith('sheet_drive_77', 'tok-drive-1');
    });

    expect(await screen.findByText('Sheet Imported Risotto')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /import 1 recipe/i }));
    expect(onAddRecipes).toHaveBeenCalledWith([TEST_RECIPE], true);
  });

  it('exports recipes to a Google Sheet in Google Drive and displays a link to open it', async () => {
    vi.spyOn(firebaseClient, 'requestGoogleSheetsAccessToken').mockResolvedValue('tok-export-1');
    const exportSpy = vi.spyOn(googleSheets, 'exportRecipesToGoogleSheet').mockResolvedValue({
      spreadsheetId: 'created_sheet_88',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created_sheet_88/edit',
      title: 'Sunday Supper Archive',
      count: 1,
    });

    const onExported = vi.fn();
    const user = userEvent.setup();
    render(
      <ExportRecipesModal
        recipes={[TEST_RECIPE]}
        firebaseEnabled
        onClose={vi.fn()}
        onExported={onExported}
      />,
    );

    const titleInput = screen.getByLabelText(/google sheet title/i);
    await user.clear(titleInput);
    await user.type(titleInput, 'Sunday Supper Archive');
    await user.click(screen.getByRole('button', { name: /save to google sheets/i }));

    await waitFor(() => {
      expect(exportSpy).toHaveBeenCalledWith([TEST_RECIPE], 'tok-export-1', 'Sunday Supper Archive');
    });

    const openLink = await screen.findByRole('link', { name: /open in google sheets/i });
    expect(openLink).toHaveAttribute(
      'href',
      'https://docs.google.com/spreadsheets/d/created_sheet_88/edit',
    );
    expect(onExported).toHaveBeenCalledTimes(1);
  });

  it('automatically retrieves full recipe details when uploading a spreadsheet containing recipe links', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        url: 'https://example.com/honey-carrots',
        html: `<html><head><script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'Recipe',
          name: 'Roasted Honey Carrots & Chickpeas',
          recipeYield: '4 servings',
          totalTime: 'PT35M',
          recipeIngredient: ['1 lb carrots', '1 can chickpeas'],
          recipeInstructions: [
            { '@type': 'HowToStep', text: 'Toss carrots and chickpeas with honey and olive oil.' },
            { '@type': 'HowToStep', text: 'Roast at 425F for 25 min.' },
          ],
        })}</script></head><body></body></html>`,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const onAddRecipes = vi.fn();
    const user = userEvent.setup();
    render(<AddRecipeModal firebaseEnabled onClose={vi.fn()} onAddRecipes={onAddRecipes} />);

    await user.click(screen.getByRole('tab', { name: /spreadsheet/i }));

    const csvWithLink =
      'Recipe,Link,Notes\n' +
      '"Honey Carrots",https://example.com/honey-carrots,"Great holiday side"';
    const file = new File([csvWithLink], 'links.csv', { type: 'text/csv' });
    await user.upload(screen.getByLabelText(/upload spreadsheet/i), file);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    expect(await screen.findByText('Roasted Honey Carrots & Chickpeas')).toBeInTheDocument();
    expect(screen.getByText(/retrieved · 2 ingredients/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /import 1 recipe/i }));
    expect(onAddRecipes).toHaveBeenCalledTimes(1);
    const imported = onAddRecipes.mock.calls[0][0] as Recipe[];
    expect(imported[0].ingredients).toHaveLength(2);
    expect(imported[0].notes).toBe('Great holiday side');
  });
});
