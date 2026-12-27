import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = mkdtempSync(join(tmpdir(), 'purin-processing-pages-'));
after(() => rmSync(output, { recursive: true, force: true }));
const outfile = join(output, 'pages.cjs');
const require = createRequire(import.meta.url);

// 服务端渲染不支持 portal：把 createPortal 换成原地渲染，弹窗内容就能出现在静态 HTML 里
const reactDomPath = require.resolve('react-dom', { paths: [root] });
const reactPath = require.resolve('react', { paths: [root] });
const portalShim = {
  name: 'portal-shim',
  setup(build) {
    build.onResolve({ filter: /^react$/ }, args => (
      args.importer.startsWith(join(root, 'src')) ? { path: 'react-shim', namespace: 'react-shim' } : undefined
    ));
    build.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
      // These client-only stores use their current snapshot for static fixture rendering.
      contents: `export * from ${JSON.stringify(reactPath)}; import React from ${JSON.stringify(reactPath)}; export default React; export const useSyncExternalStore = (subscribe, snapshot, serverSnapshot = snapshot) => React.useSyncExternalStore(subscribe, snapshot, serverSnapshot);`,
      resolveDir: root,
    }));
    build.onResolve({ filter: /^react-dom$/ }, args => (
      args.importer.startsWith(join(root, 'src')) ? { path: 'react-dom-shim', namespace: 'shim' } : undefined
    ));
    build.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
      contents: `export * from ${JSON.stringify(reactDomPath)}; export const createPortal = children => children;`,
      resolveDir: root,
    }));
  },
};

await build({
  stdin: { contents: `
    import { renderToStaticMarkup } from 'react-dom/server';
    import { MemoryRouter } from 'react-router-dom';
    import i18n from './src/i18n';
    import zhCN from './src/i18n/locales/zh-CN';
    import en from './src/i18n/locales/en';
    import ja from './src/i18n/locales/ja';
    import { Modal } from './src/components/Modal';
    import HashThresholdFields from './src/components/HashThresholdFields';
    import DeviceToggle from './src/components/ui/DeviceToggle';
    import ResultTable from './src/components/ui/ResultTable';
    import HybridTab from './src/components/HybridTaggerTab';
    export { restoreHybridSelection } from './src/utils/hybridPresets';
    import { useGbcModels } from './src/hooks/useGbcOptions';
    function HybridTaggerTab() { return <HybridTab gbcModels={useGbcModels()} />; }
    import LlmTaggerTab from './src/components/LlmTaggerTab';
    import ProgressLog from './src/components/ProgressLog';
    import AestheticPage from './src/pages/AestheticPage';
    import AlphaConvertPage from './src/pages/AlphaConvertPage';
    import BatchRenamePage from './src/pages/BatchRenamePage';
    import BlurNoisePage from './src/pages/BlurNoisePage';
    import BucketPreviewPage from './src/pages/BucketPreviewPage';
    import CropPage from './src/pages/CropPage';
    import FileKeeperPage from './src/pages/FileKeeperPage';
    import FilterPage from './src/pages/FilterPage';
    import FlipPage from './src/pages/FlipPage';
    import FormatConvertPage from './src/pages/FormatConvertPage';
    import ImageClusterPage from './src/pages/ImageClusterPage';
    import ImageDedupPage from './src/pages/ImageDedupPage';
    import PersonCropPage from './src/pages/PersonCropPage';
    import PerspectivePage from './src/pages/PerspectivePage';
    import ResolutionAnalyzePage from './src/pages/ResolutionAnalyzePage';
    import ScalePage from './src/pages/ScalePage';
    import SdMetadataPage from './src/pages/SdMetadataPage';
    import UpscalePage from './src/pages/UpscalePage';
    import HomePage from './src/pages/HomePage';
    import SettingsPage from './src/pages/SettingsPage';
    import TaggerPage from './src/pages/TaggerPage';
    import TagManagerPage from './src/pages/TagManagerPage';
    import TagSortPage from './src/pages/TagSortPage';
    import DatasetBalancerPage from './src/pages/DatasetBalancerPage';
    export { recordToolUsage, getQuickTools, loadToolUsage, TOOL_USAGE_STORAGE_KEY } from './src/utils/toolUsage';
    export const locales = { 'zh-CN': zhCN, en, ja };
    export const setLanguage = lng => i18n.changeLanguage(lng);
    const render = node => renderToStaticMarkup(node);
    export const pages = {
      AestheticPage, AlphaConvertPage, BatchRenamePage, BlurNoisePage, BucketPreviewPage, CropPage, FileKeeperPage,
      FilterPage, FlipPage, FormatConvertPage, ImageClusterPage, ImageDedupPage, PersonCropPage, PerspectivePage,
      ResolutionAnalyzePage, ScalePage, SdMetadataPage, UpscalePage, HybridTaggerTab, LlmTaggerTab,
      HomePage, SettingsPage, TaggerPage, TagManagerPage, TagSortPage, DatasetBalancerPage,
    };
    export const page = name => { const Page = pages[name]; return render(<MemoryRouter><Page /></MemoryRouter>); };
    export const progressLog = (logs, props = {}) => render(<ProgressLog current={1} total={1} logs={logs} isDone hasError={false} {...props} />);
    export const modal = props => render(<Modal open onClose={() => {}} title="T" {...props}><p>body</p></Modal>);
    export const thresholds = () => render(<HashThresholdFields dhash={10} onDhash={() => {}} phash={10} onPhash={() => {}} color={0.85} onColor={() => {}} />);
    export const device = props => render(<DeviceToggle onChange={() => {}} {...props} />);
    export const table = props => render(<ResultTable title="List" columns={[{ label: '#', width: 30 }, { label: 'Name' }, { label: 'Src', align: 'center', width: 70 }]} {...props}><tr><td>1</td></tr></ResultTable>);
  `, loader: 'tsx', resolveDir: root },
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', outfile,
  loader: { '.css': 'empty' }, plugins: [portalShim], logLevel: 'error',
});

// i18n 初始化时读 localStorage
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: () => null, setItem: () => {} }, configurable: true, writable: true,
});
const lib = require(outfile);

const count = (html, pattern) => (html.match(pattern) || []).length;

test('all page entry points render in every supported language', async () => {
  try {
    for (const language of Object.keys(lib.locales)) {
      await lib.setLanguage(language);
      for (const name of Object.keys(lib.pages)) {
        assert.ok(lib.page(name).length > 100, `${language}: ${name}`);
      }
    }
  } finally {
    await lib.setLanguage('zh-CN');
  }
});

test('settings retain operational descriptions and the outlined proxy controls', async () => {
  const keys = [
    'monitorRealtime', 'monitorFast', 'monitorDefault', 'monitorSave', 'monitorLow', 'monitorNone',
    'gbcGpuAccelToggleDesc', 'proxyLlmDesc', 'proxyDesc', 'proxyNoAuthHint',
    'huggingFaceDesc', 'enableTranslationDesc', 'targetLanguageDesc', 'tagDatabaseDesc', 'deployPythonDesc',
  ];
  try {
    for (const [language, dict] of Object.entries(lib.locales)) {
      await lib.setLanguage(language);
      const html = lib.page('SettingsPage');
      assert.ok(!html.includes(dict.tagger.hybridTab));
      assert.ok(lib.page('TaggerPage').includes(dict.tagger.hybridTab));
      for (const key of keys) {
        assert.equal(typeof dict.settings[key], 'string', `${language}: ${key}`);
        const escaped = dict.settings[key].replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#x27;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        assert.ok(html.includes(escaped), `${language}: ${key}`);
      }
      assert.match(html, /class="settings-proxy-types" role="group"/);
      assert.match(html, /aria-pressed="true">HTTP/);
      assert.match(html, /settings-translation-switch/);
      assert.match(html, /Tauri 2 \+ React \+ TypeScript/);
    }
  } finally {
    await lib.setLanguage('zh-CN');
  }
});

test('processing descriptions remain visible after shared-component extraction', () => {
  const checks = {
    FlipPage: ['flip.horizontalDesc', 'flip.verticalDesc', 'flip.bothDesc'],
    AlphaConvertPage: ['alphaConvert.whiteBgDesc', 'alphaConvert.blackBgDesc'],
    FormatConvertPage: ['formatConvert.pngDesc', 'formatConvert.jpegDesc', 'formatConvert.webpDesc'],
    CropPage: ['crop.centerDesc', 'crop.coverDesc', 'crop.aspectDesc', 'crop.edgesDesc'],
    ScalePage: ['scale.upscaleDesc', 'scale.downscaleDesc'],
    BlurNoisePage: ['blurNoise.tip'], PerspectivePage: ['perspective.tip'],
    PersonCropPage: ['personCrop.modelSourceDesc', 'personCrop.keepTagsTip'],
    ImageClusterPage: ['imageCluster.minClusterSizeTip', 'imageCluster.kmeansTip'],
    ImageDedupPage: ['imageDedup.emptyHint'],
    TagManagerPage: ['tagEditor.loadToShow'], TaggerPage: ['aiTagger.excludeTagsTip'],
    TagSortPage: ['tagSort.promptHint', 'tagRefine.promptHint'],
  };
  for (const [name, keys] of Object.entries(checks)) {
    const html = lib.page(name);
    for (const key of keys) {
      const [section, item] = key.split('.');
      assert.ok(html.includes(lib.locales['zh-CN'][section][item]), `${name}: ${key}`);
    }
  }
  assert.match(lib.page('BucketPreviewPage'), /role="group" aria-label="分桶方式"/);
  assert.match(lib.page('DatasetBalancerPage'), /aria-pressed="true" style="[^"]*border:1px/);
});

test('hybrid trigger word disables native autocomplete but retains the saved value', () => {
  const storage = globalThis.localStorage;
  try {
    globalThis.localStorage = {
      getItem: key => key === 'hybrid_trigger_word' ? 'saved_trigger' : null,
      setItem: () => {},
    };
    const html = lib.page('HybridTaggerTab');
    const input = html.match(/<input\b[^>]*\bid="hybrid-trigger-word"[^>]*>/)?.[0];
    assert.ok(input);
    assert.match(input, /autocomplete="off"/i);
    assert.match(input, /value="saved_trigger"/);
    assert.match(input, /class="form-input"/);
    assert.match(html, /<label\b[^>]*\bfor="hybrid-trigger-word"/);
    assert.doesNotMatch(input, /\b(?:readonly|disabled)=/);
  } finally {
    globalThis.localStorage = storage;
  }
});

test('hybrid default prompt matches the restored output format', () => {
  for (const outputFormat of ['txt', 'json', 'json_simplified']) {
    const restored = lib.restoreHybridSelection({ outputFormat }, []);
    assert.ok(restored.prompt, outputFormat);
    assert.equal(restored.prompt.includes('NL: <natural language description>'), outputFormat !== 'txt', outputFormat);
  }
});

test('warning logs keep one status icon and the completion detail', () => {
  const message = '[完成] a.png | 自然语言描述已补充 29 字/词 | TAG 37 | 5.9s | 疑似截断';
  const html = lib.progressLog([{ time: '12:00:00', status: 'warning', message }]);
  assert.equal(count(html, /class="[^"]*log-entry-icon warning[^"]*"/g), 1);
  assert.equal(count(html, /29 字\/词/g), 1);
  assert.equal(count(html, /疑似截断/g), 1);
  assert.ok(html.includes('log-entry-message warning'));
  assert.ok(!html.includes('⚠'));
});

test('progress stat badges render in the progress header next to the progress label', () => {
  const html = lib.progressLog([], { stats: { success: 4, skipped: 2, warnings: 1, failed: 3 } });
  const headerIdx = html.indexOf('progress-header-left');
  const badgesIdx = html.indexOf('log-stat-badges');
  const logPanelIdx = html.indexOf('log-panel-header');
  assert.ok(headerIdx > 0 && badgesIdx > headerIdx && badgesIdx < logPanelIdx);
  assert.match(html, /log-stat-badge is-ok[^>]*title="成功"[^>]*>.*4<\/span>/);
  assert.match(html, /log-stat-badge is-skip[^>]*title="跳过"[^>]*>.*2<\/span>/);
  assert.match(html, /log-stat-badge is-warn[^>]*title="警告"[^>]*>.*1<\/span>/);
  assert.match(html, /log-stat-badge is-err[^>]*title="失败"[^>]*>.*3<\/span>/);
});

test('both tagging tabs restore the warning slider below Top P within 1-500', () => {
  const storage = globalThis.localStorage;
  try {
    for (const [saved, expected] of [[null, 100], ['1', 1], ['250', 250], ['500', 500], ['9999', 500], ['bad', 100]]) {
      globalThis.localStorage = {
        getItem: key => key === 'hybrid_tagger_settings_v1' ? JSON.stringify({ shortReplyThreshold: saved })
          : key === 'llm_tagger_short_reply_threshold' ? saved : null,
        setItem: () => {},
      };
      for (const page of ['HybridTaggerTab', 'LlmTaggerTab']) {
        const html = lib.page(page);
        const slider = html.match(/<input\b[^>]*\bid="[^"]+-short-reply-threshold"[^>]*>/)?.[0];
        assert.ok(slider, page);
        for (const attribute of ['type="range"', 'min="1"', 'max="500"', 'step="1"', `value="${expected}"`]) {
          assert.ok(slider.includes(attribute), `${page}: ${attribute}`);
        }
        assert.ok(html.indexOf('-topP') < html.indexOf('-short-reply-threshold'));
        assert.match(html, /截断警告阈值/);
      }
    }
    for (const [saved, expected] of [[null, 300], ['-1', -1], ['0', 0], ['900', 900], ['999999', 86400], ['-5', 300], ['bad', 300]]) {
      globalThis.localStorage = {
        getItem: key => key === 'hybrid_tagger_settings_v1' ? JSON.stringify({ requestTimeoutSec: saved })
          : key === 'llm_tagger_request_timeout_sec' ? saved : null,
        setItem: () => {},
      };
      for (const page of ['HybridTaggerTab', 'LlmTaggerTab']) {
        const html = lib.page(page);
        const input = html.match(/<input\b[^>]*\bid="[^"]+-request-timeout"[^>]*>/)?.[0];
        assert.ok(input, page);
        for (const attribute of ['type="number"', 'min="-1"', 'max="86400"', `value="${expected}"`]) {
          assert.ok(input.includes(attribute), `${page}: ${attribute}`);
        }
        assert.match(html, /请求超时（秒）/);
      }
    }
  } finally {
    globalThis.localStorage = storage;
  }
});

test('every two-column processing page renders through ToolPageLayout', () => {
  const twoColumn = [
    'AestheticPage', 'AlphaConvertPage', 'BlurNoisePage', 'CropPage', 'FileKeeperPage', 'FilterPage', 'FlipPage',
    'FormatConvertPage', 'ImageClusterPage', 'PersonCropPage', 'PerspectivePage', 'ResolutionAnalyzePage', 'ScalePage', 'UpscalePage',
  ];
  for (const name of twoColumn) {
    const html = lib.page(name);
    assert.match(html, /^<div class="page"><div class="page-header">/, name);
    assert.equal(count(html, /class="ui-tool-grid"/g), 1, name);
    assert.equal(count(html, /class="ui-tool-col"/g), 2, name);
  }
});

test('filter action cards stack vertically and the option groups use the compact cards', () => {
  const filter = lib.page('FilterPage');
  assert.equal(count(filter, /class="ui-choice ui-choice-inline (is-selected )?is-column( is-danger)?"/g), 2);
  assert.equal(count(filter, /class="ui-choice ui-choice-inline (is-selected )?is-compact"/g), 4);
  assert.equal(count(lib.page('FileKeeperPage'), /class="ui-choice ui-choice-inline (is-selected )?is-compact"/g), 7);
  const formatConvert = lib.page('FormatConvertPage');
  assert.equal(count(formatConvert, /class="ui-choice ui-choice-inline (is-selected )?is-compact"/g), 6);
  assert.match(formatConvert, /\.avif/);
  assert.match(formatConvert, />AVIF</);
  // 其余页面的选项卡片保持常规尺寸
  assert.doesNotMatch(lib.page('FlipPage'), /is-compact/);
  assert.doesNotMatch(lib.page('ScalePage'), /is-compact/);
});

test('the rename-tags option names every sidecar the backend renames', () => {
  for (const [lng, dict] of Object.entries(lib.locales)) {
    for (const ext of ['.txt', '.json', '.caption']) {
      assert.ok(dict.batchRename.renameTags.includes(ext), `${lng} ${ext}`);
    }
  }
  lib.setLanguage('en');
  const html = lib.page('BatchRenamePage');
  assert.match(html, /Rename tag files too \(\.txt, \.json, \.caption\)/);
  // 页签栏是共用的 SegmentedTabs（含滑块胶囊）
  assert.match(html, /<div role="tablist" class="ui-seg"[^>]*><span class="ui-seg-pill"[^>]*><\/span><button type="button" role="tab" aria-selected="true" class="ui-seg-tab is-active">/);
  lib.setLanguage('zh-CN');
});

test('threshold sliders keep the in-flow spacing of the dedup panels', () => {
  const html = lib.thresholds();
  assert.equal(count(html, /<div class="form-group ui-range-flow" style="margin-bottom:12px">/g), 3);
  assert.equal(count(html, /style="color:#7c5cfc;font-size:13px;font-weight:700"/g), 3);
});

test('toggle buttons share one style: device, algorithm, feature and map theme', () => {
  const device = lib.device({ useGpu: true });
  assert.match(device, /class="ui-toggle ui-device-btn" aria-pressed="false" style="--toggle-color:#fbbf24"/);
  assert.match(device, /class="ui-toggle ui-device-btn" aria-pressed="true" style="--toggle-color:#4ade80"/);
  assert.match(lib.device({ useGpu: true, cpuDisabled: true }), /aria-pressed="false" disabled=""/);
  const cluster = lib.page('ImageClusterPage');
  // 2 个算法、3 个特征、2 个分布图主题、2 个设备
  assert.equal(count(cluster, /class="ui-toggle( ui-device-btn)?"/g), 9);
  assert.equal(count(cluster, /aria-pressed="true"/g), 4);
  assert.match(cluster, /--toggle-color:#60a5fa/);
  // 选中态的边框、底色、文字色都来自 .ui-toggle，按钮上不再写内联配色
  assert.doesNotMatch(cluster, /class="ui-toggle"[^>]*style="(?:[^"]*;)?(border|background|color):/);
});

test('ResultTable renders the shared header cells, scroll area and footer', () => {
  const html = lib.table({ extra: '9 items', footer: 'pager' });
  assert.match(html, /^<div class="ui-result-table"><div class="ui-result-table-head"><span class="ui-result-table-title">List<\/span>9 items<\/div>/);
  assert.match(html, /<div class="ui-result-table-scroll"><table class="ui-result-table-grid"><thead><tr>/);
  assert.match(html, /<th style="text-align:left;width:30px">#<\/th><th style="text-align:left">Name<\/th><th style="text-align:center;width:70px">Src<\/th>/);
  assert.match(html, /<tbody><tr><td>1<\/td><\/tr><\/tbody><\/table><\/div>pager<\/div>$/);
});

test('Modal merges dialog and title styles over the sectioned look', t => {
  // createPortal 的第二个参数在调用前求值，给一个占位的 document
  globalThis.document = { body: null };
  t.after(() => { delete globalThis.document; });
  const sectioned = lib.modal({ sectioned: true });
  assert.match(sectioned, /border-radius:16px/);
  assert.match(sectioned, /max-height:90vh/);
  assert.match(sectioned, /font-size:13px;font-weight:700/);
  // 元数据详情弹窗：标题 14/600、圆角 12、最大高度 85vh
  const detail = lib.modal({ sectioned: true, dialogStyle: { borderRadius: 12, maxHeight: '85vh' }, titleStyle: { fontSize: 14, fontWeight: 600 } });
  assert.match(detail, /border-radius:12px/);
  assert.match(detail, /max-height:85vh/);
  assert.doesNotMatch(detail, /max-height:90vh/);
  assert.match(detail, /font-size:14px;font-weight:600/);
  // 默认外观不变
  assert.match(lib.modal({}), /border-radius:12px;padding:20px 24px;min-width:320px;max-width:min\(480px, calc\(100vw - 32px\)\)/);
});

test('result pages use the shared panels, chips and path inputs', () => {
  const dedup = lib.page('ImageDedupPage');
  assert.equal(count(dedup, /<div class="ui-path-row is-sm" style="gap:6px">/g), 1);
  assert.doesNotMatch(dedup, /border-radius:var\(--radius-lg\);padding:20px/);
  const rename = lib.page('BatchRenamePage');
  // 序号重命名 1 个 + 查重重命名的 A、B 文件夹
  assert.equal(count(rename, /class="ui-path-row( is-sm)?"/g), 3);
  const metadata = lib.page('SdMetadataPage');
  assert.match(metadata, /<input id="[^"]+" class="form-input" placeholder="[^"]+" readOnly="" value=""\/>/);
  assert.equal(count(lib.page('BucketPreviewPage'), /class="ui-path-row"/g), 1);
  assert.equal(count(lib.page('ResolutionAnalyzePage'), /class="ui-path-row"/g), 1);
});

test('HomePage omits domain item count badges and ranks quick tools by actual usage', () => {
  const storage = globalThis.localStorage;
  const store = new Map();
  try {
    globalThis.localStorage = {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
    };
    const freshHome = lib.page('HomePage');
    assert.doesNotMatch(freshHome, /home-domain-count/);
    assert.doesNotMatch(freshHome, /\d+\s*项/);
    assert.deepEqual(
      lib.getQuickTools().map(p => p.path),
      ['/crop', '/scale', '/resolution-analyze', '/bucket-preview', '/image-dedup', '/dataset-balancer'],
    );

    // 首页和设置页不计入统计
    assert.equal(lib.recordToolUsage('/', 100), null);
    assert.equal(lib.recordToolUsage('/settings', 101), null);
    // 按使用次数降序，同次数按最近使用时间降序，其余用默认项补足 6 项
    lib.recordToolUsage('/format-convert', 100);
    lib.recordToolUsage('/format-convert', 200);
    lib.recordToolUsage('/tagger', 300);
    lib.recordToolUsage('/tagger', 400);
    lib.recordToolUsage('/tagger', 500);
    lib.recordToolUsage('/upscale', 600);
    lib.recordToolUsage('/sd-metadata', 700);
    assert.deepEqual(
      lib.getQuickTools().map(p => p.path),
      ['/tagger', '/format-convert', '/sd-metadata', '/upscale', '/crop', '/scale'],
    );

    const rankedHome = lib.page('HomePage');
    const labels = [...rankedHome.matchAll(/<div class="home-quick-label">([^<]+)<\/div>/g)].map(m => m[1]);
    assert.deepEqual(labels, ['图片打标', '图片格式转换', '图片元数据', '图片超分', '图片裁切', '图片缩放']);
  } finally {
    globalThis.localStorage = storage;
  }
});
