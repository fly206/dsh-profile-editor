import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'
import { collectLocalIpSet } from '../lib/access.js'

function mockRes() {
  return {
    status: 0, body: '', headers: {},
    writeHead(code, hdrs) { this.status = code; this.headers = hdrs ?? {} },
    end(text) { this.body = text ?? '' },
  }
}

test('registered HTTP routes enforce auth: required and list-based access end-to-end', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-policy-e2e-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  const fakePatch = path.join(tmpDir, 'cordis.patch.yml')
  fs.writeFileSync(fakePatch, '# hello test\n', 'utf8')
  process.env.DSH_PROFILE_DIR = tmpDir
  const lanIp = [...collectLocalIpSet()].find(ip => ip !== '127.0.0.1' && !ip.includes(':'))
  assert.ok(lanIp, 'expected at least one non-loopback IPv4 on this machine')

  const routes = []
  let dirListener = null
  const deviceInfoA = { id: 'devA', kind: 'browser', secure: false, states: [{ source: 'dsh/gateway', status: 'live' }] }
  const deviceInfoB = { id: 'devB', kind: 'phone', secure: false, states: [{ source: 'dsh/gateway', status: 'live' }] }
  const peerA = { principal: { kind: 'owner' } }
  const peerB = { principal: { kind: 'owner' } }
  const bindings = new Map([[peerA, deviceInfoA], [peerB, deviceInfoB]])

  const ctx = {
    effect(fn) { fn() },
    inject(deps, fn) {
      assert.ok(deps.includes('webServer') && deps.includes('deviceHub'))
      fn({
        webServer: { register(r) { routes.push(r); return () => {} } },
        deviceHub: {
          observeDirectory(cb) { dirListener = cb; cb({ type: 'snapshot', devices: [deviceInfoA, deviceInfoB] }); return () => {} },
          lookup(peer) { return bindings.get(peer) },
        },
      })
    },
  }
  apply(ctx)

  const readRoute = routes.find(r => r.path.endsWith('/read'))
  const saveRoute = routes.find(r => r.path.endsWith('/save'))
  assert.ok(readRoute && saveRoute)
  assert.equal(readRoute.auth, 'required')

  // 1) 本机局域网源 IP（无 peer）也能读
  const resLocal = mockRes()
  await readRoute.handler({ method: 'GET', headers: { host: `${lanIp}:3080` }, socket: { remoteAddress: lanIp } }, resLocal, undefined)
  assert.equal(resLocal.status, 200)
  assert.equal(JSON.parse(resLocal.body).ok, true)

  // 2) 列表内两台设备（A 与 B）都能读
  for (const peer of [peerA, peerB]) {
    const res = mockRes()
    await readRoute.handler({ method: 'GET', headers: { host: `${lanIp}:3080` }, socket: { remoteAddress: '192.0.2.99' } }, res, peer)
    assert.equal(res.status, 200)
  }

  // 3) 列表外 peer 返回 403 JSON
  const resOut = mockRes()
  await readRoute.handler({ method: 'GET', headers: { host: `${lanIp}:3080` }, socket: { remoteAddress: '192.0.2.99' } }, resOut, { principal: { kind: 'owner' } })
  assert.equal(resOut.status, 403)
  assert.equal(JSON.parse(resOut.body).ok, false)

  // 4) 把 B 从列表移除后 B 再请求被拒（A 仍可写）
  dirListener({ type: 'removed', deviceId: 'devB' })
  const resB = mockRes()
  await readRoute.handler({ method: 'GET', headers: { host: `${lanIp}:3080` }, socket: { remoteAddress: '192.0.2.99' } }, resB, peerB)
  assert.equal(resB.status, 403)

  // A 执行真实 POST /save 保存新内容（先备份原临时文件逻辑，save 写进 tmpDir）
  await new Promise((resolve, reject) => {
    const resSave = mockRes()
    const req = { method: 'POST', headers: { host: `${lanIp}:3080`, origin: `http://${lanIp}:3080` }, socket: { remoteAddress: '192.0.2.88' }, handlers: {} }
    req.on = (ev, cb) => {
      if (ev === 'data') setImmediate(() => cb(Buffer.from(JSON.stringify({ text: '# saved by device A\n' }))))
      if (ev === 'end') setImmediate(cb)
      return req
    }
    resSave.end = (text) => { resSave.body = text; resolve() }
    saveRoute.handler(req, resSave, peerA)
  })
  assert.equal(fs.readFileSync(fakePatch, 'utf8'), '# saved by device A\n')
})
