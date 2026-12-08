/**
 * Pricing catalog — model id → (input USD/1M, output USD/1M).
 *
 * Reads from the `model_pricing` table seeded by migration 030.
 * Caches lookups in-process for 60 seconds. Pricing edits in the
 * table do not require a redeploy — they propagate within one TTL.
 *
 * Per Cursor rule 25 (I-5): models not in the table resolve to (0, 0)
 * and we log at WARN. The agent_executions row is still written so
 * operators see "we used model X 14,200 tokens but no price configured."
 *
 * Per Cursor rule 25 (I-6): on Postgres 42P01 (relation does not exist
 * — migration 030 not yet applied), we return (0, 0) silently. Deploy-skew
 * during rollout is a known-tolerable state.
 */
import { adminQuery } from '../../db/pool';
import { logger } from '../../utils/logger';
import { openRouterLivePrice } from './openRouterLivePrices';

export interface ModelPrice {
  readonly inputPricePer1mUsd: number;
  readonly outputPricePer1mUsd: number;
}

interface CacheEntry {
  price: ModelPrice;
  loadedAt: number;
}

const ZERO_PRICE: ModelPrice = Object.freeze({
  inputPricePer1mUsd: 0,
  outputPricePer1mUsd: 0,
});

const TTL_MS = 60_000;
const cache = new Map<string, CacheEntry>();
const unknownModelsLogged = new Set<string>();

/** Says once per process, per model, that a model's calls are being recorded with no price. */
function warnUnknownModelOnce(model: string): void {
  if (unknownModelsLogged.has(model)) return;
  unknownModelsLogged.add(model);
  logger.warn('cost-sidecar: no price configured for model', { model });
}

/**
 * Look up the current price for a model. Best-effort and non-throwing.
 *
 * Cache hit if loaded within TTL. Cache miss queries the active row in
 * `model_pricing` (effective_until IS NULL, latest effective_from).
 *
 * @param model — exact model id as returned by ModelCallResult.model.
 */
export async function getModelPrice(model: string): Promise<ModelPrice> {
  if (!model) return ZERO_PRICE;

  const cached = cache.get(model);
  if (cached && Date.now() - cached.loadedAt < TTL_MS) {
    return cached.price;
  }

  try {
    const rows = await adminQuery<{
      input_price_per_1m_usd: string;
      output_price_per_1m_usd: string;
    }>(
      `SELECT input_price_per_1m_usd, output_price_per_1m_usd
         FROM model_pricing
        WHERE model = $1 AND effective_until IS NULL
        ORDER BY effective_from DESC
        LIMIT 1`,
      [model]
    );

    if (rows.length === 0) {
      warnUnknownModelOnce(model);
      cache.set(model, { price: ZERO_PRICE, loadedAt: Date.now() });
      return ZERO_PRICE;
    }

    const price: ModelPrice = Object.freeze({
      inputPricePer1mUsd: Number(rows[0].input_price_per_1m_usd),
      outputPricePer1mUsd: Number(rows[0].output_price_per_1m_usd),
    });
    cache.set(model, { price, loadedAt: Date.now() });
    return price;
  } catch (err) {
    // Migration 030 not yet applied — deploy-skew tolerance per rule 13.
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === '42P01') {
      logger.debug('cost-sidecar: model_pricing table missing (migration 030 pending)');
      cache.set(model, { price: ZERO_PRICE, loadedAt: Date.now() });
      return ZERO_PRICE;
    }
    // Any other error: log at DEBUG and continue with zero price.
    // We do NOT want a transient DB hiccup to escalate to ERROR-level
    // noise; the row is still written via emitCallTelemetry with the
    // cached price (or zero) and the operator can backfill.
    logger.debug('cost-sidecar: pricing lookup failed', { model, err });
    cache.set(model, { price: ZERO_PRICE, loadedAt: Date.now() });
    return ZERO_PRICE;
  }
}

/**
 * The active price row for a key, or `null` when the table has none (or cannot
 * be read). Unlike `getModelPrice`, a missing row is not logged: the caller
 * has a published price to use instead.
 */
async function findActivePrice(key: string): Promise<ModelPrice | null> {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.loadedAt < TTL_MS) {
    return cached.price === ZERO_PRICE ? null : cached.price;
  }
  try {
    const rows = await adminQuery<{
      input_price_per_1m_usd: string;
      output_price_per_1m_usd: string;
    }>(
      `SELECT input_price_per_1m_usd, output_price_per_1m_usd
         FROM model_pricing
        WHERE model = $1 AND effective_until IS NULL
        ORDER BY effective_from DESC
        LIMIT 1`,
      [key]
    );
    if (rows.length === 0) {
      cache.set(key, { price: ZERO_PRICE, loadedAt: Date.now() });
      return null;
    }
    const price: ModelPrice = Object.freeze({
      inputPricePer1mUsd: Number(rows[0].input_price_per_1m_usd),
      outputPricePer1mUsd: Number(rows[0].output_price_per_1m_usd),
    });
    cache.set(key, { price, loadedAt: Date.now() });
    return price;
  } catch (err) {
    logger.debug('cost-sidecar: provider pricing lookup failed', { key, err });
    cache.set(key, { price: ZERO_PRICE, loadedAt: Date.now() });
    return null;
  }
}

/**
 * The price of one model call, by the provider that answered it (RJ-021).
 *
 * An OpenRouter call is priced from the `model_pricing` row for the model id,
 * and when the table has no row for it, from OpenRouter's own published price,
 * read live.
 *
 * Anthropic, NVIDIA and Together (RJ-024) calls are priced, in order, from:
 *   1. the `model_pricing` row keyed `<provider>:<model id>`, when an operator
 *      has added one (a price change then needs no deploy);
 *   2. the provider's published price carried on the call result;
 *   3. the row for the bare model id, as for any other model.
 * The provider is part of the key because two providers can publish the same
 * model id at different prices, and a free NVIDIA call must not be costed at
 * a paid provider's price for a model of the same name.
 *
 * A Hugging Face Inference call is priced from the row keyed
 * `huggingface_inference:<hub id>`, then the row for the bare hub id. When
 * neither exists the price is unknown and is recorded as unknown
 * (`known: false`, zero in the price columns, a warning logged once): the
 * price another provider charges for the same model is never used in its
 * place (RJ-025 repair). Hugging Face publishes no single price for a model,
 * because the host it picks sets the price.
 */
export interface CallPricing {
  price: ModelPrice;
  /** False when no price was found for the provider that answered. The price columns then hold zero, which means unknown, not free. */
  known: boolean;
}

export async function getCallPricing(args: {
  model: string;
  provider?: string | null;
  listPrice?: ModelPrice | null;
}): Promise<CallPricing> {
  if (args.provider === 'anthropic' || args.provider === 'nvidia' || args.provider === 'together') {
    const row = await findActivePrice(`${args.provider}:${args.model}`);
    if (row) return { price: row, known: true };
    if (args.listPrice) return { price: args.listPrice, known: true };
  }
  if (args.provider === 'huggingface_inference') {
    const row = await findActivePrice(`huggingface_inference:${args.model}`);
    if (row) return { price: row, known: true };
  }
  // A call OpenRouter answered, for a model the table has no row for, is
  // priced from OpenRouter's own published list (openRouterLivePrices.ts).
  // The table row still wins when there is one.
  if (!args.provider || args.provider === 'openrouter') {
    const row = await findActivePrice(args.model);
    if (row) return { price: row, known: true };
    const live = await openRouterLivePrice(args.model);
    if (live) return { price: live, known: true };
    // Neither source knows the model. Said here, because the table lookup
    // above has already cached the miss and `getModelPrice` would return it
    // without reaching its own warning (Codex review, PR #299).
    warnUnknownModelOnce(args.model);
    return { price: ZERO_PRICE, known: false };
  }
  const price = await getModelPrice(args.model);
  return { price, known: price !== ZERO_PRICE };
}

/** The price only; see `getCallPricing`. */
export async function getCallPrice(args: {
  model: string;
  provider?: string | null;
  listPrice?: ModelPrice | null;
}): Promise<ModelPrice> {
  return (await getCallPricing(args)).price;
}

/**
 * Compute cost for a given usage tuple. Pure function — no side effects.
 *
 * cost = (inputTokens / 1e6) * inputPrice + (outputTokens / 1e6) * outputPrice
 */
export function computeCostUsd(
  inputTokens: number,
  outputTokens: number,
  price: ModelPrice
): number {
  const inCost = (inputTokens / 1_000_000) * price.inputPricePer1mUsd;
  const outCost = (outputTokens / 1_000_000) * price.outputPricePer1mUsd;
  return inCost + outCost;
}

/**
 * Test helper — clears the cache. Do not call in production code paths.
 * @internal
 */
export function _resetPricingCache(): void {
  cache.clear();
  unknownModelsLogged.clear();
}
