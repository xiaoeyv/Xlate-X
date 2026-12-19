/**
 * 界面本地化冒烟测试（node tools/smoke-i18n.cjs）
 * 覆盖动态 title/aria-label 更新、data-i18n-attr 只托管声明属性、以及旧字符串替换。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

function makeElement(attrs, dataset) {
  const map = new Map(Object.entries(attrs || {}));
  return {
    dataset: dataset || {},
    map,
    hasAttribute(name) {
      return map.has(name);
    },
    getAttribute(name) {
      return map.has(name) ? map.get(name) : null;
    },
    setAttribute(name, value) {
      map.set(name, String(value));
    }
  };
}

const elements = [];
const doc = {
  documentElement: { setAttribute() {} },
  body: {},
  querySelectorAll(selector) {
    if (selector === '[data-i18n]') return [];
    if (selector === '[data-i18n-attr]') {
      return elements.filter((el) => el.dataset && el.dataset.i18nAttr);
    }
    if (selector === '[title],[aria-label]') {
      return elements.filter((el) => el.hasAttribute('title') || el.hasAttribute('aria-label'));
    }
    return [];
  },
  createTreeWalker() {
    return { nextNode: () => null };
  }
};

const sandbox = {
  console,
  Object,
  String,
  Set,
  RegExp,
  WeakMap,
  Map,
  Array,
  Number,
  document: doc,
  NodeFilter: { SHOW_TEXT: 4 }
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shared/i18n.js'), 'utf8'), sandbox, {
  filename: 'src/shared/i18n.js'
});

const I18N = sandbox.CLT.I18N;

const protectBtn = makeElement(
  {
    'data-i18n-attr': 'aria-label:ui.selectionProtection',
    title: '当前页面不支持脚本注入'
  },
  { i18nAttr: 'aria-label:ui.selectionProtection' }
);
const closeBtn = makeElement({ 'aria-label': '关闭' });
elements.push(protectBtn, closeBtn);

I18N.apply(doc, 'en');
check(
  'data-i18n-attr 托管的 aria-label 与未托管的 title 同时本地化',
  protectBtn.getAttribute('aria-label') === 'Selection protection' &&
    protectBtn.getAttribute('title') === 'Script injection is not supported on this page',
  { label: protectBtn.getAttribute('aria-label'), title: protectBtn.getAttribute('title') }
);
check('普通 aria-label 初次翻译', closeBtn.getAttribute('aria-label') === 'Close', closeBtn.getAttribute('aria-label'));

protectBtn.setAttribute('title', '正在切换…');
I18N.apply(doc, 'en');
check(
  '动态更新 title 后按新原文重新翻译，不被旧缓存覆盖',
  protectBtn.getAttribute('title') === 'Switching…',
  protectBtn.getAttribute('title')
);

closeBtn.setAttribute('aria-label', '正在翻译…');
I18N.apply(doc, 'en');
check(
  '动态更新 aria-label 后重新翻译',
  closeBtn.getAttribute('aria-label') === 'Translating…',
  closeBtn.getAttribute('aria-label')
);

I18N.apply(doc, 'zh');
check(
  '切回中文后 title 与 aria-label 都还原为中文',
  protectBtn.getAttribute('title') === '正在切换…' &&
    protectBtn.getAttribute('aria-label') === '划词保护' &&
    closeBtn.getAttribute('aria-label') === '正在翻译…',
  {
    title: protectBtn.getAttribute('title'),
    label: protectBtn.getAttribute('aria-label'),
    close: closeBtn.getAttribute('aria-label')
  }
);

I18N.apply(doc, 'en');
const failedLabel = I18N.translateText('Deutsch → 简体中文 · 失败');
check(
  '动态组合文案中的短后缀“失败”也会本地化',
  failedLabel.includes('Failed') && !failedLabel.includes('失败'),
  failedLabel
);
check(
  '页面预算开关文案中英文齐全',
  I18N.t('ui.pageBudgetEnabled', 'zh') === '启用整页翻译段落上限' &&
    I18N.t('ui.pageBudgetEnabled', 'en') === 'Enable page translation segment limit' &&
    I18N.t('ui.pageBudgetEnabledHint', 'en').includes('unlimited') &&
    I18N.t('ui.pageBudgetEnabledHint', 'zh').includes('无上限') &&
    I18N.t('ui.pageBudgetHint', 'zh').includes('开启时') &&
    I18N.translateText('关闭后不限制整页翻译的段落与字符预算（视为无上限）。下次整页翻译时生效。').includes('unlimited'),
  {
    en: I18N.t('ui.pageBudgetEnabled', 'en'),
    zh: I18N.t('ui.pageBudgetEnabled', 'zh'),
    hint: I18N.translateText('关闭后不限制整页翻译的段落与字符预算（视为无上限）。下次整页翻译时生效。')
  }
);

check(
  '滑杆单位文案中英文齐全',
  I18N.t('ui.tokensPerSecUnit', 'en') === 'tokens/s' &&
    I18N.t('ui.tokensPerSecUnit', 'zh') === '令牌/秒' &&
    I18N.t('ui.tokensUnit', 'en') === 'tokens' &&
    I18N.t('ui.segmentsUnit', 'zh') === '段',
  {
    tokensPerSec: I18N.t('ui.tokensPerSecUnit', 'en'),
    tokens: I18N.t('ui.tokensUnit', 'en'),
    segments: I18N.t('ui.segmentsUnit', 'zh')
  }
);

let failed = 0;
for (const item of results) {
  console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  if (!item.pass) failed += 1;
}
console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
