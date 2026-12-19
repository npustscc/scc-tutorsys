// 凍結／解除凍結（maintenanceFreeze／maintenanceUnfreeze）
// 釘兩件事：①凍結會把原本的閘門設定存起來，解除時原封還原（不是套預設值）；
// ②連跑兩次凍結，不可以把「凍結中」的設定蓋掉原本的紀錄——那樣解除後會永遠只剩管理員。
const test = require('node:test');
const assert = require('node:assert');
const { load } = require('./harness');

function sandbox(settings) {
  const props = {};
  const calls = [];
  const config = { settings: Object.assign({}, settings) };
  const S = load(['maintenanceFreeze', 'maintenanceUnfreeze'], {
    ROOT_FOLDER_ID: 'root',
    FREEZE_MESSAGE_: '凍結訊息',
    FREEZE_SAVED_KEY_: 'K',
    DEFAULT_ACCESS_ALLOW_ROLES_: ['admin', 'deptAssistant'],
    requireMaintenanceOwner_: () => 'owner@x',
    readJsonSafe_: () => JSON.parse(JSON.stringify(config)),
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = v; },
      deleteProperty: k => { delete props[k]; },
    }) },
    maintenanceSetAccessPolicy: (mode, roles, msg) => {
      calls.push([mode, roles, msg]);
      config.settings.accessMode = mode;
      config.settings.accessAllowRoles = JSON.parse(roles);
      config.settings.accessMessage = msg;
      return 'ok';
    },
  });
  return { S, props, calls, config };
}

test('凍結只留管理員，解除後還原原本加過的角色與訊息', () => {
  const t = sandbox({ accessMode: 'restricted', accessAllowRoles: ['admin', 'deptHead'], accessMessage: '原訊息' });
  t.S.maintenanceFreeze();
  assert.deepStrictEqual(t.calls[0], ['restricted', '["admin"]', '凍結訊息']);
  t.S.maintenanceUnfreeze();
  assert.deepStrictEqual(t.calls[1], ['restricted', '["admin","deptHead"]', '原訊息']);
  assert.strictEqual(t.props.K, undefined);
});

test('連跑兩次凍結，解除時仍還原第一次之前的設定', () => {
  const t = sandbox({});
  t.S.maintenanceFreeze();
  t.S.maintenanceFreeze();
  t.S.maintenanceUnfreeze();
  assert.deepStrictEqual(t.calls[2], ['restricted', '["admin","deptAssistant"]', '']);
});

test('沒凍結過就解除：拒絕，不亂猜', () => {
  const t = sandbox({});
  assert.throws(() => t.S.maintenanceUnfreeze(), /沒有凍結前的紀錄/);
});
