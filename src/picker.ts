// Filtering and selection logic.
import { DEFAULTS, type Config, type Orientation } from './config';
import type { Asset, ImmichClient, SearchFilter } from './immich';

export type ConcreteOrientation = Exclude<Orientation, 'auto'>;

export function resolveOrientation(o: Orientation, screen: { width: number; height: number }): ConcreteOrientation {
  if (o !== 'auto') return o;
  return screen.width >= screen.height ? 'landscape' : 'portrait';
}

/** Width/height as displayed. Immich returns them already rotated by EXIF orientation. */
export function dims(a: Asset): [number, number] {
  if (a.width && a.height) return [a.width, a.height];
  const w = a.exifInfo?.exifImageWidth ?? 0;
  const h = a.exifInfo?.exifImageHeight ?? 0;
  return ['5', '6', '7', '8'].includes(String(a.exifInfo?.orientation)) ? [h, w] : [w, h];
}

export function rejectReason(a: Asset, cfg: Config, o: ConcreteOrientation, blocked: Set<string>): string | null {
  if (a.isTrashed) return 'trashed';
  if (blocked.has(a.id)) return 'blocked/in use';
  const [w, h] = dims(a);
  if (!w || !h) return 'no size info';
  const ratio = w / h;
  if (o === 'landscape' && ratio <= 1.05) return 'orientation';
  if (o === 'portrait' && ratio >= 0.95) return 'orientation';
  if (o === 'square' && (ratio < 0.95 || ratio > 1.05)) return 'orientation';
  // long side vs long side, so one min pair works for any orientation
  const long = Math.max(w, h), short = Math.min(w, h);
  if (long < Math.max(cfg.minWidth, cfg.minHeight) || short < Math.min(cfg.minWidth, cfg.minHeight)) return 'too small';
  if (cfg.minAspect > 0 && ratio < cfg.minAspect) return 'aspect';
  if (cfg.maxAspect > 0 && ratio > cfg.maxAspect) return 'aspect';
  return null;
}

const FIELDS = [
  { list: 'tags', match: 'tagsMatch', key: 'tagIds' },
  { list: 'albums', match: 'albumsMatch', key: 'albumIds' },
  { list: 'people', match: 'peopleMatch', key: 'personIds' },
] as const;

/** Immich can only AND several ids of one kind; "any" is done by one query per id. */
export const MAX_QUERIES = 20;

export const matchOf = (cfg: Config, f: (typeof FIELDS)[number]) => cfg[f.match] ?? DEFAULTS[f.match];

/**
 * Server-side filters. With "any" for a field that has several items the result is one filter per item
 * (several "any" fields multiply); the union of their results is what the user asked for.
 */
export function buildFilters(cfg: Config): SearchFilter[] {
  const base: SearchFilter = { type: 'IMAGE', withExif: true };
  if (cfg.favoritesOnly) base.isFavorite = true;
  let filters = [base];
  for (const f of FIELDS) {
    const ids = cfg[f.list].map(x => x.id);
    if (!ids.length) continue;
    if (matchOf(cfg, f) === 'any' && ids.length > 1) {
      filters = filters.flatMap(x => ids.map(id => ({ ...x, [f.key]: [id] })));
    } else {
      filters = filters.map(x => ({ ...x, [f.key]: ids }));
    }
  }
  if (filters.length > MAX_QUERIES) {
    throw new Error(`too many combinations (${filters.length}) - use "all of" for some fields or pick fewer items (max ${MAX_QUERIES} queries)`);
  }
  return filters;
}

export function describeFilters(cfg: Config, o: ConcreteOrientation): string {
  const d = [`orientation=${o}`, `min=${cfg.minWidth}x${cfg.minHeight}`];
  for (const f of FIELDS) {
    const items = cfg[f.list];
    if (!items.length) continue;
    const mode = items.length > 1 ? ` (${matchOf(cfg, f)})` : '';
    d.push(`${f.list}=${items.map(t => t.name).join('|')}${mode}`);
  }
  if (cfg.favoritesOnly) d.push('favorites');
  if (cfg.smartQuery) d.push(`smart='${cfg.smartQuery}' top ${cfg.smartTop}`);
  return d.join(', ');
}

export interface Batch {
  fetched: Asset[];
  pass: Asset[];
  rejected: Record<string, number>;
  /** true when the server returned everything that matches (no point fetching more) */
  complete: boolean;
  smart: boolean;
}

export function summarize(rejected: Record<string, number>): string {
  const s = Object.entries(rejected).sort().map(([k, v]) => `${k}=${v}`).join(', ');
  return s || 'none';
}

/** One batch of candidates: a random sample, or the top N of a smart search (ranked). */
export async function fetchBatch(client: ImmichClient, cfg: Config, o: ConcreteOrientation, blocked: Set<string>): Promise<Batch> {
  const filters = buildFilters(cfg);
  let fetched: Asset[];
  let complete: boolean;
  if (cfg.smartQuery) {
    // each query is ranked; interleave them so every album/tag/person keeps its best matches near the top
    const lists = await Promise.all(filters.map(f => smartTop(client, f, cfg.smartQuery, cfg.smartTop)));
    fetched = interleave(lists).slice(0, cfg.smartTop);
    complete = true;
  } else {
    const lists = await Promise.all(filters.map(f => client.random(f, cfg.batchSize)));
    fetched = shuffle(unique(lists.flat()));
    complete = lists.every(l => l.length < cfg.batchSize);
  }
  const pass: Asset[] = [];
  const rejected: Record<string, number> = {};
  for (const a of fetched) {
    const r = rejectReason(a, cfg, o, blocked);
    if (r) rejected[r] = (rejected[r] ?? 0) + 1; else pass.push(a);
  }
  return { fetched, pass, rejected, complete, smart: !!cfg.smartQuery };
}

async function smartTop(client: ImmichClient, filter: SearchFilter, query: string, top: number): Promise<Asset[]> {
  const out: Asset[] = [];
  let page: number | null = 1;
  while (page && out.length < top) {
    const res = await client.smart(filter, query, page, Math.min(100, top - out.length));
    out.push(...res.assets.items);
    page = res.assets.nextPage ? Number(res.assets.nextPage) : null;
  }
  return out;
}

function unique(list: Asset[]): Asset[] {
  const seen = new Set<string>();
  return list.filter(a => !seen.has(a.id) && (seen.add(a.id), true));
}

function interleave(lists: Asset[][]): Asset[] {
  const out: Asset[] = [];
  for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return unique(out);
}

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export interface Pick { asset: Asset; rank?: number; newRound: boolean }

export async function pickAsset(
  client: ImmichClient, cfg: Config, o: ConcreteOrientation,
  history: string[], blocked: Set<string>, log: (m: string) => void,
): Promise<Pick | null> {
  const seen = new Set(history);
  const pool = new Map<string, Asset>();
  for (let i = 1; i <= 3; i++) {
    const b = await fetchBatch(client, cfg, o, blocked);
    b.pass.forEach(a => pool.set(a.id, a));
    const fresh = b.pass.filter(a => !seen.has(a.id));
    log(`${b.smart ? 'smart search' : `random batch ${i}`}: got ${b.fetched.length}, rejected: ${summarize(b.rejected)}, pass ${b.pass.length}, not shown recently ${fresh.length}`);
    if (fresh.length) {
      const asset = fresh[Math.floor(Math.random() * fresh.length)];
      return { asset, rank: b.smart ? b.fetched.indexOf(asset) + 1 : undefined, newRound: false };
    }
    if (b.complete) break;
  }
  if (!pool.size) return null;
  const all = [...pool.values()];
  log(`all ${all.length} matching photos were shown recently - starting a new round`);
  return { asset: all[Math.floor(Math.random() * all.length)], newRound: true };
}
