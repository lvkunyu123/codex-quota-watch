/**
 * Codex quota watch: keeps one Host cron task alive, and gives the Agent that
 * task wakes a protocol for judging "will OpenAI change Codex limits inside the
 * next 24 hours", plus the SMTP sender that mails the subscriber once a change
 * is confirmed.
 *
 * The task prompt is rebuilt from configuration on every activation, so the
 * stored instruction never claims a schedule or a zone the task does not use.
 */

import { sendMail } from './smtp.js'

export const name = 'codex-quota-watch'
export const inject = ['tools', 'schedule', 'credentials']

/** Credential record holding the SMTP authorization code: `<scope>/<id>`. */
const RECORD_KEY = 'codex-quota-watch/smtp-auth-code'

/** Marker every task prompt carries, so a renamed task is still recognised. */
const PROMPT_MARKER = 'codex-quota-watch'

/** Email placeholder shipped in the repository; every user fills in their own. */
const EMAIL_PLACEHOLDER = 'your-email@example.com'

const DEFAULTS = {
  scheduleTitle: 'Codex 额度监测',
  cronExpression: '0 17,20,0 * * *',
  timeZone: 'Asia/Shanghai',
  recipient: EMAIL_PLACEHOLDER,
  senderName: 'Codex 额度监测',
  syncSchedule: true,
  scheduleEnabled: true,
  reportAlways: false,
  smtp: {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: EMAIL_PLACEHOLDER,
  },
}

/** QQ Mail's SMTP authorization-code entry point, quoted in runtime errors. */
const QQ_AUTH_HELP = 'QQ 邮箱 → 设置 → 账号 → 开启 POP3/SMTP 服务 → 生成授权码（16 位，不是 QQ 密码）'

/**
 * Render the configured cron as the words a user would use, falling back to the
 * raw expression for every non-default plan.
 * @param {object} config - normalized configuration.
 * @returns {string} schedule description.
 */
function describeSchedule(config) {
  const simple = /^(\d+) (\d+(?:,\d+)*) \* \* \*$/.exec(config.cronExpression.trim())
  if (simple !== null) {
    const minute = simple[1].padStart(2, '0')
    const hours = simple[2].split(',').map(Number)
    const clock = hours.map((hour, index) => {
      if (hour === 0 && index === hours.length - 1) return '24:00（即次日 00:00）'
      return `${String(hour).padStart(2, '0')}:${minute}`
    })
    const joined = clock.length === 1
      ? clock[0]
      : `${clock.slice(0, -1).join('、')} 与 ${clock[clock.length - 1]}`
    return `每天 ${joined}`
  }
  return `cron ${config.cronExpression}`
}

/**
 * Build the instruction the scheduled task delivers.
 * @param {object} config - normalized configuration.
 * @returns {string} the task prompt.
 */
function buildPrompt(config) {
  const report = config.reportAlways
    ? [
      '三、动作：每次检查都要调用一次 codex_quota_alert',
      '- 存在 A 级证据且落在目标窗口内：level 传 confirmed，subject 写一句话结论，body 写清调整内容、生效时间、证据链接。',
      '- 否则：level 传 watch，subject 写「全网巡检：<一句话>」；body 分三块——官方渠道（今天看到什么、没看到什么）、全网动态（B/C 级线索逐条带链接与时间）、判定基准（本次检查时间与目标窗口）。',
      '- 上一封已写过的同一条线索，这次只写「无新增」，不要重复粘贴大段内容。',
      '- 若 codex_quota_alert 报错，不要重试、不要改用其他方式发信，在回复里原样说明。',
      '- 发信后只回复一行：<confirmed|watch>｜<subject>。',
    ]
    : [
      '三、动作',
      '- 存在 A 级证据且落在目标窗口内：调用 codex_quota_alert，level 传 confirmed，subject 写一句话结论，body 写清调整内容、生效时间、证据链接；发信后只回复一行「已发送：<结论>」。',
      '- 否则不要调用工具，只回复「未检测到窗口内的官方额度调整」并附一句依据，以及全网目前最主要的 B/C 级线索。',
      '- 若 codex_quota_alert 报错，不要重试、不要改用其他方式发信，在回复里原样说明。',
    ]
  return [
    '【Codex 额度监测 · 自动任务】',
    `本任务由 DSH 插件 ${PROMPT_MARKER} 按 ${config.timeZone} 自动唤起（计划：${describeSchedule(config)}）。`,
    '',
    `目标：判断 OpenAI 是否会在目标窗口内更新 Codex 的使用额度 / 限额策略；官网常常不发布公告，因此每次都要做全网检索，${config.reportAlways ? '并把结论与实时动态如实发给订阅者' : '查到的动态在会话里说明即可，没有确认的官方调整就不要发信'}。`,
    '',
    `目标窗口：从本次唤起时刻起（含）24 小时内、以 ${config.timeZone} 为基准生效的调整；已经在该窗口内开始生效的调整同样算命中。`,
    '',
    '一、检索范围：官方 + 全网',
    '官方（先核对）：Codex 更新日志 https://developers.openai.com/codex/changelog ；OpenAI 帮助中心 Codex 用量与限额文章（web_search「site:help.openai.com Codex usage limits」）；官方公告 https://openai.com/index/ ；服务状态优先读公开接口 https://status.openai.com/api/v2/summary.json 与 https://status.openai.com/api/v2/incidents.json ，接口读不到再看 https://status.openai.com 。',
    '全网（官网沉默时的信息来源）：Reddit（r/OpenAI、r/codex、r/ChatGPT）、Hacker News、GitHub discussions 与 issues、X 上官方账号发言的转述、主流科技媒体的 OpenAI/Codex 报道。要求用 web_search 多角度检索，例如「Codex rate limit reset」「Codex 额度 重置」「OpenAI Codex usage limits change」。',
    '检索纪律：单次检查的检索/抓取请求控制在 20 次以内，同一 URL 不重复抓。遇到 403、429 或限流就停手，不要反复重试、不要绕过限制——改用同内容的官方帮助中心页面或搜索结果摘要，并在结论里注明来源受限。不要整段复制原文，只写自己的摘要 + 链接；第三方博客不能当作官方确认。',
    '',
    '二、证据分级（每条发现都要标级别）',
    'A 官方确认：官方文档、官方公告、可追溯的官方账号发言。',
    'B 高度可信：主流科技媒体、带原始出处的官方发言转述。',
    'C 待证实：社区帖子、截图、传闻。',
    '只有 A 级、且内容涉及额度/限额/重置频率/可用模型范围、且生效时间落在目标窗口内的，才能判为「会更新」。B、C 只能写进「全网动态」。',
    '',
    ...report,
    '',
    '不要臆测：把 B/C 级线索写成「可能与额度有关，未证实」，不要把「没有官方证据」写成「会更新」。',
  ].join('\n')
}

/**
 * Merge the row's config over the plugin defaults, rejecting unusable values
 * rather than failing activation.
 * @param {unknown} raw - the row's config object.
 * @returns {object} the normalized configuration.
 */
function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const smtpInput = input.smtp && typeof input.smtp === 'object' ? input.smtp : {}
  const text = (value, fallback) => (
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
  )
  const port = Number(smtpInput.port)
  const config = {
    scheduleTitle: text(input.scheduleTitle, DEFAULTS.scheduleTitle),
    cronExpression: text(input.cronExpression, DEFAULTS.cronExpression),
    timeZone: text(input.timeZone, DEFAULTS.timeZone),
    recipient: text(input.recipient, DEFAULTS.recipient),
    senderName: text(input.senderName, DEFAULTS.senderName),
    syncSchedule: input.syncSchedule !== false,
    scheduleEnabled: input.scheduleEnabled !== false,
    reportAlways: input.reportAlways !== false,
    smtp: {
      host: text(smtpInput.host, DEFAULTS.smtp.host),
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULTS.smtp.port,
      secure: smtpInput.secure !== false,
      user: text(smtpInput.user, DEFAULTS.smtp.user),
    },
  }
  // A prompt of its own is the one field never derived from the schedule.
  config.prompt = text(input.prompt, buildPrompt(config))
  return config
}

/**
 * Validate one 5-field cron expression well enough to reject the mistakes a
 * user makes by hand, before the schedule service sees it.
 * @param {string} expression - candidate expression.
 * @returns {string | undefined} a diagnostic, or undefined when acceptable.
 */
function cronProblem(expression) {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return 'cron 必须是 5 段：分 时 日 月 周'
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]]
  const names = ['分', '时', '日', '月', '周']
  for (const [index, field] of fields.entries()) {
    const [minimum, maximum] = bounds[index]
    for (const part of field.split(',')) {
      const stepMatch = /^(?:(\d+|\*)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
      if (stepMatch === null) return `${names[index]}字段无法识别：${part}`
      const [, from, to, step] = stepMatch
      const numbers = [from, to].filter(value => value !== undefined && value !== '*').map(Number)
      for (const number of numbers) {
        if (number < minimum || number > maximum) {
          return `${names[index]}字段超出范围 ${minimum}-${maximum}：${number}`
        }
      }
      if (step !== undefined && (Number(step) < 1 || Number(step) > maximum)) {
        return `${names[index]}字段的步长不可用：${step}`
      }
    }
  }
  return undefined
}

/**
 * Format one instant in the configured zone for display in mail and results.
 * @param {Date} date - the instant.
 * @param {string} timeZone - IANA zone name.
 * @returns {string} local wall-clock text.
 */
function formatTime(date, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

/**
 * Read a trimmed string argument.
 * @param {unknown} args - raw tool arguments.
 * @param {string} key - property name.
 * @returns {string} the trimmed value, or an empty string.
 */
function readString(args, key) {
  const source = args && typeof args === 'object' ? args : {}
  const value = source[key]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Turn a transport failure into something a user can act on.
 * @param {unknown} error - the failure.
 * @returns {string} the message to show.
 */
function describeFailure(error) {
  const raw = error instanceof Error ? error.message : String(error)
  if (/\(53[45]\)|\b53[45]\b/.test(raw) || /Login fail|AUTH/i.test(raw)) {
    return `${raw}\n授权码被服务器拒绝：请在 ${QQ_AUTH_HELP} 重新生成，然后用 codex_quota_setup 覆盖保存。`
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|超时/.test(raw)) {
    return `${raw}\n无法连接 SMTP 服务器：检查网络、代理，或把插件配置里的 smtp.host/smtp.port 改成可用服务器。`
  }
  return raw
}

/**
 * Compose and send the alert mail.
 * @param {object} config - normalized configuration.
 * @param {{ subject: string, body: string, level?: 'confirmed' | 'watch' }} mail - message content.
 * @param {string} authCode - SMTP authorization code.
 * @returns {Promise<{ messageId: string }>} the accepted message id.
 */
async function deliver(config, mail, authCode) {
  const stamp = formatTime(new Date(), config.timeZone)
  const banner = mail.level === 'confirmed'
    ? 'Codex 额度监测 · 确认更新'
    : mail.level === 'watch' ? 'Codex 额度监测 · 全网巡检' : ''
  const text = [
    ...(banner ? [banner, ''] : []),
    `结论：${mail.subject}`,
    '',
    mail.body,
    '',
    `判定基准：${config.timeZone} ${stamp}（目标窗口：此后 24 小时内的生效调整）`,
    `—— 由 DSH 插件 ${PROMPT_MARKER} 自动发送`,
  ].join('\n')
  try {
    return await sendMail({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      user: config.smtp.user,
      pass: authCode,
      from: config.smtp.user,
      fromName: config.senderName,
      to: config.recipient,
      subject: mail.subject,
      text,
    })
  } catch (error) {
    throw new Error(describeFailure(error))
  }
}

/**
 * Read the stored SMTP authorization code.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {Promise<string | undefined>} the code when stored.
 */
async function readAuthCode(ctx) {
  const record = await ctx.credentials.readRecord(RECORD_KEY)
  if (!record || record.kind !== 'grant') return undefined
  const payload = record.payload
  if (!payload || typeof payload !== 'object') return undefined
  const code = payload.authCode
  return typeof code === 'string' && code.trim().length > 0 ? code.trim() : undefined
}

/**
 * Find this plugin's task: first by the configured title, then by the marker
 * every prompt carries, so a task renamed in the UI is adopted instead of
 * duplicated.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {string} title - configured task title.
 * @returns {Promise<object | undefined>} the stored task.
 */
async function findTask(ctx, title) {
  const catalog = await ctx.schedule.catalog()
  return catalog.find(item => item.title === title)
    ?? catalog.find(item => typeof item.prompt === 'string' && item.prompt.includes(PROMPT_MARKER))
}

/**
 * Create the check task, or bring an existing row in line with the current
 * configuration. A paused task stays paused: only an explicit
 * `scheduleEnabled: false` pauses, and only `true` resume, so a pause made in
 * the Automation tasks page is never silently undone.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} config - normalized configuration.
 * @param {object} state - shared activation state.
 * @returns {Promise<void>} when the task matches the configuration.
 */
async function ensureSchedule(ctx, config, state) {
  const timing = {
    kind: 'cron',
    cron: { expression: config.cronExpression, time_zone: config.timeZone },
  }
  const existing = await findTask(ctx, config.scheduleTitle)

  if (existing === undefined) {
    if (!config.scheduleEnabled) return
    const created = await ctx.schedule.create({
      title: config.scheduleTitle,
      prompt: config.prompt,
      timing,
      target: { kind: 'new_once', create: {} },
    })
    state.taskId = created.id
    state.taskStatus = created.status
    return
  }

  state.taskId = existing.id
  state.taskStatus = existing.status

  // An ended task can never deliver again; rebuilding it is the only recovery
  // from an archived monitoring Session.
  if (existing.status === 'ended') {
    if (!config.scheduleEnabled) return
    await ctx.schedule.edit({ id: existing.id, action: 'delete' })
    const created = await ctx.schedule.create({
      title: config.scheduleTitle,
      prompt: config.prompt,
      timing,
      target: { kind: 'new_once', create: {} },
    })
    state.taskId = created.id
    state.taskStatus = created.status
    return
  }

  if (!config.syncSchedule) return

  const patch = {}
  if (existing.title !== config.scheduleTitle) patch.title = config.scheduleTitle
  if (existing.prompt !== config.prompt) patch.prompt = config.prompt
  if (existing.kind !== 'cron'
    || existing.expression !== config.cronExpression
    || existing.timeZone !== config.timeZone) {
    patch.timing = timing
  }
  if (!config.scheduleEnabled && existing.status === 'active') patch.active = false
  if (Object.keys(patch).length === 0) return

  const updated = await ctx.schedule.edit({ id: existing.id, action: 'update', patch })
  if (updated && typeof updated === 'object' && 'status' in updated) {
    state.taskStatus = updated.status
  }
}

/**
 * The send tool the scheduled check calls: either a confirmed-update alert or
 * the routine all-web digest, which is what reports news when OpenAI publishes
 * nothing.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} config - normalized configuration.
 * @returns {object} the tool definition.
 */
function alertTool(ctx, config) {
  return {
    name: 'codex_quota_alert',
    description: '把一轮 Codex 额度监测的结论发到订阅邮箱：确认有官方额度调整时用 confirmed，其余情况（包括官网沉默、只有社区传闻）用 watch 报告全网检索结果。',
    parameters: {
      subject: {
        type: 'string',
        required: true,
        description: '邮件标题：一句话结论。confirmed 时例如「Codex 额度调整：Plus 用户 5 小时限额翻倍，次日 00:00 生效」；watch 时例如「全网巡检：官网无公告，Reddit 讨论额度重置」。',
      },
      body: {
        type: 'string',
        required: true,
        description: '邮件正文（纯文本）：confirmed 写调整内容、生效时间、证据链接；watch 写官方渠道看到什么、全网动态（B/C 级线索逐条带链接与时间、标注证据级别）。',
      },
      level: {
        type: 'string',
        enum: ['confirmed', 'watch'],
        description: 'confirmed = 官方确认的额度调整；watch = 常规巡检汇总（默认）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['sent', 'to', 'subject', 'level', 'sentAt'],
        properties: {
          sent: { type: 'boolean' },
          to: { type: 'string' },
          subject: { type: 'string' },
          level: { type: 'string' },
          sentAt: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已向 ${value.to} 发送${value.level === 'confirmed' ? '「确认更新」' : '「全网巡检」'}邮件「${value.subject}」（${value.sentAt}）。`,
      }],
    },
    async execute(args) {
      const subject = readString(args, 'subject')
      const body = readString(args, 'body')
      if (subject.length === 0) throw new Error('subject 不能为空')
      if (body.length === 0) throw new Error('body 不能为空')
      const authCode = await readAuthCode(ctx)
      if (authCode === undefined) {
        throw new Error(`尚未保存 SMTP 授权码，邮件没有发出。授权码获取方式：${QQ_AUTH_HELP}；拿到后调用 codex_quota_setup 保存。`)
      }
      const level = readString(args, 'level') === 'confirmed' ? 'confirmed' : 'watch'
      await deliver(config, { subject, body, level }, authCode)
      return {
        sent: true,
        to: config.recipient,
        subject,
        level,
        sentAt: formatTime(new Date(), config.timeZone),
      }
    },
  }
}

/**
 * The setup tool that stores the SMTP authorization code in the credential
 * store, so the value never lands in configuration. A test mail is sent before
 * the code is stored, so a rejected code never replaces a working one.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} config - normalized configuration.
 * @returns {object} the tool definition.
 */
function setupTool(ctx, config) {
  return {
    name: 'codex_quota_setup',
    description: '保存 QQ 邮箱 SMTP 授权码（不是 QQ 密码），供 Codex 额度监测邮件使用；可先发测试邮件验证，再保存；也可清除已保存的授权码。',
    parameters: {
      authCode: {
        type: 'string',
        description: `QQ 邮箱授权码：${QQ_AUTH_HELP}。清除时省略本参数。`,
      },
      sendTest: {
        type: 'boolean',
        description: '保存前先发一封测试邮件；建议首次配置时为 true，默认 false。',
      },
      clear: {
        type: 'boolean',
        description: '删除已保存的授权码，默认 false；为 true 时忽略 authCode。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['saved', 'cleared', 'recipient', 'smtpServer', 'testSent', 'note'],
        properties: {
          saved: { type: 'boolean' },
          cleared: { type: 'boolean' },
          recipient: { type: 'string' },
          smtpServer: { type: 'string' },
          testSent: { type: 'boolean' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.cleared
          ? '已删除保存的 SMTP 授权码。'
          : `${value.saved ? '授权码已保存' : '授权码未保存'}，收件邮箱 ${value.recipient}${value.testSent ? '，测试邮件已发出' : ''}。${value.note}`,
      }],
    },
    async execute(args) {
      const source = args && typeof args === 'object' ? args : {}
      const base = {
        recipient: config.recipient,
        smtpServer: `${config.smtp.host}:${config.smtp.port}`,
      }

      if (source.clear === true) {
        await ctx.credentials.deleteRecord(RECORD_KEY)
        return { saved: false, cleared: true, ...base, testSent: false, note: '' }
      }

      const authCode = readString(source, 'authCode').replace(/\s+/g, '')
      if (authCode.length < 8) throw new Error(`授权码看起来不完整：至少需要 8 个字符。获取方式：${QQ_AUTH_HELP}`)

      let testSent = false
      if (source.sendTest === true) {
        // Test first: a rejected code must not overwrite the stored one.
        await deliver(config, {
          subject: 'Codex 额度监测：邮件通道测试',
          body: [
            '这是一封测试邮件，收到它说明 SMTP 授权码与收件地址都已配置正确。',
            `发信账号：${config.smtp.user}`,
            `收件地址：${config.recipient}`,
            `定时检查：${config.timeZone} ${describeSchedule(config)}`,
          ].join('\n'),
        }, authCode)
        testSent = true
      }

      await ctx.credentials.modifyRecord(RECORD_KEY, async () => ({
        kind: 'grant',
        payload: { authCode, savedAt: new Date().toISOString() },
      }))

      return { saved: true, cleared: false, ...base, testSent, note: '' }
    },
  }
}

/**
 * The task tool: report the schedule, configuration and last delivery, or
 * deliver the check once immediately.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} config - normalized configuration.
 * @param {object} state - shared activation state.
 * @returns {object} the tool definition.
 */
function runTool(ctx, config, state) {
  return {
    name: 'codex_quota_run',
    description: '查看 Codex 额度监测任务的定时状态与最近一次投递，或立即执行一次监测。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'run'],
        description: 'status 只读查看任务与配置；run 立即把监测指令投递给任务会话。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'taskId', 'taskStatus', 'nextRunAt', 'lastDeliveryAt', 'schedule', 'recipient', 'authCodeConfigured', 'warning', 'problem'],
        properties: {
          action: { type: 'string' },
          taskId: { type: 'string' },
          taskStatus: { type: 'string' },
          nextRunAt: { type: 'string' },
          lastDeliveryAt: { type: 'string' },
          schedule: { type: 'string' },
          recipient: { type: 'string' },
          authCodeConfigured: { type: 'boolean' },
          warning: { type: 'string' },
          problem: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `任务：${value.taskId || '（不存在）'} · ${value.taskStatus}`,
          `下次执行：${value.nextRunAt || '未知'}${value.lastDeliveryAt ? `　上次投递：${value.lastDeliveryAt}` : '　尚无投递记录'}`,
          `计划：${value.schedule}`,
          `收件邮箱：${value.recipient}（授权码${value.authCodeConfigured ? '已保存' : '未保存'}）`,
          value.warning,
          value.problem ? `问题：${value.problem}` : '',
        ].filter(Boolean).join('\n'),
      }],
    },
    async execute(args) {
      const action = readString(args, 'action') === 'run' ? 'run' : 'status'
      let task
      let problem = state.scheduleError ?? ''
      try {
        task = await findTask(ctx, config.scheduleTitle)
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error)
      }

      if (action === 'run') {
        if (!task) throw new Error('尚未创建 Codex 额度监测定时任务，无法执行：请重新激活插件，或在自动化任务页手动创建')
        try {
          await ctx.schedule.run({ id: task.id })
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error)
          if (/target-archived|archived/i.test(raw)) {
            throw new Error(`投递被拒绝：监测会话已被归档（${raw}）。处理办法：在自动化任务页删除「${config.scheduleTitle}」任务，然后重新激活插件以重建任务与会话。`)
          }
          throw new Error(`投递失败：${raw}`)
        }
        task = await findTask(ctx, config.scheduleTitle) ?? task
      }

      let authCodeConfigured = false
      try {
        const info = await ctx.credentials.describeRecord(RECORD_KEY)
        authCodeConfigured = Boolean(info && info.configured)
      } catch (error) {
        problem = problem || (error instanceof Error ? error.message : String(error))
      }

      const warning = authCodeConfigured
        ? ''
        : '授权码未保存：定时检查照常运行，但判定「会更新」时无法发信。'

      return {
        action,
        taskId: task ? String(task.id) : '',
        taskStatus: task ? String(task.status) : 'missing',
        nextRunAt: task && typeof task.scheduledAt === 'string'
          ? formatTime(new Date(task.scheduledAt), config.timeZone)
          : '',
        lastDeliveryAt: task && task.lastDelivery && typeof task.lastDelivery.deliveredAt === 'string'
          ? formatTime(new Date(task.lastDelivery.deliveredAt), config.timeZone)
          : '',
        schedule: `${config.timeZone} ${describeSchedule(config)}`,
        recipient: config.recipient,
        authCodeConfigured,
        warning,
        problem,
      }
    },
  }
}

/**
 * The configuration tool: writes a new row config through the profile editor so
 * the user never hand-edits YAML for a recipient or a schedule change.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} config - normalized configuration.
 * @returns {object} the tool definition.
 */
function configTool(ctx, config) {
  return {
    name: 'codex_quota_config',
    description: '修改 Codex 额度监测的收件邮箱、发信邮箱、检查时间、时区、发信规则或启用状态；写入配置档后插件重载，定时任务随之同步。',
    parameters: {
      recipient: {
        type: 'string',
        description: '收件邮箱；省略则保持当前值。改投递地址前先与用户确认。',
      },
      smtpUser: {
        type: 'string',
        description: '发信邮箱（SMTP 登录账号，QQ 邮箱）；省略则保持当前值。需与授权码所属邮箱一致。',
      },
      cronExpression: {
        type: 'string',
        description: '五段式 cron，例如 "0 17,20,0 * * *" 表示每天 17:00、20:00 与 00:00；省略则保持当前值。',
      },
      timeZone: {
        type: 'string',
        description: 'IANA 时区名，例如 Asia/Shanghai；省略则保持当前值。',
      },
      scheduleEnabled: {
        type: 'boolean',
        description: 'false 暂停定时检查，true 恢复；省略则保持当前值。',
      },
      reportAlways: {
        type: 'boolean',
        description: 'false（默认）只在确认官方调整后发信；true 每轮都发巡检邮件。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['saved', 'recipient', 'smtpUser', 'cronExpression', 'timeZone', 'scheduleEnabled', 'reportAlways', 'note'],
        properties: {
          saved: { type: 'boolean' },
          recipient: { type: 'string' },
          smtpUser: { type: 'string' },
          cronExpression: { type: 'string' },
          timeZone: { type: 'string' },
          scheduleEnabled: { type: 'boolean' },
          reportAlways: { type: 'boolean' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.saved ? '配置已保存' : '配置未保存'}：发信 ${value.smtpUser}，收件 ${value.recipient}，计划 ${value.timeZone} ${value.cronExpression}，定时检查${value.scheduleEnabled ? '启用' : '暂停'}，巡检邮件${value.reportAlways ? '每轮都发' : '仅在确认更新时发'}。${value.note}`,
      }],
    },
    async execute(args) {
      const source = args && typeof args === 'object' ? args : {}
      const patch = {}

      const recipient = readString(source, 'recipient')
      if (recipient.length > 0) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) throw new Error(`收件邮箱看起来不合法：${recipient}`)
        patch.recipient = recipient
      }

      const smtpUser = readString(source, 'smtpUser')
      if (smtpUser.length > 0) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpUser)) throw new Error(`发信邮箱看起来不合法：${smtpUser}`)
        patch.smtp = { ...config.smtp, user: smtpUser }
      }

      const cronExpression = readString(source, 'cronExpression')
      if (cronExpression.length > 0) {
        const problem = cronProblem(cronExpression)
        if (problem !== undefined) throw new Error(`${problem}；未写入配置`)
        patch.cronExpression = cronExpression
      }

      const timeZone = readString(source, 'timeZone')
      if (timeZone.length > 0) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone })
        } catch {
          throw new Error(`时区名不被识别：${timeZone}；未写入配置`)
        }
        patch.timeZone = timeZone
      }

      if (typeof source.scheduleEnabled === 'boolean') patch.scheduleEnabled = source.scheduleEnabled
      if (typeof source.reportAlways === 'boolean') patch.reportAlways = source.reportAlways

      if (Object.keys(patch).length === 0) {
        return {
          saved: false,
          recipient: config.recipient,
          smtpUser: config.smtp.user,
          cronExpression: config.cronExpression,
          timeZone: config.timeZone,
          scheduleEnabled: config.scheduleEnabled,
          reportAlways: config.reportAlways,
          note: '没有给出要修改的字段。',
        }
      }

      const entry = ctx.fiber?.entry
      const editor = ctx.get('configEditor')
      if (entry === undefined || editor === undefined) {
        throw new Error('当前配置档无法保存插件配置：请改为在配置档的 cordis.patch.yml 中按 id 覆盖该行的 config')
      }
      await editor.edit(entry, current => ({ ...current, ...patch }))

      const next = normalizeConfig({ ...config, ...patch, prompt: undefined })
      return {
        saved: true,
        recipient: next.recipient,
        smtpUser: next.smtp.user,
        cronExpression: next.cronExpression,
        timeZone: next.timeZone,
        scheduleEnabled: next.scheduleEnabled,
        reportAlways: next.reportAlways,
        // `prompt: undefined` above drops a hand-written prompt so the rebuilt
        // one follows a changed schedule instead of contradicting it.
        note: config.syncSchedule
          ? '插件会重载并在激活时对齐定时任务与提示词。'
          : 'syncSchedule 为 false：插件会重载，但已存在的任务不会被改动。',
      }
    },
  }
}

/**
 * Activate the plugin: align the scheduled task, then publish the four tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {unknown} rawConfig - the row's config.
 * @returns {() => void} the disposer removing this plugin's registrations.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const state = { taskId: '', taskStatus: 'unknown', scheduleError: '' }

  // The task is an independent durable record: a composition without a Session
  // creation provider must still register the tools and report the problem
  // instead of failing activation.
  void ensureSchedule(ctx, config, state).catch(error => {
    state.scheduleError = error instanceof Error ? error.message : String(error)
    console.warn('[codex-quota-watch] 定时任务同步失败：', state.scheduleError)
  })

  const disposers = [
    ctx.tools.register(alertTool(ctx, config)),
    ctx.tools.register(setupTool(ctx, config)),
    ctx.tools.register(runTool(ctx, config, state)),
    ctx.tools.register(configTool(ctx, config)),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
