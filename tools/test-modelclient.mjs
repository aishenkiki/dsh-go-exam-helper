// watcher 侧模型客户端测试：本机模型通道 + 旧版凭据兜底分支。
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createModelClient } from '../payload/lib/modelclient.js'
import { createAnswerer } from '../payload/lib/model.mjs'
import { readAndAnswer } from '../payload/lib/vision.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-mc-'))
const seen = []
const server = http.createServer((req, res) => {
  let b = ''
  req.on('data', (c) => { b += c })
  req.on('end', () => {
    const j = JSON.parse(b)
    seen.push({ path: req.url, auth: req.headers.authorization, j })
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/text') res.end(JSON.stringify({ ok: true, text: '答案：{"answer":"C"}' }))
    else res.end(JSON.stringify({ ok: true, text: '{"question":"题目?","options":["甲","乙","丙"],"answer":"B","confidence":"high"}' }))
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify({ v: 1, url: 'http://127.0.0.1:' + port, token: 't0k', provider: 'dsh-llm' }))

const logs = []
const client = createModelClient({ dir, token: null, log: (m) => logs.push(m) })
console.log('gateway?', client.hasGateway(), 'legacy?', client.hasLegacy)

const text = await client.text('hi', 24)
console.log('text ->', JSON.stringify(text), 'auth', seen[0].auth)
if (!text.includes('"C"')) throw new Error('text 通道失败')

const answer = createAnswerer({ token: null, client, cacheFile: path.join(dir, 'answers.json'), log: () => {} })
const ans = await answer('sig1', '题目?', [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }, { letter: 'C', text: '丙' }], false)
console.log('answerer ->', ans)
if (!ans || ans.letter !== 'C') throw new Error('答题器没用上模型通道')

const shot = path.join(dir, 'shot.jpg')
fs.writeFileSync(shot, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
const v = await readAndAnswer(shot, { token: null, client, fs, multi: false, graphic: false })
console.log('vision ->', v.answer, v.options.length, 'auth', seen[seen.length - 1].auth)
if (!v || v.answer !== 'B') throw new Error('视觉通道失败')

// 引擎重启/端口变化：旧配置失效后重读 model.json 重试
server.close()
await new Promise((r) => server.close(r))
const server2 = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, text: 'recovered' }))
})
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify({ v: 1, url: 'http://127.0.0.1:' + server2.address().port, token: 't1k', provider: 'dsh-llm' }))
const again = await client.text('hi')
console.log('after restart ->', again)
if (again !== 'recovered') throw new Error('配置刷新重试失败')
server2.close()

// 既没通道也没旧凭据：报错信息要像人话
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-mc2-'))
const bare = createModelClient({ dir: empty, token: null })
await bare.text('x').then(() => { throw new Error('应报错') }, (e) => console.log('no model ->', e.message))
fs.rmSync(empty, { recursive: true, force: true })
fs.rmSync(dir, { recursive: true, force: true })
console.log('watcher 模型客户端测试通过')
