// 端到端：用假 ctx 走一遍 apply()，确认 panel 注册 + 模型通道起起来写 model.json。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-apply-'))
process.env.DSH_EXAM_DIR = dir

const { apply } = await import('../lib/index.js')
const registered = []
const services = {}
const ctx = {
  inject (names, cb) {
    const ok = names.every((n) => services[n] !== undefined || n === 'dshGo')
    if (!ok) return
    if (names.length === 1 && names[0] === 'dshGo') {
      return cb({
        dshGo: {
          panel: (id, def) => { registered.push(['panel', id, typeof def.view, typeof def.data]) },
          on: (id, fn) => { registered.push(['on', id]) },
        },
      })
    }
    return cb({
      get: (n) => services[n],
      effect: (fn) => fn(),
    })
  },
}
apply(ctx)
console.log('registered:', JSON.stringify(registered))
if (!registered.some((r) => r[1] === 'exam')) throw new Error('panel 没注册')
const version = fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim()
console.log('deployed version:', version)
if (version !== JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version) throw new Error('部署版本不对')

// 单独测试 llm 注入路径
const gwLog = console.log
services.llm = {
  listProviders: () => [{ id: 'x' }],
  listModels: async () => [{ id: 'm', inputModalities: ['text', 'image'] }],
  resolveModelInfo: async (p, m) => ({ provider: p, id: m, inputModalities: ['text', 'image'] }),
  async *stream () { yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } },
}
services.attachments = { admitPromptContent: async (parts) => parts }
services.agentDefaultModel = { currentSelection: () => ({ provider: 'x', model: 'm' }) }
apply(ctx)
await new Promise((r) => setTimeout(r, 300))
const cfgPath = path.join(dir, 'model.json')
if (!fs.existsSync(cfgPath)) throw new Error('llm 注入时没写 model.json')
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
const r = await fetch(cfg.url + '/text', {
  method: 'POST', headers: { host: '127.0.0.1', authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
  body: JSON.stringify({ prompt: 'hi' }),
})
const j = await r.json()
console.log('gateway call:', r.status, j)
if (j.text !== 'ok') throw new Error('通道调用失败')
fs.rmSync(dir, { recursive: true, force: true })
gwLog('apply 端到端测试通过')
process.exit(0)
