// What crosses to native when React re-renders engine-bound views after a theme switch: the real src/internal.tsx,
// src/uniwind/useShadewindStyle.ts, uniwindAccess.ts and precompiled.tsx, compiled with TypeScript, on a fake Uniwind store with two
// themes, a fake native object that logs its calls, and components that keep their hook slots and get their refs as React does it: the
// old ref detached before the shadow tree commits, the new one attached after it, the microtask last.
// Run: node tools/rerender-after-switch-js-check.cjs   (needs `yarn install` for the typescript package)
const path = require('path');
const root = path.join(__dirname, '..');
const ts = require(path.join(root, 'node_modules', 'typescript'));
const fs = require('fs');
const Module = require('module');
const assert = require('assert');

global.__DEV__ = false; // the plan cache is on, as in a release

// ---- native: a log of [call, node id, ...]
const log = [];
const nativeObject = {
  registerMany: (nodes, props, ids, themes) => nodes.forEach((node, i) => log.push(['register', node.id, props[i], themes[i]])),
  unregister: (node) => log.push(['unregister', node.id]),
};
const calls = (name) => log.filter((entry) => entry[0] === name);

// ---- Uniwind: resolveStyles per theme, results cached per theme and dropped when the theme or a variable changes
const THEME = 1;
const VARIABLES = 2;
let brand = { light: '#ffffff', dark: '#101010' };
const classes = {
  'bg-card': (theme) => ({ backgroundColor: brand[theme] }),
  // white in dark: what bg-card sent in light
  'bg-other': (theme) => ({ backgroundColor: theme === 'light' ? '#eeeeee' : '#ffffff' }),
  'p-3': () => ({ padding: 12 }),
};
const store = {
  vars: { light: {}, dark: {} },
  runtime: { currentThemeName: 'light' },
  cache: { light: new Map(), dark: new Map() },
  resolveStyles(className, _props, _state, context) {
    const theme = context.scopedTheme ?? this.runtime.currentThemeName;
    const styles = Object.assign({}, ...className.split(' ').map((name) => classes[name](theme)));

    return { styles, dependencies: 'backgroundColor' in styles ? [THEME, VARIABLES] : [], hasDataAttributes: false };
  },
  getStyles(className, props, state, context) {
    const cache = this.cache[context.scopedTheme ?? this.runtime.currentThemeName];
    const key = `${className}${context.scopedTheme}`;

    if (!cache.has(key)) cache.set(key, this.resolveStyles(className, props, state, context));

    return cache.get(key);
  },
};
const listeners = [];
const internals = {
  UniwindStore: store,
  UniwindListener: { subscribe: (fn, deps) => { listeners.push({ fn, deps }); return () => {}; } },
  StyleDependency: { Theme: THEME, Variables: VARIABLES },
};
const dropCaches = () => Object.values(store.cache).forEach((cache) => cache.clear());
const setTheme = (name) => { store.runtime.currentThemeName = name; dropCaches(); };
const setVariables = (next) => { brand = next; dropCaches(); listeners.filter((l) => l.deps.includes(VARIABLES)).forEach((l) => l.fn()); };

// ---- React
let slots = null;
let slot = 0;
const hook = (make) => (slots[slot] ??= make(), slots[slot++]);
let context = { scopedTheme: null, rtl: null, variables: null };
const UniwindContext = { name: 'uniwind' };
const TextAncestorContext = { name: 'textAncestor' };
const stubs = {
  'react': {
    use: (c) => (c === UniwindContext ? context : false),
    useCallback: (f) => f,
    useMemo: (f) => f(),
    useLayoutEffect() {},
    useReducer: () => hook(() => [0, () => {}]),
    useRef: (value) => hook(() => ({ current: value })),
  },
  'react/jsx-runtime': { jsx: (type, props) => ({ type, props }) },
  'react-native': { Platform: { OS: 'ios' }, processColor: (c) => c, StyleSheet: { flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s) } },
  'react-native-nitro-modules': { NitroModules: { createHybridObject: () => nativeObject } },
  'react-native/Libraries/ReactNative/RendererProxy': { getNodeFromInternalInstanceHandle: (handle) => handle },
  'react-native/Libraries/Components/View/ViewNativeComponent': { default: 'RCTView' },
  'react-native/Libraries/Text/TextNativeComponent': { NativeText: 'RCTText' },
  'react-native/Libraries/Text/TextAncestorContext': { default: TextAncestorContext },
  'react-native/src/private/featureflags/ReactNativeFeatureFlags': { defaultTextToOverflowHidden: () => true },
  'uniwind-internal/core/context': { UniwindContext, useUniwindContext: () => context },
  './install': { getInternals: () => internals, installUniwind: () => ({ active: true }) },
  './View': { View: 'AdapterView' },
  './Text': { Text: 'AdapterText' },
};
const load = (file, as) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, 'src', file), 'utf8'), { fileName: file, compilerOptions: { module: 'commonjs', target: 'es2022', jsx: 'react-jsx' } });
  const mod = new Module(file);

  mod.require = (name) => { if (name in stubs) return stubs[name]; throw new Error('unexpected import ' + name); };
  mod._compile(outputText.replace(/\brequire\(/g, 'module.require('), path.basename(file) + '.js');
  as.forEach((name) => { stubs[name] = mod.exports; });

  return mod.exports;
};

load('internal.tsx', ['shadewind/internal', '../internal']);
load('uniwind/uniwindAccess.ts', ['./uniwindAccess']);
load('uniwind/native.ts', ['./native']);
const { useShadewindStyle, useEngineRef } = load('uniwind/useShadewindStyle.ts', ['./useShadewindStyle']);
const { precompiled } = load('uniwind/precompiled.tsx', []);

let nextId = 1;
// a mounted component with one host view: `body(props)` returns { ref, style }
const component = (body) => {
  const own = [];
  const view = { id: nextId++, output: null, attached: null };
  const node = { __internalInstanceHandle: { id: view.id } };

  view.node = node;
  view.render = (props) => {
    slots = own;
    slot = 0;

    try { return (view.next = body(props)); } finally { slots = null; }
  };
  view.detach = () => { if (view.attached && view.attached !== view.next.ref) { view.attached(null); view.attached = null; } };
  view.attach = () => { if (!view.attached && view.next.ref) { view.attached = view.next.ref; view.attached(node); } };
  view.hide = () => { view.attached?.(null); view.attached = null; };

  return view;
};
// the adapter's View (View.tsx, without the host element), the Pressable's with a pausable ref
const adapterView = (pausable = false) => component((props) => {
  const styled = useShadewindStyle(props.className, props);

  return { style: styled.style, themed: styled.themed, ref: useEngineRef(styled, props.ref, pausable) };
});
const microtask = () => new Promise((resolve) => setImmediate(resolve));
// one React commit: every view rendered, then the mutation phase, the native commit, the layout phase, the microtask
const commit = async (views, props) => {
  views.forEach((view) => view.render(props));
  views.forEach((view) => view.detach());
  log.push(['commit']);
  views.forEach((view) => view.attach());
  await microtask();
};

const checks = [];
const ok = (name, fn) => checks.push([name, fn]);
const mounted = async (count, props = { className: 'bg-card' }, make = adapterView) => {
  const views = Array.from({ length: count }, () => make());

  await commit(views, props);

  return views;
};

ok('mount: each view is registered once, with the theme it rendered', async () => {
  await mounted(3);
  assert.deepStrictEqual(calls('register').map((c) => c[3]), ['light', 'light', 'light']);
  assert.strictEqual(calls('unregister').length, 0);
});
ok('a parent re-renders 100 views after a switch: no unregister, no register, the ref stays, the style is the new theme\'s', async () => {
  const views = await mounted(100);

  for (const theme of ['dark', 'light', 'dark']) {
    const refs = views.map((view) => view.next.ref);

    log.length = 0;
    setTheme(theme);
    await commit(views, { className: 'bg-card' });
    assert.strictEqual(calls('unregister').length, 0, `${theme}: views unregistered`);
    assert.strictEqual(calls('register').length, 0, `${theme}: views registered again`);
    views.forEach((view, i) => assert.strictEqual(view.next.ref, refs[i]));
    assert.strictEqual(views[0].next.style.backgroundColor, brand[theme]);
  }
});
ok('a className that changes after a switch: unbound before the commit, bound to the new styles after it, no render theme claimed', async () => {
  const [view] = await mounted(1);

  setTheme('dark');
  log.length = 0;
  await commit([view], { className: 'bg-other' });
  assert.deepStrictEqual(log.map((c) => c[0]), ['unregister', 'commit', 'register']);
  assert.deepStrictEqual(log[2][2], { light: { backgroundColor: '#eeeeee' }, dark: { backgroundColor: '#ffffff' } });
  assert.strictEqual(log[2][3], undefined, 'React may not have sent this colour: the engine must look at the view');
});
ok('rendered light, the theme changes before the ref attaches: light is claimed, also when another view of the className rendered dark', async () => {
  const early = adapterView();

  early.render({ className: 'bg-card' });
  setTheme('dark');

  const [late] = await mounted(1); // the same className, rendered dark

  log.length = 0;
  early.attach();
  await microtask();
  assert.deepStrictEqual(calls('register').map((c) => c[3]), ['light']);
  assert.strictEqual(early.next.themed, late.next.themed, 'one styles object for both themes');
});
ok('rendered light, the render restarts under dark before the first commit: dark is claimed', async () => {
  const view = adapterView();

  view.render({ className: 'bg-card' });
  setTheme('dark');
  await commit([view], { className: 'bg-card' });
  assert.deepStrictEqual(calls('register').map((c) => c[3]), ['dark']);
});
ok('hidden, a switch, a render while hidden, revealed: no native call', async () => {
  const [view] = await mounted(1);

  log.length = 0;
  view.hide();
  setTheme('dark');
  view.render({ className: 'bg-card' });
  view.attach();
  await microtask();
  assert.deepStrictEqual(log, []);
});
ok('a Pressable pressed across a switch and a re-render stays unbound until the release, which claims no render theme', async () => {
  const [view] = await mounted(1, { className: 'bg-card' }, () => adapterView(true));

  log.length = 0;
  view.next.ref.pause();
  setTheme('dark');
  await commit([view], { className: 'bg-card' });
  assert.deepStrictEqual(log.map((c) => c[0]), ['unregister', 'commit'], 'bound again while pressed');
  view.next.ref.resume();
  await microtask();
  assert.deepStrictEqual(calls('register').map((c) => c[3]), [undefined]);
});
ok('a scoped theme is never bound; the view is bound when it leaves the scope and unbound when it enters one', async () => {
  const view = adapterView();

  context = { ...context, scopedTheme: 'dark' };
  await commit([view], { className: 'bg-card' });
  setTheme('dark');
  await commit([view], { className: 'bg-card' });
  assert.strictEqual(calls('register').length, 0);
  context = { ...context, scopedTheme: null };
  await commit([view], { className: 'bg-card' });
  assert.strictEqual(calls('register').length, 1);
  context = { ...context, scopedTheme: 'light' };
  log.length = 0;
  await commit([view], { className: 'bg-card' });
  assert.deepStrictEqual(log.map((c) => c[0]), ['unregister', 'commit']);
});
ok('an inline colour over a painted key unbinds the view, also after a switch', async () => {
  const [view] = await mounted(1);

  setTheme('dark');
  await commit([view], { className: 'bg-card' });
  log.length = 0;
  await commit([view], { className: 'bg-card', style: { backgroundColor: '#101010' } }); // equal to the theme's: still the user's
  assert.deepStrictEqual(log.map((c) => c[0]), ['unregister', 'commit']);
});
ok('a variable that changes the colours binds the view to the new ones', async () => {
  const [view] = await mounted(1);

  setTheme('dark');
  setVariables({ light: '#fafafa', dark: '#202020' });
  log.length = 0;
  await commit([view], { className: 'bg-card' });
  assert.deepStrictEqual(log.map((c) => c[0]), ['unregister', 'commit', 'register']);
  assert.strictEqual(log[2][2].dark.backgroundColor, '#202020');
});
for (const [kind, make] of [['literal', () => precompiled.view('bg-card')], ['expression', () => precompiled.view()]]) {
  ok(`precompiled (${kind} className): a parent re-renders 100 views after a switch: no unregister, no register`, async () => {
    const Compiled = make();
    const views = await mounted(100, { className: 'bg-card' }, () => component((props) => Compiled(props).props));

    assert.strictEqual(calls('register').length, 100);

    for (const theme of ['dark', 'light']) {
      log.length = 0;
      setTheme(theme);
      await commit(views, { className: 'bg-card' });
      assert.strictEqual(calls('unregister').length, 0);
      assert.strictEqual(calls('register').length, 0, `${theme}: views registered again`);
      assert.strictEqual(views[0].next.style.backgroundColor, brand[theme]);
    }
  });
}

(async () => {
  let failed = 0;

  for (const [name, fn] of checks) {
    log.length = 0;
    context = { scopedTheme: null, rtl: null, variables: null };
    brand = { light: '#ffffff', dark: '#101010' };
    setTheme('light');

    try { await fn(); console.log('PASS', name); } catch (error) { failed++; console.log('FAIL', name, '\n    ', String(error.message).split('\n').slice(0, 6).join('\n     ')); }
  }

  console.log(`${checks.length - failed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
