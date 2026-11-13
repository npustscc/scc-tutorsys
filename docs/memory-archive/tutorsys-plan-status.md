---
name: tutorsys-plan-status
description: "scc-tutorsys 現況與待辦 — 2026-08-17 四軌全部同步在 master `2c1fc36`（自架 dev+prod、GAS prod @11、Pages），登入閘門真的生效了；tests 398／smoke 54／e2e 127。以下較舊：2026-08-12 master `e2b12bc`（rollover 根因已修並推行：自架 dev+prod、GAS prod @10 破例 push；Pages 正式站前端仍凍結＝舊前端配新後端）；tests 369/369。前一個同步點是 `c9d2990` 兩軌全部同步（GAS dev @23／prod @9、自架 dev+prod、Pages 兩站）。2026-07 的逐步歷程已封存到 [[tutorsys-history-2026-07]]"
metadata: 
  node_type: memory
  type: project
  originSessionId: 8e135bc8-4244-436a-b02a-f311f74320ef
  modified: 2026-08-17T14:27:59.925Z
---

## 2026-08-17：四軌全部同步在 `2c1fc36`

自架 dev(8790)＋prod(8789)、GAS prod **@11**、Pages 正式站（`gas-frozen`）都是 `2c1fc36`；
兩邊的線上檔案都與本機正式版 sha256 相同。**全域登入閘門自此在公開站真的生效**
——它在此之前五天都沒生效，原因見 [[tutorsys-close-and-move-to-comanage]] 開頭那節。
當日內容：系辦助理可以改 email（換人／換信箱，新 action `adminRenameDeptAssistant`
＋兩軌各補 `op:'delete'` 收登入帳號），順手修掉「按編輯會清空系所與分機」的既有資料遺失
（表單只查 bootstrap 快照，而列表吃的是當下從後端讀的那份）。
tests **398**、smoke **54**、e2e **127 步**（dev 與正式版檔案各跑一輪）——
e2e 的那 1 個紅燈是既有的，見 [[tutorsys-e2e-flowE-known-red]]。

## 2026-08-12：GAS dev 補推 @23＋名冊平台在真環境跑通（master `eab1e2b`）

08-11 那批功能（助理分頁合併／Excel 分學院版面／altEmail／POST 降級重試）當時只推到 Pages，
**GAS 後端還停在舊版**，這天補完並在真 GAS 上把「只在真環境才會動」的東西一次跑通：

- clasp：`~/.clasprc.json` 掉了要重登（無痕視窗）→ push（`-f`，因為 appsscript.json 新增
  `spreadsheets`＋`script.scriptapp` 兩個 scope）→ deploy 到 **@23**。
  **記憶裡的 @18 是舊的，實際線上是 @22→@23；deploymentId 就是 dev/index.html 裡的
  APPS_SCRIPT_URL 那一串**（`clasp deployments` 另一筆 @HEAD 不要動）。
- `maintenanceSetupRosterSheet()`：sheet 早就建過（`建立:false` 沿用同一份），
  **397 列／5 個分頁**（8 個學院照 `SHEET_TAB_MAP` 併成統計表的 5 頁：人文暨社會科學院＋
  人文社科院→人文學院；獸醫＋國際＋達人→獸醫國際達人），`版面問題:"無"`。共用已人工設定。
- `maintenanceInstallRosterTriggers()`：hourlyRosterSheetSync（每小時）＋
  flushRosterNotifications（每 10 分）各一，已確認沒裝重複。
- **37 位系主任已匯入 GAS dev**（後台系所頁的「批次匯入主任導師」貼 JSON）。
  匯入前先用自架 dev 的 departments.json 對過 deptId 全數命中（有一筆對不上就整批拒絕）。
  **`adminBulkUpsertDeptHeads` 不會觸發 Sheet 同步**（只有助理存檔那條路徑會），要立刻看到
  就再跑一次 `maintenanceSetupRosterSheet()`。資料檔仍未進 repo。
  待確認：2 筆 gmail 網域（木設系／農企系）、1 筆無分機（食品系）、系所清單有個 `養殖系_2` 沒人對應。
- 使用者實機驗過：存檔即同步 Sheet（分機進去、**手機沒外洩**）、Excel 三份（全部/單一學院，
  含手機）、名冊異動通知信真的收到。

**新功能：系辦助理頁欄寬可拖曳（`25cbaa2`）** —— 按鈕列移到表格上方（`.admin-toolbar`），
`_makeTableResizable`/`_resetTableColWidths` 移植自 infosys（連同「切 fixed 前先寫死自然寬度」
那個坑），**偏好存 localStorage 不存後端**（欄寬是個人偏好，不值得為它開一條寫 config.json
的通道，也避開 infosys 2026-07-09 整檔覆寫事故）。這就是總表裡「班級 tab 欄寬可拖曳」那條
TODO 的共用底座，其他表要加只要補 colgroup／data-col 再呼叫一次。

**教訓（`eab1e2b`）：commit 訊息寫「tests 綠」不等於這個功能有覆蓋。**
altEmail／noPrimaryMail 上線時 test/ 與 verify/ 對它零覆蓋，而它的失效是安靜的
（設錯只會讓人再也收不到通知，畫面上看不出來）。補了 `test/mail-prefs.test.js`（14 條）
＋ e2e flow J 3 步。**驗收前先 grep 這個功能的關鍵函式名，沒命中就是沒測。**

## ✅ rollover 的部分套用已於 2026-08-12 復原（原文保留在下，因為根因還沒修）

**災情在 GAS 正式版**，不是當初推測的 GAS 測試版。當時「08-11 09:17 唯讀預演 376 班全部
無變動」所以排除了它——**那個檢查沒有錯，是檢查做完不到一小時才被按下去的**。
證據鏈：自架 prod 每小時的 importer 備份顯示 08-11 01:45Z 那份還乾淨（376 班、畢業註記 0），
下一份起就是 99 停用 + 5 改名；自架 prod 的 audit log 自 7/15 沒動過（不是在自架按的）；
importer 回報「376 無變動」＝ GAS 正式版那邊也是這 99 筆。
**教訓：排除一個環境時要記下「檢查的時刻」，因為那個結論只對那一刻有效。**

修法：`scripts/undo-rollover.mjs` 只能對本機檔案動手，而權威資料在 Drive，且**本機鏡像不是
Drive 的忠實副本**——importer 的投影不含 `nameHistory`，整份覆蓋回去會順手刪掉它。
所以在 Code.gs 加了 `maintenanceUndoRollover`（預覽）／`maintenanceUndoRolloverApply`（套用），
邏輯與那支腳本逐條相同，先備份 `classes.json.bak-undorollover-<時間戳>`、進 withLock_、寫稽核。
`c9d2990` 已推兩軌。**已於 2026-08-12 11:35 在 GAS 正式版執行完畢**：99 + 5 全數復原，
手動觸發 importer 後自架 prod「更新 104」，與災前基準比對 **376 班差異 0 筆**。

**根因已於 2026-08-12 修好並推行**（dev `5458120` → 正式版 `e2b12bc`）：改成席位式＋全有全無，
外加對抗性覆核抓到的另外三道守門——設計、實測數字與「每道守門擋掉什麼」見
[[tutorsys-rollover-seat-model]]。使用者在自架 dev 實機驗過後裁決「推正式版＋GAS 後端破例 push」：
最終 HEAD **`c593c34`**：自架 dev＋prod 都是它；GAS **prod @10**、GAS **dev @24**
（探測分別回 (PROD)／(DEV)）；Pages 的 `gas-frozen` 也快轉到它，線上 index.html 與本機
正式版檔案 **sha256 相同**（`b294d8cc…`）。`c593c34` 只改前端（`Code.gs` 與 `e2b12bc`
逐位元相同）→ **這種情況不必 clasp push**，先用 `git diff <上次推的 commit>..HEAD -- Code.gs`
確認再決定，省掉不必要的正式環境部署。

**這一輪學到的坑（已寫進 CLAUDE.md，commit `5aefbc5`）：推行正式版時 GAS 軌的兩半必須一起跟上**
——後端 clasp push＋create-version＋redeploy，前端 `git push origin <commit>:gas-frozen`（快轉）。
我第一次只推了後端就收工，因為 CLAUDE.md 當時還寫著「Pages 釘在 `c8bbb43`、master 的後續
commit 不會影響 Pages」，而實際上那個釘子每次推行都會往前移（實查是 `c9d2990`）。
**兩個方向的錯配都危險**：舊前端＋新後端只是畫面壞（fail-closed）；**新前端＋舊後端會真的寫壞資料**
——新前端送舊 plan 的 `graduate` 動作而舊後端照收，正是 08-11 的災情形狀。
clasp 要用 `npx -y @google/clasp@latest`（v3）；2.x 讀不懂 v3 格式的 `~/.clasprc.json`。

<details>原始交接紀錄（2026-08-11）</summary>

使用者 2026-08-11 在某個環境按了 **114-2 → 115-1 升級**，回報「失敗 200 列」。
**但那批不是全部失敗 —— 同一批有 104 列已經寫進去了。**
`adminRolloverApply` 的失敗列只收進 `errors`、**不中斷整批**，所以撞名失敗的 advance
全滅、`graduate` 全成功。實際落地的是：

- **99 個班被標成畢業＋停用**（`active:false` + `graduatedSemester:"114-2"`）——
  每個系的最高年級：碩二×33、四技四A×15、四技四×15、四技四B×12、碩專二×9、四技進四×5…
- **5 個班真的被改名**（那幾個系剛好年級不齊、目標名沒人佔，所以**安靜地成功**）：
  動畜系 產專一→產專二、木設系 四技三B→四技四B、生機系 技優一→技優二、
  時尚系 四技二B→四技三B、智慧機電學程 四技二→四技三

**修復工具已經寫好也測過了**：`scripts/undo-rollover.mjs`（commit `e888bff`）。
預設預演，`--apply` 才寫（會先備份）：

```bash
node scripts/undo-rollover.mjs <classes.json 路徑> --from 114-2          # 先看
node scripts/undo-rollover.mjs <classes.json 路徑> --from 114-2 --apply  # 再寫
```

往返測試（用 `test/harness` 抽出真的 `computeRolloverPlan_`/`validateRolloverRow_`
重演一次寫入再復原）對 378 筆資料**還原後與原檔逐位元一致**；對乾淨資料跑會說
「不需要復原」。`graduatedSemester` 是**設回 `null` 不是 delete**（顯式 null 才是這份
資料的正規形狀，delete 會讓 `import-from-gas` 的 ROSTER_FIELDS 每次都判定有更新）。

**還缺的唯一資訊：使用者是在哪一套按的。** 已排除的：
GAS 正式版（2026-08-11 09:17 唯讀預演 376 班全部無變動，比對欄位含 `active`/`graduatedSemester`）、
自架 prod、自架 dev（都 0 筆畢業註記、audit_log 無 rollover 紀錄；而且自架 dev 每小時會被
`import-from-gas` 覆蓋回去）。**最可能是 GAS 測試版**（另一個 Drive 資料夾，comanage 上看不到）。
→ 先問使用者網址，或直接對 GAS 測試版那份 `classes.json` 跑預演比對 104 筆是否吻合。

**根因不只是這次的資料**：資料是**席位式**的（每個系四技一/二/三/四同時存在），
而 rollover 是照 **cohort 式**寫的（把班改名往上推）→ 只要目標年級存在就必然撞名，
**換順序也救不了**（撞名檢查含停用班與墓碑，`graduate` 又不改名）。
使用者 2026-08-11 已確認「導師跟著同一批學生走四年」，所以正解是**改成席位式：不改名，
改搬導師**（N 年級的 tutors ← N−1 年級，從最高年級往下做；最高年級釋出、一年級留空等指派；
`displayName` 要重算因為它 fuse 了導師名；不再需要 `graduate` 那條路，也不再需要 `nameHistory`）。
**另外有一個獨立的 bug 要一起修：`adminRolloverApply` 應該是全有全無** ——
先驗完所有列，任一列失敗就整批中止、什麼都不寫。這條比改模型更優先。
這兩項都命中 Fable 的關卡（資料寫入＋第一次對正式資料跑的批次操作），派它覆核。

</details>

**自架部署（2026-07-16）：** tutorsys 已部署 scc-server 兩實例（prod:8789/dev:8790，`ab8d424` 新增 server/），與 GAS 軌平行運行——細節與維運見 [[tutorsys-onprem-deploy]]。使用者已在 Ubuntu 瀏覽器實測兩實例皆可登入。

**TODO（2026-07-16 使用者指示，不急）：班級 tab 欄寬可拖曳調整。** 做之前先看 infosys 的既成方案與教訓：共用 helper `_makeTableResizable`/`_resetTableColWidths`（infosys `dev/index.html` ~L16801，`.col-resize-handle`，每表一個 prefKey 如 `cnColWidths`）。infosys 踩過的坑：①切到 `table-layout:fixed` 前必須先把各欄自然寬度寫成明確 width，否則 fixed 會重新均分（helper 內有註解）②最小欄寬 30px＋整表最小寬邊界限制 ③欄寬偏好存後端要用「只送變動欄位、鎖內合併」的 self-patch（不可整檔覆寫 config——2026-07-09 互相覆蓋事故系列）④巢狀明細列表要收束到外層欄寬（infosys v47 緊急修復）⑤附「重設欄寬」按鈕。tutorsys 目前沒有使用者偏好持久化機制，屆時要決定存 localStorage 或仿 infosys 存後端。

**補記：2026-07-17 之後的 3 個 commit（2026-08-07 在 comanage 從 git log 回填，此前本記憶只寫到 07-16）：**
- `a7f6322`（07-18，dev）+ `a14d5b7`（07-18，推正式）**班級 displayName 收斂為全校 canonical 系所簡稱**（教務處對齊）：新增 `normalizeClassDisplayName_`（＋`classDisplayNameDeptOverride_`／`isProtectedClassForDisplayNameNormalization_`），匯入每一列自動套用；7 個系所簡稱覆寫（動疫科技／EMBA／智慧機電／財金／科農／材料／客家）、碩士班（非碩專）補班別字母 A；family 與技優／產訓／產專／海青班維持不動。`scripts/migrate-display-name-canonical.mjs` 對既有 scc-tutor-dev 資料做一次性遷移（預設 dry-run，`--apply` 才寫入，會停/起服務避免並發寫入），dev 已執行完成：86 筆變動、0 筆需人工複核、idempotent 已驗。a14d5b7 同時把 `c56ec95`（班級管理學院分頁）一併推正式。
- `635ee2e`（07-27）**security(server)：監聽位址不再用 `0.0.0.0`**。實機兩實例 `.env` 原本都設 `BIND=0.0.0.0`，而 scc-server 同一張網卡除區網位址還帶對外位址 → 服務實際上也在對外介面監聽，防線只剩主機防火牆一層。改為填具體區網位址；`.env.example` 的誤導性註解（原本建議「要讓區網連就改 0.0.0.0」，正是錯誤設定來源）一併改掉；`deploy-onprem.mjs` 的 healthz 不再寫死 `127.0.0.1`，改讀該實例 `.env` 的 `BIND`——寫死 loopback 會在 BIND 改成區網位址後健檢不到而誤判失敗，跟隨 BIND 則設定被改錯時直接健檢失敗，不會帶著錯設定回報成功。

以上三個 commit 之後 master 停在 `635ee2e`，工作樹乾淨。2026-08-07 在 comanage 實測：`node --test test/*.test.js` **259/259 綠**、`node scripts/check-env-constants.mjs` 綠。

**2026-08-08（comanage，what now 全綠自動推行）：** master → `247fbe4`。當日全檢綠燈：tests **264/264**、
check-env-constants 綠、`promote.mjs --check` 綠、e2e harness **44 步 0 失敗、console error 0**
（harness 首次在 Linux 跑通，見下）。據此依 CLAUDE.md what-now 規則自動執行推行：
`promote.mjs --apply`（13 條規則全命中）把 07-08 三個家族班 commit（`ba90a77`/`65eb488`/`7ce2d99`）
推上正式版檔案，push 後 `deploy-onprem.mjs prod` 與 `dev` 皆部署到 `247fbe4`、healthz OK。
同 commit 讓 `verify/` harness 脫離原始開發機的寫死路徑：`VERIFY_XLSX`（xlsx 檔）＋
`VERIFY_API_PORT`/`VERIFY_STATIC_PORT`（8788/8787 被本機其他服務佔用時）三個環境變數覆寫，
預設值不變；comanage 跑法＝scratchpad `npm i playwright` ＋
`npm i https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`（harness 用 node_modules/xlsx 餵 CDN 攔截），
xlsx fixture 在 `~/gdrive-link/00Claude_Working_Directory/forsystems/`。

**⚠️ 這份總表以外還有一條主線：「導師資料填報平台」（系辦助理登入填導師手機），
2026-08-07 已定案 6 項決策與分期——見 [[tutorsys-roster-platform]]。** 這兩天做的家族班修正
其實是那條主線的 Phase 0a/0b，不是孤立的 bug 修。

**2026-08-09（comanage）：** master → `a91f517`，兩實例都在這個 HEAD。
- 使用者在 dev 完成家族班補匯：**dev 309→378 班、家族班 8→69**（森林12/動畜10/資管10/植醫9/
  動疫所7/技職所7/野保所7/師培6/材料1），無光禿禿「家族」、無班名違反白名單。
- 使用者回報兩件：①班名 `3A、4A共同指導` 被擋、問為什麼有格式限制（答案與正解繞法見
  [[tutorsys-class-name-whitelist]]）②不合法列的紅色太淡 → `74e58e3` 修（整列 `#ffdede`
  紅底＋左 4px 紅槓＋班名欄紅框粗體、依資料判定故打字即時套用/解除且切分頁不掉、
  提示欄補人話、失敗清單改 `.import-error-box` 紅框區塊），使用者看截圖點頭後
  `a91f517` 推正式版。e2e 加 3 步斷言，**47 步 0 失敗**、tests 264/264。

**重要發現（2026-08-08）：自架正式版 8789 的資料是空的**——`~/scc-tutor-prod/server/data/store/`
只有 Jul 16 開機時的 `config/audit_log/tutorSystems/sessions`，**沒有 classes/departments/colleges**，
亦即正式實例從未匯入過名冊。真實資料全在 dev 實例（8790，309 班）。所以「資料 cutover」不只是
搬檔，是還沒開始；也表示推正式版的程式碼變更目前對線上資料零風險。dev 端家族班仍是 8 班
（遷移改名後的殘存），缺的 53 班等使用者重新上傳名冊——見 [[tutorsys-family-class-model]]。

**2026-08-11（comanage，一整天的功能批次）：** master → `66415a1`，自架 dev＋GAS dev（@18）＋
Pages dev 都是這個版本，**正式版（自架 prod／GAS prod／Pages 正式站）完全沒動**。
tests **324/324**、e2e harness **99 步 0 失敗、console error 0**、check-env-constants 綠、
promote --check 綠、importer 實機預演 376 班 0 變動。當日內容見 [[tutorsys-roster-platform]]，
另有兩項系統級決策：
- **學諮中心主責＝最大權限**：`resolveRoles_` 命中未停用 staffLeads 時同時給 `isAdmin`。
  刻意是單一條規則（default-deny 系統逐點補一定會漏新 action）。代價：主責同時獲得
  代核任何一關、帳號管理、全系所名冊（含手機）讀取權。助理不會跟著升級（測試釘住）。
- **上傳頁籤對 admin／主責收起**（班會/導生活動紀錄暫不啟用），`defaultPageId` 跟著改成
  「該角色導覽列的第一頁」——寫死 'upload' 會讓人落在導覽列上沒有的頁面。導師端不受影響
  （e2e flow K 以導師身分實測）。
- UX：四頁改 stale-while-revalidate（切回去先畫上次結果、背景重抓）；modal 只在 mousedown
  與 click 都落在遮罩才關（拖曳反白到視窗外放開會誤關，實際災情）。

## 耐用的坑（從 2026-07 歷程抽出來，敘事原文見 [[tutorsys-history-2026-07]]）

- **prod GAS 專案必須自己啟用 Drive API。** GAS 用 UrlFetchApp 打 Drive REST v3，背後 GCP
  專案要啟用（編輯器「服務」加 Drive API 即可，持久、clasp push 蓋 manifest 不影響）。
  沒做的話正式版第一次寫入就噴 `Drive API has not been used in project … or it is disabled`。
- **`clasp create-script` 會蓋掉 appsscript.json**，而且祖先目錄有 .clasp.json 時它會拒絕執行。
  蓋掉了就 `git checkout` 回來。
- **curl 打 GAS 要把 payload 放 query string**，body 會在 302 轉址時被丟掉。
- **promote 檢查表**：Copy-Item ＋ 換兩個環境常數 ＋ `check-env-constants.mjs` 綠 ＋
  appsscript.json 的 send_mail scope ＋ 信件文案「測試版」→「正式版」＋
  **doGet 的 service 標記 (DEV)→(PROD)**（2026-07-15 首次晉升漏改過）＋ prod 各自跑
  setupSessionSecret（密鑰獨立）。
- **verify/ harness 的兩個 seam 限制**：GAS web-safe base64 保留 padding；
  儲存 seam **只能蓋 function 不能蓋頂層 const**。
- **`VERIFY_TARGET=prod` 可以對正式版那對檔案跑 e2e**（2026-08-12 新增，預設仍是 dev）。
  推行完值得跑一輪：`promote.mjs` 只做機械字串比對、不執行程式碼，在此之前**正式版檔案
  從來沒被 e2e 跑過**——那正是 2026-07-18 事故的形狀。
- **`forsystems/node_modules` 的 xlsx package.json 是壞的**，要另外裝（scratchpad 裝）。
- **ipapi.co 免費額度約 1000 次/天**，超量只是通知信少 IP 欄位，不影響登入。
- **欄寬偏好若要存後端，必須「只送變動欄位、鎖內合併」**（整檔覆寫會互相蓋掉 ——
  infosys 2026-07-09 事故系列）。infosys 的 `_makeTableResizable` 有現成教訓可抄。

**Full plan file:** Windows 端在 `C:\Users\user\.claude\plans\lucky-zooming-pearl.md`；comanage 端已從 Drive 備份複製到 `~/.claude/plans/lucky-zooming-pearl.md`（本記憶本身也是 2026-08-07 從 `~/gdrive-link/00Claude_Working_Directory/.claude/projects/G---------00Claude-Working-Directory-scc-tutorsys/memory/` 複製過來的）。

Key decisions (all confirmed with user):
- Architecture mirrors sibling `scc-infosys`: single index.html SPA on GitHub Pages, GAS `doPost` JSON API via clasp, Drive JSON files as DB, GIS login, dev/prod dual env (root = prod, `dev/` = dev).
- Two record types: 班會紀錄 (5/semester/class) + 導生活動紀錄 (1/semester/class); chain 導師 → 系主任 → 學諮中心主任; any stage rejects w/ reason; resubmit restarts from tutor stage; tutor's own upload counts as their stamp; dual-tutor `any`/`all` per class.
- Students: any Google account, self-select/self-create dept+class chips; optional per-class upload whitelist (default off).
- 分工見 [[fable-plans-sonnet-executes]] ＋ [[agent-work-principles]]：**主會話 Opus** 規劃與資安審查、Sonnet subagent 實作（同一顆用 SendMessage 續用）、審查深度分級、推行前一定經主會話審查。
  ⚠️ **這一行原本寫「Fable(main) plans/reviews security」，2026-08-11 訂正**：Fable 不接主會話、**也不做資安審查**（安全分類器會擋 cyber 類內容），它只在資料寫入等關卡當對抗性覆核的 subagent。

## 班級 id 改用入學學年度：**2026-08-19 使用者取消**

當天上午才拍板（方案 B：入學學年度為事實、年級算出來、`獸醫系_四技111A`、家族班不動），
下午出了分機被同步洗掉的事故之後使用者說「今天出的狀況太大，把 bug 修正後就停止改 ID 這件事」。
**遷移一次都沒有跑過**（全程只有預演）：舊 id 全在、`entryYear` 0 筆、339 筆歷程原樣。

程式留著、測試綠著（`planCohortMigration_`、`migrateCohortIds` action、
`server/scripts/migrate-cohort-ids.mjs` 預設預演）。要重啟這件事之前先看兩個當時擋住的東西：

1. **獸醫系有兩組同名班**（`四技四A` 與 `四技五A` 都叫「四技五A」，四B/五B 同）→
   新 id 會撞名，遷移設計上會整批中止（正確行為）。根源是「改班名不會改 id」，
   而我 08-18 還原林／蔡那兩筆之後又多了一組。
2. **養殖系 3 筆顯示名套不上樣板**（`四技一` 顯示「四養殖二」，差一級）——會沿用存起來的顯示名，
   不會壞，但那 3 筆的資料本身可能就是錯的。

**這個遷移最容易漏的一半**：以 `classId` 為鍵的其他資料。`tutorHistory.json`（正式資料 339 筆）
只改 classes.json 的話會整批指向不存在的班，而畫面只會顯示「沒有紀錄」、不會報錯。
`remapClassIdRefs_` 已經補上並在同一個 lock 裡跟著改，預演也會印出筆數。
