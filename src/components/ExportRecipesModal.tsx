import { useState } from 'react';
import { CheckCircle2, Download, ExternalLink, FileSpreadsheet, X } from 'lucide-react';
import {
  exportRecipesToGoogleSheet,
  GoogleApiError,
  recipesToCsv,
  type ExportedGoogleSheetResult,
} from '../domain/googleSheets';
import {
  clearGoogleSheetsAccessToken,
  requestGoogleSheetsAccessToken,
} from '../firebase/firebaseClient';
import type { Recipe } from '../types/recipe';

interface ExportRecipesModalProps {
  recipes: Recipe[];
  firebaseEnabled: boolean;
  onClose: () => void;
  onExported?: (result: ExportedGoogleSheetResult) => void;
}

function defaultSheetTitle(): string {
  const dateLabel = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  return `Forager Recipes — ${dateLabel}`;
}

export function ExportRecipesModal({
  recipes,
  firebaseEnabled,
  onClose,
  onExported,
}: ExportRecipesModalProps) {
  const [sheetTitle, setSheetTitle] = useState(defaultSheetTitle);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState<ExportedGoogleSheetResult | null>(null);

  const handleExportGoogleSheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (recipes.length === 0) return;

    setBusy(true);
    setError(null);
    try {
      const token = await requestGoogleSheetsAccessToken();
      const result = await exportRecipesToGoogleSheet(recipes, token, sheetTitle);
      setExported(result);
      onExported?.(result);
    } catch (err) {
      if (err instanceof GoogleApiError && err.status === 401) {
        clearGoogleSheetsAccessToken();
      }
      setError(
        err instanceof Error ? err.message : 'Could not export recipes to Google Sheets.',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadCsv = () => {
    const csv = recipesToCsv(recipes);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(sheetTitle.trim() || 'forager-recipes').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-sheet narrow" role="dialog" aria-modal="true" aria-label="Export recipes">
        <div className="modal-header">
          <div>
            <h2 style={{ fontSize: '1.25rem' }}>Export recipes</h2>
            <p className="recipe-card-meta">
              {recipes.length} recipe{recipes.length === 1 ? '' : 's'} ready to export
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          {exported ? (
            <div className="form-grid" style={{ gap: '0.85rem' }}>
              <div
                className="aisle-card"
                style={{
                  padding: '1rem',
                  background: 'rgba(230, 240, 227, 0.45)',
                  borderColor: '#c9dec4',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.55rem',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.45rem',
                    color: 'var(--sage-ink)',
                    fontWeight: 600,
                    fontSize: '0.94rem',
                  }}
                >
                  <CheckCircle2 size={17} />
                  Saved to your Google Drive
                </div>
                <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--ink-secondary)' }}>
                  &ldquo;{exported.title}&rdquo; includes all {exported.count} recipe
                  {exported.count === 1 ? '' : 's'} with ingredients, steps, protein type, and notes.
                </p>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.25rem' }}>
                  <a
                    href={exported.spreadsheetUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-sage"
                  >
                    <ExternalLink size={15} />
                    Open in Google Sheets
                  </a>
                  <button type="button" className="btn btn-ghost" onClick={onClose}>
                    Done
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <form className="form-grid" onSubmit={(e) => void handleExportGoogleSheet(e)}>
              <div>
                <label className="field-label" htmlFor="export-sheet-title">
                  Google Sheet title
                </label>
                <input
                  id="export-sheet-title"
                  className="field-input"
                  value={sheetTitle}
                  onChange={(e) => setSheetTitle(e.target.value)}
                  placeholder="Forager Recipes"
                  required
                />
              </div>

              <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                Creates a new Google Sheet directly in your Google Drive with Title, Servings, Prep
                Minutes, Protein, Ingredients, Instructions, Notes, and Source URL — ready to edit or
                re-import anytime.
              </p>

              {error && (
                <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--blush-ink)' }}>
                  {error}
                </p>
              )}

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  flexWrap: 'wrap',
                  marginTop: '0.2rem',
                }}
              >
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={recipes.length === 0}
                  onClick={handleDownloadCsv}
                >
                  <Download size={14} />
                  Download CSV
                </button>

                <div style={{ display: 'flex', gap: '0.45rem' }}>
                  <button type="button" className="btn btn-ghost" onClick={onClose}>
                    Cancel
                  </button>
                  {firebaseEnabled && (
                    <button
                      type="submit"
                      className="btn btn-sage"
                      disabled={busy || recipes.length === 0}
                    >
                      <FileSpreadsheet size={15} />
                      {busy ? 'Creating sheet…' : 'Save to Google Sheets'}
                    </button>
                  )}
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
