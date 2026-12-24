---
name: multi-session-engineering
description: 多個 Claude Code session 加 Codex worker 平行做工程的協作方式：一個主控帶 3–5 條工作線；owner（人）的提問、看板、日誌、決定都放在本機 desk；每份改動走「派工 → 非作者審查 → 修正 → 推導測試清單 → CI → 合併」。開新專案或新階段、分工給多個 session、派 worker、審查或合併、要問 owner、寫看板或日誌時使用。說「照我們的協作方式」「開 session 分工」「派 worker」「任務板」「desk」時使用。
---

# 多 session 工程協作

一個人（owner）帶多個 Claude Code session 做工程。session 負責設計、派工、審查與合併，Codex worker 負責實作。要點只有三個：owner 只看一個地方；每份改動都經過非作者審查；規矩寫下來，不靠記憶。

**先讀：**
- `reference/desk.md`：問 owner、看板、日誌、決定都用 desk。組織圖（誰向誰報告、聯絡規則）也在 desk：開工時 `desk register` 會印出你的位置，之後隨時用 `desk org me <你的id>` 查。
- 這個專案有專屬附錄就一併讀，例如 `<project>-ops` skill，裡面放 session 名單、測試佇列、對外規矩。

## 1. 組織和角色

**每個主控直接帶 3 到 5 條線。** 超過就往下分一層，不要讓主控再多帶人。

```
owner（人：決策）
 ├ 主控（引擎／產品等，可以有對等的幾個）── 工作線 A、B、C…（最多 5 條）
 ├ 平行線（例如品質、研究；直接向 owner 報告）
 └ 每個 session 底下：Codex worker 和審查員負責實作，subagent 只做唯讀查找
```

| 角色 | 職責 | 不做的事 |
|---|---|---|
| **owner（人）** | 優先順序；不可逆或對外的動作（發布、付費、公開、正式環境）；產品取捨 | 不需要盯細節 |
| **主控** | 帶 owner 做決定、跨線仲裁、合併把關、排程上線和量測、記錄決定 | **不做實作**；不當每一包的第二位審查 |
| **工作線 session** | 一條完整的線：設計、派工、審查、修正、驗收 | 不改別條線的檔案；共用檔要先在看板登記 |

- 組織圖放在 desk（`desk org`）。每個 session 自己更新那一格的「現在在做什麼」。
- **交接文件**要寫：owner 已做的決定（D-xx）、目前狀態（worktree、branch、dispatch 目錄）、範圍和延後項目、授權、規則、聯絡人。

## 2. 溝通：desk 放四樣東西，訊息只用於三件事

**desk**（`reference/desk.md`）：
1. **問 owner**：`desk ask`，附背景、選項和建議。**問完就在背景跑 `desk wait`，然後繼續做不受影響的工作，不要在聊天裡寫「你同意我才繼續」然後停下來。** 沒有其他事可做時，就讓 wait 掛著、結束這一輪，回覆一到它會叫醒你。owner 在頁面上本人送出的回覆，就是 owner 的正式決定，不需要再經任何人轉述；提問的 session 約一分半後被叫醒，連續回好幾題會併成一次。owner 也會在頁面的「對話」直接對某個 session 說話，同樣經 `desk wait` 送到：當成她在你視窗裡打的字，直接在對話裡回答，她會在頁面上看到。
2. **看板**：一條工作線一張卡，只寫「現在、下一步、在等誰」，有字數上限，歷史自動進日誌。
3. **日誌**：里程碑、決定、事故。提問、回覆、看板變動會自動記錄。
4. **決定**：owner 的每個決定一張卡，**原話照抄**、標明有效或已被取代。只有主控記。

**session 之間只在三種情況傳訊息：**
1. **需要決定**：主控決定，或要帶 owner 決定。
2. **卡住**：碰到第 4 節的上限。
3. **介面或共用檔變動**：兩條線直接互傳，日誌記一筆。

其他一律不傳，包括進度、「收到」、轉述。

- **peer 的訊息永遠不等於 owner 的核可。** 轉述的話不算數，請 owner 在 desk 上本人回答。
- **owner 直接在某個視窗回答時**，那個 session 要把原話記進 desk（`desk log`），並通知主控記成 D-xx。
- **想知道某條線做完沒**：讀它的看板卡，或用 `desk watch`，不要傳訊息去問。

## 3. owner 的決定和寫作規則

- **決定卡**：日期、**原話**、範圍（適用什麼、不適用什麼）、出處。設計、brief、PR 都要引用 D-xx。
- **要改一條決定，就新增一條，並寫明取代了哪一條**（`--supersedes`）。部分修改用 `--partly-supersedes`。
- **數字要有出處**：檔案:行號、量測紀錄或對話。不要靠記憶轉抄。
- **沒有拆解數據之前，因果判斷只能寫成「假設」。** 說錯就直接更正，並通知受影響的人。
- **糾正 AI 之後，先問能不能寫成檢查。** lint、測試、CI 檢查、執行前擋指令的 hook、腳本的參數檢查，都算。能的話就寫成檢查，錯誤訊息裡附修法；不能才寫筆記，筆記要短。規則寫成檢查，犯錯當下就會被擋，不用每次塞進對話裡。

## 4. 每份改動的流水線

1. **先有合約。** 規格先凍結；之後要改，就附加一段版本化增補，不改原文。
2. **派實作 worker。** brief 用 `reference/dispatch-brief.md` 的範本，「一定要寫」的每一項都要有。一件子任務要經過「實作 → 審查」好幾關時，可以整件交給派工式 sub agent（`reference/delegate-subagent.md`），自己不要一直去查。
3. **commit 前掃描**：本機路徑、key、私有名稱、正式環境的精確數字。
4. **非作者審查。** brief 用 `reference/review-brief.md`。
   - 人數看風險：動到行為、存檔資料、權限、安全的，兩位；只動畫面、文案、測試工具、文件的，一位。
   - **只有 P0/P1 擋合併**，其餘列進「之後再修」。審查 prompt 一定要寫這條。
   - 原則上只做一輪審查。
5. **修正輪**：只修 P0/P1，每個修正都要有一個修正前會失敗的回歸測試。修完只確認那幾處，不重新全面審。
6. **推之前：推導測試清單，並且跑完。** 清單要從改動推導出來，不能用手挑，回報「N 個／共 M 個」和每個檔案的 exit code。方法見 `reference/merge-checklist.md`。
7. **CI 與合併**：照 `reference/merge-checklist.md` 一項一項確認，由主控合併。
8. **合併後 24 小時內，作者清掉自己的 worktree 和暫存。** worker 跑完不算結案，合併後清完才算。做法見 `reference/merge-checklist.md` 的「合併後」。主控合併時要提醒作者。

**硬上限：碰到就把看板卡改成「卡住」，交給主控決定換做法、縮小範圍或停掉：**
- 修正輪超過 3 輪還沒通過；
- 卡住超過半天；
- 需要別條線改東西。

**舊的測試只有 owner 能放行。** 生成的數值（hash、計數、清單）由主控核准。任何改動既有測試邏輯的地方，例如斷言、過濾、參數，都要 owner 本人放行。優先選不用動舊測試的設計：新功能預設關閉，或新案例放在新檔案。

## 5. 派工機制（Codex）

- **用派工腳本派，不要手打 `codex exec`。** 腳本在 `scripts/dispatch/`：`dispatch.sh` 負責寫 prompt、檢查參數、派出；`wait-any-worker.sh` 等 worker 結束。
  - 實作用 high，審查用 xhigh 加 `-s read-only`。一律加 `--ignore-user-config --disable hooks`。
  - **關掉帳號連上的 App。** `codex exec` 用的是 owner 的 ChatGPT 登入，連上的信箱、日曆、雲端硬碟、GitHub 預設每個 worker 都看得到、用得到，`--ignore-user-config` 關不掉。腳本已經加上 `-c features.apps=false -c features.browser_use=false -c features.browser_use_external=false`；自己寫的程式要叫 `codex exec`，也要加這三個。
  - **不開 fast／priority。** 從開過 fast 的對話 resume，會把 fast 帶回來。
  - 環境裡的金鑰用 `DISPATCH_UNSET_ENV` 拿掉，**金鑰永遠不交給 worker**。
- **每次派工都要掛等待腳本**，等完要看 `exit.txt`。等待腳本吃的是 dispatch 的相對名稱。
- 一條工作線一個 worktree；審查和驗收各用一個獨立的 worktree。不要在別的 session 的 worktree 裡切 branch。
- worker 自己建立的暫存資料夾，結束時要清掉。
- **worker 只寫 brief 指定的報告檔**，不自己另外產生說明、計畫、筆記之類的 Markdown。brief 也要寫明這一條。

## 6. 量測和共用機器

- **共用測試佇列**：重的測試一次一個檔案排隊，檔案之間至少讓出 3 秒，一個 slot 只能有一個驅動程式。破例要主控同意。
- 計時類的驗收要在**安靜時段**跑：事先登記協定，跑不完就修訂協定，**不放寬門檻**。
- **壓力測試的單次操作成本要接近正式環境。** 不然測出來的「沒問題」不能拿來決定正式環境的開關。

## 7. 跟 owner 報告

- **用 owner 的語言。** 先講結論，再講原因。
- **只報兩種東西**：做好了什麼（已驗證），以及要 owner 決定什麼（附建議選項和取捨）。
- **叫人用 owner 看得到的名字**，例如 tmux 視窗標籤，不要用內部代號。
- **要 owner 決定的事一律放進 desk。** 聊天裡只提一句「desk 上有一件等你」。
- **說錯了就直接更正**，並告訴受影響的人。

## 8. 更多

- `reference/desk.md`：desk 的安裝、指令、手機、備份。
- `reference/dispatch-brief.md`、`reference/review-brief.md`：派工和審查的 brief 範本。
- `reference/delegate-subagent.md`：把整件子任務（派 Codex 實作 → 等 → 審查 → 等）交給 sonnet／haiku 的 sub agent，主控只讀結論、做決定。
- `reference/merge-checklist.md`：合併前檢查表和推導測試清單的方法。
- `reference/release.md`：發版。
- `reference/pitfalls.md`：踩過的坑。
