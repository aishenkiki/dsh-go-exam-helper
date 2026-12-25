// 把 DSH 引擎里的「当前默认模型」暴露成一个仅本机可达的小 HTTP 通道。
// 旧版插件直接读 .credentials.yaml 里的账号 token 去调 api.deepseek.com；
// DSH 0.3 起账号凭据改由运行时管理（deepseekAuth / 各 provider 适配器），
// 插件读不到旧 token。这里改为让 watcher 进程通过 loopback 请求宿主里的 ctx.llm，
// 这样不管是官方账号、自定义 provider 还是 WorkBuddy 渠道，都走同一套已配置模型。
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const MAX_BODY = 12 * 1024 * 1024
const CONFIG_NAME = 'model.json'

export function modelConfigPath (dir) {
  return path.join(dir, CONFIG_NAME)
}

export function readModelConfig (dir) {
  try {
    const j = JSON.parse(fs.readFileSync(modelConfigPath(dir), 'utf8'))
    if (!j || typeof j.url !== 'string' || typeof j.token !== 'string') return null
    return j
  } catch {
    return null
  }
}

function writeModelConfig (dir, cfg) {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = modelConfigPath(dir) + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(cfg), { mode: 0o600 })
  fs.renameSync(tmp, modelConfigPath(dir))
  try { fs.chmodSync(modelConfigPath(dir), 0o600) } catch {}
}

function service (ctx, name) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
    return ctx[name]
  } catch {
    return undefined
  }
}

function json (res, code, body) {
  const text = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('请求太大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function pickEffort (info, wanted) {
  const r = info && info.reasoning
  if (!r || !Array.isArray(r.efforts) || r.efforts.length === 0) return undefined
  const ids = r.efforts.map((e) => e.id)
  // 答题只要一个短 JSON：能关思考就关，省时间也省 token。
  if (ids.includes('off')) return 'off'
  if (wanted && ids.includes(wanted)) return wanted
  if (r.defaultEffort && ids.includes(r.defaultEffort)) return r.defaultEffort
  return ids[0]
}

async function resolveSelection (ctx, { needImage }) {
  const llm = service(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function') throw new Error('DSH 的模型服务不可用')

  let provider
  let model
  let wanted
  try {
    const sel = service(ctx, 'agentDefaultModel')?.currentSelection?.()
    if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string') {
      provider = sel.provider
      model = sel.model
      wanted = sel.reasoningEffort
    }
  } catch {}

  let providers = []
  try { providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [] } catch {}
  if ((!provider || !model) && providers.length) {
    provider = provider || providers[0].id
    try {
      const models = await llm.listModels(provider)
      model = model || models?.[0]?.id
    } catch {}
  }
  if (!provider || !model) throw new Error('没有可用的模型，请先在 DSH 里选一个模型')

  let info = await llm.resolveModelInfo(provider, model)
  if (needImage && !(info.inputModalities || []).includes('image')) {
    let found = null
    for (const p of providers) {
      let models = []
      try { models = await llm.listModels(p.id) } catch { continue }
      for (const m of models) {
        if (!(m.inputModalities || []).includes('image')) continue
        try {
          const mi = await llm.resolveModelInfo(p.id, m.id)
          if ((mi.inputModalities || m.inputModalities || []).includes('image')) {
            found = { provider: p.id, model: m.id, info: mi }
            break
          }
        } catch {}
      }
      if (found) break
    }
    if (!found) throw new Error('当前没有支持图片输入的模型')
    provider = found.provider
    model = found.model
    info = found.info
    wanted = undefined
  }

  return { llm, provider, model, info, effort: pickEffort(info, wanted) }
}

async function askLlm (ctx, { prompt, image, mediaType, maxTokens, needImage }) {
  const { llm, provider, model, effort, info } = await resolveSelection(ctx, { needImage })
  const content = [{ type: 'text', text: String(prompt || '') }]
  if (image) {
    const attachments = service(ctx, 'attachments')
    if (!attachments || typeof attachments.admitPromptContent !== 'function') {
      throw new Error('图片附件服务不可用')
    }
    const admitted = await attachments.admitPromptContent([{
      type: 'image',
      mediaType: mediaType || 'image/jpeg',
      data: String(image),
    }])
    if (Array.isArray(admitted)) content.push(...admitted)
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('模型超时')), image ? 90000 : 45000)
  if (typeof timer.unref === 'function') timer.unref()
  let limit = Number.isFinite(maxTokens) && maxTokens > 0 ? Math.round(maxTokens) : (image ? 1200 : 600)
  // 模型不能关思考时，24 token 会被思考吃光；给思考留够余量，保证最终 JSON 能输出。
  if (info && info.reasoning && effort !== 'off') limit = Math.max(limit, image ? 2048 : 1024)
  const options = {
    provider,
    model,
    messages: [{ role: 'user', content }],
    maxTokens: limit,
    signal: ac.signal,
  }
  if (effort) options.reasoningEffort = effort

  let text = ''
  let fallback = ''
  let finish
  try {
    for await (const chunk of llm.stream(options)) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') fallback += chunk.block.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  } finally {
    clearTimeout(timer)
  }
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const f = finish.failure || {}
    throw new Error(f.message || f.code || (finish.kind === 'aborted' ? '模型调用被取消' : '模型调用失败'))
  }
  return (text || fallback).trim()
}

/**
 * 启动模型通道；返回 dispose。
 * 只在宿主有 llm 服务时调用（apply 里通过 ctx.inject(['llm'], …) 进入）。
 */
export function startModelGateway (ctx, dir, { warn = (m) => console.warn(m) } = {}) {
  const token = crypto.randomBytes(24).toString('hex')
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, 502, { ok: false, error: String((e && e.message) || e).slice(0, 200) })
      else res.end()
    })
  })

  async function handle (req, res) {
    const host = String(req.headers.host || '')
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) return json(res, 403, { ok: false, error: '仅允许本机访问' })
    if (req.headers.authorization !== 'Bearer ' + token) return json(res, 401, { ok: false, error: 'unauthorized' })
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (req.method === 'GET' && pathname === '/health') return json(res, 200, { ok: true, v: 1 })
    if (req.method !== 'POST' || (pathname !== '/text' && pathname !== '/vision')) return json(res, 404, { ok: false, error: 'not found' })
    let body
    try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'bad json' }) }
    if (!body || typeof body.prompt !== 'string' || !body.prompt) return json(res, 400, { ok: false, error: 'prompt required' })
    const vision = pathname === '/vision'
    if (vision && (typeof body.image !== 'string' || !body.image)) return json(res, 400, { ok: false, error: 'image required' })
    const text = await askLlm(ctx, {
      prompt: body.prompt,
      image: vision ? body.image : undefined,
      mediaType: typeof body.mediaType === 'string' ? body.mediaType : 'image/jpeg',
      maxTokens: Number(body.maxTokens) || (vision ? 1200 : 600),
      needImage: vision,
    })
    json(res, 200, { ok: true, text })
  }

  let disposed = false
  let port = 0
  const ready = new Promise((resolve) => {
    server.once('error', (e) => {
      warn('[exam-helper] 模型通道启动失败：' + (e && e.message))
      resolve()
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      port = addr && typeof addr === 'object' ? addr.port : 0
      if (disposed || !port) { resolve(); return }
      try {
        writeModelConfig(dir, {
          v: 1,
          url: 'http://127.0.0.1:' + port,
          token,
          provider: 'dsh-llm',
          at: Date.now(),
        })
      } catch (e) {
        warn('[exam-helper] 写入模型通道配置失败：' + (e && e.message))
      }
      resolve()
    })
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    try { server.close() } catch {}
    try {
      const cur = readModelConfig(dir)
      if (cur && cur.token === token) fs.rmSync(modelConfigPath(dir), { force: true })
    } catch {}
  }
  if (ctx && typeof ctx.effect === 'function') {
    try { ctx.effect(() => () => dispose(), 'exam-helper: model gateway') } catch {}
  }
  if (typeof ready.catch === 'function') ready.catch(() => {})
  return { dispose, ready }
}
