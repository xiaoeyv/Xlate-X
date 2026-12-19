/**
 * 缓存层纯逻辑冒烟测试
 * 运行：node tools/smoke-cache.cjs
 *
 * 覆盖：主键构造、体积估算、LRU 淘汰选择、消息装箱、哈希稳定性。
 * IndexedDB 本身不在 Node 里模拟，由真机 Options 面板（统计/清空）验证。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

const sandbox = {
  console,
  Object,
  Number,
  Math,
  String,
  JSON,
  Array,
  Set,
  RegExp,
  Promise,
  Date,
  TextEncoder,
  crypto: webcrypto
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.chrome = { runtime: { id: 'test', sendMessage: async () => ({ ok: true, data: {} }) } };

const metaRecords = [
  { key: 'v1|en|zh|b', src: 'en', tgt: 'zh', bytes: 100, lastUsedAt: 300 },
  { key: 'v1|en|zh|a', src: 'en', tgt: 'zh', bytes: 100, lastUsedAt: 100 },
  { key: 'v1|en|zh|c', src: 'en', tgt: 'zh', bytes: 100, lastUsedAt: 200 }
];
sandbox.indexedDB = {
  open() {
    const request = {};
    const db = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => {},
      transaction() {
        const tx = {};
        tx.objectStore = () => ({
          openCursor() {
            const cursorRequest = {};
            let index = 0;
            const emit = () => {
              if (index < metaRecords.length) {
                const value = metaRecords[index];
                index += 1;
                cursorRequest.result = {
                  value,
                  continue() {
                    Promise.resolve().then(emit);
                  }
                };
              } else {
                cursorRequest.result = null;
                Promise.resolve().then(() => {
                  if (typeof tx.oncomplete === 'function') tx.oncomplete();
                });
              }
              if (typeof cursorRequest.onsuccess === 'function') cursorRequest.onsuccess();
            };
            Promise.resolve().then(emit);
            return cursorRequest;
          }
        });
        return tx;
      }
    };
    Promise.resolve().then(() => {
      request.result = db;
      if (typeof request.onsuccess === 'function') request.onsuccess();
    });
    return request;
  }
};
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/shared/messages.js',
  'src/background/cache/idb.js',
  'src/background/cache/cache-store.js',
  'src/content/cache-client.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;
const logic = CLT.cacheLogic;
const client = CLT.cacheClient;
const results = [];

function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

(async () => {
  /* ---------- 1. 主键 ---------- */
  check(
    '主键含版本、源语言、目标语言与哈希',
    logic.keyOf('en', 'zh', 'abc123') === `v${CLT.CACHE_VERSION}|en|zh|abc123`,
    logic.keyOf('en', 'zh', 'abc123')
  );
  check(
    '同一段文本不同目标语言是两条记录',
    logic.keyOf('en', 'zh', 'h') !== logic.keyOf('en', 'ja', 'h')
  );
  check('版本前缀随 CACHE_VERSION 变化', logic.keyPrefix(2) === 'v2|', logic.keyPrefix(2));
  check(
    '旧版本键被判定为陈旧',
    logic.isStaleKey('v0|en|zh|hash') === true && logic.isStaleKey(logic.keyOf('en', 'zh', 'h')) === false
  );
  check('非字符串键按陈旧处理', logic.isStaleKey(undefined) === true && logic.isStaleKey(null) === true);

  /* ---------- 2. 哈希 ---------- */
  const h1 = await logic.hashText('Hello world');
  const h2 = await logic.hashText('Hello world');
  const h3 = await logic.hashText('Hello worlds');
  check('相同文本哈希相同', h1 === h2, h1);
  check('不同文本哈希不同', h1 !== h3);
  check('哈希长度固定 32 位十六进制', /^[0-9a-f]{32}$/.test(h1), h1);
  check('首尾空白不影响哈希', (await logic.hashText('  Hello world  ')) === h1);

  /* ---------- 3. 体积估算与预览 ---------- */
  check('估算体积随译文增长', logic.estimateBytes('很长很长的译文', 'src') > logic.estimateBytes('短', 'src'));
  check('预览截断到 80 字符', logic.previewOf('x'.repeat(200)).length === 81);

  /* ---------- 4. LRU 淘汰 ---------- */
  const records = [];
  for (let i = 0; i < 10; i += 1) {
    records.push({ key: `k${i}`, bytes: 100, lastUsedAt: i }); // k0 最旧
  }

  let doomed = logic.pickEvictions(records, { maxEntries: 10, maxBytes: 100000 });
  check('未超限不淘汰', doomed.length === 0, doomed);

  // 上限 5 的目标容量是 floor(5*0.9)=4，所以 10 条里要淘汰 6 条（而不是 5 条）
  doomed = logic.pickEvictions(records, { maxEntries: 5, maxBytes: 100000 });
  check('超条目上限时淘汰到目标容量 90%', doomed.length === 6, doomed);
  check('从最久未使用的开始淘汰', doomed[0] === 'k0' && doomed[4] === 'k4', doomed);

  const heavy = records.map((r) => ({ ...r, bytes: 1000 }));
  // 目标容量 4000*0.9=3600，每条 1000 字节 → 需要淘汰 7 条
  doomed = logic.pickEvictions(heavy, { maxEntries: 1000, maxBytes: 4000 });
  check('超体积上限时按体积淘汰', doomed.length === 7, doomed);

  doomed = logic.pickEvictions(records, { maxEntries: 0, maxBytes: 0 });
  check('上限为 0 时全部淘汰', doomed.length === 10, doomed.length);

  /* ---------- 4b. scanMeta 排序与原型安全命中 ---------- */
  const meta = await CLT.idb.scanMeta('translations');
  check(
    'scanMeta 按 lastUsedAt 升序返回（供 LRU 淘汰）',
    meta.map((record) => record.key).join(',') === 'v1|en|zh|a,v1|en|zh|c,v1|en|zh|b',
    meta.map((record) => record.key)
  );

  const savedIdb = CLT.idb;
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  CLT.idb = {
    async getMany(_store, keys) {
      return [
        { key: keys[0], translation: 'ctor', bytes: 10 },
        null,
        { key: keys[2], translation: 'proto', bytes: 10 },
        { key: keys[3], translation: 'normal', bytes: 10 }
      ];
    },
    async putMany() {
      return 0;
    }
  };
  try {
    const hitResult = await CLT.bg.cache.getMany({
      src: 'en',
      tgt: 'zh',
      texts: ['constructor', 'toString', '__proto__', 'normal']
    });
    check(
      '缓存命中对象无原型，原型属性不误命中且 __proto__ 可正常命中',
      Object.getPrototypeOf(hitResult.hits) === null &&
        hasOwn(hitResult.hits, 'constructor') &&
        hitResult.hits.constructor === 'ctor' &&
        !hasOwn(hitResult.hits, 'toString') &&
        hasOwn(hitResult.hits, '__proto__') &&
        hitResult.hits['__proto__'] === 'proto' &&
        hitResult.hits.normal === 'normal',
      {
        proto: Object.getPrototypeOf(hitResult.hits),
        keys: Object.keys(hitResult.hits),
        hits: hitResult.hits
      }
    );
  } finally {
    CLT.idb = savedIdb;
  }

  /* ---------- 5. 消息装箱 ---------- */
  const texts = [];
  for (let i = 0; i < 150; i += 1) texts.push('x'.repeat(100));
  let batches = client.packTexts(texts, 64, 20000);
  check('按条数切批（150 条 → 3 批）', batches.length === 3, batches.length);
  check('单批不超过 64 条', batches.every((batch) => batch.length <= 64));
  check('装箱不丢文本', batches.reduce((sum, batch) => sum + batch.length, 0) === 150);

  const long = ['y'.repeat(9000), 'z'.repeat(9000), 'w'.repeat(9000)];
  batches = client.packTexts(long, 64, 20000);
  // 前两条合计 18000 < 20000 可以同批，第三条才开新批
  check('按字符数切批（9000+9000 同批，第三条另起）', batches.length === 2, batches.length);
  check('单批不超过字符上限', batches.every((batch) => batch.join('').length <= 20000));

  const entries = [
    { text: 'a'.repeat(5000), translation: 'b'.repeat(5000) },
    { text: 'c'.repeat(5000), translation: 'd'.repeat(5000) }
  ];
  const entryBatches = client.packEntries(entries, 64, 12000);
  check('写入时把译文长度也算进体积', entryBatches.length === 2, entryBatches.length);

  check('空输入返回空批次', client.packTexts([]).length === 0 && client.packTexts(null).length === 0);

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
