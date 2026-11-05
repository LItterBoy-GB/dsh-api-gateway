# S4 准备：真实桌面安装指南（未执行）

日期：2026-11-05。本文只准备 S4，**没有在你的桌面安装任何东西**。

## 1. 为什么必须你来点

桌面 profile 由 Electron 托管，连只读命令都被拒：

```text
$ dsh plugin --profile desktop why dshmarket
error: profile "desktop" is managed exclusively by the Electron application
```

这不是缺一个授权参数的问题——是宿主的管理边界。**我不会绕过它去改 desktop 的依赖或配置。**

## 2. 已完成的只读核对（2026-11-05 09:19）

| 项 | 值 |
| --- | --- |
| 桌面宿主 | 6 个 `DeepSeek Harness` 进程，主进程 PID **53144**，启动于 2026-11-04 14:31:45（**未重启**） |
| 端口 | 49697 |
| 插件是否已装 | **否**：`/api-gw/v1/health` → 404 |
| profile 目录 | `C:\Users\14183\.dsh\profiles\desktop` |
| 现有插件 | `dsh-frpc-remote`、`dsh-mermaid`、`dshmarket` + 3 个 experimental bundle |
| patch 现有 id | `desktop-shell`、`ui-*`（4 个）、`frpc-remote`、`llm-pi-ai`、`agent-default-model` |
| 是否已有网关配置 | **无**（没有 `ohdsh-api-facade` / `api-gateway` 条目，不会冲突） |

## 3. 已完成的备份

目录：`D:/temp/dsh-http-control/20261104-190920/s4-backup/`

| 文件 | SHA256（前 16 位） |
| --- | --- |
| `package.json` | `4E7A74A995272BE6` |
| `cordis.patch.yml` | `A465709B5D626706` |
| `pnpm-lock.yaml` | `36224CBDAD9636F1` |
| `pnpm-workspace.yaml` | `AE7C5B68E2F15752` |

安装后已复核这 4 个文件**仍未改动**（`UNCHANGED`）。

## 4. 安装方式：请用 **tgz**，不要用本地目录

我在隔离宿主里实测了两种 GUI 安装方式，差别很关键：

| 方式 | pnpm 写入 | node_modules 形态 | 源目录删除后 |
| --- | --- | --- | --- |
| 本地**目录** | `link:D:/...` | **Junction** | **失效** |
| **tgz** | `file:D:/...tgz` | 实体副本 | **仍可用** |

对你的长期桌面，**用 tgz**。本地目录方式会把 profile 链接到 `D:/temp`，而 `D:/temp` 是临时区。

### 步骤

1. 把包放到一个**以后不会被清理**的位置（不要放 `D:/temp`）：

   ```powershell
   $dest = "$env:USERPROFILE\Downloads\dsh-plugin"
   New-Item -ItemType Directory -Path $dest -Force | Out-Null
   Copy-Item 'D:/temp/dsh-http-control/20261104-190920/candidate-g04-0.2.6-rc.1.tgz' "$dest/ohdsh-api-facade-0.2.6-rc.1.tgz"
   (Get-FileHash "$dest/ohdsh-api-facade-0.2.6-rc.1.tgz" -Algorithm SHA256).Hash
   ```

   期望：`924C76B568E3212B6D55C150B88EDC983E8A2F59ABD5FDD6E2A9F023A108EBA2`

2. GUI 里：左侧 **插件** → 右上 **+ 添加插件** → **安装第三方插件** → 粘贴上面的
   `...\ohdsh-api-facade-0.2.6-rc.1.tgz` 完整路径 → **安装**。
   （截图：`evidence/screenshots/s4-gui-plugin-menu.png`、`s4-gui-add-plugin-dialog.png`）

3. 安装完成后 GUI 会显示"已安装插件 → ohdsh-api-facade"，开关默认**启用**。
   若提示"该插件已安装，如需升级请卸载后重新安装"，说明先前装过——先在列表里卸载，再装。

4. 然后告诉我，我来做验收（不需要你再点）。

## 5. 装完还需要一次性配置

装完插件只是有了代码，**还没有控制入口**。需要在 `cordis.patch.yml` 里加一条配置。
这一步我可以帮你写，但**要你确认**后才动文件（它属于你的 profile）。

拟添加内容（`apiKeys` 用随机值，我会生成并只在本地展示，不写进文档/URL/argv）：

```yaml
- id: ohdsh-api-facade
  name: ohdsh-api-facade
  config:
    prefix: /api-gw/v1
    enabled: true
    apiKeys: ['<随机生成，仅回环使用>']
    allowKeyProvision: false     # 关掉自助发放
    allowFullAccess: false       # 禁用 full-access
    exposeErrors: true
    historyTimeoutMs: 30000
    corsOrigin: 'http://127.0.0.1:49697'
```

不加 `adminKey`（不需要管理面）。只监听回环。

## 6. 回退

1. GUI 插件页 → 卸载 `ohdsh-api-facade`。
2. 删除 `cordis.patch.yml` 里上面那条 `- id: ohdsh-api-facade` 配置块
   （CLI/卸载**不会**自动删配置行，这是已知行为）。
3. 如需完全复原：把 `s4-backup/` 里 4 个文件复制回 `C:\Users\14183\.dsh\profiles\desktop\`。
4. 重载插件（`patchReload: live` 可能已热生效；不确定就重启桌面）。

## 7. 验收清单（安装后我来跑）

| 项 | 判据 |
| --- | --- |
| 健康 | `/api-gw/v1/health` 200，`dshVersion` 为真实版本、`hostVersion.known:true` |
| 鉴权 | 无 key/错 key → 401；白名单外方法 → 403 |
| GUI→API | 桌面 GUI 里发一轮，API 读到同一 prompt 与答案（带 seq + rpcId） |
| API→GUI | API 建会话，桌面 GUI 能看到并续聊 |
| 提问闭环 | API 触发 `ask_user_question`，**GUI 里回答**，API 侧完成 |
| 纯 HTTP | 不连 WS：pending 可见、`/respond` 可答 |
| GUI 新会话跟随 | WS 已连后 GUI 新建会话并发消息 → 收到 `session/event`（本轮刚修） |
| 重启 | 桌面静止时重启，静态 Key 与历史仍可用；**不在真实桌面做强杀**（该项用隔离证据） |
| 卸载 | 移除插件后 GUI/历史正常 |

## 8. 本轮没有做的事

- 没有在桌面安装任何插件
- 没有改桌面 `package.json` / `cordis.patch.yml` / lockfile（已哈希核对 UNCHANGED）
- 没有重启你的桌面宿主（PID 53144 仍是 11-04 14:31 启动的那个）
- 没有 commit / push / publish
