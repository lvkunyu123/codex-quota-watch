# Codex 额度更新监测（@local/codex-quota-watch）

> **非官方工具，与 OpenAI 无关联。** 只读取公开页面 / 公开接口，只给你自己配置的邮箱发信；请保持低频使用，不要绕过访问限制，不要群发或转卖数据。

每天北京时间 **17:00、20:00、24:00（即次日 00:00）** 各做一次全网巡检：判断 OpenAI 是否会在之后 24 小时内更新 Codex 额度。

**只在确认官方调整时发信**：确认时把结论、调整内容、生效时间与证据链接邮件发到订阅邮箱（仓库里是占位符 `your-email@example.com`，**必须改成自己的邮箱**）；没有确认就不发信，官网与全网的动态只留在监测会话里。想让每轮都收到一封「全网巡检」汇总，把 `reportAlways` 设为 `true`。

## 安装

环境：DSH（DeepSeek Harness）0.3 系（`engines.dsh: ^0.3.0-rc.1`）。无第三方依赖，无需构建，只用 Node 内置模块。

1. 克隆本仓库到本机任意目录：`git clone https://github.com/lvkunyu123/codex-quota-watch.git`
2. 在 DSH 的 **插件** 页 → 添加插件 → 选择这个本地目录（`package.json` 的 `dsh.bundle.patch` 会自动插入 Host 插件行 `codex-quota-watch`）。
3. 激活后自动创建定时任务「Codex 额度监测」并注册 4 个工具。
4. **先把邮箱改成自己的**（见下一节），再用 `codex_quota_setup` 保存授权码。

## 首次使用：需要修改的地方

仓库里的邮箱一律是占位符 `your-email@example.com`，**不改就发不出邮件**。需要改两个配置键（通常填同一个自己的 QQ 邮箱）：

| 配置键 | 改成 | 说明 |
| --- | --- | --- |
| `recipient` | 你的收件邮箱 | 提醒邮件发到这里 |
| `smtp.user` | 你的发信邮箱 | QQ 邮箱 SMTP 登录账号，授权码必须属于这个邮箱 |

### 改法一：在会话里让agent改（推荐）

对agent说：

> 用 codex_quota_config，把 recipient 和 smtpUser 都改成 yourname@qq.com

`codex_quota_config` 会写进配置档并重载插件，定时任务随之用新的邮箱。

### 改法二：手工编辑配置档

打开 DSH 配置档的 `cordis.patch.yml`（Windows 一般是 `C:\Users\<你>\.dsh\profiles\desktop\cordis.patch.yml`），找到 `id: codex-quota-watch` 的 `config` 覆盖块，改这两行：

```yaml
- id: codex-quota-watch
  config:
    recipient: yourname@qq.com   # ← 收件邮箱
    smtp:
      host: smtp.qq.com
      port: 465
      secure: true
      user: yourname@qq.com      # ← 发信邮箱（QQ 邮箱）
```

保存后重载插件（或在插件页关掉再开启一次）。

### 授权码（不是 QQ 密码）

QQ 邮箱 → 设置 → 账号 → 开启 POP3/SMTP 服务 → 生成授权码（16 位）。然后在会话里让代理调用 `codex_quota_setup`：`authCode` 填授权码，`sendTest: true` 会先发一封测试信、成功后再保存。授权码存在 DSH 凭据库 `codex-quota-watch/smtp-auth-code`，不进配置也不进 git。

### 换用其他邮箱服务

- `smtp.host`：SMTP 服务器
- `smtp.port`：端口
- `smtp.secure`：`true` = 隐式 TLS

QQ 邮箱默认就是 `smtp.qq.com` / `465` / `true`，通常只改 `recipient` 与 `smtp.user` 即可。

## 合规与使用边界

- 只读公开页面与公开接口；状态页优先读公开 JSON 接口 `https://status.openai.com/api/v2/summary.json` 与 `https://status.openai.com/api/v2/incidents.json`。
- 遇到 403、429 或限流就停手：不反复重试、不绕过限制；改用同内容的官方帮助中心页面或搜索结果摘要，并在结论里注明来源受限。
- 单次检查的检索 / 抓取请求控制在 20 次以内，同一 URL 不重复抓。
- 邮件正文只保留自己的摘要 + 链接，不整段复制原文。
- 只发给你自己配置的 `recipient`；不群发、不营销。
- 非官方工具，与 OpenAI 无关；建议个人低频使用，商用前请自行评估并遵守各平台使用条款（例如 [OpenAI 使用条款](https://openai.com/policies/terms-of-use/)）。
- 代码为 MIT 许可，按现状提供，不附带任何担保。

## 它由三部分组成

| 组成 | 作用 |
| --- | --- |
| 定时任务 | 插件激活时创建（或对齐）一条 Host 定时任务，默认 cron `0 17,20,0 * * *`、时区 `Asia/Shanghai`，投递目标为「首次创建、之后复用」的监测会话。任务在 **自动化任务** 页可见，可暂停、立即运行或删除。 |
| 检查指令 | 任务投递时把一段固定的巡检协议交给监测会话：官方渠道（Codex 更新日志、帮助中心、官方公告、状态页）先核对，再用 web_search 铺开全网（Reddit、Hacker News、GitHub、X 转述、主流媒体）；发现按 A 官方确认 / B 高度可信 / C 待证实分级，只有 A 级且落在「本次唤起后 24 小时内」才算「会更新」。提示词由插件按当前 cron 与时区生成，改计划后不会与任务矛盾。 |
| 邮件通道 | `codex_quota_alert` 用 QQ 邮箱 SMTP（SSL 465）把结论发到订阅邮箱；授权码存在 DSH 凭据库（记录 `codex-quota-watch/smtp-auth-code`），不写进配置。 |

## 工具

| 工具 | 用途 |
| --- | --- |
| `codex_quota_alert` | 发送本轮结论：`level: confirmed` 发「确认更新」；`level: watch` 发「全网巡检」汇总，仅在 `reportAlways: true` 时由巡检使用。 |
| `codex_quota_setup` | 保存 QQ 邮箱 SMTP 授权码；`sendTest: true` 会**先发测试信、成功后再保存**，`clear: true` 删除已保存的授权码。 |
| `codex_quota_run` | `status` 查看任务、下次/上次投递与授权码状态；`run` 立即执行一次监测。 |
| `codex_quota_config` | 改收件邮箱（`recipient`）、发信邮箱（`smtpUser`）、cron、时区、启用状态、发信规则（`reportAlways`）；写入配置档后插件重载并同步任务。 |

## 配置

插件行的 `config` 全部可选，实际写入位置是配置档 `cordis.patch.yml` 里 `id: codex-quota-watch` 的覆盖块（`codex_quota_config` 也会写这里）：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `recipient` | `your-email@example.com`（占位符，必须改） | 收件邮箱。 |
| `cronExpression` | `0 17,20,0 * * *` | 五段式 cron：每天 17:00、20:00 与 00:00。`24:00` 要写成小时 `0`。 |
| `timeZone` | `Asia/Shanghai` | cron 与「24 小时窗口」的时区。 |
| `scheduleTitle` | `Codex 额度监测` | 任务标题；在页面改名后插件会按提示词标记认领并改回。 |
| `senderName` | `Codex 额度监测` | 发件人显示名。 |
| `syncSchedule` | `true` | 激活时把任务的指令与计划对齐当前配置；`false` 则不再改动已有任务。 |
| `scheduleEnabled` | `true` | `false` 会暂停定时检查；设回 `true` 恢复。 |
| `reportAlways` | `false` | `false` 只在确认官方调整后发信；`true` 每轮都发巡检邮件。 |
| `prompt` | 内置判定协议 | 覆盖任务指令；不填则始终按当前 cron 与时区生成。 |
| `smtp.host` / `smtp.port` / `smtp.secure` / `smtp.user` | `smtp.qq.com` / `465` / `true` / `your-email@example.com`（占位符，必须改） | 发信服务器与账号。 |

## 行为约定

- **暂停**：在 **自动化任务** 页暂停的任务不会被插件恢复；要重新启用用 `codex_quota_config` 传 `scheduleEnabled: true`。
- **删除**：删除任务后，插件下次激活（重载插件、改一次配置、重启 DSH）会重建它；要彻底停用就设 `scheduleEnabled: false` 或移除 bundle。
- **归档监测会话**：投递会被调度服务以 `schedule/target-archived` 拒绝。此时在 **自动化任务** 页删除该任务，再重新激活插件即可重建任务与新会话；`codex_quota_run` 的 `run` 也会把这条提示原样报出来。
- **授权码**：先测后存。授权码被拒（SMTP 535）时不会覆盖已保存的值，运行时报错会带「在哪里生成授权码」的步骤。

## 限制

- 定时投递需要本机 DSH 在运行；错过的那次会在下次启动后补投最新一次。
- 每次检查会发起一轮模型请求与联网检索，消耗少量额度。
- 授权码未保存时，检查照常运行、模型照常被唤起，但判定「会更新」时发不出邮件；`codex_quota_run` 的 status 会提示这一点。
- 判断依赖官方页面可抓取；官方页面 403 时改用同内容的帮助中心页面，抓不到就只回复「无法确认」，不误报。
- 相邻两次检查的 24 小时窗口有重叠，同一处调整可能被命中两次；提示词要求按证据链接去重，上一封写过的线索只写「无新增」。
- 全网检索会带来 B/C 级噪音；会话回复里按级别标注，C 级不得写成「会更新」，也不会因为 C 级线索发信。

## 卸载

插件管理 → 移除 bundle；若还要清掉任务，先在 **自动化任务** 页删除「Codex 额度监测」。授权码记录可用 `codex_quota_setup` 的 `clear: true` 删除。
