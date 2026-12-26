import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { decideAccess, createDeviceListTracker, normalizeIp, isApprovedDeviceInfo } from '../lib/access.js'

const LOCAL_IPS = new Set(['127.0.0.1', '::1', '192.0.2.50', '10.0.0.2'])

function makeReq({ method = 'GET', remote = '203.0.113.9', host = '192.0.2.50:3080', origin, site } = {}) {
  const headers = { host }
  if (origin !== undefined) headers.origin = origin
  if (site !== undefined) headers['sec-fetch-site'] = site
  return { method, headers, socket: { remoteAddress: remote } }
}

function makeHub(initialDevices, bindings) {
  const map = new Map()
  let listener = null
  const tracker = createDeviceListTracker((cb) => {
    listener = cb
    cb({ type: 'snapshot', devices: initialDevices })
    return () => { listener = null }
  })
  const deviceHub = {
    lookup(peer) { return bindings.get(peer) },
  }
  return {
    tracker, deviceHub,
    emit(ev) { if (listener) listener(ev) },
    get disposedCheck() { return listener === null },
  }
}

const info = (id, status = 'live') => ({
  id, kind: 'browser', secure: false,
  states: [{ source: 'dsh/admission', status: status === 'live' ? 'unknown' : status }],
  ...(status === 'live' ? { states: [{ source: 'dsh/gateway', status: 'live' }] } : {}),
})
const peerOf = (id) => ({ principal: { kind: 'owner' }, _tag: id })

test('IP normalization handles IPv4-mapped IPv6 and brackets', () => {
  assert.equal(normalizeIp('::ffff:127.0.0.1'), '127.0.0.1')
  assert.equal(normalizeIp('::ffff:192.0.2.50'), '192.0.2.50')
  assert.equal(normalizeIp('[::1]'), '::1')
})

test('local machine allowed via loopback AND its own LAN IP (not pinned to 127.0.0.1)', () => {
  const hub = makeHub([], new Map())
  // 127.0.0.1 本机
  assert.equal(decideAccess({ request: makeReq({ remote: '127.0.0.1' }), peer: undefined, localIps: LOCAL_IPS, ...hub }).allowed, true)
  // 本机局域网 IP 作为源地址（用户在本机浏览器输 192.0.2.50 打开）
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.50', host: '192.0.2.50:3080' }), peer: undefined, localIps: LOCAL_IPS, ...hub }).allowed, true)
  // IPv4-mapped 本机 IP
  assert.equal(decideAccess({ request: makeReq({ remote: '::ffff:192.0.2.50' }), peer: undefined, localIps: LOCAL_IPS, ...hub }).allowed, true)
  hub.tracker.dispose()
})

test('all paired devices in Remote Connection list are allowed regardless of count', () => {
  const pA = peerOf('A'), pB = peerOf('B')
  const hub = makeHub([info('dev-1'), info('dev-2')], new Map([[pA, info('dev-1')], [pB, info('dev-2')]]))
  for (const peer of [pA, pB]) {
    const d = decideAccess({ request: makeReq({ remote: '192.0.2.200' }), peer, localIps: LOCAL_IPS, ...hub })
    assert.equal(d.allowed, true)
    assert.equal(d.reason, 'paired-device')
  }
  hub.tracker.dispose()
})

test('devices outside list are denied (403), including pending-pairing devices', () => {
  const pOut = peerOf('OUT'), pPending = peerOf('PEND'), pNoBind = peerOf('NOBIND')
  const pListed = peerOf('LISTED')
  const pPendingInfo = { id: 'dev-pend', states: [{ source: 'dsh/admission', status: 'pending' }] }
  const hub = makeHub([info('dev-1'), pPendingInfo], new Map([
    [pOut, info('dev-out')], [pPending, pPendingInfo], [pListed, info('dev-1')],
  ]))
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.201' }), peer: pOut, localIps: LOCAL_IPS, ...hub }).status, 403)
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.202' }), peer: pPending, localIps: LOCAL_IPS, ...hub }).allowed, false)
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.203' }), peer: pNoBind, localIps: LOCAL_IPS, ...hub }).allowed, false)
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.204' }), peer: undefined, localIps: LOCAL_IPS, ...hub }).allowed, false)
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.204' }), peer: pListed, localIps: LOCAL_IPS, ...hub }).allowed, true)
  hub.tracker.dispose()
})

test('removing a device from the list immediately revokes access while other listed devices keep access', () => {
  const pA = peerOf('A'), pB = peerOf('B')
  const infoB = info('dev-2')
  const hub = makeHub([info('dev-1'), infoB], new Map([[pA, info('dev-1')], [pB, infoB]]))
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.200' }), peer: pB, localIps: LOCAL_IPS, ...hub }).allowed, true)

  // 模拟官方从目录移除该设备（退出登录/移除）
  hub.emit({ type: 'removed', deviceId: 'dev-2' })
  const afterRemove = decideAccess({ request: makeReq({ remote: '192.0.2.200' }), peer: pB, localIps: LOCAL_IPS, ...hub })
  assert.equal(afterRemove.allowed, false)
  assert.equal(afterRemove.reason, 'device-not-in-list')
  // 其他列表内设备不受影响
  assert.equal(decideAccess({ request: makeReq({ remote: '192.0.2.199' }), peer: pA, localIps: LOCAL_IPS, ...hub }).allowed, true)

  hub.tracker.dispose()
  assert.equal(hub.disposedCheck, true)
})

test('cross-site CSRF is refused even from local IP; same-origin POST allowed', () => {
  const hub = makeHub([], new Map())
  assert.equal(decideAccess({
    request: makeReq({ method: 'POST', remote: '127.0.0.1', site: 'cross-site' }),
    peer: undefined, localIps: LOCAL_IPS, ...hub,
  }).reason, 'cross-site')

  assert.equal(decideAccess({
    request: makeReq({ method: 'POST', remote: '127.0.0.1', host: '127.0.0.1:3080', origin: 'https://evil.example' }),
    peer: undefined, localIps: LOCAL_IPS, ...hub,
  }).allowed, false)

  assert.equal(decideAccess({
    request: makeReq({ method: 'POST', remote: '127.0.0.1', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', site: 'same-origin' }),
    peer: undefined, localIps: LOCAL_IPS, ...hub,
  }).allowed, true)
  hub.tracker.dispose()
})
