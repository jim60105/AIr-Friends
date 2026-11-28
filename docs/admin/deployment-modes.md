# 部署模式指引

AIr-Friends 支援容器化與本機 systemd 服務兩種常見的生產部署方式。

---

## 1. 容器部署模式（Podman 與 Docker）

### Podman Compose 部署

專案根目錄附帶 `compose.yml`，映像檔以非 root 使用者身分執行（`user: "1000:0"`），並丟棄所有能力、禁止提權。主要設定如下。

```yaml
services:
  air-friends:
    image: ghcr.io/jim60105/air-friends:latest
    build:
      context: .
      dockerfile: Containerfile
      target: final
    user: "1000:0"
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    env_file:
      - .env
    volumes:
      - data:/app/data   # 內含 workspaces/ 與 agent-workspace/

volumes:
  data:
```

`compose.yml` 預設不對外發布任何連接埠。若要從主機存取 Web 儀表板或健康檢查端點，請在服務下自行加入連接埠對應，例如 `ports: ["127.0.0.1:8090:8090"]`。

### 無根容器模式（Rootless Podman）

在權限受限的主機上可以改用 Rootless Podman 部署，容器行程完全在非 root 使用者權限下執行。F12 檔案系統沙盒（`AGENT_SANDBOX_FILESYSTEM_CONFINEMENT`）無法在無根 Podman 中驗證，因為 bwrap 需在巢狀使用者命名空間內重新掛載 `/proc`，此動作必然失敗。啟用前請以 `scripts/probe-sandbox-caps.sh` 在真實執行環境驗證。

---

## 2. systemd 系統服務部署

若要在 Linux 主機原生執行（由主機的 Bun 1.4.4 執行環境驅動），可建立 systemd 服務單元檔。

建立 `/etc/systemd/system/air-friends.service`。

```ini
[Unit]
Description=AIr-Friends Conversational Bot Service
After=network.target

[Service]
Type=simple
User=airfriends
Group=airfriends
WorkingDirectory=/opt/air-friends
EnvironmentFile=/opt/air-friends/.env
ExecStart=/usr/local/bin/bun run --no-env-file --config=/opt/air-friends/bunfig.toml src/main.ts
Restart=always
RestartSec=10
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

### 原生部署的內建出站檢查器

原生服務在送出 Discord 與 Misskey 的回覆、編輯與檔案圖說前，會執行 `/opt/air/outbound-lint` 下的三個受保護內建檢查器。這個目錄不會由代理程式可寫入的技能樹提供，必須由部署者從相符版本的 release checkout 安裝。安裝腳本需要主機的 `bash`、支援 `-P` 的 GNU `grep`、`awk`、coreutils 與 Python 3；風格檢查器會用到這些工具。腳本在服務停止時替換整個安裝目錄，準備不完整時會保留舊版。

```bash
sudo systemctl stop air-friends.service
sudo sh scripts/install-outbound-lint.sh "$PWD"
sudo systemctl restart air-friends.service
```

`"$PWD"` 必須是該版本的絕對路徑 checkout，腳本只把它當成唯讀來源，沒有其他目的路徑選項。沒有主機 root 的開發者請改跑庫存 rootless 容器，容器映像檔已內建相同安裝；不要在代理程式可寫入的 `/home/air/.agents/skills` 下自行補檔案。

啟用並啟動服務。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now air-friends.service
sudo systemctl status air-friends.service
```

---

## 3. 生產環境安全建議

將資料儲存目錄（`data/`）設定為只有執行使用者可讀寫（`chmod 700 data`）。儀表板連接埠預設綁定 `127.0.0.1`，對外服務時請透過 Nginx 或 Caddy 反向代理並加上 HTTPS。`.env` 與 `config.yaml` 含有平台權杖與 API 金鑰，請勿提交至公開的 Git 專案庫。
