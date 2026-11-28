import type { Recipe } from '../types/recipe';
import { rowsToRecipes } from './importers';
import { formatIngredient } from './ingredientParser';
import { classifyRecipeProtein } from './proteinClassifier';

export interface DriveSheetSummary {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
}

export interface ImportedGoogleSheetResult {
  spreadsheetId: string;
  title: string;
  sheetUrl: string;
  recipes: Recipe[];
}

export interface ExportedGoogleSheetResult {
  spreadsheetId: string;
  spreadsheetUrl: string;
  title: string;
  count: number;
}

export const GOOGLE_SHEET_HEADERS = [
  'Title',
  'Servings',
  'Prep Minutes',
  'Protein',
  'Ingredients',
  'Instructions',
  'Notes',
  'Source URL',
] as const;

export function extractGoogleSheetId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Standard Google Sheets URL: https://docs.google.com/spreadsheets/d/<ID>/...
  const sheetsMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{10,})/);
  if (sheetsMatch) return sheetsMatch[1];

  // Google Drive file URL: https://drive.google.com/file/d/<ID>/...
  const driveMatch = trimmed.match(/\/file\/d\/([a-zA-Z0-9-_]{10,})/);
  if (driveMatch) return driveMatch[1];

  // Query param ?id=<ID>
  const queryMatch = trimmed.match(/[?&]id=([a-zA-Z0-9-_]{10,})/);
  if (queryMatch) return queryMatch[1];

  // Raw spreadsheet ID
  if (/^[a-zA-Z0-9-_]{15,}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

export function recipesToSheetRows(recipes: Recipe[]): string[][] {
  const rows: string[][] = [[...GOOGLE_SHEET_HEADERS]];
  for (const recipe of recipes) {
    rows.push([
      recipe.title,
      String(recipe.servings || 4),
      recipe.prepMinutes ? String(recipe.prepMinutes) : '',
      classifyRecipeProtein(recipe),
      recipe.ingredients.map((i) => formatIngredient(i)).join('\n'),
      recipe.steps.join('\n'),
      recipe.notes || '',
      recipe.sourceUrl || '',
    ]);
  }
  return rows;
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function recipesToCsv(recipes: Recipe[]): string {
  return recipesToSheetRows(recipes)
    .map((row) => row.map(escapeCsvCell).join(','))
    .join('\n');
}

export class GoogleApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
  }
}

async function parseGoogleError(resp: Response, apiLabel: 'Google Sheets' | 'Google Drive'): Promise<never> {
  let detail = '';
  try {
    const body = (await resp.json()) as { error?: { message?: string } };
    detail = body.error?.message ?? '';
  } catch {
    // ignore JSON parse errors
  }

  if (resp.status === 401) {
    throw new GoogleApiError(
      'Your Google Drive session expired — click again to reconnect.',
      401,
    );
  }
  if (resp.status === 403 && /has not been used in project|disabled|accessNotConfigured/i.test(detail)) {
    throw new GoogleApiError(
      `${apiLabel} API is not enabled yet in Google Cloud Console for this project. Enable it once and try again.`,
      403,
    );
  }
  if (resp.status === 403) {
    throw new GoogleApiError(
      `Permission denied for ${apiLabel}. Make sure you granted Sheets/Drive access and can view this file.`,
      403,
    );
  }
  if (resp.status === 404) {
    throw new GoogleApiError(
      'Could not find that Google Sheet — check the link and make sure your Google account has access.',
      404,
    );
  }
  throw new GoogleApiError(
    detail || `${apiLabel} request failed (${resp.status}).`,
    resp.status,
  );
}

export async function listDriveSpreadsheets(
  accessToken: string,
  searchTerm?: string,
): Promise<DriveSheetSummary[]> {
  const safeSearch = searchTerm?.trim().replace(/'/g, "\\'");
  const qParts = [
    "mimeType='application/vnd.google-apps.spreadsheet'",
    'trashed=false',
  ];
  if (safeSearch) {
    qParts.push(`name contains '${safeSearch}'`);
  }

  const params = new URLSearchParams({
    q: qParts.join(' and '),
    orderBy: 'modifiedTime desc',
    pageSize: '20',
    fields: 'files(id,name,modifiedTime,webViewLink)',
  });

  const resp = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!resp.ok) {
    return parseGoogleError(resp, 'Google Drive');
  }

  const data = (await resp.json()) as { files?: DriveSheetSummary[] };
  return data.files ?? [];
}

interface GoogleSheetCellData {
  formattedValue?: string;
  hyperlink?: string;
  textFormatRuns?: Array<{ format?: { link?: { uri?: string } } }>;
}

interface GoogleSheetGridResponse {
  properties?: { title?: string };
  spreadsheetUrl?: string;
  sheets?: Array<{
    properties?: { title?: string };
    data?: Array<{
      rowData?: Array<{
        values?: GoogleSheetCellData[];
      }>;
    }>;
  }>;
}

export async function importRecipesFromGoogleSheet(
  spreadsheetIdOrUrl: string,
  accessToken: string,
): Promise<ImportedGoogleSheetResult> {
  const spreadsheetId = extractGoogleSheetId(spreadsheetIdOrUrl);
  if (!spreadsheetId) {
    throw new Error('Paste a valid Google Sheets link (docs.google.com/spreadsheets/d/…).');
  }

  const authHeaders = { Authorization: `Bearer ${accessToken}` };
  const fields =
    'properties.title,spreadsheetUrl,sheets(properties.title,data.rowData.values(formattedValue,hyperlink,textFormatRuns.format.link.uri))';

  // Fetch spreadsheet metadata, cell values, AND rich cell hyperlinks in one call
  const gridResp = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?includeGridData=true&fields=${encodeURIComponent(fields)}`,
    { headers: authHeaders },
  );
  if (!gridResp.ok) {
    return parseGoogleError(gridResp, 'Google Sheets');
  }

  const grid = (await gridResp.json()) as GoogleSheetGridResponse;
  const sheetTitle = grid.properties?.title || 'Google Sheet';
  const rowData = grid.sheets?.[0]?.data?.[0]?.rowData ?? [];

  const rows: string[][] = [];
  const rowLinks: Array<string | undefined> = [];

  for (const row of rowData) {
    const cells = row.values ?? [];
    const values: string[] = [];
    let foundLink: string | undefined;

    for (const cell of cells) {
      const text = String(cell.formattedValue ?? '').trim();
      values.push(text);

      if (!foundLink) {
        if (cell.hyperlink) {
          foundLink = cell.hyperlink.trim();
        } else if (cell.textFormatRuns) {
          for (const run of cell.textFormatRuns) {
            const uri = run.format?.link?.uri?.trim();
            if (uri) {
              foundLink = uri;
              break;
            }
          }
        }
      }
    }

    if (values.some((v) => v.length > 0) || foundLink) {
      rows.push(values);
      rowLinks.push(foundLink);
    }
  }

  const recipes = rowsToRecipes(rows, rowLinks);
  return {
    spreadsheetId,
    title: sheetTitle,
    sheetUrl:
      grid.spreadsheetUrl ||
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    recipes,
  };
}

export async function exportRecipesToGoogleSheet(
  recipes: Recipe[],
  accessToken: string,
  sheetTitle?: string,
): Promise<ExportedGoogleSheetResult> {
  if (recipes.length === 0) {
    throw new Error('Add at least one recipe before exporting.');
  }

  const title =
    sheetTitle?.trim() ||
    `Forager Recipes — ${new Date().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })}`;

  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  // 1. Create a new spreadsheet in the user's Google Drive
  const createResp = await fetch('https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      properties: { title },
      sheets: [
        {
          properties: {
            title: 'Recipes',
            gridProperties: {
              frozenRowCount: 1,
            },
          },
        },
      ],
    }),
  });

  if (!createResp.ok) {
    return parseGoogleError(createResp, 'Google Sheets');
  }

  const created = (await createResp.json()) as {
    spreadsheetId: string;
    spreadsheetUrl?: string;
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
  };

  const spreadsheetId = created.spreadsheetId;
  const tabName = created.sheets?.[0]?.properties?.title || 'Recipes';
  const sheetId = created.sheets?.[0]?.properties?.sheetId ?? 0;

  // 2. Write recipe rows
  const values = recipesToSheetRows(recipes);
  const range = `'${tabName.replace(/'/g, "''")}'!A1`;
  const writeResp = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`,
    {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ values }),
    },
  );

  if (!writeResp.ok) {
    return parseGoogleError(writeResp, 'Google Sheets');
  }

  // 3. Apply clean pastel header styling & text wrap (best-effort)
  try {
    await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          requests: [
            {
              repeatCell: {
                range: {
                  sheetId,
                  startRowIndex: 0,
                  endRowIndex: 1,
                  startColumnIndex: 0,
                  endColumnIndex: GOOGLE_SHEET_HEADERS.length,
                },
                cell: {
                  userEnteredFormat: {
                    backgroundColor: { red: 0.902, green: 0.941, blue: 0.89 },
                    textFormat: { bold: true },
                  },
                },
                fields: 'userEnteredFormat(backgroundColor,textFormat.bold)',
              },
            },
            {
              repeatCell: {
                range: {
                  sheetId,
                  startRowIndex: 1,
                  endRowIndex: values.length,
                  startColumnIndex: 0,
                  endColumnIndex: GOOGLE_SHEET_HEADERS.length,
                },
                cell: {
                  userEnteredFormat: {
                    wrapStrategy: 'WRAP',
                    verticalAlignment: 'TOP',
                  },
                },
                fields: 'userEnteredFormat(wrapStrategy,verticalAlignment)',
              },
            },
          ],
        }),
      },
    );
  } catch {
    // Non-fatal: data is already written cleanly
  }

  return {
    spreadsheetId,
    spreadsheetUrl:
      created.spreadsheetUrl ||
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    title,
    count: recipes.length,
  };
}
