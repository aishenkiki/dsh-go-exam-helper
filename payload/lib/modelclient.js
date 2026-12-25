// watcher 进程的模型客户端：优先用宿主写出的 model.json（DSH 运行时模型通道），
// 老版本宿主没有这个通道时，退回原来的账号 token 直连 api.deepseek.com。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const LEGACY_URL = 'https://api.deepseek.com/chat/completions'
const CONFIG_NAME = 'model.json'

export function readLegacyToken () {
  if (process.env.DSH_TOKEN) return process.env.DSH_TOKEN
  const candidates = [
    path.join(os.homedir(), '.dsh', '.credentials.yaml'),
    '/root/.dsh/.credentials.yaml',
  ]
  for (const f of candidates) {
    try {
      const text = fs.readFileSync(f, 'utf8')
      const m = text.match(/deepseek-account-platform\/default:[\s\S]*?token:\s*(\S+)/)
      if (m) return m[1]
    } catch {}
  }
  return null
}

export function createModelClient ({ dir, token, log = () => {} }) {
  let cache = { key: '', cfg: null }
  const readCfg = () => {
    const file = path.join(dir, CONFIG_NAME)
    try {
      const st = fs.statSync(file)
      const key = st.mtimeMs + ':' + st.size
      if (cache.key === key) return cache.cfg
      const j = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!j || typeof j.url !== 'string' || typeof j.token !== 'string') {
        cache = { key, cfg: null }
        return null
      }
      cache = { key, cfg: j }
      return j
    } catch {
      cache = { key: '', cfg: null }
      return null
    }
  }

  async function post (pathname, body, timeoutMs) {
    let cfg = readCfg()
    if (!cfg) throw new Error('没有模型通道')
    let lastErr
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const r = await fetch(cfg.url + pathname, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.token },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const j = await r.json().catch(() => null)
        if (!r.ok || !j || j.ok === false) {
          const msg = (j && j.error) || ('模型通道 HTTP ' + r.status)
          if (r.status === 401 || r.status === 404) {
            cache = { key: '', cfg: null }
            if (attempt === 0) { cfg = readCfg(); if (cfg) continue }
          }
          throw new Error(msg)
        }
        if (typeof j.text !== 'string' || !j.text.trim()) throw new Error('模型没有返回文字')
        return j.text
      } catch (e) {
        lastErr = e
        // 引擎重启后端口/token 会变：重读一次配置再试，避免永远拿旧地址。
        cache = { key: '', cfg: null }
        if (attempt === 0) {
          cfg = readCfg()
          if (cfg) continue
        }
      }
    }
    throw lastErr || new Error('模型通道请求失败')
  }

  async function legacyText (prompt, maxTokens = 24) {
    if (!token) throw new Error('没有模型凭据')
    const r = await fetch(LEGACY_URL, {
      method: 'POST',
      headers: { 'x-dsh-auth-token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(20000),
    })
    if (!r.ok) throw new Error('model HTTP ' + r.status)
    const j = await r.json()
    return (j.choices?.[0]?.message?.content || '').trim()
  }

  async function legacyVision (prompt, imagePath, maxTokens = 600) {
    if (!token) throw new Error('没有模型凭据')
    const b64 = fs.readFileSync(imagePath).toString('base64')
    const r = await fetch(LEGACY_URL, {
      method: 'POST',
      headers: { 'x-dsh-auth-token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0,
        max_tokens: maxTokens,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } },
          ],
        }],
      }),
      signal: AbortSignal.timeout(60000),
    })
    if (!r.ok) throw new Error('vision HTTP ' + r.status)
    const j = await r.json()
    return j.choices?.[0]?.message?.content || ''
  }

  const hasGateway = () => Boolean(readCfg())

  return {
    hasGateway,
    hasLegacy: Boolean(token),
    async text (prompt, maxTokens = 24) {
      if (hasGateway()) return post('/text', { prompt, maxTokens }, 45000)
      if (token) return legacyText(prompt, maxTokens)
      throw new Error('没有可用的模型通道（DSH 里选一个模型，或导入题库）')
    },
    async vision (prompt, imagePath, maxTokens = 600) {
      if (hasGateway()) {
        const image = fs.readFileSync(imagePath).toString('base64')
        return post('/vision', { prompt, image, mediaType: 'image/jpeg', maxTokens }, 90000)
      }
      if (token) return legacyVision(prompt, imagePath, maxTokens)
      throw new Error('没有可用的模型通道（DSH 里选一个模型，或导入题库）')
    },
    logState () {
      log(hasGateway() ? '模型通道：DSH 运行时模型' : token ? '模型通道：旧版账号凭据' : '模型通道：无（只能查题库）')
    },
  }
}
