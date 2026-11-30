import * as XLSX from 'xlsx';
import type { Recipe } from '../types/recipe';
import { createId, parseIngredient } from './ingredientParser';
import { cleanOcrText } from './photoOcr';

function splitListField(value: string): string[] {
  if (!value) return [];
  const normalized = value.replace(/\r\n/g, '\n').trim();
  const hasNewline = normalized.includes('\n');
  const rawParts = hasNewline
    ? normalized.split('\n')
    : normalized.includes(';')
      ? normalized.split(';')
      : normalized.includes('|')
        ? normalized.split('|')
        : [normalized];

  return rawParts
    .map((s) => s.trim().replace(/^\d+[.)]\s*/, '').replace(/^[•\-*]\s*/, ''))
    .filter(Boolean);
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const char = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (char === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) {
      rows.push(row);
    }
  }
  return rows;
}

const HTTP_URL_RE = /https?:\/\/[^\s<>")']+/i;

export function extractHttpUrl(value: string): string | undefined {
  const match = value.match(HTTP_URL_RE);
  return match ? match[0].replace(/[.,;]+$/, '') : undefined;
}

export function titleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s && !/^(recipe|recipes|blog|post|posts|food|\d{4}|\d{1,2})$/i.test(s));
    const slug = segments[segments.length - 1] || parsed.hostname.replace(/^www\./, '');
    const cleaned = decodeURIComponent(slug)
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return 'Linked Recipe';
    return cleaned.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  } catch {
    return 'Linked Recipe';
  }
}

export function rowsToRecipes(
  rows: string[][],
  rowLinks?: Array<string | undefined>,
): Recipe[] {
  if (rows.length === 0) return [];

  // Detect headerless lists where even row 0 is already a recipe URL
  const firstRowHasUrl = rows[0].some((cell) => Boolean(extractHttpUrl(cell)));
  const looksLikeHeader =
    !firstRowHasUrl &&
    rows.length >= 2 &&
    rows[0].some((h) =>
      /\b(title|name|recipe|meal|dish|serving|yield|prep|time|min|ingredient|instruction|step|direction|method|note|tip|url|link|source|website|web|protein|category|image|photo)\b/i.test(
        h,
      ),
    );

  const headers = looksLikeHeader ? rows[0].map((h) => h.toLowerCase().trim()) : [];
  const dataRows = looksLikeHeader ? rows.slice(1) : rows;
  const dataLinks = looksLikeHeader ? rowLinks?.slice(1) : rowLinks;

  if (dataRows.length === 0) return [];

  const findCol = (aliases: string[]): number =>
    headers.findIndex((h) => aliases.some((a) => h.includes(a)));

  const titleCol = looksLikeHeader ? findCol(['title', 'name', 'recipe', 'meal', 'dish']) : -1;
  const servingsCol = looksLikeHeader ? findCol(['serving', 'yield']) : -1;
  const prepCol = looksLikeHeader ? findCol(['prep', 'time', 'min']) : -1;
  const ingCol = looksLikeHeader ? findCol(['ingredient']) : -1;
  const stepCol = looksLikeHeader ? findCol(['instruction', 'step', 'direction', 'method']) : -1;
  const notesCol = looksLikeHeader ? findCol(['note', 'tip', 'comment']) : -1;
  const urlCol = looksLikeHeader ? findCol(['url', 'link', 'source', 'website', 'web']) : -1;
  const imgCol = looksLikeHeader ? findCol(['image', 'photo']) : -1;

  const now = new Date().toISOString();
  const recipes: Recipe[] = [];

  dataRows.forEach((row, idx) => {
    // Check explicit URL column, then rich cell hyperlink, then scan cells for any http(s) URL
    const explicitUrl = urlCol >= 0 ? extractHttpUrl(row[urlCol] ?? '') : undefined;
    const cellHyperlink = dataLinks?.[idx] ? extractHttpUrl(dataLinks[idx] ?? '') : undefined;
    let detectedUrl = explicitUrl || cellHyperlink;
    if (!detectedUrl) {
      for (const cell of row) {
        const found = extractHttpUrl(cell ?? '');
        if (found) {
          detectedUrl = found;
          break;
        }
      }
    }

    let title = (titleCol >= 0 ? row[titleCol] : row[0])?.trim() ?? '';
    if (title && extractHttpUrl(title) === title) {
      title = '';
    }
    if (!title && detectedUrl) {
      title = titleFromUrl(detectedUrl);
    }
    if (!title) return;

    const servingsRaw = servingsCol >= 0 ? row[servingsCol] : '4';
    const servingsNum = parseInt(String(servingsRaw).match(/\d+/)?.[0] ?? '4', 10) || 4;

    const prepRaw = prepCol >= 0 ? row[prepCol] : '';
    const prepNum = parseInt(String(prepRaw).match(/\d+/)?.[0] ?? '', 10);

    const ingList = splitListField(ingCol >= 0 ? row[ingCol] ?? '' : '');
    const stepList = splitListField(stepCol >= 0 ? row[stepCol] ?? '' : '');
    const notes = notesCol >= 0 ? (row[notesCol] ?? '').trim() : '';
    const image = imgCol >= 0 ? (row[imgCol] ?? '').trim() || undefined : undefined;

    recipes.push({
      id: createId('rec'),
      title,
      image,
      servings: servingsNum,
      prepMinutes: Number.isFinite(prepNum) ? prepNum : undefined,
      ingredients: ingList.map((raw) => parseIngredient(raw)),
      steps: stepList.length > 0 ? stepList : ['Prepare ingredients and cook to taste.'],
      notes,
      sourceUrl: detectedUrl,
      sourceType: 'spreadsheet',
      createdAt: now,
      updatedAt: now,
    });
  });

  return recipes;
}

export function parseCsvRecipes(csvText: string): Recipe[] {
  return rowsToRecipes(parseCsvRows(csvText));
}

export function parseSpreadsheetBuffer(buffer: ArrayBuffer): Recipe[] {
  const workbook = XLSX.read(buffer, { type: 'array' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return [];
  const sheet = workbook.Sheets[sheetName];
  const ref = sheet['!ref'];
  if (!ref) return [];

  const range = XLSX.utils.decode_range(ref);
  const stringRows: string[][] = [];
  const rowLinks: Array<string | undefined> = [];

  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const rowValues: string[] = [];
    let rowLink: string | undefined;

    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = sheet[addr] as (XLSX.CellObject & { l?: { Target?: string } }) | undefined;
      const text = cell?.w ?? (cell?.v != null ? String(cell.v) : '');
      rowValues.push(text.trim());

      if (!rowLink && cell?.l?.Target) {
        rowLink = extractHttpUrl(cell.l.Target);
      }
    }

    if (rowValues.some((v) => v.length > 0) || rowLink) {
      stringRows.push(rowValues);
      rowLinks.push(rowLink);
    }
  }

  return rowsToRecipes(stringRows, rowLinks);
}

export const SAMPLE_SPREADSHEET_CSV = [
  'Title,Servings,Prep Minutes,Ingredients,Instructions,Notes',
  '"Spring Pea & Mint Risotto",4,30,"1 1/2 cups arborio rice; 1 cup sweet green peas; 4 cups vegetable broth; 2 tbsp unsalted butter; 1/2 cup grated parmesan; 2 tbsp fresh mint","Warm broth gently in a saucepan; Toast arborio rice in butter for 2 minutes; Ladle broth in slowly until creamy; Fold in peas, parmesan, and fresh mint","Try swapping butter and parmesan for dairy-free"',
  '"Honey Citrus Salad",2,10,"4 cups baby arugula; 2 blood oranges; 1/2 cup shaved fennel; 2 tbsp olive oil; 1 tbsp honey; 2 tbsp toasted almonds","Arrange arugula and sliced oranges on a platter; Whisk olive oil with honey and drizzle over; Finish with fennel and toasted almonds","Great alongside miso salmon"',
].join('\n');

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  hellip: '…',
  deg: '°',
  frac12: '1/2',
  frac14: '1/4',
  frac34: '3/4',
  frac13: '1/3',
  frac23: '2/3',
  frac18: '1/8',
  times: '×',
};

export function decodeHtmlEntities(value: string): string {
  if (!value || !value.includes('&')) return value;
  return value.replace(/&(#x?[0-9a-f]+|[a-z0-9]+);/gi, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function stripHtmlTags(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseIsoDurationMinutes(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.match(/PT(?:(\d+)H)?(?:(\d+)M)?/i);
  if (!match) {
    const plain = parseInt(value.match(/\d+/)?.[0] ?? '', 10);
    return Number.isFinite(plain) ? plain : undefined;
  }
  const hours = match[1] ? parseInt(match[1], 10) : 0;
  const mins = match[2] ? parseInt(match[2], 10) : 0;
  const total = hours * 60 + mins;
  return total > 0 ? total : undefined;
}

function scoreImageCandidate(url: string, explicitWidth?: number): number {
  if (explicitWidth && Number.isFinite(explicitWidth)) return explicitWidth;
  // Prefer original full-size URLs over small resized thumbnails (e.g. ?fit=225%2C225)
  const fitMatch = url.match(/[?&](?:fit|resize|w|width)=(\d+)/i);
  if (fitMatch) {
    return Number.parseInt(fitMatch[1], 10) || 0;
  }
  const dimSuffix = url.match(/-(\d{2,4})x(\d{2,4})\.[a-z]{3,4}(?:$|\?)/i);
  if (dimSuffix) {
    return Number.parseInt(dimSuffix[1], 10) || 0;
  }
  return 1600;
}

function extractImageUrl(img: unknown): string | undefined {
  if (typeof img === 'string') return img.trim() || undefined;
  if (Array.isArray(img) && img.length > 0) {
    let bestUrl: string | undefined;
    let bestScore = -1;
    for (const item of img) {
      let url: string | undefined;
      let width: number | undefined;
      if (typeof item === 'string') {
        url = item.trim();
      } else if (item && typeof item === 'object' && 'url' in item) {
        const obj = item as { url?: unknown; width?: unknown };
        if (typeof obj.url === 'string') url = obj.url.trim();
        if (typeof obj.width === 'number') width = obj.width;
      }
      if (!url) continue;
      const score = scoreImageCandidate(url, width);
      if (score > bestScore) {
        bestScore = score;
        bestUrl = url;
      }
    }
    return bestUrl;
  }
  if (img && typeof img === 'object' && 'url' in img && typeof (img as { url: unknown }).url === 'string') {
    return (img as { url: string }).url.trim() || undefined;
  }
  return undefined;
}

function extractInstructions(instructions: unknown): string[] {
  if (!instructions) return [];
  if (typeof instructions === 'string') {
    return splitListField(stripHtmlTags(instructions));
  }
  if (Array.isArray(instructions)) {
    const out: string[] = [];
    for (const item of instructions) {
      if (typeof item === 'string') {
        const cleaned = stripHtmlTags(item);
        if (cleaned) out.push(cleaned);
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string' && obj.text.trim()) {
          const cleaned = stripHtmlTags(obj.text);
          if (cleaned) out.push(cleaned);
        } else if (Array.isArray(obj.itemListElement)) {
          out.push(...extractInstructions(obj.itemListElement));
        }
      }
    }
    return out;
  }
  return [];
}

function isSchemaRecipeType(type: unknown): boolean {
  if (typeof type === 'string') {
    return type === 'Recipe' || /(?:^|\/|:)Recipe$/i.test(type);
  }
  if (Array.isArray(type)) {
    return type.some((t) => isSchemaRecipeType(t));
  }
  return false;
}

function findRecipeJsonLd(node: unknown): Record<string, unknown> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findRecipeJsonLd(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (isSchemaRecipeType(obj['@type'])) return obj;
    for (const nestedKey of ['@graph', 'mainEntity', 'mainEntityOfPage']) {
      if (obj[nestedKey]) {
        const found = findRecipeJsonLd(obj[nestedKey]);
        if (found) return found;
      }
    }
  }
  return null;
}

function parseRecipeMicrodataFallback(html: string, sourceUrl?: string): Recipe | null {
  const rawIngredients: string[] = [];
  const ingRe =
    /<[^>]+(?:itemprop=["']recipeIngredient["']|class=["'][^"']*(?:wprm-recipe-ingredient|tasty-recipes-ingredients-body)[^"']*["'])[^>]*>([\s\S]*?)<\/(?:li|span|p|div)>/gi;
  let m: RegExpExecArray | null;
  while ((m = ingRe.exec(html)) !== null) {
    const cleaned = stripHtmlTags(m[1]).replace(/^[•\-*]\s*/, '').trim();
    if (cleaned.length >= 2 && cleaned.length <= 200) {
      rawIngredients.push(cleaned);
    }
  }

  if (rawIngredients.length < 2) return null;

  const steps: string[] = [];
  const stepRe =
    /<[^>]+(?:itemprop=["']recipeInstructions["']|class=["'][^"']*(?:wprm-recipe-instruction-text)[^"']*["'])[^>]*>([\s\S]*?)<\/(?:li|span|p|div)>/gi;
  while ((m = stepRe.exec(html)) !== null) {
    const cleaned = stripHtmlTags(m[1]).trim();
    if (cleaned.length >= 8) {
      steps.push(cleaned);
    }
  }

  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const ogImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);

  const title = stripHtmlTags(
    ogTitle?.[1] || titleTag?.[1]?.replace(/\s*[-|–].*$/, '') || (sourceUrl ? titleFromUrl(sourceUrl) : 'Imported Recipe'),
  );
  const now = new Date().toISOString();

  return {
    id: createId('rec'),
    title: title || 'Imported Recipe',
    image: ogImage?.[1]?.trim() || undefined,
    servings: 4,
    ingredients: rawIngredients.map((i) => parseIngredient(i)),
    steps: steps.length > 0 ? steps : ['Follow source recipe instructions.'],
    notes: '',
    sourceUrl,
    sourceType: 'url',
    createdAt: now,
    updatedAt: now,
  };
}

export function parseRecipeFromHtml(html: string, sourceUrl?: string): Recipe | null {
  const scriptRegex =
    /<script[^>]*type=["']?application\/ld\+json(?:;[^"'>\s]*)?["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  while ((match = scriptRegex.exec(html)) !== null) {
    try {
      const rawJson = match[1].trim();
      const json = JSON.parse(rawJson);
      const recipeNode = findRecipeJsonLd(json);
      if (recipeNode) {
        const now = new Date().toISOString();
        const title = stripHtmlTags(String(recipeNode.name ?? 'Imported Recipe')) || 'Imported Recipe';
        const yieldVal = Array.isArray(recipeNode.recipeYield)
          ? recipeNode.recipeYield[0]
          : recipeNode.recipeYield;
        const servings = parseInt(String(yieldVal ?? '4').match(/\d+/)?.[0] ?? '4', 10) || 4;
        const prepMinutes =
          parseIsoDurationMinutes(recipeNode.totalTime) ??
          parseIsoDurationMinutes(recipeNode.cookTime) ??
          parseIsoDurationMinutes(recipeNode.prepTime);

        const rawIngredients = Array.isArray(recipeNode.recipeIngredient)
          ? recipeNode.recipeIngredient.map((i) => stripHtmlTags(String(i))).filter(Boolean)
          : [];

        const steps = extractInstructions(recipeNode.recipeInstructions);

        return {
          id: createId('rec'),
          title,
          image: extractImageUrl(recipeNode.image),
          servings,
          prepMinutes,
          ingredients: rawIngredients.map((i) => parseIngredient(i)),
          steps: steps.length > 0 ? steps : ['Follow source recipe instructions.'],
          notes: '',
          sourceUrl,
          sourceType: 'url',
          createdAt: now,
          updatedAt: now,
        };
      }
    } catch {
      // Ignore malformed JSON-LD block and keep scanning
    }
  }

  // Fallback to schema.org microdata or WordPress recipe plugin HTML markup
  const microdata = parseRecipeMicrodataFallback(html, sourceUrl);
  if (microdata) return microdata;

  // Graceful fallback to page <title> if no structured Recipe found
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (titleMatch) {
    const cleanTitle = stripHtmlTags(titleMatch[1]).replace(/\s*[-|–].*$/, '').trim();
    if (cleanTitle) {
      const now = new Date().toISOString();
      return {
        id: createId('rec'),
        title: cleanTitle,
        servings: 4,
        ingredients: [],
        steps: [],
        notes: 'Imported link — add or refine ingredients below.',
        sourceUrl,
        sourceType: 'url',
        createdAt: now,
        updatedAt: now,
      };
    }
  }

  return null;
}

function stripMarkdownInline(value: string): string {
  return decodeHtmlEntities(
    value
      .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\\([*_`~[\]()#+-])/g, '$1')
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .replace(/(\*|_)(.*?)\1/g, '$2')
      .replace(/`([^`]+)`/g, '$1'),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanMarkdownIngredientLine(line: string): string {
  const withoutBullet = line.trim().replace(/^[-*+•]\s*(?:\[[ xX]\]\s*)?/, '');
  return stripMarkdownInline(withoutBullet)
    .replace(/\s*\(\$\d+(?:\.\d{1,2})?\)\s*$/, '')
    .replace(/\*+$/, '')
    .trim();
}

function parseMinutesFromText(text: string): number | undefined {
  const hourMatch = text.match(/(\d+)\s*(?:hr|hrs|hour|hours)\b/i);
  const minMatch = text.match(/(\d+)\s*(?:min|mins|minute|minutes)\b/i);
  const hours = hourMatch ? Number.parseInt(hourMatch[1], 10) : 0;
  const mins = minMatch ? Number.parseInt(minMatch[1], 10) : 0;
  const total = hours * 60 + mins;
  return total > 0 ? total : undefined;
}

function isUsefulRecipePhotoUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  if (
    /(?:amazon\.com|media-amazon\.com|youtube\.com|youtu\.be|vimeo\.com|pinterest\.com|facebook\.com|gravatar\.com|doubleclick|googlesyndication|adthrive|mediavine|logo|avatar|icon|badge|pixel|\.svg(?:\?|$))/i.test(
      url,
    )
  ) {
    return false;
  }
  return true;
}

function extractBestMarkdownImage(markdown: string): string | undefined {
  const imgRe = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
  let bestUrl: string | undefined;
  let bestScore = -1;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(markdown)) !== null) {
    const url = m[1].trim();
    if (!isUsefulRecipePhotoUrl(url)) continue;
    const score = scoreImageCandidate(url);
    if (score > bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }
  return bestUrl;
}

function countMeasuredIngredients(items: string[]): number {
  return items.filter((item) =>
    /^(\d|½|¼|¾|⅓|⅔|⅛)/.test(item) ||
    /\b(cups?|tbsp|tsp|tablespoons?|teaspoons?|oz|ounces?|lbs?|pounds?|grams?|kg|ml|cloves?|cans?|packages?|pinch|to taste)\b/i.test(
      item,
    ),
  ).length;
}

/**
 * Parses a recipe from clean Markdown (such as output from defuddle.md,
 * urltomarkdown, or Jina Reader), focusing on the structured recipe card
 * rather than blog preamble text.
 */
export function parseRecipeFromMarkdown(markdown: string, sourceUrl?: string): Recipe | null {
  if (!markdown || markdown.trim().length < 60) return null;

  let body = markdown.replace(/\r\n/g, '\n');
  let title = '';

  // 1. Parse optional YAML frontmatter (`--- ... ---`)
  const fmMatch = body.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const titleLine = fm.match(/^title:\s*(.+)$/im);
    if (titleLine) {
      title = decodeHtmlEntities(titleLine[1].trim().replace(/^["']|["']$/g, '').trim());
    }
    body = body.slice(fmMatch[0].length);
  }

  const lines = body.split('\n');

  const isHeading = (line: string) => /^#{1,6}\s+/.test(line.trim());
  const headingText = (line: string) =>
    stripMarkdownInline(line.trim().replace(/^#{1,6}\s+/, '')).replace(/:$/, '').trim();
  const isInstructionsHeading = (line: string) =>
    isHeading(line) &&
    /^(?:instructions?|directions?|method|steps?|preparation|how to make\b.*)$/i.test(headingText(line));
  const isExactInstructionsHeading = (line: string) =>
    isHeading(line) &&
    /^(?:instructions?|directions?|method|steps?|preparation)$/i.test(headingText(line));
  const isIngredientsHeading = (line: string) =>
    isHeading(line) && /^ingredients?\b/i.test(headingText(line));
  const isExactIngredientsHeading = (line: string) =>
    isHeading(line) && /^ingredients?$/i.test(headingText(line));
  const isStopSectionHeading = (line: string) =>
    isHeading(line) &&
    /^(?:instructions?|directions?|method|steps?|preparation|notes?|recipe notes?|nutrition|video|equipment|related|more\s+|comments?|leave a|faq|frequently asked)/i.test(
      headingText(line),
    );
  const isListItem = (line: string) => /^[-*+•]\s+/.test(line.trim());
  const isCheckboxItem = (line: string) => /^[-*+]\s+\[[ xX]\]\s+/.test(line.trim());

  // Collect candidate ingredient blocks
  interface IngredientBlock {
    startLine: number;
    endLine: number;
    items: string[];
    score: number;
  }
  const candidateBlocks: IngredientBlock[] = [];

  // Candidate Strategy A: Explicit `### Ingredients` headings
  for (let i = 0; i < lines.length; i += 1) {
    if (!isIngredientsHeading(lines[i])) continue;
    const exactHeading = isExactIngredientsHeading(lines[i]);
    const collected: string[] = [];
    let endLine = i;

    for (let j = i + 1; j < lines.length; j += 1) {
      const trimmed = lines[j].trim();
      if (!trimmed) continue;
      if (isStopSectionHeading(trimmed)) break;
      if (trimmed === '---' && collected.length >= 2) break;
      if (isHeading(trimmed)) {
        // Allow ingredient sub-group headings like "#### For the sauce"
        if (/^for\s+the\b|topping|sauce|dressing|broth|marinade|glaze|garnish/i.test(headingText(trimmed))) {
          continue;
        }
        if (collected.length >= 2) break;
        continue;
      }
      if (isListItem(trimmed)) {
        const cleaned = cleanMarkdownIngredientLine(trimmed);
        if (cleaned.length >= 2 && cleaned.length <= 180) {
          collected.push(cleaned);
          endLine = j;
        }
      }
    }

    if (collected.length >= 2) {
      const measured = countMeasuredIngredients(collected);
      const score = (exactHeading ? 50 : 10) + measured * 6 + collected.length;
      candidateBlocks.push({ startLine: i, endLine, items: collected, score });
    }
  }

  // Candidate Strategy B: Checkbox/measured ingredient block directly preceding `### Instructions`
  // (Handles Tasty Recipes / Pinch of Yum where the recipe card omits an explicit "Ingredients" heading)
  for (let i = 0; i < lines.length; i += 1) {
    if (!isExactInstructionsHeading(lines[i])) continue;
    const collected: string[] = [];
    let startLine = i;
    let seenList = false;

    for (let j = i - 1; j >= Math.max(0, i - 80); j -= 1) {
      const trimmed = lines[j].trim();
      if (!trimmed || trimmed === '---') {
        if (seenList && collected.length >= 2 && trimmed === '---') break;
        continue;
      }
      if (isCheckboxItem(trimmed) || isListItem(trimmed)) {
        const cleaned = cleanMarkdownIngredientLine(trimmed);
        if (
          cleaned.length >= 2 &&
          cleaned.length <= 180 &&
          !/^(?:total time|prep time|cook time|yield|servings?|category|method|cuisine|author)\s*:/i.test(
            cleaned,
          )
        ) {
          collected.unshift(cleaned);
          startLine = j;
          seenList = true;
          continue;
        }
      }
      if (seenList) break;
    }

    if (collected.length >= 2) {
      const measured = countMeasuredIngredients(collected);
      const hasCheckboxes = lines
        .slice(startLine, i)
        .some((l) => isCheckboxItem(l.trim()));
      const score = (hasCheckboxes ? 65 : 25) + measured * 7 + collected.length;
      candidateBlocks.push({ startLine, endLine: i - 1, items: collected, score });
    }
  }

  if (candidateBlocks.length === 0) return null;

  candidateBlocks.sort((a, b) => b.score - a.score || b.startLine - a.startLine);
  const bestIngredients = candidateBlocks[0];

  // Find the Instructions heading closest AFTER bestIngredients (preferring exact `Instructions`)
  let instructionsIdx = -1;
  for (let i = bestIngredients.endLine; i < lines.length; i += 1) {
    if (isExactInstructionsHeading(lines[i])) {
      instructionsIdx = i;
      break;
    }
  }
  if (instructionsIdx === -1) {
    for (let i = bestIngredients.endLine; i < lines.length; i += 1) {
      if (isInstructionsHeading(lines[i])) {
        instructionsIdx = i;
        break;
      }
    }
  }

  const steps: string[] = [];
  if (instructionsIdx >= 0) {
    for (let i = instructionsIdx + 1; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      if (!raw) continue;
      if (raw.startsWith('<iframe') || /^!\[[^\]]*\]\([^)]+\)$/.test(raw)) continue;
      if (raw === '---' && steps.length > 0) break;
      if (isHeading(raw)) {
        const ht = headingText(raw);
        if (
          /^(?:notes?|recipe notes?|nutrition|keywords?|equipment|video|more\s+|did you make|comments?|related|leave a|rate this)/i.test(
            ht,
          )
        ) {
          break;
        }
        // Allow step subheadings without breaking if no steps yet
        if (steps.length > 0 && /^#{1,2}\s/.test(raw)) break;
        continue;
      }
      if (/^(?:prep time|cook time|total time|category|method|cuisine|keywords?|% daily value)\s*:?/i.test(raw)) {
        if (steps.length > 0) break;
        continue;
      }

      const isNumberedOrBullet = /^(?:\d+[.)]|[-*+•])\s+/.test(raw);
      const cleaned = stripMarkdownInline(raw.replace(/^(?:\d+[.)]|[-*+•])\s+/, ''));
      if (cleaned.length < 8) continue;

      if (isNumberedOrBullet || steps.length === 0) {
        steps.push(cleaned);
      } else {
        // Append continuation paragraph lines cleanly
        steps.push(cleaned);
      }
    }
  }

  // Extract Notes if present after instructions
  const noteLines: string[] = [];
  const notesSearchStart = instructionsIdx >= 0 ? instructionsIdx + 1 : bestIngredients.endLine;
  for (let i = notesSearchStart; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isHeading(trimmed) && /^(?:recipe\s+)?notes?$/i.test(headingText(trimmed))) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j].trim();
        if (!line) continue;
        if (isHeading(line) || line === '---') break;
        if (
          /^(?:[-*]\s*)?(?:prep time|cook time|total time|category|method|cuisine|keywords?|% daily value|daily value)/i.test(
            line,
          )
        ) {
          break;
        }
        const cleaned = stripMarkdownInline(line.replace(/^[-*+•]\s+/, ''));
        if (cleaned) noteLines.push(cleaned);
        if (noteLines.length >= 4) break;
      }
      break;
    }
  }

  // Extract metadata (servings & time) from the recipe card window around bestIngredients
  const metaWindow = lines
    .slice(Math.max(0, bestIngredients.startLine - 40), Math.min(lines.length, bestIngredients.endLine + 60))
    .join('\n');

  let servings = 4;
  const yieldMatch =
    metaWindow.match(/(?:yield|servings?)\s*:?\s*(?:makes\s+)?(\d+)/i) ||
    body.match(/(?:yield|servings?)\s*:?\s*(?:makes\s+)?(\d+)/i);
  if (yieldMatch) {
    servings = Number.parseInt(yieldMatch[1], 10) || 4;
  }

  let prepMinutes: number | undefined;
  const totalTimeMatch = metaWindow.match(/total(?:\s*time)?\s*:?\s*([^\n]+)/i);
  if (totalTimeMatch) {
    prepMinutes = parseMinutesFromText(totalTimeMatch[1]);
  }
  if (!prepMinutes) {
    const prepMatch = metaWindow.match(/prep(?:\s*time)?\s*:?\s*([^\n]+)/i);
    const cookMatch = metaWindow.match(/cook(?:\s*time)?\s*:?\s*([^\n]+)/i);
    const pMin = prepMatch ? parseMinutesFromText(prepMatch[1]) ?? 0 : 0;
    const cMin = cookMatch ? parseMinutesFromText(cookMatch[1]) ?? 0 : 0;
    if (pMin + cMin > 0) prepMinutes = pMin + cMin;
  }

  if (!title) {
    for (let i = bestIngredients.startLine - 1; i >= Math.max(0, bestIngredients.startLine - 30); i -= 1) {
      if (/^#{1,2}\s+/.test(lines[i].trim())) {
        const candidate = headingText(lines[i]);
        if (candidate && !/^ingredients?$/i.test(candidate)) {
          title = candidate;
          break;
        }
      }
    }
  }
  if (!title) {
    title = sourceUrl ? titleFromUrl(sourceUrl) : 'Imported Recipe';
  }

  const now = new Date().toISOString();
  return {
    id: createId('rec'),
    title,
    image: extractBestMarkdownImage(body),
    servings,
    prepMinutes,
    ingredients: bestIngredients.items.map((item) => parseIngredient(item)),
    steps: steps.length > 0 ? steps : ['Follow source recipe instructions.'],
    notes: noteLines.join('\n'),
    sourceUrl,
    sourceType: 'url',
    createdAt: now,
    updatedAt: now,
  };
}

const UNIT_PATTERN =
  /\b(cups?|tbsp|tsp|tablespoons?|teaspoons?|oz|ounces?|lbs?|pounds?|grams?|kg|ml|cloves?|cans?|packages?|pkgs?|slices?|bunches?|sprigs?|heads?|pinch(?:es)?|stalks?|bags?|fillets?)\b/i;

const COOKING_VERB_START =
  /^(preheat|heat|warm|bring|boil|simmer|melt|cook|bake|roast|saute|sauté|fry|grill|whisk|stir|mix|combine|fold|toss|blend|pour|place|arrange|spread|serve|season|chop|slice|dice|drain|rinse|let|cover|remove|transfer|add|brush|top|garnish|chill|refrigerate|cool)\b/i;

function looksLikeIngredientLine(line: string): boolean {
  if (COOKING_VERB_START.test(line)) return false;
  if (line.length > 85) return false;
  if (/^\d+[.)]\s+[A-Z]/.test(line)) return false;
  if (/^(\d|½|¼|¾|⅓|⅔|⅛)/.test(line)) return true;
  if (UNIT_PATTERN.test(line) && !/[.!?]$/.test(line)) return true;
  if (/\bto taste\b|\bfor serving\b|\bfor garnish\b/i.test(line)) return true;
  return false;
}

function mergeWrappedSteps(rawLines: string[]): string[] {
  const merged: string[] = [];
  for (const raw of rawLines) {
    const isNumbered = /^\d+[.)]\s+/.test(raw);
    const cleaned = raw.replace(/^\d+[.)]\s*/, '').trim();
    if (!cleaned) continue;

    const prev = merged[merged.length - 1];
    const shouldAppend =
      Boolean(prev) &&
      !isNumbered &&
      !/[.!?]$/.test(prev) &&
      (/^[a-z]/.test(cleaned) || !COOKING_VERB_START.test(cleaned));

    if (shouldAppend) {
      merged[merged.length - 1] = `${prev} ${cleaned}`;
    } else {
      merged.push(cleaned);
    }
  }
  return merged;
}

export function parseOcrRecipeText(rawText: string, imageDataUrl?: string): Recipe {
  const lines = cleanOcrText(rawText)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  let title = 'Scanned Recipe';
  let servings = 4;
  let prepMinutes: number | undefined;
  const ingredients: string[] = [];
  const rawSteps: string[] = [];

  let section: 'header' | 'ingredients' | 'steps' = 'header';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lower = line.toLowerCase();

    if (/^ingredients?:?$/i.test(lower)) {
      section = 'ingredients';
      continue;
    }
    if (/^(directions?|instructions?|method|steps?|preparation):?$/i.test(lower)) {
      section = 'steps';
      continue;
    }

    const servingsMatch = lower.match(/(?:serves|servings|yield|makes)\s*:?\s*(\d+)/);
    const timeMatch = lower.match(/(\d+)\s*(?:min|mins|minutes)/);
    if ((servingsMatch || timeMatch) && line.length < 48 && !COOKING_VERB_START.test(line)) {
      if (servingsMatch) servings = parseInt(servingsMatch[1], 10) || 4;
      if (timeMatch) prepMinutes = parseInt(timeMatch[1], 10);
      if (section === 'header') continue;
    }

    if (section === 'header' && title === 'Scanned Recipe') {
      title = line;
      continue;
    }

    if (section === 'ingredients') {
      if (COOKING_VERB_START.test(line) && line.length > 35) {
        section = 'steps';
        rawSteps.push(line);
      } else {
        ingredients.push(line.replace(/^[•\-*]\s*/, ''));
      }
    } else if (section === 'steps') {
      rawSteps.push(line);
    } else if (looksLikeIngredientLine(line)) {
      ingredients.push(line);
    } else {
      section = 'steps';
      rawSteps.push(line);
    }
  }

  const steps = mergeWrappedSteps(rawSteps);
  const now = new Date().toISOString();
  return {
    id: createId('rec'),
    title,
    image: imageDataUrl,
    servings,
    prepMinutes,
    ingredients: ingredients.map((raw) => parseIngredient(raw)),
    steps: steps.length > 0 ? steps : ['Review scanned notes and add steps as needed.'],
    notes: '',
    sourceType: 'photo',
    createdAt: now,
    updatedAt: now,
  };
}
