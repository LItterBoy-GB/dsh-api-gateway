# S4 准备：真实桌面安装指南（未执行）

日期：2026-11-05。本文只准备 S4，**没有在你的桌面安装任何东西**。

## 1. 为什么必须你来点

桌面 profile 由 Electron 托管，连只读命令都被拒：

```text
$ dsh plugin --profile desktop why dshmarket
error: profile "desktop" is managed exclusively by the Electron application
```

这不是缺一个授权参数的问题——是宿主的管理边界。**我不会绕过它去改 desktop 的依赖或配置。**

## 2. 最终候选（rc.3）

| 项 | 值 |
| --- | --- |
| 包 | `D:/temp/dsh-http-control/20261104-190920/rc3/ohdsh-api-facade-0.2.6-rc.3.tgz` |
| 大小 | 90805 B |
| SHA256 | `5742A91F83E5A2529C4B00502227C37C10E340FF846047A45AF0E9CBEFD9B8F6` |
| 版本 | `0.2.6-rc.3` |
| 旧包 | `rc2/…-0.2.6-rc.2.tgz`（`687F48AE…`）保留，勿混用 |

## 3. 安装前（我来做，你只需在场）

1. 只读核对当前桌面核心版本、PID、端口、profile——**不使用旧报告的 PID 当当前事实**。
2. 备份本次实际会改的文件到本轮 `D:/temp` 目录（`s4-backup/`），记录哈希。
3. 复核这份指南与包 hash。

上一轮的只读基线（**仅供参考，安装前必须重测**）：PID 53144、端口 49697、插件未安装（`/health` → 404）。

## 4. 安装：请用 **tgz**，不要用本地目录

隔离宿主实测的差别：

| 方式 | pnpm 写入 | node_modules | 源目录删除后 |
| --- | --- | --- | --- |
| 本地**目录** | `link:D:/...` | **Junction** | **失效** |
| **tgz** | `file:D:/...tgz` | 实体副本 | **仍可用** |

### 步骤

1. 把包复制到不会被清理的位置（不要留 `D:/temp`）：

   ```powershell
   $dest = "$env:USERPROFILE\Downloads\dsh-plugin"
   New-Item -ItemType Directory -Path $dest -Force | Out-Null
   Copy-Item 'D:/temp/dsh-http-control/20261104-190920/rc3/ohdsh-api-facade-0.2.6-rc.3.tgz' "$dest/"
   (Get-FileHash "$dest/ohdsh-api-facade-0.2.6-rc.3.tgz" -Algorithm SHA256).Hash
   ```

   期望：`5742A91F83E5A2529C4B00502227C37C10E340FF846047A45AF0E9CBEFD9B8F6`

2. GUI：左侧 **插件** → 右上 **+ 添加插件** → **安装第三方插件** → 粘贴 tgz 完整路径 → **安装**。

3. 安装后插件会出现在"已安装插件"，开关默认**启用**，但**插件本身仍处于禁用状态**（见下）。

## 5. 重要：装完是 DISABLED，必须配 Key 才启用

从 rc.2 起 bundle 是 **fail-closed**：`enabled:false` + `allowKeyProvision:false`。
装完直接看 `/health` 会是：

```json
{ "status": "disabled", "enabled": false, "apiKeySet": false }
```

并且 `POST /key` 返回 **503**（不会给陌生人发钥）。这是**期望行为**，不是安装失败。

### 启用（需要你确认后我才会动你的 profile）

在 `C:\Users\14183\.dsh\profiles\desktop\cordis.patch.yml` 里加：

```yaml
- id: ohdsh-api-facade
  name: ohdsh-api-facade
  config:
    prefix: /api-gw/v1
    enabled: true
    apiKeys: ['<我生成的随机静态 Key，只在本地展示>']
    allowKeyProvision: false
    allowFullAccess: false
    exposeErrors: true
    historyTimeoutMs: 30000
    corsOrigin: 'http://127.0.0.1:49697'
```

预期最终状态：`/health` 显示 `status:ok`、`enabled:true`、`apiKeySet:true`；
`POST /key` 返回 **403** `key_already_provisioned`。

隔离宿主已实测这条路径：503（未配）→ 403（已配）。

## 6. 回退

1. GUI 插件页 → 卸载 `ohdsh-api-facade`。
2. 删除 `cordis.patch.yml` 里那条 `- id: ohdsh-api-facade` 配置块（卸载**不会**自动删配置行）。
3. 完全复原：把安装前实际重做的备份复制回 `C:\Users\14183\.dsh\profiles\desktop\`。
4. 重载插件（`patchReload: live` 可能已热生效；不确定就重启桌面）。

**注意**：不要直接覆盖早先那份 11-05 09:19 的四文件快照——期间的其它插件/路由变动会被回退。
安装前必须重新备份、且只撤销本次变更。

## 7. 验收清单（安装后我来跑）

| 项 | 判据 |
| --- | --- |
| 默认禁用 | 装完未配置时 `status:disabled`、`POST /key` 503 |
| 启用后健康 | `status:ok`、`hostVersion.known:true`、`answererLive:true` |
| 鉴权 | 无 key/错 key → 401；白名单外 → 403 |
| GUI→API | 桌面 GUI 发一轮，API 读到同一 prompt 与答案（带 seq + rpcId） |
| API→GUI | API 建会话，桌面 GUI 能看到并续聊 |
| 提问闭环 | API 触发 `ask_user_question`，**GUI 里回答**，API 侧完成 |
| 纯 HTTP | 不连 WS：pending 可见、`/respond` 可答 |
| GUI 新会话跟随 | WS 已连后 GUI 新建会话并发消息 → 收到 `session/event` |
| 重启 | 桌面静止时重启，静态 Key 与历史仍可用；**不在真实桌面强杀** |
| 卸载 | 移除插件后 GUI/历史正常 |

**只使用专用测试会话**；不回答你其他会话的卡；不自动批准权限。

## 8. 本轮没有做的事

- 没有在桌面安装任何插件
- 没有改桌面 `package.json` / `cordis.patch.yml` / lockfile
- 没有重启你的桌面宿主
- 没有 commit / push / publish
