// 用假的 ctx.llm 测试 modelgateway：模拟 0.3 引擎的服务形状与 chunk 流。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startModelGateway, readModelConfig } from '../lib/modelgateway.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-gw-'))
let lastOptions = null
const fakeLlm = {
  listProviders: () => [{ id: 'p0' }, { id: 'p1' }],
  listModels: async (p) => p === 'p0' ? [{ id: 'text-only', inputModalities: ['text'] }] : [{ id: 'vision', inputModalities: ['text', 'image'] }],
  resolveModelInfo: async (p, m) => p === 'p1'
    ? { provider: p, id: m, inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } }
    : { provider: p, id: m, inputModalities: ['text'] },
  async *stream (opts) {
    lastOptions = opts
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '{"answer":"B"}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
let admittedInput = null
const fakeAttachments = {
  admitPromptContent: async (parts) => {
    admittedInput = parts
    return parts.map((p) => p.type === 'image' ? { type: 'image', attachment: { attachmentId: 'sha256:test' } } : { type: 'text', text: p.text })
  },
}
const services = {
  llm: fakeLlm,
  attachments: fakeAttachments,
  agentDefaultModel: { currentSelection: () => ({ provider: 'p0', model: 'text-only', reasoningEffort: 'max' }) },
}
const ctx = {
  get: (name) => services[name],
  effect: (fn) => fn(),
}

const gw = startModelGateway(ctx, dir, { warn: (m) => console.log('WARN', m) })
await gw.ready
const cfg = readModelConfig(dir)
if (!cfg) throw new Error('model.json 没写出')
console.log('config', cfg.url, cfg.provider, cfg.token.length)

const call = async (pathname, body, auth = 'Bearer ' + cfg.token) => {
  const r = await fetch(cfg.url + pathname, {
    method: 'POST',
    headers: { host: '127.0.0.1', authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: r.status, json: await r.json() }
}

const t = await call('/text', { prompt: '题目', maxTokens: 24 })
console.log('text:', t.status, t.json, 'used', lastOptions.provider, lastOptions.model, 'effort', lastOptions.reasoningEffort, 'maxTokens', lastOptions.maxTokens)
if (t.json.text !== '{"answer":"B"}') throw new Error('文本通道不对')
if (lastOptions.provider !== 'p0') throw new Error('应先用默认模型')

const v = await call('/vision', { prompt: '看图', image: Buffer.from('fakejpeg').toString('base64') })
console.log('vision:', v.status, v.json, 'used', lastOptions.provider, lastOptions.model, 'effort', lastOptions.reasoningEffort, 'parts', lastOptions.messages[0].content.map((p) => p.type).join(','))
if (lastOptions.provider !== 'p1') throw new Error('视觉应自动换到支持图片的模型')
if (!lastOptions.messages[0].content.some((p) => p.type === 'image')) throw new Error('图片没进请求')
if (!admittedInput || admittedInput[0].type !== 'image') throw new Error('没走附件准入')

const bad = await call('/text', { prompt: 'x' }, 'Bearer wrong')
console.log('bad auth:', bad.status, bad.json)
if (bad.status !== 401) throw new Error('鉴权没拦住')

gw.dispose()
if (readModelConfig(dir) !== null) throw new Error('dispose 后配置没清')
fs.rmSync(dir, { recursive: true, force: true })
console.log('模型通道测试通过')
