/**
 * 访问控制策略：本机设备 ∪ 官方「远程连接」已配对设备列表。
 *
 * 规则（满足其一即可读写，另有跨站 CSRF 拦截）：
 * 1. 本机设备：TCP 来源 IP 属于本机所有网卡 IP 集合（127.0.0.1/::1 及本机网卡 IP，
 *    因此本机用局域网 IP 打开同样被视为本机，不受 Host 字符串限制）。
 * 2. 远程列表设备：请求已通过官方 webServer 凭据认证（auth: 'required'），且其
 *    Peer 在 ctx.deviceHub 中绑定到当前设备目录列表内的一台非待审批设备。
 *    设备被退出登录/移出列表后（lookup 解绑或目录移除），立即不再放行。
 *
 * @module dsh-profile-editor/lib/access
 */
import os from 'node:os'

export function normalizeIp(ip) {
  if (typeof ip !== 'string') return ''
  let s = ip.trim().toLowerCase()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  if (s.startsWith('::ffff:')) s = s.slice(7)
  const pct = s.indexOf('%')
  if (pct >= 0) s = s.slice(0, pct)
  return s
}

/** 收集本机所有网卡的 IP 地址集合（含回环）。 */
export function collectLocalIpSet() {
  const set = new Set(['127.0.0.1', '::1'])
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item && typeof item.address === 'string') set.add(normalizeIp(item.address))
    }
  }
  return set
}

export function isLocalSource(remoteAddress, localIps) {
  const ip = normalizeIp(remoteAddress)
  return ip !== '' && localIps.has(ip)
}

/** 是否为列表内「已允许」的设备（排除仍在等待配对审批的记录）。 */
export function isApprovedDeviceInfo(device) {
  if (!device || typeof device.id !== 'string') return false
  const states = Array.isArray(device.states) ? device.states : []
  return !states.some(s => s && s.source === 'dsh/admission' && s.status === 'pending')
}

/**
 * 订阅 deviceHub 设备目录并维护当前列表内设备 ID 快照。
 * 兼容官方 observeDirectory 事件：{type:'snapshot',devices} / {type:'updated',device} / {type:'removed',deviceId}。
 */
export function createDeviceListTracker(observeDirectory) {
  const map = new Map()
  let ready = false
  const handle = (event) => {
    if (!event || typeof event !== 'object') return
    if (event.type === 'snapshot') {
      map.clear()
      for (const d of event.devices ?? []) if (isApprovedDeviceInfo(d)) map.set(d.id, d)
      ready = true
    } else if (event.type === 'updated') {
      if (isApprovedDeviceInfo(event.device)) map.set(event.device.id, event.device)
      else if (event.device?.id) map.delete(event.device.id)
    } else if (event.type === 'removed') {
      map.delete(event.deviceId)
    }
  }
  const dispose = observeDirectory(handle)
  return {
    get ready() { return ready },
    has(id) { return map.has(id) },
    get size() { return map.size },
    dispose() { try { dispose() } catch {} },
  }
}

/** 跨站请求伪造（CSRF）基础防护：拒绝浏览器跨站网页提交，无论来源是否本机。 */
function isCrossSiteRequest(request) {
  const site = request?.headers?.['sec-fetch-site']
  if (site === 'cross-site') return true
  const method = String(request?.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return false
  const origin = request?.headers?.origin
  const host = request?.headers?.host
  if (origin !== undefined) {
    try {
      const u = new URL(origin)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return true
      return host === undefined || u.host !== host
    } catch {
      return true
    }
  }
  if (site !== undefined && site !== 'same-origin' && site !== 'same-site') return true
  return false
}

/**
 * 核心判定：返回 { allowed, reason, status?, deviceId? }。
 */
export function decideAccess({ request, peer, localIps, deviceHub, tracker }) {
  if (isCrossSiteRequest(request)) {
    return { allowed: false, status: 403, reason: 'cross-site' }
  }

  // 规则 1：本机设备（来源 IP 属于本机网卡 IP 集合）一律放行
  const remote = request?.socket?.remoteAddress
  if (isLocalSource(remote, localIps)) {
    return { allowed: true, reason: 'local' }
  }

  // 规则 2：官方「远程连接」列表内设备
  if (!peer || peer.principal?.kind !== 'owner') {
    return { allowed: false, status: 403, reason: 'peer-not-owner' }
  }
  if (!tracker || !tracker.ready) {
    return { allowed: false, status: 503, reason: 'device-list-not-ready' }
  }
  const info = deviceHub.lookup(peer)
  if (!info || typeof info.id !== 'string' || !tracker.has(info.id)) {
    return { allowed: false, status: 403, reason: 'device-not-in-list' }
  }
  return { allowed: true, reason: 'paired-device', deviceId: info.id }
}
