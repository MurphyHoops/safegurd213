# 🌐 公开榜单云端中转加速服务器（Commercial Relay Server）部署教程（小白版）

本目录（`relay-server/`）是一个**完全独立、零第三方依赖**的轻量级中转缓存服务端。  
部署到一台海外轻量云服务器后，服务器会在后台每 5 分钟自动预热欧易（OKX）与币安（Binance）的热门榜单，所有客户端用户都可以直接秒级读取中转缓存，实现 **客户端 0 限流、免开代理秒搜带单员**。

---

## 第一步：准备服务器环境

1. 购买一台海外轻量应用服务器（推荐香港、新加坡、东京或美国节点，系统选择 **Ubuntu 22.04 / 24.04**）。
2. 在云厂商控制台的 **防火墙 / 安全组** 中放行中转服务端口（默认 **`3888`**，如果使用 Nginx 反向代理配域名 HTTPS，则放行 `80` 和 `443`）。
3. 通过 SSH 登录服务器后，确认已安装 **Node.js 18 或更高版本**：
   ```bash
   node -v
   ```
   如果提示没有安装 Node.js，可执行下面两行命令一键安装 Node.js 20 LTS：
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt-get install -y nodejs
   ```

---

## 第二步：上传 `relay-server` 到云服务器

将本项目根目录下的整个 `relay-server` 文件夹上传到服务器（例如放到 `/opt/relay-server`）：

- 使用宝塔面板 / Xftp / FinalShell 等可视化工具直接拖拽上传 `relay-server` 文件夹到 `/opt/`。
- 或者在本地终端执行 `scp` 上传：
  ```bash
  scp -r ./relay-server root@你的服务器IP:/opt/relay-server
  ```

---

## 第三步：安装依赖与调试运行

1. 进入上传好的目录：
   ```bash
   cd /opt/relay-server
   ```
2. 执行依赖安装（本脚本采用纯原生 Node.js 实现，无繁重外部包，秒级完成）：
   ```bash
   npm install
   ```
3. 先试运行一下（可选，确认端口正常启动）：
   ```bash
   PORT=3888 RELAY_TOKEN=你的专属密钥 node server.mjs
   ```
   看到终端打印 `🌐 Commercial Relay Server 已启动: http://0.0.0.0:3888` 即代表成功，按 `Ctrl + C` 退出测试，进入下一步后台守护启动。

---

## 第四步：使用 `pm2` 实现 7×24 小时后台常驻运行

1. 全局安装进程守护工具 `pm2`：
   ```bash
   npm install -g pm2
   ```
2. 带上专属访问密钥启动中转服务（强烈建议设置 `RELAY_TOKEN`，防止别人白嫖你的服务器带宽）：
   ```bash
   PORT=3888 RELAY_TOKEN=SaviorRelay2026 pm2 start server.mjs --name savior-relay
   ```
   > 小贴士：把 `SaviorRelay2026` 换成你自己设置的复杂密码。如果不想设密码，去掉 `RELAY_TOKEN=...` 即可。

3. 设置开机自启（服务器重启后也会自动恢复运行）：
   ```bash
   pm2 save
   pm2 startup
   ```
   （执行 `pm2 startup` 后如果终端提示一行 `sudo env PATH=...` 命令，复制粘贴并回车执行一次即可。）

4. 常用运维命令：
   - 查看运行日志：`pm2 logs savior-relay`
   - 查看运行状态：`pm2 status`
   - 重启服务：`pm2 restart savior-relay`

5. 自测接口是否通畅：
   ```bash
   curl -H "x-relay-token: SaviorRelay2026" http://127.0.0.1:3888/health
   ```
   如果返回 `"status":"ok"` 和缓存条数，说明服务器已就绪！

---

## 第五步：在软件「① 账户与基建」中填入中转地址

1. 打开软件，进入 **「侦察兵跟单模块 → ① 账户与基建」**。
2. 找到 **「🌐 公开榜单加速通道 (Commercial Relay)」** 卡片。
3. 将通道模式切换为 **「云端中转加速」**。
4. 填入中转信息：
   - **中转服务器地址（Relay URL）**：填 `http://你的服务器公网IP:3888`（如果配了域名 HTTPS，填 `https://api.yourdomain.com`）。
   - **访问密钥（Access Token）**：填入刚才启动 `pm2` 时设置的 `RELAY_TOKEN`（如 `SaviorRelay2026`）。
5. 点击 **「测试连通性」**，提示绿色的 `连通成功 (XXms)` 后，去 **「② 筛选与编排」** 即可体验免代理、0 限流的秒级榜单与带单员搜索！
   > 若中转服务器临时维护或断网，软件会自动平滑切回本地直连通道并给出温和提示，绝不白屏报错。
