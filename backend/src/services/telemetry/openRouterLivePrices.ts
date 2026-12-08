/**
 * OpenRouter's own published price for a model, read live.
 *
 * The `model_pricing` table is filled by hand. On 26 Nov 2026 the engine moved
 * to two models the table had no row for, and every report after that was
 * recorded at a cost of zero. A model with no row is now priced from
 * OpenRouter's public model list, so a new model is costed from its first
 * call. A row in the table still wins: it is how an operator sets a price that
 * differs from the list.
 *
 * The list is public and needs no key. It is fetched at most once an hour, and
 * a failed fetch is not retried for five minutes. A failure never fails a
 * model call: the price is then unknown, as before.
 */
import axios from 'axios';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import type { ModelPrice } from './pricingCatalog';

const LIST_TTL_MS = 60 * 60 * 1000;
const FAILURE_TTL_MS = 5 * 60 * 1000;

type PriceList = ReadonlyMap<string, ModelPrice>;

/** One entry of the list as OpenRouter documents it: prices are US dollars per token, as text. */
interface ListedModel {
  id?: unknown;
  pricing?: { prompt?: unknown; completion?: unknown };
}

/** The list as a map from model id to price per million tokens. Entries without two readable prices are left out. */
export function priceListFrom(body: unknown): Map<string, ModelPrice> {
  const data = (body as { data?: unknown })?.data;
  const out = new Map<string, ModelPrice>();
  if (!Array.isArray(data)) return out;
  for (const entry of data as ListedModel[]) {
    if (typeof entry?.id !== 'string') continue;
    const input = Number(entry.pricing?.prompt);
    const output = Number(entry.pricing?.completion);
    // A negative price is OpenRouter's marker for "varies" (its auto router).
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue;
    if (entry.pricing?.prompt === undefined || entry.pricing?.completion === undefined) continue;
    out.set(entry.id, Object.freeze({ inputPricePer1mUsd: input * 1_000_000, outputPricePer1mUsd: output * 1_000_000 }));
  }
  return out;
}

async function fetchPriceList(): Promise<PriceList> {
  const response = await axios.get<unknown>(`${config.openrouter.baseUrl}/models`, { timeout: 15000 });
  return priceListFrom(response.data);
}

/**
 * Where the list comes from. Tests run with no source unless they set one, so
 * no test reaches the network.
 */
export const openRouterPriceSource: { fetch: (() => Promise<PriceList>) | null } = {
  fetch: config.nodeEnv === 'test' ? null : fetchPriceList,
};

let cached: { list: PriceList; loadedAt: number; ttl: number } | null = null;
let inFlight: Promise<PriceList> | null = null;

async function currentList(now: number): Promise<PriceList> {
  if (cached && now - cached.loadedAt < cached.ttl) return cached.list;
  const source = openRouterPriceSource.fetch;
  if (!source) return new Map();
  if (!inFlight) {
    inFlight = source()
      .then((list) => {
        // An empty answer is treated as a failed fetch, so one bad response
        // does not blank every price for an hour.
        cached = list.size > 0 ? { list, loadedAt: Date.now(), ttl: LIST_TTL_MS } : { list: cached?.list ?? new Map(), loadedAt: Date.now(), ttl: FAILURE_TTL_MS };
        return cached.list;
      })
      .catch((err: unknown) => {
        const status = (err as { response?: { status?: number } })?.response?.status;
        logger.warn('cost-sidecar: could not read the OpenRouter price list', { http_status: status ?? null });
        // Keep the last good list, if there is one, rather than losing prices.
        cached = { list: cached?.list ?? new Map(), loadedAt: Date.now(), ttl: FAILURE_TTL_MS };
        return cached.list;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** OpenRouter's published price for a model id, or null when the list has none or cannot be read. Never throws. */
export async function openRouterLivePrice(model: string, now: number = Date.now()): Promise<ModelPrice | null> {
  if (!model) return null;
  try {
    return (await currentList(now)).get(model) ?? null;
  } catch {
    return null;
  }
}

/** For tests. */
export function _resetOpenRouterLivePrices(): void {
  cached = null;
  inFlight = null;
}
