---
name: tutorsys-roster-platform
description: 「導師資料填報平台」需求＝系辦助理登入維護本系導師名單並填手機（高度個資）；6 項決策已定案、分期表與設計檔位置
metadata: 
  node_type: memory
  type: project
  originSessionId: ea9579a2-a84e-45c5-a9ae-00ce51ca5714
  modified: 2026-08-11T03:30:05.242Z
---

**需求（2026-08-07 使用者提出，源頭是紙筆記 `/srv/cc-notes/幫幸只姐做ㄉ事：.md` ＋
Drive `00Claude_Working_Directory/scc-tutorsys/frame01.png` 流程圖）：**
建一個平台讓**各系系辦助理驗證身分後，維護本系導師名單——增刪班級、增刪導師，
主要是要蒐集導師的「手機」**。兩條硬約束：①手機是高度個資，而 `npustscc/scc-tutorsys`
是**公開 repo** ②系所間看不到他系、導師只看得到自己。

**6 項決策全部定案（2026-08-07 使用者拍板）：**
1. **蓋在現有 tutorsys 上**，不另起一套（筆記寫 infosys 是筆誤）；班會紀錄/核章原封不動。
2. 收集端用 **GAS＋GitHub Pages**，即**解凍**凍結中的 GAS 軌——但**不是把 Pages 指回 master**，
   而是改變 `gas-frozen` 的語意成「只有在 GAS 後端同步 clasp push 時才前進」。
3. 助理白名單由**中心手動建**（37 系助理 email 輸進後台）。一人可掛多系。
4. 名冊**分學期並存**（後來確認現有 cohort 模型已滿足，不必新做）。
5. 導師**先不開放**自己改手機，全由系辦助理維護。
6. **scc-server 自己去 Drive 拉**（實測出得去：googleapis 200／drive 401；限制是沒開對外 port
   而非完全隔離）。但**拉資料的必須是獨立 importer 腳本，不能是對外服務行程**——
   `server/` 裡 `UrlFetchApp`／`driveGet_` 一律 throw 是刻意 fail-closed，要保留。

**資料模型的關鍵改動：導師要從班級內嵌（`class.tutors=[{name,email}]`）升格為獨立實體**，
`class.tutors` 改存 tutorId——手機屬於「人」不屬於「班」，同一位導師帶多班（技職所/師培中心
還有 5 位跨系），內嵌會讓同一支手機散在多處。

**Phase 2 與登入帳號已完成（2026-08-09，`342e380`，部署 dev）：**
- 系辦助理可增刪班級、增減導師、填電話（`deptRosterUpsertClass`／`deptRosterDeleteClass`，
  只能動自己系；既有班級先確認「現在就屬於允許系所」才准動；不開放搬系/應繳份數/畢業狀態）。
- **手機不變量：`sanitizeClassesForViewer_` 對所有角色（含 admin）從 bootstrap 的 classes 拔掉
  `phone`，唯一通道是 `deptRosterGet`。** 實作內聯不抽 helper——抽出去每個載入該函式的測試
  都得記得一起載，忘了就 ReferenceError。e2e 對 admin 與助理各驗一次「bootstrap 不得出現 phone」。
- 登入帳號：初始密碼＝白名單的**校內分機**、標 `mustChangePassword`，登入頁停在改密碼那步
  但可「稍後再做」。`POST /change-password`（要帶目前密碼，不只認 token）、
  `POST /admin/accounts`（後台「系辦助理帳號」分頁）。**帳號可只打 @ 之前那段**
  （`resolveLoginEmail_`，local-part 剛好一個才算數）。dev 已建 47 個帳號。
- **初始密碼＝分機的「第一支數字」**（`initialPasswordFromExt_`）：名冊有「7829/7803」
  「7759或7752」這種寫法，整串當密碼沒人打得出來（財金學程 ibf@→7829、應外系 dml@→7759）。
  ext 欄位保留原文。批次腳本有 `--only <email,...>` 可單獨重設，不要用 `--reset`（會把已改
  密碼的人打回分機）。
- **自架軌登出/憑證到期一律導回 `login.html`**（`isSelfHosted()`＝APPS_SCRIPT_URL 不是
  script.google.com）：原本 `location.reload()` 會落到內建 Google 登入畫面，在區網 IP 必然失敗，
  使用者得手動刪網址的 index.html。開機無 session 那條**要先清 session 鍵再跳**，
  否則 login.html 看到 session 有效又踢回來 → 無窮迴圈。**e2e harness 測不到這段**
  （harness 裡 APPS_SCRIPT_URL 仍是 GAS URL，isSelfHosted() 為 false），只能實機驗。
- 教訓：smoke 補測後當場抓到兩個 bug——密碼政策 `/^\d{1,6}$/` 放行 8 碼純數字；
  `verifySessionToken_` 回的是 **email 字串不是 {ok,email}**，害 /admin/accounts 全部 Session expired。
  **新端點一定要補 smoke，光靠讀程式看不出來。**

**分期與現況（2026-08-09）：** 0a 家族班顯示名 ✅、0b 家族班拆班資料修復 ✅（dev 309→378 班、
家族班 8→69）、0c 取消（學期維度已存在）、**Phase 1 ✅ 已實作部署 dev（`a608de7`，待使用者驗收後推正式）**、
**2＝增刪班級/導師/填手機 ← 下一步**（做完就能開始收資料）、3＝importer、4＝導師自助檢視。

**Phase 1 的形狀（Phase 2 要接在這上面）：** `config.deptAssistants=[{email,name,deptIds[],disabled,deleted}]`
→ `resolveRoles_` 產 `roles.deptAssistantOf`（白名單那筆與掛的系所兩層都要有效，任一失效就地消失）。
新 action：`adminUpsertDeptAssistant`（admin only；deptIds 含無效系所**拒絕整筆**）、
`deptRosterGet`（`resolveDeptRosterScope_` 重驗前端 deptId，別系→forbidden）。
**手機欄位只能走 deptRosterGet 這條通道、永遠不進 bootstrap 的 classes**——bootstrap 的 classes
是全體登入者都拿得到的。投影函式 `projectClassForDeptRoster_` 是加欄位的地方。
前端：後台「系辦助理」分頁＋「導師資料」頁籤（唯讀）。測試 `test/dept-assistant.test.js`、
e2e flow G（含第二個瀏覽器 context 以助理身分實看）。

**GAS 軌已解凍上線（2026-08-10 凌晨完成）：** 對外網址就是 GitHub Pages，兩軌常數各自正確：
`https://npustscc.github.io/scc-tutorsys/`（→GAS prod @6）與 `.../dev/`（→GAS dev @14+）。
`gas-frozen` 已前進到 master（語意＝Pages 來源分支，只在 GAS 後端同步 push 時才動）。
**名冊搬運完成（dev）**：`scripts/build-migration-json.mjs` 從自架 store 產 migration.json →
上傳 Drive 根資料夾 → GAS 編輯器跑零參數的 `maintenanceImportFromDriveJson`。
dev 實測 classes.json 107093 bytes 與自架端逐位元組吻合、8 學院/38 系所/378 班/47 白名單，
每檔留 `.bak-migrate-<時間戳>`。**正式版的 migration.json 已上傳到 Drive，待使用者按執行。**

**兩軌全部上線（2026-08-10）：** GAS prod @7 / dev @16；Pages 兩個網址都是新前端
（改名「各系導師電話上傳表單」、Google 登入收在連結後、系辦助理只看得到「導師資料」
且登入後直接落在該頁）。自架 prod 也由 importer 灌好：376 班 / 38 系所，與 dev 逐一比對一致。
importer crontab：dev 每小時 15 分、prod 每小時 45 分，log 在 `~/scc-tutor-{dev,prod}-importer.log`。
**clasp 憑證會過期（`invalid_rapt`）**：症狀是 push/deploy 直接失敗；若重登時 Google 回
「發生錯誤，請再試一次」，先 `rm ~/.clasprc.json`（clasp 會警告 already logged in）再重跑，
並用**無痕視窗**授權——多帳號 session 打架是那個泛用錯誤最常見的成因。

**importer 上線（dev，2026-08-10）：** `server/scripts/import-from-gas.mjs` 走 **GAS 網頁 API**
（不是 Drive REST——那要另一組 OAuth）：以服務帳號 `importer@heartnpust.tw` localLogin →
`deptRosterGet` → 合併寫回本機 store。**服務帳號刻意不是 admin**：掛滿所有系所的系辦助理
即可讀到全部名冊，用 admin 等於把帳號管理/config/稽核一起交出去；且 mustChangePassword=false、
不設啟用期限（否則 14 天後排程無聲停掉）。密碼在 `server/.env`（0600），輪替＝重跑
`maintenanceCreateImporterAccount`。dev 已裝 crontab **每小時 15 分** `--apply`，
log 在 `~/scc-tutor-dev-importer.log`。
合併策略：只覆蓋名冊欄位，**保留投影裡沒有的本地欄位**（uploadWhitelist/suggestedTutors/
nameHistory…），本地有而遠端沒有的班級**絕不刪除**只列報告。比對前要正規化
（本地舊資料 tutors 沒有 phone 欄位、缺欄位是 undefined），否則往返同一份資料會誤報 375 筆變動。
往返實測：0 變動 / 376 無變動（另兩筆是 deleted:true 的海青班，deptRosterGet 正確排除）。

**用 clasp 的憑證就能寫 Drive**：`~/.clasprc.json` 的 `tokens.default` 有 client_id/secret/
refresh_token，授權 scope 含 **`drive.file`**（可建立檔案並管理自己建的檔案）與
`drive.metadata.readonly`（可列出他人建的檔案的名稱/大小/時間，但**讀不到內容**）。
所以「把檔案放進 GAS 的 Drive 資料夾」不需要另外做 OAuth——scratchpad 有 upload-migration.mjs
／list-drive.mjs 兩支小工具。**教訓：先盤點手上已有的權限再說「做不到」**，
我一開始誤判要另一組 creds.json，害使用者白試三輪上傳。

**GAS 軌解凍中（2026-08-09）：** 正式版要搬回 GAS＋Pages（決策 2 的可達性理由：scc-server
沒開對外 port，全校 37 個系辦連不到 192.168.100.123）。已完成：comanage `clasp login` 成功
（`~/.clasprc.json` 有 refresh token）、`clasp push` 到 **GAS dev**、redeploy 到 **@10**。
探測全過：doGet 回 (DEV)；`localLogin` 回「帳號或密碼錯誤」；帶 prod 的 rootFolderId →
`Unauthorized rootFolderId`（免認證路徑照樣 fail-closed）；無憑證打 bootstrap → `Unauthorized`。
**待使用者在 GAS dev 編輯器跑一次 `setupPasswordPepper`**，才能量 2000 次 HMAC 迭代的實際耗時
（未設 pepper 時 verifyPasswordGas_ 直接回 false，量不到）。基準：POST 那一段 ~1.3–1.5 秒。

**GAS 帳密登入 2026-08-09 端到端驗過（dev @12）**：`test-assistant`/`9999` 只打 local-part
可登入、回 `mustChangePassword:true`；錯密碼回「帳號或密碼錯誤」；用該 token 打 deptRosterGet
只拿到白名單那一系（含 phone 欄位）。**兩個只在真 GAS 才現形的 bug**（本機 294 測試全綠仍漏掉）：
1. `Utilities.computeHmacSha256Signature` 只吃 (String,String) 或 (Byte[],Byte[])，
   **型別不能混**；迭代迴圈第二輪起傳 (Byte[],String) 必炸。兩個模擬器原本照單全收，
   已改成照抄 GAS 的限制並補迴歸測試——**模擬器對「GAS 會拒絕的輸入」也必須拒絕**。
2. 迭代成本：GAS 上每次 HMAC 都是服務呼叫，**2000 次要 2.9 秒**（4.2s 總耗時 − 1.39s doGet 基準）。
   放在 `withLock_`（waitLock 15 秒）裡就會 Lock timeout。已降到 200 次（約 0.5 秒）
   並把雜湊移出鎖外。**注意：第一次量到「幾乎免費」是假象——當時程式在第二輪就崩潰。**
   量效能前先確認那段程式真的有跑完。
GAS 編輯器只能執行**零參數**函式，且只顯示 `Logger.log` 的輸出、不顯示回傳值。

**clasp v3 的指令與舊記憶不同**（本專案筆記寫的是 v2 的 `clasp redeploy`）：
現在是 `npx @google/clasp deploy --deploymentId <id> -d "說明"`；`clasp status` 只列本機檔案
不打 API，要驗憑證用 `clasp deployments`。**`clasp login` 的 callback 是 `localhost:<隨機port>`，
從別台瀏覽器授權時把網址的 localhost 換成 comanage 的 `192.168.51.203` 即可**（clasp 監聽在
所有介面）；重點是那個 port 只在 clasp 程序活著時存在——前景跑會被 timeout 收掉，要背景跑。

**白名單已灌好（2026-08-09）：** 從各系所官網逐一抓行政人員頁，**37 系所全涵蓋、47 筆**已匯入 dev
（`config.deptAssistants`，稽核紀錄 47 筆）。多數系所公布的是**系辦公用信箱**而非個人信箱
（機械系 4 人共用 mecheng@、工管系 2 人共用 im@，以 email 為鍵故各合併成一筆）；
6 筆待人工確認（食品系無個人信箱／應外系只寫「謝小姐」／技職所待聘／智慧機電無名單等）。
名單原始檔在 scc-server `~/dept-assistants.json`（個資，**不得進 repo**）。
**注意：加進白名單 ≠ 能登入**——自架版是本機帳密，這 47 個 email 都還沒有帳號，
要 `server/scripts/create-user.js` 建；正解是接學校 SSO。

**要在伺服器上批次改白名單，用 `server/scripts/upsert-dept-assistants.js`**（`--as <admin> [--apply]`），
不要為了打 API 去用管理員密碼：它以 node:vm 載入同一份 Code.gs 直接呼叫 action 本尊，
同驗證、同稽核、免密碼免網路。跑 `--apply` 前先 `sudo systemctl stop`（本機 LockService 是 no-op，
與線上服務同時寫 config.json 會互相覆蓋）。

**2026-08-11 大改版（master `66415a1`，GAS dev @18＋Pages dev 已更新；正式版兩軌都還沒推）：**
- 平台改名 **「各系導師名冊」**（`GAS_APP_TITLE_` 一個常數，靜態 title/badge 不動，
  否則 promote.mjs 的 13 條規則會失配）。
- **導師聯絡欄位由單一 `phone` 拆成 `ext`（校內分機）＋`mobile`（私人手機）**，表單不再填 email。
  email 仍存在資料裡（`tutorOf` 靠它命中＝核章身分），存檔時由 `carryOverTutorEmails_`
  依姓名補回；改名就不沿用。舊 `phone` 一律折進 mobile（normalize/投影/importer 三處都要）。
- **每系新增「主任導師」＝系主任**：`department.head={name,email,ext,mobile}`。
  **助理改不到 head.email**（改得到就能把自己設成系主任來核章）；admin 走
  `adminBulkUpsertDeptHeads`（一次讀寫，37 筆逐筆會逼近 GAS 6 分鐘上限）同步 headName/headEmail。
  37 位系主任已從各系官網抓齊（表在 scratchpad，未進 repo；6 筆待確認：技職所/EMBA/
  木設系與農企系用 gmail/食品系無分機/野保所）。**尚未匯入任何環境。**
- **Excel 匯出**（前端 SheetJS）＋ **Google Sheet 同步**（存檔即同步＋每小時全量校正、
  **不含手機**）＋ **異動通知主責**（即時但同一系 30 分鐘內合併：事件進 Drive 佇列，
  每 10 分鐘的觸發器依「停手滿 10 分／最早一筆滿 30 分」決定寄出）。
  Sheet 與通知**都還沒在真 GAS 跑過**——要先在 GAS 編輯器執行零參數的
  `maintenanceSetupRosterSheet()` 與 `maintenanceInstallRosterTriggers()`，再手動設 Sheet 共用。
  自架軌沒有 SpreadsheetApp（同步 no-op）也沒有觸發器（佇列只累積不寄，上限 500）。
- `sanitizeDepartmentsForViewer_`：head 的 ext/mobile 一律不進 bootstrap（比照 tutors）。
  **bootstrap 的「不得有聯絡欄位」探針只能驗 classes**——admin 本來就拿得到
  config.deptAssistants，那裡的 ext 是系辦助理自己的分機。

**完整設計檔：`~/.claude/plans/tutorsys-roster-platform-design.md`**（§9 是回填的更新）。
原檔寫在 session 2978957d 的 scratchpad，/tmp 清掉後失蹤，2026-08-09 從逐字稿還原。

**Why 這則記憶存在：** 這個需求 2026-08-07 是在 **localized-ai 專案的 session 裡**談的
（使用者當時在那個目錄下開工作 tutorsys），需求本身沒被寫進任何 memory，
所以 2026-08-09 使用者問「有沒有被記住」時 tutorsys 這邊查不到。跨專案目錄談的需求要回寫到
**它實際歸屬的專案**記憶。相關：[[tutorsys-plan-status]]、[[tutorsys-family-class-model]]。
