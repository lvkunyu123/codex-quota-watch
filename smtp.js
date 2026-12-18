/**
 * Minimal dependency-free SMTP submission client: implicit TLS (465) or plain
 * connection upgraded with STARTTLS (587), AUTH LOGIN with an AUTH PLAIN
 * fallback, and one UTF-8 text/plain message body. No npm dependency, so the
 * plugin installs offline.
 */

import net from 'node:net'
import tls from 'node:tls'
import crypto from 'node:crypto'

const CRLF = '\r\n'

/**
 * Split one header value into RFC 2047 encoded words of at most 42 UTF-8 bytes
 * each, so no encoded word exceeds the 76-character limit.
 * @param {string} value - raw header text.
 * @returns {string} the encodable header value.
 */
function encodeHeaderValue(value) {
  const words = []
  let chunk = ''
  for (const character of value) {
    if (Buffer.byteLength(chunk + character, 'utf8') > 42) {
      words.push(chunk)
      chunk = ''
    }
    chunk += character
  }
  if (chunk.length > 0) words.push(chunk)
  return words
    .map(word => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`)
    .join(' ')
}

/**
 * Base64-encode a body and wrap it at 76 columns.
 * @param {string} text - the message text.
 * @returns {string} folded base64.
 */
function encodeBody(text) {
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  const lines = []
  for (let offset = 0; offset < encoded.length; offset += 76) {
    lines.push(encoded.slice(offset, offset + 76))
  }
  return lines.join(CRLF)
}

/**
 * Apply transparency dot-stuffing required inside the DATA phase.
 * @param {string} message - the complete message.
 * @returns {string} the message with leading dots doubled.
 */
function dotStuff(message) {
  return message
    .split(CRLF)
    .map(line => (line.startsWith('.') ? `.${line}` : line))
    .join(CRLF)
}

/**
 * Assemble the RFC 5322 message.
 * @param {object} input - message fields.
 * @returns {string} the serialized message.
 */
function buildMessage({ from, fromName, to, subject, text, messageId }) {
  const domain = from.includes('@') ? from.slice(from.indexOf('@') + 1) : 'localhost'
  const headers = [
    `From: ${encodeHeaderValue(fromName || from)} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId || crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ]
  return headers.join(CRLF) + CRLF + CRLF + encodeBody(text) + CRLF
}

/**
 * Read complete SMTP replies: a reply ends at the first line whose fourth
 * character is a space.
 * @param {import('node:net').Socket} socket - connected socket.
 * @returns {{ read: () => Promise<string[]> }} reply reader.
 */
function createReader(socket) {
  let buffer = ''
  let waiter = null
  let failure = null

  const settle = () => {
    if (waiter === null) return
    const lines = buffer.split(CRLF)
    for (let index = 0; index < lines.length - 1; index++) {
      if (/^\d{3} /.test(lines[index])) {
        const reply = lines.slice(0, index + 1)
        buffer = lines.slice(index + 1).join(CRLF)
        const current = waiter
        waiter = null
        current.resolve(reply)
        return
      }
    }
  }

  socket.on('data', chunk => {
    buffer += chunk
    settle()
  })
  socket.on('error', error => {
    failure = error
    if (waiter !== null) {
      const current = waiter
      waiter = null
      current.reject(error)
    }
  })
  socket.on('close', () => {
    if (waiter !== null) {
      const current = waiter
      waiter = null
      current.reject(failure ?? new Error('SMTP 连接被服务器关闭'))
    }
  })

  return {
    read() {
      return new Promise((resolve, reject) => {
        if (failure !== null) {
          reject(failure)
          return
        }
        waiter = { resolve, reject }
        settle()
      })
    },
  }
}

/**
 * Open one socket, resolving once it is ready for use.
 * @param {{ host: string, port: number, secure: boolean, timeoutMs: number }} target - connection target.
 * @returns {Promise<import('node:net').Socket>} the ready socket.
 */
function openSocket({ host, port, secure, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port })
    socket.setEncoding('utf8')
    socket.setTimeout(timeoutMs)
    const readyEvent = secure ? 'secureConnect' : 'connect'
    const cleanup = () => {
      socket.removeListener(readyEvent, onReady)
      socket.removeListener('error', onError)
      socket.removeListener('timeout', onTimeout)
    }
    const onReady = () => {
      cleanup()
      resolve(socket)
    }
    const onError = error => {
      cleanup()
      reject(error)
    }
    const onTimeout = () => {
      cleanup()
      socket.destroy()
      reject(new Error(`SMTP 连接 ${host}:${port} 超时`))
    }
    socket.once(readyEvent, onReady)
    socket.once('error', onError)
    socket.once('timeout', onTimeout)
  })
}

/**
 * Send one plain-text UTF-8 message.
 * @param {object} options - submission settings.
 * @param {string} options.host - SMTP server host.
 * @param {number} [options.port] - SMTP server port; defaults to 465.
 * @param {boolean} [options.secure] - implicit TLS; defaults to true.
 * @param {string} options.user - authenticating mailbox.
 * @param {string} options.pass - SMTP authorization code.
 * @param {string} [options.from] - envelope sender; defaults to `user`.
 * @param {string} [options.fromName] - display name.
 * @param {string} options.to - recipient.
 * @param {string} options.subject - subject line.
 * @param {string} options.text - message body.
 * @param {number} [options.timeoutMs] - per-step timeout; defaults to 40000.
 * @returns {Promise<{ messageId: string }>} the accepted message id.
 */
export async function sendMail(options) {
  const {
    host,
    port = 465,
    secure = true,
    user,
    pass,
    from = user,
    fromName = '',
    to,
    subject,
    text,
    timeoutMs = 40000,
  } = options

  if (!host) throw new Error('缺少 SMTP 服务器地址')
  if (!user) throw new Error('缺少 SMTP 发信账号')
  if (!pass) throw new Error('缺少 SMTP 授权码')
  if (!to) throw new Error('缺少收件邮箱')

  const messageId = crypto.randomUUID()
  const message = buildMessage({ from, fromName, to, subject, text, messageId })

  let socket = await openSocket({ host, port, secure, timeoutMs })
  let reader = createReader(socket)
  socket.on('timeout', () => socket.destroy(new Error('SMTP 通信超时')))

  const expect = async (codes, step) => {
    const reply = await reader.read()
    const code = Number(reply[reply.length - 1].slice(0, 3))
    if (!codes.includes(code)) {
      throw new Error(`${step} 失败（${code}）：${reply.join(' | ')}`)
    }
    return reply
  }
  const command = async (line, codes, step) => {
    socket.write(`${line}${CRLF}`)
    return expect(codes, step)
  }

  try {
    await expect([220], 'SMTP 握手')
    await command(`EHLO ${host}`, [250], 'EHLO')

    if (!secure) {
      await command('STARTTLS', [220], 'STARTTLS')
      const plain = socket
      plain.removeAllListeners('data')
      plain.removeAllListeners('error')
      plain.removeAllListeners('close')
      plain.removeAllListeners('timeout')
      socket = tls.connect({ socket: plain, servername: host })
      socket.setEncoding('utf8')
      reader = createReader(socket)
      socket.on('timeout', () => socket.destroy(new Error('SMTP 通信超时')))
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve)
        socket.once('error', reject)
      })
      await command(`EHLO ${host}`, [250], 'EHLO(STARTTLS)')
    }

    socket.write(`AUTH LOGIN${CRLF}`)
    const loginGreeting = await reader.read()
    const loginCode = Number(loginGreeting[loginGreeting.length - 1].slice(0, 3))
    if (loginCode === 334) {
      await command(Buffer.from(user, 'utf8').toString('base64'), [334], 'AUTH LOGIN 用户名')
      await command(Buffer.from(pass, 'utf8').toString('base64'), [235], 'AUTH LOGIN 授权码')
    } else {
      const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64')
      await command(`AUTH PLAIN ${token}`, [235], 'AUTH PLAIN')
    }

    await command(`MAIL FROM:<${from}>`, [250], 'MAIL FROM')
    await command(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO')
    await command('DATA', [354], 'DATA')
    socket.write(`${dotStuff(message)}${CRLF}.${CRLF}`)
    await expect([250], '邮件写入')

    socket.write(`QUIT${CRLF}`)
    socket.end()
    return { messageId }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export { buildMessage, encodeHeaderValue }
