/**
 * A model the price table has no row for is priced from OpenRouter's own
 * published list. On 26 Nov 2026 the engine moved to two models with no row,
 * and every report after that was recorded at a cost of zero.
 *
 * Only the database and the list's source are replaced here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as poolMod from '../db/pool';
import { _resetPricingCache, computeCostUsd, getCallPricing } from '../services/telemetry/pricingCatalog';
import {
  _resetOpenRouterLivePrices,
  openRouterLivePrice,
  openRouterPriceSource,
  priceListFrom,
} from '../services/telemetry/openRouterLivePrices';

vi.mock('../db/pool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/pool')>()),
  adminQuery: vi.fn(),
}));
const adminQuery = poolMod.adminQuery as unknown as ReturnType<typeof vi.fn>;

const LIST = {
  data: [
    { id: 'moonshotai/kimi-k3.1-pro', pricing: { prompt: '0.000000253', completion: '0.0000081' } },
    { id: 'deepseek/deepseek-v4.1-flash-1017', pricing: { prompt: '0.00000002', completion: '0.0000002' } },
    { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
    { id: 'vendor/no-prices', pricing: {} },
    { pricing: { prompt: '0.1', completion: '0.1' } },
  ],
};

beforeEach(() => {
  adminQuery.mockReset();
  adminQuery.mockResolvedValue([]);
  _resetPricingCache();
  _resetOpenRouterLivePrices();
  openRouterPriceSource.fetch = null;
});

describe('reading the list', () => {
  it('turns per-token dollars into dollars per million tokens, and leaves out entries it cannot price', () => {
    const list = priceListFrom(LIST);
    expect([...list.keys()]).toEqual(['moonshotai/kimi-k3.1-pro', 'deepseek/deepseek-v4.1-flash-1017']);
    expect(list.get('moonshotai/kimi-k3.1-pro')?.inputPricePer1mUsd).toBeCloseTo(0.253, 6);
    expect(list.get('moonshotai/kimi-k3.1-pro')?.outputPricePer1mUsd).toBeCloseTo(8.1, 6);
    expect(priceListFrom('<html>').size).toBe(0);
    expect(priceListFrom(null).size).toBe(0);
  });
});

describe('pricing a call', () => {
  it('prices a model with no table row from the published list', async () => {
    openRouterPriceSource.fetch = async () => priceListFrom(LIST);
    const pricing = await getCallPricing({ model: 'moonshotai/kimi-k3.1-pro', provider: 'openrouter' });
    expect(pricing.known).toBe(true);
    expect(computeCostUsd(1_000_000, 1_000_000, pricing.price)).toBeCloseTo(8.353, 6);
  });

  it('prices it the same way when the call records no provider', async () => {
    openRouterPriceSource.fetch = async () => priceListFrom(LIST);
    expect((await getCallPricing({ model: 'deepseek/deepseek-v4.1-flash-1017' })).known).toBe(true);
  });

  it('uses the table row when there is one, and does not read the list', async () => {
    const source = vi.fn(async () => priceListFrom(LIST));
    openRouterPriceSource.fetch = source;
    adminQuery.mockResolvedValue([{ input_price_per_1m_usd: '1', output_price_per_1m_usd: '2' }]);
    const pricing = await getCallPricing({ model: 'moonshotai/kimi-k3.1-pro', provider: 'openrouter' });
    expect(pricing).toEqual({ price: { inputPricePer1mUsd: 1, outputPricePer1mUsd: 2 }, known: true });
    expect(source).not.toHaveBeenCalled();
  });

  it('never prices another provider\'s call from the OpenRouter list', async () => {
    openRouterPriceSource.fetch = async () => priceListFrom(LIST);
    const pricing = await getCallPricing({ model: 'moonshotai/kimi-k3.1-pro', provider: 'huggingface_inference' });
    expect(pricing.known).toBe(false);
  });

  it('leaves the price unknown when the list cannot be read or does not list the model', async () => {
    openRouterPriceSource.fetch = async () => {
      throw Object.assign(new Error('down'), { response: { status: 503 } });
    };
    expect((await getCallPricing({ model: 'moonshotai/kimi-k3.1-pro', provider: 'openrouter' })).known).toBe(false);
    _resetPricingCache();
    _resetOpenRouterLivePrices();
    openRouterPriceSource.fetch = async () => priceListFrom(LIST);
    expect((await getCallPricing({ model: 'vendor/unlisted', provider: 'openrouter' })).known).toBe(false);
  });
});

describe('a model neither source knows', () => {
  it('is reported once, not on every call and not never', async () => {
    const { logger } = await import('../utils/logger');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    openRouterPriceSource.fetch = async () => priceListFrom(LIST);
    await getCallPricing({ model: 'vendor/unlisted', provider: 'openrouter' });
    await getCallPricing({ model: 'vendor/unlisted', provider: 'openrouter' });
    const said = (warn.mock.calls as unknown as unknown[][]).filter((call) => call[0] === 'cost-sidecar: no price configured for model');
    expect(said).toHaveLength(1);
    expect(said[0][1]).toEqual({ model: 'vendor/unlisted' });
    warn.mockRestore();
  });
});

describe('fetching the list', () => {
  it('fetches once for many lookups, and again only after an hour', async () => {
    const source = vi.fn(async () => priceListFrom(LIST));
    openRouterPriceSource.fetch = source;
    const t0 = Date.now();
    await Promise.all([openRouterLivePrice('moonshotai/kimi-k3.1-pro', t0), openRouterLivePrice('deepseek/deepseek-v4.1-flash-1017', t0)]);
    await openRouterLivePrice('moonshotai/kimi-k3.1-pro', t0 + 59 * 60 * 1000);
    expect(source).toHaveBeenCalledTimes(1);
    await openRouterLivePrice('moonshotai/kimi-k3.1-pro', Date.now() + 61 * 60 * 1000);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good list when a later fetch fails', async () => {
    openRouterPriceSource.fetch = async () => priceListFrom(LIST);
    await openRouterLivePrice('moonshotai/kimi-k3.1-pro');
    openRouterPriceSource.fetch = async () => {
      throw new Error('down');
    };
    expect(await openRouterLivePrice('moonshotai/kimi-k3.1-pro', Date.now() + 61 * 60 * 1000)).not.toBeNull();
  });
});
