/**
 * Options 批量下载冒烟测试
 * 运行：node tools/smoke-options.cjs
 *
 * 重点盯住一个真实事故：旧实现串行 await prepare()，
 * 第二个及之后的模型 create() 因 transient user activation 耗尽而秒失败。
 * 这里用「点击返回后立刻检查」的方式验证所有 prime 都在同一个同步任务里发出。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const results = [];
function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

/** 等待条件成立，替代固定 sleep：慢机器上不会因防抖/异步延迟不足而偶发失败 */
async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 3000);
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return !!predicate();
}

function makeElement(id, tag) {
  return {
    id,
    tagName: tag || 'DIV',
    textContent: '',
    title: '',
    className: '',
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    style: { setProperty(key, value) { this[key] = value; } },
    dataset: {},
    children: [],
    handlers: {},
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      this.handlers[type] = fn;
    },
    dispatch(type) {
      for (const fn of this.listeners[type] || []) fn();
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    setAttribute(key, value) {
      this[key] = String(value);
    },
    getAttribute(key) {
      return this[key] === undefined ? null : this[key];
    },
    removeAttribute(key) {
      delete this[key];
    },
    querySelector() {
      return null;
    },
    classList: { contains: () => false }
  };
}

const ids = [
  'version', 'env-translator', 'env-detector', 'env-secure', 'env-browser', 'env-note',
  'source-lang', 'target-lang', 'default-mode', 'auto-prompt', 'auto-prompt-note',
  'dynamic-content', 'translate-iframes', 'page-budget-enabled', 'page-budget-slider', 'page-budget',
  'debug', 'settings-toast', 'model-source', 'model-target', 'detector-status', 'btn-detector',
  'detector-note', 'pair-status', 'btn-pair', 'pair-note', 'btn-manage-languages',
  'manage-note', 'pair-progress', 'pair-progress-bar', 'engine-stats', 'cache-status',
  'cache-note', 'cache-enabled', 'cache-max', 'rate-limit-enabled', 'rate-limit-refill-slider',
  'rate-limit-refill', 'rate-limit-capacity-slider', 'rate-limit-capacity', 'btn-clear-cache', 'batch-download',
  'batch-list', 'btn-batch-download', 'batch-progress', 'batch-progress-bar', 'batch-note'
];
const elements = {};
for (const id of ids) {
  const tag = id.startsWith('btn-')
    ? 'BUTTON'
    : id.includes('-lang') || id === 'default-mode' || id === 'cache-max'
      ? 'SELECT'
      : id === 'auto-prompt' || id.includes('content') || id.includes('iframes') ||
          id === 'debug' || id === 'cache-enabled' || id === 'rate-limit-enabled' ||
          id === 'page-budget-enabled' || id.endsWith('-slider') ||
          id === 'page-budget' || id === 'rate-limit-refill' || id === 'rate-limit-capacity'
        ? 'INPUT'
        : 'DIV';
  elements[id] = makeElement(id, tag);
}
elements['rate-limit-enabled'].type = 'checkbox';
elements['cache-enabled'].type = 'checkbox';
elements['page-budget-enabled'].type = 'checkbox';
for (const id of [
  'page-budget', 'page-budget-slider',
  'rate-limit-refill', 'rate-limit-refill-slider',
  'rate-limit-capacity', 'rate-limit-capacity-slider'
]) {
  elements[id].type = id.endsWith('-slider') ? 'range' : 'number';
}
elements['batch-download'].hidden = true;
elements['batch-progress'].hidden = true;

const requested = 'en>zh-Hans,d,de>zh-Hans';
const savedPayloads = [];
let serverAutoPrompt = true; // 模拟设置里 autoPrompt=true 但站点授权已被撤销
let failDePrime = true;
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  Date,
  Promise,
  Object,
  Array,
  String,
  Number,
  Map,
  Set,
  RegExp,
  JSON,
  Error,
  TextEncoder,
  URLSearchParams,
  document: {
    getElementById: (id) => elements[id] || makeElement(id),
    createElement: (tag) => makeElement('new', tag),
    querySelectorAll: () => [],
    createTreeWalker: () => ({ nextNode: () => null })
  },
  NodeFilter: { SHOW_TEXT: 4 },
  location: { search: `?download=${encodeURIComponent(requested)}` },
  navigator: { userAgent: 'Chrome/138' },
  chrome: {
    runtime: {
      getManifest: () => ({ version: '1.0.3' }),
      sendMessage: (message, cb) => {
        let data;
        if (message.type === 'settings.get') {
          data = { ...sandbox.CLT.DEFAULT_SETTINGS, autoPrompt: serverAutoPrompt };
        } else if (message.type === 'settings.set') {
          savedPayloads.push(message.payload);
          if (message.payload && typeof message.payload.autoPrompt === 'boolean') {
            serverAutoPrompt = message.payload.autoPrompt;
          }
          data = {
            settings: { ...sandbox.CLT.DEFAULT_SETTINGS, autoPrompt: serverAutoPrompt, ...message.payload },
            applied: Object.keys(message.payload || {}),
            rejected: []
          };
        } else {
          data = {};
        }
        const response = { ok: true, data };
        if (cb) Promise.resolve().then(() => cb(response));
        return Promise.resolve(response);
      }
    },
    tabs: { create: (props, cb) => cb && cb({ id: 2 }) },
    permissions: {
      contains: async () => false,
      request: async () => false,
      remove: async () => true
    }
  }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.addEventListener = () => {};
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/shared/messages.js',
  'src/shared/i18n.js',
  'src/content/engine/lang.js',
  'src/content/engine/api.js',
  'src/content/engine/errors.js',
  'src/content/engine/queue.js',
  'src/content/engine/detector.js',
  'src/content/engine/engine.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;
const calls = [];
let syncPrimeCount = 0;
let cacheStatsCalls = 0;

CLT.cacheClient = {
  stats: async () => {
    cacheStatsCalls += 1;
    const last = savedPayloads[savedPayloads.length - 1] || {};
    const enabled = last.cacheEnabled !== false;
    const maxEntries = last.cacheMaxEntries || sandbox.CLT.LIMITS.CACHE_MAX_ENTRIES;
    return {
      ok: true,
      data: { entries: enabled ? 2 : 0, bytes: 120, pairs: 1, maxEntries, enabled }
    };
  },
  getMany: async () => ({ ok: true, hits: {} }),
  putMany: async () => ({ ok: true, stored: 0 }),
  clear: async () => ({ ok: true, data: { cleared: 0 } })
};

CLT.detector = {
  availability: async () => ({ ok: true, data: { status: 'downloadable' } }),
  prime() {
    syncPrimeCount += 1;
    calls.push('detector');
    return Promise.resolve({ ok: true, data: { status: 'available' } });
  },
  prepare: async () => ({ ok: true, data: { status: 'available' } })
};

CLT.engine = {
  capabilities: () => ({ translator: true, detector: true, secureContext: true }),
  availability: async () => ({ ok: true, data: { status: 'downloadable', identity: false } }),
  prime(pair) {
    syncPrimeCount += 1;
    const key = `${pair.source}>${pair.target}`;
    calls.push(key);
    if (key === 'de>zh-Hans' && failDePrime) {
      // 模拟用户看到的那次失败，验证错误码可读
      return Promise.resolve({
        ok: false,
        error: { code: 'E_NEED_USER_GESTURE', message: '需要用户手势', detail: null }
      });
    }
    return Promise.resolve({ ok: true, data: { status: 'available' } });
  },
  prepare: async () => ({ ok: true, data: { status: 'available' } }),
  stats: () => ({ poolSize: 0, queue: { pending: 0 }, created: 0, destroyed: 0 })
};

vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/ui/options/options.js'), 'utf8'), sandbox, {
  filename: 'options.js'
});

(async () => {
  await waitFor(() => elements['batch-download'].hidden === false);
  await waitFor(() => savedPayloads.some((payload) => payload.autoPrompt === false));

  check('带参数打开时显示批量面板', elements['batch-download'].hidden === false);
  check(
    '权限已失效时自动提示回写 autoPrompt=false 且 UI 回到关闭',
    elements['auto-prompt'].checked === false &&
      savedPayloads.some((payload) => payload.autoPrompt === false) &&
      elements['auto-prompt-note'].textContent.includes('授权已失效'),
    { checked: elements['auto-prompt'].checked, saved: savedPayloads.slice(0, 2), note: elements['auto-prompt-note'].textContent }
  );
  check(
    '列表包含语言对与检测模型',
    elements['batch-list'].children.length === 3 &&
      elements['batch-list'].children.some((item) => item.textContent.includes('Deutsch → 简体中文')),
    elements['batch-list'].children.map((item) => item.textContent)
  );

  // 点击处理器是 async 的：调用返回后、任何 await 结算前，三个 prime 都必须已经发出
  elements['btn-batch-download'].handlers.click();
  check(
    '三个模型在点击的同一个同步任务里 prime',
    syncPrimeCount === 3,
    syncPrimeCount
  );
  check('同步派发顺序与列表一致', calls.join(',') === 'en>zh-Hans,detector,de>zh-Hans', calls);

  await waitFor(
    () =>
      elements['batch-list'].children[0] &&
      elements['batch-list'].children[0].dataset.tone === 'ok' &&
      elements['batch-list'].children[2] &&
      elements['batch-list'].children[2].dataset.tone === 'danger'
  );

  const failedItem = elements['batch-list'].children[2];
  check('失败项带可读错误码', String(failedItem.title).includes('E_NEED_USER_GESTURE'), failedItem.title);
  check(
    '汇总文案列出失败原因而不是 [object Object]',
    elements['batch-note'].textContent.includes('E_NEED_USER_GESTURE') &&
      !elements['batch-note'].textContent.includes('[object Object]'),
    elements['batch-note'].textContent
  );
  check('成功项与失败项分别标记',
    elements['batch-list'].children[0].dataset.tone === 'ok' &&
      failedItem.dataset.tone === 'danger',
    elements['batch-list'].children.map((item) => item.dataset.tone));

  /* 重新下载失败项：只重试失败模型，不重复处理已成功项 */
  const callsBeforeRetry = calls.length;
  const primesBeforeRetry = syncPrimeCount;
  failDePrime = false;
  elements['btn-batch-download'].handlers.click();
  check(
    '重试失败项只同步 prime 失败模型',
    syncPrimeCount === primesBeforeRetry + 1 &&
      calls.length === callsBeforeRetry + 1 &&
      calls[calls.length - 1] === 'de>zh-Hans',
    { calls: calls.slice(callsBeforeRetry), syncPrimeCount }
  );
  await waitFor(
    () => failedItem.dataset.tone === 'ok' && elements['btn-batch-download'].disabled === true
  );
  check(
    '失败项重试成功后按钮禁用并显示已全部下载',
    failedItem.dataset.tone === 'ok' &&
      elements['btn-batch-download'].disabled === true &&
      elements['btn-batch-download'].textContent === '已全部下载',
    { tone: failedItem.dataset.tone, disabled: elements['btn-batch-download'].disabled, text: elements['btn-batch-download'].textContent }
  );

  /* 自动提示：勾选但用户拒绝授权时必须回滚，不能把 autoPrompt=true 存进去 */
  check('自动提示默认关闭', elements['auto-prompt'].checked === false);
  elements['auto-prompt'].checked = true;
  elements['auto-prompt'].handlers.change();
  await waitFor(() => elements['auto-prompt'].checked === false);
  check('未授权时勾选自动回滚', elements['auto-prompt'].checked === false, elements['auto-prompt'].checked);
  check(
    '回滚时给出可读提示',
    elements['auto-prompt-note'].textContent.includes('未获得站点授权'),
    elements['auto-prompt-note'].textContent
  );

  /* 推理限流：默认开启 + 滑杆/数字输入同步、夹紧、开关禁用 */
  check(
    '限流默认开启且滑杆/数字输入可用',
    elements['rate-limit-enabled'].checked === true &&
      elements['rate-limit-refill'].value === '8' &&
      elements['rate-limit-refill-slider'].value === '8' &&
      elements['rate-limit-capacity'].value === '16' &&
      elements['rate-limit-capacity-slider'].value === '16' &&
      elements['rate-limit-refill'].disabled === false &&
      elements['rate-limit-refill-slider'].disabled === false &&
      elements['rate-limit-capacity'].disabled === false &&
      elements['rate-limit-capacity-slider'].disabled === false,
    {
      enabled: elements['rate-limit-enabled'].checked,
      refill: elements['rate-limit-refill'].value,
      refillSlider: elements['rate-limit-refill-slider'].value,
      capacity: elements['rate-limit-capacity'].value,
      capacitySlider: elements['rate-limit-capacity-slider'].value
    }
  );
  check(
    '限流滑杆/数字输入边界来自既有安全范围',
    elements['rate-limit-refill-slider'].min === '2' &&
      elements['rate-limit-refill-slider'].max === '32' &&
      elements['rate-limit-capacity-slider'].min === '4' &&
      elements['rate-limit-capacity-slider'].max === '64' &&
      elements['rate-limit-refill'].min === '2' &&
      elements['rate-limit-capacity'].max === '64',
    {
      refill: [elements['rate-limit-refill'].min, elements['rate-limit-refill'].max],
      capacity: [elements['rate-limit-capacity'].min, elements['rate-limit-capacity'].max]
    }
  );

  elements['rate-limit-refill-slider'].value = '16';
  elements['rate-limit-refill-slider'].dispatch('input');
  check('拖动滑杆实时更新数字输入', elements['rate-limit-refill'].value === '16', elements['rate-limit-refill'].value);
  elements['rate-limit-capacity'].value = '32';
  elements['rate-limit-capacity'].dispatch('input');
  check('输入数字实时更新滑杆位置', elements['rate-limit-capacity-slider'].value === '32', elements['rate-limit-capacity-slider'].value);
  elements['rate-limit-capacity'].dispatch('change');
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.rateLimitEnabled === true &&
      last.rateLimitRefill === 16 &&
      last.rateLimitCapacity === 32 &&
      elements['settings-toast'].textContent === 'Saved';
  });
  const lastSaved = savedPayloads[savedPayloads.length - 1] || {};
  check(
    '启用的限流参数随表单保存',
    lastSaved.rateLimitRefill === 16 &&
      lastSaved.rateLimitCapacity === 32 &&
      lastSaved.rateLimitEnabled === true,
    lastSaved
  );

  elements['rate-limit-refill'].value = '7';
  elements['rate-limit-refill'].dispatch('input');
  elements['rate-limit-refill'].dispatch('change');
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.rateLimitRefill === 7 && last.rateLimitCapacity === 32;
  });
  check(
    '区间内自定义限流数字可保存并同步滑杆',
    savedPayloads[savedPayloads.length - 1].rateLimitRefill === 7 &&
      elements['rate-limit-refill-slider'].value === '7',
    { saved: savedPayloads[savedPayloads.length - 1].rateLimitRefill, slider: elements['rate-limit-refill-slider'].value }
  );

  elements['rate-limit-refill'].value = '99';
  elements['rate-limit-refill'].dispatch('input');
  check('越界输入时滑杆立即夹紧到上限', elements['rate-limit-refill-slider'].value === '32', elements['rate-limit-refill-slider'].value);
  elements['rate-limit-refill'].dispatch('change');
  check(
    'change 时数字输入夹紧到上限',
    elements['rate-limit-refill'].value === '32' && elements['rate-limit-refill-slider'].value === '32',
    { number: elements['rate-limit-refill'].value, slider: elements['rate-limit-refill-slider'].value }
  );
  elements['rate-limit-capacity'].value = '1';
  elements['rate-limit-capacity'].dispatch('blur');
  check(
    'blur 时数字输入夹紧到下限',
    elements['rate-limit-capacity'].value === '4' && elements['rate-limit-capacity-slider'].value === '4',
    { number: elements['rate-limit-capacity'].value, slider: elements['rate-limit-capacity-slider'].value }
  );
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.rateLimitRefill === 32 && last.rateLimitCapacity === 4;
  });
  check(
    '夹紧后的限流参数随表单保存',
    savedPayloads[savedPayloads.length - 1].rateLimitRefill === 32 &&
      savedPayloads[savedPayloads.length - 1].rateLimitCapacity === 4,
    savedPayloads[savedPayloads.length - 1]
  );

  elements['rate-limit-enabled'].checked = false;
  elements['rate-limit-enabled'].dispatch('change');
  check(
    '关闭限流后滑杆与数字输入全部禁用',
    elements['rate-limit-refill'].disabled === true &&
      elements['rate-limit-refill-slider'].disabled === true &&
      elements['rate-limit-capacity'].disabled === true &&
      elements['rate-limit-capacity-slider'].disabled === true
  );
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.rateLimitEnabled === false && elements['settings-toast'].textContent === 'Saved';
  });
  check(
    '关闭限流后保存 false',
    savedPayloads[savedPayloads.length - 1].rateLimitEnabled === false,
    savedPayloads[savedPayloads.length - 1].rateLimitEnabled
  );
  elements['rate-limit-enabled'].checked = true;
  elements['rate-limit-enabled'].dispatch('change');
  check(
    '重新开启限流后滑杆与数字输入恢复可用',
    elements['rate-limit-refill'].disabled === false &&
      elements['rate-limit-refill-slider'].disabled === false &&
      elements['rate-limit-capacity'].disabled === false &&
      elements['rate-limit-capacity-slider'].disabled === false
  );
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.rateLimitEnabled === true && elements['settings-toast'].textContent === 'Saved';
  });

  check(
    '页面预算默认启用并显示滑杆/数字输入',
    elements['page-budget-enabled'].checked === true &&
      elements['page-budget'].disabled === false &&
      elements['page-budget-slider'].disabled === false &&
      elements['page-budget'].value === '1200' &&
      elements['page-budget-slider'].value === '1200' &&
      elements['page-budget-slider'].min === '600' &&
      elements['page-budget-slider'].max === '19200',
    {
      enabled: elements['page-budget-enabled'].checked,
      disabled: elements['page-budget'].disabled,
      value: elements['page-budget'].value,
      slider: elements['page-budget-slider'].value,
      bounds: [elements['page-budget-slider'].min, elements['page-budget-slider'].max]
    }
  );
  elements['page-budget-enabled'].checked = false;
  elements['page-budget-enabled'].dispatch('change');
  check(
    '关闭段落上限后滑杆与数字输入都被禁用',
    elements['page-budget'].disabled === true && elements['page-budget-slider'].disabled === true
  );
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.pageBudgetEnabled === false && elements['settings-toast'].textContent === 'Saved';
  });
  check(
    '关闭段落上限随表单保存 false',
    savedPayloads[savedPayloads.length - 1].pageBudgetEnabled === false,
    savedPayloads[savedPayloads.length - 1].pageBudgetEnabled
  );
  elements['page-budget-enabled'].checked = true;
  elements['page-budget-enabled'].dispatch('change');
  check(
    '重新开启后滑杆与数字输入恢复可用',
    elements['page-budget'].disabled === false && elements['page-budget-slider'].disabled === false
  );
  elements['page-budget-slider'].value = '4800';
  elements['page-budget-slider'].dispatch('input');
  check('段落上限滑杆实时更新数字输入', elements['page-budget'].value === '4800', elements['page-budget'].value);
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.pageBudgetEnabled === true &&
      last.pageBudgetUnits === 4800 &&
      elements['settings-toast'].textContent === 'Saved';
  });
  check(
    '开启段落上限时保存所选上限',
    savedPayloads[savedPayloads.length - 1].pageBudgetEnabled === true &&
      savedPayloads[savedPayloads.length - 1].pageBudgetUnits === 4800,
    {
      enabled: savedPayloads[savedPayloads.length - 1].pageBudgetEnabled,
      units: savedPayloads[savedPayloads.length - 1].pageBudgetUnits
    }
  );
  elements['page-budget'].value = '5000';
  elements['page-budget'].dispatch('input');
  check('段落上限输入数字实时更新滑杆', elements['page-budget-slider'].value === '5000', elements['page-budget-slider'].value);
  elements['page-budget'].dispatch('change');
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.pageBudgetUnits === 5000 && elements['settings-toast'].textContent === 'Saved';
  });
  check(
    '区间内自定义段落上限可保存',
    savedPayloads[savedPayloads.length - 1].pageBudgetUnits === 5000,
    savedPayloads[savedPayloads.length - 1].pageBudgetUnits
  );
  elements['page-budget'].value = '99999';
  elements['page-budget'].dispatch('change');
  check(
    '段落上限越界值在 change 时夹紧到上限',
    elements['page-budget'].value === '19200' && elements['page-budget-slider'].value === '19200',
    { number: elements['page-budget'].value, slider: elements['page-budget-slider'].value }
  );
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.pageBudgetUnits === 19200 && elements['settings-toast'].textContent === 'Saved';
  });
  check(
    '保存结果显示在顶部 Toast（默认英文界面）',
    elements['settings-toast'].className === 'toast is-visible' &&
      elements['settings-toast'].textContent === 'Saved' && elements['settings-toast'].dataset.tone === 'ok'
  );

  /* 缓存面板：保存成功后刷新统计，不显示保存前的旧值 */
  check('缓存面板初始统计显示上限', elements['cache-note'].textContent.includes('上限 5000 条'), elements['cache-note'].textContent);
  const cacheCallsBefore = cacheStatsCalls;
  elements['cache-max'].value = '2000';
  elements['cache-max'].dispatch('change');
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.cacheMaxEntries === 2000 && elements['cache-note'].textContent.includes('上限 2000 条');
  });
  check(
    '保存缓存上限后自动刷新缓存统计',
    savedPayloads[savedPayloads.length - 1].cacheMaxEntries === 2000 &&
      elements['cache-note'].textContent.includes('上限 2000 条') &&
      cacheStatsCalls > cacheCallsBefore,
    { note: elements['cache-note'].textContent, calls: cacheStatsCalls - cacheCallsBefore }
  );
  elements['cache-enabled'].checked = false;
  elements['cache-enabled'].dispatch('change');
  await waitFor(() => {
    const last = savedPayloads[savedPayloads.length - 1] || {};
    return last.cacheEnabled === false && elements['cache-note'].textContent.includes('缓存已在下方关闭');
  });
  check(
    '关闭缓存后保存并刷新为已关闭提示',
    savedPayloads[savedPayloads.length - 1].cacheEnabled === false &&
      elements['cache-note'].textContent.includes('缓存已在下方关闭'),
    elements['cache-note'].textContent
  );

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})().catch((err) => {
  console.error('[CLT] Options 冒烟测试异常：', err);
  process.exitCode = 1;
});
