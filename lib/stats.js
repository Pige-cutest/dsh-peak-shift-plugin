/**
 * @module dsh-peak-shift/stats
 * Token-cost savings estimation.
 *
 * The harness records token usage but no money: `assistant/message.usage`
 * carries `TokenUsage { inputTokens, outputTokens, cacheReadTokens?,
 * cacheWriteTokens? }`. This module applies the configured per-million price
 * table and peak/off-peak factors to estimate how much shifting a step from
 * peak to off-peak saved. It is an ESTIMATE for reporting, not a bill.
 */

/**
 * Money saved by running one step off-peak instead of on-peak.
 * @param {object|undefined} usage - provider-reported `TokenUsage`, or undefined.
 * @param {object} pricing - `{ perMillion: {input, cacheRead, cacheWrite, output}, peakFactor, offPeakFactor, model? }`.
 * @returns {number} estimated saved amount in the configured currency.
 */
export function computeSavings(usage, pricing) {
  if (!usage) return 0;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  if (input + output + cacheRead + cacheWrite <= 0) return 0;
  const perMillion = effectivePerMillion(pricing);
  const base =
    (input * perMillion.input +
      output * perMillion.output +
      cacheRead * perMillion.cacheRead +
      cacheWrite * perMillion.cacheWrite) /
    1e6;
  return base * Math.max(0, pricing.peakFactor - pricing.offPeakFactor);
}

/**
 * Official DeepSeek API price table (https://api-docs.deepseek.com/zh-cn/quick_start/pricing),
 * in CNY per million tokens at PEAK rates. Off-peak is officially half price,
 * which the savings formula expresses as `offPeakFactor: 0.5`.
 *
 * `input` is the cache-MISS price: dsh `TokenUsage` counts are disjoint
 * (`inputTokens` is uncached input only; cached input rides the separate
 * `cacheRead`/`cacheWrite` fields), matching the bill's 命中/未命中 split.
 * The current table bills no separate cache-write category, so it prices at 0.
 */
export const DEEPSEEK_PRICING = {
  flash: { currency: 'CNY', perMillion: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 } },
  pro: { currency: 'CNY', perMillion: { input: 9.0, cacheRead: 0.3, cacheWrite: 0, output: 27.0 } },
};

/**
 * Resolve the effective per-million price table: the official preset for the
 * selected model, or the custom table when `model` is `'custom'`.
 * @param {object} pricing - config pricing with optional `model`.
 * @returns {object} `{ input, cacheRead, cacheWrite, output }`.
 */
export function effectivePerMillion(pricing) {
  const preset = DEEPSEEK_PRICING[pricing.model];
  return (preset !== undefined ? preset.perMillion : pricing.perMillion) ?? DEEPSEEK_PRICING.flash.perMillion;
}

/** Fresh cumulative savings counters. */
export function createTotals() {
  return { shiftedRequests: 0, savedEstimate: 0 };
}

/**
 * Incremental fold of a session log into savings.
 *
 * The gate calls `noteDeferred` (defer mode) or `noteParked` (park mode) when
 * it shifts a step; `ingest` then attributes the step's real `usage` once it
 * runs at off-peak. Cursor-based, so repeated `ingest` calls are cheap.
 *
 * Matching rules:
 * - defer: an `assistant/message` at the recorded `turn/step`.
 * - park: a `user/message` whose id was parked marks its turn; the next
 *   `assistant/message` in that turn is the shifted one.
 */
export function createStatsTracker(pricing) {
  const deferredSteps = new Set();
  const parkedIds = new Set();
  let currentTurn;
  let parkedTurn;
  let cursor = 0;
  const totals = createTotals();

  // dsh user/message carries the message itself, without a turn number.
  // Its surrounding turn/start (or step/start) supplies the identity.
  function onEvent({ type, data }) {
    if (type === 'turn/start' || type === 'step/start') {
      currentTurn = data.turn;
    } else if (type === 'user/message' && parkedIds.delete(data.id)) {
      parkedTurn = data.turn ?? currentTurn;
    } else if (type === 'turn/end') {
      currentTurn = parkedTurn = undefined;
      for (const key of deferredSteps) {
        if (key.startsWith(`${data.turn}/`)) deferredSteps.delete(key);
      }
    } else if (type === 'assistant/message') {
      const deferred = deferredSteps.delete(`${data.turn}/${data.step}`);
      if (deferred || (parkedTurn !== undefined && parkedTurn === data.turn)) {
        parkedTurn = undefined;
        totals.shiftedRequests += 1;
        totals.savedEstimate += computeSavings(data.usage, pricing);
        return true;
      }
    }
    return false;
  }

  return {
    noteDeferred(turn, step) { deferredSteps.add(`${turn}/${step}`); },
    noteParked(messageIds) { for (const id of messageIds) parkedIds.add(id); },
    onEvent,
    ingest(events) {
      for (; cursor < events.length; cursor++) onEvent(events[cursor]);
    },
    get totals() { return totals; },
  };
}
