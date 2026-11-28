# 組態參數辭典

本文件提供 AIr-Friends 的常用組態參數與對應環境變數，型別定義於 `src/types/config.ts`，環境變數對應表定義於 `src/utils/env.ts`。

---

## 核心組態欄位與環境變數

| YAML 欄位路徑 | 環境變數名稱 | 預設值 | 說明 |
| :--- | :--- | :--- | :--- |
| `platforms.discord.enabled` | `DISCORD_ENABLED` | `false` | 是否啟用 Discord 平台 |
| `platforms.discord.token` | `DISCORD_TOKEN` | `""` | Discord Bot Token |
| `platforms.discord.spontaneousPost.enabled` | `DISCORD_SPONTANEOUS_ENABLED` | `false` | 是否啟用 Discord 自發貼文 |
| `platforms.discord.channelLurk.enabled` | `DISCORD_CHANNEL_LURK_ENABLED` | `false` | 是否啟用 Discord 頻道潛水 |
| `platforms.misskey.enabled` | `MISSKEY_ENABLED` | `false` | 是否啟用 Misskey 平台 |
| `platforms.misskey.host` | `MISSKEY_HOST` | `""` | Misskey 執行個體主機名稱 |
| `platforms.misskey.token` | `MISSKEY_TOKEN` | `""` | Misskey 存取權杖 |
| `platforms.misskey.spontaneousPost.enabled` | `MISSKEY_SPONTANEOUS_ENABLED` | `false` | 是否啟用 Misskey 自發貼文 |
| `agent.model` | `AGENT_MODEL` | 必填 | 預設主要大型語言模型 |
| `agent.defaultAgentType` | `AGENT_DEFAULT_TYPE` | `"opencode"` | 代理人引擎類型 (`opencode` 或 `omp`) |
| `agent.reasoningEffort` | `AGENT_REASONING_EFFORT` | `"default"` | 推理思考強度 (`default`、`none`、`low`、`medium`、`high`、`xhigh`、`max`) |
| `agent.skillsDir` | `AGENT_SKILLS_DIR` | `"skills"` | 受信任的技能根目錄 |
| `agent.tokenLimit` | 無 | `20000` | 對話脈絡 Token 上限 |
| `agent.openRouterApiKey` | `OPENROUTER_API_KEY` | `""` | OpenRouter API 金鑰 |
| `agent.geminiApiKey` | `GEMINI_API_KEY` | `""` | Google Gemini API 金鑰 |
| `agent.opencodeApiKey` | `OPENCODE_API_KEY` | `""` | OpenCode CLI API 金鑰 |
| `agent.sandbox.filesystemConfinement` | `AGENT_SANDBOX_FILESYSTEM_CONFINEMENT` | `false` | 是否以 bwrap 隔離檔案系統（需環境支援，失敗時嚴格中斷啟動） |
| `replyPolicy` | `REPLY_POLICY` | `"channels"` | 全域回覆政策模式 (`all`、`public`、`channels`) |
| `channels` | `CHANNELS` | `[]` | 頻道與帳號存取控制清單（JSON 陣列字串） |
| `identities` | `IDENTITIES` | `[]` | 身分群組清單（JSON 陣列字串）：將同一人的多個平台帳號歸為一組，供記憶回想跨帳號連結；帳號會正規化為 `{platform}/{userId}` |
| `rateLimit.enabled` | `RATE_LIMIT_ENABLED` | `false` | 是否啟用頻率限制 |
| `rateLimit.maxRequestsPerWindow` | `RATE_LIMIT_MAX_REQUESTS_PER_WINDOW` | `10` | 單一視窗每使用者最大請求數 |
| `rateLimit.windowMs` | `RATE_LIMIT_WINDOW_MS` | `600000` | 滑動視窗時間（毫秒，預設 10 分鐘） |
| `rateLimit.cooldownMs` | `RATE_LIMIT_COOLDOWN_MS` | `600000` | 超標冷卻時間（毫秒，預設 10 分鐘） |
| `dashboard.enabled` | `DASHBOARD_ENABLED` | `false` | 是否啟用 Web 儀表板 |
| `dashboard.port` | `DASHBOARD_PORT` | `8090` | 儀表板 HTTP 連接埠 |
| `dashboard.host` | `DASHBOARD_HOST` | `"127.0.0.1"` | 儀表板綁定位址 |
| `dashboard.passphrase` | `DASHBOARD_PASSPHRASE` | `""` | 儀表板登入密碼（啟用時至少 16 字元） |
| `dashboard.behindHttpsProxy` | `DASHBOARD_BEHIND_HTTPS_PROXY` | `false` | 是否在反向代理後方（為 Cookie 加上 Secure） |
| `dashboard.trustedProxies` | `DASHBOARD_TRUSTED_PROXIES` | `[]` | 信任 `X-Forwarded-For` 的代理位址 |
| `memory.recentMessageLimit` | 無 | `20` | 對話脈絡包含的近期訊息則數 |
| `memory.workingTierLimit` | 無 | `20` | 工作層記憶載入上限 |
| `memory.channelWritePolicy` | 無 | `"sessions"` | 頻道記憶寫入政策 (`sessions` 或 `curated`) |
| `memory.recall.fastRecallEnabled` | 無 | `true` | 是否啟用快速回想檢索 |
| `selfResearch.enabled` | `SELF_RESEARCH_ENABLED` | `false` | 是否啟用自主研究 |
| `selfResearch.model` | `SELF_RESEARCH_MODEL` | `""` | 自主研究專屬模型 |
| `selfResearch.verifyCompletion` | `SELF_RESEARCH_VERIFY_COMPLETION` | `true` | 是否驗證研究筆記已產生 |
| `memoryMaintenance.enabled` | `MEMORY_MAINTENANCE_ENABLED` | `false` | 是否啟用背景記憶維護 |
| `reminders.enabled` | `REMINDERS_ENABLED` | `false` | 是否啟用定時提醒 |
| `gitBackup.enabled` | `GIT_BACKUP_ENABLED` | `false` | 是否啟用 Git 自動備份 |
| `gitBackup.remoteUrl` | `GIT_BACKUP_REMOTE_URL` | `""` | 遠端 Git 儲存庫 URL (HTTPS) |
| `audit.enabled` | `AUDIT_ENABLED` | `false` | 是否啟用 JSONL 稽核日誌 |
| `audit.retentionDays` | `AUDIT_RETENTION_DAYS` | `7` | 稽核日誌保留天數 |
| `metrics.enabled` | `METRICS_ENABLED` | `false` | 是否啟用 Prometheus `/metrics` 端點 |
| `metrics.path` | `METRICS_PATH` | `"/metrics"` | 度量指標端點路徑 |
| `health.port` | `HEALTH_PORT` | `8080` | 健康檢查 HTTP 連接埠 |
| `logging.level` | `LOG_LEVEL` | `"INFO"` | 系統日誌等級 (`DEBUG`、`INFO`、`WARN`、`ERROR`、`FATAL`) |
| `skills.outboundLint.checks` | `AGENT_OUTBOUND_LINT_CHECKS` | 未設定（僅內建） | 額外檢查器的絕對路徑有序清單；三個內建檢查器永遠啟用，可來自 YAML、環境變數或 Helm 值 `outboundLintChecks` |

電子郵件平台的完整欄位與環境變數對照（`platforms.email.*` 與 `EMAIL_*`）請參閱 [電子郵件平台部署與維運](../admin/email-platform.md)。

其餘環境變數（沙盒、Shared Process、GELF、Send-file 等）請參閱 `src/utils/env.ts` 的 `ENV_MAPPINGS`，該表是環境變數對應的單一來源。

## 出站訊息檢查

`skills.outboundLint.checks` 只選取額外檢查器。三個內建檢查器（寫作風格、中文內容寫作、繁簡轉換）由受保護的 `/opt/air/outbound-lint` 安裝提供，永遠在 Discord 與 Misskey 的 send-reply、edit-reply 與 send-file 圖說送出前執行。清單可以來自三個地方：YAML 設定檔、`AGENT_OUTBOUND_LINT_CHECKS` 環境變數（內容為絕對路徑的 JSON 陣列），以及 Helm 值 `outboundLintChecks`（由 chart 轉成同一個環境變數）。環境變數在 YAML 之後套用，因此環境變數或 Helm 值會覆寫 YAML 的內容。省略整個區段或 `checks` 鍵時只保留內建檢查器。

內建檢查器依固定順序逐項執行，全部結束後才同時啟動額外檢查器；兩階段共用同一個 5,000 ms 期限。回報順序為內建優先，再依額外檢查器的設定順序，第一個數字非零結束碼決定 `exitCode`。清單若出現三個內建檢查器的歷史路徑 `/home/air/.agents/skills/...` 或受保護路徑 `/opt/air/outbound-lint/...`，這些完全相同的字串會被忽略，不會重複執行。環境變數的 JSON 格式錯誤，或內容不是陣列（`null` 除外）時，啟動會直接失敗並指名 `AGENT_OUTBOUND_LINT_CHECKS`，不會默默停用檢查。

內建檢查器只使用受保護安裝的腳本與資料，並以 `/usr/bin/bash` 或 `/usr/bin/python3 -I` 直接啟動，不繼承代理程式或服務的 `PATH`。額外檢查器以空環境、無 shell 的方式啟動：路徑結尾為 `.py` 時傳入 `--check <payloadPath>`，結尾為 `/chinese-traditional-conversion/scripts/convert.py` 的檢查器另收到 `--lint-report` 與適用的 `--accept-review`，其他副檔名一律傳入 `<payloadPath>`。額外檢查器需要絕對路徑的解譯器與工具路徑，因為子程序環境不帶 `PATH`。無效 UTF-8 會在啟動任何檢查器前以 `SKILL_OUTBOUND_PAYLOAD_INVALID` 拒絕。
