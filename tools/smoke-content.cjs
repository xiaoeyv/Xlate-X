/**
 * Content Script 划词流程冒烟测试（node tools/smoke-content.cjs）
 * 覆盖：bodyReady / readCache 竞态令牌检查，以及缓存原型的原型属性不误命中。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

const cardInstances = [];
class FakeCard {
  constructor() {
    this.state = 'closed';
    this.calls = [];
    this.renders = [];
    cardInstances.push(this);
  }
  open(anchor) {
    this.calls.push({ type: 'open', anchor });
  }
  renderLoading(opts) {
    this.state = 'loading';
    this.calls.push({ type: 'loading', opts });
  }
  renderSuccess(opts) {
    this.state = 'success';
    this.calls.push({ type: 'success', opts });
    this.renders.push(opts);
  }
  renderError(opts) {
    this.state = 'error';
    this.calls.push({ type: 'error', opts });
  }
  close() {
    this.state = 'closed';
    this.calls.push({ type: 'close' });
  }
  destroy() {
    this.state = 'destroyed';
    this.calls.push({ type: 'destroy' });
  }
}

class FakePageTranslator {
  getPair() {
    return { src: 'auto', tgt: 'zh-Hans' };
  }
  cancel() {}
  snapshot() {
    return { status: 'idle' };
  }
}

const domListeners = {};
const document = {
  body: {},
  readyState: 'complete',
  documentElement: { getAttribute: () => null },
  addEventListener(type, fn) {
    if (!domListeners[type]) domListeners[type] = [];
    domListeners[type].push(fn);
  },
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, setAttribute() {} })
};

let cacheGetMany = async () => ({ ok: true, hits: {} });
let cachePuts = [];
const engineCalls = [];
const pagehideListeners = [];

const sandbox = {
  console,
  Object,
  String,
  Number,
  Array,
  Set,
  Map,
  RegExp,
  JSON,
  Promise,
  Date,
  Error,
  TextEncoder,
  AbortController,
  document,
  location: { href: 'https://example.com/page' },
  navigator: { userAgent: 'Chrome/138' },
  isSecureContext: true,
  setTimeout(fn, ms, ...args) {
    if (ms === 30000) return 0; // 忽略划词 30s 看门狗，避免测试进程悬挂
    return setTimeout(fn, ms, ...args);
  },
  clearTimeout,
  addEventListener(type, fn) {
    if (type === 'pagehide') pagehideListeners.push(fn);
  },
  getSelection: () => null,
  chrome: {
    runtime: {
      id: 'test',
      sendMessage: async () => ({ ok: true, data: {} }),
      onMessage: {
        addListener(fn) {
          sandbox.__messageListener = fn;
        }
      }
    }
  }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);

for (const file of ['src/shared/constants.js', 'src/shared/messages.js', 'src/content/engine/lang.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;
CLT.domRules = {};
CLT.aiApi = { translatorSupported: () => true, detectorSupported: () => true };
CLT.pageCollector = {};
CLT.pageStyles = {};
CLT.content = { SelectionCard: FakeCard, PageTranslator: FakePageTranslator };
CLT.protector = { set: () => ({ enabled: false }), state: () => ({ enabled: false }) };
CLT.cacheClient = {
  getMany: (...args) => cacheGetMany(...args),
  putMany: async (src, tgt, entries) => {
    cachePuts.push({ src, tgt, entries });
    return { ok: true, stored: entries.length };
  }
};
CLT.detector = {
  resolveSource: async () => ({ ok: true, data: { lang: 'en', confidence: 0.9 } }),
  dispose: async () => true
};
CLT.engine = {
  configure() {},
  async translate(text) {
    engineCalls.push(text);
    return { ok: true, data: { text: `译:${text}` } };
  },
  dispose: async () => ({ ok: true })
};

vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/content/content.js'), 'utf8'), sandbox, {
  filename: 'src/content/content.js'
});

const card = cardInstances[0];

function dispatch(payload) {
  return new Promise((resolve) => {
    const message = CLT.messages.createRequest(CLT.MSG_TYPES.SELECTION_TRANSLATE, payload);
    sandbox.__messageListener(message, { id: 'test' }, (response) => resolve(response));
  });
}

(async () => {
  /* 1. bodyReady 之后旧请求已被取代：不能继续打开卡片/渲染旧选区 */
  document.body = null;
  document.readyState = 'loading';
  cacheGetMany = async () => ({ ok: true, hits: {} });
  const first = dispatch({ text: 'alpha selection', src: 'en', tgt: 'zh-Hans' });
  const second = dispatch({ text: 'beta selection', src: 'en', tgt: 'zh-Hans' });
  const domReadyListeners = domListeners.DOMContentLoaded || [];
  domReadyListeners.forEach((fn) => fn());
  const [firstRes, secondRes] = await Promise.all([first, second]);
  check(
    'bodyReady 后已被取代的旧划词返回 selection-superseded',
    firstRes && firstRes.ok && firstRes.data && firstRes.data.status === 'selection-superseded',
    firstRes
  );
  check(
    'bodyReady 后仅新划词完成翻译',
    secondRes && secondRes.ok && secondRes.data && secondRes.data.status === 'selection-translated',
    secondRes
  );
  check(
    '旧划词不会以自身文本渲染卡片',
    !card.calls.some(
      (call) =>
        (call.type === 'loading' || call.type === 'success') &&
        call.opts &&
        typeof call.opts.source === 'string' &&
        call.opts.source.includes('alpha selection')
    ),
    card.calls.map((call) => ({ type: call.type, source: call.opts && call.opts.source }))
  );

  /* 2. readCache 期间旧请求被取代：缓存命中结果不能覆盖新卡片 */
  document.body = {};
  document.readyState = 'complete';
  card.calls.length = 0;
  card.renders.length = 0;
  let resolveAlpha = null;
  cacheGetMany = (src, tgt, texts) => {
    const text = texts && texts[0];
    if (text === 'alpha cached') {
      return new Promise((resolve) => {
        resolveAlpha = resolve;
      });
    }
    if (text === 'beta cached') {
      return Promise.resolve({ ok: true, hits: { 'beta cached': 'beta-hit' } });
    }
    return Promise.resolve({ ok: true, hits: {} });
  };
  const cacheFirst = dispatch({ text: 'alpha cached', src: 'en', tgt: 'zh-Hans' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cacheSecond = dispatch({ text: 'beta cached', src: 'en', tgt: 'zh-Hans' });
  const cacheSecondRes = await cacheSecond;
  resolveAlpha({ ok: true, hits: { 'alpha cached': 'alpha-hit' } });
  const cacheFirstRes = await cacheFirst;
  check(
    'readCache 返回时旧划词已被取代并返回 selection-superseded',
    cacheFirstRes && cacheFirstRes.ok && cacheFirstRes.data && cacheFirstRes.data.status === 'selection-superseded',
    cacheFirstRes
  );
  check(
    'readCache 竞态下新划词使用自身缓存结果',
    cacheSecondRes && cacheSecondRes.ok && cacheSecondRes.data && cacheSecondRes.data.status === 'selection-cached',
    cacheSecondRes
  );
  check(
    '旧划词的缓存结果不会渲染成卡片内容',
    !card.renders.some((opts) => opts && opts.translation === 'alpha-hit') &&
      card.renders.some((opts) => opts && opts.translation === 'beta-hit'),
    card.renders.map((opts) => opts && opts.translation)
  );

  /* 3. 文本为 Object.prototype 属性名时，空命中对象不能误命中继承成员 */
  cacheGetMany = async () => ({ ok: true, hits: {} });
  const callsBefore = engineCalls.length;
  const protoRes = await dispatch({ text: 'constructor', src: 'en', tgt: 'zh-Hans' });
  check(
    '缓存命中对象无原型：constructor 不会命中 Object.prototype 而跳过推理',
    protoRes &&
      protoRes.ok &&
      protoRes.data &&
      protoRes.data.status === 'selection-translated' &&
      engineCalls.length === callsBefore + 1 &&
      card.state === 'success',
    { response: protoRes, engineCalls: engineCalls.slice(callsBefore), cardState: card.state }
  );

  /* 4. 划词把页面声明的语言传给检测入口（共用文字的目标语言需要上下文） */
  const previousGetAttribute = document.documentElement.getAttribute;
  const previousResolveSource = CLT.detector.resolveSource;
  let seenContextLang = null;
  document.documentElement.getAttribute = (name) => (name === 'lang' ? 'ru-RU' : null);
  CLT.detector.resolveSource = async (_text, opts) => {
    seenContextLang = opts ? opts.contextLang : null;
    return { ok: true, data: { lang: 'ru', confidence: 0.9, strategy: 'target', sameLanguage: true } };
  };
  try {
    const ruRes = await dispatch({ text: 'Привет мир', src: 'auto', tgt: 'ru' });
    check(
      '划词把页面声明语言作为 contextLang 传给检测器',
      seenContextLang === 'ru-RU' &&
        ruRes &&
        ruRes.ok &&
        ruRes.data &&
        ruRes.data.status === 'selection-same-language',
      { seenContextLang, response: ruRes }
    );
  } finally {
    document.documentElement.getAttribute = previousGetAttribute;
    CLT.detector.resolveSource = previousResolveSource;
  }

  let failed = 0;
  for (const item of results) {
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
    if (!item.pass) failed += 1;
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})().catch((err) => {
  console.error('[CLT] Content 冒烟测试异常：', err);
  process.exitCode = 1;
});
