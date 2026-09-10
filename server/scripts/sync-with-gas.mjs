#!/usr/bin/env node
// server/scripts/sync-with-gas.mjs — 一般版（GAS／Drive）與快速版（自架）**雙向**同步名冊。
//
// 用法（在自架實例目錄下跑；預設 dry-run）：
//   node server/scripts/sync-with-gas.mjs
//   node server/scripts/sync-with-gas.mjs --apply
// 設定沿用 import-from-gas 的那四個（server/.env 的 GAS_EXEC_URL / GAS_ROOT_FOLDER_ID /
// GAS_ADMIN_EMAIL / GAS_ADMIN_PASSWORD）。
//
// ── 為什麼不是「兩邊互相蓋過去」──────────────────────────────────────────────
// 使用者 2026-08-18 要求兩邊都保持可寫並且同步。單純互抄有一個必然的失敗模式：
// 同一筆在兩邊都改過時，後跑的那一邊會**安靜地**蓋掉另一邊，沒有人會發現。
//
// 所以這裡做的是**三方比對**：除了兩邊的現況，還存一份「上次同步完成時的樣子」
// （<DATA_DIR>/sync-baseline.json）。有了它就分得出「是誰改的」：
//   只有本機變 → 推上去          只有遠端變 → 拉下來
//   兩邊都變且不一樣 → **衝突：兩邊都不動**，列在報告裡讓人決定（這是刻意的：
//                      自動挑一邊就是回到「安靜蓋掉」，那正是要避免的事）
//   兩邊都變成一樣   → 不用做事，只更新 baseline
//
// **第一次跑**（還沒有 baseline）時，如果兩邊本來就有差異，會拒絕動作並要求先人工對齊
// （用 import-from-gas 或在畫面上處理）——沒有 baseline 就無從判斷誰是新的，
// 這時候猜一邊等於擲骰子決定誰的工作被丟掉。
//
// **不會刪除任何東西**：一邊有、另一邊沒有的班級，只會「新增到另一邊」或列在報告裡，
// 永遠不刪。跨系統的刪除同步是不可逆操作，值不得為了自動化冒這個險。
//
// 範圍：**班級名冊**（名稱、顯示名、導師與其分機/手機、啟用狀態…）。
// 系所的正式全名、系辦助理／校安人員／管理員名單要推上 GAS 需要 GAS 端的 admin 權限，
// 而 importer 帳號是 deptAssistant——見檔尾「還沒做的部分」。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROSTER_FIELDS = ['name', 'displayName', 'deptId', 'systemId', 'requiredMeetingOverride', 'graduatedSemester', 'active'];

// 兩邊的資料形狀不同（本機是完整紀錄、遠端是投影），一律折成同一個可比較的形狀再比。
// 缺欄位補 null、tutors 只留名冊欄位並把舊的 phone 折進 mobile——不正規化的話第一次比對
// 會把幾百筆全報成「有變動」，真正的變動就被雜訊淹掉（import-from-gas 踩過同一個坑）。
// 比較用的投影**刻意不含 advisees**：一般版的後端還不認識這個欄位，納入比較的話
// 每一輪都會把「遠端沒有」讀成「遠端清空了」，於是本機的值被反覆清掉。
// 等一般版的後端也支援了（Code.gs 已改、待 clasp push），把 advisees 加進來就會開始同步。
export function projectClass(c) {
  if (!c) return null;
  const out = {};
  ROSTER_FIELDS.forEach(function (f) { out[f] = c[f] === undefined ? null : c[f]; });
  out.tutors = (c.tutors || []).map(function (t) {
    return {
      name: (t && t.name) || '', email: (t && t.email) || '',
      ext: (t && t.ext) || '', mobile: (t && (t.mobile || t.phone)) || '',
    };
  });
  return out;
}
const key = (o) => JSON.stringify(o);

// 一般版讀不到／讀到殘缺時的守門員。
//
// `(remote.classes || [])` 會把「沒讀到」靜靜折成「那邊是空的」，而空的那一邊會讓整輪
// 變成「把本機所有班都新增到那邊」，並把同步基準寫成本機的值——下一輪一般版恢復正常，
// 那些筆就變成「只有那邊改」，於是本機的編輯被安靜地拉回舊值。
// **2026-09-01 科技農業就是這樣掉的**：助理 8/31 14:0x 填好 8 位導師的分機與手機，
// 8/31 23:43 一般版回報 0 班，9/1 00:07 那一輪就把它們全部拉回 8/25 的舊內容
// （而 updatedAt 還留在 14:0x，所以畫面上看起來像「資料自己消失」）。
// 這種事從 8/19 到 9/1 共發生 49 次，只是以前剛好沒人在那個時間點編輯。
//
// 判準刻意保守：**寧可整輪不做事，也不要拿一份可能殘缺的遠端資料去改本機或改基準。**
// 真的要從零建立一般版的資料時用 import/push 手動做一次，不要靠這支自動跑。
// **逃生門**：真的在一般版大量刪班時，`--allow-shrink` 可以放行暴跌那一條；
// 「0 班」永遠不放行——沒有任何正常情境會讓一般版變成完全沒有班。
// 沒有逃生門的守門員會變成永久死鎖，而死鎖的人只會去把守門員整條拆掉。
// 一輪之內允許傳播多少筆刪除。**這是遠端讀壞時的最後一道網**：
// 若 remoteSanity 被繞過（例如只讀到 30% 而不是 0 筆），那些讀不到的班會被判成
// 「對面刪了」，於是同步會提議把本機那些班全部刪掉。這條上限讓那件事做不到。
// 上限刻意不小於 10：日常的畢業班清理一次就可能有 8～10 筆，訂太低會天天卡住。
export function deletionCap(classCount) {
  return Math.max(10, Math.floor((classCount || 0) * 0.05));
}

// 「對面刪了」要連續兩輪都看到才接受。
//
// 這個方向的證據是**缺席**（對面沒回傳這一筆），而缺席可以被一次殘缺的讀取偽造出來；
// 反方向（這邊刪了→推過去）的證據是本機的墓碑，那是一筆確實發生過的人類動作，偽造不出來。
// **風險不對稱，守門就不對稱。** remoteSanity 擋整份讀壞、deletionCap 擋一輪刪太多，
// 但「只少回 3%」會從兩張網之間穿過去 —— 這條就是補那個縫。
//
// 回傳 { confirmed, pending }：confirmed 是這一輪可以真的刪的，pending 是要寫回狀態檔的。
export function confirmRemoteDeletes(candidates, previousPending) {
  const prev = new Set(previousPending || []);
  const confirmed = [], pending = [];
  for (const id of candidates || []) {
    if (prev.has(id)) confirmed.push(id);
    else pending.push(id);
  }
  return { confirmed: confirmed, pending: pending.concat(confirmed) };
}

export function remoteSanity(remoteCount, baselineCount, opts) {
  const o = opts || {};
  const minRatio = o.minRatio || 0.8;
  if (!(remoteCount > 0)) {
    return { ok: false, kind: 'zero', reason: '一般版回報 0 班（多半是它自己讀取失敗）' };
  }
  if (!o.allowShrink && baselineCount > 0 && remoteCount < Math.floor(baselineCount * minRatio)) {
    return {
      ok: false,
      // kind 是**穩定的**中止種類，reason 裡有會變動的班數。通知去重要用 kind：
      // 用 reason 的話，一般版每輪讀到不同的殘缺數量（12、9、15…）就是每輪一封新信，
      // 而且每封都把「持續多久」的起算點洗掉，於是永遠升不到【持續 N 小時】。
      kind: 'shrink',
      reason: '一般版只回報 ' + remoteCount + ' 班，同步基準有 ' + baselineCount +
        ' 班（少了超過 ' + Math.round((1 - minRatio) * 100) + '%，多半是它只讀到一部分）' +
        '。確定那邊真的刪了那麼多班，才用 --allow-shrink 放行',
    };
  }
  return { ok: true };
}

// 一般版的回應「是打嗝、還是它真的在拒絕你」。**只有打嗝才可以重試。**
//
// GAS 的 jsonResp_ 把每個結果都包成 {success:true, data:…}，業務層的拒絕也是——
// 所以 call() 永遠不會為了「帳號或密碼錯誤」而丟例外，這裡看不出差別就會拿同一組
// 錯的密碼連撞三次，而 GAS 端 bumpLoginFail_ 的額度是 60 秒 5 次：一輪就吃掉 3 次，
// 兩輪就把同步帳號自己鎖死。POST 被當成 GET 時回的是 doGet 的健康檢查，沒有 error 欄位。
export function loginLooksHiccup(data) {
  const d = data || {};
  if (d.sessionToken) return false;       // 成功
  if (d.error) return false;              // 它明確拒絕了——重試只會重複被拒絕
  return true;                            // 沒 token 也沒說為什麼＝回錯東西了
}

// 配對兩邊的班級（純函式）。**先用 id 配，配不到的再用「系所＋班名」配**。
//
// 為什麼需要第二把鑰匙：同一個班可能在兩邊各自被建立過，而 id 是由系所＋班名衍生的、
// 撞名時會自動加 `_2`——於是同一個「四技二B」在一邊是 `農企系_四技二B`、另一邊是
// `農企系_四技二B_2`。只用 id 配的話它們會被當成「兩邊各有一個對方沒有的班」，
// 於是每一輪都嘗試新增、每一輪都被對方以「class name already exists」拒絕，永遠不會收斂
// （2026-08-18 實際發生兩次）。
//
// 順序很重要：**id 優先**。反過來（名字優先）會把「改名」誤判成「刪一個、加一個」，
// 而改名是很常見的操作。
export function pairClasses(localById, remoteById) {
  const nameKey = (c) => (c ? String(c.deptId || '') + '\u0000' + String(c.name || '') : '');
  const pairs = [];
  const usedRemote = new Set();
  const leftover = [];

  // **第一趟只做 id 配對**，第二趟才用班名補。分兩趟不是為了好看：單趟掃描時，
  // 排在前面的本機班可能用「班名」先把某個遠端班配走，而稍後那個**同 id** 的本機班
  // 又會再配到它一次——同一個遠端班被配兩次，統計就會出現「本機 380、遠端 377、相同 380」
  // 這種不可能的數字，而那 3 個沒被真正配到的本機班會被當成已同步（2026-08-18 實際發生）。
  for (const lid of Object.keys(localById).sort()) {
    if (remoteById[lid]) { pairs.push({ lid: lid, rid: lid }); usedRemote.add(lid); }
    else leftover.push(lid);
  }
  for (const lid of leftover) {
    const want = nameKey(localById[lid]);
    const rid = Object.keys(remoteById).find((k) => !usedRemote.has(k) && nameKey(remoteById[k]) === want);
    if (rid) { pairs.push({ lid: lid, rid: rid, viaName: true }); usedRemote.add(rid); }
    else pairs.push({ lid: lid, rid: null });
  }
  for (const rid of Object.keys(remoteById).sort()) {
    if (!usedRemote.has(rid)) pairs.push({ lid: null, rid: rid });
  }
  return pairs;
}

// 衝突的裁判（純函式）：兩邊都改過同一筆時，**時間戳比較新的那一邊留下**。
// 使用者 2026-08-19：「不會讓他們選擇一般版或快速版，所以應該從時間戳記判斷哪一筆比較新」。
//
// 為什麼這比原本的「兩邊都不動」好：使用者不再知道自己打的是哪一邊，所以「凍結等人來看」
// 對他而言只是「我改的東西沒生效」而已，而且他不會知道要去看報告。後改的贏至少符合直覺。
// 代價是**舊的那筆會被覆蓋**，所以被蓋掉的內容一定要進報告與通知信（呼叫端負責）。
//
// 判不出來時（任一邊沒有時間戳、或兩邊一樣）**退回凍結**：沒有證據就不要猜，
// 猜錯是靜靜地弄丟別人剛填的資料。舊資料多半沒有 updatedAt（都是匯入來的、沒人編輯過），
// 而真的發生衝突＝兩邊都被人編輯過＝兩邊都會有時間戳，所以這個退路實務上很少用到。
export function resolveByTimestamp(localAt, remoteAt) {
  const l = String(localAt || ''), r = String(remoteAt || '');
  if (!l || !r || l === r) return 'freeze';
  return l > r ? 'push' : 'pull';       // ISO 8601 字串可以直接字典序比較
}

// 名單（系辦助理／校安人員）的既有列怎麼對齊（純函式）。
//
// 2026-08-18 的事故就發生在這個縫：舊版把本機整份推上一般版，蓋掉別人剛改好的分機；
// 修成「只補對面缺的整筆」之後不再蓋人，但**既有列從此永遠不會互相追上**——
// 兩邊各自漂移了好幾天沒有人發現，而使用者實際打開的是快速版，看到的是舊分機，
// 於是全校的初始密碼都是錯的。
//
// 規則跟班級一致：內容不同就比 updatedAt，**後改的贏**；判不出來（缺戳或同時間）
// 就兩邊都不動、只回報。ROW_IGNORE 裡的欄位不參與比較，否則同一份內容會因為戳不同
// 而永遠互推。
const ROW_IGNORE = ['updatedAt', 'updatedBy'];
// 「沒有這個鍵」與「這個鍵是空的」意思一樣，比較前要折平。實測：兩邊 31 筆被判成不同，
// 差異全部只是本機沒有 disabled 鍵、一般版寫著 false——不折平的話報告每輪喊 31 筆狼來了，
// 真正的差異就淹在裡面沒人看得到（這正是 08-18 的分機被改掉卻沒人發現的同一種盲點）。
const isEmpty = (v) => v === undefined || v === null || v === '' || v === false ||
  (Array.isArray(v) && v.length === 0);
export function rowContent(row) {
  const out = {};
  Object.keys(row || {}).filter((k) => !ROW_IGNORE.includes(k) && !isEmpty(row[k])).sort()
    .forEach((k) => { out[k] = row[k]; });
  return JSON.stringify(out);
}
// ── 白名單刪掉一個人 → 他在**這一側**的登入帳號也要收掉 ────────────────────────
//
// Code.gs 的 cleanupLocalAccountIfOrphan_ 已經在 doPost 那條路上做了這件事。問題是
// 同步把「對面刪了」落地到本機時是**直接寫 config.json**，不經過 doPost——於是從對面
// 傳過來的刪除只收了授權、沒收帳號，「刪白名單就順手收帳號」這個承諾只有一半是真的。
//
// 政策必須跟 Code.gs 那支**一模一樣**（test/ 有一條等價測試：同一組輸入兩邊要給同樣的答案，
// 不一樣就紅燈）。
export function stillHasListIdentity(config, emailLower, bootstrapAdmins) {
  const c = config || {};
  const alive = (rows) => (rows || []).some((s) => s && s.deleted !== true &&
    String((s && s.email) || '').trim().toLowerCase() === emailLower);
  if (alive(c.deptAssistants)) return true;
  if (alive(c.safetyOfficers)) return true;
  if (alive(c.staffLeads)) return true;
  if (alive(c.staffAssistants)) return true;
  const uk = Object.keys(c.users || {}).filter((k) => String(k).trim().toLowerCase() === emailLower)[0];
  const u = uk === undefined ? undefined : (c.users || {})[uk];
  if (u && u.disabled !== true && u.deleted !== true) return true;
  if ((bootstrapAdmins || []).some((e) => String(e).trim().toLowerCase() === emailLower)) return true;
  return false;
}

// BOOTSTRAP_ADMINS 是硬編碼在 Code.gs 裡的破窗帳號，而其中一個**不在 config 的任何名單裡**
// （2026-09-04 查證：config.users 是空的），只靠這份清單保護。
// **不要在這裡另抄一份**——抄了就會有一天兩邊不一樣，而那一天的後果是把唯一還進得去
// 後台的帳號刪掉。從 Code.gs 讀；讀不到就回 null，呼叫端據此**整段跳過、一個帳號都不動**。
export function readBootstrapAdmins(codeGsText) {
  const m = /const\s+BOOTSTRAP_ADMINS\s*=\s*\[([^\]]*)\]/.exec(String(codeGsText || ''));
  if (!m) return null;
  const out = (m[1].match(/'[^']*'|"[^"]*"/g) || []).map((x) => x.slice(1, -1).trim().toLowerCase())
    .filter(Boolean);
  return out.length ? out : null;
}

// 名單的合理性守門。**跟 remoteSanity 同一條規則，只是守的是名單而不是班級。**
//
// 沒有它的後果（2026-09-10 實測到的自我維持迴圈）：一般版回報 deptAssistants 是空的
// （一次壞的讀取就夠），missingPushRows 就把本機全部 38 筆都判成「對面缺這一筆」，
// 於是一趟 syncPutConfigLists 送出 **38 次連續的 read-modify-write**。那 38 次寫入裡只要
// 有一次的底是比較舊的版本，config.json 的其他部分（例如只拉不推的 staffLeads）就被抹掉，
// 而下一輪又會讀到空、再推 38 筆——五天累積了 730 筆，把學諮中心主責名單弄掉了。
//
// 所以：一般版回報的名單「空的、或比本機少了一大半」時，**整段名單同步中止**——不拉也不推。
// 風險不對稱：少同步一輪，代價是晚 5 分鐘；拿一份殘缺的讀取去推 38 筆寫入，代價是資料損毀。
export function listReadSane(localCount, remoteCount, opts) {
  const minRatio = (opts && opts.minRatio) || 0.5;
  if (!(localCount > 0)) return { ok: true };           // 本機自己是空的 → 沒有基準可比
  if (!(remoteCount > 0)) {
    return { ok: false, kind: 'list-zero', reason: '一般版回報名單 0 筆（本機有 ' + localCount + ' 筆）' };
  }
  if (remoteCount < Math.floor(localCount * minRatio)) {
    return { ok: false, kind: 'list-shrink',
      reason: '一般版只回報 ' + remoteCount + ' 筆名單，本機有 ' + localCount + ' 筆（少了一半以上）' };
  }
  return { ok: true };
}

// 「只拉不推」的那三份（users／staffLeads／staffAssistants）要不要接受這次覆蓋。
//
// **非空 → 空，一律不接受。** 這三份只拉不推，所以本機這一份被蓋掉之後**沒有任何管道
// 救得回來**（同步永遠不會把它們推上去）。而一般版的 config.json 會因為 read-modify-write
// 撞上讀取失敗而整份被抹掉（見 Code.gs 的 readConfigForWrite_），於是這一行會忠實地把
// 「空」複製下來，把最後一份好的資料也一起蓋掉。
//
// 2026-09-10 實測：staffLeads 從 09-05 起在 0 與 3 之間跳了幾十次、最後停在 0，
// 兩位學諮中心主責因此完全登不進系統，而這條路徑**一封信都不會寄**——只有 journal 裡
// 一行「只拉不推：staffLeads（0）」，跟正常的一行長得一模一樣。
//
// 風險不對稱：拒絕一次真的清空，代價是那筆要人再清一次；接受一次假的清空，代價是
// 授權名單消失而且救不回來。
export function acceptListPull(localVal, remoteVal) {
  const size = (v) => Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 0);
  if (size(localVal) > 0 && size(remoteVal) === 0) return false;
  return true;
}

// 名單列的「最後發生的事」是什麼時候。**已刪除的列要用 deletedAt**——用 updatedAt 會拿
// 「刪除前最後一次編輯」去跟對面比，於是刪除永遠顯得比對面舊，就永遠推不過去。
// 班級那條路 2026-08-19 就修好了這件事，名單一直沒跟上，代價是 2026-09-04 的 15 筆
// 系辦助理刪除卡了 16 天（而且每 5 分鐘只在 journal 喊一次，沒有任何人會知道）。
export function listStamp(row) {
  const r = row || {};
  return (r.deleted === true && r.deletedAt) || r.updatedAt || r.createdAt || '';
}

// 名單的刪除上限。班級用 deletionCap（隨規模成長到幾十筆），名單本身只有幾十列，
// 套同一條公式會寬到形同沒有。名單一輪要刪超過這個數，就該有人先看一眼。
export function listDeletionCap(rowCount) {
  return Math.max(3, Math.ceil((rowCount || 0) * 0.15));
}

// 「本機有、對面完全沒有」的那些（＝要新增到對面的）。抽成純函式的理由：這一段
// 原本埋在 main() 的 I/O 中間、沒有任何測試，而它正是最嚴重那個 bug 的所在——
// 把對面的墓碑濾掉再比，會讓「對面刪了、這邊還活著」被判成「對面缺這一筆」而推去復活，
// 於是上游任何一個「這一輪不動」的決定都會被它悄悄推翻。
//
// **對面的墓碑算「對面有」。** 復活只能走 restoreRemote 那條明講 restore:true 的路。
export function missingPushRows(localRows, remoteRows) {
  const remoteAll = new Set((remoteRows || [])
    .map((x) => String((x && x.email) || '').trim().toLowerCase()).filter(Boolean));
  return (localRows || []).filter((x) => x && x.email && x.deleted !== true &&
    !remoteAll.has(String(x.email).trim().toLowerCase()));
}

export function planListSync(localRows, remoteRows) {
  const plan = {
    pull: [], push: [], undecided: [],
    deleteRemote: [], deleteLocal: [],
    // 復活也要分開列：它會**重新給出一組授權**，跟一次內容編輯不是同一個量級，
    // 必須讓人在信裡看到。
    restoreRemote: [], restoreLocal: [],
  };
  const byEmail = (rows) => new Map((rows || [])
    .filter((r) => r && r.email)
    .map((r) => [String(r.email).toLowerCase(), r]));
  const L = byEmail(localRows), R = byEmail(remoteRows);
  for (const [email, l] of L) {
    const r = R.get(email);
    if (!r) continue;                                  // 對面沒有 → 走既有的「新增」那條路
    if (rowContent(l) === rowContent(r)) continue;

    const lDel = l.deleted === true, rDel = r.deleted === true;

    // 兩邊都已經是墓碑：**沒有什麼可以決定的**，兩個都是死的。內容差異只是墓碑欄位
    // （deletedAt／deletedBy／renamedTo）不同。判得出新舊就對齊，判不出就安靜跳過——
    // 絕對不要報成「衝突」：其中一邊是匯入來的 deleted:true、沒有 deletedAt 時，
    // 那筆會永遠掛在通知裡每 6 小時喊一次，而人根本沒有可以按的地方，
    // 真正的衝突就淹在這種噪音裡。
    if (lDel && rDel) {
      const v = resolveByTimestamp(listStamp(l), listStamp(r));
      if (v === 'push') plan.push.push(email);
      else if (v === 'pull') plan.pull.push({ email, row: r });
      continue;
    }

    // 一邊刪了、另一邊還活著。**這不是內容衝突，是「刪除」與「還活著」誰比較晚。**
    //
    // 規則跟班級那條路一致：**最後寫入者贏，含復活**（班級的測試就叫「這邊刪了、
    // 那邊之後又改過且比較晚 → 修改贏，在這邊復活」）。名單這邊原本寫成「凍結、
    // 交給人決定」，那與班級不一致，而且會把「有人在後台按了還原」也判成無解的衝突
    // ——還原之後 updatedAt 是 now、對面墓碑的 deletedAt 永遠比它舊，於是那個人在
    // 另一端永遠登不進去，而信上叫他「改成正確內容再存檔」也解不開（再存一次還是凍結）。
    //
    // 缺戳或同時間（verdict === 'freeze'）**讓刪除贏**：舊的匯入資料天生沒有 updatedAt，
    // 凍結就等於永遠傳不過去（卡 16 天的形狀）。風險不對稱——「多刪一筆授權」是軟刪除、
    // 後台按一下就還原；「已停權的人還登得進去」不是。
    const verdict = resolveByTimestamp(listStamp(l), listStamp(r));
    if (lDel !== rDel) {
      if (lDel) {
        if (verdict === 'pull') plan.restoreLocal.push({ email, row: r });
        else plan.deleteRemote.push(email);
      } else {
        if (verdict === 'push') plan.restoreRemote.push(email);
        else plan.deleteLocal.push({ email, row: r });
      }
      continue;
    }

    // 兩邊都活著＝單純的內容差異，照舊比戳、後改的贏。
    if (verdict === 'push') plan.push.push(email);
    else if (verdict === 'pull') plan.pull.push({ email, row: r });
    else plan.undecided.push(email);
  }
  return plan;
}

// 三方比對（純函式，可單元測試）。回傳要做的動作，不碰任何 I/O。
// 基準以**本機 id** 為鍵（本機 id 是這一端的穩定識別）。
export function planSync(localById, remoteById, baselineById, stamps, tombstones) {
  const at = stamps || { local: {}, remote: {} };
  // 本機已刪除的班（`deleted:true`）。**沒有這份名單，刪除看起來就跟「從來沒有過」一樣**，
  // 於是每一輪都會把它當成「那邊有、這邊沒有」再接回來一次（2026-08-19 資管系實際發生）。
  const gone = tombstones instanceof Set ? tombstones : new Set(tombstones || []);
  const plan = {
    pull: [], push: [], conflict: [], createLocal: [], createRemote: [],
    // 刪除也是一種更動（2026-09-01 使用者決策），所以它要**雙向傳播**：
    //   deleteRemote：這邊刪了 → 一般版也刪
    //   deleteLocal ：一般版刪了 → 這邊也刪
    // 兩邊的刪除都是軟刪除（墓碑），從後台「已刪除項目」可以還原。
    deleteRemote: [], deleteLocal: [],
    // 這邊刪了、但那邊在那之後又改過而且比較晚 → 依「最後寫入者贏」，修改贏，
    // 所以要把它在這邊復活並接受那邊的內容。
    undeleteLocal: [],
    // `same` 是計數，`sameIds` 是那些 id——基準更新只認「這一輪確定兩邊一致」的，
    // 需要清單而不只是數量。
    same: 0, sameIds: [], missingBaseline: [], idMismatch: [], overwritten: [],
    // 本機 id → 一般版 id 的對照。名字配對出來的那些兩邊 id 不同，**推送必須用對方的 id**，
    // 拿本機 id 去打會得到 class not found。
    ridOf: {},
  };
  for (const { lid, rid, viaName } of pairClasses(localById, remoteById)) {
    const l = lid ? localById[lid] : null;
    const r = rid ? remoteById[rid] : null;
    const b = (lid && baselineById[lid] !== undefined) ? baselineById[lid] : null;
    if (lid && rid) plan.ridOf[lid] = rid;
    if (viaName) {
      plan.idMismatch.push(lid + ' ↔ ' + rid);
      // **靠班名配對起來的一對，只用來避免徒勞的「新增」，絕不拿來同步內容。**
      // 2026-08-18 實際災情：coma 的「獸醫系_四技五A」（導師林春福，剛填好分機與手機）
      // 被名字相同、但其實是**另一個班**的一般版「獸醫系_四技四A」（導師林韋豪）整筆蓋掉，
      // 那兩位導師的聯絡資料就這樣消失，而畫面上完全看不出來。
      // id 不同就代表「這兩筆是不是同一個班」沒有證據，只有人能判斷——所以只報告，不搬資料。
      continue;
    }

    if (l && r && key(l) === key(r)) { plan.same++; plan.sameIds.push(lid); continue; }
    if (l && !r) {
      // 「對面沒有」有兩種完全相反的成因，**基準是唯一能分辨的東西**：
      //   基準沒有這一筆 → 這邊新建的 → 新增到那邊
      //   基準有這一筆   → 兩邊曾經都有，現在那邊沒了 → **那邊刪掉了**
      // 分不出來的後果（2026-09-01 查證）：一般版的 deptRosterGet 不回軟刪除的班，
      // 所以那邊的刪除對同步是隱形的，會被當成「這邊有、那邊沒有」而**在 5 分鐘內
      // 被重新建回去**，而且是用新 id 建一筆新的——刪除者完全不會知道。
      const bMissing = (lid && baselineById[lid] !== undefined) ? baselineById[lid] : null;
      if (bMissing === null) { plan.createRemote.push(lid); continue; }
      // 那邊刪了。這邊在那之後有沒有改過？改過就不猜——把別人剛改好的東西刪掉
      // 是最不該自動做的事。
      if (key(l) !== key(bMissing)) {
        plan.conflict.push(lid + '（一般版已刪除，但這邊之後又改過）');
        continue;
      }
      plan.deleteLocal.push(lid); continue;
    }
    if (r && !l) {
      if (gone.has(rid)) {
        // 這邊刪了、那邊還在。**規則是「最後寫入者贏」，而刪除也是一次寫入**
        // （2026-09-01 使用者決策）。所以：
        //   那邊自從上次同步後沒動過 → 這邊的刪除是唯一的新動作 → 推刪除
        //   兩邊都有新動作 → 比時間戳：刪除比較晚就刪那邊，修改比較晚就把它復活
        //   判不出新舊（缺時間戳）→ 才凍結，因為那時沒有「最後」可言
        const bGone = (baselineById[rid] !== undefined) ? baselineById[rid] : null;
        if (bGone !== null && key(r) === key(bGone)) { plan.deleteRemote.push(rid); continue; }
        const verdict = resolveByTimestamp(at.local[rid], at.remote[rid]);
        if (verdict === 'push') {
          plan.deleteRemote.push(rid);
          plan.overwritten.push({ side: '一般版', id: rid, at: at.remote[rid] });
          continue;
        }
        if (verdict === 'pull') {
          // 修改比較晚 → 修改贏 → 在這邊復活並接受那邊的內容。
          // 復活是**可逆**的（要再刪一次很容易），而把一筆比刪除更新的編輯丟掉是不可逆的。
          plan.undeleteLocal.push(rid);
          plan.overwritten.push({ side: '快速版', id: rid, at: at.local[rid] });
          continue;
        }
        plan.conflict.push(rid + '（這邊已刪除、一般版之後又改過，兩邊都缺時間戳、判不出新舊）');
        continue;
      }
      plan.createLocal.push(rid); continue;
    }

    if (b === null) { plan.missingBaseline.push(lid); continue; }   // 沒有基準，不猜
    const lChanged = key(l) !== key(b);
    const rChanged = key(r) !== key(b);
    if (lChanged && rChanged) {
      // 兩邊都改過：交給時間戳裁判，判不出來才凍結。
      const verdict = resolveByTimestamp(at.local[lid], at.remote[rid]);
      if (verdict === 'push') { plan.push.push(lid); plan.overwritten.push({ side: '一般版', id: rid, at: at.remote[rid] }); }
      else if (verdict === 'pull') { plan.pull.push(lid); plan.overwritten.push({ side: '快速版', id: lid, at: at.local[lid] }); }
      else plan.conflict.push(lid + (viaName ? '（一般版 id：' + rid + '）' : ''));
    }
    else if (lChanged) plan.push.push(lid);
    else if (rChanged) plan.pull.push(lid);
  }
  return plan;
}

// 找出「同一個系、同一個班名」的其他本機班（含自己）。同名重複是同步永遠不會收斂的根因，
// 報告要指名道姓，不然看的人只會看到一句「class name already exists」而無從下手。
export function duplicateNameIds(localFullById, id) {
  const me = localFullById[id];
  if (!me) return [];
  return Object.keys(localFullById).filter(function (k) {
    const c = localFullById[k];
    return c && c.deptId === me.deptId && c.name === me.name;
  }).sort();
}

// ── 以下是 I/O 與流程 ─────────────────────────────────────────────────────────
function readEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    out[line.slice(0, line.indexOf('=')).trim()] = line.slice(line.indexOf('=') + 1).trim();
  }
  return out;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const cwd = process.cwd();
  const env = readEnv(path.join(cwd, 'server/.env'));
  for (const k of ['GAS_EXEC_URL', 'GAS_ROOT_FOLDER_ID', 'GAS_ADMIN_EMAIL', 'GAS_ADMIN_PASSWORD']) {
    if (!env[k]) throw new Error('server/.env 缺 ' + k);
  }
  const dataDir = path.resolve(cwd, env.DATA_DIR || 'server/data');
  const storeDir = path.join(dataDir, 'store');
  const baselinePath = path.join(dataDir, 'sync-baseline.json');

  // GAS 偶發會回一頁 HTML 錯誤頁而不是 JSON（2026-08-19 這一輪就是這樣整輪失敗，
  // 前端 proxyCall 早就有同樣的重試）。**只重試「傳輸層沒談成」**——回得出 JSON 但
  // success:false 是後端的判斷，重試只會重複做一樣的事。
  const call = async (payload, attempt) => {
    attempt = attempt || 1;
    let text;
    try {
      const res = await fetch(env.GAS_EXEC_URL, {
        method: 'POST', body: new URLSearchParams({ payload: JSON.stringify(payload) }),
      });
      text = await res.text();
    } catch (e) {
      text = null;
      if (attempt >= 3) throw e;
    }
    let j = null;
    if (text != null) { try { j = JSON.parse(text); } catch (e) { j = null; } }
    if (j == null) {
      if (attempt >= 3) {
        throw new Error('GAS 回的不是 JSON（多半是它自己的錯誤頁）：' + String(text || '').slice(0, 120));
      }
      console.log('[sync] GAS 回應異常，' + (attempt * 4) + " 秒後重試（第 " + attempt + ' 次）');
      await new Promise((r) => setTimeout(r, attempt * 4000));
      return call(payload, attempt + 1);
    }
    if (j.success === false) throw new Error(j.error || 'GAS 回應失敗');
    return j.data || {};
  };

  // GAS 打嗝的第二種形狀：**回得出合法 JSON、success 也不是 false，但內容是空的、
  // 或根本不是這趟要的東西**（POST 被當成 GET 處理時會回 doGet 的健康檢查）。
  // 上面的 call() 只重試「傳輸層沒談成」，這一種會直接穿過去——於是登入拿不到
  // token 就整支收工、deptRosterGet 回 0 班就被 remoteSanity 判成「需要人處理」，
  // 而兩者都只是下一輪會自己好的打嗝。
  //
  // 2026-09-03 一夜的實測：非 JSON 重試 18 次全部第一次就接上，高到值得對這一種
  // 也重試。**不放寬任何守門**——重試完還是不對就把原樣的回應交給 remoteSanity，
  // 只是在「決定中止」之前多問 GAS 兩次。
  const callSane = async (payload, looksBad, what) => {
    for (let attempt = 1; ; attempt++) {
      const data = await call(payload);
      if (!looksBad(data)) return data;
      if (attempt >= 3) return data;      // 讓原本的守門去判，不在這裡改變結果
      console.log('[sync] ' + what + '，' + (attempt * 4) + ' 秒後重試（第 ' + attempt + ' 次）');
      await new Promise((r) => setTimeout(r, attempt * 4000));
    }
  };

  // 中止的統一出口。**每一種「這一輪做不下去」都要從這裡走**——原本登入失敗是直接
  // throw、整支 exit 1，於是它既不算一輪中止、也不會歸零、更不會通知：一般版持續
  // 登不進去時，同步整天沒動而沒有任何一封信。那正是 2026-08-31 連續 109 輪安靜
  // 9 小時的形狀，只是從另一條路走過去。
  //
  // kind 是穩定的種類字串，只有它進通知去重的簽章；reason 給人看，可以帶變動的內容。
  const abortRound = async (reason, kind) => {
    console.log('[sync] ⛔ ' + reason + '。這一輪完全不動作（本機、一般版、同步基準都不寫）。');
    if (apply) {                          // 預演的定義就是「一個字都不寫」
      const streak = (readAlertState(dataDir).abortStreak || 0) + 1;
      writeAlertState(dataDir, { abortStreak: streak });
      if (shouldNotifyAbort(streak)) {
        await notifyIfChanged({
          dataDir, env, cwd, conflicts: [], pushFailed: [], overwritten: [], pulled: [],
          aborted: reason, abortKey: kind, abortedRounds: streak,
        });
      } else {
        console.log('[sync] 連續中止 ' + streak + '／' + ABORT_QUIET_ROUNDS +
          ' 輪，先不通知（多半是一般版打嗝，下一輪會自己接上）。');
      }
    }
    process.exitCode = 3;
  };

  let login = {};
  try {
    login = await callSane(
      { action: 'localLogin', rootFolderId: env.GAS_ROOT_FOLDER_ID,
        email: env.GAS_ADMIN_EMAIL, password: env.GAS_ADMIN_PASSWORD },
      loginLooksHiccup, '一般版沒有回登入 token（多半是 POST 被當成 GET）');
  } catch (e) {
    return await abortRound('連不上一般版：' + e.message, 'login-unreachable');
  }
  if (!login.sessionToken) {
    return await abortRound('一般版登入失敗：' + JSON.stringify(login).slice(0, 160), 'login-rejected');
  }
  const token = login.sessionToken;
  console.log('[sync] 已以 ' + env.GAS_ADMIN_EMAIL + ' 登入一般版');

  let remote = {};
  try {
    remote = await callSane(
      { action: 'deptRosterGet', rootFolderId: env.GAS_ROOT_FOLDER_ID, sessionToken: token },
      (d) => !d.error && !((d.classes || []).length), '一般版回報 0 班');
  } catch (e) {
    return await abortRound('讀不到一般版的名冊：' + e.message, 'roster-unreachable');
  }
  // 明講的拒絕（例如同步帳號被移出系所）不要被算成「回報 0 班」——診斷寫錯的話，
  // 看信的人會去查一般版的 Drive 讀取，而真正要改的是那個帳號的授權。
  if (remote.error) {
    return await abortRound('一般版拒絕了名冊讀取：' + remote.error, 'roster-rejected');
  }
  const localRaw = JSON.parse(fs.readFileSync(path.join(storeDir, 'classes.json'), 'utf8'));

  const localById = {}, remoteById = {}, localFull = {};
  localRaw.filter((c) => c && c.deleted !== true).forEach((c) => { localById[c.id] = projectClass(c); localFull[c.id] = c; });
  (remote.classes || []).forEach((c) => { remoteById[c.id] = projectClass(c); });

  let baseline = {};
  let firstRun = false;
  let pendingRemoteDeletes = [];
  try {
    const raw = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    baseline = raw.classes || {};
    pendingRemoteDeletes = raw.pendingRemoteDeletes || [];
  } catch (e) { firstRun = true; }

  // 合理性守門：一般版的回覆不可信時，整輪中止——**不改本機、不推遠端、也不動基準**。
  const sanity = remoteSanity(Object.keys(remoteById).length, Object.keys(baseline).length,
    { allowShrink: process.argv.includes('--allow-shrink') });
  if (!sanity.ok) return await abortRound(sanity.reason, sanity.kind);
  // 這一輪讀得到，抑制窗歸零。不歸零的話幾天下來零星的打嗝會累加到門檻，
  // 於是在一切正常的時候寄出一封「整輪中止」。
  if (apply) writeAlertState(dataDir, { abortStreak: 0 });

  // 衝突的裁判材料：兩邊各自的最後編輯時間（不進內容比較，只在衝突時用）。
  const stamps = { local: {}, remote: {} };
  // 已刪除的列用 deletedAt——那才是它最後發生的事。用 updatedAt 會拿「刪除前最後一次
  // 編輯」去跟對面比，於是「刪除」永遠顯得比對面舊，刪除就永遠推不過去。
  Object.keys(localFull).forEach((k) => {
    const c = localFull[k];
    stamps.local[k] = (c.deleted === true && c.deletedAt) || c.updatedAt || c.createdAt || '';
  });
  (remote.classes || []).forEach((c) => { stamps.remote[c.id] = c.updatedAt || c.createdAt || ''; });

  // 墓碑：本機被刪掉的班（含它們的 id），交給 planSync 才不會每輪把它們接回來。
  const tombstones = new Set(localRaw.filter((c) => c && c.deleted === true).map((c) => c.id));

  const plan = planSync(localById, remoteById, baseline, stamps, tombstones);
  console.log('[sync] 本機 ' + Object.keys(localById).length + ' 班、一般版 ' + Object.keys(remoteById).length + ' 班、相同 ' + plan.same);
  const show = (label, ids) => { if (ids.length) console.log('  ' + label + ' ' + ids.length + '：' + ids.slice(0, 8).join('、') + (ids.length > 8 ? ' …' : '')); };
  show('一般版→快速版（只有那邊改）', plan.pull);
  show('🗑 這邊刪了 → 一般版也刪（軟刪除，可還原）', plan.deleteRemote);
  show('🗑 一般版刪了 → 這邊也刪（軟刪除，可還原）', plan.deleteLocal);
  show('♻️ 這邊刪了但一般版之後又改過（修改比較晚）→ 在這邊復活', plan.undeleteLocal);
  show('快速版→一般版（只有這邊改）', plan.push);
  show('⚠️ 衝突且判不出新舊（兩邊都不動，需人工看）', plan.conflict);
  if (plan.overwritten.length) {
    console.log('  ⚠️ 兩邊都改過、由時間戳判定覆蓋 ' + plan.overwritten.length + ' 筆（較舊的那一邊被蓋掉）：');
    plan.overwritten.forEach(function (o) { console.log('     ' + o.id + '：覆蓋掉' + o.side + ' ' + (o.at || '（無時間）') + ' 的版本'); });
  }
  show('一般版有、這邊沒有 → 新增到這邊', plan.createLocal);
  show('這邊有、一般版沒有 → 新增到那邊', plan.createRemote);
  show('⚠️ 沒有同步基準、無法判斷（先人工對齊）', plan.missingBaseline);
  show('兩邊 id 不同、靠班名配對起來的（**只避免重複新增，不同步內容**，請人工確認是不是同一班）', plan.idMismatch);
  // 同名重複會讓其中一筆永遠配不到對象、每輪都嘗試新增又被拒。先列出來。
  const dupGroups = {};
  Object.keys(localFull).forEach(function (k) {
    const c = localFull[k];
    if (!c) return;
    const key2 = String(c.deptId) + ' / ' + String(c.name);
    (dupGroups[key2] = dupGroups[key2] || []).push(k);
  });
  const dups = Object.keys(dupGroups).filter(function (k) { return dupGroups[k].length > 1; });
  if (dups.length) {
    console.log('  ⚠️ 本機有同名重複的班（同步永遠不會收斂，請留一筆）：');
    dups.forEach(function (k) { console.log('     ' + k + ' → ' + dupGroups[k].join('、')); });
  }

  if (firstRun && (plan.pull.length || plan.push.length || plan.conflict.length || plan.missingBaseline.length)) {
    console.log('\n[sync] 這是第一次跑（還沒有同步基準），但兩邊已經有差異——**不動作**。');
    console.log('       請先用 import-from-gas 或在畫面上把兩邊對齊，再跑一次建立基準。');
    process.exitCode = 1;
    return;
  }
  // ── 名單（主責／助理／管理員／系辦助理／校安人員）────────────────────────────
  // 走 GAS 上的兩個專用通道。**users／staffLeads／staffAssistants 只拉不推**——那三份
  // 等於管理員權限，寫入的路留著就是把「憑一組存在 .env 的密碼變成管理員」這條路留著。
  // 所以：那三份以一般版為準（拉下來覆蓋本機）；deptAssistants／safetyOfficers 才雙向。
  //
  // 這三個累積器宣告在 try 之外：名單同步中途失敗時，**已經判定出來的問題還是要寄信**。
  const listConflicts = [];          // 兩邊都改過、判不出新舊 → 等人決定
  const listDeletes = [];            // 已傳播的刪除 → 要讓人知道（刪除是破壞性動作）
  const listRestores = [];           // 已傳播的復原 → 這是「重新給出授權」，一樣要讓人知道
  const listWipeBlocked = [];        // 擋下的「非空→空」覆蓋 → 一定要寄信（見 acceptListPull）
  const listReadAborted = [];        // 名單讀取不合理而整段中止 → 一定要寄信（見 listReadSane）
  let listMassDeleteBlocked = 0;     // 一輪要刪太多被擋下的筆數
  try {
    const remoteLists = (await call({
      action: 'syncGetConfigLists', rootFolderId: env.GAS_ROOT_FOLDER_ID, sessionToken: token,
    })).lists || {};
    const cfgPath = path.join(storeDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const cnt = (v) => Array.isArray(v) ? v.filter((x) => x && !x.deleted).length : Object.keys(v || {}).length;

    // 合理性守門：一般版回報的名單不可信時，**整段名單同步中止**（見 listReadSane）。
    // 這一段刻意放在任何讀寫之前——後面的拉、推、刪除傳播全部建立在這份回覆誠實的前提上。
    for (const k of ['deptAssistants', 'safetyOfficers']) {
      const sane = listReadSane(cnt(cfg[k]), cnt(remoteLists[k]));
      if (!sane.ok) {
        listReadAborted.push(k + '：' + sane.reason);
        console.log('  ⛔ 名單 ' + k + '：' + sane.reason +
          '。**整段名單同步中止**（不拉也不推）——拿殘缺的讀取去推幾十筆寫入會把一般版的' +
          ' config.json 弄壞（2026-09-10 就是這樣弄掉了學諮中心主責名單）。');
        throw new Error('名單讀取不合理，這一輪不動名單');
      }
    }

    const pulledLists = [];
    for (const k of ['users', 'staffLeads', 'staffAssistants']) {
      const before = JSON.stringify(cfg[k] || (k === 'users' ? {} : []));
      const after = JSON.stringify(remoteLists[k] || (k === 'users' ? {} : []));
      if (before === after) continue;
      if (!acceptListPull(cfg[k], remoteLists[k])) {
        // 見 acceptListPull：非空→空一律不接受，而且**一定要寄信**。
        listWipeBlocked.push(k + '（本機 ' + cnt(cfg[k]) + ' 筆 → 一般版回報 0 筆，已擋下）');
        console.log('  ⛔ 名單 ' + k + '：一般版回報 0 筆而本機有 ' + cnt(cfg[k]) +
          ' 筆，**不接受這次覆蓋**（這三份只拉不推，蓋掉就救不回來）。');
        continue;
      }
      cfg[k] = remoteLists[k];
      pulledLists.push(k + '（' + cnt(remoteLists[k]) + '）');
    }
    if (pulledLists.length) {
      if (apply) {
        fs.copyFileSync(cfgPath, cfgPath + '.bak-sync-' + new Date().toISOString().replace(/[:.]/g, '-'));
        const tmp = cfgPath + '.tmp-' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, cfgPath);
      }
      console.log('  名單（一般版→快速版，只拉不推）：' + pulledLists.join('、') + (apply ? '' : '（預演，未寫入）'));
    }
    // 可雙向的兩份：**兩個方向都要補**。只推不拉的話，一般版上新增的系辦助理永遠不會出現在
    // 快速版——而快速版才是使用者實際會打開的那一個。
    const pulledRows = [];
    for (const k of ['deptAssistants', 'safetyOfficers']) {
      const localRows = (cfg[k] || []);
      const localEmails = new Set(localRows.map((x) => String((x && x.email) || '').toLowerCase()));
      const missing = (remoteLists[k] || []).filter((x) => x && !x.deleted &&
        !localEmails.has(String(x.email || '').toLowerCase()));
      if (!missing.length) continue;
      cfg[k] = localRows.concat(missing);
      pulledRows.push(k + '（' + missing.length + '）');
    }
    if (pulledRows.length) {
      if (apply) {
        const tmp2 = cfgPath + '.tmp2-' + process.pid;
        fs.writeFileSync(tmp2, JSON.stringify(cfg, null, 2), { mode: 0o600 });
        fs.renameSync(tmp2, cfgPath);
      }
      console.log('  名單（一般版→快速版，新增）：' + pulledRows.join('、') + (apply ? '' : '（預演，未寫入）'));
    }

    // 既有列的內容對齊（後改的贏）。缺這一段，兩邊的分機／姓名會各自漂移到天荒地老。
    const listPushRows = {};
    const listDeleteRows = {};              // 要在一般版標記為刪除的
    const listRestoreRows = {};             // 要在一般版復原的（帶 restore:true）
    for (const k of ['deptAssistants', 'safetyOfficers']) {
      const lp = planListSync(cfg[k] || [], remoteLists[k] || []);

      // ── 刪除傳播的安全網 ──────────────────────────────────────────────
      // 一輪之內要刪太多就整批不刪。**注意這張網防的不是「對面讀壞」**：讀壞會讓
      // 對面的名單變空，而空的那邊在上面走的是 `if (!r) continue`（對面沒有＝不動），
      // 傳播不出刪除。這張網防的是「配對或判斷寫錯」那一類。
      const delWanted = lp.deleteRemote.length + lp.deleteLocal.length;
      const cap = listDeletionCap((cfg[k] || []).length);
      if (delWanted > cap && !process.argv.includes('--allow-mass-delete')) {
        console.log('  ⛔ 名單 ' + k + ' 這一輪要傳播 ' + delWanted + ' 筆刪除，超過上限 ' + cap +
          '。**這一批一筆都不刪**（其他同步照常）。確認過真的要刪這麼多，才加 --allow-mass-delete。');
        listMassDeleteBlocked += delWanted;
        lp.deleteRemote = []; lp.deleteLocal = [];
      }

      if (lp.deleteRemote.length) {
        const byEmail = new Map((cfg[k] || []).map((x) => [String((x && x.email) || '').toLowerCase(), x]));
        // 只送 email ＋ deleted:true。整列送過去的話，GAS 端的 applyUpsertDeleteFields_
        // 會把我們這邊的欄位一起蓋上去，而這一趟要表達的只有「這個人沒了」。
        listDeleteRows[k] = lp.deleteRemote.map((e) => ({
          email: (byEmail.get(e) || {}).email || e, deleted: true,
        }));
        console.log('  🗑 名單（快速版刪了 → 一般版也刪）：' + k + ' ' + lp.deleteRemote.length +
          ' 筆：' + lp.deleteRemote.slice(0, 6).join('、') + (apply ? '' : '（預演，未寫入）'));
      }
      if (lp.deleteLocal.length) {
        const rows = cfg[k] || [];
        lp.deleteLocal.forEach(function (hit) {
          const i = rows.findIndex((x) => String((x && x.email) || '').toLowerCase() === hit.email);
          // 整列換成一般版那一版（帶著它的 deletedAt／deletedBy）。自己另外生一組戳的話，
          // 兩邊的內容永遠不一致，下一輪又互相判成「有差異」，churn 到天荒地老。
          if (i !== -1) rows[i] = Object.assign({}, hit.row);
        });
        cfg[k] = rows;
        if (apply) {
          const tmp5 = cfgPath + '.tmp5-' + process.pid;
          fs.writeFileSync(tmp5, JSON.stringify(cfg, null, 2), { mode: 0o600 });
          fs.renameSync(tmp5, cfgPath);
        }
        lp.deleteLocal.forEach((h) => listDeletes.push('快速版刪除 ' + k + '/' + h.email));
        // 授權沒了，認證也要跟著沒。**讀不到 BOOTSTRAP_ADMINS 就一個帳號都不動**——
        // 寧可留下一個該收的帳號（還有通知會講），也不要冒險刪掉破窗帳號。
        const admins = readBootstrapAdmins(readCodeGsSafe(cwd));
        if (admins === null) {
          console.log('  ⚠️ 讀不到 Code.gs 的 BOOTSTRAP_ADMINS，這一輪不動任何登入帳號');
        } else {
          const usersPath = path.join(dataDir, 'users.json');
          let accounts = null;
          try { accounts = JSON.parse(fs.readFileSync(usersPath, 'utf8')); } catch (e) { accounts = null; }
          if (accounts) {
            const removed = [];
            lp.deleteLocal.forEach(function (h) {
              if (stillHasListIdentity(cfg, h.email, admins)) return;
              const key = Object.keys(accounts).filter((x) => String(x).trim().toLowerCase() === h.email)[0];
              if (key === undefined) return;
              delete accounts[key];
              removed.push(key);
            });
            if (removed.length) {
              if (apply) {
                const tmpU = usersPath + '.tmp-' + process.pid;
                fs.writeFileSync(tmpU, JSON.stringify(accounts, null, 2), { mode: 0o600 });
                fs.renameSync(tmpU, usersPath);
              }
              removed.forEach((e) => listDeletes.push('快速版登入帳號 ' + e));
              console.log('  🔑 順手收掉快速版的登入帳號：' + removed.join('、') +
                (apply ? '' : '（預演，未寫入）'));
            }
          }
        }
        console.log('  🗑 名單（一般版刪了 → 快速版也刪）：' + k + ' ' + lp.deleteLocal.length +
          ' 筆：' + lp.deleteLocal.map((x) => x.email).slice(0, 6).join('、') + (apply ? '' : '（預演，未寫入）'));
      }

      // 復活：對面在刪除之後又活過來（多半是有人在後台按了還原），而且比較晚。
      if (lp.restoreLocal.length) {
        const rows = cfg[k] || [];
        lp.restoreLocal.forEach(function (hit) {
          const i = rows.findIndex((x) => String((x && x.email) || '').toLowerCase() === hit.email);
          if (i !== -1) rows[i] = Object.assign({}, hit.row);
        });
        cfg[k] = rows;
        if (apply) {
          const tmp6 = cfgPath + '.tmp6-' + process.pid;
          fs.writeFileSync(tmp6, JSON.stringify(cfg, null, 2), { mode: 0o600 });
          fs.renameSync(tmp6, cfgPath);
        }
        lp.restoreLocal.forEach((h) => listRestores.push('快速版復原 ' + k + '/' + h.email));
        console.log('  ♻️ 名單（一般版復原了 → 快速版也復原）：' + k + ' ' + lp.restoreLocal.length +
          ' 筆：' + lp.restoreLocal.map((x) => x.email).slice(0, 6).join('、') + (apply ? '' : '（預演，未寫入）'));
      }
      if (lp.restoreRemote.length) {
        const byEmail = new Map((cfg[k] || []).map((x) => [String((x && x.email) || '').toLowerCase(), x]));
        // **restore:true 是明講的意圖。** GAS 端的 noResurrect 預設擋下所有「送一筆活的
        // 蓋掉墓碑」，只有帶著這個旗子的才放行——那是「不小心復活」與「刻意復原」的分界。
        listRestoreRows[k] = lp.restoreRemote.map((e) => Object.assign({}, byEmail.get(e), { restore: true }))
          .filter((x) => x && x.email);
        lp.restoreRemote.forEach((e) => listRestores.push('一般版復原 ' + k + '/' + e));
        console.log('  ♻️ 名單（快速版復原了 → 一般版也復原）：' + k + ' ' + lp.restoreRemote.length +
          ' 筆：' + lp.restoreRemote.slice(0, 6).join('、') + (apply ? '' : '（預演，未寫入）'));
      }
      if (lp.pull.length) {
        const rows = cfg[k] || [];
        lp.pull.forEach(function (hit) {
          const i = rows.findIndex((x) => String((x && x.email) || '').toLowerCase() === hit.email);
          if (i !== -1) rows[i] = Object.assign({}, hit.row);
        });
        cfg[k] = rows;
        if (apply) {
          const tmp4 = cfgPath + '.tmp4-' + process.pid;
          fs.writeFileSync(tmp4, JSON.stringify(cfg, null, 2), { mode: 0o600 });
          fs.renameSync(tmp4, cfgPath);
        }
        console.log('  名單（一般版→快速版，那邊比較新）：' + k + ' ' + lp.pull.length + ' 筆：' +
          lp.pull.map((x) => x.email).slice(0, 6).join('、') + (apply ? '' : '（預演，未寫入）'));
      }
      if (lp.push.length) {
        const byEmail = new Map((cfg[k] || []).map((x) => [String((x && x.email) || '').toLowerCase(), x]));
        listPushRows[k] = lp.push.map((e) => byEmail.get(e)).filter(Boolean);
        console.log('  名單（快速版→一般版，這邊比較新）：' + k + ' ' + lp.push.length + ' 筆：' +
          lp.push.slice(0, 6).join('、'));
      }
      if (lp.undecided.length) {
        // **一定要進通知。** 這一段原本只印到 journal，而沒有人會主動去看 journal——
        // 2026-09-04 的 15 筆就是這樣每 5 分鐘喊一次、喊了 16 天沒有任何人知道。
        lp.undecided.forEach((e) => listConflicts.push(k + '/' + e));
        console.log('  ⚠️ 名單內容兩邊不同、判不出新舊（都不動）：' + k + ' ' +
          lp.undecided.length + ' 筆：' + lp.undecided.slice(0, 8).join('、'));
      }
    }

    // 本機有、遠端沒有的推上去（整份送，GAS 端逐筆走既有的 upsert action）
    //
    // ⚠️ **對面的墓碑要算「對面有」。** 舊寫法把遠端的已刪除列濾掉再比，於是
    // 「遠端是墓碑、本機還活著」被判成「對面缺這一筆」→ 整列推上去 → 遠端的
    // applyUpsertDeleteFields_ 收到沒帶 deleted 的列就寫 deleted:false，把對面的刪除
    // **復活**。後果比聽起來嚴重：上面任何一個「這一輪不動」的分支（刪除超過上限被擋下、
    // 判不出新舊而凍結）都會被這一段變成「復活」——信上寫「已擋下、一筆都沒刪」，
    // 實際是 5 分鐘內把對面管理員剛做的批次刪除靜靜地撤銷了。
    //
    // 所以這裡比對的是**遠端的全部列（含墓碑）**。真的要復活，只有一條路：
    // planListSync 判定「這邊比較晚」並列進 restoreRemote，那一條會明講 restore:true。
    const pushLists = Object.assign({}, listPushRows);
    for (const k of ['deptAssistants', 'safetyOfficers']) {
      const missing = missingPushRows(cfg[k] || [], remoteLists[k] || []);
      if (missing.length) pushLists[k] = (pushLists[k] || []).concat(missing);
    }
    // 刪除跟其他更動走同一趟 syncPutConfigLists（GAS 端逐筆走既有的 upsert，
    // 帶 deleted:true 就是軟刪除、會寫稽核、後台「已刪除項目」可還原）。
    for (const k of Object.keys(listDeleteRows)) {
      pushLists[k] = (pushLists[k] || []).concat(listDeleteRows[k]);
    }
    for (const k of Object.keys(listRestoreRows)) {
      pushLists[k] = (pushLists[k] || []).concat(listRestoreRows[k]);
    }
    if (Object.keys(pushLists).length) {
      const n = Object.keys(pushLists).map((k) => k + ' ' + pushLists[k].length).join('、');
      if (apply) {
        const r = await call({
          action: 'syncPutConfigLists', rootFolderId: env.GAS_ROOT_FOLDER_ID, sessionToken: token, lists: pushLists,
        });
        console.log('  名單（快速版→一般版）：' + JSON.stringify(r.applied) +
          (r.rejected && r.rejected.length ? '，被拒 ' + r.rejected.length + ' 筆' : ''));
        // **推成功之後才登記。** 先登記後呼叫的話，GAS 打嗝那一輪會寄出一封宣稱
        // 「已在一般版刪除」的信，而其實一筆都沒送到；下一輪同簽章被去重壓住，
        // 收件人就以為刪掉了。
        const rejectedKeys = new Set((r.rejected || []).map((x) => String(x).split('：')[0]));
        Object.keys(listDeleteRows).forEach((k2) => listDeleteRows[k2].forEach((row) => {
          if (!rejectedKeys.has(k2 + '/' + row.email)) listDeletes.push('一般版刪除 ' + k2 + '/' + row.email);
        }));
        // 只印數字沒有用——看的人需要知道「為什麼」才處理得了。
        (r.rejected || []).slice(0, 8).forEach((x) => console.log('     ' + x));
        if ((r.rejected || []).length > 8) console.log('     …其餘 ' + (r.rejected.length - 8) + ' 筆同類');
      } else {
        console.log('  名單（快速版→一般版，預演）：' + n);
      }
    }
  } catch (e) {
    // 名單同步失敗不該讓班級同步的結果報廢（一般版還沒部署新版時就會走到這裡）。
    // 上面那道合理性守門也走這條路出來，它已經自己印過原因了，不要再蓋一層「略過」。
    if (!listReadAborted.length) console.log('  ⚠️ 名單同步略過：' + e.message);
  }

  // 大量刪除的安全網。刪除現在會**雙向傳播**，所以一個 bug、或一次只讀到一部分的
  // 回覆，就可能把兩邊的名冊一起清掉。remoteSanity 擋的是「整份讀壞」，這一條擋的是
  // 「一輪之內要刪掉異常多筆」——兩張網防的是不同的失效模式，都要有。
  const delCount = plan.deleteRemote.length + plan.deleteLocal.length;
  const DEL_CAP = deletionCap(Object.keys(localById).length);
  const massDelete = delCount > DEL_CAP && !process.argv.includes('--allow-mass-delete');
  if (massDelete) {
    console.log('  ⛔ 這一輪要傳播 ' + delCount + ' 筆刪除，超過上限 ' + DEL_CAP +
      '。**這一輪不做任何刪除**（其他同步照常）。確認過真的要刪這麼多，才加 --allow-mass-delete。');
  }
  // 「對面刪了」要連續兩輪都看到才動手（見 confirmRemoteDeletes 的說明）。
  const rd = confirmRemoteDeletes(massDelete ? [] : plan.deleteLocal, pendingRemoteDeletes);
  if (rd.pending.length !== rd.confirmed.length) {
    console.log('  ⏳ 一般版少了這幾班，先觀察一輪再決定要不要跟著刪：' +
      rd.pending.filter((x) => rd.confirmed.indexOf(x) === -1).join('、'));
  }
  const doDeleteLocal = rd.confirmed;
  const doDeleteRemote = massDelete ? [] : plan.deleteRemote;

  if (!apply) { console.log('\n[sync] 預演結束，未寫入。加 --apply 才會真的同步。'); return; }

  // ① 拉下來（含新增到本機）：改本機檔案
  const pulled = plan.pull.concat(plan.createLocal).concat(plan.undeleteLocal);
  if (pulled.length || doDeleteLocal.length) {
    const next = localRaw.slice();
    for (const id of pulled) {
      // id 可能是本機 id（pull）或一般版 id（createLocal）；前者要換成配對到的一般版 id。
      const rid = plan.ridOf[id] || id;
      const r = remote.classes.find((c) => c.id === rid);
      const idx = next.findIndex((c) => c && c.id === id);
      if (idx === -1) next.push(Object.assign({ id: id }, r));
      else {
        const merged = Object.assign({}, next[idx]);
        ROSTER_FIELDS.forEach((f) => { merged[f] = r[f] === undefined ? null : r[f]; });
        // 輔導人數：**遠端是空的就保留本機的值**（依姓名對）。
        // 一般版的後端還不認識這個欄位，會把它靜靜丟掉；若照著遠端寫回去，
        // 助理在快速版填好的數字會在下一輪同步被清成空的（實際會發生，不是理論風險）。
        const localByName = {};
        (next[idx].tutors || []).forEach((t) => { if (t && t.name) localByName[t.name] = t; });
        merged.tutors = (r.tutors || []).map((t) => {
          const remoteAdv = t.advisees != null ? String(t.advisees) : '';
          const keep = localByName[t.name || ''];
          return {
            name: t.name || '', email: t.email || '', ext: t.ext || '', mobile: t.mobile || '',
            advisees: remoteAdv !== '' ? remoteAdv : ((keep && keep.advisees != null) ? String(keep.advisees) : ''),
          };
        });
        // 內容既然換成一般版的，時間戳也要跟著換。留著本機舊的 updatedAt 會產生
        // 「畫面說某人 14:04 改過、內容卻是 8/25 的」這種查不出來的假象——2026-09-01
        // 科技農業的災情之所以像「資料自己消失」，一半原因就是這裡沒有換。
        merged.updatedAt = r.updatedAt || new Date().toISOString();
        merged.updatedBy = r.updatedBy || '';
        merged.syncedFrom = '一般版';
        merged.syncedAt = new Date().toISOString();
        next[idx] = merged;
      }
    }
    // 復活：內容已經在上面被換成一般版那一版了，這裡只要把墓碑旗標清掉
    // （比照後端 adminRestoreDeleted 的形狀）。
    for (const id of plan.undeleteLocal) {
      const idx = next.findIndex((c) => c && c.id === id);
      if (idx === -1) continue;
      const revived = Object.assign({}, next[idx], { deleted: false });
      delete revived.deletedAt; delete revived.deletedBy;
      next[idx] = revived;
    }
    // 接受一般版的刪除：比照後端 deptRosterDeleteClass 的形狀做**軟刪除**，
    // 內容整筆留著，從後台「已刪除項目」可以還原。刪掉就找不回來的做法不可以用在同步上。
    const delNow = new Date().toISOString();
    for (const id of doDeleteLocal) {
      const idx = next.findIndex((c) => c && c.id === id);
      if (idx === -1) continue;
      next[idx] = Object.assign({}, next[idx], {
        deleted: true, deletedAt: delNow, deletedBy: env.GAS_ADMIN_EMAIL || 'sync',
      });
    }
    const p = path.join(storeDir, 'classes.json');
    fs.copyFileSync(p, p + '.bak-sync-' + new Date().toISOString().replace(/[:.]/g, '-'));
    const tmp = p + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, p);
    if (pulled.length) console.log('  已更新本機 ' + pulled.length + ' 班' +
      (plan.undeleteLocal.length ? '（其中復活 ' + plan.undeleteLocal.length + ' 班：' + plan.undeleteLocal.join('、') + '）' : ''));
    if (doDeleteLocal.length) console.log('  已在本機刪除 ' + doDeleteLocal.length + ' 班（接受一般版的刪除）：' + doDeleteLocal.join('、'));
  }

  // ② 推上去：逐筆呼叫 deptRosterUpsertClass（importer 是掛滿所有系的 deptAssistant，寫得動）
  const pushed = [];
  const failed = [];
  for (const id of plan.push.concat(plan.createRemote)) {
    const c = localFull[id];
    if (!c) continue;
    try {
      await call({
        action: 'deptRosterUpsertClass', rootFolderId: env.GAS_ROOT_FOLDER_ID, sessionToken: token,
        class: {
          id: plan.createRemote.includes(id) ? undefined : (plan.ridOf[id] || id),
          deptId: c.deptId, name: c.name, displayName: c.displayName || c.name,
          tutors: (c.tutors || []).map((t) => ({ name: t.name || '', email: t.email || '',
            ext: t.ext || '', mobile: t.mobile || t.phone || '', advisees: t.advisees != null ? String(t.advisees) : '' })),
        },
      });
      pushed.push(id);
    } catch (e) {
      // 「class name already exists」的真正原因（2026-08-18 查證，先前的猜測是錯的）：
      // **本機同一個系有兩筆同名的班**，其中一筆已經用 id 跟遠端配上了，另一筆就配不到對象，
      // 於是被當成「要新增」，而遠端當然說那個名字已經有人用了。
      // 來源是舊式的「改名升級」（把班名往上移一屆、id 沒動），後來有人又補建了 id 正確的班。
      // 這種要由人決定留哪一筆——所以只報告、不自動處理。
      const dupIds = duplicateNameIds(localFull, id);
      const hint = /already exists/.test(e.message) && dupIds.length
        ? '（本機這個系有兩筆同名的班：' + dupIds.join('、') + '，請留一筆）' : '';
      failed.push(id + '：' + e.message + hint);
    }
  }
  // 把這邊的刪除推上一般版（軟刪除）。逐筆呼叫、逐筆記結果——某一筆失敗不影響其他筆，
  // 而失敗的那筆維持舊基準，下一輪會再被認出來。
  const deletedRemote = [];
  for (const id of doDeleteRemote) {
    try {
      await call({ action: 'deptRosterDeleteClass', rootFolderId: env.GAS_ROOT_FOLDER_ID,
        sessionToken: token, classId: id });
      deletedRemote.push(id);
    } catch (e) { failed.push(id + '：刪除失敗 ' + e.message); }
  }
  if (deletedRemote.length) console.log('  已在一般版刪除 ' + deletedRemote.length + ' 班：' + deletedRemote.join('、'));
  if (pushed.length) console.log('  已推上一般版 ' + pushed.length + ' 班');
  if (failed.length) { console.log('  ⚠️ 推送失敗 ' + failed.length + ' 筆：'); failed.slice(0, 8).forEach((f) => console.log('     ' + f)); }

  // ③ 更新基準：**只把「這一輪確定兩邊已經一致」的納入**（白名單，不是黑名單）。
  //
  //    舊寫法掃的是 `Object.keys(localById)`（全部本機班），只排除衝突／推送失敗／沒基準。
  //    於是「一般版讀成 0 班」的那一輪把本機 380 班全宣告成「已同步」——即使那些推送
  //    根本沒有在一般版生效。下一輪一般版恢復正常，它們就變成「只有那邊改」，
  //    本機的編輯被拉回舊值。2026-09-01 科技農業的 8 位導師就是這樣掉的。
  //
  //    白名單只有五種：兩邊本來就一致、推送成功、新增到遠端成功、拉下來、新增到本機。
  //    其餘（衝突、推送失敗、沒有基準、靠班名配對的、只有一邊有而沒處理的）一律**維持舊基準**，
  //    下一輪才會再被認出來——把沒處理完的寫進基準等於宣告「已同步」，那是說謊。
  const nextBaseline = Object.assign({}, baseline);
  const pushedOk = new Set(pushed);
  const pulledOk = new Set(pulled);
  plan.sameIds.forEach((id) => { nextBaseline[id] = localById[id]; });
  plan.push.forEach((id) => { if (pushedOk.has(id)) nextBaseline[id] = localById[id]; });
  plan.createRemote.forEach((id) => { if (pushedOk.has(id)) nextBaseline[id] = localById[id]; });
  plan.pull.forEach((id) => { if (pulledOk.has(id)) nextBaseline[id] = remoteById[plan.ridOf[id] || id]; });
  plan.createLocal.forEach((id) => { if (pulledOk.has(id)) nextBaseline[id] = remoteById[id]; });
  // 傳播成功的刪除：兩邊都沒有這一筆了，基準留著只會變成孤兒。
  // （只清「真的成功」的——失敗的要留著基準，下一輪才認得出來還沒做完。）
  deletedRemote.forEach((id) => { delete nextBaseline[id]; });
  doDeleteLocal.forEach((id) => { delete nextBaseline[id]; });
  fs.writeFileSync(baselinePath, JSON.stringify({
    at: new Date().toISOString(), classes: nextBaseline,
    // 只留「還在觀察中」的；刪掉了、或對面又回來了的都不留。
    pendingRemoteDeletes: rd.pending.filter((x) => doDeleteLocal.indexOf(x) === -1),
  }, null, 2), { mode: 0o600 });
  console.log('[sync] 完成（同步基準 ' + Object.keys(nextBaseline).length + ' 班）' +
    (plan.conflict.length ? '；**有 ' + plan.conflict.length + ' 筆衝突未處理**' : ''));

  // ── 稽核：把另一邊的軌跡拉過來，兩邊合成一張表 ─────────────────────────────
  // 使用者實際踩到的問題：助理在一般版填手機，快速版的稽核頁完全看不到那個人。
  // 只拉不推——各自的稽核就是各自的事實，推上去等於在對方的紀錄裡插入我這邊的內容。
  try {
    const a = await call({ action: 'syncGetAudit', rootFolderId: env.GAS_ROOT_FOLDER_ID, sessionToken: token });
    const n = (a.changes || []).length + (a.views || []).length + (a.sessions || []).length;
    if (apply) {
      const p2 = path.join(storeDir, 'audit_remote.json');
      const tmp3 = p2 + '.tmp-' + process.pid;
      fs.writeFileSync(tmp3, JSON.stringify({
        at: new Date().toISOString(), source: '一般版',
        changes: a.changes || [], views: a.views || [], sessions: a.sessions || [],
      }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp3, p2);
    }
    console.log('  稽核（一般版→快速版）：' + n + ' 筆' + (apply ? '' : '（預演，未寫入）'));
  } catch (e) {
    console.log('  ⚠️ 稽核同步略過：' + e.message);
  }

  // 名單守門的抑制窗。**計數要每輪都更新**（包括恢復正常的那一輪要歸零），
  // 所以放在 notifyIfChanged 之前、而且不受 apply 以外的條件影響。
  let listGuardLoud = true;
  if (apply) {
    const tripped = listWipeBlocked.length + listReadAborted.length;
    const streak = tripped ? ((readAlertState(dataDir).listGuardStreak || 0) + 1) : 0;
    writeAlertState(dataDir, { listGuardStreak: streak });
    listGuardLoud = tripped ? shouldNotifyListGuard(streak) : true;
    if (tripped && !listGuardLoud) {
      console.log('[sync] 名單守門連續觸發 ' + streak + '／' + LIST_GUARD_QUIET_ROUNDS +
        ' 輪，先不通知（一般版的讀取約十分之一會回舊版本，下一輪多半就正常了）。');
    }
  }

  await notifyIfChanged({
    dataDir, env, cwd,
    conflicts: plan.conflict,
    pushFailed: failed,
    overwritten: apply ? plan.overwritten : [],
    // 「拉回來蓋掉本機」以前完全不會進通知信——2026-09-01 那一輪確實寄了信，
    // 但信裡只寫「推送失敗」，一個字都沒提它剛剛蓋掉了 6 個班的內容。
    //
    // 但**不是每次拉取都要報**：`plan.pull` 的定義是「本機沒改過」，正常拉取沒有吃掉
    // 任何人的編輯，每次都寄信只會讓收件者三天後把整條規則丟進垃圾桶（同上面那段註解）。
    // 只報「本機那一版的時間戳比一般版還新」的——那才是「我剛填的東西被換掉了」的形狀。
    pulled: apply ? suspiciousPulls(plan, stamps) : [],
    // 刪除是破壞性動作，**絕對不可以只留在 journal**。
    deletedRemote: apply ? deletedRemote : [],
    deletedLocal: apply ? doDeleteLocal.slice() : [],
    massDeleteBlocked: massDelete ? delCount : 0,
    // 名單（系辦助理／校安人員）的部分。這兩個欄位以前不存在，所以名單卡住時
    // 一封信都不會寄——2026-09-04 的 15 筆因此潛伏了 16 天。
    listConflicts: listConflicts,
    listDeletes: apply ? listDeletes : [],
    listRestores: apply ? listRestores : [],
    listMassDeleteBlocked: listMassDeleteBlocked,
    // 名單那兩道守門套抑制窗（見 LIST_GUARD_QUIET_ROUNDS）：讀取雜訊不寄信，真的沒了才寄。
    listWipeBlocked: listGuardLoud ? listWipeBlocked : [],
    listReadAborted: listGuardLoud ? listReadAborted : [],
  });
  if (plan.conflict.length) process.exitCode = 2;
}

// 同一個問題一直沒解決時，要不要再喊一次。
//
// 原本的規則是「狀況沒變就不重複打擾」——那是對的（每 5 分鐘一封，一天 288 封等於沒有通知），
// 但它也造成 2026-08-31 那次：連續失敗 109 輪、9 小時，只在開頭寄了一封，
// 之後完全安靜。安靜與「已經解決」長得一模一樣。
//
// 折衷：第一次重喊在 1 小時後，之後每 6 小時一次。標題會標【持續 N 小時】，
// 讓收件者一眼分得出「新問題」與「還沒有人處理的舊問題」。
const REPEAT_FIRST_MS = 60 * 60 * 1000;
const REPEAT_AFTER_MS = 6 * 60 * 60 * 1000;
export function escalation(nowMs, sinceMs, notifiedAtMs, repeats) {
  // 用 isFinite 而不是 falsy：Date.parse 失敗回 NaN 才叫「沒有時間」，0 是合法的時間點。
  if (!Number.isFinite(sinceMs) || !Number.isFinite(notifiedAtMs)) return { repeat: false, hours: 0 };
  const gap = (repeats || 0) === 0 ? REPEAT_FIRST_MS : REPEAT_AFTER_MS;
  return {
    repeat: (nowMs - notifiedAtMs) >= gap,
    hours: Math.floor((nowMs - sinceMs) / 3600000),
  };
}

// 拉取之中「看起來吃掉了本機較新版本」的那些。兩邊都有時間戳、而本機的更新才報。
export function suspiciousPulls(plan, stamps) {
  const at = stamps || { local: {}, remote: {} };
  return (plan.pull || []).filter(function (lid) {
    const lo = at.local[lid] || '';
    const ro = at.remote[(plan.ridOf || {})[lid] || lid] || '';
    return lo !== '' && ro !== '' && lo > ro;
  });
}

// 「整輪中止」不是需要人處理的狀況，是「等一下再試」。
//
// 2026-09-03 一夜的實測：30 次中止有 27 次只持續一輪，最長 3 輪，沒有一次撐過 20 分鐘，
// 而每一次都寄了一封「需要處理」加一封「已排除」——一夜 41 封。收信的人下一步就是把
// 整條規則丟進垃圾桶，那等於連真的出事時也沒有通知（跟 2026-08-31 那次安靜 9 小時
// 是同一個下場，只是從另一頭走過去）。
//
// 所以中止要**連續幾輪**才算數。真的掛掉時晚 15–20 分鐘知道，對一個「下一輪會自己
// 接上」的同步完全可接受；而打嗝就此完全安靜。門檻要大於實測到的最長打嗝（3 輪）。
export const ABORT_QUIET_ROUNDS = 4;

// 名單那兩道守門（acceptListPull／listReadSane）的抑制窗，理由跟中止那個一模一樣。
//
// 2026-09-10 實測：一般版的 syncGetConfigLists **約每十次有一次回舊版本**
// （內容看起來完全合法，只是少了剛寫進去的東西）。那種讀取會讓守門正確地擋下、
// 然後下一輪恢復正常——如果每次都寄信，就是「需要處理」加「已排除」一對一對地來，
// 那正是今天早上剛修掉的 41 封信的形狀，只是換了個位置。
//
// 門檻取 6（約 30 分鐘）的理由是**實測**，不是估的：一開始設 3，然後在 8 次快速讀取裡
// 就抓到**連續兩次**回舊版本——那種舊讀取會成群出現（像是某個快取節點在一段時間內
// 都回舊的），不是獨立事件，所以「連兩次機率 1%」那種算法在這裡是錯的。
// 而真的資料沒了是**永久**的（今早連讀 8 次全部是 0），晚 30 分鐘知道完全可以接受。
//
// ⚠️ 只有「要不要寄信」延後，**守門本身照舊每輪都擋**——資料保護不打折。
export const LIST_GUARD_QUIET_ROUNDS = 6;
export function shouldNotifyListGuard(streak) { return (streak || 0) >= LIST_GUARD_QUIET_ROUNDS; }
export function shouldNotifyAbort(streak) { return (streak || 0) >= ABORT_QUIET_ROUNDS; }

// Code.gs 就在同一個 checkout 裡（自架軌用 node:vm 載入的就是它）。
function readCodeGsSafe(cwd) {
  try { return fs.readFileSync(path.join(cwd, 'Code.gs'), 'utf8'); } catch (e) { return ''; }
}

function alertStatePath(dataDir) { return path.join(dataDir, 'sync-alert-state.json'); }
function readAlertState(dataDir) {
  try { return JSON.parse(fs.readFileSync(alertStatePath(dataDir), 'utf8')) || {}; } catch (e) { return {}; }
}
// **合併寫入**：連續中止次數與通知去重狀態住在同一個檔，整檔覆寫會把對方的欄位洗掉
// （中止計數被洗掉＝抑制窗每輪重新開始＝等於沒有抑制）。
function writeAlertState(dataDir, patch) {
  // 這是通知用的簿記，**不可以變成同步本身的硬相依**：它現在在每一輪的開頭就寫一次，
  // 寫不進去（磁碟滿、權限被 sudo 手跑弄髒）而丟例外的話，會變成「因為記不了帳所以
  // 不同步」，本末倒置。記不了帳就照常做事，只在 journal 講一聲。
  try {
    const next = Object.assign(readAlertState(dataDir), patch);
    const tmp = alertStatePath(dataDir) + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, alertStatePath(dataDir));
  } catch (e) { console.log('[sync] 警示狀態檔寫不進去（不影響同步）：' + e.message); }
}

// 衝突／推送失敗要寄信通知——不然它只留在 journal，而沒有人會主動去看 journal。
//
// **只在「這一批問題跟上次通知的不一樣」時才寄**。每 5 分鐘一輪，同一筆衝突若每輪都寄，
// 一天就是 288 封，收信的人三天後就會把它整條規則丟進垃圾桶——那等於沒有通知。
// 問題全部排除時另外寄一封「已排除」，讓人知道可以不用再管了（只寄一次）。
async function notifyIfChanged({ dataDir, env, cwd, conflicts, pushFailed, overwritten, pulled, aborted,
                                 abortKey, abortedRounds, deletedRemote, deletedLocal, massDeleteBlocked,
                                 listConflicts, listDeletes, listRestores, listMassDeleteBlocked,
                                 listWipeBlocked, listReadAborted }) {
  overwritten = overwritten || [];
  pulled = pulled || [];
  aborted = aborted || '';
  deletedRemote = deletedRemote || [];
  deletedLocal = deletedLocal || [];
  massDeleteBlocked = massDeleteBlocked || 0;
  listConflicts = listConflicts || [];
  listDeletes = listDeletes || [];
  listRestores = listRestores || [];
  listMassDeleteBlocked = listMassDeleteBlocked || 0;
  listWipeBlocked = listWipeBlocked || [];
  listReadAborted = listReadAborted || [];
  const signature = JSON.stringify({
    c: conflicts.slice().sort(), f: pushFailed.slice().sort(),
    o: overwritten.map(function (x) { return x.id + '@' + (x.at || ''); }).sort(),
    // 中止用**穩定的種類**進簽章，不是會變動的理由字串（見 remoteSanity 的 kind）。
    p: pulled.slice().sort(), a: aborted ? (abortKey || aborted) : '',
    dr: deletedRemote.slice().sort(), dl: deletedLocal.slice().sort(), md: massDeleteBlocked,
    lc: listConflicts.slice().sort(), ld: listDeletes.slice().sort(),
    lr: listRestores.slice().sort(), lmd: listMassDeleteBlocked,
    lw: listWipeBlocked.slice().sort(), lra: listReadAborted.slice().sort(),
  });
  const st = readAlertState(dataDir);
  const last = st.signature || '';
  const clean = !conflicts.length && !pushFailed.length && !overwritten.length && !pulled.length && !aborted
    && !deletedRemote.length && !deletedLocal.length && !massDeleteBlocked
    && !listConflicts.length && !listDeletes.length && !listRestores.length && !listMassDeleteBlocked
    && !listWipeBlocked.length && !listReadAborted.length;
  const now = Date.now();
  const same = signature === last;
  const since = same && st.since ? st.since : new Date(now).toISOString();
  const esc = same && !clean
    ? escalation(now, Date.parse(since), Date.parse(st.notifiedAt || since), st.repeats || 0)
    : { repeat: false, hours: 0 };
  if (same && !esc.repeat) return;      // 狀況沒變、也還沒到重喊的時間
  if (clean && !last) { return; }        // 一直都正常，不需要報平安

  const to = (env.SYNC_ALERT_TO || env.SMTP_USER || '').trim();
  if (!to) { console.log('[sync] 沒有設定通知收件者（SYNC_ALERT_TO／SMTP_USER），略過通知'); return; }
  const require_ = createRequire(path.join(cwd, 'server/x.js'));
  let mailer;
  try {
    const { createMailer } = require_(path.join(cwd, 'server/mailer.js'));
    mailer = createMailer({
      host: env.SMTP_HOST || 'smtp.gmail.com', port: Number(env.SMTP_PORT || 465),
      user: env.SMTP_USER, pass: env.SMTP_PASS, fromName: env.MAIL_FROM_NAME,
      auditPath: path.join(dataDir, 'mails.jsonl'),
    });
  } catch (e) { console.log('[sync] 寄信模組載入失敗，略過通知：' + e.message); return; }
  if (!mailer.enabled) { console.log('[sync] 未設定 SMTP，略過通知'); return; }

  const lines = clean
    ? ['先前回報的名冊同步問題已經全部排除，兩邊目前一致。', '', '（此信由系統自動寄出，不需回覆）']
    : [
        '一般版與快速版的名冊同步遇到需要人處理的狀況：', '',
        aborted
          ? '【整輪中止】' + aborted +
            (abortedRounds ? '，已經連續 ' + abortedRounds + ' 輪同步都中止' : '') + '。\n\n' +
            '為了不拿一份可能殘缺的資料去改動任何一邊，這一輪**完全沒有寫入**（本機、一般版、同步基準都沒動）。' +
            '一般版恢復正常後下一輪會自己接上；若持續出現，請看 journalctl -u scc-tutor-sync。'
          : '',
        massDeleteBlocked
          ? '\n【已擋下大量刪除】這一輪偵測到要傳播 ' + massDeleteBlocked +
            ' 筆刪除，超過安全上限，**這一輪一筆都沒有刪**。\n\n' +
            '如果那真的是有人刻意刪了那麼多班，請人工確認後執行一次帶 --allow-mass-delete 的同步；' +
            '如果不是，請先查為什麼會有這麼多班消失。'
          : '',
        (deletedRemote.length || deletedLocal.length)
          ? '\n【已傳播刪除】刪除也視為一種更動，所以會同步到另一邊（**軟刪除**，' +
            '從後台「已刪除項目」可以還原）：\n' +
            (deletedRemote.length ? '  ・在一般版刪除：' + deletedRemote.join('、') + '\n' : '') +
            (deletedLocal.length ? '  ・在快速版刪除：' + deletedLocal.join('、') + '\n' : '') +
            '\n若有一筆是誤刪，到後台的「已刪除項目」還原它，下一輪同步會把還原也帶到另一邊。'
          : '',
        pulled.length
          ? '\n【已用一般版的內容蓋掉快速版】這些班在快速版的內容已被換成一般版的版本：\n  ' +
            pulled.join('\n  ') +
            '\n\n若快速版那邊才是剛剛填好的正確內容，請重新輸入一次（並確認一般版沒有另一個人在改同一班）。'
          : '',
        conflicts.length
          ? '【衝突】同一個班在兩邊都被改過，內容不一樣。系統**兩邊都沒有動**，等人決定要留哪一邊：\n  ' +
            conflicts.join('\n  ') +
            '\n\n處理方式：到其中一邊把它改成正確的內容並存檔（另一邊不要動），下一輪同步就會自動對齊。'
          : '',
        overwritten.length
          ? '\n【已依時間戳自動覆蓋】同一個班在兩邊都被改過，系統留下**比較晚存檔**的那一版，' +
            '較早的那一版已被覆蓋。若被覆蓋的才是對的，請重新輸入一次：\n  ' +
            overwritten.map(function (o) { return o.id + '（覆蓋掉' + o.side + ' ' + (o.at || '無時間') + ' 的版本）'; }).join('\n  ')
          : '',
        listDeletes.length
          ? '\n【名單已傳播刪除】系辦助理／校安人員名單的刪除已同步到另一邊（**軟刪除**，' +
            '從後台「已刪除項目」可以還原）：\n  ' + listDeletes.join('\n  ') +
            '\n\n若有一筆是誤刪，到後台還原它，下一輪同步會把還原也帶到另一邊。'
          : '',
        listRestores.length
          ? '\n【名單已傳播復原】這些人在一邊被復原（後台按了還原、或用同一個信箱重新加回來），' +
            '而且比那一邊的刪除更晚，所以另一邊也跟著復原——**等於重新給出一組授權**，' +
            '請確認這是預期的：\n  ' + listRestores.join('\n  ') +
            '\n\n如果不該復原，到後台把它刪掉（兩邊任一邊都可以，下一輪會傳過去）。'
          : '',
        listReadAborted.length
          ? '\n【名單同步整段中止】一般版回報的名單不可信，所以這一輪**名單完全沒有動**' +
            '（不拉也不推；班級同步照常）：\n  ' + listReadAborted.join('\n  ') +
            '\n\n為什麼不推：拿一份殘缺的讀取去推幾十筆寫入，會把一般版的 config.json 弄壞' +
            '——2026-09-10 就是這樣把學諮中心主責名單抹掉的。\n' +
            '一般版恢復正常後下一輪會自己接上；若持續出現，請看 journalctl -u scc-tutor-sync。'
          : '',
        listWipeBlocked.length
          ? '\n【已擋下「名單被清空」】一般版回報這幾份名單是空的，而快速版這邊還有內容，' +
            '所以**沒有接受這次覆蓋**：\n  ' + listWipeBlocked.join('\n  ') +
            '\n\n這三份（管理員／學諮中心主責／學諮中心助理）是**只拉不推**的，' +
            '本機這一份被蓋掉就沒有任何管道救得回來，所以寧可擋下。\n' +
            '最常見的原因是一般版的 config.json 被 read-modify-write 撞上讀取失敗而整份抹掉' +
            '（2026-09-10 就是這樣弄掉了學諮中心主責名單）。請確認一般版那邊的名單還在；' +
            '如果那真的是有人刻意清空的，請在快速版後台也清一次。'
          : '',
        listMassDeleteBlocked
          ? '\n【已擋下名單的大量刪除】這一輪要傳播 ' + listMassDeleteBlocked +
            ' 筆名單刪除（系辦助理／校安人員），超過安全上限，**這一批一筆都沒有刪，也沒有推任何東西上去**。\n\n' +
            '如果那真的是有人刻意刪了那麼多人，請人工確認後執行一次帶 --allow-mass-delete 的同步；' +
            '如果不是，請先查為什麼會有這麼多人消失。'
          : '',
        listConflicts.length
          ? '\n【名單判不出新舊】同一個人在兩邊的資料不一樣，而**兩邊都沒有可用的時間戳**，' +
            '所以系統兩邊都沒有動：\n  ' + listConflicts.join('\n  ') +
            '\n\n處理方式：到任一邊把那個人的資料改成正確的內容並存檔——存檔會蓋上新的時間戳，' +
            '下一輪同步就判得出來、會自動對齊。（兩邊都不動的話它會一直卡在這裡。）'
          : '',
        pushFailed.length
          ? '\n【推送失敗】這些班改不上一般版：\n  ' + pushFailed.join('\n  ') +
            '\n\n最常見的原因是同步帳號沒有掛到那個系所（新增系所之後要讓它的系所清單跟上）。'
          : '',
        '', '同步每 5 分鐘跑一次；問題排除後會再寄一封通知。', '（此信由系統自動寄出，不需回覆）',
      ];
  try {
    await mailer.send({
      to: to,
      // 標題只列**真的有**的那幾類。寫成「衝突 0、推送失敗 6」看起來像系統在自言自語，
      // 而收件者只從標題判斷要不要點開。
      subject: clean ? '【導師名冊系統】同步問題已排除' :
        '【導師名冊系統】' + (esc.repeat ? '【持續 ' + esc.hours + ' 小時】' : '') + '名冊同步需要處理（' +
        [aborted ? '整輪中止' : '',
         massDeleteBlocked ? '擋下大量刪除' : '',
         conflicts.length ? '衝突 ' + conflicts.length : '',
         (deletedRemote.length + deletedLocal.length) ? '刪除 ' + (deletedRemote.length + deletedLocal.length) : '',
         pulled.length ? '本機被覆蓋 ' + pulled.length : '',
         overwritten.length ? '自動覆蓋 ' + overwritten.length : '',
         listConflicts.length ? '名單衝突 ' + listConflicts.length : '',
         listDeletes.length ? '名單刪除 ' + listDeletes.length : '',
         listRestores.length ? '名單復原 ' + listRestores.length : '',
         listMassDeleteBlocked ? '擋下名單大量刪除' : '',
         listWipeBlocked.length ? '擋下名單被清空' : '',
         listReadAborted.length ? '名單同步中止' : '',
         pushFailed.length ? '推送失敗 ' + pushFailed.length : '']
          .filter(Boolean).join('、') + '）',
      body: lines.filter(function (x) { return x !== ''; }).join('\n'),
    });
    console.log('[sync] 已寄出通知給 ' + to + (esc.repeat ? '（持續 ' + esc.hours + ' 小時，重喊）' : ''));
  } catch (e) { console.log('[sync] 通知寄送失敗（不影響同步結果）：' + e.message); }
  writeAlertState(dataDir, {
    at: new Date().toISOString(), signature: signature,
    since: since, notifiedAt: new Date(now).toISOString(),
    repeats: esc.repeat ? (st.repeats || 0) + 1 : 0,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('[sync] 失敗：' + e.message); process.exit(1); });
}

// ── 還沒做的部分（需要 GAS 端的 admin 權限）────────────────────────────────────
// 系所正式全名、系辦助理／校安人員／管理員名單、稽核紀錄都只在快速版這邊。要推上一般版
// 得用 adminBulkApplyDeptSheet / adminUpsertDeptAssistant 這類 admin only 的 action，
// 而 importer 帳號是 deptAssistant。做法：在一般版的後台把 importer 設成管理員，
// 這支就能一併同步那些名單。
