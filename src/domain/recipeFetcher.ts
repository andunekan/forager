import { isChromeExtension } from '../extension/chromeBridge';
import type { Recipe } from '../types/recipe';
import {
  parseOcrRecipeText,
  parseRecipeFromHtml,
  parseRecipeFromMarkdown,
} from './importers';

export type EnrichedRecipeStatus = 'complete' | 'pending' | 'fetching' | 'fetched' | 'failed';

export interface EnrichedRecipeEntry {
  recipe: Recipe;
  status: EnrichedRecipeStatus;
}

export interface EnrichProgress {
  completed: number;
  total: number;
  entries: EnrichedRecipeEntry[];
}

export interface EnrichOptions {
  concurrency?: number;
  signal?: AbortSignal;
  fetcher?: (url: string, signal?: AbortSignal) => Promise<Recipe | null>;
  onProgress?: (progress: EnrichProgress) => void;
}

function isUsableRecipe(recipe: Recipe | null): recipe is Recipe {
  return Boolean(recipe && recipe.ingredients.length > 0);
}

function parseResponseTextAsRecipe(text: string, sourceUrl: string): Recipe | null {
  if (!text || text.length < 100) return null;

  // If the response contains HTML / JSON-LD, parse structured HTML first
  if (/<(?:!doctype|html|head|body|script\b)/i.test(text.slice(0, 4000)) || /application\/ld\+json/i.test(text)) {
    const htmlParsed = parseRecipeFromHtml(text, sourceUrl);
    if (isUsableRecipe(htmlParsed)) return htmlParsed;
  }

  // Otherwise parse structured recipe Markdown (defuddle.md, urltomarkdown, Jina Reader)
  const mdParsed = parseRecipeFromMarkdown(text, sourceUrl);
  if (isUsableRecipe(mdParsed)) return mdParsed;

  // Final plain-text fallback
  const ocrParsed = parseOcrRecipeText(text);
  if (ocrParsed.ingredients.length >= 2) {
    return {
      ...ocrParsed,
      sourceUrl,
      sourceType: 'url',
    };
  }

  return null;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Retrieves and parses a recipe from a public URL.
 * - In Chrome/Brave extension mode: fetches full HTML directly (bypassing CORS via host permissions).
 * - In local dev: uses Vite's `/api/fetch-recipe` middleware.
 * - On static Firebase Hosting: uses CORS-enabled Markdown readers (defuddle.md,
 *   urltomarkdown, Jina Reader) with structured recipe-card parsing, plus HTML proxy fallbacks.
 */
export async function fetchRecipeFromUrl(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<Recipe | null> {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let normalizedUrl: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    normalizedUrl = parsed.toString();
  } catch {
    return null;
  }

  const inExtension = isChromeExtension();

  // 1. In Chrome/Brave extension, fetch full HTML directly (fast, no third-party proxy needed)
  if (inExtension) {
    try {
      const resp = await fetchWithTimeout(
        normalizedUrl,
        {
          method: 'GET',
          headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
        },
        9000,
        signal,
      );
      if (resp.ok) {
        const text = await resp.text();
        const parsed = parseResponseTextAsRecipe(text, resp.url || normalizedUrl);
        if (isUsableRecipe(parsed)) return parsed;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && signal?.aborted) {
        return null;
      }
    }
  }

  // 2. Try local/backend `/api/fetch-recipe` on web origins (ignores Firebase Hosting SPA HTML rewrites)
  if (!inExtension) {
    try {
      const resp = await fetchWithTimeout(
        '/api/fetch-recipe',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: normalizedUrl }),
        },
        5000,
        signal,
      );
      const contentType = resp.headers.get('content-type') || '';
      if (resp.ok && contentType.includes('application/json')) {
        const data = (await resp.json()) as { html?: string; url?: string };
        if (data.html) {
          const parsed = parseResponseTextAsRecipe(data.html, data.url || normalizedUrl);
          if (isUsableRecipe(parsed)) return parsed;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && signal?.aborted) {
        return null;
      }
    }
  }

  // 3. CORS-enabled recipe readers & HTML proxies for static web hosting
  const readers: Array<{ url: string; headers?: Record<string, string>; timeoutMs: number }> = [
    { url: `https://defuddle.md/${normalizedUrl}`, timeoutMs: 9000 },
    {
      url: `https://urltomarkdown.herokuapp.com/?url=${encodeURIComponent(normalizedUrl)}`,
      timeoutMs: 9000,
    },
    {
      url: `https://r.jina.ai/${normalizedUrl}`,
      headers: { Accept: 'text/plain' },
      timeoutMs: 8000,
    },
    {
      url: `https://api.allorigins.win/raw?url=${encodeURIComponent(normalizedUrl)}`,
      timeoutMs: 6000,
    },
    {
      url: `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(normalizedUrl)}`,
      timeoutMs: 6000,
    },
  ];

  for (const reader of readers) {
    if (signal?.aborted) return null;
    try {
      const resp = await fetchWithTimeout(
        reader.url,
        { method: 'GET', ...(reader.headers ? { headers: reader.headers } : {}) },
        reader.timeoutMs,
        signal,
      );
      if (!resp.ok) continue;
      const text = await resp.text();
      const parsed = parseResponseTextAsRecipe(text, normalizedUrl);
      if (isUsableRecipe(parsed)) return parsed;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && signal?.aborted) {
        return null;
      }
    }
  }

  return null;
}

function mergeFetchedRecipeIntoRow(rowRecipe: Recipe, fetched: Recipe): Recipe {
  const mergedNotes = [rowRecipe.notes.trim(), fetched.notes.trim()]
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .join('\n');

  return {
    ...fetched,
    id: rowRecipe.id,
    title: fetched.title || rowRecipe.title,
    image: rowRecipe.image || fetched.image,
    notes: mergedNotes,
    sourceUrl: rowRecipe.sourceUrl || fetched.sourceUrl,
    sourceType: 'spreadsheet',
  };
}

/**
 * Automatically fetches full recipe details (ingredients, steps, prep time,
 * servings, cover photo) for any spreadsheet rows that include a recipe URL
 * but don't yet have ingredients filled in.
 */
export async function enrichSpreadsheetRecipesFromLinks(
  recipes: Recipe[],
  options: EnrichOptions = {},
): Promise<EnrichedRecipeEntry[]> {
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const fetcher = options.fetcher ?? fetchRecipeFromUrl;

  const entries: EnrichedRecipeEntry[] = recipes.map((recipe) => ({
    recipe,
    status:
      recipe.ingredients.length === 0 && Boolean(recipe.sourceUrl)
        ? 'pending'
        : 'complete',
  }));

  const pendingIndices = entries
    .map((entry, idx) => (entry.status === 'pending' ? idx : -1))
    .filter((idx) => idx >= 0);

  const total = pendingIndices.length;
  if (total === 0) {
    return entries;
  }

  let completed = 0;
  let cursor = 0;

  const emitProgress = () => {
    options.onProgress?.({
      completed,
      total,
      entries: entries.map((e) => ({ ...e })),
    });
  };

  emitProgress();

  const worker = async () => {
    while (cursor < pendingIndices.length) {
      if (options.signal?.aborted) break;
      const idx = pendingIndices[cursor];
      cursor += 1;

      const current = entries[idx];
      if (!current.recipe.sourceUrl) continue;

      entries[idx] = { ...current, status: 'fetching' };
      emitProgress();

      try {
        const fetched = await fetcher(current.recipe.sourceUrl, options.signal);
        if (fetched && fetched.ingredients.length > 0) {
          entries[idx] = {
            recipe: mergeFetchedRecipeIntoRow(current.recipe, fetched),
            status: 'fetched',
          };
        } else {
          entries[idx] = { ...current, status: 'failed' };
        }
      } catch {
        entries[idx] = { ...current, status: 'failed' };
      }

      completed += 1;
      emitProgress();
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(workers);

  return entries;
}
