// test/mirror-to-drive.test.js — 快速版 → 雲端硬碟資料夾的單向複製。用假的 OAuth／Drive 伺服器跑完整流程。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const load = () => import('../server/scripts/mirror-to-drive.mjs');
const md5 = b => crypto.createHash('md5').update(b).digest('hex');
const FOLDER = 'application/vnd.google-apps.folder';

function mkData(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), body);
  }
  return d;
}

// 假 Drive：記住每個檔（id → {name, parent, buf, mimeType}），記下每個寫入請求與查詢參數。
// opts.fail(req, u) 可回傳 [status, json] 注入錯誤。
function fakeDrive(opts = {}) {
  const { folderId = 'F1', folderMeta = {}, token = () => [200, { access_token: 'AT' }], pageSize = 1000, incomplete = false, fail } = opts;
  const files = new Map(); let seq = 0; const writes = []; const seen = []; const sessions = new Map();
  const srv = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      const body = Buffer.concat(chunks); const u = new URL(req.url, 'http://x');
      const send = (code, j, h = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(j)); };
      seen.push(req.method + ' ' + u.pathname + u.search);
      if (u.pathname === '/token') { const [c, j] = token(); return send(c, j); }
      if (fail) { const f = fail(req, u, body); if (f) return send(f[0], f[1]); }
      if (u.pathname.startsWith('/session/') && req.method === 'PUT') {
        const s = sessions.get(u.pathname); const id = s.id || 'id' + (++seq);
        if (s.id) files.get(id).buf = body; else files.set(id, { name: s.name, parent: s.parent, buf: body });
        writes.push((s.id ? 'update ' : 'create ') + files.get(id).name + ' (resumable)');
        return send(200, { id, md5Checksum: md5(body) });
      }
      if (req.headers.authorization !== 'Bearer AT') return send(401, {});
      if (req.method === 'DELETE') { writes.push('DELETE'); return send(204, {}); }
      if (u.pathname === '/files/' + folderId && req.method === 'GET') {
        assert.strictEqual(u.searchParams.get('supportsAllDrives'), 'true');
        return send(200, { id: folderId, mimeType: FOLDER, trashed: false, driveId: 'D1', capabilities: { canAddChildren: true }, ...folderMeta });
      }
      if (u.pathname === '/files' && req.method === 'GET') {
        assert.match(u.searchParams.get('q'), new RegExp(`'${folderId}' in parents`));
        const all = [...files].filter(([, f]) => f.parent === folderId)
          .map(([id, f]) => ({ id, name: f.name, mimeType: f.mimeType || 'application/json', ...(f.mimeType && f.mimeType.startsWith('application/vnd.google-apps') ? {} : { md5Checksum: md5(f.buf) }) }));
        const start = Number(u.searchParams.get('pageToken') || 0);
        const page = all.slice(start, start + pageSize);
        return send(200, { files: page, incompleteSearch: incomplete, ...(start + pageSize < all.length ? { nextPageToken: String(start + pageSize) } : {}) });
      }
      if (u.pathname === '/upload' && req.method === 'POST' && u.searchParams.get('uploadType') === 'resumable') {
        const meta = JSON.parse(body.toString()); const loc = '/session/' + (++seq);
        sessions.set(loc, { name: meta.name, parent: meta.parents[0] });
        return send(200, {}, { location: 'http://127.0.0.1:' + srv.address().port + loc });
      }
      if (u.pathname === '/upload' && req.method === 'POST') {
        assert.strictEqual(u.searchParams.get('uploadType'), 'multipart');
        assert.strictEqual(u.searchParams.get('supportsAllDrives'), 'true');
        const b = req.headers['content-type'].split('boundary=')[1];
        const sep = Buffer.from('--' + b);
        // 依邊界切位元組，不轉字串（內容含 \r\n-- 或二進位都要原樣）
        const i1 = body.indexOf(sep), i2 = body.indexOf(sep, i1 + 1), end = body.lastIndexOf(Buffer.from('\r\n--' + b + '--'));
        assert.ok(i1 === 0 && i2 > 0 && end > i2 && end + sep.length + 4 === body.length, 'multipart 結尾要是 --boundary--');
        const p1 = body.subarray(i1 + sep.length, i2); const p2 = body.subarray(i2 + sep.length, end);
        const meta = JSON.parse(p1.subarray(p1.indexOf('\r\n\r\n') + 4).toString().trim());
        const head2 = p2.subarray(0, p2.indexOf('\r\n\r\n')).toString();
        const content = p2.subarray(p2.indexOf('\r\n\r\n') + 4);
        assert.match(head2, /content-type: application\/(json|octet-stream)/);
        const id = 'id' + (++seq); files.set(id, { name: meta.name, parent: meta.parents[0], buf: content });
        writes.push('create ' + meta.name); return send(200, { id, md5Checksum: md5(content) });
      }
      const m = u.pathname.match(/^\/upload\/(.+)$/);
      if (m && req.method === 'PATCH' && u.searchParams.get('uploadType') === 'resumable') {
        const loc = '/session/' + (++seq); sessions.set(loc, { id: m[1] });
        return send(200, {}, { location: 'http://127.0.0.1:' + srv.address().port + loc });
      }
      if (m && req.method === 'PATCH') {
        assert.strictEqual(u.searchParams.get('uploadType'), 'media');
        files.get(m[1]).buf = body; writes.push('update ' + files.get(m[1]).name); return send(200, { id: m[1], md5Checksum: md5(body) });
      }
      send(500, { error: 'unexpected ' + req.method + ' ' + u.pathname });
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => {
    const base = 'http://127.0.0.1:' + srv.address().port;
    r({ srv, files, writes, seen, api: { token: base + '/token', files: base + '/files', upload: base + '/upload' } });
  }));
}
const creds = { client_id: 'c', client_secret: 's', refresh_token: 'r' };
const quiet = () => {};
async function withDrive(opts, fn) { const fd = await fakeDrive(opts); try { await fn(fd); } finally { fd.srv.close(); } }
async function fastRetry(fn) {
  const m = await load(); const old = { ...m.RETRY }; m.RETRY.baseMs = 1;
  try { await fn(); } finally { Object.assign(m.RETRY, old); }
}

test('白名單：只送資料檔與巢狀附件；登入紀錄、帳號、機密、舊備份、符號連結、白名單外一律不送', async () => {
  const { collectFiles } = await load();
  const d = mkData({
    'store/classes.json': '[]', 'store/config.json': '{}', 'store/records_114-1.json': '{}', 'store/records_x\'y.json': '{}',
    'store/sessions.json': '{}', 'store/sessions.old.json': '{}', 'store/localAccounts.json': '{}',
    'store/audit_remote.json': '{"sessions":[{"ip":"1.2.3.4"}]}', 'store/x.json.tmp-123': '',
    'store/classes.json.bak-sync-2026-08-18T07-23-15-578Z': '[]', 'store/notes.txt': 'x',
    'users.json': '{}', 'props.json': '{"SESSION_SECRET":"x"}', 'mails.jsonl': '', 'sync-baseline.json': '{}',
    'attachments-index.json': '{}', 'attachments/114-1/C01/u1.bin': 'bin', 'attachments/114-1/C02/u2.bin': 'bin2',
  });
  fs.symlinkSync(path.join(d, 'props.json'), path.join(d, 'store/tutorSystems.json'));
  const { files, skipped } = collectFiles(d);
  assert.deepStrictEqual(files.map(f => f.name), ['classes.json', 'config.json', 'records_114-1.json', 'attachments-index.json',
    'attachments__114-1__C01__u1.bin', 'attachments__114-1__C02__u2.bin']);
  for (const s of ['store/sessions.json', 'store/sessions.old.json', 'store/audit_remote.json', 'store/localAccounts.json', 'store/tutorSystems.json', 'store/notes.txt']) {
    assert.ok(skipped.includes(s), s + ' 要列在不送的清單');
  }
});

test('第一次全部新增（含附件）；再跑一次沒變就不寫；改了一個檔只更新那一個；永不刪除', async () => {
  const { run } = await load();
  await withDrive({}, async fd => {
    const d = mkData({ 'store/classes.json': '[{"name":"甲班"}]', 'store/config.json': '{}', 'attachments/114-1/C01/u1.bin': Buffer.from([0, 255, 13, 10, 45, 45, 1]) });
    let r = await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
    assert.strictEqual(r.exitCode, 0);
    assert.deepStrictEqual(fd.writes, ['create classes.json', 'create config.json', 'create attachments__114-1__C01__u1.bin']);
    assert.strictEqual([...fd.files.values()].find(f => f.name === 'classes.json').buf.toString(), '[{"name":"甲班"}]');
    assert.deepStrictEqual([...[...fd.files.values()].find(f => f.name.endsWith('u1.bin')).buf], [0, 255, 13, 10, 45, 45, 1], '二進位與 \\r\\n-- 要原樣送到');

    fd.writes.length = 0;
    await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
    assert.deepStrictEqual(fd.writes, []);

    fs.writeFileSync(path.join(d, 'store/classes.json'), '[{"name":"乙班"}]');
    fs.rmSync(path.join(d, 'store/config.json'));
    await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
    assert.deepStrictEqual(fd.writes, ['update classes.json']);
    assert.strictEqual([...fd.files.values()].find(f => f.name === 'classes.json').buf.toString(), '[{"name":"乙班"}]');
    assert.ok([...fd.files.values()].some(f => f.name === 'config.json'), '本機刪掉的檔，遠端那份要留著');
    assert.ok(!fd.seen.some(s => s.startsWith('DELETE')), '不可以有任何 DELETE');
  });
});

test('大檔走 resumable（新增與更新都是）', async () => {
  const { run } = await load();
  await withDrive({}, async fd => {
    const api = { ...fd.api, simpleMax: 4 };
    const d = mkData({ 'store/classes.json': '[1,2,3]' });
    await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api, log: quiet });
    fs.writeFileSync(path.join(d, 'store/classes.json'), '[4,5,6]');
    await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api, log: quiet });
    assert.deepStrictEqual(fd.writes, ['create classes.json (resumable)', 'update classes.json (resumable)']);
    assert.strictEqual([...fd.files.values()][0].buf.toString(), '[4,5,6]');
  });
});

test('遠端清單分頁要讀完；incompleteSearch 就整輪不送', async () => {
  const { run } = await load();
  await withDrive({ pageSize: 1 }, async fd => {
    for (const n of ['a.json', 'classes.json', 'config.json']) fd.files.set('x' + n, { name: n, parent: 'F1', buf: Buffer.from('[]') });
    const d = mkData({ 'store/classes.json': '[]', 'store/config.json': '[]' });
    const r = await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
    assert.deepStrictEqual(r.actions.map(a => a.op), ['same', 'same']);
    assert.deepStrictEqual(fd.writes, []);
  });
  await withDrive({ incomplete: true }, async fd => {
    const d = mkData({ 'store/classes.json': '[]' });
    await assert.rejects(run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet }), e => e.exitCode === 1 && /incompleteSearch/.test(e.message));
    assert.deepStrictEqual(fd.writes, []);
  });
});

test('預演不寫入任何東西，也不留鎖檔', async () => {
  const { run } = await load();
  await withDrive({}, async fd => {
    const d = mkData({ 'store/classes.json': '[]' });
    const r = await run({ dataDir: d, folderId: 'F1', creds, doApply: false, api: fd.api, log: quiet });
    assert.strictEqual(r.actions[0].op, 'create');
    assert.deepStrictEqual(fd.writes, []);
    assert.ok(!fs.existsSync(path.join(d, '.drive-mirror.lock')));
  });
});

test('遠端同名兩份、或同名的是 Google 文件：不猜，跳過該檔並 exit 2', async () => {
  const { run } = await load();
  await withDrive({}, async fd => {
    fd.files.set('x1', { name: 'classes.json', parent: 'F1', buf: Buffer.from('a') });
    fd.files.set('x2', { name: 'classes.json', parent: 'F1', buf: Buffer.from('b') });
    fd.files.set('x3', { name: 'config.json', parent: 'F1', buf: Buffer.from(''), mimeType: 'application/vnd.google-apps.document' });
    const d = mkData({ 'store/classes.json': '[]', 'store/config.json': '{}' });
    const r = await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
    assert.strictEqual(r.exitCode, 2);
    assert.deepStrictEqual(r.actions.map(a => a.op), ['conflict', 'conflict']);
    assert.deepStrictEqual(fd.writes, []);
  });
});

test('目標資料夾在垃圾桶、不是資料夾、不能新增、不在共用雲端硬碟、不是預期的那個：exit 3，一個檔都不送', async () => {
  const { run } = await load();
  const d = mkData({ 'store/classes.json': '[]' });
  const cases = [
    [{ trashed: true }, /垃圾桶/], [{ mimeType: 'application/json' }, /不是資料夾/],
    [{ capabilities: { canAddChildren: false } }, /新增/],
  ];
  for (const [folderMeta, re] of cases) {
    await withDrive({ folderMeta }, async fd => {
      await assert.rejects(run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet }), e => e.exitCode === 3 && re.test(e.message));
      assert.deepStrictEqual(fd.writes, []);
    });
  }
  await withDrive({ folderMeta: { owners: [{ emailAddress: 'a@school.tw' }] } }, async fd => {
    await assert.rejects(run({ dataDir: d, folderId: 'F1', expect: 'D9', creds, doApply: true, api: fd.api, log: quiet }), e => e.exitCode === 3 && /預期/.test(e.message));
    await run({ dataDir: d, folderId: 'F1', expect: 'D1', creds, doApply: false, api: fd.api, log: quiet });
    await run({ dataDir: d, folderId: 'F1', expect: 'A@school.tw', creds, doApply: false, api: fd.api, log: quiet });
  });
  await withDrive({ folderMeta: { driveId: undefined } }, async fd => {
    await assert.rejects(run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet }), e => e.exitCode === 3 && /共用雲端硬碟/.test(e.message));
    assert.deepStrictEqual(fd.writes, [], '不在共用雲端硬碟就一個檔都不送');
  });
});

test('授權被撤銷、資料夾被取消共用：exit 3；權杖伺服器 5xx、限流：可重試的 exit 1 或重試成功', async () => {
  const { run } = await load();
  const d = mkData({ 'store/classes.json': '[]' });
  const go = fd => run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
  await fastRetry(async () => {
    await withDrive({ token: () => [400, { error: 'invalid_grant' }] }, async fd => {
      await assert.rejects(go(fd), e => e.exitCode === 3 && /撤銷/.test(e.message));
    });
    await withDrive({ token: () => [503, { error: 'backendError' }] }, async fd => {
      await assert.rejects(go(fd), e => e.exitCode === 1 && /暫時/.test(e.message));
    });
    await withDrive({ fail: (req, u) => u.pathname === '/files/F1' && [404, { error: { errors: [{ reason: 'notFound' }] } }] }, async fd => {
      await assert.rejects(go(fd), e => e.exitCode === 3 && /取消共用/.test(e.message));
    });
    await withDrive({ fail: (req, u) => u.pathname === '/files/F1' && [403, { error: { errors: [{ reason: 'insufficientFilePermissions' }] } }] }, async fd => {
      await assert.rejects(go(fd), e => e.exitCode === 3);
    });
    let n = 0;
    await withDrive({ fail: (req, u) => u.pathname === '/files' && n++ < 2 && [403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }] }, async fd => {
      const r = await go(fd);
      assert.strictEqual(r.exitCode, 0, '限流要退避重試，不是當成取消共用');
      assert.deepStrictEqual(fd.writes, ['create classes.json']);
    });
    await withDrive({ fail: (req, u) => req.method === 'POST' && u.pathname === '/upload' && [403, { error: { errors: [{ reason: 'storageQuotaExceeded' }] } }] }, async fd => {
      const logs = []; const r = await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: m => logs.push(m) });
      assert.strictEqual(r.exitCode, 1); assert.ok(logs.some(l => /空間已滿/.test(l)));
    });
  });
  await assert.rejects(run({ dataDir: d, folderId: 'F1', creds: { client_id: 'c', client_secret: 's' }, doApply: false, api: {}, log: quiet }), e => e.exitCode === 3 && /--auth/.test(e.message));
});

test('中途一個檔失敗：其他照送，最後 exit 1 並列出失敗的檔', async () => {
  const { run } = await load();
  await fastRetry(async () => {
    await withDrive({ fail: (req, u, body) => req.method === 'POST' && body.includes('"config.json"') && [500, { error: 'boom' }] }, async fd => {
      const d = mkData({ 'store/classes.json': '[]', 'store/config.json': '{}', 'store/semesters.json': '[]' });
      const r = await run({ dataDir: d, folderId: 'F1', creds, doApply: true, api: fd.api, log: quiet });
      assert.strictEqual(r.exitCode, 1);
      assert.deepStrictEqual(r.failed, ['config.json']);
      assert.deepStrictEqual(fd.writes, ['create classes.json', 'create semesters.json']);
      assert.ok(!fs.existsSync(path.join(d, '.drive-mirror.lock')), '結束要放掉鎖');
    });
  });
});

test('同一個 DATA_DIR 同時只跑一支；持有者已經不在的鎖視為過期', async () => {
  const { acquireLock } = await load();
  const d = mkData({});
  const release = acquireLock(d);
  assert.throws(() => acquireLock(d), e => e.exitCode === 4);
  release();
  fs.writeFileSync(path.join(d, '.drive-mirror.lock'), '999999999');
  const r2 = acquireLock(d); r2();
  assert.ok(!fs.existsSync(path.join(d, '.drive-mirror.lock')));
});

test('授權：整串 localhost 網址、沒有 http 的 localhost/?code=、只貼 code 都能換到；state 對不上拒絕', async () => {
  const { exchangeCode, authUrl } = await load();
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { got.push(new URLSearchParams(b).get('code')); res.end(JSON.stringify({ refresh_token: 'RT' })); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const api = { token: 'http://127.0.0.1:' + srv.address().port + '/token' };
    assert.strictEqual(await exchangeCode(creds, 'http://localhost/?state=S&code=4%2FABC&scope=x', api, 'S'), 'RT');
    assert.strictEqual(await exchangeCode(creds, 'localhost/?code=4%2FDEF&scope=x', api), 'RT');
    assert.strictEqual(await exchangeCode(creds, '4/XYZ', api), 'RT');
    assert.deepStrictEqual(got, ['4/ABC', '4/DEF', '4/XYZ']);
    await assert.rejects(exchangeCode(creds, 'http://localhost/?state=EVIL&code=1', api, 'S'), e => e.exitCode === 3 && /state/.test(e.message));
    const u = new URL(authUrl(creds, 'S'));
    assert.strictEqual(u.searchParams.get('access_type'), 'offline');
    assert.strictEqual(u.searchParams.get('redirect_uri'), 'http://localhost');
    assert.strictEqual(u.searchParams.get('state'), 'S');
  } finally { srv.close(); }
});

test('憑證檔：寫入後一律 0600（既有 0644 也收緊）、保留 client_id／secret；放在 repo 裡必須是 gitignore 擋得到的檔名', async () => {
  const { saveCreds, resolveCredsPath, parseEnv } = await load();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-creds-'));
  const f = path.join(d, '.drive-mirror.json');
  fs.writeFileSync(f, '{}', { mode: 0o644 }); fs.chmodSync(f, 0o644);
  saveCreds(f, { ...creds, refresh_token: 'NEW' });
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { client_id: 'c', client_secret: 's', refresh_token: 'NEW' });

  const serverDir = path.join(d, 'repo', 'server');
  assert.strictEqual(resolveCredsPath(serverDir, ''), path.join(serverDir, '.drive-mirror.json'));
  assert.strictEqual(resolveCredsPath(serverDir, '../.drive-mirror-prod.json'), path.join(d, 'repo', '.drive-mirror-prod.json'));
  assert.strictEqual(resolveCredsPath(serverDir, '/etc/scc/creds.json'), '/etc/scc/creds.json');
  assert.throws(() => resolveCredsPath(serverDir, 'creds.json'), e => e.exitCode === 3 && /commit/.test(e.message));
  assert.deepStrictEqual(parseEnv('# x\nDRIVE_MIRROR_FOLDER_ID="abc"\nA = b=c\n'), { DRIVE_MIRROR_FOLDER_ID: 'abc', A: 'b=c' });

  const ig = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  assert.match(ig, /^\.drive-mirror\*\.json$/m);
});
