// 雙向同步的三方比對（planSync）。
//
// 使用者 2026-08-18 要求「兩邊都可寫且同步」。單純互抄的必然失敗模式是：同一筆在兩邊都改過時，
// 後跑的那邊安靜地蓋掉另一邊。這裡測的就是那個模式**不會發生**——兩邊都改過一律判為衝突、
// 兩邊都不動，讓人去決定。其餘三種情況（只有一邊改、都沒改、只有一邊有）各自走對的方向。

const test = require('node:test');
const assert = require('node:assert');
const { planSync, projectClass, planListSync, remoteSanity, suspiciousPulls, deletionCap, resolveByTimestamp, confirmRemoteDeletes, escalation, shouldNotifyAbort, ABORT_QUIET_ROUNDS, loginLooksHiccup, listStamp, listDeletionCap, missingPushRows, acceptListPull, listReadSane, shouldNotifyListGuard, LIST_GUARD_QUIET_ROUNDS } = require('node:module')
  .createRequire(__filename)('../server/scripts/sync-with-gas.mjs');

const C = (name, ext) => ({ name: name, displayName: name, deptId: 'D', systemId: null,
  requiredMeetingOverride: null, graduatedSemester: null, active: true,
  tutors: [{ name: '甲', email: '', ext: ext || '', mobile: '' }] });

test('兩邊一樣 → 什麼都不做', () => {
  const p = planSync({ a: C('一') }, { a: C('一') }, { a: C('一') });
  assert.equal(p.same, 1);
  assert.deepEqual([p.pull, p.push, p.conflict], [[], [], []]);
});

test('只有遠端改 → 拉下來', () => {
  const p = planSync({ a: C('一') }, { a: C('一', '6608') }, { a: C('一') });
  assert.deepEqual(p.pull, ['a']);
  assert.deepEqual(p.push, []);
});

test('只有本機改 → 推上去', () => {
  const p = planSync({ a: C('一', '1234') }, { a: C('一') }, { a: C('一') });
  assert.deepEqual(p.push, ['a']);
  assert.deepEqual(p.pull, []);
});

test('🔒 兩邊都改且不一樣 → 判為衝突，兩邊都不動（不可以自動挑一邊）', () => {
  const p = planSync({ a: C('一', '1111') }, { a: C('一', '2222') }, { a: C('一') });
  assert.deepEqual(p.conflict, ['a']);
  assert.deepEqual([p.pull, p.push], [[], []], '衝突時不該產生任何寫入動作');
});

test('兩邊都改但改成一樣 → 不算衝突，也不用做事', () => {
  const p = planSync({ a: C('一', '9') }, { a: C('一', '9') }, { a: C('一') });
  assert.equal(p.same, 1);
  assert.deepEqual(p.conflict, []);
});

test('只有一邊有 → 新增到另一邊，永遠不刪', () => {
  const p1 = planSync({}, { a: C('一') }, {});
  assert.deepEqual(p1.createLocal, ['a']);
  const p2 = planSync({ a: C('一') }, {}, {});
  assert.deepEqual(p2.createRemote, ['a']);
  // baseline 有、兩邊都沒有（＝被刪了）→ 不產生任何動作，更不會去刪另一邊
  const p3 = planSync({}, {}, { a: C('一') });
  assert.deepEqual([p3.pull, p3.push, p3.conflict, p3.createLocal, p3.createRemote], [[], [], [], [], []]);
});

test('🔒 沒有同步基準又兩邊不同 → 列進 missingBaseline，不猜', () => {
  const p = planSync({ a: C('一', '1') }, { a: C('一', '2') }, {});
  assert.deepEqual(p.missingBaseline, ['a']);
  assert.deepEqual([p.pull, p.push, p.conflict], [[], [], []]);
});

test('projectClass：舊的 phone 折進 mobile、缺欄位補 null（否則第一次比對整批誤判有變動）', () => {
  const a = projectClass({ name: 'x', deptId: 'D', tutors: [{ name: '甲', phone: '0912' }] });
  const b = projectClass({ name: 'x', deptId: 'D', displayName: undefined, systemId: undefined,
    tutors: [{ name: '甲', mobile: '0912', ext: '' }] });
  assert.deepEqual(a, b);
  assert.equal(a.displayName, null);
});

// ── 兩邊 id 不同、但其實是同一個班 ───────────────────────────────────────────
// id 是由「系所＋班名」衍生的，撞名時自動加 `_2`。所以同一個「四技二B」可能在一邊是
// 農企系_四技二B、另一邊是 農企系_四技二B_2。只用 id 配對的話會被當成「兩邊各有一個
// 對方沒有的班」，每輪都嘗試新增、每輪都被對方以 class name already exists 拒絕，
// 永遠不收斂——2026-08-18 在正式版上實際發生兩次。
const { pairClasses } = require('node:module').createRequire(__filename)('../server/scripts/sync-with-gas.mjs');

test('id 配不到時用「系所＋班名」配對，不當成兩邊各自新增', () => {
  const local = { 'D_二B': C('二B') };
  const remote = { 'D_二B_2': C('二B') };
  const pairs = pairClasses(local, remote);
  assert.equal(pairs.length, 1);
  assert.deepEqual([pairs[0].lid, pairs[0].rid, pairs[0].viaName], ['D_二B', 'D_二B_2', true]);
  // 配對起來之後就不會被當成「兩邊各自新增」——但也不會同步內容（見下一條測試）。
  const p = planSync(local, remote, {});
  assert.deepEqual([p.createLocal, p.createRemote], [[], []]);
  assert.deepEqual([p.pull, p.push, p.conflict], [[], [], []]);
  assert.deepEqual(p.idMismatch, ['D_二B ↔ D_二B_2']);
});

test('🔒 靠班名配對起來的一對，絕不拿來同步內容——只避免徒勞的「新增」', () => {
  // 2026-08-18 實際災情：coma 的「獸醫系_四技五A」（導師林春福，剛填好分機與手機）被
  // 名字相同、其實是另一個班的一般版「獸醫系_四技四A」（導師林韋豪）整筆蓋掉，
  // 兩位導師的聯絡資料就這樣消失，畫面上完全看不出來。
  // id 不同＝「是不是同一個班」沒有證據，只有人能判斷。
  const local = { 'D_二B': C('二B', '1234') };
  const remote = { 'D_二B_2': C('二B', '9999') };
  const p = planSync(local, remote, { 'D_二B': C('二B') });
  assert.deepEqual(p.pull, [], '不可以把對方的內容拉下來蓋掉本機');
  assert.deepEqual(p.push, [], '也不可以把本機的推上去蓋掉對方');
  assert.deepEqual(p.createRemote, [], '但也不該再重複嘗試新增（那是配對的用意）');
  assert.deepEqual(p.idMismatch, ['D_二B ↔ D_二B_2'], '要報告出來讓人判斷');
});

test('🔒 id 優先於名字：改名要被認成「同一筆改了名」，不是「刪一個加一個」', () => {
  const local = { 'D_x': Object.assign(C('新名'), {}) };
  const remote = { 'D_x': C('舊名'), 'D_y': C('新名') };
  const pairs = pairClasses(local, remote);
  const forX = pairs.find((x) => x.lid === 'D_x');
  assert.equal(forX.rid, 'D_x', 'D_x 應該配到同 id 的 D_x，而不是名字相同的 D_y');
  assert.ok(!forX.viaName);
});

test('一邊有、另一邊完全沒有（連同名的都沒有）→ 才算新增', () => {
  const p1 = planSync({ 'D_a': C('a') }, {}, {});
  assert.deepEqual(p1.createRemote, ['D_a']);
  const p2 = planSync({}, { 'D_b': C('b') }, {});
  assert.deepEqual(p2.createLocal, ['D_b']);
});

test('🔒 配對要分兩趟：早一點的班用班名配走某個遠端班，不可以讓同 id 的班又配到它一次', () => {
  // 2026-08-18 實際發生：單趟掃描時同一個遠端班被配兩次，統計變成「本機 380、遠端 377、
  // 相同 380」這種不可能的數字，而真正沒配到的本機班被當成已同步、永遠不會被推上去。
  const local = { 'A_一': C('一'), 'D_二B': C('二B') };
  const remote = { 'D_二B': C('一'), 'Z_其他': C('九') };   // 遠端的 D_二B 名字其實是「一」
  const pairs = pairClasses(local, remote);
  const used = pairs.filter((p) => p.rid).map((p) => p.rid);
  assert.equal(new Set(used).size, used.length, '同一個遠端班被配了兩次：' + used.join('、'));
  // D_二B 應該以 id 配到 D_二B（id 優先），A_一 則沒有對象
  assert.equal(pairs.find((p) => p.lid === 'D_二B').rid, 'D_二B');
  assert.equal(pairs.find((p) => p.lid === 'A_一').rid, null);
});

// ── 衝突改由時間戳裁判（使用者 2026-08-19：不再讓人選版本，所以「後改的贏」）────────
// 這一組釘住兩件事：贏的是**後存檔的那一邊**、以及**沒有時間戳時絕不亂猜**。
// 亂猜的代價是靜靜地弄丟別人剛填的資料——2026-08-18 已經真的發生過一次（班名配對）。

test('兩邊都改過：快速版比較新 → 推上去，並記下被覆蓋的是一般版哪一版', () => {
  const base = { name: 'A', tutors: [{ name: '甲' }] };
  const plan = planSync(
    { X: { name: 'A', tutors: [{ name: '本機新' }] } },
    { X: { name: 'A', tutors: [{ name: '遠端舊' }] } },
    { X: base },
    { local: { X: '2026-08-19T10:00:00Z' }, remote: { X: '2026-08-19T09:00:00Z' } },
  );
  assert.deepEqual(plan.push, ['X']);
  assert.deepEqual(plan.conflict, []);
  assert.equal(plan.overwritten.length, 1);
  assert.equal(plan.overwritten[0].side, '一般版');
  assert.equal(plan.overwritten[0].at, '2026-08-19T09:00:00Z');
});

test('兩邊都改過：一般版比較新 → 拉下來', () => {
  const plan = planSync(
    { X: { name: 'A', tutors: [{ name: '本機' }] } },
    { X: { name: 'A', tutors: [{ name: '遠端' }] } },
    { X: { name: 'A', tutors: [] } },
    { local: { X: '2026-08-19T08:00:00Z' }, remote: { X: '2026-08-19T09:00:00Z' } },
  );
  assert.deepEqual(plan.pull, ['X']);
  assert.equal(plan.overwritten[0].side, '快速版');
});

test('🔒 判不出新舊（缺時間戳或同時間）→ 退回兩邊都不動，不准猜', () => {
  const args = (stamps) => planSync(
    { X: { name: 'A', tutors: [{ name: '本機' }] } },
    { X: { name: 'A', tutors: [{ name: '遠端' }] } },
    { X: { name: 'A', tutors: [] } }, stamps);
  for (const stamps of [
    undefined,
    { local: {}, remote: { X: '2026-08-19T09:00:00Z' } },   // 本機沒時間戳（舊匯入資料）
    { local: { X: '2026-08-19T09:00:00Z' }, remote: {} },   // 一般版還沒更新版本、不回時間戳
    { local: { X: '2026-08-19T09:00:00Z' }, remote: { X: '2026-08-19T09:00:00Z' } },
  ]) {
    const plan = args(stamps);
    assert.deepEqual(plan.conflict, ['X'], '判不出來卻自作主張搬了資料');
    assert.deepEqual(plan.push, []);
    assert.deepEqual(plan.pull, []);
    assert.deepEqual(plan.overwritten, []);
  }
});

test('🔒 時間戳只當裁判，不進內容比較：內容相同、時間不同 → 仍算相同', () => {
  const same = { name: 'A', displayName: 'A', tutors: [{ name: '甲' }] };
  const plan = planSync({ X: same }, { X: same }, { X: same },
    { local: { X: '2026-08-19T10:00:00Z' }, remote: { X: '2026-08-01T00:00:00Z' } });
  assert.equal(plan.same, 1);
  assert.deepEqual(plan.push.concat(plan.pull, plan.conflict, plan.overwritten), []);
});

test('🔒 本機刪掉的班永遠不會被同步接回來', () => {
  // 2026-08-19 資管系實際發生過：沒有墓碑名單時，刪除看起來就跟「從來沒有過」一樣，
  // 於是每一輪都被當成「那邊有、這邊沒有」再接回來一次。
  const plan = planSync({}, { X: { name: 'A', tutors: [] } }, {}, undefined, new Set(['X']));
  assert.deepEqual(plan.createLocal, [], '已刪除的班被接回來了');
});

test('🔒 本機刪掉、但沒有基準也沒有時間戳 → 不猜（既不刪那邊也不接回來）', () => {
  // 2026-09-01 起刪除會傳播，但傳播的前提是「看得出對面那一版是不是我們同步過的」。
  // 兩者都沒有的時候唯一正確的動作是交給人。
  const plan = planSync({}, { X: { name: 'A', tutors: [] } }, {}, undefined, new Set(['X']));
  assert.deepEqual(plan.deleteRemote, []);
  assert.deepEqual(plan.createLocal, []);
  assert.equal(plan.conflict.length, 1);
});

test('沒有墓碑時照舊：那邊有、這邊沒有 → 新增到這邊', () => {
  const plan = planSync({}, { X: { name: 'A', tutors: [] } }, {}, undefined, new Set());
  assert.deepEqual(plan.createLocal, ['X']);
  assert.deepEqual(plan.deleteRemote, [], '沒有墓碑就不是刪除');
});

// ── 名單既有列的對齊（2026-08-19 事故的直接對策）────────────────────────────
// 事故經過：舊版把本機整份推上一般版，蓋掉承辦人剛改好的 25 個系辦助理分機；
// 因為初始密碼＝分機，全校助理隔天登入全錯，客服電話進來才發現。
// 修成「只補對面缺的整筆」之後不再蓋人，但既有列從此永遠不會互相追上——
// 於是兩邊各自漂移了好幾天，而使用者打開的快速版顯示的是舊分機。

test('名單：這邊比較新 → 推上去', () => {
  const p = planListSync(
    [{ email: 'a@x.com', ext: '7040', updatedAt: '2026-08-19T04:05:00Z' }],
    [{ email: 'a@x.com', ext: '7026', updatedAt: '2026-08-18T08:41:00Z' }],
  );
  assert.deepEqual(p.push, ['a@x.com']);
  assert.deepEqual(p.pull, []);
});

test('名單：那邊比較新 → 拉下來，並帶回整列內容', () => {
  const p = planListSync(
    [{ email: 'a@x.com', ext: '7802', updatedAt: '2026-08-09T03:17:00Z' }],
    [{ email: 'a@x.com', ext: '7819', updatedAt: '2026-08-18T09:03:00Z' }],
  );
  assert.deepEqual(p.push, []);
  assert.equal(p.pull.length, 1);
  assert.equal(p.pull[0].row.ext, '7819');
});

test('🔒 名單：判不出新舊就兩邊都不動（缺戳的舊資料不准猜）', () => {
  const p = planListSync([{ email: 'a@x.com', ext: '1' }], [{ email: 'a@x.com', ext: '2' }]);
  assert.deepEqual(p.undecided, ['a@x.com']);
  assert.deepEqual(p.push.concat(p.pull), []);
});

test('🔒 名單：內容相同、只有時間戳不同 → 什麼都不做（否則兩邊永遠互推）', () => {
  const p = planListSync(
    [{ email: 'a@x.com', ext: '7040', name: '甲', updatedAt: '2026-08-19T10:00:00Z' }],
    [{ email: 'a@x.com', ext: '7040', name: '甲', updatedAt: '2026-08-01T00:00:00Z' }],
  );
  assert.deepEqual(p.push.concat(p.pull, p.undecided), []);
});

test('名單：對面沒有這個人 → 不歸這裡管（走既有的新增那條路）', () => {
  const p = planListSync([{ email: 'a@x.com', ext: '1', updatedAt: '2026-08-19T00:00:00Z' }], []);
  assert.deepEqual(p.push.concat(p.pull, p.undecided), []);
});

test('名單：email 大小寫不同視為同一人', () => {
  const p = planListSync(
    [{ email: 'A@x.com', ext: '1', updatedAt: '2026-08-19T00:00:00Z' }],
    [{ email: 'a@x.com', ext: '2', updatedAt: '2026-08-18T00:00:00Z' }],
  );
  assert.deepEqual(p.push, ['a@x.com']);
});

test('🔒 名單：「沒有這個鍵」與「空值」視為相同（實測 31 筆假差異全是 disabled 缺鍵）', () => {
  const p = planListSync(
    [{ email: 'a@x.com', ext: '7040', name: '甲' }],
    [{ email: 'a@x.com', ext: '7040', name: '甲', disabled: false, deleted: false, deptIds: [] }],
  );
  assert.deepEqual(p.push.concat(p.pull, p.undecided), [], '形狀差異被當成真差異了');
});

test('名單：真的被停用時仍要判成不同', () => {
  const p = planListSync(
    [{ email: 'a@x.com', ext: '1', updatedAt: '2026-08-19T02:00:00Z' }],
    [{ email: 'a@x.com', ext: '1', disabled: true, updatedAt: '2026-08-19T01:00:00Z' }],
  );
  assert.deepEqual(p.push, ['a@x.com']);
});

// ── 2026-09-01 事故的回歸測試 ────────────────────────────────────────────────
// 科技農業的助理 8/31 填好 8 位導師的分機與手機，9/1 00:07 被同步拉回 8/25 的舊值。
// 成因是兩層：①一般版回報 0 班被當成事實 ②基準用黑名單（掃全部本機班）而不是白名單，
// 於是沒有真的同步成功的筆也被宣告「已同步」，下一輪就反過來把本機蓋掉。
// 這兩條各自都足以造成災情，所以各自要有測試。

test('🔒 一般版回報 0 班 → 判為不可信，整輪不得動作', () => {
  const r = remoteSanity(0, 392);
  assert.equal(r.ok, false);
  assert.match(r.reason, /0 班/);
  // 連第一次跑（還沒有基準）也一樣不准放行——沒有基準不代表遠端真的是空的
  assert.equal(remoteSanity(0, 0).ok, false);
});

test('🔒 一般版班數暴跌超過 20% → 也判為不可信（只讀到一部分）', () => {
  assert.equal(remoteSanity(300, 392).ok, false, '300/392 少了 23%，要擋');
  assert.equal(remoteSanity(320, 392).ok, true, '320/392 只少 18%，屬正常增刪');
  assert.equal(remoteSanity(392, 392).ok, true);
  assert.equal(remoteSanity(400, 392).ok, true, '變多不是危險訊號');
});

test('沒有基準時只擋 0 班，不拿比例去猜', () => {
  assert.equal(remoteSanity(1, 0).ok, true);
  assert.equal(remoteSanity(384, 0).ok, true);
});

test('🔒 planSync 要回報「兩邊已一致」的 id 清單，不只回報數量', () => {
  const p = planSync({ a: C('一'), b: C('二') }, { a: C('一'), b: C('二') },
    { a: C('一'), b: C('二') });
  assert.equal(p.same, 2);
  assert.deepEqual(p.sameIds.slice().sort(), ['a', 'b'],
    '基準更新要靠這份清單當白名單；只有數量的話就只能回去掃「全部本機班」，那正是事故的成因');
});

test('🔒 遠端讀成空：不會有東西被拉回來蓋掉本機（本機被改過的更會被判成衝突）', () => {
  const p = planSync({ a: C('一', '8194') }, {}, { a: C('一') });
  assert.deepEqual(p.pull, []);
  assert.deepEqual(p.createLocal, []);
  assert.deepEqual(p.deleteLocal, [], '本機自己改過的，不可以因為對面讀不到就刪掉');
  assert.equal(p.conflict.length, 1);
});

test('🔒 遠端讀成空是災難級輸入：它會提議刪掉本機全部班 —— 兩張網都必須在', () => {
  // 這條測的是**危險本身**，不是安全。基準有、對面沒有、本機沒改過 → 判為「對面刪了」。
  // 遠端如果整份讀壞，這個判斷會套用到每一班。所以：
  //   第一張網 remoteSanity（0 班／暴跌就整輪中止）
  //   第二張網 deletionCap（一輪能傳播的刪除筆數上限）
  // 少任何一張，一次殘缺的回覆就會清空整份名冊。
  const local = {}, base = {};
  for (let i = 0; i < 378; i++) { local['c' + i] = C('班' + i); base['c' + i] = C('班' + i); }
  const p = planSync(local, {}, base);
  assert.equal(p.deleteLocal.length, 378, '這就是那個危險');
  assert.equal(remoteSanity(0, 378).ok, false, '第一張網要擋下來');
  assert.ok(p.deleteLocal.length > deletionCap(378), '第二張網也要擋下來');
});

test('刪除上限：不小於 10，且隨規模成長（日常畢業班清理不該天天卡住）', () => {
  assert.equal(deletionCap(378), 18);
  assert.equal(deletionCap(100), 10, '小規模時仍給 10 的餘裕');
  assert.equal(deletionCap(0), 10);
});

test('🔒 班數暴跌有逃生門，但「0 班」永遠不放行（否則守門員會被整條拆掉）', () => {
  assert.equal(remoteSanity(300, 392).ok, false);
  assert.equal(remoteSanity(300, 392, { allowShrink: true }).ok, true, '人工確認過就要放得過');
  assert.equal(remoteSanity(0, 392, { allowShrink: true }).ok, false, '0 班連放行旗標也不能過');
});

test('🔒 正常拉取不寄警示信，只有「本機那一版比較新」才寄', () => {
  const plan = { pull: ['a', 'b', 'c'], ridOf: {} };
  const stamps = {
    local:  { a: '2026-09-01T06:00:00Z', b: '2026-08-20T00:00:00Z', c: '' },
    remote: { a: '2026-08-25T00:00:00Z', b: '2026-08-31T00:00:00Z', c: '2026-08-31T00:00:00Z' },
  };
  assert.deepEqual(suspiciousPulls(plan, stamps), ['a'],
    'b 是一般版比較新（正常拉取）、c 判不出來；每次拉取都寄信會讓收件者把整條規則丟進垃圾桶');
});

test('suspiciousPulls：兩邊 id 不同時要用配對到的遠端 id 去查時間戳', () => {
  const plan = { pull: ['本機甲'], ridOf: { 本機甲: '遠端乙' } };
  const stamps = { local: { 本機甲: '2026-09-01T00:00:00Z' }, remote: { 遠端乙: '2026-08-01T00:00:00Z' } };
  assert.deepEqual(suspiciousPulls(plan, stamps), ['本機甲']);
});

// ── 刪除也是一種更動，要雙向傳播（2026-09-01 使用者決策）────────────────────────
// 一般版的 deptRosterGet **不回軟刪除的班**，所以「那邊刪了」與「這邊新建的」在資料上
// 長得一模一樣。基準是唯一能分辨的東西——分不出來的話，一般版的刪除會在 5 分鐘內
// 被同步重新建回去，而刪除的人完全不會知道。

const DEL = (name, ext) => Object.assign(C(name, ext), {});

test('🔒 那邊沒有＋基準也沒有 → 這邊新建的，新增到那邊（不是刪除）', () => {
  const p = planSync({ a: DEL('一') }, {}, {});
  assert.deepEqual(p.createRemote, ['a']);
  assert.deepEqual(p.deleteLocal, [], '沒有基準就不可以判成「那邊刪了」');
});

test('🔒 那邊沒有＋基準有＋這邊沒改過 → 那邊刪了，這邊也刪', () => {
  const p = planSync({ a: DEL('一') }, {}, { a: DEL('一') });
  assert.deepEqual(p.deleteLocal, ['a']);
  assert.deepEqual(p.createRemote, [], '不可以把對面刪掉的班重新建回去');
});

test('🔒 那邊刪了、但這邊之後又改過 → 判為衝突，不刪（不可以刪掉別人剛改的）', () => {
  const p = planSync({ a: DEL('一', '7540') }, {}, { a: DEL('一') });
  assert.deepEqual(p.deleteLocal, []);
  assert.equal(p.conflict.length, 1);
  assert.match(p.conflict[0], /一般版已刪除/);
});

test('🔒 這邊刪了、那邊還在且沒改過 → 把刪除推過去', () => {
  const p = planSync({}, { a: DEL('一') }, { a: DEL('一') }, null, ['a']);
  assert.deepEqual(p.deleteRemote, ['a']);
  assert.deepEqual(p.createLocal, [], '有墓碑就不可以再接回來');
});

test('🔒 這邊刪了、那邊之後又改過：刪除比較晚 → 推刪除；修改比較晚 → 不動', () => {
  const later = { local: { a: '2026-09-01T10:00:00Z' }, remote: { a: '2026-08-20T00:00:00Z' } };
  const p1 = planSync({}, { a: DEL('一', '9') }, { a: DEL('一') }, later, ['a']);
  assert.deepEqual(p1.deleteRemote, ['a'], '刪除比較晚 → 刪除贏');

  const earlier = { local: { a: '2026-08-20T00:00:00Z' }, remote: { a: '2026-09-01T10:00:00Z' } };
  const p2 = planSync({}, { a: DEL('一', '9') }, { a: DEL('一') }, earlier, ['a']);
  assert.deepEqual(p2.deleteRemote, [], '修改比較晚 → 刪除不贏');
  assert.deepEqual(p2.undeleteLocal, ['a'], '修改比較晚 → 修改贏，復活它');
});

test('🔒 沒有墓碑時，那邊有、這邊沒有 → 照舊是「新增到這邊」，不會誤判成刪除', () => {
  const p = planSync({}, { a: DEL('一') }, { a: DEL('一') });
  assert.deepEqual(p.createLocal, ['a']);
  assert.deepEqual(p.deleteRemote, []);
});

test('已刪除的列，時間戳要用 deletedAt 才不會永遠顯得比對面舊', () => {
  // 這條測的是呼叫端的組法（stamps.local 用 deletedAt），這裡直接驗證裁判會怎麼判：
  assert.equal(resolveByTimestamp('2026-09-01T10:00:00Z', '2026-08-20T00:00:00Z'), 'push');
  assert.equal(resolveByTimestamp('2026-08-20T00:00:00Z', '2026-09-01T10:00:00Z'), 'pull');
});

// ── 「對面刪了」要連續兩輪都看到才接受 ─────────────────────────────────────────
// 這個方向的證據是「對面沒回傳」——那是缺席，而缺席可以被一次殘缺的讀取偽造。
// remoteSanity 擋整份讀壞、deletionCap 擋一輪刪太多，但「只少回 3%」會從兩張網之間
// 穿過去（378 班少 11 筆 < 上限 18）。這一條就是補那個縫。

test('🔒 第一次看到「對面沒有」只觀察不刪，第二輪才真的刪', () => {
  const r1 = confirmRemoteDeletes(['a', 'b'], []);
  assert.deepEqual(r1.confirmed, [], '第一輪一筆都不能刪');
  assert.deepEqual(r1.pending.slice().sort(), ['a', 'b']);

  const r2 = confirmRemoteDeletes(['a', 'b'], r1.pending);
  assert.deepEqual(r2.confirmed.slice().sort(), ['a', 'b'], '連續兩輪都看到 → 接受');
});

test('🔒 對面下一輪又回來了 → 不刪，而且要從觀察名單移除（不可以累積成定時炸彈）', () => {
  const r1 = confirmRemoteDeletes(['a'], []);
  const r2 = confirmRemoteDeletes([], r1.pending);   // 這一輪對面又有 a 了
  assert.deepEqual(r2.confirmed, []);
  assert.deepEqual(r2.pending, [], '觀察名單要清掉，不然它會一直等著下次發作');
});

test('🔒 一次殘缺讀取穿過 remoteSanity 與 deletionCap 時，這條是最後一道網', () => {
  // 378 班的系統少回 11 筆：暴跌只有 2.9%（過得了 remoteSanity）、
  // 11 < 上限 18（過得了 deletionCap）——只有「連續兩輪」擋得住。
  const missing = [];
  for (let i = 0; i < 11; i++) missing.push('c' + i);
  assert.equal(remoteSanity(367, 378).ok, true, '第一張網放行（這就是問題所在）');
  assert.ok(missing.length < deletionCap(378), '第二張網也放行');
  assert.deepEqual(confirmRemoteDeletes(missing, []).confirmed, [], '第三張網要擋下來');
});

// ── 純粹的「最後寫入者贏」，刪除也算一次寫入（2026-09-01 使用者決策）───────────
// 原本在「刪除 vs 之後的修改」這個角落選了保守凍結，使用者指出那與規則不符：
// 有時間戳就照時間戳，只有真的判不出新舊時才凍結。

test('🔒 這邊刪了、那邊之後又改過且比較晚 → 修改贏，在這邊復活', () => {
  const stamps = { local: { a: '2026-08-20T00:00:00Z' }, remote: { a: '2026-09-01T10:00:00Z' } };
  const p = planSync({}, { a: C('一', '9') }, { a: C('一') }, stamps, ['a']);
  assert.deepEqual(p.undeleteLocal, ['a'], '比刪除更新的編輯不可以被丟掉');
  assert.deepEqual(p.deleteRemote, []);
  assert.deepEqual(p.conflict, []);
  assert.equal(p.overwritten.length, 1, '覆蓋掉快速版的哪一版，要說出來');
});

test('🔒 這邊刪了、那邊之後又改過但比較早 → 刪除贏', () => {
  const stamps = { local: { a: '2026-09-01T10:00:00Z' }, remote: { a: '2026-08-20T00:00:00Z' } };
  const p = planSync({}, { a: C('一', '9') }, { a: C('一') }, stamps, ['a']);
  assert.deepEqual(p.deleteRemote, ['a']);
  assert.deepEqual(p.undeleteLocal, []);
});

test('🔒 兩邊都缺時間戳 → 沒有「最後」可言，才凍結', () => {
  const p = planSync({}, { a: C('一', '9') }, { a: C('一') }, undefined, ['a']);
  assert.deepEqual([p.deleteRemote, p.undeleteLocal], [[], []]);
  assert.equal(p.conflict.length, 1);
});

// ── 同一個問題持續沒解決要重喊（2026-08-31：連續失敗 109 輪只寄了一封信）────────

test('🔒 問題持續 1 小時後要重喊一次，之後每 6 小時', () => {
  const H = 3600000;
  const since = 0;
  assert.equal(escalation(30 * 60 * 1000, since, since, 0).repeat, false, '半小時內不吵');
  assert.equal(escalation(1 * H, since, since, 0).repeat, true, '滿 1 小時 → 重喊');
  assert.equal(escalation(1 * H, since, since, 0).hours, 1);
  // 已經喊過一次（repeats=1，上次喊在第 1 小時）→ 要再等 6 小時
  assert.equal(escalation(5 * H, since, 1 * H, 1).repeat, false);
  assert.equal(escalation(7 * H, since, 1 * H, 1).repeat, true);
  assert.equal(escalation(7 * H, since, 1 * H, 1).hours, 7, '標題要寫「持續 7 小時」');
});

test('沒有起始時間就不重喊（避免舊格式的狀態檔造成連環信）', () => {
  assert.equal(escalation(Date.now(), NaN, NaN, 0).repeat, false);
});

// ── 中止的抑制窗 ─────────────────────────────────────────────────────────
// 2026-09-03 一夜：30 次「一般版回報 0 班」全部是 GAS 打嗝，27 次只持續一輪、最長 3 輪，
// 卻寄出 41 封信（每次一封「需要處理」加一封「已排除」）。門檻必須大於實測到的最長打嗝。
test('🔒 中止只有一輪不通知（打嗝下一輪就自己接上）', () => {
  assert.equal(shouldNotifyAbort(1), false);
});

test('🔒 中止連續到門檻才通知，之後每輪都算數', () => {
  assert.equal(shouldNotifyAbort(ABORT_QUIET_ROUNDS - 1), false);
  assert.equal(shouldNotifyAbort(ABORT_QUIET_ROUNDS), true);
  assert.equal(shouldNotifyAbort(ABORT_QUIET_ROUNDS + 10), true);
});

test('🔒 門檻要撐得過實測最長的一次打嗝（2026-09-03 是連續 3 輪）', () => {
  assert.ok(ABORT_QUIET_ROUNDS > 3,
    '門檻不大於 3 的話，那一夜照樣會寄信——抑制窗等於白做');
});

test('沒有前一次紀錄（第一次中止）也不通知', () => {
  assert.equal(shouldNotifyAbort(undefined), false);
  assert.equal(shouldNotifyAbort(0), false);
});

// ── 打嗝 vs 明確的拒絕 ───────────────────────────────────────────────────
// GAS 的 jsonResp_ 把業務層的拒絕也包成 {success:true, data:…}，所以 call() 不會為了
// 「帳號或密碼錯誤」丟例外。看不出差別就會拿同一組錯的密碼連撞三次，而 GAS 端
// bumpLoginFail_ 的額度是 60 秒 5 次——一輪吃掉 3 次，兩輪就把同步帳號自己鎖死。
test('🔒 一般版明確說了為什麼拒絕 → 不重試（重試只會把登入失敗額度撞光）', () => {
  assert.equal(loginLooksHiccup({ error: '帳號或密碼錯誤' }), false);
  assert.equal(loginLooksHiccup({ error: 'Unauthorized rootFolderId' }), false);
});

test('POST 被當成 GET（回 doGet 的健康檢查）→ 這才是打嗝，要重試', () => {
  assert.equal(loginLooksHiccup({ ok: true, service: 'SCC Tutor System Drive Proxy (PROD)', via: 'doGet', hasPayload: false }), true);
  assert.equal(loginLooksHiccup({}), true);
  assert.equal(loginLooksHiccup(null), true);
});

test('登入成功就不用重試', () => {
  assert.equal(loginLooksHiccup({ sessionToken: 'T' }), false);
});

// ── 中止的種類要穩定，理由才可以帶變動的數字 ──────────────────────────────
// 沒有這一條，一般版每輪讀到不同的殘缺班數就是每輪一封新信，而且每封都把「持續多久」
// 的起算點洗掉，於是永遠升不到【持續 N 小時】——比原本更吵而且更看不出嚴重性。
test('🔒 班數縮水：理由帶著變動的班數，但種類要一樣（簽章用種類）', () => {
  const a = remoteSanity(12, 400, {});
  const b = remoteSanity(9, 400, {});
  assert.equal(a.ok, false);
  assert.equal(b.ok, false);
  assert.notEqual(a.reason, b.reason, '理由本來就該講出實際班數');
  assert.equal(a.kind, b.kind, '種類必須一樣，否則通知去重會被繞過');
  assert.ok(a.kind, '一定要有 kind，沒有的話會退回用 reason 當簽章');
});

test('🔒 0 班與班數縮水是不同的種類（診斷不一樣，不可以合併去重）', () => {
  assert.notEqual(remoteSanity(0, 400, {}).kind, remoteSanity(12, 400, {}).kind);
});

// ── 名單（系辦助理／校安人員）的刪除傳播 ─────────────────────────────────
// 2026-09-04 事故：有人在快速版刪掉 15 個系辦助理，刪除從來沒有傳到一般版，
// 那 15 個帳號在公開入口上多活了 16 天。根因是判新舊比的是 updatedAt，而一般版
// 那些列（匯入來的、沒人在那邊編輯過）**根本沒有 updatedAt** → 缺戳就凍結。
const A = (email, over) => Object.assign({ email: email, name: '甲', ext: '1234' }, over || {});
const DEAD = (email, at, over) => A(email, Object.assign({
  deleted: true, deletedAt: at, deletedBy: 'someone@example.com' }, over || {}));

test('🔒 這邊刪了、那邊還活著且沒有時間戳 → 把刪除推過去（卡 16 天的那個形狀）', () => {
  const p = planListSync([DEAD('a@x', '2026-08-19T10:00:00Z')], [A('a@x')]);
  assert.deepEqual(p.deleteRemote, ['a@x']);
  assert.deepEqual([p.undecided, p.push, p.pull], [[], [], []]);
});

test('🔒 那邊刪了、這邊還活著且沒有時間戳 → 這邊也刪', () => {
  const p = planListSync([A('a@x')], [DEAD('a@x', '2026-08-19T10:00:00Z')]);
  assert.deepEqual(p.deleteLocal.map((x) => x.email), ['a@x']);
  assert.equal(p.deleteLocal[0].row.deleted, true, '要帶著對面那一版的墓碑欄位，否則下一輪又判成有差異');
  assert.deepEqual([p.undecided, p.deleteRemote], [[], []]);
});

// 復活：規則跟班級那條路一致（「這邊刪了、那邊之後又改過且比較晚 → 修改贏，在這邊復活」）。
// 原本這裡寫成「凍結、交給人決定」，那不只與班級不一致，還會把「有人在後台按了還原」
// 判成無解的衝突——還原後 updatedAt 是 now、對面墓碑的 deletedAt 永遠比它舊，
// 於是那個人在另一端永遠登不進去，而信上叫他「改成正確內容再存檔」也解不開。
test('🔒 這邊刪了、那邊在那之後又活過來（比較晚）→ 這邊也復活，不是凍結', () => {
  const p = planListSync(
    [DEAD('a@x', '2026-08-19T10:00:00Z')],
    [A('a@x', { ext: '9999', updatedAt: '2026-08-20T10:00:00Z' })]);
  assert.deepEqual(p.restoreLocal.map((x) => x.email), ['a@x']);
  assert.deepEqual([p.undecided, p.deleteRemote, p.deleteLocal], [[], [], []]);
});

test('🔒 那邊刪了、這邊在那之後又活過來（比較晚）→ 推復活過去', () => {
  const p = planListSync(
    [A('a@x', { ext: '9999', updatedAt: '2026-08-20T10:00:00Z' })],
    [DEAD('a@x', '2026-08-19T10:00:00Z')]);
  assert.deepEqual(p.restoreRemote, ['a@x']);
  assert.deepEqual([p.undecided, p.deleteRemote, p.deleteLocal], [[], [], []]);
});

test('🔒 兩邊都已經是墓碑、其中一邊沒有 deletedAt → 不可以報成衝突', () => {
  // 匯入來的 deleted:true 沒有 deletedAt。報成衝突的話它會永遠掛在通知裡每 6 小時
  // 喊一次，而人根本沒有可以按的地方——真正的衝突就淹在這種噪音裡。
  const p = planListSync(
    [DEAD('a@x', '2026-08-19T10:00:00Z')],
    [A('a@x', { deleted: true })]);
  assert.deepEqual(p.undecided, []);
  assert.deepEqual([p.deleteRemote, p.deleteLocal, p.restoreLocal, p.restoreRemote], [[], [], [], []]);
});

// ── 最嚴重的那個洞：「這一輪不動」的決定不可以被推送段悄悄推翻 ──────────────
// 舊寫法把遠端的已刪除列濾掉再比，於是「遠端是墓碑、本機還活著」被判成
// 「對面缺這一筆」→ 整列推上去 → 遠端把 deleted 寫回 false，把刪除復活。
// 後果：刪除超過上限被擋下、或判不出新舊而凍結的那些列，全都會被這一段推去復活，
// 而信上寫的是「已擋下、一筆都沒刪」。
test('🔒 對面是墓碑、這邊還活著 → 不可以當成「對面缺這一筆」推去復活', () => {
  const rows = missingPushRows([A('a@x')], [DEAD('a@x', '2026-08-19T10:00:00Z')]);
  assert.deepEqual(rows, [], '對面的墓碑要算「對面有」');
});

test('🔒 大小寫不同的墓碑也算「對面有」', () => {
  const rows = missingPushRows([A('a@x')], [DEAD('A@X', '2026-08-19T10:00:00Z')]);
  assert.deepEqual(rows, []);
});

test('對面真的完全沒有這一筆 → 照舊推上去（新增的路不可以被堵死）', () => {
  const rows = missingPushRows([A('a@x'), A('b@x')], [DEAD('b@x', '2026-08-19T10:00:00Z')]);
  assert.deepEqual(rows.map((x) => x.email), ['a@x']);
});

test('本機自己的墓碑不推上去（那不是「新增」）', () => {
  assert.deepEqual(missingPushRows([DEAD('a@x', '2026-08-19T10:00:00Z')], []), []);
});

test('🔒 這邊刪了、那邊的編輯比刪除還早 → 刪除贏，照樣推過去', () => {
  const p = planListSync(
    [DEAD('a@x', '2026-08-19T10:00:00Z')],
    [A('a@x', { ext: '9999', updatedAt: '2026-08-18T10:00:00Z' })]);
  assert.deepEqual(p.deleteRemote, ['a@x']);
});

test('🔒 對面完全沒有這一列 → 一筆都不刪（讀壞成空名單不可以觸發刪除）', () => {
  const p = planListSync([DEAD('a@x', '2026-08-19T10:00:00Z'), A('b@x')], []);
  assert.deepEqual([p.deleteRemote, p.deleteLocal, p.undecided], [[], [], []]);
});

test('兩邊都已刪除、只有墓碑欄位不同 → 走內容比對，後刪的那一版贏', () => {
  const p = planListSync(
    [DEAD('a@x', '2026-08-19T10:00:00Z')],
    [DEAD('a@x', '2026-08-20T10:00:00Z')]);
  assert.deepEqual(p.pull.map((x) => x.email), ['a@x']);
  assert.deepEqual([p.deleteRemote, p.deleteLocal], [[], []]);
});

test('兩邊都活著 → 比時間戳，後改的贏', () => {
  const p = planListSync(
    [A('a@x', { ext: '1111', updatedAt: '2026-08-20T10:00:00Z' })],
    [A('a@x', { ext: '2222', updatedAt: '2026-08-19T10:00:00Z' })]);
  assert.deepEqual(p.push, ['a@x']);
});

test('🔒 已刪除的列要用 deletedAt 當戳（用 updatedAt 的話刪除永遠顯得比對面舊）', () => {
  // 刪除前最後一次編輯是 8/10，刪除是 8/19。對面 8/15 改過。
  const row = DEAD('a@x', '2026-08-19T10:00:00Z', { updatedAt: '2026-08-10T10:00:00Z' });
  assert.equal(listStamp(row), '2026-08-19T10:00:00Z');
  const p = planListSync([row], [A('a@x', { updatedAt: '2026-08-15T10:00:00Z' })]);
  assert.deepEqual(p.deleteRemote, ['a@x'], '用 updatedAt 判的話這裡會變成 undecided，刪除就永遠傳不過去');
});

test('名單的刪除上限：小名單至少 3 筆，大名單隨規模成長', () => {
  assert.equal(listDeletionCap(0), 3);
  assert.equal(listDeletionCap(10), 3);
  assert.equal(listDeletionCap(54), 9);
  assert.ok(listDeletionCap(200) > listDeletionCap(54));
});

// ── 「只拉不推」的那三份不可以被一次假的空讀清掉 ─────────────────────────────
// 2026-09-10：一般版的 config.json 被 read-modify-write 撞上讀取失敗而整份抹掉，
// 同步忠實地把「空」複製下來，兩位學諮中心主責的授權就此消失、而且救不回來
// （這三份只拉不推，同步永遠不會把它們推上去）。journal 裡只有一行
// 「只拉不推：staffLeads（0）」，跟正常的那一行長得一模一樣，所以沒有人發現。
test('🔒 本機有、一般版回報 0 → 不接受這次覆蓋', () => {
  assert.equal(acceptListPull([{ email: 'a@x' }], []), false);
  assert.equal(acceptListPull([{ email: 'a@x' }], undefined), false);
  assert.equal(acceptListPull({ 'a@x': {} }, {}), false, 'users 是物件，也要擋');
});

test('真的有內容的覆蓋照常接受（守門不可以把正常同步一起擋掉）', () => {
  assert.equal(acceptListPull([{ email: 'a@x' }], [{ email: 'b@x' }]), true);
  assert.equal(acceptListPull([], [{ email: 'b@x' }]), true, '本機空、那邊有 → 這就是要拉下來的情況');
  assert.equal(acceptListPull([], []), true, '兩邊都空 → 沒事');
});

test('🔒 本機空的時候不擋（否則第一次建立永遠拉不下來）', () => {
  assert.equal(acceptListPull(undefined, [{ email: 'b@x' }]), true);
  assert.equal(acceptListPull(null, []), true);
});

// ── 名單讀取的合理性守門（2026-09-10 的自我維持迴圈）─────────────────────────
// 沒有它：一般版回報 deptAssistants 是空的（一次壞讀取就夠）→ missingPushRows 把本機
// 全部 38 筆判成「對面缺這一筆」→ 一趟 syncPutConfigLists 送出 38 次連續的
// read-modify-write → 其中一次的底是舊版本 → config.json 被抹掉（含只拉不推的
// staffLeads）→ 下一輪又讀到空、再推 38 筆。五天累積 730 筆，弄掉了主責名單。
test('🔒 一般版回報名單 0 筆而本機有內容 → 整段中止（不可以拿它去推幾十筆寫入）', () => {
  const r = listReadSane(38, 0);
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'list-zero');
});

test('🔒 一般版只回報一半以下 → 也中止（殘缺讀取跟空讀一樣危險）', () => {
  assert.equal(listReadSane(38, 10).ok, false);
  assert.equal(listReadSane(38, 18).ok, false);
});

test('正常波動不擋（守門不可以把日常同步一起擋掉）', () => {
  assert.equal(listReadSane(38, 38).ok, true);
  assert.equal(listReadSane(38, 37).ok, true);
  assert.equal(listReadSane(38, 19).ok, true, '剛好一半要放行，門檻是「少於一半」');
});

test('🔒 本機自己是空的 → 不擋（第一次建立時沒有基準可比，擋了就永遠拉不下來）', () => {
  assert.equal(listReadSane(0, 0).ok, true);
  assert.equal(listReadSane(0, 38).ok, true);
});

test('🔒 中止的種類是穩定字串（通知去重要用它，不能用帶數字的理由）', () => {
  assert.equal(listReadSane(38, 0).kind, listReadSane(20, 0).kind);
  assert.notEqual(listReadSane(38, 0).kind, listReadSane(38, 10).kind);
  assert.notEqual(listReadSane(38, 10).reason, listReadSane(20, 5).reason, '理由本來就該講出實際筆數');
});

// ── 名單守門也要有抑制窗（同一天學到的教訓，換個位置又出現）─────────────────
// 2026-09-10 實測：一般版的 syncGetConfigLists 約每十次有一次回舊版本（內容看起來
// 完全合法、只是少了剛寫進去的東西）。守門會正確地擋下、下一輪恢復——每次都寄信
// 就是「需要處理」加「已排除」一對一對地來，那正是同一天早上剛修掉的 41 封信。
test('🔒 守門只觸發一兩輪 → 不通知（那是讀取雜訊）', () => {
  assert.equal(shouldNotifyListGuard(1), false);
  assert.equal(shouldNotifyListGuard(2), false);
  assert.equal(shouldNotifyListGuard(0), false);
});

test('🔒 連續到門檻才通知（真的沒了會一直擋——今早連讀 8 次全是 0）', () => {
  assert.equal(shouldNotifyListGuard(LIST_GUARD_QUIET_ROUNDS), true);
  assert.equal(shouldNotifyListGuard(LIST_GUARD_QUIET_ROUNDS + 20), true);
});

test('🔒 門檻要撐得過**實測**的讀取雜訊（8 次快速讀取裡出現連續 2 次舊版本）', () => {
  // 一開始設 3，然後實測就抓到連續兩次——舊讀取會成群出現（某個快取節點在一段時間內
  // 都回舊的），不是獨立事件，所以「連兩次機率 1%」那種算法在這裡是錯的。
  // 真的沒了是永久的（連讀 8 次全是 0），晚 30 分鐘知道可以接受。
  assert.ok(LIST_GUARD_QUIET_ROUNDS >= 6,
    '門檻小於 6 的話，成群出現的舊讀取遲早連中，又變成一對一對的信');
});
