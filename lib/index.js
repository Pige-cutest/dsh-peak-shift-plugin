/**
 * @module dsh-peak-shift
 * Pause long-running dsh agents during DeepSeek peak-priced hours and resume
 * them at off-peak, saving token costs.
 *
 * Default window rule (DeepSeek billing): peak = Beijing time Mon–Fri
 * 09:00–12:00 and 14:00–18:00; everything else (including weekends) is the
 * off-peak half-price window.
 *
 * The plugin is dual-face: this Node half owns the gate; `lib/client.js` is
 * the browser half (a `dsh.client` web bundle) that registers the Plugins
 * settings page. Modern hosts also serve the task panel over Connection.
 *
 * ## Two settings generations
 *
 * dsh replaced its plugin-settings model, so this half installs whichever
 * control plane the running version provides (see `lib/compat.js`):
 *
 * - **Legacy (≤ 0.1.1-rc.2)** — `installSettingsSection` owns a section of
 *   `$DSH_HOME/settings.yaml`; the settings UI is a *flat* projection
 *   (`days` / `morning` / `afternoon` / `model`) and the live savings snapshot
 *   rides the section's `base` object.
 * - **Modern (≥ 0.1.7-rc.2, including 0.3.x)** — the plugin marks fields of its
 *   `Config` with `.volatile()`; the `settings` service projects them into a
 *   form keyed by the profile entry id, persists edits into the active
 *   profile's Cordis patch, and emits `settings/document-updated`. The form is
 *   *nested* (`windows.peak[]`, `pricing.model`).
 * - **Gap (0.1.2 – 0.1.6)** — neither API: the gate runs from the composition
 *   config and the settings UI is simply absent.
 *
 * Both generations write into one plain, mutable `live` view that the gate and
 * the per-agent runtimes read, so a single enforcement path serves all of them.
 */

import z from '@deepseek-ai/schemastery';
// Namespace import, never a named import: `installSettingsSection` is absent on
// modern dsh and a missing named export is an ESM link-time error.
import * as dshSettings from '@deepseek-ai/dsh-settings';
import { createWindowPolicy } from './windows.js';
import { PeakShiftRuntime } from './runtime.js';
import { registerPeakShiftTools } from './tools.js';
import { registerPeakShiftCommand } from './command.js';
import { loadPersistedTotals } from './state.js';
import { registerPanel } from './panel.js';
import {
  isModernSettings,
  optionalService,
  resolveNamespace,
  unwrapDeep,
  volatileField,
} from './compat.js';

/** Cordis function-plugin name used by loader diagnostics. */
export const name = 'peak-shift';
/** Services required before this plugin loads. `goals`/`settings`/`commands` stay optional. */
export const inject = ['agents', 'sessions', 'tools', 'timer'];

/** Legacy settings installer, present only on dsh ≤ 0.1.1-rc.2. */
const installSettingsSection = typeof dshSettings?.installSettingsSection === 'function'
  ? dshSettings.installSettingsSection
  : undefined;

const DEFAULT_WINDOWS = {
  zone: 'Asia/Shanghai',
  peak: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], ranges: ['09:00-12:00', '14:00-18:00'] }],
};

/**
 * The legacy hot-reloaded user-settings namespace: `$DSH_HOME/settings.yaml`
 * section `peak-shift` is the single shared backend for the `/peak-shift`
 * command, the model tools, and the web settings card.
 *
 * The window fields are a flat, UI-editable projection of `config.windows`
 * (first peak entry's first two ranges plus its weekday list); saving any of
 * them from the card rebuilds the live policy from the flat shape.
 *
 * On modern dsh this schema is unused — the `Config` volatile fields below are
 * the form instead.
 */
export const SETTINGS_NAMESPACE = 'peak-shift';
const SETTINGS_SCHEMA = z.object({
  enabled: z.boolean().default(true),
  leadMinutes: z.number().min(0).default(5),
  days: z.array(z.string()).default(DEFAULT_WINDOWS.peak[0].days),
  morning: z.string().default(DEFAULT_WINDOWS.peak[0].ranges[0]),
  afternoon: z.string().default(DEFAULT_WINDOWS.peak[0].ranges[1]),
  // Which official price table the savings estimate bills against.
  model: z.union([z.const('flash'), z.const('pro'), z.const('custom')]).default('flash'),
  // Control channel from the web card: `resume:<agentId>` or `resume-all`.
  // The host executes a changed value once and clears the field again.
  commands: z.string().default(''),
});

/** Empty savings snapshot; the live object lives on the legacy settings `base`. */
function freshStats(currency) {
  return {
    shiftedRequests: 0,
    savedEstimate: 0,
    currency,
    window: 'off-peak',
    nextPeakAt: '',
    nextOffPeakAt: '',
    updatedAt: 0,
  };
}

/**
 * Seed the legacy namespace `base` from the composed config. This object is
 * passed to `installSettingsSection` as the base layer and kept for the whole
 * plugin lifetime: `refreshStats` replaces `base.stats` in place so every
 * later settings describe read carries current numbers.
 */
function deriveSettingsBase(live) {
  const entry = live.windows.peak[0] ?? {};
  const ranges = entry.ranges ?? [];
  return {
    enabled: live.enabled !== false,
    leadMinutes: live.leadMinutes,
    days: [...(entry.days ?? [])],
    morning: ranges[0] ?? '',
    afternoon: ranges[1] ?? '',
    model: live.pricing.model,
    commands: '',
    stats: freshStats(live.pricing.currency),
    agents: [],
  };
}

/**
 * Schemastery validation for {@link Config}.
 *
 * The fields the settings page edits carry `.volatile()` on dsh ≥ 0.1.7-rc.2
 * (which makes them live-editable without a plugin remount) and stay plain on
 * older schemastery, where `volatileField` is a no-op. Non-volatile fields
 * (targets / enforcement / mode / startPolicy / poll timing) are composition
 * only — edit them in the profile's `cordis.patch.yml`.
 */
export const Config = z.object({
  enabled: volatileField(z.boolean().default(true)),
  targets: z.array(z.union([
    z.const('goal'),
    z.const('headless'),
    z.const('subagent'),
    z.const('interactive'),
  ])).default(['goal']),
  windows: volatileField(z.object({
    zone: z.string().default(DEFAULT_WINDOWS.zone),
    peak: z.array(z.object({
      days: z.array(z.string()).default([]),
      ranges: z.array(z.string()).default([]),
    })).default(DEFAULT_WINDOWS.peak),
  }).default(DEFAULT_WINDOWS)),
  leadMinutes: volatileField(z.number().min(0).default(5)),
  enforcement: z.union([z.const('gate'), z.const('cancel')]).default('gate'),
  mode: z.union([z.const('park'), z.const('defer'), z.const('off')]).default('park'),
  pricing: volatileField(z.object({
    // Which official DeepSeek price table to bill the estimate against
    // (lib/stats.js DEEPSEEK_PRICING); 'custom' uses `perMillion` verbatim.
    model: z.union([z.const('flash'), z.const('pro'), z.const('custom')]).default('flash'),
    currency: z.string().default('CNY'),
    perMillion: z.object({
      input: z.number().default(2),
      cacheRead: z.number().default(0.04),
      cacheWrite: z.number().default(0),
      output: z.number().default(8),
    }).default({}),
    peakFactor: z.number().default(1),
    offPeakFactor: z.number().default(0.5),
  }).default({})),
  startPolicy: z.union([z.const('park'), z.const('run')]).default('park'),
  pollIntervalMs: z.number().min(1000).default(30000),
  stateDir: z.string().default(''),
  /**
   * Settings namespace (profile entry id) the modern control plane addresses.
   * Empty = derive from the loader entry id, then fall back to `peak-shift`.
   * Only needed when this plugin is mounted under a non-default entry id.
   */
  settingsNamespace: z.string().default(''),
  /**
   * Control channel from the web card: `resume:<agentId>` or `resume-all` on
   * both generations. The host executes a changed value once and clears it.
   */
  commands: volatileField(z.string().default('')),
});

/** Install peak-shift for agents published after this plugin loads. */
export function apply(ctx, config) {
  /**
   * Plain, mutable view of everything the gate reads.
   *
   * `config` cannot serve this role directly: on modern dsh its `volatile()`
   * fields arrive as frozen `{ get }` references and a profile-patch edit must
   * not require a plugin remount. Both control planes therefore merge resolved
   * values into this object in place, and runtimes hold the same reference.
   */
  const live = {
    ...unwrapDeep({
      enabled: config.enabled,
      leadMinutes: config.leadMinutes,
      windows: config.windows,
      pricing: config.pricing,
    }),
    commands: unwrapDeep(config.commands) ?? '',
    // Plain composition fields — never settings-managed, read straight through.
    targets: config.targets,
    enforcement: config.enforcement,
    mode: config.mode,
    startPolicy: config.startPolicy,
    pollIntervalMs: config.pollIntervalMs,
    stateDir: config.stateDir,
  };
  if (live.windows === undefined || live.windows === null) live.windows = { ...DEFAULT_WINDOWS };
  if (live.pricing === undefined || live.pricing === null) live.pricing = {};

  let policy = createWindowPolicy(live.windows);
  live.enabled = live.enabled !== false;
  const runtimes = new Map();
  const bySession = new Map();

  // The settings namespace: the legacy section name and the modern profile
  // entry id are the same string for the shipped `cordis.patch.yml`.
  let settingsService = optionalService(ctx, 'settings');
  const modern = isModernSettings(settingsService);
  const settingsNs = modern || !installSettingsSection ? resolveNamespace(ctx, config) : SETTINGS_NAMESPACE;

  // ── master switch + window overrides (settings-backed, hot-reloaded) ─────
  // `state.enabled` is the single source of truth for whether peak-shift acts
  // at all. It is seeded from the composition config and updated live from the
  // active control plane; `/peak-shift`, the peak_shift_* tools, the web
  // settings page, and direct settings edits all converge here.
  const state = { enabled: live.enabled };
  const controller = {
    snapshot: refreshStats,
    isEnabled: () => state.enabled,
    async setEnabled(value) {
      state.enabled = value !== false;
      live.enabled = state.enabled;
      await applyEnabledState();
      if (settingsService && settingsService.writable) {
        try {
          await settingsService.update(settingsNs, { enabled: state.enabled });
        } catch (error) {
          ctx.logger.warn(`peak-shift: could not persist settings toggle: ${error?.message ?? String(error)}`);
        }
      }
    },
  };

  /** When the master switch turns off, never strand a paused task. */
  async function applyEnabledState() {
    await Promise.allSettled([...runtimes.values()].map(async ({ runtime }) => {
      if (runtime.isPaused() && runtime.override !== 'force-paused' && !runtime.shouldBlock(Date.now())) {
        await runtime.enterOffPeak().catch((error) => {
          ctx.logger.warn(`peak-shift: resume after settings change failed for ${runtime.agent.id}: ${error?.message ?? String(error)}`);
        });
      }
    }));
  }

  /** Modern forms carry the full schedule. Legacy edits project its first two ranges. */
  function rebuildWindows(resolved) {
    let windows = resolved.windows;
    if (windows === undefined) {
      if (!('days' in resolved || 'morning' in resolved || 'afternoon' in resolved)) return;
      const [entry, ...rest] = live.windows.peak;
      const ranges = [resolved.morning, resolved.afternoon, ...(entry?.ranges ?? []).slice(2)]
        .map((range) => String(range ?? '').trim()).filter(Boolean);
      windows = { ...live.windows, peak: [{ days: resolved.days ?? [], ranges }, ...rest] };
    }
    try {
      const nextPolicy = createWindowPolicy(windows);
      nextPolicy.isPeak(Date.now()); // validate the time zone before installing
      live.windows = windows;
      policy = nextPolicy;
      for (const { runtime } of runtimes.values()) {
        runtime.policy = nextPolicy;
        runtime._armResumeTimer();
      }
    } catch (error) {
      ctx.logger.warn(`peak-shift: ignoring invalid window settings (${error?.message ?? String(error)})`);
    }
  }

  /** Merge one resolved settings snapshot (either generation's shape) into `live`. */
  function applyResolved(resolved) {
    if (resolved === undefined || resolved === null || typeof resolved !== 'object') return;
    if ('enabled' in resolved) state.enabled = resolved.enabled !== false;
    live.enabled = state.enabled;

    const lead = Number(resolved.leadMinutes);
    if (Number.isFinite(lead) && lead >= 0) live.leadMinutes = lead;

    // Keep the pricing object's identity for already-running stats trackers.
    if (resolved.pricing) Object.assign(live.pricing, resolved.pricing);
    const model = resolved.model;
    if (model === 'flash' || model === 'pro' || model === 'custom') live.pricing.model = model;

    if (typeof resolved.commands === 'string') live.commands = resolved.commands;

    rebuildWindows(resolved);
  }

  /** React to any control-plane change: switch, windows, price table, commands. */
  function onSettingsChange(resolved) {
    if (!resolved) return;
    applyResolved(unwrapDeep(resolved));
    // A schedule edit can also move paused agents into off-peak.
    void applyEnabledState();
    runCommand(live.commands);
  }

  // ── control channel: one-shot commands from the web card ──────────────────
  // The card writes `resume:<agentId>` or `resume-all` into the `commands`
  // field; the watcher executes a CHANGED value once and clears the field.
  // The first resolved value after mount is consumed without executing, so a
  // command stranded in the settings document by a crash is never replayed.
  let lastCommand = '';
  let firstResolve = true;

  async function resume(id) {
    const selected = [...runtimes.values()].filter(({ runtime }) => id === undefined || runtime.agent.id === id);
    if (id !== undefined && !selected.length) throw new Error('Task is no longer active');
    await Promise.all(selected.map(({ runtime }) => runtime.manualResume()));
  }

  function runCommand(raw) {
    const cmd = typeof raw === 'string' ? raw.trim() : '';
    if (firstResolve) {
      firstResolve = false;
      lastCommand = cmd;
      return;
    }
    if (cmd === lastCommand) return;
    lastCommand = cmd;
    if (!settingsService?.writable || (cmd !== 'resume-all' && !/^resume:.+/.test(cmd))) return;
    void resume(cmd === 'resume-all' ? undefined : cmd.slice(7)).catch((error) => {
      ctx.logger.warn(`peak-shift: command ${JSON.stringify(cmd)} failed: ${error?.message ?? String(error)}`);
    }).then(() => {
      // Consume the command so it does not sit in the user document. When
      // settings are read-only the value stays, and lastCommand keeps
      // ignoring re-reads of the same string until it changes.
      if (settingsService?.writable && lastCommand === cmd) {
        Promise.resolve(settingsService.update(settingsNs, { commands: '' })).then(() => {
          if (lastCommand === cmd) lastCommand = '';
        }).catch(() => {});
      }
    });
  }

  // ── shared live snapshot ────────────────────────────────
  // Per-agent last-known totals: a disposed agent keeps its contribution
  // visible, and a recreated session (sidecar-restored totals) overwrites its
  // own row instead of double-counting. Seeded from the sidecar directory at
  // mount, so the aggregate survives process restarts even for sessions that
  // never return.
  const lastTotals = loadPersistedTotals(live.stateDir);
  let legacyBase;

  function remember(runtime) {
    const { shiftedRequests: shifted, savedEstimate: saved } = runtime.stats.totals;
    lastTotals.set(runtime.agent.id, { shifted, saved });
  }

  /** Publish only task metadata. Held messages never cross the panel channel. */
  function refreshStats() {
    for (const { runtime } of runtimes.values()) remember(runtime);
    let shiftedRequests = 0;
    let savedEstimate = 0;
    for (const entry of lastTotals.values()) {
      shiftedRequests += entry.shifted;
      savedEstimate += entry.saved;
    }
    const desc = policy.describe(Date.now());
    const stats = {
      shiftedRequests,
      savedEstimate: Math.round(savedEstimate * 100) / 100,
      currency: live.pricing.currency,
      window: desc.window,
      nextPeakAt: desc.nextPeakAt === undefined ? '' : new Date(desc.nextPeakAt).toISOString(),
      nextOffPeakAt: desc.nextOffPeakAt === undefined ? '' : new Date(desc.nextOffPeakAt).toISOString(),
      updatedAt: Date.now(),
    };
    // Live agents only: disposed runtimes are not resumable from the panel.
    const agents = [...runtimes.values()].map(({ runtime }) => ({
      id: runtime.agent.id,
      paused: runtime.isPaused(),
      manual: runtime.override === 'force-paused',
      reason: runtime.pauseReason ?? '',
      pausedAt: runtime.pausedAt ?? 0,
      park: runtime.parkQueue.length,
      shiftedRequests: runtime.stats.totals.shiftedRequests,
      savedEstimate: Math.round(runtime.stats.totals.savedEstimate * 100) / 100,
    }));
    if (legacyBase) Object.assign(legacyBase, { stats, agents });
    return { stats, agents };
  }

  // ── install whichever settings control plane this dsh version provides ────
  if (modern || !installSettingsSection) {
    ctx.inject(['settings'], (child) => {
      if (!isModernSettings(child.settings)) return;
      settingsService = child.settings;
      installModernSettings(child, settingsService, settingsNs);
    });
    registerPanel(ctx, settingsNs, refreshStats, resume, () => settingsService?.writable === true);
  } else {
    installLegacySettings();
  }

  function installModernSettings(child, settings, ns) {
    const read = () => {
      try {
        const rows = settings.describe();
        const row = Array.isArray(rows) ? rows.find((candidate) => candidate?.ns === ns) : undefined;
        return row?.value;
      } catch (error) {
        ctx.logger.warn(`peak-shift: settings read failed: ${error?.message ?? String(error)}`);
        return undefined;
      }
    };
    // This entry ships its own page, so the settings service must not
    // auto-generate one from the schema.
    try {
      child.effect(() => settings.configure({ auto: false }, ctx.fiber), 'peak-shift: settings presentation');
    } catch (error) {
      ctx.logger.warn(`peak-shift: settings presentation configure failed: ${error?.message ?? String(error)}`);
    }
    child.on('settings/document-updated', (changed) => {
      if (changed !== ns) return;
      onSettingsChange(read());
    });
    // Seed `live` from the current form before any agent exists, so the very
    // first gate decision already reflects the persisted settings.
    onSettingsChange(read() ?? { commands: live.commands });
  }

  function installLegacySettings() {
    const base = deriveSettingsBase(live);
    live.enabled = base.enabled !== false;
    state.enabled = live.enabled;
    legacyBase = base;
    let settingsSource = () => base;
    installSettingsSection(ctx, SETTINGS_NAMESPACE, SETTINGS_SCHEMA, base, {
      setSource(thunk) { settingsSource = thunk; },
      onChange() { onSettingsChange(settingsSource() ?? base); },
    });
  }

  registerPeakShiftCommand(ctx, controller);

  ctx.on('agent/created', ({ agent }) => {
    if (runtimes.has(agent)) return;
    // Fail-safe: any peak-shift setup error is contained and logged so agent
    // creation / publication is never broken by this plugin.
    let runtime;
    try {
      const goals = optionalService(ctx, 'goals');
      const headless = optionalService(ctx, 'headlessStartup') !== undefined;
      runtime = new PeakShiftRuntime(ctx, live, agent, goals, policy, { headless }, controller);
    } catch (error) {
      ctx.logger.warn(`peak-shift: could not create runtime for ${agent.id}: ${error?.message ?? String(error)}`);
      return;
    }
    const restore = () => Promise.resolve().then(() => runtime.onSessionStart()).catch((error) => {
      ctx.logger.warn(`peak-shift: restore failed for ${agent.id}: ${error.message}`);
    });
    const legacyStart = installSettingsSection && !modern;
    let cleanup;
    try {
      cleanup = agent.ctx.effect(() => {
        const disposers = [];
        try {
          disposers.push(agent.ctx.on('agent/pre-step', (payload, next) => {
            return runtime.gate(payload, next);
          }, { prepend: true }));
          if (legacyStart) disposers.push(agent.ctx.on('agent/session-start', restore));
          disposers.push(registerPeakShiftTools(ctx, agent, runtime));
        } catch (error) {
          ctx.logger.warn(`peak-shift: partial setup for ${agent.id}: ${error?.message ?? String(error)}`);
        }
        return () => {
          for (const dispose of [...disposers].reverse()) {
            try {
              dispose();
            } catch {
              /* already disposed */
            }
          }
          return runtime.dispose();
        };
      }, 'peak-shift.runtime()');
    } catch (error) {
      ctx.logger.warn(`peak-shift: could not attach runtime for ${agent.id}: ${error?.message ?? String(error)}`);
      return;
    }
    runtimes.set(agent, { runtime, cleanup });
    bySession.set(agent.session, runtime);
    // Modern dsh no longer emits agent/session-start.
    if (!legacyStart && runtime.isPaused()) void restore();
  });

  ctx.on('session/event', (session, event) => {
    try {
      bySession.get(session)?.onEvent(event);
    } catch (error) {
      ctx.logger.warn(`peak-shift: accounting failed: ${error.message}`);
    }
  });

  ctx.on('agent/disposed', ({ agent }) => {
    const entry = runtimes.get(agent);
    if (entry !== undefined) {
      remember(entry.runtime);
      bySession.delete(agent.session);
      runtimes.delete(agent);
      if (legacyBase) refreshStats();
      Promise.resolve(entry.cleanup()).catch(() => {});
    }
  });

  if (legacyBase) refreshStats();
  const stopPoll = ctx.interval(() => poll(), live.pollIntervalMs);
  function poll() {
    const now = Date.now();
    for (const { runtime } of runtimes.values()) {
      try {
        if (runtime.shouldBlock(now)) {
          runtime._enterPause().catch((error) => {
            ctx.logger.warn(`peak-shift: pause failed for ${runtime.agent.id}: ${error?.message ?? String(error)}`);
          });
        } else if (runtime.isPaused() && runtime.override !== 'force-paused') {
          runtime.enterOffPeak().catch((error) => {
            ctx.logger.warn(`peak-shift: resume failed for ${runtime.agent.id}: ${error?.message ?? String(error)}`);
          });
        }
      } catch (error) {
        ctx.logger.warn(`peak-shift: poll failed for ${runtime.agent.id}: ${error?.message ?? String(error)}`);
      }
    }
    if (legacyBase) refreshStats();
  }

  ctx.effect(() => async () => {
    stopPoll();
    const entries = [...runtimes.values()];
    runtimes.clear();
    bySession.clear();
    await Promise.allSettled(entries.map((entry) => Promise.resolve(entry.cleanup())));
  });
}
