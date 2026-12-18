/**
 * Browser-half tests: the hand-written client bundle loads in the lazy-CJS
 * factory format, registers the keyed Plugins-settings card, and its
 * component renders and stages edits correctly under a minimal React stub.
 */

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { suite, assert } from './helpers.mjs';

/** Evaluate lib/client.js in a sandbox and capture the module registration. */
function loadBundleEntry(globals = {}) {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const captured = [];
  const sandbox = { console, ...globals, window: { __ModuleLoader__: { load(entry) { captured.push(entry); } } } };
  vm.runInNewContext(source, sandbox);
  assert(captured.length === 1, 'one module registration');
  return captured[0];
}

/** Minimal React: element trees + per-render hook slots + re-render on setState. */
function makeReactStub() {
  const hookStore = [];
  let index = 0;
  const rerenders = new Set();
  const react = {
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== true),
      };
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    useMemo(factory) {
      index += 1; // reserve the slot; the stub recomputes on every render
      return factory();
    },
    useRef(initial) {
      const slot = index++;
      if (!(slot in hookStore)) hookStore[slot] = { current: initial };
      return hookStore[slot];
    },
    useId() {
      index += 1;
      return 'stub-id';
    },
    useState(initial) {
      const slot = index++;
      if (!(slot in hookStore)) hookStore[slot] = typeof initial === 'function' ? initial() : initial;
      return [hookStore[slot], (value) => {
        hookStore[slot] = typeof value === 'function' ? value(hookStore[slot]) : value;
        for (const rerender of rerenders) rerender();
      }];
    },
    useEffect() {
      index += 1; // reserve the slot; effects are not exercised here
    },
  };
  return { react, rerenders, beginRender: () => { index = 0; } };
}

/** Collect matching nodes/texts from a stub element tree, depth-first. */
function collect(node, pred, out = []) {
  if (node !== null && typeof node === 'object') {
    if (pred(node)) out.push(node);
    for (const child of node.children ?? []) collect(child, pred, out);
  } else if (pred(node)) {
    out.push(node);
  }
  return out;
}

const elements = (tree, type) => collect(tree, (node) => node !== null && typeof node === 'object' && node.type === type);
const textsOf = (tree) => collect(tree, (node) => typeof node === 'string' || typeof node === 'number').map(String);

/** A mock browser-plugin context capturing slot registrations. */
function makeBrowserCtx(scope, mirror) {
  const registrations = [];
  const localeCalls = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    locale: {
      register(ns, dicts) {
        localeCalls.push({ ns, langs: Object.keys(dicts) });
        return () => {};
      },
      bind() {
        return (key) => key; // identity: copy keys appear as literal text
      },
    },
    settingsScope: {
      bind() { return scope; },
      describe() { return mirror; },
    },
    slots: {
      inject(slotName, registrar) {
        if (slotName !== 'settings.plugin.item') return;
        const result = registrar();
        if (result !== null && typeof result === 'object' && typeof result.next === 'function') {
          for (const registration of result) registrations.push(registration);
        } else {
          registrations.push(result);
        }
      },
      register(options, component) {
        return { options, component };
      },
    },
  };
  return { ctx, registrations, localeCalls };
}

const READY_SNAPSHOT = Object.freeze({
  status: 'ready',
  writable: true,
  revision: 3,
  value: Object.freeze({
    enabled: true,
    leadMinutes: 5,
    days: Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri']),
    morning: '09:00-12:00',
    afternoon: '14:00-18:00',
    model: 'flash',
  }),
  user: Object.freeze({}),
  base: Object.freeze({
    stats: Object.freeze({
      shiftedRequests: 9,
      savedEstimate: 12.34,
      currency: 'USD',
      window: 'peak',
      nextPeakAt: '',
      nextOffPeakAt: '2026-08-24T05:00:00.000Z',
      updatedAt: 1,
    }),
    agents: Object.freeze([
      Object.freeze({
        id: 'session-panel-a',
        paused: true,
        manual: false,
        reason: '',
        pausedAt: 1,
        park: 2,
        shiftedRequests: 3,
        savedEstimate: 0.4,
      }),
      Object.freeze({
        id: 'session-panel-b',
        paused: false,
        manual: false,
        reason: '',
        pausedAt: 0,
        park: 0,
        shiftedRequests: 6,
        savedEstimate: 11.94,
      }),
    ]),
  }),
});

/** A scope stub recording set/unset writes against a replaceable snapshot. */
function makeScope(initialSnapshot) {
  let snapshot = initialSnapshot;
  const listeners = new Set();
  const writes = [];
  return {
    scope: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      set(field, value) { writes.push(['set', field, value]); return Promise.resolve(); },
      unset(field) { writes.push(['unset', field]); return Promise.resolve(); },
    },
    mirror: { load() { writes.push(['describe-load']); return Promise.resolve(); } },
    writes,
    setSnapshot(next) {
      snapshot = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

/**
 * Mock browser-plugin context for the MODERN generation (dsh ≥ 0.1.7-rc.2):
 * a `configForms`-shaped service plus the `settings.plugins.tab` slot.
 */
function makeModernBrowserCtx(snapshot, namespace = 'peak-shift', slot = 'settings.plugins.tab') {
  const registrations = [];
  const ops = [];
  const formState = {
    snapshot,
    listeners: new Set(),
    requestedNs: undefined,
    lastRevision: undefined,
  };
  const form = {
    getSnapshot: () => formState.snapshot,
    subscribe(listener) {
      formState.listeners.add(listener);
      return () => formState.listeners.delete(listener);
    },
    set(field, value) { ops.push({ op: 'set', path: [field], value }); return Promise.resolve(true); },
    unset(field) { ops.push({ op: 'unset', path: [field] }); return Promise.resolve(true); },
    mutate(next, revision) {
      for (const op of next) ops.push(op);
      formState.lastRevision = revision;
      return Promise.resolve(true);
    },
  };
  const describeFace = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      hasDocument: true,
      view: {
        namespaces: [{
          ns: namespace,
          schema: { dict: { enabled: {}, leadMinutes: {}, windows: {}, pricing: {}, commands: {} } },
          value: snapshot.value,
        }],
      },
    }),
    subscribe() { return () => {}; },
    ensure() { return Promise.resolve(); },
  };
  const configForms = {
    describe: () => describeFace,
    get(id) {
      formState.requestedNs = id;
      return form;
    },
  };
  const ctx = {
    effect(fn) {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    locale: {
      register() { return () => {}; },
      bind() { return (key) => key; },
    },
    slots: {
      inject(slotName, registrar) {
        if (slotName !== slot) return;
        const result = registrar();
        if (result !== null && typeof result === 'object' && typeof result.next === 'function') {
          for (const registration of result) registrations.push(registration);
        } else {
          registrations.push(result);
        }
      },
      register(options, component) {
        return { options, component };
      },
    },
    configForms,
  };
  return { ctx, registrations, ops, formState };
}

/** The nested form value the modern Config projection produces. */
const MODERN_SNAPSHOT = Object.freeze({
  status: 'ready',
  writable: true,
  revision: 7,
  value: Object.freeze({
    enabled: true,
    leadMinutes: 5,
    windows: Object.freeze({
      zone: 'Asia/Shanghai',
      peak: Object.freeze([Object.freeze({
        days: Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri']),
        ranges: Object.freeze(['09:00-12:00', '14:00-18:00']),
      })]),
    }),
    pricing: Object.freeze({ model: 'flash', currency: 'CNY' }),
    commands: '',
  }),
  user: Object.freeze({}),
  base: undefined,
});

const s = suite('client');

s.test('bundle registers in factory format and exports the browser plugin shape', () => {
  const entry = loadBundleEntry();
  assert(entry.id === 'dsh-peak-shift', 'module id is the package id');
  assert(typeof entry.factory === 'function', 'lazy-CJS factory');
  const { react } = makeReactStub();
  const client = entry.factory((spec) => {
    if (spec === 'react') return react;
    throw new Error(`unexpected external require: ${spec}`);
  });
  assert(typeof client.apply === 'function', 'exports apply()');
  assert(Array.isArray(client.inject), 'exports inject list');
  for (const service of ['slots', 'locale']) {
    assert(client.inject.includes(service), `injects ${service}`);
  }
  // The settings transport is version-specific (settingsScope on dsh ≤ 0.1.1-rc.2,
  // configForms on ≥ 0.1.7-rc.2). Naming either one in `inject` would leave the
  // plugin's fiber pending forever on the other generation, so both are
  // feature-detected instead.
  for (const service of ['settingsScope', 'configForms']) {
    assert(!client.inject.includes(service), `does not gate on ${service}`);
  }
});

s.test('apply() registers one keyed card on settings.plugin.item with dictionaries', () => {
  const entry = loadBundleEntry();
  const { react } = makeReactStub();
  const client = entry.factory((spec) => react);
  const { scope, mirror } = makeScope(READY_SNAPSHOT);
  const { ctx, registrations, localeCalls } = makeBrowserCtx(scope, mirror);
  client.apply(ctx);
  assert(registrations.length === 1, 'exactly one card registered');
  assert(registrations[0].options.key === 'peak-shift', 'card keyed on the settings namespace');
  assert(localeCalls.length === 1 && localeCalls[0].ns === 'peak-shift', 'dictionary namespace registered');
  assert([...localeCalls[0].langs].sort().join(',') === 'en,zh', 'zh + en dictionaries');
});

s.test('apply() is fail-safe when the slots service throws', () => {
  const errors = [];
  const entry = loadBundleEntry({ console: { error: (...args) => errors.push(args) } });
  const { react } = makeReactStub();
  const client = entry.factory((spec) => react);
  const { scope, mirror } = makeScope(READY_SNAPSHOT);
  const { ctx } = makeBrowserCtx(scope, mirror);
  ctx.slots.inject = () => {
    throw new Error('slot ledger missing');
  };
  client.apply(ctx); // must not throw
  assert(errors[0]?.[1]?.message === 'slot ledger missing', 'registration failure logged');
});

s.test('card renders collapsed, opens with stats, stages edits, and saves writes', async () => {
  const entry = loadBundleEntry();
  const reactStub = makeReactStub();
  const { react, rerenders } = reactStub;
  const client = entry.factory((spec) => react);
  const { scope, mirror, writes, setSnapshot } = makeScope(READY_SNAPSHOT);
  const { ctx, registrations } = makeBrowserCtx(scope, mirror);
  client.apply(ctx);

  const { options, component } = registrations[0];
  const props = options.inject();
  assert(typeof props.t === 'function' && typeof props.poll === 'function', 'inject provides t/actions/poll');

  let tree;
  const render = () => {
    reactStub.beginRender();
    tree = component(props);
  };
  rerenders.add(render);
  render();

  const texts = () => textsOf(tree);
  assert(tree.type === 'li', 'card root is a list item');
  assert(!texts().includes('stats.shifted'), 'collapsed: stats hidden');

  // Open the disclosure header.
  elements(tree, 'button').find((button) => textsOf(button).includes('title')).props.onClick();
  assert(texts().some((text) => text.startsWith('stats.shifted')), 'expanded: stats visible');
  assert(texts().some((text) => text.includes('12.34')), 'savings amount rendered');
  assert(texts().includes('windows.title'), 'expanded: window editors visible');

  // Staged edit: morning range becomes dirty, invalid input is flagged.
  const morningInput = () => elements(tree, 'input').find((input) => input.props.value === '09:00-12:00');
  morningInput().props.onChange({ target: { value: '07:00-07:30' } });
  assert(texts().includes('unsaved'), 'dirty chip on the header');
  const edited = elements(tree, 'input').find((input) => input.props.value === '07:00-07:30');
  assert(edited !== undefined, 'draft text renders in the control');
  edited.props.onChange({ target: { value: '99:99-99:99' } });
  assert(texts().includes('windows.invalid'), 'invalid range flagged');
  const saveButton = () => elements(tree, 'button').find((button) => textsOf(button).includes('save'));
  assert(saveButton().props.disabled === true, 'invalid draft blocks save');
  edited.props.onChange({ target: { value: '07:00-07:30' } });

  // Save: exactly the changed field is written, staged state clears.
  saveButton().props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(writes.some((write) => write[0] === 'set' && write[1] === 'morning' && write[2] === '07:00-07:30'), 'morning override written');
  assert(!writes.some((write) => write[1] === 'days'), 'unchanged fields not written');
  assert(!texts().includes('unsaved'), 'draft cleared after save');

  // Master switch writes immediately; the reset link unsets the override.
  elements(tree, 'input').find((input) => input.props.type === 'checkbox' && input.props.checked === true).props.onChange({ target: { checked: false } });
  assert(writes.some((write) => write[0] === 'set' && write[1] === 'enabled' && write[2] === false), 'switch writes enabled');

  // Price-table selector writes the model field immediately.
  assert(texts().includes('pricing.title'), 'pricing block visible');
  const modelSelect = elements(tree, 'select').find((select) => select.props.value === 'flash');
  assert(modelSelect !== undefined, 'price-table select present');
  modelSelect.props.onChange({ target: { value: 'pro' } });
  assert(writes.some((write) => write[0] === 'set' && write[1] === 'model' && write[2] === 'pro'), 'select writes the price table');

  // Agents panel: roster renders, per-agent resume writes the command channel.
  assert(texts().includes('session-panel-a'), 'paused agent listed');
  assert(texts().includes('session-panel-b'), 'active agent listed');
  assert(texts().some((text) => text.startsWith('agents.park')), 'park queue size shown for the parked agent');
  const resumeButton = elements(tree, 'button').find((button) => textsOf(button).includes('agents.resume'));
  assert(resumeButton !== undefined, 'paused agent has a resume button');
  resumeButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(writes.some((write) => write[0] === 'set' && write[1] === 'commands' && write[2] === 'resume:session-panel-a'), 'resume button writes the command channel');
  const resumeAllButton = elements(tree, 'button').find((button) => textsOf(button).includes('agents.resumeAll'));
  assert(resumeAllButton !== undefined, 'resume-all button present while agents are paused');
  resumeAllButton.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(writes.some((write) => write[0] === 'set' && write[1] === 'commands' && write[2] === 'resume-all'), 'resume-all writes the command channel');

  setSnapshot({ ...READY_SNAPSHOT, user: { enabled: false } });
  render();
  assert(texts().some((text) => text.includes('overridden')), 'user override marked');
  elements(tree, 'button').find((button) => textsOf(button).includes('reset')).props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(writes.some((write) => write[0] === 'unset' && write[1] === 'enabled'), 'reset unsets the override');
});

s.test('card renders nothing while the namespace is unavailable; poll re-reads the mirror', async () => {
  const entry = loadBundleEntry();
  const { react } = makeReactStub();
  const client = entry.factory((spec) => react);
  const { scope, mirror, writes } = makeScope({ ...READY_SNAPSHOT, status: 'unavailable' });
  const { ctx, registrations } = makeBrowserCtx(scope, mirror);
  client.apply(ctx);
  const { options, component } = registrations[0];
  const props = options.inject();
  assert(component(props) === null, 'no trace while unavailable');

  await props.poll();
  assert(writes.some((write) => write[0] === 'describe-load'), 'poll refreshes the shared describe mirror');
});

s.test('modern path registers one tab on settings.plugins.tab keyed by the entry id', () => {
  const entry = loadBundleEntry();
  const { react } = makeReactStub();
  const client = entry.factory((spec) => react);
  const { ctx, registrations } = makeModernBrowserCtx(MODERN_SNAPSHOT);
  client.apply(ctx);
  assert(registrations.length === 1, 'exactly one tab registered');
  assert(registrations[0].options.name === 'settings.plugins.tab', 'registered on the modern tab slot');
  assert(registrations[0].options.id === 'peak-shift', 'tab keyed on the settings entry id');
  assert(registrations[0].options.locale === 'peak-shift', 'dictionary namespace declared');
  assert(typeof registrations[0].options.label === 'function', 'label is a locale-bound function');
});

s.test('modern path resolves a renamed entry id from the describe mirror', () => {
  const entry = loadBundleEntry();
  const { react } = makeReactStub();
  const client = entry.factory((spec) => react);
  const { ctx, registrations, formState } = makeModernBrowserCtx(MODERN_SNAPSHOT, 'renamed-entry');
  client.apply(ctx);
  const props = registrations[0].options.inject();
  registrations[0].component(props); // the wrapper resolves the namespace
  assert(formState.requestedNs === 'renamed-entry', 'form requested for the served namespace');
});

s.test('modern card renders, stages window edits, and writes one fenced mutation', async () => {
  const entry = loadBundleEntry();
  const reactStub = makeReactStub();
  const { react } = reactStub;
  const client = entry.factory((spec) => react);
  const { ctx, registrations, ops, formState } = makeModernBrowserCtx(MODERN_SNAPSHOT);
  client.apply(ctx);

  const { options, component } = registrations[0];
  const props = options.inject();
  assert(typeof props.t === 'function', 'inject provides the translator');
  assert(props.configForms !== undefined, 'inject provides the config-forms service');

  // The tab wrapper renders the entry id out of the mirror, then the card.
  reactStub.beginRender();
  const wrapper = component(props);
  assert(typeof wrapper.type === 'function', 'wrapper renders a card component');

  let tree;
  const render = () => {
    reactStub.beginRender();
    tree = wrapper.type(wrapper.props);
  };
  render();

  const texts = () => textsOf(tree);
  assert(tree.type === 'li', 'card root is a list item');
  elements(tree, 'button').find((button) => textsOf(button).includes('title')).props.onClick();
  render();
  assert(texts().includes('windows.title'), 'expanded: window editors visible');
  assert(texts().includes('runtime.hint'), 'runtime data gap is disclosed, not silently dropped');

  // Nested window edit is staged, then written as one atomic mutation.
  const morningInput = () => elements(tree, 'input').find((input) => input.props.value === '09:00-12:00');
  morningInput().props.onChange({ target: { value: '07:00-07:30' } });
  render();
  assert(texts().includes('unsaved'), 'dirty chip on the header');
  elements(tree, 'button').find((button) => textsOf(button).includes('save')).props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const rangesOp = ops.find((op) => op.op === 'set' && op.path.join('.') === 'windows.peak.0.ranges');
  assert(rangesOp !== undefined, 'ranges written as a whole array (index-safe path)');
  assert(rangesOp.value.join(',') === '07:00-07:30,14:00-18:00', 'edited morning range carried');
  assert(formState.lastRevision === 7, 'write carried the read revision as its fence');
  assert(!ops.some((op) => op.path.join('.') === 'windows.peak.0.days'), 'unchanged fields not written');

  // The master switch writes immediately through the scalar setter.
  elements(tree, 'input').find((input) => input.props.type === 'checkbox' && input.props.checked === true).props.onChange({ target: { checked: false } });
  assert(ops.some((op) => op.op === 'set' && op.path.join('.') === 'enabled' && op.value === false), 'switch writes enabled');

  // Price table is nested, so it goes through a path op.
  elements(tree, 'select').find((select) => select.props.value === 'flash').props.onChange({ target: { value: 'pro' } });
  assert(ops.some((op) => op.op === 'set' && op.path.join('.') === 'pricing.model' && op.value === 'pro'), 'select writes the nested price table');

  // Resume-all rides the shared control channel.
  elements(tree, 'button').find((button) => textsOf(button).includes('agents.resumeAll')).props.onClick();
  assert(ops.some((op) => op.op === 'set' && op.path.join('.') === 'commands' && op.value === 'resume-all'), 'resume-all writes the control channel');
});

s.test('modern card renders nothing until the entry form is ready', () => {
  const entry = loadBundleEntry();
  const { react } = makeReactStub();
  const client = entry.factory((spec) => react);
  const { ctx, registrations } = makeModernBrowserCtx({ ...MODERN_SNAPSHOT, status: 'unavailable' });
  client.apply(ctx);
  const { options, component } = registrations[0];
  const wrapper = component(options.inject());
  assert(wrapper.type(wrapper.props) === null, 'no trace while unavailable');
});

s.test('bundle details load and refresh live stats, resume through Connection and clean up polling', async () => {
  let tick, stopped;
  const entry = loadBundleEntry({
    AbortController,
    setInterval(fn, delay) { tick = fn; assert(delay === 15000, 'poll interval'); return 42; },
    clearInterval(id) { stopped = id === 42; },
  });
  const { react, beginRender } = makeReactStub();
  let effect;
  react.useEffect = (fn) => { effect = fn; };
  const client = entry.factory(() => react);
  const { ctx, registrations, ops, formState } = makeModernBrowserCtx(MODERN_SNAPSHOT, 'renamed', 'plugins.bundle.config');
  const calls = [];
  ctx.connection = { isLoopback: true, rpc: {
    async call(channel, endpoint, payload, signal) {
      calls.push({ channel, endpoint, payload, signal });
      return { ok: true, value: endpoint === 'snapshot' ? READY_SNAPSHOT.base : {
        stats: READY_SNAPSHOT.base.stats, agents: [],
      } };
    },
  } };
  client.apply(ctx);
  const [{ component, options }] = registrations;
  assert(options.key === 'dsh-peak-shift', 'bundle keyed by package name');
  const card = component(options.inject());
  const render = () => { beginRender(); return card.type(card.props); };
  const button = (tree, key) => elements(tree, 'button').find(b => textsOf(b).includes(key));
  button(render(), 'title').props.onClick();
  render();
  const cleanup = effect();
  await new Promise(resolve => setImmediate(resolve));
  const tree = render();
  assert(textsOf(tree).includes('USD 12.34') && textsOf(tree).includes('session-panel-a'), 'live savings and paused task visible');
  assert(!textsOf(tree).includes('runtime.hint'), 'no stale fallback');
  button(tree, 'agents.resume').props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert(!textsOf(render()).includes('session-panel-a'), 'refresh immediately after resume');
  assert(calls[1].channel === '/dsh-peak-shift' && calls[1].payload.ns === 'renamed', 'uses the actual form namespace');
  assert(calls[1].endpoint === 'resume' && calls[1].payload.id === 'session-panel-a', 'targeted RPC');
  await tick();
  button(render(), 'agents.resumeAll').props.onClick();
  assert(calls.at(-1).endpoint === 'resume-all' && ops.length === 0, 'direct resume avoids config writes');
  await new Promise(resolve => setImmediate(resolve));
  await tick();
  formState.snapshot = { ...MODERN_SNAPSHOT, writable: false };
  assert(!button(render(), 'agents.resume') && !button(render(), 'agents.resumeAll'), 'read-only viewer has no actions');
  cleanup();
  assert(stopped && calls[0].signal.aborted, 'unmount stops refreshes');
});

s.test('a refused form mutation retains the draft and shows an error', async () => {
  const { react, beginRender } = makeReactStub();
  const client = loadBundleEntry().factory(() => react);
  const { ctx, registrations } = makeModernBrowserCtx(MODERN_SNAPSHOT);
  client.apply(ctx);
  const [{ component, options }] = registrations;
  const card = component(options.inject());
  card.props.form.mutate = async () => false;
  const render = () => { beginRender(); return card.type(card.props); };
  elements(render(), 'button')[0].props.onClick();
  elements(render(), 'input').find(i => i.props.value === '09:00-12:00').props.onChange({ target: { value: '08:00-12:00' } });
  await elements(render(), 'button').find(b => textsOf(b).includes('save')).props.onClick();
  const tree = render();
  assert(textsOf(tree).includes('saveFailed') && textsOf(tree).includes('unsaved'), 'refused edits stay staged');
});

export const run = () => s.run();
