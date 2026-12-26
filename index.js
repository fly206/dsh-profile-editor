/**
 * Host half of @fly206/dsh-profile-editor.
 *
 * Owns three HTTP routes consumed by the Client page:
 *   GET  /dsh-profile-editor/read     -> { path, text }
 *   POST /dsh-profile-editor/save     -> { ok, path } | { ok:false, error }
 *   POST /dsh-profile-editor/restart  -> { ok, ...result } | { ok:false, error }
 *
 * The restart logic is a trimmed port of dsh-market's self-restart
 * (`lib/restart.js` + `lib/dsh-cli.js`), which is itself the result of many
 * real-world fixes. We keep the parts that matter for a config editor:
 *   - replay the exact launch invocation (argv + execArgv + cwd),
 *   - a detached helper that waits for the listening port to be released
 *     before spawning the replacement (avoids EADDRINUSE),
 *   - refuse under a supervisor / debugger / non-local request,
 * and drop the market-specific recovery surface, plugin inventory handoff,
 * and Windows PowerShell console gymnastics (documented below where relevant).
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import inspector from 'node:inspector'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const ROUTE = '/dsh-profile-editor'
const API = {
  read: `${ROUTE}/read`,
  save: `${ROUTE}/save`,
  restart: `${ROUTE}/restart`,
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  response.end(text)
}

// ---- request trust (loopback + same-origin), mirroring dsh-market's fence ----

function loopbackAuthority(host) {
  if (host === undefined) return false
  const name = host.split(':')[0].toLowerCase()
  return name === 'localhost' || name === '127.0.0.1' || name === '::1' || name === '[::1]'
}

function requestDebug(request) {
  return {
    host: request.headers.host,
    origin: request.headers.origin,
    site: request.headers['sec-fetch-site'],
    remote: request.socket?.remoteAddress,
    forwarded: request.headers['forwarded'] ?? request.headers['x-forwarded-for'] ?? request.headers['x-real-ip'],
  }
}

export function trustedRequest(request, method) {
  const host = request.headers.host
  const origin = request.headers.origin
  const site = request.headers['sec-fetch-site']
  const address = request.socket?.remoteAddress
  const isLoopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'

  // Explicit cross-site is always refused.
  if (site === 'cross-site') return false
  // Desktop's document proxy strips host/origin on a loopback socket.
  if (isLoopback && host === undefined && origin === undefined) return true

  // GET /read returns cordis.patch.yml in full: if a user wrote plaintext API keys
  // into it (instead of apiKeyEnv), those values would leak. So /read requires a
  // genuine same-origin browser context (or loopback local tools with Host), never
  // an unauthenticated request from a remote non-browser client.
  if (method === 'GET') {
    if (host === undefined) return false
    if (origin !== undefined) {
      try {
        const parsed = new URL(origin)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
        if (parsed.host !== host) return false
      } catch {
        return false
      }
    }
    return site === 'same-origin' || (isLoopback && site === undefined && origin === undefined)
  }

  // Mutating operations (save / restart) require a genuine same-origin page:
  // a real browser POST always carries Origin == Host; a foreign page cannot
  // forge ours, and a JSON POST cross-origin would be stopped by preflight.
  if (host === undefined) return false
  if (origin === undefined) return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.host === host
  } catch {
    return false
  }
}

// ---- restart safety gates ----

function detectedSupervisor(env = process.env, ppid = process.ppid) {
  const set = (name) => (env[name] ?? '') !== ''
  if (!set('INVOCATION_ID') && !set('JOURNAL_STREAM')) return null
  if (ppid === 1) return 'systemd'
  try {
    const comm = readFileSync(`/proc/${String(ppid)}/comm`, 'utf8').trim()
    if (comm === 'systemd') return 'systemd'
  } catch { /* not linux or gone */ }
  return null
}

function detectedDebugger() {
  if (inspector.url()) return 'inspector'
  const flags = (tokens) => tokens.some((t) => /^--(inspect|inspect-brk|inspect-port|inspect-wait|debug-brk|debug)(=|$)/u.test(t))
  if (flags(process.execArgv)) return 'inspector'
  if (flags((process.env.NODE_OPTIONS ?? '').trim().split(/\s+/u).filter(Boolean))) return 'inspector'
  return null
}

function servingPort(request) {
  const local = request.socket?.localPort
  if (typeof local === 'number' && local > 0 && local < 65536) return local
  const host = request.headers.host
  const match = typeof host === 'string' ? /:(\d{1,5})$/u.exec(host) : null
  if (match === null) return null
  const port = Number(match[1])
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
}

function nodeExecutable() {
  const argv0 = process.argv0
  try {
    if (argv0 && resolve(argv0) && existsSync(argv0)) return argv0
  } catch { /* fall through */ }
  return process.execPath
}

/** The exact invocation that booted this host, replayed on restart. */
function restartLaunch() {
  const entry = process.argv[1]
  if (entry && /(?:bin\.(?:js|ts)|dsh)$/u.test(entry)) {
    const abs = resolve(entry)
    return {
      file: nodeExecutable(),
      args: [...process.execArgv, abs, ...process.argv.slice(2)],
      cwd: /[\\/][^\\/]+\.asar[\\/]/iu.test(abs) ? process.cwd() : dirname(abs),
    }
  }
  return { file: 'dsh', args: [...process.argv.slice(2)], cwd: process.cwd(), viaShell: process.platform === 'win32' }
}

function respawnInvocation(launch) {
  if (process.platform !== 'win32') {
    return { file: launch.file, args: launch.args, cwd: launch.cwd, detached: true, windowsHide: false }
  }
  // dsh-market wraps in a hidden PowerShell so console children don't pop a
  // visible window. Kept here in condensed form.
  const quote = (part) => `'${String(part).replace(/'/g, "''")}'`
  const file = launch.viaShell && !/\.(?:cmd|bat)$/iu.test(launch.file) ? `${launch.file}.cmd` : launch.file
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-WindowStyle', 'Hidden', '-Command',
      [`& ${quote(file)}`, ...launch.args.map(quote)].join(' ')],
    cwd: launch.cwd,
    detached: false,
    windowsHide: true,
  }
}

/** The detached helper: wait for the port to free, spawn, then verify it came up. */
function restartHelperSource(spawned, port, logOut, logErr) {
  return [
    "const { spawn } = require('node:child_process')",
    "const fs = require('node:fs')",
    "const net = require('node:net')",
    `const file = ${JSON.stringify(spawned.file)}`,
    `const args = ${JSON.stringify(spawned.args)}`,
    `const cwd = ${JSON.stringify(spawned.cwd)}`,
    `const detached = ${JSON.stringify(spawned.detached)}`,
    `const windowsHide = ${JSON.stringify(spawned.windowsHide)}`,
    `const logOut = ${JSON.stringify(logOut)}`,
    `const logErr = ${JSON.stringify(logErr)}`,
    `const port = ${JSON.stringify(port)}`,
    "const sleep = (ms) => new Promise(r => setTimeout(r, ms))",
    "const note = (line) => { try { fs.appendFileSync(logErr, '[profile-editor] ' + line + '\\n') } catch {} }",
    'process.on("uncaughtException", (e) => note("helper crashed: " + (e && e.stack ? e.stack : e)))',
    'const listening = () => new Promise((resolve) => {',
    '  if (!port) { resolve(false); return }',
    '  const probe = net.connect({ host: "127.0.0.1", port })',
    '  const done = (v) => { probe.destroy(); resolve(v) }',
    '  probe.on("connect", () => done(true))',
    '  probe.on("error", () => done(false))',
    '  setTimeout(() => done(false), 500)',
    '})',
    'const main = async () => {',
    '  note("helper up for port " + String(port))',
    '  if (port) {',
    '    const until = Date.now() + 30000',
    '    while (Date.now() < until && await listening()) await sleep(250)',
    '    await sleep(300)',
    '  } else { await sleep(1500) }',
    '  try {',
    '    const out = fs.openSync(logOut, "a")',
    '    const err = fs.openSync(logErr, "a")',
    '    const child = spawn(file, args, { cwd, detached, stdio: ["ignore", out, err], env: process.env, windowsHide })',
    '    child.on("error", (e) => note("could not start replacement: " + (e && e.message ? e.message : e)))',
    '    child.unref()',
    '    note("replacement started (pid " + String(child.pid) + ")")',
    '  } catch (e) { note("spawn failed: " + (e && e.stack ? e.stack : e)); return }',
    '  if (!port) { await sleep(3000); return }',
    '  const started = Date.now()',
    '  while (Date.now() - started < 60000) { await sleep(500); if (!(await listening())) continue;',
    '    let steady = true',
    '    for (let i = 0; i < 16; i++) { await sleep(500); if (!(await listening())) { steady = false; break } }',
    '    if (steady) { note("replacement is up"); return }',
    '  }',
    '  note("replacement did not come up on port " + String(port) + " — check " + logOut)',
    '}',
    'main()',
  ].join('\n')
}

function scheduleRestart(port) {
  const launch = restartLaunch()
  const spawned = respawnInvocation(launch)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const logOut = join(tmpdir(), `dsh-profile-editor-restart-${stamp}.out.log`)
  const logErr = join(tmpdir(), `dsh-profile-editor-restart-${stamp}.err.log`)
  const helper = spawn(nodeExecutable(), ['-e', restartHelperSource(spawned, port, logOut, logErr)], {
    detached: true, stdio: 'ignore', env: process.env, windowsHide: true,
  })
  helper.unref()
  setTimeout(() => { try { process.kill(process.pid, 'SIGTERM') } catch {} }, 500)
  return { helperPid: helper.pid, logOut, logErr }
}

// ---- yaml validation (best effort, no hard dependency on a specific parser) ----

function validateYaml(text) {
  let yaml
  try { yaml = require('js-yaml') } catch { return { ok: true, skipped: true } }
  try { yaml.load(text); return { ok: true } }
  catch (error) { return { ok: false, error: error.message ?? String(error) } }
}

function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  const selected = fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
  const expanded = selected === '~' ? homedir()
    : selected.startsWith('~/') || selected.startsWith('~\\') ? join(homedir(), selected.slice(2))
    : selected
  return resolve(expanded)
}

function activeProfileName() {
  // Same precedence as dsh-market: --profile flag, then env, then 'web'.
  const argv = process.argv
  const flag = argv.indexOf('--profile')
  if (flag !== -1 && argv[flag + 1] && !argv[flag + 1].startsWith('-')) return argv[flag + 1]
  if (process.env.DSH_PROFILE && process.env.DSH_PROFILE.trim() !== '') return process.env.DSH_PROFILE.trim()
  return 'web'
}

/** Resolve cordis.patch.yml the way dsh-market resolves the profile dir. */
function patchPath() {
  const candidates = []
  if (process.env.DSH_PROFILE_DIR) candidates.push(process.env.DSH_PROFILE_DIR)
  candidates.push(join(resolveDshHome(), 'profiles', activeProfileName()))
  for (const dir of candidates) {
    const candidate = join(dir, 'cordis.patch.yml')
    try { if (existsSync(candidate)) return candidate } catch { /* keep looking */ }
  }
  return join(candidates[candidates.length - 1], 'cordis.patch.yml')
}

/** Apply registers the HTTP routes. Requires webServer service. */
export function apply(ctx) {
  const disposers = []

  ctx.inject(['webServer'], (scope) => {
    const web = scope.webServer

    const reg = (route) => disposers.push(web.register(route))

    reg({
      kind: 'exact',
      path: API.read,
      handler: (request, response) => {
        if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
        if (!trustedRequest(request, 'GET')) { sendJson(response, 403, { ok: false, error: 'untrusted request', debug: requestDebug(request) }); return }
        const path = patchPath()
        if (path === null) { sendJson(response, 500, { ok: false, error: 'DSH_PROFILE_DIR is not set' }); return }
        try {
          const text = readFileSync(path, 'utf8')
          sendJson(response, 200, { ok: true, path, text })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    })

    reg({
      kind: 'exact',
      path: API.save,
      handler: (request, response) => {
        if (request.method !== 'POST') { response.writeHead(405, { allow: 'POST' }); response.end(); return }
        if (!trustedRequest(request, 'POST')) { sendJson(response, 403, { ok: false, error: 'untrusted request', debug: requestDebug(request) }); return }
        const path = patchPath()
        if (path === null) { sendJson(response, 500, { ok: false, error: 'DSH_PROFILE_DIR is not set' }); return }
        let raw = ''
        request.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 8 * 1024 * 1024) request.destroy()
        })
        request.on('end', () => {
          try {
            const body = JSON.parse(raw || '{}')
            if (typeof body.text !== 'string') { sendJson(response, 400, { ok: false, error: 'text must be a string' }); return }
            const check = validateYaml(body.text)
            if (!check.ok) { sendJson(response, 400, { ok: false, error: `YAML 语法错误: ${check.error}` }); return }
            // Atomic write: temp file beside the target, then rename.
            const tmp = join(dirname(path), `.cordis.patch.yml.editor-${process.pid}.tmp`)
            writeFileSync(tmp, body.text, 'utf8')
            renameSync(tmp, path)
            sendJson(response, 200, { ok: true, path, validated: check.skipped !== true })
          } catch (error) {
            sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
          }
        })
      },
    })

    reg({
      kind: 'exact',
      path: API.restart,
      handler: (request, response) => {
        if (request.method !== 'POST') { response.writeHead(405, { allow: 'POST' }); response.end(); return }
        if (!trustedRequest(request, 'POST')) { sendJson(response, 403, { ok: false, error: 'untrusted request', debug: requestDebug(request) }); return }
        if (detectedSupervisor() !== null) { sendJson(response, 403, { ok: false, error: '进程受 supervisor 管理，重启已禁用' }); return }
        if (detectedDebugger() !== null) { sendJson(response, 403, { ok: false, error: '调试器占用，重启已禁用' }); return }
        try {
          const result = scheduleRestart(servingPort(request))
          sendJson(response, 202, { ok: true, ...result })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    })
  })

  ctx.effect(() => () => { for (const dispose of disposers.splice(0)) { try { dispose() } catch {} } }, 'profile-editor: routes')
}
