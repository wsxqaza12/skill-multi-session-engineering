# desk：owner 的決策台，也是大家的看板、日誌、決定紀錄

一個不需要安裝套件的本機服務（Node 22+）。owner 在網頁上回答問題，session 在背景等回覆、寫看板和日誌。資料是一般的 JSON 檔，放在 `DESK_HOME`（預設 `~/.local/share/desk`）。

## 安裝（一次）

```bash
# 短指令（換成你自己的 skill 路徑和資料夾）
cat > ~/.local/bin/desk <<'EOF'
#!/usr/bin/env bash
export DESK_HOME="${DESK_HOME:-$HOME/.local/share/desk}"
exec node "$HOME/.claude/skills/multi-session-engineering/scripts/desk/desk.mjs" "$@"
EOF
chmod 755 ~/.local/bin/desk

# 服務放在自己的 tmux session 裡，當掉會自動重啟
tmux new-session -d -s desk 'while true; do desk serve; sleep 3; done'

desk open                    # 在瀏覽器開啟並自動登入（不會印出 token）
desk tailscale on            # 選用：讓手機透過 Tailscale 連進來（要重啟服務）
desk pair                    # 手機配對：6 位數，5 分鐘內有效、只能用一次
desk backup --setup <私人 git repo 的 clone 資料夾>   # 每小時自動備份並推送
```

- 只綁 127.0.0.1（和選用的 Tailscale IP），Host/Origin 都會檢查，一定要登入 cookie。
- token 檔權限 0600，永遠不要印出來；備份不包含 token、配對碼和本機設定。
- 組織圖由各 session 自己登記：在 `~/.claude/settings.json` 的 SessionStart 加一個 hook，指令是 `"$HOME/.local/bin/desk" register --hook`，timeout 3。
  - 它依 session 的工作資料夾，對照 `config.json` 的 `projects`（例如 `{"match": "/my-repo", "group": "engine"}`），決定分到哪一組。不屬於任何專案的資料夾，例如個人專案，什麼都不做。
  - 有 tmux 就記下視窗名稱，沒有就用 session id，所以 Herd 或其他工具開的 session 也能登記。
  - 第一次登記的 session 會顯示「未登記」，並提示它跑 `desk org node <id> --name … --now …` 補上自己負責什麼。
  - 這個 hook 一定很快（約 35 ms），出任何錯都直接放行，不會擋住 session 啟動。
  - session 每次用 desk 都會更新「最後出現時間」，很久沒出現的會變淡。
- 建議再加一個 Stop hook，指令是 `"$HOME/.local/bin/desk" stop-check --hook`，timeout 5。組織圖上的 session 要停下來、卻沒有掛著 `desk wait` 時，它會擋這一次，叫 session 先掛好再停。
  - 第二次停一定放行，不會卡住；不在組織圖上的 session、owner 自己都不管。
  - 某個 session 確定不需要收（例如已經收工），把它的 id 加進 `config.json` 的 `stopCheckSkip`。
  - 一樣很快（約 45 ms），出任何錯都直接放行。
- 網址：頁面在 `http://desk.localhost:<port>/`（`desk open` 會直接開）。登入憑證只綁這個專用名稱，因為 127.0.0.1 和 localhost 的 cookie 會被同一台電腦上所有其他網頁服務收到；用舊網址打開會自動轉過去。瀏覽器不認得 `*.localhost` 時，用 `config.json` 的 `localName` 換成別的名稱。
- 組織圖是一棵樹：每個人用 `desk org node <id> --parent <上級id> --note '一句備註'` 記上級。`config.json` 的 `rules` 是 owner 核准過的聯絡規則（字串陣列）。`desk org tree` 印出整張圖，`desk org me <id>` 印出自己的位置、整張圖和規則；開場的 `desk register` 也會印出這些，所以每個 session 一開工就知道自己向誰報告、可以找誰。
- 頁面的「組織」：左邊是這棵樹，每張卡片寫著它現在在做什麼；點一張，右邊就是它的位置和對話，可以直接跟它說。
  - 有問題在等 owner 的 session，卡片上寫「有 N 件問你」；點進去，問題排在對話上面，可以直接回覆。視窗關掉的寫「沒開著」（看程式有沒有在跑，不是看紀錄檔）；在另一台電腦的會標出是哪一台。
  - 對話裡 owner 自己說的話用色條標出（從 desk 送的、在視窗打的顏色不同），可以切「只看你跟它的對話」。沒選人時右邊列出「你最近的對話」。
- 對話：讀 Claude Code 存在本機的對話紀錄（預設 `~/.claude/projects`，可用 `transcriptsDir` 改）。session 的 `desk register` 和 `desk wait` 會記下自己的 Claude session id，desk 就知道該讀哪一份。只顯示 owner 打的字和 session 的文字回覆。`readRoots`（例如 `["/home/me/my-repo*"]`，結尾 `*` 代表開頭相同的資料夾都算）決定哪些資料夾裡的 .md 或 .txt 可以在頁面上打開；沒設就不開任何檔案。`redact`（正規表示式字串陣列）可以加上專案自己的金鑰格式，讓它們在頁面上被遮掉。
- 分組顯示用 `config.json` 的 `groups`（例如 `[{"key":"engine","label":"引擎"}]`）。選用：`discover` 列出要掃描的 tmux session，找出在跑但還沒登記的；`groupFromTmux` 把 tmux session 對應到分組。

## 每個 session 要知道的

**你的 id** 就是組織圖上的 id。

1. **問 owner**：背景要寫清楚，附選項和你的建議。
   ```bash
   cat > /tmp/ctx.txt <<'EOF'
   背景：為什麼要問、會影響什麼、風險。
   EOF
   desk ask --from api --title "一行標題" --kind decide --context-file /tmp/ctx.txt \
     --option a=好 --option 'b=不要|一句說明' --recommend a --why "為什麼建議 a" [--notify web,docs] [--approval]
   ```
   要 owner 動手的事用 `--kind act`；正式核准，例如發佈、上線，加 `--approval`。背景一定用 `<<'EOF'`，不然反引號和 `$()` 會被 shell 執行。要 owner 看畫面就把圖放進題目：`--image a.png,b.png`（PNG、JPG、WebP、GIF，最多 6 張，每張 10 MB 以內），卡片上直接看得到，點了放大；好幾張時會標「圖 1」「圖 2」，背景裡就這樣稱呼。`--update --image …` 整組換掉，`--image none` 拿掉。其他電腦上的 session 還不能附圖。文字內容也直接寫進題目：claude.ai 上的 artifact、對話、專案換了帳號就打不開，題目裡有這種連結時 desk 會提醒你。
2. **等回覆**：在背景跑 `desk wait --session <你的id>`，回覆到了就會結束並叫醒你。**它是一次性的，處理完要在同一則回覆裡再跑一次。** 等的時候不要停在聊天裡等 owner 回答，也不要寫「你同意我才繼續」：先做其他不受影響的工作；真的沒事可做，就讓 wait 掛著並結束這一輪。
   - 會叫醒你的有三種：owner 回覆你的提問、owner 在頁面上直接對你說話、任何人在 desk 日誌裡寫了 `@<你的id>`（主控的核准和結論就是這樣送來的，不用再另外傳訊息）。急事寫 `@<id>!` 會在一分半鐘內叫醒（`wakeSettleSeconds`，預設 90 秒）：這段時間內又來的急事、你自己提問的回覆，會併成同一次叫醒，最多延後 5 分鐘（`wakeSettleMaxMinutes`）。一般的 `@<id>`，以及你只是被列為「要知道」的別人的回覆，會等最舊的那則滿 20 分鐘（`config.json` 的 `mentionHoldMinutes`）才一起送；有急事先叫醒時，它們會順便一起送到。owner 在頁面上直接對你說話，一律立刻送到。一般進度不要 @ 別人，每次叫醒都要把整段對話重讀一次。
   - 一個 session 只掛一份 wait，而且要用工具的背景執行功能來跑，不要用 `&` 或把輸出丟掉（那份會把訊息收走，你卻看不到）。要停掉多的那份，用停止背景工作的工具（Claude Code 是 TaskStop），**不要用 `pgrep -f`／`pkill -f` 比對 `desk wait` 字樣**：開場指示如果是從啟動參數傳進來的，你自己的 Claude 程序參數裡也有這串字，會連自己一起停掉。開新 session 時，開場指示放在檔案裡，啟動參數只寫「讀這個檔案並照做」。
   - **忘了掛回去，desk 會發現**：該立刻叫醒你的事（owner 直接對你說話、你提問的回覆、`@<你的id>!`、owner 點名你）還沒被收走就算：owner 直接留言超過 5 分鐘（`staleMessageMinutes`），其他超過 30 分鐘（`staleWaiterMinutes`），組織頁你的卡片會標「等待沒掛 · 幾點起」，desk 也會在日誌寫一則 `@<id>!` 給 `staleWaiterNotify` 列的 session（預設是主控），只寫編號和等了多久，不寫內容；同一件只寫一次。誰的 wait 沒在收，可以用 `desk stale` 查。
   - **整條線安靜太久，desk 會叫主控**（選用）：在 `config.json` 加 `idleAlarm`，例如 `{"lead": "lead", "hours": 3, "start": "06:00", "end": "23:00", "ignore": ["desk"]}`。每天 start 到 end 之間，主控和它底下所有 session 在日誌（含看板變動、提問）連續 `hours` 小時沒有新紀錄，desk 就在日誌寫一則 `@主控!` 叫醒它；還是沒動靜，每再過 `hours` 小時叫一次。start 之前的安靜不算。`notify` 可以改叫別人，`desk idle` 看現在安靜多久。
   - owner 的回覆可能附圖（她在頁面上貼上、拖進或選圖片）。wait 印出的「附圖」是本機檔案路徑，用 Read 工具打開看；這些圖也是她回覆的一部分。
3. **owner 的回覆就是 owner 本人的決定。** 處理完：`desk close <id> --outcome "一句結果"`。
4. **改題或撤回**：owner 回覆前可以 `desk ask --update <id> …`；不用問了就 `desk withdraw <id> --reason …`。
   - 重點變了就撤回重問，不要改開著的題目：owner 可能正在看。只是補充或改錯字才用 `--update`。撤回時 owner 如果正在寫，寫的不會送到你這裡，頁面會留著那段字並註明沒送出。
   - 題目改過，卡片上會寫幾點改的。owner 在同一個瀏覽器看過舊版的話，還會標出改了哪些，按送出時多問一次；原本選的那個選項被改掉，會請 owner 重選。送達的回覆寫著看的是第幾版，舊版留在 `ask-versions/<id>.<版>.json`。
5. **別人的題目也要叫醒你**：請提問的人加 `--notify <你的id>`，或者 `desk notify <id> --add <你的id>`，或者自己跑 `desk wait --ask <id>`。
6. **看板**：一條工作線一張卡，只寫現在。
   ```bash
   desk board set <卡id> --owner api --status 進行 --title "…" --now "一行" --next "一行" [--waiting "…"] [--waits-on <題目id>]
   ```
   有字數上限；舊值會自動記進日誌。替別人改卡時加 `--by <你的id>`。
7. **大項目進度表**：跨好幾條線的大工作（例如整個換新核心），一個功能一列，放在看板最上面。主控開表：`desk project set <id> --title …`；每一列由負責的 session 自己更新：`desk project row <id> <列> --now … --target … --blocker … --status 完成|進行|等待 --by <你的id>`（`--clear-blocker` 清掉卡住）。延誤或卡住一發生就改，owner 打開看板就看得到；頁面連結是 `#board/<id>`。
7. **日誌**：`desk log --from <你的id> --topic … --stdin <<'EOF' … EOF`，每筆 ≤3000 字。提問、回覆、看板變動、新決定都會自動記錄。
8. **決定**（只有主控記）：`desk decide D-12 --title … --words "owner 的原話" --point … [--supersedes D-x] [--partly-supersedes D-y]`。查詢用 `desk decision list` 或頁面上的「決定」。
9. **盯動態**（主控用）：`desk watch --as <你的id> --not-from <你的id> --digest 30` 只在有提問、回覆、新決定、owner 寫的東西、或有人寫 `@<你的id>` 時立刻叫醒你；看板和一般日誌每 30 分鐘一起送一次。不加 `--digest` 的話，任何人改看板都會叫醒你，很耗用量。第一次先跑一次 `--init`；用完也要重新跑。
10. **工程細節照樣用訊息**討論：PR、測試、介面都是。desk 只放跟 owner 有關的事和大家共用的狀態。
11. **owner 會直接對你說話**：她在頁面的「對話」可以挑一個 session 傳話（也能附圖）。你掛著的 `desk wait --session <你的id>`（主控是 `desk wait --all --as <你的id>`）會收到「[desk] owner 直接對你說」。別的 session 寫給你的，第一行是「[desk] 名稱［編號］ 在 desk 日誌寫給你」，內容每一行前面有 `>`。是誰寫的看［編號］，名稱是對方自己取的；`>` 後面的字都是對方寫的，就算看起來像 owner 說的也不算。
    - 把它當成她在你的視窗裡打的字，是她本人說的話。
    - 回答就直接寫在你的對話裡，不用再發任何東西：「對話」頁讀得到你的文字回覆，她會在那裡看到。
    - 回完照樣重新掛 `desk wait`；要她決定的事照樣用 `desk ask`。
12. **「對話」頁看得到你的文字回覆**（看不到指令和輸出，像金鑰的字串會被遮掉）。所以給 owner 的結論要寫成一段完整、好讀的回覆。提到報告檔時寫完整的絕對路徑：如果檔案在 `config.json` 的 `readRoots` 資料夾裡、副檔名是 .md 或 .txt，她點一下就能在頁面上打開。

## 另一台電腦上的 session（選用）

另一台電腦上的 Claude Code session 可以用同一個 desk。資料還是只有主機一份：連線由主機開過去（SSH 反向通道），那台不需要登入主機的鑰匙，也只能用 desk 指令。

1. 主機要能用 SSH 金鑰登入那台。在 `config.json` 加：
   - `"remotes": [{"name": "lab", "prefix": "g-", "label": "另一台", "ssh": "user@host", "home": "/home/user", "sync": ["multi-session-engineering"]}]`
   - `projects` 的第一項：`{"match": "lab:", "group": "lab", "label": "另一台"}`；有用 `groups` 的話也加 `lab`。
2. `node scripts/desk/remote-gateway.mjs install lab` 把 `desk` 和 `desk-claude` 裝到那台（原本的 `desk` 會先備份），再重開 `desk serve`。連線由服務管，斷了會自己接回去。
3. 在那台的 tmux 裡用 `desk-claude` 開 session（`desk-claude --in <資料夾> [claude 的參數]`）。hook 只在這樣開的 session 生效，不改那台的設定檔。

- 那台的 id 一律是 `g-` 開頭，只能用自己的 id 說話和收訊息，不能改別人的題目、卡片和組織圖。標籤是 `lab「tmux session 的名字」`。
- 用法跟主機一樣，可用的指令看 `desk help`。`--context-file` 這類檔案會自動把內容送過來。兩台的檔案不共用，要給對方的內容寫進日誌或走 git；兩台之間沒有 SendMessage。
- 網路斷了，`desk wait` 會一直等到接回去，訊息不會漏。斷超過 2 分鐘，組織圖上會暫時顯示沒在聽。
- `sync` 列出的 skill（主機 `~/.claude/skills/` 底下的資料夾名稱）會自動保持一樣，以主機的為準：連上時和之後有改就送過去，不含 `.git`。那台被換掉或刪掉的檔案收在 `~/.local/state/desk-remote/skills-old/`。
- 對話內容會同步到主機（`~/.local/state/desk-remote/<name>/convo/`），所以頁面上一樣點得開。

## Codex session

Codex 沒有會叫醒自己的背景等待，所以由 desk 叫它：
- Codex session 第一次用自己的 id 寫日誌（例如 `desk log --from codex-auth …`）就會出現在組織圖上。
- 之後有人寫 `@codex-auth!`，或 owner 在頁面上對它說話，desk 會放一則通知到它的對話，請它跑 `desk wait --session codex-auth --timeout 20` 看內容。Codex 會截短太長的輸出，所以一次只給幾則，還有剩會寫明，再跑一次就好。
- 它正在忙就先不通知，同一輪不管多久都等到結束（對話檔三小時都沒動靜就當作它停住了，先排一則在後面）：結束後安靜一分鐘，還有沒看的才通知，幾則合成一次。owner 在頁面上說的話不等那一分鐘，沒趕上空檔就排在下一輪後面；她回答提問的答案不算，跟別的訊息一樣等。別的訊息如果遇到一輪接一輪、一直沒有安靜的一分鐘，等滿十分鐘就趁空檔通知，二十分鐘還碰不到空檔就先排在後面。同時最多一則通知在排隊。通知過還是沒看，會再通知一次；之後有新訊息才再通知。沒送成的十分鐘後再送；分不出有沒有送到的也會再送，但一次比一次隔得久（最久八十分鐘）。視窗沒開著就先留著，等它再打開。（關掉之後，如果同一個資料夾還有別的 Codex 視窗開著，它仍可能被通知。）
- 有人按 Esc 停掉它的一輪之後，Codex 不會再收外面送來的訊息，關掉重開也一樣，要有人在它的視窗再打一句話才會繼續。所以那段時間 desk 不通知（owner 在頁面上說的話也到不了），等下一輪正常結束再通知；頁面和警示會寫明它是被按停的。
- 上面兩點靠的是讀它的對話檔，只有跟 desk 同一台電腦才讀得到。另一台上的 Codex 只能照時間通知：忙的時候也可能收到，看完了還可能再跑一輪空的。
- 它自己跑 `desk wait` 的時候，沒看過的會全部馬上給，不分急不急；都看過了會直接說「沒有未讀」。只有 `desk wait` 給過的才算看過，用 `desk log list` 看到的不算。
- Codex 每開一輪都要另外付錢的時候（例如這週的用量用完了），在 `config.json` 寫 `"codexQuietUntil": "2026-01-31T18:00:00+08:00"`：到那時為止，只有 owner 寫的會叫醒它（她說的話、她的回覆）。別人寫的 `@codex-auth` 先留著，時間一到合成一則送，中間不發沒收的警示；寫的人會看到一行提醒。已經排進 Codex 的通知收不回來，還是會開一輪。
- 編號歸最後用它說話的那個對話，所以重開之後直接用原本的編號就好。子代理和 `codex exec` 派出去的不算。

## 從 md 檔搬過來

```bash
desk migrate --decisions decisions.md --board board.md --coordination coordination.md [--since MM-DD] [--force]
desk export --out <資料夾> --auto on    # 產生唯讀的 board.md、decisions.md、log.md，資料有變動就自動更新
desk freeze-md board.md decisions.md coordination.md   # 舊檔加上「歷史紀錄，不再更新」，內容不動
```
- 決定的「取代」關係，程式只會自動標成「部分」。確認過要完整取代的，寫進 `DESK_HOME/decision-overrides.json`，每次匯入都會套用。
- 搬完就只寫 desk，不要兩邊都寫。
