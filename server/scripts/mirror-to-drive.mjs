#!/usr/bin/env node
// server/scripts/mirror-to-drive.mjs — 快速版資料**單向**複製到一個 Google 雲端硬碟資料夾（只出不進）。
//
// 用途：一般版（GAS）收掉之後，資料的管理單位仍要握有一份完整資料。做法是由資料夾擁有者
// 把一個資料夾共用給「執行這支程式的 Google 帳號」（編輯者），這支程式定時把本機資料
// 複製進去。擁有者取消共用，複製就停——開關在資料夾擁有者手上。
//
// ⚠️ 目標**必須**是共用雲端硬碟（Shared Drive）裡的資料夾：檔案歸那個共用雲端硬碟所有。
// 某人「我的雲端硬碟」裡的資料夾一律拒送（exit 3）：那裡上傳的檔案擁有者是授權帳號，
// 取消共用後收不回、授權帳號停用時檔案也會跟著不見。
//
// 用法（在自架實例目錄下、用跑服務的那個帳號執行，例如 sudo -u scc-tutor）：
//   node server/scripts/mirror-to-drive.mjs              # 預演：列出會上傳哪些檔，不寫
//   node server/scripts/mirror-to-drive.mjs --apply      # 實際上傳
//   node server/scripts/mirror-to-drive.mjs --auth       # 第一次授權：印網址→登入→把網址列貼回來
//
// 設定（server/.env）：
//   DRIVE_MIRROR_FOLDER_ID   目標資料夾 ID
//   DRIVE_MIRROR_EXPECT      （選填）預期的共用雲端硬碟 ID 或資料夾擁有者 email；對不上就拒送
//   DRIVE_MIRROR_CREDS       OAuth 憑證檔，預設 server/.drive-mirror.json（0600，不進 repo）。
//                            相對路徑以 server/ 為準；放在 repo 裡時檔名必須是 .drive-mirror*.json（.gitignore 擋的那種）。
//                            內容 {client_id, client_secret, refresh_token}；--auth 會把 refresh_token 寫進去
//
// 範圍（白名單）：DATA_DIR/store/ 底下的資料檔 STORE_FILES ＋ records_<學期>.json，
// 以及 attachments/<學期>/<班級>/<id>.bin 與 attachments-index.json。
// 白名單外的檔只在紀錄裡警告、不送。**刻意不送**：sessions.json（登入紀錄：IP、裝置、地點）、
// audit_remote.json（另一邊送來的稽核，裡面也有登入紀錄）、localAccounts.json、users.json（密碼雜湊）、
// props.json（SESSION_SECRET）、mails.jsonl、同步基準檔、所有 *.bak-* 舊備份、符號連結。
// 完整還原用每日的 tar 備份，不靠這個資料夾。
//
// 行為：
//   - 只比對 md5：遠端同名且 md5 相同就跳過，不同就覆寫內容，沒有就新增；上傳後核對回傳的 md5。
//   - **永不刪除遠端任何檔案**（本機刪掉的檔，遠端那份留著）。
//   - 遠端同名多份、或同名的不是一般檔（Google 文件、捷徑、資料夾）：不猜，該檔跳過並回報（exit 2）。
//   - 授權失效、資料夾被取消共用／在垃圾桶／不是資料夾／不能新增 → exit 3，訊息寫明原因。
//   - 限流與 5xx 會退避重試；個別檔案失敗不中斷其他檔，最後 exit 1。
//   - 同一個 DATA_DIR 同時只跑一支（鎖檔 .drive-mirror.lock）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

export const STORE_FILES = new Set([
  'audit_log.json', 'audit_views.json', 'classes.json', 'colleges.json', 'config.json', 'departments.json',
  'records.json', 'rosterNotifyQueue.json', 'semesters.json', 'tutorHistory.json', 'tutorSystems.json',
]);
const RECORDS_RE = /^records_[A-Za-z0-9_-]+\.json$/;
const SCOPE = 'https://www.googleapis.com/auth/drive';
const REDIRECT = 'http://localhost';
const SIMPLE_MAX = 5 * 1024 * 1024; // multipart／media 上傳上限；超過走 resumable
const TIMEOUT_MS = 120000;

export const DEFAULT_API = {
  token: 'https://oauth2.googleapis.com/token',
  files: 'https://www.googleapis.com/drive/v3/files',
  upload: 'https://www.googleapis.com/upload/drive/v3/files',
};

export class MirrorError extends Error {
  constructor(msg, code) { super(msg); this.exitCode = code; }
}

const isPlainFile = p => { try { return fs.lstatSync(p).isFile(); } catch { return false; } };

// ── 要送哪些檔：回傳 {files:[{name, file}], skipped:[名稱]}；name 是遠端檔名 ──
export function collectFiles(dataDir) {
  const files = []; const skipped = [];
  const storeDir = path.join(dataDir, 'store');
  if (fs.existsSync(storeDir)) {
    for (const f of fs.readdirSync(storeDir).sort()) {
      if (f.includes('.bak-') || f.includes('.tmp-')) continue; // 舊備份與原子寫的暫存檔：安靜略過
      const full = path.join(storeDir, f);
      if (!(STORE_FILES.has(f) || RECORDS_RE.test(f)) || !isPlainFile(full)) { skipped.push('store/' + f); continue; }
      files.push({ name: f, file: full });
    }
  }
  const idx = path.join(dataDir, 'attachments-index.json');
  if (isPlainFile(idx)) files.push({ name: 'attachments-index.json', file: idx });
  const attDir = path.join(dataDir, 'attachments');
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const r = rel.concat(ent.name);
      if (ent.isDirectory()) walk(path.join(dir, ent.name), r);
      else if (ent.isFile()) files.push({ name: 'attachments__' + r.join('__'), file: path.join(dir, ent.name) });
      else skipped.push('attachments/' + r.join('/'));
    }
  };
  if (fs.existsSync(attDir) && fs.lstatSync(attDir).isDirectory()) walk(attDir, []);
  const seen = new Set();
  for (const f of files) {
    if (seen.has(f.name)) throw new MirrorError('本機有兩個檔對到同一個遠端名稱：' + f.name, 1);
    seen.add(f.name);
  }
  return { files, skipped };
}

export function md5(buf) { return crypto.createHash('md5').update(buf).digest('hex'); }

// ── 連線：逾時、429／5xx／限流 403 退避重試 ──
const sleep = ms => new Promise(r => setTimeout(r, ms));
export const RETRY = { tries: 4, baseMs: 1000 };
async function reasonOf(res) {
  const j = await res.clone().json().catch(() => ({}));
  const e = j.error || {};
  return { j, reason: (e.errors && e.errors[0] && e.errors[0].reason) || e.status || (typeof j.error === 'string' ? j.error : '') };
}
async function http(url, opts) {
  for (let i = 0; ; i++) {
    let res;
    try { res = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) }); }
    catch (e) { if (i + 1 >= RETRY.tries) throw new MirrorError('連線失敗：' + e.message, 1); await sleep(RETRY.baseMs * 2 ** i); continue; }
    let retry = res.status === 429 || res.status >= 500;
    if (res.status === 403) { const { reason } = await reasonOf(res); retry = /rateLimitExceeded|userRateLimitExceeded/.test(reason); }
    if (!retry || i + 1 >= RETRY.tries) return res;
    await sleep(RETRY.baseMs * 2 ** i);
  }
}

// ── OAuth ──
export async function accessToken(creds, api = DEFAULT_API) {
  if (!creds || !creds.client_id || !creds.client_secret) throw new MirrorError('憑證檔缺 client_id／client_secret', 3);
  if (!creds.refresh_token) throw new MirrorError('還沒授權：先跑 --auth', 3);
  const res = await http(api.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: creds.client_id, client_secret: creds.client_secret, refresh_token: creds.refresh_token, grant_type: 'refresh_token' }),
  });
  const j = await res.json().catch(() => ({}));
  if (res.ok && j.access_token) return j.access_token;
  if (/^(invalid_grant|invalid_client|unauthorized_client)$/.test(j.error || '')) {
    throw new MirrorError('換取存取權杖失敗（授權被撤銷或憑證錯誤，要重跑 --auth）：' + j.error, 3);
  }
  throw new MirrorError('換取存取權杖暫時失敗：' + (j.error || res.status), 1);
}

export function authUrl(creds, state) {
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: creds.client_id, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
    ...(state ? { state } : {}),
  });
}

export async function exchangeCode(creds, pasted, api = DEFAULT_API, state) {
  let code = String(pasted || '').trim();
  if (/^localhost[/:?]/i.test(code)) code = 'http://' + code;
  if (/^https?:\/\//i.test(code)) {
    const u = new URL(code);
    if (state && u.searchParams.get('state') && u.searchParams.get('state') !== state) throw new MirrorError('貼回來的網址 state 對不上，請重跑 --auth', 3);
    if (u.searchParams.get('error')) throw new MirrorError('授權被拒：' + u.searchParams.get('error'), 3);
    code = u.searchParams.get('code') || '';
  }
  if (!code) throw new MirrorError('貼回來的網址裡沒有 code', 3);
  const res = await http(api.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: creds.client_id, client_secret: creds.client_secret, code, redirect_uri: REDIRECT, grant_type: 'authorization_code' }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.refresh_token) throw new MirrorError('授權碼換權杖失敗：' + (j.error_description || j.error || res.status), 3);
  return j.refresh_token;
}

// 憑證檔：先寫暫存檔（0600）再 rename，既有的 0644 也會變成 0600
export function saveCreds(file, creds) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

// ── Drive ──
const AUTH_REASONS = /^(notFound|insufficientFilePermissions|forbidden|insufficientPermissions|authError|appNotAuthorizedToFile|domainPolicy|PERMISSION_DENIED|NOT_FOUND|UNAUTHENTICATED)$/;
async function driveJson(res, what) {
  const { j, reason } = await reasonOf(res);
  if (res.ok) return j;
  if (res.status === 403 && /storageQuotaExceeded/.test(reason)) throw new MirrorError(what + '失敗：雲端硬碟空間已滿（storageQuotaExceeded）', 1);
  if (res.status === 401 || res.status === 404 || (res.status === 403 && (AUTH_REASONS.test(reason) || !reason))) {
    throw new MirrorError(what + '被拒（' + res.status + (reason ? ' ' + reason : '') + '）：資料夾可能已取消共用，或授權帳號沒有編輯權', 3);
  }
  throw new MirrorError(what + '失敗：' + res.status + ' ' + JSON.stringify(j.error || j).slice(0, 200), 1);
}

// 先看目標本身：存在、是資料夾、不在垃圾桶、可以新增；有設 expect 就比對共用雲端硬碟 ID 或擁有者
export async function checkFolder(token, folderId, expect, api = DEFAULT_API) {
  const q = new URLSearchParams({ fields: 'id,name,mimeType,trashed,driveId,owners(emailAddress),capabilities(canAddChildren)', supportsAllDrives: 'true' });
  const f = await driveJson(await http(api.files + '/' + encodeURIComponent(folderId) + '?' + q, { headers: { authorization: 'Bearer ' + token } }), '讀取目標資料夾');
  if (f.mimeType !== 'application/vnd.google-apps.folder') throw new MirrorError('DRIVE_MIRROR_FOLDER_ID 指到的不是資料夾（' + f.mimeType + '）', 3);
  if (f.trashed) throw new MirrorError('目標資料夾在垃圾桶裡，先還原或換一個', 3);
  if (!f.capabilities || f.capabilities.canAddChildren === false) throw new MirrorError('授權帳號在目標資料夾沒有新增檔案的權限（可能只被設成檢視者）', 3);
  // 2026-12-19 決定：目標一定要是共用雲端硬碟（檔案歸學校）。「我的雲端硬碟」裡的資料夾，上傳的檔案
  // 會歸授權帳號所有，取消共用收不回、帳號停用檔案就消失，所以直接拒送。
  if (!f.driveId) throw new MirrorError('目標資料夾不在共用雲端硬碟裡（在某人的「我的雲端硬碟」）：上傳的檔案會歸授權帳號所有，請改用學校的共用雲端硬碟', 3);
  if (expect) {
    const owners = (f.owners || []).map(o => String(o.emailAddress || '').toLowerCase());
    if (f.driveId !== expect && !owners.includes(String(expect).toLowerCase())) {
      throw new MirrorError('目標資料夾不是預期的那一個（DRIVE_MIRROR_EXPECT=' + expect + '）', 3);
    }
  }
  return f;
}

export async function listRemote(token, folderId, api = DEFAULT_API) {
  const files = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({
      q: `'${folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' in parents and trashed = false`,
      fields: 'nextPageToken, incompleteSearch, files(id, name, mimeType, md5Checksum)', pageSize: '1000',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    if (pageToken) q.set('pageToken', pageToken);
    const j = await driveJson(await http(api.files + '?' + q, { headers: { authorization: 'Bearer ' + token } }), '讀取資料夾清單');
    if (j.incompleteSearch) throw new MirrorError('雲端硬碟回報清單不完整（incompleteSearch），這一輪不送，下一輪再試', 1);
    files.push(...(j.files || []));
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return files;
}

// 逐檔算 md5，不把全部內容留在記憶體；上傳時再讀一次
export function plan(local, remote) {
  const byName = new Map();
  for (const r of remote) { if (!byName.has(r.name)) byName.set(r.name, []); byName.get(r.name).push(r); }
  const actions = [];
  for (const l of local) {
    const sum = md5(fs.readFileSync(l.file));
    const rs = byName.get(l.name) || [];
    if (rs.length > 1) actions.push({ op: 'conflict', name: l.name, why: '遠端同名 ' + rs.length + ' 份' });
    else if (rs.length === 1 && !rs[0].md5Checksum) actions.push({ op: 'conflict', name: l.name, why: '遠端同名的不是一般檔（' + (rs[0].mimeType || '?') + '）' });
    else if (rs.length === 0) actions.push({ op: 'create', name: l.name, file: l.file, md5: sum });
    else if (rs[0].md5Checksum === sum) actions.push({ op: 'same', name: l.name });
    else actions.push({ op: 'update', name: l.name, id: rs[0].id, file: l.file, md5: sum });
  }
  return actions;
}

const mimeOf = name => /\.json$/.test(name) ? 'application/json' : 'application/octet-stream';

async function uploadOne(token, folderId, a, api) {
  const buf = fs.readFileSync(a.file);
  const sum = md5(buf); // 讀檔當下的 md5（附件可能在 plan 之後被改寫，以實際送出的內容為準）
  const auth = { authorization: 'Bearer ' + token };
  const what = (a.op === 'create' ? '新增 ' : '更新 ') + a.name;
  let res;
  if (buf.length > (api.simpleMax ?? SIMPLE_MAX)) {
    const init = a.op === 'create'
      ? await http(api.upload + '?uploadType=resumable&supportsAllDrives=true&fields=id,md5Checksum', {
        method: 'POST', headers: { ...auth, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': mimeOf(a.name) },
        body: JSON.stringify({ name: a.name, parents: [folderId] }) })
      : await http(api.upload + '/' + encodeURIComponent(a.id) + '?uploadType=resumable&supportsAllDrives=true&fields=id,md5Checksum', {
        method: 'PATCH', headers: { ...auth, 'x-upload-content-type': mimeOf(a.name) } });
    if (!init.ok) await driveJson(init, what);
    const loc = init.headers.get('location');
    if (!loc) throw new MirrorError(what + '失敗：resumable 沒有回傳上傳位址', 1);
    res = await http(loc, { method: 'PUT', headers: { 'content-type': mimeOf(a.name) }, body: buf });
  } else if (a.op === 'create') {
    const boundary = 'mirror' + crypto.randomBytes(12).toString('hex');
    const meta = JSON.stringify({ name: a.name, parents: [folderId] });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\ncontent-type: ${mimeOf(a.name)}\r\n\r\n`),
      buf, Buffer.from(`\r\n--${boundary}--`),
    ]);
    res = await http(api.upload + '?uploadType=multipart&supportsAllDrives=true&fields=id,md5Checksum', {
      method: 'POST', headers: { ...auth, 'content-type': 'multipart/related; boundary=' + boundary }, body });
  } else {
    res = await http(api.upload + '/' + encodeURIComponent(a.id) + '?uploadType=media&supportsAllDrives=true&fields=id,md5Checksum', {
      method: 'PATCH', headers: { ...auth, 'content-type': mimeOf(a.name) }, body: buf });
  }
  const j = await driveJson(res, what);
  if (j.md5Checksum && j.md5Checksum !== sum) throw new MirrorError(what + '：上傳後 md5 對不上（' + j.md5Checksum + ' ≠ ' + sum + '）', 1);
}

// 逐檔送；授權類錯誤（exit 3）立刻中止，其他記下來繼續送下一個
export async function apply(token, folderId, actions, api = DEFAULT_API, log = console.log) {
  const failed = [];
  for (const a of actions) {
    if (a.op !== 'create' && a.op !== 'update') continue;
    try { await uploadOne(token, folderId, a, api); }
    catch (e) {
      if (e.exitCode === 3) throw e;
      failed.push(a.name); log('[mirror] 失敗 ' + a.name + '：' + e.message);
    }
  }
  return failed;
}

// ── 鎖：同一個 DATA_DIR 同時只跑一支；持有者的行程已經不在就視為過期 ──
export function acquireLock(dataDir) {
  const file = path.join(dataDir, '.drive-mirror.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
      return () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file); } catch { /* 已經不在 */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8')) || 0;
      let alive = false;
      if (pid) { try { process.kill(pid, 0); alive = true; } catch (k) { alive = k.code === 'EPERM'; } }
      if (alive) throw new MirrorError('上一輪還在跑（pid ' + pid + '），這輪跳過', 4);
      fs.rmSync(file, { force: true });
    }
  }
  throw new MirrorError('拿不到鎖檔 ' + file, 1);
}

export async function run({ dataDir, folderId, expect, creds, doApply, api = DEFAULT_API, log = console.log }) {
  if (!folderId) throw new MirrorError('缺 DRIVE_MIRROR_FOLDER_ID', 3);
  const release = doApply ? acquireLock(dataDir) : () => {};
  try {
    const token = await accessToken(creds, api);
    const folder = await checkFolder(token, folderId, expect, api);
    const remote = await listRemote(token, folderId, api);
    const { files, skipped } = collectFiles(dataDir);
    for (const s of skipped) log('[mirror] 不在白名單、不送：' + s);
    const actions = plan(files, remote);
    const n = op => actions.filter(a => a.op === op).length;
    for (const a of actions) if (a.op !== 'same') log(`[mirror] ${a.op === 'conflict' ? '跳過（' + a.why + '）' : a.op === 'create' ? '新增' : '更新'} ${a.name}`);
    const failed = doApply ? await apply(token, folderId, actions, api, log) : [];
    log(`[mirror] ${doApply ? '完成' : '預演（沒寫入，加 --apply 才會送）'}：新增 ${n('create')}、更新 ${n('update')}、相同 ${n('same')}、衝突 ${n('conflict')}、失敗 ${failed.length}`);
    return { actions, failed, exitCode: failed.length ? 1 : n('conflict') ? 2 : 0 };
  } finally { release(); }
}

// ── 指令列 ──
export function parseEnv(text) {
  return Object.fromEntries(String(text).split(/\r?\n/)
    .map(l => l.trim()).filter(l => l && l[0] !== '#' && l.includes('='))
    .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^(['"])(.*)\1$/, '$2')]));
}

// 憑證檔位置：相對路徑以 server/ 為準；落在 repo 裡就必須是 .gitignore 擋得到的檔名
export function resolveCredsPath(serverDir, value) {
  const file = value ? path.resolve(serverDir, value) : path.join(serverDir, '.drive-mirror.json');
  const repoRoot = path.resolve(serverDir, '..');
  const inRepo = !path.relative(repoRoot, file).startsWith('..') && !path.isAbsolute(path.relative(repoRoot, file));
  if (inRepo && !/^\.drive-mirror[^/]*\.json$/.test(path.basename(file))) {
    throw new MirrorError('DRIVE_MIRROR_CREDS 在 repo 裡但檔名不是 .drive-mirror*.json，會被 commit 進去：' + file, 3);
  }
  return file;
}

function readCreds(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new MirrorError('讀不到憑證檔 ' + file + '（內容要有 client_id 與 client_secret；用跑服務的帳號執行，例如 sudo -u scc-tutor）', 3); }
}

async function main(argv) {
  const { loadConfig } = require('../config');
  const cfg = loadConfig();
  const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const env = parseEnv(fs.readFileSync(path.join(serverDir, '.env'), 'utf8'));
  const credsFile = resolveCredsPath(serverDir, env.DRIVE_MIRROR_CREDS);
  const creds = readCreds(credsFile);

  if (argv.includes('--auth')) {
    if (!creds.client_id || !creds.client_secret) throw new MirrorError('憑證檔 ' + credsFile + ' 要先填 client_id 與 client_secret', 3);
    const st = fs.statSync(credsFile);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new MirrorError('憑證檔不是目前這個帳號的（uid ' + st.uid + '）：用跑服務的帳號執行，例如 sudo -u scc-tutor', 3);
    }
    const state = crypto.randomBytes(16).toString('hex');
    console.log('用要授權的 Google 帳號，在任何一台裝置的瀏覽器打開：\n\n' + authUrl(creds, state) +
      '\n\n同意之後瀏覽器會跳到一個打不開的 localhost 網址，這是正常的。把網址列整串貼回來：');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const pasted = await new Promise(r => rl.question('> ', a => { rl.close(); r(a); }));
    creds.refresh_token = await exchangeCode(creds, pasted, DEFAULT_API, state);
    saveCreds(credsFile, creds);
    console.log('[mirror] 授權完成，已寫入 ' + credsFile);
    return 0;
  }
  const r = await run({ dataDir: cfg.dataDir, folderId: env.DRIVE_MIRROR_FOLDER_ID, expect: env.DRIVE_MIRROR_EXPECT, creds, doApply: argv.includes('--apply') });
  return r.exitCode;
}

const isMain = () => {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};
if (isMain()) {
  main(process.argv.slice(2)).then(c => process.exit(c), e => {
    console.error('[mirror] ' + e.message);
    process.exit(e.exitCode || 1);
  });
}
