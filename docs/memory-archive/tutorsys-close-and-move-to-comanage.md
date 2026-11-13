---
name: tutorsys-close-and-move-to-comanage
description: 2026-08-17 使用者四項決策：關閉一般入口、主通道搬到 Comanage、scc-server 降為異地備份、對外走 Cloudflare Tunnel＋tutor.heartnpust.tw；含四階段順序與每階段的地雷
metadata: 
  node_type: memory
  type: project
  originSessionId: 4901e0fd-a3c8-4d76-bf0b-8896014baba1
  modified: 2026-08-17T14:33:26.212Z
---

# 關閉入口 ＋ 主通道搬到 Comanage（2026-08-17 決策）

使用者當日拍板四題，**這些是決策不是推測**，與程式碼裡看得到的東西無關：

1. **關閉一般入口**：只留管理員＋學諮中心助理＋系辦助理。導師、系主任、學生一律擋下。
   系主任的入口「另外保留、之後再做」→ 所以允許集合做成資料驅動（`config.settings.accessAllowRoles`
   加 `'deptHead'` 即開，不必改程式碼）。實作見 `checkSystemAccess_`。
2. **主機角色**：coma（Comanage）成為**唯一可寫**的自架實例；scc-server 兩實例停掉 web 服務與
   importer，降為每日 rsync 的**異地備份接收端**（順便補上「備份還在同一顆碟」那個缺口）。
3. **GAS 備援語意**：使用者**明確選擇「維持可寫、接受分岔風險」**（我建議唯讀，被否決）。
   緩解：scc-server 的 `import-from-gas --apply` 改成只報告不寫入，有差異落 log／寄信。
4. **對外通路**：Cloudflare Tunnel ＋ `tutor.heartnpust.tw`（不是 tailnet-only、不是 Funnel）。
5. **入口固定在 GitHub Pages，後端在執行期決定**（當天稍晚追加，取代「使用者直接連自架站」）：
   載入時探測快速版，通了就自動用它；右上角狀態列可切回一般版。**文案一律不出現主機名稱**
   （「一般版／快速版」，使用者明確要求）。附帶好處：頁面來源仍是 `npustscc.github.io`，
   **Google 登入不必改 OAuth client**，自架軌原本「只能帳密登入」的限制自動消失。
   已實作（`7987aa7`），但兩個環境的快速版網址都還是空字串 → 功能休眠、按鈕不出現，
   等對外通道建好填 `FAST_BACKEND_BY_ROOT_` 才會亮。

## ⚠️ 第 1 階段其實到 2026-08-17 22:30 才真的生效（差點被當成已完成）

08-17 那個 commit `0d59cdf`「推行到正式版：全域登入閘門」**只快轉了 `gas-frozen`（Pages 前端），
後端從來沒有 clasp push** —— GAS 正式版一直服務 @10（`e2b12bc`，08-12）。
查法：`clasp versions` 只有 10 個版本；把部署中的那版拉下來 grep 更確定
（暫存目錄放只含 scriptId 的 `.clasp.json` → `clasp pull --versionNumber 10` → 
`grep checkSystemAccess_` 命中 0）。所以那五天公開站是**新前端＋舊後端**，
閘門根本沒有在跑，導師／系主任／學生照樣進得去。

**教訓：`gas-frozen` 動了不代表後端動了。**「推行到正式版」對這條軌是兩個獨立動作，
驗收要各自驗：後端看 `clasp deployments` 的 `@N` 與該版原始碼、前端看線上 index.html 的 sha256。
只看 git log 會以為都做完了（commit 訊息寫的是意圖，不是事實）。

2026-08-17 22:24–22:31 補完並驗證：GAS prod **@11**（描述「系辦助理可改 email＋全域登入閘門
（2c1fc36）」），拉下來與本機 `Code.gs` **sha256 相同**、`checkSystemAccess_` 命中、
doGet 回 `(PROD)`；`gas-frozen` → `2c1fc36`，線上 index.html 與本機正式版 **sha256 相同**。
**閘門自此在公開站真的生效**（使用者當天明確授權「推，兩件事一起上」，並知道
`linkinlol528101@gmail.com` 會被擋在外面、`npust.scc@heartnpust.tw` 靠 BOOTSTRAP_ADMINS 進得去）。

## 四階段順序（有理由，不要跳）

1. ~~全域登入閘門~~ **✅ 2026-08-17 完成**（見上節）—— 當初就寫著「必須推到 GAS 正式版才算數」
   （公開入口就是 Pages＋GAS prod），而那正是差點漏掉的一步。
2. coma 上架：獨立 unix 使用者、systemd、資料從 scc-server 搬過來、scc-server 改當備份接收端。
3. Cloudflare Tunnel ＋ 網域 → 填進 `FAST_BACKEND_BY_ROOT_`，切換鈕才會亮。
   （**OAuth client 不用改**——入口是 Pages，頁面來源沒變。）
4. importer 降為對帳報告。

**Pages 從此不能再「凍結」**：它變成主入口的前端，每次改都要 `git push origin <commit>:gas-frozen`。
CLAUDE.md 的凍結政策要跟著改，否則下一個 session 會照舊只推後端。

## ⚠️ 資料 cutover 已於 2026-08-18 完成，而且**方向與 08-17 相反**

使用者 2026-08-18 改口：「以目前正式版的**一般版**的資料為主，所以將一般版的資料移動到
快速版中。」——也就是 **GAS 正式版才是正本**，覆蓋掉下面那段 08-17 的「測試版那份是正本」。
下面那段保留是為了記住當時的理由，**不要再照它做**。

實際搬法（`import-from-gas.mjs`，先備份再逐筆比對）：
- 班級同步了 8 筆（2 筆清掉海青班的測試假資料、6 筆是養殖系_2 的導師退回一般版狀態
  ——coma 那份比一般版多做過一次升級）。完成後重跑預演：**376 班 0 差異**。
- **系所刻意不同步**：新加的 `--skip-departments`。那 37 筆「更新」逐筆比對後**全部**只是把
  教務處對齊的正式全名清空，名稱與學院兩邊完全相同、沒有一筆帶新資訊。
  第一次跑時 coma 的部署還是舊版腳本（沒有這個開關），departments.json 被覆蓋，
  用 `.bak-gasimport-*` 還原回來——**改了 repo 不等於改了部署，跑腳本前先確認那台的版本**。
- 系辦助理 47 位與登入帳號留在 coma（那是存取控制不是名冊，一般版沒有這份）。

**正式站已切到快速版**（`3cda517`）：線上正式站探測 `tutor.kiauho.com` 通過、狀態列顯示
「⚡ 快速版」、console error 0。**失效行為**：coma 連不上時前端自動退回一般版（GAS），
而 GAS 的資料從這天起不再更新——退回去看到的是舊資料，在那邊改的也不會回到 coma。

## （已作廢，保留理由用）資料 cutover：測試版那份名冊是正本（2026-08-17 決策）

第 2 階段搬到 coma 時，要匯進去的是**測試版**的名冊，不是正式版的。理由是正式版從來沒有
匯入過名冊——實測：GAS 正式版與自架正式版都是 38 個系、**0 個填了正式全名**；
測試版兩邊都是 **33 個系已填**（農園系→農園生產系、動畜系→動物科學與畜產系…）。

使用者當天問「系所名稱變全名推行了嗎」，答案是**程式碼推了、資料沒搬**：
`fullName` 欄位 `1ca453f` 進 dev、`c9d2990`（2026-08-12）推到正式版檔案，四個環境的後端
都支援（實測 GAS 正式版確實回這個欄位）。空的是資料。使用者裁決**不單獨補**，
跟著 cutover 一起過去（單獨補等於在一份空名冊上填一個欄位，cutover 時還要再對一次）。
**推論：凡是「正式版沒有、測試版有」的名冊類資料，一律等 cutover，不要一項一項補。**

## 動手前一定要先確認的事（2026-08-17 實測）

- **權威方向現在是反的**：scc-server 兩實例各有每小時的 `import-from-gas --apply`，
  GAS 是**名冊**權威、自架是**紀錄**權威。coma 當主通道之前不停掉它，助理在 coma 改的名冊
  會在下一個整點被 GAS 版本蓋掉，畫面上完全看不出來。
- **importer 服務帳號 `importer@heartnpust.tw` 不是 admin，是掛滿 38／37 個系的 deptAssistant**
  （實測 roles）。所以它通過閘門；但任何「只放行 admin」的設計都會安靜地弄死每小時的同步。
- ~~`linkinlol528101@gmail.com` 在四個環境都沒有任何角色 → 閘門上線後自己會被鎖在外面~~
  **已解決，這句別再照抄**：`229db90` 就是為此把它加進 `BOOTSTRAP_ADMINS`，現在那個常數是
  `['npust.scc@heartnpust.tw', 'linkinlol528101@gmail.com']`，**兩個帳號在四個環境都是 admin**
  （2026-08-17 22:40 直接 grep `Code.gs` 確認；自架 prod 的 `users.json` 也有這兩個本機帳號、
  皆已自訂密碼）。原本那句是寫在 `229db90` 之前的觀察。
- **自架 prod 的 config 仍是空的（0 admin／0 助理／0 系辦助理）**，但**名冊不是空的**：
  `classes.json` 有 **376 班**（importer 從 8/10 起每小時從 GAS 同步進來的）。
  2026-08-08 那句「自架正式版資料是空的」已經過期。dev 有 47 位系辦助理、50 個本機帳號。
  意思是：閘門開了之後，自架 prod 只有上面那兩個 BOOTSTRAP_ADMINS 進得去。
- 用 importer 憑證打 bootstrap **看不到 admin-only 欄位**（`users`/`staffLeads`/`deptAssistants`
  對非 admin 一律 undefined）→ 那條路數不出「還有誰進得來」，要數得用 `clasp run maintenanceStatus`。

## Comanage 當正式主機的前提（都還沒做）

ufw 目前 **inactive**；8081／8082（Atelier＝有 sudo 的共用終端）／8788 都綁 `0.0.0.0`；
tutorsys 服務要用**獨立 unix 使用者**跑（比照 `atelier`），讀不到 `~/gdrive-link` 的 54,000 個私人檔。
根碟是 LUKS2，這點沒問題。相關：[[tutorsys-onprem-deploy]]、[[tutorsys-plan-status]]。
