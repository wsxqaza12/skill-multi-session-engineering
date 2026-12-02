# multi-session-engineering

一個 Claude Code skill：用多個 Claude Code session 加 Codex worker 平行做工程，同時不犧牲品質。2026 年 10 月到 12 月在 [Cairn](https://github.com/Cairn-ink/cairn-memory) 記憶引擎和它的產品上每天實際使用，規則和工具都是踩過坑之後才寫進來的。

A Claude Code skill for parallel engineering with several Claude Code sessions and Codex workers, without giving up review quality. Used daily from October to December 2026 on the Cairn memory engine. The docs are in Traditional Chinese.

## 內容重點
- **組織**：一個主控帶 3–5 條工作線，超過就往下分一層。主控不做實作。
- **desk**：本機的決策台（`scripts/desk`，Node、零相依）。owner 在網頁上回答問題，回覆幾秒內就叫醒提問的 session。看板、日誌、決定紀錄、組織圖、各 session 的對話也都在 desk 上，有字數上限，不會長成流水帳。
- **品質**：每份改動都經非作者審查，只有 P0/P1 擋合併。修正輪有上限。推之前要推導測試清單並跑完。合併前有檢查表。
- **派工**：`scripts/dispatch` 負責派 Codex worker 和等待；派工和審查各有 brief 範本。也可以把「派工、等待、審查」整段交給便宜的 sub agent，只讀它的結論。
- **決定**：owner 的原話照抄；要改就新增一條取代。
- **踩過的坑**：exit code、heredoc、反引號、等待腳本、封閉驗證器、壓力測試成本等。

## 需要
- Claude Code
- Node 22 以上（desk 用）
- tmux（建議：讓 desk 服務常駐，組織圖也會顯示各 session 的視窗名稱；沒有 tmux 就用 session id）
- Codex CLI（派 worker 用；不派 Codex 也能只用 desk 和協作規則）

## 安裝
```bash
git clone https://github.com/wsxqaza12/skill-multi-session-engineering ~/.claude/skills/multi-session-engineering
```
Claude Code 會自動載入。說「照我們的協作方式」「開 session 分工」「派 worker」「任務板」時就會用到。

desk 的短指令、常駐服務、手機配對、自動備份和 SessionStart hook，照 [reference/desk.md](reference/desk.md) 的「安裝」一節設定一次。

## 檔案
| 檔案 | 內容 |
|---|---|
| `SKILL.md` | 協作方式本身：組織、流程、硬性上限 |
| `reference/desk.md` | desk 的安裝和每個指令 |
| `reference/dispatch-brief.md`、`reference/review-brief.md` | 派工和審查的 brief 範本 |
| `reference/delegate-subagent.md` | 把一整段派工交給 sub agent |
| `reference/merge-checklist.md`、`reference/release.md` | 合併和發版前的檢查 |
| `reference/pitfalls.md` | 踩過的坑 |
| `scripts/desk/` | desk 服務和網頁 |
| `scripts/dispatch/` | 派 Codex worker、等任何一個結束 |

## 授權
MIT
