// test/no-other-systems.test.js — repo 裡（程式、註解、文件、測試）不提到別的系統或別的客戶。
// 這個 repo 是公開的；開發脈絡另存在維護者的內部紀錄，不放這裡。
// 名單刻意編碼存放，免得這支測試自己就把那些名字寫進 repo。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const NAMES = Buffer.from('aW5mb3N5cwpzdW5saQrpoIbnq4sKcGFvcGFvCuWwj+eHiOazoQrlv4PnkIPoqqoKY2MtaW5mbwpjY2luZm8KY2MtY293b3JrCmF0ZWxpZXIKZGFsaWFvCuWkp+Wvrgrmtarlv4MKZGFzaGUtY291bmNpbG9yCg==', 'base64')
  .toString('utf8').split('\n').filter(Boolean);
const SELF = path.relative(ROOT, __filename);

test('🔒 追蹤中的檔案不提到其他系統／其他客戶', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString('utf8')
    .split('\0').filter(f => f && f !== SELF);
  const hits = [];
  for (const f of files) {
    let buf;
    try { buf = fs.readFileSync(path.join(ROOT, f)); } catch { continue; }
    const s = buf.toString('utf8').toLowerCase();
    for (const n of NAMES) if (s.includes(n.toLowerCase())) hits.push(f + '（第 ' + (NAMES.indexOf(n) + 1) + ' 個名字）');
  }
  assert.deepStrictEqual(hits, [], '這些檔提到了其他系統：\n' + hits.join('\n'));
});
