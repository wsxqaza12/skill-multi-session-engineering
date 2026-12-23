<div align="center">

# multi-session-engineering

**一個人帶好幾個 Claude Code session 和一群 Codex worker 做工程，<br>你只要在一個頁面上做決定。**

A Claude Code skill for running several Claude Code sessions and Codex workers in parallel,<br>with one local page where the owner makes every decision.

[![License: MIT](https://img.shields.io/badge/license-MIT-3b5b45.svg)](LICENSE)
![Claude Code skill](https://img.shields.io/badge/Claude%20Code-skill-c2410c.svg)
![Node 22+](https://img.shields.io/badge/node-22%2B-3c873a.svg)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-555555.svg)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/desk-home-dark.webp">
  <img alt="desk 的「等你處理」頁：各 session 的提問一題一張卡，附背景、建議和選項" src="docs/images/desk-home-light.webp">
</picture>
<p align="center"><sub>desk 的首頁：各 session 問你的事，一題一張卡，點一下就送出。畫面裡是示範用的假資料。</sub></p>

## 為什麼要這個

同時開很多 session，很快會遇到三個問題：

| 問題 | 這個 skill 的做法 |
|---|---|
| 每個 session 都在問你，你得在視窗之間切來切去 | 所有提問集中在 desk，一題一張卡，附背景、選項和建議。你送出回覆，提問的 session 約一分半後被叫醒（連續回好幾題會併成一次） |
| 平行做得快，品質卻往下掉 | 每份改動走同一條流程，由非作者審查，只有 P0/P1 擋合併，修正輪有上限 |
| 對話一長，之前的決定就忘了 | 你的決定照抄原話、編號保存；要改就新增一條，寫明取代哪一條 |

這套做法是 2026 年 10 月到 12 月在 [Cairn](https://github.com/Cairn-ink/cairn-memory) 記憶引擎和它的產品上每天實際跑出來的，規則都是踩過坑之後才寫進來。

## 怎麼運作

```mermaid
flowchart LR
  O["你（owner）<br>只做決定"] <-->|提問、回覆| D["desk<br>本機決策台"]
  D <-->|看板、日誌、決定| L["主控 session<br>拆工作、驗收、合併"]
  L --> A["工作線 A"]
  L --> B["工作線 B"]
  L --> C["工作線 C"]
  A --> W["Codex worker<br>實作和審查"]
  B --> W
  C --> W
```

一個主控直接帶 3 到 5 條工作線，超過就往下分一層。主控不寫程式；工作線負責設計、派工、審查和驗收；Codex worker 負責實作。每份改動都走這條路：

```mermaid
flowchart LR
  s1["派工"] --> s2["非作者審查"] --> s3["修正<br>只修 P0/P1"] --> s4["推導測試清單<br>並全部跑完"] --> s5["CI"] --> s6["主控合併"]
```

## desk 長什麼樣子

desk 是 `scripts/desk` 裡一個零相依的 Node 服務，跑在你自己的電腦上，只綁 127.0.0.1，也可以選擇讓手機透過 Tailscale 連進來。session 在背景掛著 `desk wait`，你一回覆就叫醒它。

### 組織：誰向誰報告、誰在等你

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/desk-org-dark.webp">
  <img alt="desk 的組織頁：左邊是組織圖，有提問的 session 用紅框標出；右邊是選中 session 的提問和對話" src="docs/images/desk-org-light.webp">
</picture>

在等你回覆的 session 會用紅框標出來，點進去就能直接回答，旁邊是你跟它的對話。

### 看板：大項目一個功能一列

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/desk-board-dark.webp">
  <img alt="desk 的看板頁：新版上線的功能進度表，分成兩區，每列有現在狀態、目標日期、負責人和卡住的原因" src="docs/images/desk-board-light.webp">
</picture>

每條線自己更新自己那一列。卡住的列會標出原因，你一眼就知道哪裡在等你。

### 第二台電腦和 Codex，也用同一個 desk

- **另一台電腦上的 session**：這台主動用 SSH 連過去。那台只有一個 `desk` 指令，拿不到登入這台的鑰匙，其他指令一律擋下。那邊的 session 會自己出現在組織圖上，你看得到對話，也能直接跟它說話。斷線會自己接回，訊息不會漏。
- **Codex session**：有人找它，desk 就放一則通知到它的對話，請它來看。

做法見 [reference/desk.md](reference/desk.md) 的「另一台電腦上的 session」和「Codex session」。

## 快速開始

**1. 安裝 skill**

```bash
git clone https://github.com/wsxqaza12/skill-multi-session-engineering ~/.claude/skills/multi-session-engineering
```

**2. 設定 desk**

照 [reference/desk.md](reference/desk.md) 的「安裝」一節做一次：建一個 `desk` 短指令、讓服務常駐，然後 `desk open` 打開頁面。

**3. 開始分工**

在 Claude Code 裡說「照我們的協作方式，把這個專案分成三條線」。說「開 session 分工」「派 worker」「任務板」「desk」也會用到這個 skill。

## 幾條硬規則

- **只有你本人說的話算核准。** 別的 session 轉述的不算，要你在 desk 上親自回答。
- **問完不停下來等。** session 在 desk 上問完，就在背景掛著等回覆，先做不受影響的事。
- **修正超過 3 輪、卡住超過半天，就交給主控決定**：換做法、縮小範圍或停掉。
- **推之前，測試清單要從改動推導出來，並且全部跑完**，回報「N 個／共 M 個」和每個檔案的 exit code。
- **舊的測試只有你能放行。** 改到既有測試的斷言、過濾或參數，都要你本人同意。
- **糾正 AI 之後，先問能不能寫成檢查。** 寫成 lint、測試或 hook，犯錯當下就會被擋，不用每次提醒。
- **金鑰永遠不交給 worker。**

## 需要

- Claude Code
- Node 22 以上（desk 用）
- tmux（建議：讓 desk 服務常駐，組織圖也會顯示各 session 的視窗名稱；沒有 tmux 就用 session id）
- Codex CLI（派 worker 用；不派 Codex 也能只用 desk 和協作規則）

## 檔案

| 檔案 | 內容 |
|---|---|
| [`SKILL.md`](SKILL.md) | 協作方式本身：組織、溝通、流水線、硬上限 |
| [`reference/desk.md`](reference/desk.md) | desk 的安裝和每個指令 |
| [`reference/dispatch-brief.md`](reference/dispatch-brief.md)、[`reference/review-brief.md`](reference/review-brief.md) | 派工和審查的 brief 範本 |
| [`reference/delegate-subagent.md`](reference/delegate-subagent.md) | 把「派工、等待、審查」整段交給便宜的 sub agent，只讀結論 |
| [`reference/merge-checklist.md`](reference/merge-checklist.md)、[`reference/release.md`](reference/release.md) | 合併和發版前的檢查 |
| [`reference/pitfalls.md`](reference/pitfalls.md) | 踩過的坑：exit code、heredoc、反引號、等待腳本等 |
| [`scripts/desk/`](scripts/desk) | desk 服務和網頁 |
| [`scripts/dispatch/`](scripts/dispatch) | 派 Codex worker、等任何一個結束 |

## English

This skill lets one person run engineering with several Claude Code sessions and Codex workers at once. A lead session splits the work into 3 to 5 lines; each line designs, dispatches Codex workers, reviews and verifies; every change goes through a non-author review, a capped fix round, a derived test run and CI before the lead merges it. The owner answers everything on **desk**, a zero-dependency local web page: each question is one card with context, options and a recommendation, and the session that asked wakes up about 90 seconds after the answer (several answers in a row become one wake-up). Decisions are kept verbatim and numbered, so they survive long conversations.

Sessions on a second computer can use the same desk over SSH: that machine gets no key to yours and can run desk commands only.

Install with the `git clone` line above, then set up desk with [reference/desk.md](reference/desk.md). The docs are in Traditional Chinese.

## 授權

[MIT](LICENSE)
