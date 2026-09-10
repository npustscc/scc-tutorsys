// 名單同步的兩個專用通道（2026-08-18）。
//
// 這一組的重點是**權限切得剛好夠用**，因為同步帳號的密碼存在自架端的 .env 裡：
//   ① 只有 importer 這個服務帳號叫得動（其他人一律 forbidden，即使是 admin——
//      admin 本來就有正規的 adminUpsert* 可用，不需要走這條）
//   ② 那個帳號被停用時這兩個通道一起失效（fail-closed）
//   ③ **只准寫 deptAssistants 與 safetyOfficers**。users 的 role:'admin' 直接是管理員，
//      而 staffLeads 命中時 resolveRoles_ 會同時給 isAdmin——開放寫入等於留下
//      「憑一組存在檔案裡的密碼把自己變成管理員」這條路。

const test = require('node:test');
const assert = require('node:assert');
const { load } = require('./harness');

function makeSandbox() {
  return load(['requireSyncService_'], { IMPORTER_ACCOUNT_EMAIL_: 'importer@heartnpust.tw' });
}
const IMPORTER = 'importer@heartnpust.tw';

test('只有同步服務帳號叫得動（連 admin 都不行——它有正規的 action 可用）', () => {
  const S = makeSandbox();
  assert.doesNotThrow(() => S.requireSyncService_({ email: IMPORTER, deptAssistantOf: ['農園系'] }));
  assert.throws(() => S.requireSyncService_({ email: 'boss@x.com', isAdmin: true, deptAssistantOf: ['農園系'] }), /forbidden/);
  assert.throws(() => S.requireSyncService_({ email: '', deptAssistantOf: ['農園系'] }), /forbidden/);
  assert.throws(() => S.requireSyncService_(null), /forbidden/);
});

test('email 比對不分大小寫（設定檔可能大小寫不同）', () => {
  const S = makeSandbox();
  assert.doesNotThrow(() => S.requireSyncService_({ email: 'Importer@HeartNPUST.tw', deptAssistantOf: ['農園系'] }));
});

test('🔒 這個帳號被停用（deptAssistantOf 空）→ 兩個通道一起失效', () => {
  const S = makeSandbox();
  assert.throws(() => S.requireSyncService_({ email: IMPORTER, deptAssistantOf: [] }), /forbidden/);
  assert.throws(() => S.requireSyncService_({ email: IMPORTER }), /forbidden/);
});

test('🔒 可寫清單只有兩份，users／staffLeads／staffAssistants 不在裡面', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'dev', 'Code.gs'), 'utf8');
  const m = /const SYNC_WRITABLE_LISTS_ = (\[[^\]]*\])/.exec(src);
  assert.ok(m, '找不到 SYNC_WRITABLE_LISTS_');
  const writable = JSON.parse(m[1].replace(/'/g, '"'));
  assert.deepEqual(writable.sort(), ['deptAssistants', 'safetyOfficers']);
  for (const forbidden of ['users', 'staffLeads', 'staffAssistants']) {
    assert.equal(writable.includes(forbidden), false,
      forbidden + ' 不可寫——它等於可以把自己變成管理員');
  }
});

// ── 同步不可以復活墓碑（2026-09-04 事故）──────────────────────────────────
// applyUpsertDeleteFields_ 對「沒帶 deleted 欄位」的輸入會強制寫 deleted:false 並砍掉
// 墓碑欄位。那個後門是給人類 admin 在後台復原誤刪用的，但自動同步走的是同一條路，
// 於是每 5 分鐘把對面的刪除復活一次。實際抓到：一筆改名後應該是墓碑的列被 importer
// 在凌晨改成 deleted:false，舊信箱與新信箱同時是有效的系辦助理授權。
function makeUpsertSandbox(deptAssistants, extraConfig, accounts) {
  const store = {
    'config.json': Object.assign({ deptAssistants: deptAssistants }, extraConfig || {}),
    'localAccounts.json': accounts || {},
  };
  const S = load(['upsertDeptAssistantCore_', 'applyUpsertDeleteFields_',
    'cleanupLocalAccountIfOrphan_', 'stillHasListIdentity_', 'readConfigForWrite_'], {
    BOOTSTRAP_ADMINS: ['boot@x.com'],
    // 寫入路徑改用 readConfigForWrite_（讀失敗會 throw，不吞錯）——這裡要忠實模擬：
    // 讀不到就丟例外，而不是回一個空殼。
    readJson_: function (arg) {
      const path = (arg && arg.path) || arg;
      if (store[path] === undefined) throw new Error('讀不到 ' + path);
      return store[path];
    },
    withLock_: function (fn) { return fn(); },
    readJsonSafe_: function (p, ctx, dflt) { return store[p] !== undefined ? store[p] : dflt; },
    writeJsonPath_: function (p, v) { store[p] = v; },
    appendAuditLog_: function () {},
    normalizeDeptAssistantDeptIds_: function (ids) { return { ok: true, deptIds: ids || [] }; },
  });
  S.__store = store;
  return S;
}
const TOMB = { email: 'a@x.com', name: '甲', deptIds: ['農園系'], deleted: true,
  deletedAt: '2026-08-19T10:00:00Z', deletedBy: 'boss@x.com', renamedTo: 'b@x.com' };

test('🔒 同步送來一筆活的、而這邊已經是墓碑 → 拒絕，不復活', () => {
  const S = makeUpsertSandbox([TOMB]);
  assert.throws(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'a@x.com', name: '甲', deptIds: ['農園系'] }, noResurrect: true },
    {}, 'importer@heartnpust.tw'), /已經刪除/);
  assert.equal(S.__store['config.json'].deptAssistants[0].deleted, true, '墓碑要原封不動');
});

test('🔒 墓碑的大小寫跟送來的不一樣 → 照樣拒絕（findIndex 是大小寫敏感的，那是另一種復活）', () => {
  const S = makeUpsertSandbox([Object.assign({}, TOMB, { email: 'A@X.com' })]);
  assert.throws(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'a@x.com', name: '甲', deptIds: ['農園系'] }, noResurrect: true },
    {}, 'importer@heartnpust.tw'), /已經刪除/);
  assert.equal(S.__store['config.json'].deptAssistants.length, 1, '不可以多長出一列活的');
});

test('🔒 同步送來的是刪除（deleted:true）→ 照樣要放行，刪除本來就該傳得過來', () => {
  const S = makeUpsertSandbox([{ email: 'a@x.com', name: '甲', deptIds: ['農園系'] }]);
  assert.doesNotThrow(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'a@x.com', deleted: true }, noResurrect: true },
    {}, 'importer@heartnpust.tw'));
  assert.equal(S.__store['config.json'].deptAssistants[0].deleted, true);
});

test('人類 admin 在後台復原誤刪 → 後門保留（沒有 noResurrect 就照舊）', () => {
  const S = makeUpsertSandbox([TOMB]);
  assert.doesNotThrow(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'a@x.com', name: '甲', deptIds: ['農園系'] } },
    {}, 'boss@x.com'));
  assert.equal(S.__store['config.json'].deptAssistants[0].deleted, false, '後台復原要真的復原得了');
});

test('同步送來一筆這邊沒有的 → 正常新增，守門不擋', () => {
  const S = makeUpsertSandbox([]);
  assert.doesNotThrow(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'new@x.com', name: '乙', deptIds: ['農園系'] }, noResurrect: true },
    {}, 'importer@heartnpust.tw'));
  assert.equal(S.__store['config.json'].deptAssistants.length, 1);
});

// ── 白名單刪掉一個人 → 這一側的登入帳號也要收掉 ───────────────────────────────
// 「停用一個人」原本要做四件事（兩層 × 兩個後端），而實際發生的是只做了一件：
// 15 個系辦助理的白名單被刪，登入帳號兩邊都沒動——56 個帳號 0 個停用。
const PW = { name: '甲', hash: 'x', disabled: false };

test('🔒 刪掉系辦助理 → 他的登入帳號整筆收掉（留著的是四位數初始密碼的雜湊）', () => {
  const S = makeUpsertSandbox([{ email: 'a@x.com', name: '甲', deptIds: ['農園系'] }],
    {}, { 'a@x.com': PW, 'other@x.com': PW });
  S.upsertDeptAssistantCore_({ deptAssistant: { email: 'a@x.com', deleted: true } }, {}, 'boss@x.com');
  assert.deepEqual(Object.keys(S.__store['localAccounts.json']), ['other@x.com']);
});

test('🔒 他同時是校安人員 → 帳號要留著（拿掉一個身分不可以連登入都沒了）', () => {
  const S = makeUpsertSandbox([{ email: 'a@x.com', name: '甲', deptIds: ['農園系'] }],
    { safetyOfficers: [{ email: 'a@x.com', name: '甲' }] }, { 'a@x.com': PW });
  S.upsertDeptAssistantCore_({ deptAssistant: { email: 'a@x.com', deleted: true } }, {}, 'boss@x.com');
  assert.ok(S.__store['localAccounts.json']['a@x.com'], '帳號不可以被收掉');
});

test('🔒 管理員類一律不碰（收掉就沒有人進得去後台加回來了）', () => {
  for (const extra of [
    { users: { 'a@x.com': { role: 'admin' } } },
    { staffLeads: [{ email: 'a@x.com' }] },
    { staffAssistants: [{ email: 'a@x.com' }] },
  ]) {
    const S = makeUpsertSandbox([{ email: 'a@x.com', name: '甲', deptIds: ['農園系'] }],
      extra, { 'a@x.com': PW });
    S.upsertDeptAssistantCore_({ deptAssistant: { email: 'a@x.com', deleted: true } }, {}, 'boss@x.com');
    assert.ok(S.__store['localAccounts.json']['a@x.com'], '帳號不可以被收掉：' + JSON.stringify(extra));
  }
});

test('🔒 BOOTSTRAP_ADMINS 硬編碼的那兩個帳號永遠不收', () => {
  const S = makeUpsertSandbox([{ email: 'boot@x.com', name: '甲', deptIds: ['農園系'] }],
    {}, { 'boot@x.com': PW });
  S.upsertDeptAssistantCore_({ deptAssistant: { email: 'boot@x.com', deleted: true } }, {}, 'boss@x.com');
  assert.ok(S.__store['localAccounts.json']['boot@x.com']);
});

test('帳號檔的鍵大小寫跟白名單不同 → 照樣收得掉', () => {
  const S = makeUpsertSandbox([{ email: 'A@X.com', name: '甲', deptIds: ['農園系'] }],
    {}, { 'a@x.com': PW });
  S.upsertDeptAssistantCore_({ deptAssistant: { email: 'A@X.com', deleted: true } }, {}, 'boss@x.com');
  assert.deepEqual(Object.keys(S.__store['localAccounts.json']), []);
});

test('一般的編輯（不是刪除）→ 帳號一個字都不動', () => {
  const S = makeUpsertSandbox([{ email: 'a@x.com', name: '甲', deptIds: ['農園系'] }],
    {}, { 'a@x.com': PW });
  S.upsertDeptAssistantCore_({ deptAssistant: { email: 'a@x.com', name: '甲乙', deptIds: ['農園系'] } }, {}, 'boss@x.com');
  assert.ok(S.__store['localAccounts.json']['a@x.com']);
});

// ── restore:true 是「不小心復活」與「刻意復原」的分界 ─────────────────────────
test('🔒 同步明講 restore:true → 放行（不然後台按的「還原」永遠傳不到另一邊）', () => {
  const S = makeUpsertSandbox([TOMB]);
  assert.doesNotThrow(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'a@x.com', name: '甲', deptIds: ['農園系'], restore: true }, noResurrect: true },
    {}, 'importer@heartnpust.tw'));
  const row = S.__store['config.json'].deptAssistants[0];
  assert.equal(row.deleted, false, '要真的復原');
  assert.equal(row.restore, undefined, '🔒 旗子不可以留在資料裡——留著兩邊的內容就永遠比不相等，變成無限互推');
});

test('🔒 沒帶 restore 的活列照舊被擋（分界要真的是分界）', () => {
  const S = makeUpsertSandbox([TOMB]);
  assert.throws(() => S.upsertDeptAssistantCore_(
    { deptAssistant: { email: 'a@x.com', name: '甲', deptIds: ['農園系'] }, noResurrect: true },
    {}, 'importer@heartnpust.tw'), /已經刪除/);
});

// ── 大小寫：刪除必須命中活的那一列 ───────────────────────────────────────────
// 歷史資料同時存在 'A@x' 與 'a@x' 兩種寫法。原本 findIndex 是大小寫敏感的，於是刪除
// 會追加一筆墓碑、把活的留在原地——那一列照樣通得過 resolveRoles_，刪了等於沒刪。
test('🔒 白名單那列是大寫、刪除送小寫 → 要刪到它，不可以另外長出一筆墓碑', () => {
  const S = makeUpsertSandbox([{ email: 'A@X.com', name: '甲', deptIds: ['農園系'] }]);
  S.upsertDeptAssistantCore_({ deptAssistant: { email: 'a@x.com', deleted: true } }, {}, 'boss@x.com');
  const rows = S.__store['config.json'].deptAssistants;
  assert.equal(rows.length, 1, '不可以多長出一列');
  assert.equal(rows[0].deleted, true, '活的那一列要真的變成墓碑');
});

// ── 兩份「他還有身分嗎」的政策必須等價 ───────────────────────────────────────
// 這條規則活在兩個地方：Code.gs 的 stillHasListIdentity_（doPost 那條路）與
// sync-with-gas.mjs 的 stillHasListIdentity（同步把對面的刪除落地到本機那條路）。
// 兩邊不一樣的那一天，後果是「一邊收了帳號、一邊沒收」，或更糟——把破窗帳號收掉。
// 所以這裡不比對程式碼，直接**餵同一組輸入給兩邊，答案必須一樣**。
const SYNC = require('node:module').createRequire(__filename)('../server/scripts/sync-with-gas.mjs');

test('🔒 Code.gs 與同步腳本的「他還有身分嗎」給出同樣的答案', () => {
  const S = load(['stillHasListIdentity_'], { BOOTSTRAP_ADMINS: ['boot@x.com'] });
  const A = (e, over) => Object.assign({ email: e }, over || {});
  const cases = [
    [{}, 'a@x.com'],
    [{ deptAssistants: [A('a@x.com')] }, 'a@x.com'],
    [{ deptAssistants: [A('a@x.com', { deleted: true })] }, 'a@x.com'],
    [{ safetyOfficers: [A('a@x.com')] }, 'a@x.com'],
    [{ safetyOfficers: [A('a@x.com', { deleted: true })] }, 'a@x.com'],
    [{ staffLeads: [A('a@x.com')] }, 'a@x.com'],
    [{ staffAssistants: [A('a@x.com')] }, 'a@x.com'],
    [{ users: { 'a@x.com': { role: 'admin' } } }, 'a@x.com'],
    [{ users: { 'a@x.com': { role: 'admin', disabled: true } } }, 'a@x.com'],
    [{ users: { 'A@X.com': { role: 'admin' } } }, 'a@x.com'],
    [{ deptAssistants: [A('A@X.com')] }, 'a@x.com'],
    [{}, 'boot@x.com'],
    [{ deptAssistants: [A('a@x.com')] }, 'b@x.com'],
    [{ deptAssistants: [], safetyOfficers: [], staffLeads: [], users: {} }, 'a@x.com'],
  ];
  cases.forEach(function ([cfg, email]) {
    const fromGs = S.stillHasListIdentity_(cfg, email);
    const fromSync = SYNC.stillHasListIdentity(cfg, email, ['boot@x.com']);
    assert.equal(fromSync, fromGs,
      '兩邊不一致：' + JSON.stringify(cfg) + ' / ' + email + ' → Code.gs=' + fromGs + ' sync=' + fromSync);
  });
});

test('🔒 讀不到 Code.gs 的 BOOTSTRAP_ADMINS → 回 null（呼叫端據此一個帳號都不動）', () => {
  assert.equal(SYNC.readBootstrapAdmins(''), null);
  assert.equal(SYNC.readBootstrapAdmins('const SOMETHING_ELSE = [];'), null);
  assert.equal(SYNC.readBootstrapAdmins('const BOOTSTRAP_ADMINS = [];'), null, '空陣列也要當成讀不到');
});

test('BOOTSTRAP_ADMINS 從真的 Code.gs 讀得出來，且含破窗帳號', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'Code.gs'), 'utf8');
  const admins = SYNC.readBootstrapAdmins(src);
  assert.ok(Array.isArray(admins) && admins.length >= 1, '解析不出來就等於這道保護不存在');
  assert.ok(admins.every((e) => /@/.test(e)), '解析出來的必須是 email');
});

// ── 要「整份寫回」的讀取不可以吞錯（2026-09-10 資料損毀）─────────────────────────
// readJsonSafe_ 吞掉任何例外並回傳 fallback。用在唯讀路徑是對的；用在
// read-modify-write 就是災難：讀取失敗 → 回一個空殼 → 塞進要改的那一列 → 整份寫回
// → config.json 裡其他所有東西被抹掉。實際災情：staffLeads 被 730 筆
// adminUpsertDeptAssistant 裡讀取失敗的那幾筆抹掉，兩位學諮中心主責完全登不進系統，
// 而稽核裡沒有任何一筆跟 staffLeads 有關的動作——兇手不在稽核裡。
function makeCfgReader(readImpl) {
  return load(['readConfigForWrite_'], { readJson_: readImpl });
}
const GOOD = { deptAssistants: [{ email: 'a@x.com' }], staffLeads: [{ email: 'b@x.com' }], settings: {} };

test('🔒 讀取失敗 → 丟例外（呼叫端在 withLock_ 裡，等於這一次不寫入）', () => {
  const S = makeCfgReader(() => { throw new Error('Drive 讀取失敗'); });
  assert.throws(() => S.readConfigForWrite_({}), /Drive 讀取失敗/);
});

test('🔒 讀到空殼（沒有任何已知的鍵）→ 拒絕，不可以拿它當底寫回去', () => {
  for (const shell of [{}, { users: {} }.constructor === Object ? {} : {}, { foo: 1 }]) {
    const S = makeCfgReader(() => shell);
    assert.throws(() => S.readConfigForWrite_({}), /空殼/, '空殼要被擋下：' + JSON.stringify(shell));
  }
});

test('🔒 readJsonSafe_ 的那個 fallback 形狀正是要擋的東西', () => {
  // { users:{}, settings:{} } 有 settings，所以它**不是**空殼——但真正致命的是
  // readJson_ 丟例外時 readJsonSafe_ 會回傳它。上面第一條測的就是那個：現在會丟出來。
  const S = makeCfgReader(() => ({ users: {}, settings: {} }));
  assert.doesNotThrow(() => S.readConfigForWrite_({}),
    '這個形狀本身是合法的（真的空系統長這樣），擋的是「讀失敗」而不是「內容空」');
});

test('讀到不是物件（null／陣列／字串）→ 拒絕', () => {
  for (const bad of [null, [], 'x', 0]) {
    const S = makeCfgReader(() => bad);
    assert.throws(() => S.readConfigForWrite_({}), /不是物件|空殼/, '要擋下：' + JSON.stringify(bad));
  }
});

test('正常的 config.json → 原樣回傳', () => {
  const S = makeCfgReader(() => GOOD);
  assert.deepEqual(S.readConfigForWrite_({}), GOOD);
});

test('🔒 只有 staffLeads（deptAssistants 還沒建立）也算正常，不可以擋下來', () => {
  const S = makeCfgReader(() => ({ staffLeads: [{ email: 'b@x.com' }] }));
  assert.doesNotThrow(() => S.readConfigForWrite_({}));
});
