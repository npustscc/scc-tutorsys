---
name: tutorsys-config-clobber-incident
description: 2026-09-10 readJsonSafe_ 的 fallback 被當成整份寫回的底，抹掉了 config.json 的 staffLeads；Fable 五天前警告過而我沒處理
metadata:
  type: project
---

2026-09-10 追一位系辦助理登不進去，追出**學諮中心主責名單（`staffLeads`）三筆全部消失**，
兩邊都是 0。09-04 23:47 的備份裡還有三筆（陳幸只／陳錦錫／黃靖容）。
**稽核裡沒有任何一筆跟 `staffLeads` 有關的動作——兇手不在稽核裡。**

**機制**：十二個函式（含同步每輪都走的 `upsertDeptAssistantCore_`）都是同一形狀

```js
const config = readJsonSafe_('config.json', ctx, { users: {}, settings: {} });
config.deptAssistants[idx] = merged;
writeJsonPath_('config.json', config, ctx);      // ← 整份寫回
```

`readJsonSafe_` 吞掉**任何**例外並回傳 fallback。唯讀路徑這樣是對的（讀不到＝沒權限，
fail-closed）；**read-modify-write 這樣就是災難**：一次 Drive 讀取失敗 → 回一個只有
`users`/`settings` 的空殼 → 塞進要改的那一列 → 整份寫回 → **其他所有東西被抹掉**。

09-04 之後同步共送出 **730 筆** `adminUpsertDeptAssistant`，每筆都是一次這樣的
read-modify-write，而那幾天 GAS 打嗝率一度是 3 次呼叫失敗 1 次。
`deptAssistants` 被抹掉還救得回來（雙向同步，下一輪推回去——那 730 筆就是這樣來的）；
**`users`／`staffLeads`／`staffAssistants` 只拉不推，抹掉就沒有任何管道救得回來**，
而同步會忠實地把「空」複製到另一邊，連最後一份好資料也蓋掉。
journal 上的痕跡是 `staffLeads` 從 09-05 起在 0 與 3 之間**跳了幾十次**、最後停在 0。

**為什麼五天沒人發現**：那條路徑一封信都不寄，journal 只有一行
「名單（一般版→快速版，只拉不推）：staffLeads（0）」，跟正常那一行**長得一模一樣**。

**修**（commit `9f1a015`）：
1. `readConfigForWrite_(ctx)`——要整份寫回的讀取**不吞錯**（讀失敗直接 throw，呼叫端在
   `withLock_` 裡＝這一次不寫入），另加空殼守門。12 個寫入路徑改用它，
   21 個唯讀路徑保持 `readJsonSafe_`。規則同 `remoteSanity`：**回讀不可信就整輪中止。**
2. 同步端 `acceptListPull()`——只拉不推的那三份**非空→空一律不接受**，而且一定寄信。
3. `maintenanceSetConfigList(key, json)`——復原那三份的手動管道（`BOOTSTRAP_ADMINS` 才能跑）。
   **需要它的原因很重要**：那三份刻意不在 `SYNC_WRITABLE_LISTS_`（`staffLead` 命中時
   `resolveRoles_` 會同時給 `isAdmin`），而入口固定走快速版，所以在後台按的每一下都寫進
   快速版、**碰不到一般版那一份**。這是架構上的死角。

**我判斷錯的那一步（要記住）**：2026-09-04 的對抗性覆核就寫過
「同一個空讀已經會把本機 users/staffLeads/staffAssistants 覆蓋成空……不是這批引入的，
但這批的安全論證靠的那一行，旁邊就是這個洞。」我判斷成「不是這批引入的」就沒處理，
五天後它把資料弄掉了。**「不是這次引入的」不等於「可以不處理」**——尤其當覆核明講
「你這批的安全論證靠的就是它旁邊那一行」。

## 訂正與後續（同一天下午，追到底之後）

**① 我第一個修正不夠，而且我的第一版診斷有一句是錯的。**
`readConfigForWrite_` 只擋「讀取失敗」與「空殼」，擋不住**「讀到一個看起來完全合法、
只是比較舊的版本」**。真正讓迴圈自我維持的是另一件事：

同步對「名單讀成空」**完全沒有守門**（`remoteSanity` 只守班級數）。一次壞的讀取
→ `missingPushRows` 把本機全部 38 筆判成「對面缺這一筆」→ 一趟 `syncPutConfigLists`
送出 **38 次連續的 read-modify-write** → 其中一次的底是舊版本 → `config.json` 被抹掉
→ 下一輪又讀到空 → 再推 38 筆。**這才是那 730 筆的來源。**
修法 `listReadSane()`（commit `cd2432a`）：一般版回報的名單空的或少一半以上時，
**整段名單同步中止——不拉也不推**。

**② 「一般版的 config.json 反覆被抹掉」這句要修正。**
`syncGetConfigLists` **約每 8～10 次會回一次舊版本**（內容合法，只少了剛寫進去的東西），
而且**會成群出現**（實測 8 次快速讀取裡連續兩次）。所以 journal 上五天的 0↔3 跳動
**大部分是讀取雜訊，不是反覆損毀**。真的損毀只發生過（至少）一次——判準是
「讀取會不會**穩定**回 0」：今早連讀 8 次全部是 0，那是真的沒了；復原後 8 次有 6 次是 3，
那是雜訊。**下次遇到同類問題，先連讀十次再下結論。**

**③ 守門也需要抑制窗（同一天早上剛學過的教訓，下午換個位置又出現）。**
`acceptListPull`／`listReadSane` 每輪都會被那種舊讀取觸發，若每次都寄信就是
「需要處理」＋「已排除」一對一對地來——正是早上剛修掉的 41 封信的形狀。
加 `LIST_GUARD_QUIET_ROUNDS`，**先設 3、實測抓到連續兩次舊讀取後改成 6**（約 30 分鐘）。
真的沒了是永久的，晚 30 分鐘知道可以接受。**只延後寄信，守門本身照舊每輪都擋。**

**④ 刻意沒做、留給下次**：`syncPutConfigListsAction_` 目前是一筆一次
`withLock_`＋讀＋寫，N 筆就 N 次整份寫回。收成「一次讀、全部套用、一次寫」才是把
機制本身拆掉，但那要重寫兩支處理授權資料的 core，值得單獨做並過一次對抗性覆核。

**⑤ `clasp run` 走不通**（`Unable to run script function`）：它要把專案自己的 OAuth 範圍
（含完整 `drive`）授權給 clasp 那個 token。不值得為了省一次貼上就放大那個 token 的權限。
復原一般版的那三份名單，實務做法是請使用者在 Apps Script 編輯器**把包裝函式貼在檔尾**
再從下拉選單執行——**裸的呼叫貼在頂層會在載入時執行，撞上 `const BOOTSTRAP_ADMINS`
的 TDZ 而丟 `Cannot access before initialization`**（2026-09-10 真的發生，堆疊最後一行
是 `(匿名) @ Code.gs:19`）。

**最終狀態（2026-09-10 傍晚）**：兩邊的 `staffLeads` 都是 3 筆、通知已回到
「同步問題已排除」。GAS 後端 @21 → **@22**（含 `readConfigForWrite_`）。
快速版部署到 `0ab3733`（含 `listReadSane`、`acceptListPull`、抑制窗）。
`clasp` 的 token 會週期性因 Google 的 reauth 政策失效，重新登入的正確做法見
[[tutorsys-fedcm-login-stuck]] 旁邊那條：`--no-localhost` ＋ 在**常駐的 tmux 面板**裡跑
（`!` 一次性執行沒有互動 stdin，提示會被立刻關掉，而且死掉的行程持有 PKCE verifier，
它印出的授權網址就作廢了——要用還活著那個行程的網址，`state` 要對得上）。
相關：[[tutorsys-fedcm-login-stuck]]、[[tutorsys-two-way-sync]]、[[system-bug-patterns-playbook]]
