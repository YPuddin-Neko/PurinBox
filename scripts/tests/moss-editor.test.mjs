import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bundle = await build({
  stdin: { resolveDir: root, loader: 'tsx', contents: `
    import { renderToStaticMarkup } from 'react-dom/server';
    import i18n from 'i18next';
    import { initReactI18next } from 'react-i18next';
    import zh from './src/i18n/locales/zh-CN';
    import en from './src/i18n/locales/en';
    import ja from './src/i18n/locales/ja';
    import MossTagPanels from './src/components/MossTagPanels';
    export * from './src/utils/mossDocument';
    export * from './src/utils/bboxRegions';
    i18n.use(initReactI18next).init({ initImmediate: false, lng: 'zh-CN',
      resources: { 'zh-CN': { translation: zh }, en: { translation: en }, ja: { translation: ja } } });
    export const render = (doc, lang = 'zh-CN') => {
      i18n.changeLanguage(lang);
      return renderToStaticMarkup(<MossTagPanels doc={doc} path="/cafe.jpg" filename="cafe.jpg" index={0} total={1} />);
    };
  ` },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', loader: { '.css': 'empty' },
});
const mod = {};
new Function('require', 'module', 'window', 'localStorage', bundle.outputFiles[0].text)(
  createRequire(import.meta.url), mod, { __TAURI_INTERNALS__: { convertFileSrc: path => path } }, { getItem: () => null },
);
const m = mod.exports;
const caption = {
  caption: { long: 'A blue coffee cup.', medium: 'A blue cup.', short: 'Cup.' },
  watermark: [{ box_2d: [25, 150, 100, 900], label: 'MARK' }], borders: ['none'],
};
const layout = {
  width: 1024, height: 768, bbox_coord_space: 'abs', bbox_format: 'xyxy',
  summary: { caption: 'Coffee shop' },
  items: [{ label: 'text', text: '营业中\nOPEN', caption: 'A sign', bbox: [128, 12, 896, 72] }],
};

test('MOSS JSON editing reuses the image preview, save and region controls in all languages', () => {
  for (const lang of ['zh-CN', 'en', 'ja']) {
    const c = m.render(caption, lang);
    for (const text of ['MOSS Caption', 'A blue coffee cup.', 'A blue cup.', 'Cup.', 'MARK', 'tag-header-btn']) assert.ok(c.includes(text));
    const l = m.render(layout, lang);
    for (const text of ['MOSS Layout', '营业中', 'Coffee shop', 'tag-preview-nav', 'gbc-region-list']) assert.ok(l.includes(text));
    assert.doesNotMatch(c + l, /mossEditor\.|gbc\./);
  }
});

test('watermarks convert YXYX to display and back without touching prose', () => {
  const [mark] = m.bboxRegions(caption);
  assert.deepEqual(mark.box, [.15, .025, .9, .1]);
  assert.deepEqual(m.mossBox(caption, 0), [150, 25, 900, 100]);
  const moved = m.dragMossBox(caption, 0, [.05, .2, .75, .9]);
  assert.deepEqual(moved.watermark[0].box_2d, [200, 50, 900, 750]);
  assert.equal(moved.caption, caption.caption);
  assert.deepEqual(m.dragMossBox(moved, 0, mark.box), caption);
  assert.equal(m.addMossRegion(moved).watermark.length, 2);
  assert.deepEqual(m.toggleBorder(['none'], 'up'), ['up']);
  assert.deepEqual(m.toggleBorder(['up'], 'up'), ['none']);
  assert.deepEqual(m.toggleBorder(['down'], 'right'), ['down', 'right']);
});

test('layout edits use the declared extent, keep multiline text and reject crossed corners', () => {
  const moved = m.dragMossBox(layout, 0, [.25, .125, .75, .625]);
  assert.deepEqual(moved.items[0].bbox, [256, 96, 768, 480]);
  assert.deepEqual(m.mossBox(layout, 0), [128, 12, 896, 72]);
  assert.ok(m.mossText(moved).includes('营业中\nOPEN'));
  assert.equal(m.withMossBox(layout, 0, [6, 4, 2, 2]), layout);
  assert.equal(m.bboxRegions(m.addMossRegion(moved)).length, 2);
});

test('mixed save keeps failed and concurrent changes dirty while updating only matching document snapshots', async () => {
  const edit = m.addMossRegion(layout);
  const a = { path: 'a.png', moss: edit, originalMoss: layout, moss_sidecar: true, dirty: true };
  const b = { path: 'b.png', moss: m.addMossRegion(caption), originalMoss: caption };
  const normal = { path: 'c.png', dirty: true };
  const clean = { path: 'd.png', moss: caption, originalMoss: caption };
  const writes = [];
  const { settle, failures } = await m.saveMossFiles([a, b, normal, clean], async args => {
    writes.push(args);
    if (args.path === 'b.png') throw 'conflict';
  });
  assert.deepEqual(writes, [
    { path: a.path, document: edit, original: layout, sidecar: true },
    { path: b.path, document: b.moss, original: caption, sidecar: false },
  ]);
  assert.deepEqual(failures, [{ path: b.path, error: 'conflict' }]);
  const saved = settle([a, b, normal, clean]);
  assert.deepEqual(saved.map(m.mossDirty), [false, true, false, false]);
  assert.ok(saved[0].dirty);
  const [changed] = settle([{ ...a, moss: m.addMossRegion(edit) }]);
  assert.equal(changed.originalMoss, edit);
  assert.ok(m.mossDirty(changed));
  const reloaded = { ...a, originalMoss: structuredClone(layout) };
  assert.equal(settle([reloaded])[0], reloaded);
});
