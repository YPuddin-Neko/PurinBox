import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
const { outputFiles } = buildSync({
  stdin: {
    contents: `
      export { default as zh } from './src/i18n/locales/zh-CN';
      export { default as en } from './src/i18n/locales/en';
      export { default as ja } from './src/i18n/locales/ja';
      export { detectSystemLanguage, resolveInitialLanguage } from './src/i18n';
    `,
    resolveDir: root,
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: () => null, setItem: () => {} }, configurable: true, writable: true,
});
const module = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, require);

function flatten(value, prefix = '', result = {}) {
  for (const [key, text] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (text && typeof text === 'object') flatten(text, path, result);
    else result[path] = text;
  }
  return result;
}

const locales = Object.fromEntries(
  ['zh', 'en', 'ja'].map(lang => [lang, flatten(module.exports[lang])]),
);

test('all locales contain the same translation keys', () => {
  const keys = Object.keys(locales.zh).sort();
  for (const [lang, values] of Object.entries(locales)) {
    assert.deepEqual(Object.keys(values).sort(), keys, lang);
  }
});

test('all pages and components resolve literal translation calls in every locale', () => {
  const files = ['pages', 'components'].flatMap(dir => readdirSync(new URL(`../../src/${dir}/`, import.meta.url), { recursive: true })
    .filter(file => file.endsWith('.tsx')).map(file => `src/${dir}/${file}`));
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const keys = new Set();
    const visit = node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteral(argument)) keys.add(argument.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    for (const [lang, values] of Object.entries(locales)) {
      for (const key of keys) assert.equal(typeof values[key], 'string', `${file}: ${lang}: ${key}`);
    }
  }
});

test('initial language follows saved preference or system locale with English fallback', () => {
  const { detectSystemLanguage, resolveInitialLanguage } = module.exports;
  assert.equal(detectSystemLanguage(['zh-CN']), 'zh-CN');
  assert.equal(detectSystemLanguage(['zh-TW', 'en-US']), 'zh-CN');
  assert.equal(detectSystemLanguage(['ja-JP']), 'ja');
  assert.equal(detectSystemLanguage(['en-US']), 'en');
  assert.equal(detectSystemLanguage(['fr-FR']), 'en');
  assert.equal(detectSystemLanguage(['C']), 'en');
  assert.equal(detectSystemLanguage([]), 'en');
  assert.equal(resolveInitialLanguage('zh-CN', ['en-US']), 'zh-CN');
  assert.equal(resolveInitialLanguage('ja', ['en-US']), 'ja');
  assert.equal(resolveInitialLanguage('invalid', ['en-US']), 'en');
  assert.equal(resolveInitialLanguage(null, ['zh-Hans']), 'zh-CN');
  assert.equal(resolveInitialLanguage(null, ['en-GB']), 'en');
});
