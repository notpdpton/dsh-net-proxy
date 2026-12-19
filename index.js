/**
 * Host half of 网络代理 (@notpdpton/dsh-net-proxy).
 *
 * Routes THIS Host process's outbound HTTP(S) through a proxy and tells the model
 * that the proxy exists. Three things make the implementation what it is:
 *
 *   1. TRANSPORT. `node:http.setGlobalProxyFromEnv()` is the one switch that
 *      reaches both stacks a Host request can travel on: undici's global
 *      dispatcher (what `fetch` resolves, so the model API, web_fetch and HTTP
 *      MCP servers) and `http(s).globalAgent` (what an SDK building its own
 *      request uses). Installing an undici dispatcher by hand would cover only
 *      the first. The function returns a `restore()` closure, which is exactly
 *      the disposer a Cordis effect wants.
 *
 *   2. SECRETS. That switch takes an ENVIRONMENT OBJECT. Handing it a synthetic
 *      one instead of writing `process.env` is what keeps a proxy password out of
 *      the process environment: children spawned by the shell tools inherit
 *      `process.env`, and a credential in it would be visible to every command
 *      the model runs. The password travels as URL userinfo into the agent and
 *      stops there; `process.env` is never touched, so nothing has to be stripped
 *      afterwards and no restore can leak it back.
 *
 *   3. LAYERING. The launcher may already have installed a policy from the user's
 *      own `http_proxy`/`ALL_PROXY` (`@deepseek-ai/dsh-http-proxy`). Installing on
 *      top leaves that policy in place underneath, and `restore()` returns to it
 *      rather than to a bare process — so switching this component off undoes
 *      exactly this component's change.
 *
 * This module imports NO npm package. The Host resolves plugin modules from the
 * profile, but a plugin linked from outside it cannot resolve `undici` or
 * `@deepseek-ai/schemastery` (verified), so the module deliberately depends only
 * on Node builtins and on services read from `ctx`. That is also why it declares
 * no `Config`: a schema would need schemastery. Settings live in the profile's
 * `net-proxy.json`, written through this component's own RPC channel.
 *
 * @module @notpdpton/dsh-net-proxy
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Host plugin name, used in diagnostics. */
export const name = 'netProxy'

/**
 * Soft dependencies only: every service below is reached through `ctx.inject`,
 * so a profile that composes this component without one of them still loads and
 * simply contributes less.
 */
export const inject = []

/** RPC channel the browser half and this half share. */
export const RPC_CHANNEL = '/net-proxy'

/**
 * The HTTP path the browser half POSTs to.
 *
 * A statically loaded client half has no module loader and no service directory —
 * its sandbox offers `fetch` and `ctx` only — so the shipped web server's exact
 * route is the channel it can actually reach. The path is namespaced under the
 * package name so it cannot collide with another plugin's route.
 */
export const ROUTE_PATH = '/net-proxy/state'

/** File name (beside the profile's patch) that holds the persisted settings. */
export const SETTINGS_FILE = 'net-proxy.json'

/** Credential reference naming the proxy password. */
export const PASSWORD_REF = 'DSH_NET_PROXY_PASSWORD'

/**
 * Loopback entries merged into every effective bypass list.
 *
 * A proxy that also serves the harness's own loopback traffic turns the Web UI,
 * the Connection transport and every local test server into a routing loop. The
 * native matcher does NOT bypass loopback on its own (verified: a bare
 * `127.0.0.1` target is proxied unless listed), so this is not optional.
 *
 * `::1` and `[::1]` are both listed because undici reads a bare `::1` as host
 * `:` port `1` and would therefore never bypass it.
 */
export const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]']

/** Proxy URL schemes this component routes through. */
export const SUPPORTED_SCHEMES = ['http:', 'https:', 'socks:', 'socks5:']

/** Settings sources, in the order `auto` tries them. */
export const MODES = ['auto', 'system', 'custom', 'env', 'direct']

/**
 * How the model is told that proxy routing is in force.
 *
 * - `off` says nothing.
 * - `system` writes a system-prompt section. Changing it alters the prompt prefix, so
 *   the provider's prompt cache for the whole conversation is invalidated.
 * - `append` adds a sourced runtime-context snapshot at the END of the conversation
 *   history (a user-role `<system-reminder>` message). The system prompt never changes,
 *   so existing prefix cache stays valid across toggles.
 */
export const PROMPT_MODES = ['off', 'system', 'append']

/** Proxy names this component reads from the launch environment. */
export const ENV_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']

/** Defaults for every persisted field. */
export const DEFAULT_SETTINGS = {
  /** Off by default: a component that silently rewrites routing on install would surprise the user. */
  enabled: false,
  /** How the model is told about routing when a proxy is active. Append is the cache-safe default. */
  promptMode: 'append',
  /** Where a proxy comes from when enabled. */
  mode: 'auto',
  /** The proxy endpoint used for both schemes. */
  proxy: '',
  /** Extra bypass entries, comma or semicolon separated. */
  noProxy: '',
  /** Basic-auth user name; the password lives in the credential store. */
  authUser: '',
  /** URL the UI's test button requests. */
  probeUrl: 'https://www.google.com',
}

/**
 * Schemes recognised well enough to explain why they are refused, rather than
 * reported as a malformed URL.
 */
const REJECTED_SCHEMES = new Map([
  ['socks5h:', 'socks5h:// is not supported by the Node transport; use socks5:// so the proxy resolves the name'],
  ['socks4:', 'socks4:// is not supported; use http://, https:// or socks5://'],
  ['socks4a:', 'socks4a:// is not supported; use http://, https:// or socks5://'],
  ['ftp:', 'only http, https and socks5 proxies are supported'],
  ['file:', 'only http, https and socks5 proxies are supported'],
])

// ---------------------------------------------------------------- pure logic

/**
 * Normalize one raw settings object into exactly {@link DEFAULT_SETTINGS}'s shape.
 *
 * The file is user-editable and may predate a field, so every unknown key is
 * dropped and every missing one takes its default. A value of the wrong type is
 * replaced by its default rather than coerced: a number in `mode` would otherwise
 * silently select nothing.
 *
 * @param raw - whatever was on disk (or `undefined` when absent).
 * @returns complete settings.
 */
export function normalizeSettings(raw) {
  const source = typeof raw === 'object' && raw !== null ? raw : {}
  const pickBool = (key) => (typeof source[key] === 'boolean' ? source[key] : DEFAULT_SETTINGS[key])
  const pickEnum = (key, allowed) =>
    typeof source[key] === 'string' && allowed.includes(source[key]) ? source[key] : DEFAULT_SETTINGS[key]
  const pickText = (key) => (typeof source[key] === 'string' ? source[key].trim() : DEFAULT_SETTINGS[key])
  return {
    enabled: pickBool('enabled'),
    promptMode: pickEnum('promptMode', PROMPT_MODES),
    mode: pickEnum('mode', MODES),
    proxy: pickText('proxy'),
    noProxy: pickText('noProxy'),
    authUser: pickText('authUser'),
    probeUrl: pickText('probeUrl') || DEFAULT_SETTINGS.probeUrl,
  }
}

/**
 * Split a bypass list into trimmed, non-empty entries.
 *
 * Windows writes `;`, everything else writes `,` or spaces, and a user pastes
 * whichever they saw last, so all three are separators. A pasted `<local>` is
 * kept as an entry here; {@link translateBypass} decides what it can mean.
 *
 * @param list - the raw bypass list.
 * @returns the entries.
 */
export function splitBypass(list) {
  return String(list ?? '')
    .split(/[,;\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/**
 * Turn a bypass list into the form Node's proxy matcher understands, and report
 * what could not be expressed.
 *
 * The matcher's rules — verified against the runtime, not assumed — are: `*`
 * bypasses everything; an entry matches its exact host and every subdomain; a
 * leading `.` or `*.` is the same thing; `host:port` pins the port. It has NO
 * concept of a partial-label wildcard and no concept of "a name without a dot",
 * which is what Windows means by `10.*` and `<local>`.
 *
 * Those two forms are therefore dropped rather than passed through: an entry the
 * matcher cannot honour would otherwise look honoured while routing the traffic
 * to the proxy anyway. They are returned as `unsupported` so the UI can say so
 * out loud. A `127.*` entry is dropped for the same reason and reported the same
 * way — `LOOPBACK_NO_PROXY` covers exactly `127.0.0.1`, not the whole `127/8`
 * block, which the matcher cannot express either.
 *
 * @param list - the raw bypass list.
 * @returns the expressible entries and the dropped ones.
 */
export function translateBypass(list) {
  const kept = []
  const unsupported = []
  for (const entry of splitBypass(list)) {
    if (entry === '*') return { entries: ['*'], unsupported: [] }
    if (entry.toLowerCase() === '<local>' || entry.toLowerCase() === '<-loopback>') {
      unsupported.push(entry)
      continue
    }
    // A `*` anywhere but the leading `*.` label cannot be expressed.
    if (/\*/.test(entry.replace(/^\*\./, ''))) {
      unsupported.push(entry)
      continue
    }
    kept.push(entry)
  }
  return { entries: kept, unsupported }
}

/**
 * Merge the loopback bypass into an entry list.
 *
 * @param entries - already-translated entries.
 * @returns the effective list as the comma-separated string the matcher reads.
 */
export function withLoopback(entries) {
  if (entries.includes('*')) return '*'
  const present = new Set(entries.map((entry) => entry.toLowerCase()))
  return [...entries, ...LOOPBACK_NO_PROXY.filter((entry) => !present.has(entry))].join(',')
}

/**
 * Validate and canonicalize one proxy URL.
 *
 * A bare `host:port` is accepted and read as `http://host:port`, because that is
 * how Windows stores it and how people paste it. Everything else must parse and
 * carry a scheme this transport can use. Path, query and fragment are dropped:
 * a proxy endpoint has none, and a stray one is almost always a pasted address
 * bar URL.
 *
 * @param value - the raw URL.
 * @returns the canonical URL with its parsed form, or the reason it is unusable.
 */
export function parseProxyUrl(value) {
  const text = String(value ?? '').trim()
  if (text === '') return { kind: 'absent' }
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let url
  try {
    url = new URL(candidate)
  } catch {
    return { kind: 'invalid', message: `"${text}" is not a valid proxy URL` }
  }
  const rejected = REJECTED_SCHEMES.get(url.protocol)
  if (rejected !== undefined) return { kind: 'invalid', message: rejected }
  if (!SUPPORTED_SCHEMES.includes(url.protocol)) {
    return { kind: 'invalid', message: `the ${url.protocol}// scheme is not supported; use http://, https:// or socks5://` }
  }
  if (url.hostname === '') return { kind: 'invalid', message: `"${text}" names no proxy host` }
  return {
    kind: 'valid',
    url,
    value: `${url.protocol}//${url.host}`,
    experimental: url.protocol === 'socks:' || url.protocol === 'socks5:',
  }
}

/**
 * Put credentials into a canonical proxy URL.
 *
 * The result is handed to the transport and nowhere else, so this is the only
 * place a password exists in memory next to the routing decision.
 *
 * @param canonical - `scheme://host:port`, as {@link parseProxyUrl} returns it.
 * @param user - user name, or empty for no authentication.
 * @param password - password, or empty.
 * @returns the URL to install.
 */
export function withCredentials(canonical, user, password) {
  if (user === '' || password === '') return canonical
  const separator = canonical.indexOf('://') + 3
  return `${canonical.slice(0, separator)}${encodeURIComponent(user)}:${encodeURIComponent(password)}@${canonical.slice(separator)}`
}

/**
 * Replace any URL userinfo with a fixed marker.
 *
 * Everything that leaves this module — RPC replies and diagnostics — goes through
 * here, so a password cannot reach the settings page or a screenshot.
 *
 * @param value - a URL that may carry credentials.
 * @returns the same URL with `user:password@` replaced by `***@`.
 */
export function redactUrl(value) {
  const text = String(value ?? '')
  const separator = text.indexOf('://')
  if (separator < 0) return text
  const rest = text.slice(separator + 3)
  const at = rest.lastIndexOf('@')
  if (at < 0) return text
  return `${text.slice(0, separator + 3)}***@${rest.slice(at + 1)}`
}

/**
 * Drop userinfo entirely.
 *
 * Used where a masked marker would be misleading and the credential-free address is
 * what belongs in the report.
 *
 * @param url - a URL that may carry userinfo.
 * @returns the URL without it.
 */
export function stripCredentials(url) {
  const text = String(url ?? '')
  const separator = text.indexOf('://')
  if (separator < 0) return text
  const rest = text.slice(separator + 3)
  const at = rest.lastIndexOf('@')
  if (at < 0) return text
  return `${text.slice(0, separator + 3)}${rest.slice(at + 1)}`
}

/**
 * Read the proxy policy out of a Windows `ProxyServer` value.
 *
 * The registry stores either `host:port` for every protocol or a
 * `http=host:port;https=host:port` list. Both spellings are common and neither is
 * self-announcing beyond the `=`.
 *
 * @param server - the raw registry value.
 * @returns one canonical URL per scheme, or the reason the value is unusable.
 */
export function parseWindowsProxyServer(server) {
  const text = String(server ?? '').trim()
  if (text === '') return {}
  if (!text.includes('=')) {
    const single = parseProxyUrl(text)
    if (single.kind === 'invalid') return { invalid: single.message }
    if (single.kind === 'absent') return {}
    return { http: single.value, https: single.value }
  }
  const result = {}
  for (const part of text.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0) continue
    const scheme = part.slice(0, equals).trim().toLowerCase()
    const parsed = parseProxyUrl(part.slice(equals + 1))
    if (parsed.kind !== 'valid') continue
    if (scheme === 'socks') result.socks = parsed.value
    else if (scheme === 'http' || scheme === 'https') result[scheme] = parsed.value
  }
  return result
}

/**
 * Decide the effective policy for one settings snapshot.
 *
 * Resolution is a chain, not a priority list applied after the fact: `custom`
 * consults only the component's own fields, `system` only the platform registry,
 * `env` only the launch environment, and `auto` walks custom → system → env. The
 * first source that yields at least one usable URL wins as a whole; a half-filled
 * source does not merge with the next one, so the UI can always name the single
 * place the routing came from.
 *
 * @param settings - normalized settings.
 * @param sources - the readings the chain may consult.
 * @returns the policy: per-scheme URLs, the bypass list, and provenance.
 */
export function resolvePolicy(settings, sources) {
  const { system, env } = sources
  const notes = []

  /** Read the component's own address; it serves both schemes. */
  const fromCustom = () => {
    const parsed = parseProxyUrl(settings.proxy)
    if (parsed.kind === 'invalid') notes.push(parsed.message)
    const value = parsed.kind === 'valid' ? parsed.value : undefined
    return {
      httpProxy: value,
      httpsProxy: value,
      noProxy: settings.noProxy,
      experimental: parsed.kind === 'valid' && parsed.experimental === true,
    }
  }

  const fromSystem = () => {
    if (system === undefined || system === null) return undefined
    if (typeof system.autoConfigUrl === 'string' && system.autoConfigUrl !== '') {
      notes.push('a PAC script (AutoConfigURL) is configured; PAC is not supported and was ignored')
    }
    if (system.enabled !== true) return undefined
    const parsed = parseWindowsProxyServer(system.server)
    if (parsed.invalid !== undefined) notes.push(parsed.invalid)
    const httpProxy = parsed.http ?? parsed.socks
    if (httpProxy === undefined && parsed.https === undefined) return undefined
    return {
      httpProxy,
      httpsProxy: parsed.https ?? httpProxy,
      noProxy: system.override ?? '',
      experimental: parsed.socks !== undefined && parsed.http === undefined,
    }
  }

  const fromEnv = () => {
    if (env === undefined || env === null) return undefined
    const read = (lower) => {
      for (const name of [lower, lower.toUpperCase()]) {
        const value = env[name]
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
      }
      return undefined
    }
    const take = (value) => {
      if (value === undefined) return undefined
      const parsed = parseProxyUrl(value)
      if (parsed.kind === 'invalid') {
        notes.push(parsed.message)
        return undefined
      }
      return parsed.kind === 'valid' ? parsed.value : undefined
    }
    const all = take(read('all_proxy'))
    const httpProxy = take(read('http_proxy')) ?? all
    const httpsProxy = take(read('https_proxy')) ?? all ?? httpProxy
    if (httpProxy === undefined && httpsProxy === undefined) return undefined
    return { httpProxy, httpsProxy, noProxy: env.no_proxy ?? env.NO_PROXY ?? '', experimental: false }
  }

  const direct = {
    active: false,
    source: 'direct',
    httpProxy: undefined,
    httpsProxy: undefined,
    noProxy: withLoopback([]),
    entries: [],
    unsupported: [],
    experimental: false,
    notes,
  }

  if (settings.enabled !== true) return { ...direct, source: 'off' }

  const order = settings.mode === 'auto' ? ['custom', 'system', 'env'] : [settings.mode]
  for (const origin of order) {
    const candidate =
      origin === 'custom' ? fromCustom() : origin === 'system' ? fromSystem() : origin === 'env' ? fromEnv() : undefined
    if (candidate === undefined || candidate === null) continue
    if (candidate.httpProxy === undefined && candidate.httpsProxy === undefined) continue
    const translated = translateBypass(candidate.noProxy)
    for (const entry of translated.unsupported) {
      notes.push(`bypass entry "${entry}" cannot be expressed by the Node proxy matcher and was dropped`)
    }
    return {
      active: true,
      source: origin,
      httpProxy: candidate.httpProxy,
      httpsProxy: candidate.httpsProxy,
      noProxy: withLoopback(translated.entries),
      entries: translated.entries,
      unsupported: translated.unsupported,
      experimental: candidate.experimental === true,
      notes,
    }
  }

  // Enabled, but no source yielded an address. This is NOT the user asking for a
  // direct connection — it is an incomplete configuration, and the two must install
  // differently: `direct` overrides the layer beneath, while this must leave the
  // process exactly as the launcher set it up. The source name carries the
  // distinction so `installEnvironment` can tell them apart.
  if (settings.mode !== 'direct') {
    notes.push('no proxy is configured for the selected source; connecting directly')
    return { ...direct, source: 'none' }
  }
  return direct
}

// ------------------------------------------------------------- child relay

/**
 * The set of sockets one relay is currently serving.
 *
 * It has to be kept by hand. Node stops tracking a socket in its own connection list
 * as soon as it hands that socket to a `connect` listener, so neither
 * `closeIdleConnections()` nor `closeAllConnections()` can reach a forwarded tunnel —
 * which is exactly the connection that keeps a relay alive forever.
 */
const RELAY_SOCKETS = Symbol('dsh-net-proxy.relay-sockets')

/**
 * Shut a relay down and WAIT until it has actually stopped listening.
 *
 * `server.close()` stops accepting new connections but does not touch the ones it
 * already has, and its callback only runs once every last one of them is gone. A
 * forwarded CONNECT tunnel can be idle for as long as the child that opened it
 * lives, so awaiting `close` alone waits forever: changing a setting would hang the
 * save route until the browser gave up on it, and the relay would keep listening on
 * a port the environment no longer names.
 *
 * Tearing those connections down here is correct rather than harsh: the relay is
 * being replaced, so every tunnel through it is already dead — the upstream it
 * points at may be a different proxy entirely by the time the caller returns.
 *
 * @param server - the relay to stop.
 */
export async function closeRelay(server) {
  await new Promise((resolve) => {
    try {
      server.close(() => resolve(undefined))
      // Node 18.2+; destroys idle keep-alive connections so `close` can complete.
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
      // Still-open tunnels and in-flight forwarded requests are not idle, so the close
      // callback above cannot fire while they exist. Nothing is left to serve them.
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      // `closeAllConnections` cannot see a CONNECT-tunnelled socket: Node untracked it
      // when it handed it to the `connect` listener. Those are the ones that actually
      // hang this call, so the relay's own book is drained last.
      const served = server[RELAY_SOCKETS]
      if (served !== undefined) {
        for (const socket of served) socket.destroy()
        served.clear()
      }
    } catch {
      // A relay that is already stopped has nothing to release.
      resolve(undefined)
    }
  })
}

/**
 * A loopback proxy that forwards everything to one upstream proxy.
 *
 * WHY THIS EXISTS. `setGlobalProxyFromEnv` reaches this process only. A command the
 * model runs through a shell tool is a CHILD process: it inherits `process.env` and
 * nothing else, so it never learns about the proxy and fails on any blocked host. That
 * is the common case the component is installed for, so leaving it out would make the
 * feature answer a narrower question than the user asked.
 *
 * WHY A RELAY INSTEAD OF WRITING THE ADDRESS INTO THE ENVIRONMENT. The upstream address
 * can carry a password (`http://user:pass@host:port`). Writing that into the environment
 * would put the credential where any command can read it — the exact leak the rest of
 * this module works to avoid. Children therefore get `http://127.0.0.1:<port>`, which
 * carries no credentials at all; the password is added HERE, on the way out.
 *
 * The relay speaks plain HTTP proxy: absolute-form requests for `http://` targets and
 * CONNECT for everything tunnelled. That is what `curl`, `git`, `pip`, `npm` and
 * `docker` already understand, so nothing needs configuring beyond `http_proxy`.
 *
 * @param upstream - the proxy to forward to, possibly carrying userinfo.
 * @returns a server that is not yet listening.
 */
export function createChildRelay(upstream) {
  const target = new URL(upstream)
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  const host = target.hostname
  /** Sent on every forwarded request; never stored, never logged. */
  const authorization = target.username === ''
    ? null
    : 'Basic ' + Buffer.from(
      decodeURIComponent(target.username) + ':' + decodeURIComponent(target.password),
    ).toString('base64')
  const upstreamHeaders = () => (authorization === null ? {} : { 'proxy-authorization': authorization })

  /**
   * Every client socket this relay is currently serving, including tunnelled ones.
   *
   * Registered on the server under {@link RELAY_SOCKETS} so {@link closeRelay} can
   * drain it: Node's own connection tracking does not include sockets it has handed
   * to a `connect` listener.
   */
  const served = new Set()

  /**
   * Track one client socket for the relay's lifetime.
   *
   * @param socket - the socket the server handed over.
   * @returns the socket, for chaining.
   */
  const track = (socket) => {
    served.add(socket)
    socket.on('close', () => served.delete(socket))
    return socket
  }

  const server = http.createServer((request, response) => {
    track(request.socket)
    let destination
    try {
      destination = new URL(request.url)
    } catch {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('not an absolute-form request')
      return
    }
    if (destination.protocol !== 'http:' && destination.protocol !== 'https:') {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('unsupported scheme')
      return
    }
    // The caller's own proxy headers are replaced, never forwarded: a child that already
    // has proxy credentials of its own must not be able to impersonate the Host's.
    const headers = { ...request.headers, host: destination.host, ...upstreamHeaders() }
    delete headers['proxy-connection']
    const forwarded = http.request(
      { host, port, method: request.method, path: request.url, headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(response)
      },
    )
    forwarded.on('error', (error) => {
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' })
      response.end('upstream: ' + error.message)
    })
    request.pipe(forwarded)
  })

  server.on('connect', (request, socket, head) => {
    // THE GUARD GOES ON FIRST, BEFORE ANYTHING CAN AWAIT.
    //
    // Node's HTTP server detaches its own `socketOnError` listener from a socket
    // immediately before emitting `connect`, handing the socket over with no error
    // listener at all. An `error` with no listener on an EventEmitter is an
    // uncaughtException, which terminates the process — so a client that resets
    // during the upstream handshake (a Ctrl-C'd `curl`, a tool that hit its own
    // timeout) would take the whole Host down with it. That window is exactly the
    // window this handler spends waiting for the upstream to answer, so the listener
    // cannot be installed later, as it used to be, only on the success path.
    let upstreamSocket
    const closeTunnel = () => {
      socket.destroy()
      if (upstreamSocket !== undefined) upstreamSocket.destroy()
    }
    // Tracked BEFORE the guard and before any await: a tunnel that outlives a setting
    // change must be visible to `closeRelay`, and this is the socket Node itself
    // stopped tracking the moment it emitted `connect`.
    track(socket)
    socket.on('error', closeTunnel)
    // A client that goes away leaves nothing to forward to; without this the upstream
    // socket would stay open until the upstream itself noticed.
    socket.on('close', () => {
      if (upstreamSocket !== undefined) upstreamSocket.destroy()
    })

    const forwarded = http.request({
      host,
      port,
      method: 'CONNECT',
      path: request.url,
      headers: { host: request.url, ...upstreamHeaders() },
    })
    forwarded.on('connect', (answer, tunnel) => {
      upstreamSocket = tunnel
      tunnel.on('error', closeTunnel)
      if (answer.statusCode !== 200) {
        // A refused tunnel is never read by anyone. Releasing it HERE is what keeps
        // the upstream's own RST from becoming an uncaught exception: the socket was
        // previously dropped on the floor, unlistened and undestroyed.
        tunnel.destroy()
        if (!socket.destroyed) {
          socket.end('HTTP/1.1 ' + String(answer.statusCode ?? 502) + ' upstream refused\r\n\r\n')
        }
        return
      }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head !== undefined && head.length > 0) tunnel.write(head)
      tunnel.pipe(socket)
      socket.pipe(tunnel)
    })
    forwarded.on('error', (error) => {
      if (!socket.destroyed) socket.end('HTTP/1.1 502 upstream: ' + error.message + '\r\n\r\n')
    })
    forwarded.end()
  })

  // Publish the book so {@link closeRelay} can drain it. Node's own connection list
  // excludes every socket a `connect` listener was given, so the tunnels — the only
  // connections that can hold a close open indefinitely — would otherwise be invisible.
  server[RELAY_SOCKETS] = served

  return server
}

/**
 * Start the child relay, or stop it when there is nothing to forward to.
 *
 * The relay listens on loopback only and takes an ephemeral port, so two profiles can run
 * side by side and nothing on the network can reach it. The returned environment is what
 * children are given: plain `http://127.0.0.1:<port>`, never the upstream address, so no
 * credential is exposed.
 *
 * @param server - the existing relay, if one is running.
 * @param upstream - the proxy to forward to, or `undefined` to stop.
 * @returns the new server and the environment for children.
 */
export async function syncChildRelay(server, upstream) {
  // Stop first: the upstream may have changed, and a relay cannot be re-pointed.
  if (server !== undefined) {
    await closeRelay(server)
  }
  if (upstream === undefined) return { server: undefined, env: undefined }

  const relay = createChildRelay(upstream)
  // An ephemeral port on loopback. Nothing hard-codes the number and nothing announces it:
  // children read it from the environment, and the prompt deliberately does not name it,
  // so a fresh port on every install costs nothing and two profiles can never collide.
  //
  // A failed listen is reported to the caller rather than swallowed: children silently
  // pointing at a dead port would fail with a confusing "connection refused".
  await new Promise((resolve, reject) => {
    relay.once('error', reject)
    relay.listen(0, '127.0.0.1', () => {
      relay.removeListener('error', reject)
      resolve(undefined)
    })
  })
  const port = relay.address().port
  const url = `http://127.0.0.1:${String(port)}`
  return {
    server: relay,
    env: { http_proxy: url, HTTP_PROXY: url, https_proxy: url, HTTPS_PROXY: url },
  }
}

/**
 * Write the relay's address into `process.env` for children, and report a disposer.
 *
 * Only the four HTTP proxy names are written, and only the LOOPBACK URL: this is the one
 * place the component touches the process environment, and it must stay credential-free.
 * Whatever the launcher had in those names is restored on release, so switching the
 * component off returns the environment exactly as it was found.
 *
 * @param env - the values to write, or `undefined` to write nothing.
 * @returns a disposer that puts the previous values back.
 */
export function applyChildEnvironment(env) {
  if (env === undefined) return () => {}
  // Windows treats environment names as CASE-INSENSITIVE, so `http_proxy` and
  // `HTTP_PROXY` are ONE variable. Writing all four names in sequence therefore
  // overwrites the same storage twice, and the second pass would record the value the
  // first pass just wrote as "what was there before" — a restore built that way puts the
  // relay's address back instead of removing it. So the environment is snapshotted ONCE
  // per distinct variable, keyed by the name actually present.
  const previous = new Map()
  for (const name of CHILD_ENV_NAMES) {
    const existing = findEnvironmentName(name)
    const key = existing ?? name
    if (previous.has(key)) continue
    previous.set(key, existing === undefined ? undefined : process.env[existing])
  }
  for (const name of CHILD_ENV_NAMES) {
    process.env[name] = env[name]
    // Remembered so `readProxyEnvironment` can ignore it: an address this component
    // wrote must never come back as a source the user configured.
    OWN_ENV_NAMES.add(name)
  }
  return () => {
    // Remove every spelling first: on Windows one delete clears the variable regardless
    // of case, and on POSIX the four names really are four variables.
    for (const name of CHILD_ENV_NAMES) delete process.env[name]
    for (const [name, value] of previous) {
      if (value !== undefined) process.env[name] = value
      OWN_ENV_NAMES.delete(name)
    }
  }
}

/**
 * Find the spelling of `name` that the environment actually holds.
 *
 * @param name - the name to look for, case-insensitively.
 * @returns the stored spelling, or `undefined` when the variable is absent.
 */
export function findEnvironmentName(name) {
  if (Object.prototype.hasOwnProperty.call(process.env, name)) return name
  const lower = name.toLowerCase()
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === lower) return key
  }
  return undefined
}

/**
 * Build the synthetic environment handed to the transport, or `undefined` when this
 * component has nothing to install.
 *
 * Two distinct "not proxied" states exist and they must not be confused:
 *
 *   - `off` — the user switched the component off, or it is switched on but no
 *     source yielded an address. Nothing is installed at all, so whatever the
 *     launcher already put in place (the user's own `http_proxy`/`ALL_PROXY`)
 *     keeps working exactly as it did before this component was installed. A
 *     component that is switched off must not change anything.
 *
 *   - `direct` — the user explicitly chose "connect directly". That is a request
 *     to OVERRIDE the layer beneath, so an agent that bypasses everything is
 *     installed. Doing nothing here would leave the launcher's proxy in force and
 *     the user's choice would silently not take effect.
 *
 * @param policy - the resolved policy.
 * @returns the environment object, or undefined for no installation.
 */
export function installEnvironment(policy) {
  if (policy.active === true) {
    const env = { __proto__: null, no_proxy: policy.noProxy }
    if (policy.httpProxy !== undefined) {
      env.http_proxy = policy.httpProxy
      env.HTTP_PROXY = policy.httpProxy
    }
    if (policy.httpsProxy !== undefined) {
      env.https_proxy = policy.httpsProxy
      env.HTTPS_PROXY = policy.httpsProxy
    }
    return env
  }
  // Switched off, or on with nothing configured: leave the process alone. Both
  // report a non-active policy that the launcher layer already covers.
  if (policy.source === 'off' || policy.source === 'none') return undefined
  // 127.0.0.1:1 is a reserved port no proxy can be listening on; it is only there
  // to make the transport build an agent at all, and `*` means it is never dialled.
  const placeholder = 'http://127.0.0.1:1'
  return { __proto__: null, no_proxy: '*', http_proxy: placeholder, https_proxy: placeholder }
}

/**
 * Report the settings fields a save must refuse.
 *
 * A source that owns a value the transport cannot use must not silently resolve to
 * "direct": the user typed an address, expects traffic to go through it, and a save
 * that reports success while routing nothing is the one failure mode this component
 * must never ship. The check is separate from {@link resolvePolicy} because a bad
 * value there is only a diagnostic — a corrupted file at boot must still let the
 * Harness start — while a bad value in a SAVE is the user's active mistake.
 *
 * @param settings - normalized settings.
 * @returns one message per unusable field, empty when the draft is storable.
 */
export function checkProxyFields(settings) {
  const errors = []
  const custom = settings.mode === 'custom' || settings.mode === 'auto'
  if (custom) {
    const parsed = parseProxyUrl(settings.proxy)
    if (parsed.kind === 'invalid') errors.push(`proxy: ${parsed.message}`)
  }
  const probe = (() => {
    const text = String(settings.probeUrl ?? '').trim()
    if (text === '') return { ok: false }
    try {
      const url = new URL(text)
      return { ok: url.protocol === 'http:' || url.protocol === 'https:' }
    } catch {
      return { ok: false }
    }
  })()
  if (!probe.ok) errors.push('probeUrl must be an absolute http:// or https:// URL')
  if (settings.authUser !== '' && settings.authUser.includes(':')) {
    errors.push('authUser cannot contain ":" because it is sent as the Basic-auth user name')
  }
  return errors
}

// ---------------------------------------------------------------- persistence

/**
 * Decide where this component's settings file lives.
 *
 * The profile directory is the one place whose lifetime matches the setting's
 * meaning. It is found, in order, from `DSH_PROFILE_DIR` (present when the
 * Harness was launched with a profile), from the profile patch the settings
 * service can locate, and finally from `DSH_HOME`.
 *
 * @param ctx - the plugin context, used to ask the settings service.
 * @returns the settings file's absolute path.
 */
export async function settingsPath(ctx) {
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '') return join(fromEnv, SETTINGS_FILE)
  const settings = ctx.get('settings')
  if (settings !== undefined && typeof settings.prepareDocument === 'function') {
    try {
      const document = await settings.prepareDocument()
      if (typeof document === 'string' && document !== '') return join(dirname(document), SETTINGS_FILE)
    } catch {
      // Fall through: an unlocatable profile is not fatal, the file still lands somewhere sensible.
    }
  }
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, SETTINGS_FILE)
}

/**
 * Read the persisted settings, tolerating an absent or damaged file.
 *
 * A corrupt file must not stop the Harness from starting, so a parse failure
 * degrades to defaults and is reported instead of thrown.
 *
 * @param file - the settings file's absolute path.
 * @returns the normalized settings and any read diagnostic.
 */
export async function readSettings(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { settings: normalizeSettings(undefined), diagnostics: [] }
    return { settings: normalizeSettings(undefined), diagnostics: [`could not read ${file}: ${error.message}`] }
  }
  try {
    return { settings: normalizeSettings(JSON.parse(text)), diagnostics: [] }
  } catch (error) {
    return {
      settings: normalizeSettings(undefined),
      diagnostics: [`${file} is not valid JSON (${error.message}); using defaults`],
    }
  }
}

/**
 * Write the settings file atomically.
 *
 * A half-written settings file would be read as corrupt by the next launch, so the
 * new content lands beside the old file and is renamed over it in one step.
 *
 * @param file - the settings file's absolute path.
 * @param settings - the settings to persist.
 */
export async function writeSettings(file, settings) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

// ---------------------------------------------------------------- platform readers

/**
 * Read the Windows system proxy from the per-user Internet Settings key.
 *
 * Implemented with `reg.exe query` rather than a registry binding because this
 * module may not import one, and `reg.exe` ships with Windows. Output is decoded
 * as latin1: the values this reads are ASCII, and a wrong console code page would
 * otherwise turn a readable value into question marks.
 *
 * @returns the reading, or `undefined` when this is not Windows.
 */
export async function readSystemProxy() {
  if (process.platform !== 'win32') return undefined
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  const stdout = await new Promise((resolve) => {
    try {
      execFile('reg.exe', ['query', key], { timeout: 5000, windowsHide: true, encoding: 'latin1' }, (error, output) => {
        resolve(error === null ? output : '')
      })
    } catch {
      // `spawn` throws SYNCHRONOUSLY on Windows when the child cannot even be created —
      // EPERM/EACCES from security software, an AppLocker rule, or a hardened sandbox.
      // The callback above only covers asynchronous failures, so without this the
      // rejection escapes `readSystemProxy`, `install` and `boot`, and the unhandled
      // rejection takes the whole Host process down. A blocked registry read means
      // "no system proxy", never a dead Host.
      resolve('')
    }
  })
  const values = new Map()
  for (const line of stdout.split(/\r?\n/)) {
    // Four columns: name, type, value — and the value may itself contain spaces.
    const match = /^\s{4}(\S+)\s+REG_[A-Z_]+\s+(.*)$/.exec(line)
    if (match !== null) values.set(match[1], match[2].trim())
  }
  const enable = values.get('ProxyEnable')
  return {
    enabled: enable === '0x1' || enable === '1',
    server: values.get('ProxyServer'),
    override: values.get('ProxyOverride'),
    autoConfigUrl: values.get('AutoConfigURL'),
  }
}

/**
 * Whether one settings snapshot can consult the system proxy at all.
 *
 * {@link resolvePolicy} decides this itself: a disabled component returns before
 * looking at any source, and a pinned `custom`/`env`/`direct` mode never reaches
 * the system reader. The check is duplicated here because the READ is the
 * expensive part — a `reg.exe` child per call, measured at 53-69 ms on this
 * machine — and it must be skipped rather than paid and discarded.
 *
 * `system` and `auto` are the only sources that can yield a system reading, and
 * an enabled `auto` only falls through to it when `custom` produced no address —
 * but that depends on values this function cannot see cheaply, so `auto` reads
 * whenever enabled. That is the conservative direction: an extra read costs
 * latency, a missing one would silently skip the user's own proxy.
 *
 * @param settings - normalized settings.
 * @returns whether the system proxy may affect the resolved policy.
 */
export function needsSystemProxy(settings) {
  if (settings.enabled !== true) return false
  return settings.mode === 'system' || settings.mode === 'auto'
}

/**
 * Whether the settings page can SHOW a system-proxy reading for these settings.
 *
 * Separate from {@link needsSystemProxy} because display and routing answer
 * different questions. The block renders its system panel whenever the selected
 * source is `system`, whether or not the component is switched on — "上次读取：
 * 系统代理已开启" is useful while the user is still deciding. Routing only
 * consults it when it is on. Reading for display costs one `reg.exe` child, but
 * it happens on a status request (when the page is open), never on Host boot.
 *
 * @param settings - normalized settings.
 * @returns whether the panel has a system reading to show.
 */
export function showsSystemProxy(settings) {
  return settings.mode === 'system'
}

/**
 * Read the system proxy, but only when the settings could use it.
 *
 * The returned reading keeps whatever the caller should report to the UI: when
 * the read is skipped, `undefined` is the honest answer ("this launch did not
 * look"), and it is exactly what `resolvePolicy` treats as "no system source".
 *
 * @param settings - normalized settings.
 * @returns the reading, or undefined when it was not needed.
 */
export async function readSystemProxyIfNeeded(settings) {
  if (!needsSystemProxy(settings)) return undefined
  return readSystemProxy()
}

/**
 * Read the proxy names this component understands out of an environment.
 *
 * @param env - the environment to read; defaults to `process.env`.
 * @returns the names and their values.
 */
export function readProxyEnvironment(env = process.env, own = undefined) {
  const result = {}
  for (const name of ENV_NAMES) result[name] = env[name]
  // Loop protection. This component writes its relay's loopback address into the same
  // four names it reads here. Without this exclusion, a later resolve under `mode: env`
  // would treat that address as the user's proxy and forward the relay to itself.
  if (own !== undefined) {
    for (const name of CHILD_ENV_NAMES) {
      if (own.has(name)) delete result[name]
    }
  }
  return result
}

/**
 * The names this component writes into `process.env` for child processes.
 *
 * Deliberately a SUBSET of {@link ENV_NAMES}: `no_proxy` is left alone because the
 * Host's own resolution already adds the loopback rules, and children inherit whatever
 * the launcher set.
 */
export const CHILD_ENV_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY']

/**
 * Which of those names currently hold a value THIS component wrote.
 *
 * Kept as module state because it describes the process, not a call: there is exactly one
 * `process.env` per process, so there is exactly one set of such names.
 */
const OWN_ENV_NAMES = new Set()

/**
 * Re-renders the proxy notice section, once `systemPrompt` is available.
 *
 * The section text is a string, not a getter, so it has to be replaced whenever the state
 * it describes changes. Kept as module state because the section lives on a scoped
 * context created by `ctx.inject`, while the state changes happen in `apply`.
 */
let refreshPromptNotice

/**
 * Attach credentials to a resolved policy without persisting them.
 *
 * @param policy - the policy as resolved.
 * @param user - user name from settings.
 * @param password - password from the credential store.
 * @returns a policy whose URLs carry userinfo, for the transport only.
 */
export function withCredentialedPolicy(policy, user, password) {
  return {
    ...policy,
    httpProxy: policy.httpProxy === undefined ? undefined : withCredentials(policy.httpProxy, user, password),
    httpsProxy: policy.httpsProxy === undefined ? undefined : withCredentials(policy.httpsProxy, user, password),
  }
}

// ---------------------------------------------------------------- transport

/**
 * Build the install function this runtime supports.
 *
 * The native switch is preferred because it reaches both `fetch` and the
 * `http(s)` agents. The undici fallback exists for an older runtime and covers
 * `fetch` only, which the status line reports as a degraded mode rather than
 * hiding.
 *
 * @returns a binder that installs from an environment object and returns a disposer.
 */
export function createTransport() {
  if (typeof http.setGlobalProxyFromEnv === 'function') {
    return {
      kind: 'native',
      covers: 'fetch and node:http(s)',
      install: async (env) => http.setGlobalProxyFromEnv(env),
    }
  }
  /** Load undici from wherever this process can reach it. */
  const load = async () => {
    const candidates = [import.meta.url]
    const profile = process.env.DSH_PROFILE_DIR
    if (typeof profile === 'string' && profile !== '') {
      candidates.push(pathToFileURL(join(profile, 'package.json')).href)
    }
    for (const base of candidates) {
      try {
        const resolved = createRequire(base).resolve('undici')
        return await import(pathToFileURL(resolved).href)
      } catch {
        // Try the next base.
      }
    }
    return undefined
  }
  return {
    kind: 'undici',
    covers: 'fetch only',
    async install(env) {
      const undici = await load()
      if (undici === undefined) throw new Error('no proxy transport is available in this runtime')
      const { EnvHttpProxyAgent, setGlobalDispatcher, getGlobalDispatcher } = undici
      const previous = getGlobalDispatcher()
      setGlobalDispatcher(new EnvHttpProxyAgent({ ...env }))
      return () => setGlobalDispatcher(previous)
    },
  }
}

/**
 * Read the proxy password from the credential store.
 *
 * @param ctx - the plugin context.
 * @returns the password, or an empty string.
 */
export async function readPassword(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined || typeof credentials.resolve !== 'function') return ''
  try {
    const resolved = await credentials.resolve(PASSWORD_REF)
    return typeof resolved?.value === 'string' ? resolved.value : ''
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- plugin

/**
 * Describe the live state for the browser half, with every secret redacted.
 *
 * @param state - the live state.
 * @returns the wire value the settings block renders.
 */
export function describeState(state) {
  const policy = state.policy
  return {
    settings: state.settings,
    policy: {
      active: policy.active === true,
      source: policy.source,
      httpProxy: policy.httpProxy === undefined ? undefined : redactUrl(policy.httpProxy),
      httpsProxy: policy.httpsProxy === undefined ? undefined : redactUrl(policy.httpsProxy),
      noProxy: policy.noProxy,
      entries: policy.entries ?? [],
      unsupported: policy.unsupported ?? [],
      experimental: policy.experimental === true,
      notes: policy.notes ?? [],
    },
    transport: state.transport === undefined ? undefined : { kind: state.transport.kind, covers: state.transport.covers },
    authenticated: state.authenticated,
    appliedAt: state.appliedAt,
    diagnostics: state.diagnostics,
    lastError: state.lastError,
    file: state.file,
    system: state.system,
  }
}

/**
 * How long ONE probe request may take.
 *
 * The probe sends two, so a hopeless target costs this much twice before the answer is
 * "failed" — 6 s worst case, comfortably inside the browser half's own 12 s ceiling for
 * the route call. Three seconds is enough for a slow-but-working proxy (the measured
 * cross-border first request is ~0.8 s) and short enough that a black-holed address does
 * not feel like a hang.
 */
const PROBE_TIMEOUT_MS = 3000

/**
 * One request, timed from just before it is sent to after its body is drained.
 *
 * Draining matters: without it the socket is not reusable, so the next request would
 * pay the handshake again and the warm measurement would be cold in disguise.
 *
 * @param url - the target.
 * @returns status and elapsed milliseconds, or the error.
 */
async function measure(url) {
  const started = Date.now()
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    await response.arrayBuffer().catch(() => undefined)
    return { ok: true, status: response.status, elapsedMs: Date.now() - started }
  } catch (error) {
    return { ok: false, error: `${error.name}: ${error.message}`, elapsedMs: Date.now() - started }
  }
}

/**
 * Try one request through the policy built from a settings snapshot.
 *
 * The probe answers three questions and must not conflate them:
 *
 *   - did the request reach the destination and come back?
 *   - was it routed through the proxy that snapshot describes?
 *   - which source supplied that proxy?
 *
 * A direct connection can succeed while the proxy is broken, and a proxied one can
 * fail against a proxy that does not relay. Reporting only `ok` would let a user
 * conclude the proxy works when the request never touched it — which is exactly what
 * happens when the proxy is switched off and the direct request simply succeeds. So
 * the resolved route travels with the result and the caller words it.
 *
 * The snapshot is INSTALLED for the duration of the request and released afterwards,
 * rather than the live policy being measured. That is what makes the test describe the
 * form the user is looking at instead of what was last saved, and it keeps the
 * measurement on the real transport: a probe that built its own agent would pass while
 * the requests the Host actually makes keep failing.
 *
 * Two requests are sent and the SECOND one is timed. A cold first request against a
 * fresh endpoint pays for name resolution, the TCP handshake and the TLS negotiation —
 * measured here at ~780 ms where a reused session costs ~220 ms. That first number
 * describes cold-start cost rather than the proxy, and it is the number a user would see
 * every time they pressed Test.
 *
 * @param transport - the transport to install with, so the probe uses the same one.
 * @param settings - the settings snapshot to test.
 * @param sources - the readings the policy chain may consult.
 * @returns status and elapsed milliseconds of the warm request, plus the route used.
 */
export async function probeWith(transport, settings, sources) {
  // Testing asks "can this configuration reach the target", which is independent of the
  // enable switch. The switch decides whether the Host APPLIES the routing; a user who
  // has typed an address must be able to test it before turning anything on.
  //
  // So the probe resolves the source on its own terms: the enable flag is forced on for
  // the duration of the resolution, and the resulting policy reports the source that
  // would be used. Nothing is installed that the snapshot did not ask for — a snapshot
  // with no usable address still resolves to no proxy and the request goes direct.
  const policy = resolvePolicy({ ...settings, enabled: true }, sources)
  const url = settings.probeUrl
  const route = {
    source: policy.source,
    proxied: policy.active === true,
    proxy: policy.httpsProxy === undefined ? undefined : stripCredentials(policy.httpsProxy),
    transport: transport?.kind,
  }
  const environment = installEnvironment(policy)
  // Nothing to install: the snapshot asks for the inherited routing, so the request
  // travels on whatever the launcher established. That is still a real measurement of
  // "direct", so it proceeds rather than being reported as untested.
  let dispose
  try {
    if (environment !== undefined) {
      dispose = await transport.install(environment)
    }
    // Two requests, and the SECOND one is what gets reported.
    //
    // A first request against a fresh endpoint pays for name resolution, the TCP
    // handshake and the TLS negotiation — measured here at 780 ms against a target on
    // the far side of a proxy, versus ~220 ms once the session is reused. The first
    // number describes cold-start cost, not the proxy, and it is the number a user
    // would see every time they pressed Test.
    //
    // The warm-up has a second job: if the path is broken it fails there, and the
    // measurement is skipped rather than dressed up as a fast failure. The timer starts
    // immediately before the timed request, so neither the transport install nor the
    // warm-up leaks into the figure.
    const warm = await measure(url)
    if (!warm.ok) return { ...warm, url, route, warm: true }
    const timed = await measure(url)
    return { ...timed, url, route, warm: true }
  } finally {
    // Release before returning: the probe must leave the process exactly as it found
    // it, including when the request threw.
    if (typeof dispose === 'function') {
      try {
        await dispose()
      } catch {
        // A failed release must not turn a completed measurement into an error.
      }
    }
  }
}

export function apply(ctx) {
  const state = {
    settings: normalizeSettings(undefined),
    policy: resolvePolicy(normalizeSettings(undefined), {}),
    system: undefined,
    file: undefined,
    transport: createTransport(),
    dispose: undefined,
    /** The loopback relay child processes point at, when one is running. */
    childRelay: undefined,
    /** Resolves to the port the relay listens on, or undefined while it is not running. */
    childProxyPort: undefined,
    /** Restores the child environment variables when routing changes or is released. */
    childEnvironmentDispose: undefined,
    diagnostics: [],
    appliedAt: undefined,
    authenticated: false,
    lastError: undefined,
  }

  /**
   * Rebuild the policy from the current sources and install it.
   *
   * The previous installation is released FIRST. Two installs would stack, and
   * the later agent would then be restored into the earlier one instead of into
   * the layer beneath both.
   *
   * @returns whether the installation succeeded.
   */
  /**
   * Point child processes at the relay, or clear both when routing is not active.
   *
   * A child cannot use a proxy it was not told about, and telling it the real endpoint
   * would expose the password. So the relay runs only while routing is active, and the
   * environment holds nothing but its loopback address.
   *
   * @returns whether children now have a route.
   */
  const syncChildRouting = async () => {
    const upstream = state.policy.active === true ? state.policy.httpsProxy : undefined
    if (typeof state.childEnvironmentDispose === 'function') {
      state.childEnvironmentDispose()
      state.childEnvironmentDispose = undefined
    }
    try {
      const synced = await syncChildRelay(state.childRelay, upstream)
      state.childRelay = synced.server
      state.childProxyPort = synced.server === undefined ? undefined : synced.server.address().port
      state.childEnvironmentDispose = applyChildEnvironment(synced.env)
      return synced.env !== undefined
    } catch (error) {
      state.childRelay = undefined
      state.childProxyPort = undefined
      state.diagnostics = [...state.diagnostics, `child processes could not be routed: ${error.message}`]
      return false
    }
  }

  const install = async () => {
    state.system = await readSystemProxyIfNeeded(state.settings)
    const base = resolvePolicy(state.settings, {
      system: state.system,
      env: readProxyEnvironment(process.env, OWN_ENV_NAMES),
    })
    const password = await readPassword(ctx)
    // Authentication is only usable as a PAIR. A stored password with no user name
    // sends no header at all, so reporting `authenticated` on the password alone
    // would claim a login this routing does not perform.
    state.authenticated = password !== '' && state.settings.authUser !== ''
    state.policy = withCredentialedPolicy(base, state.settings.authUser, password)

    const previous = state.dispose
    state.dispose = undefined
    if (typeof previous === 'function') {
      try {
        await previous()
      } catch (error) {
        state.diagnostics = [...state.diagnostics, `the previous proxy could not be released: ${error.message}`]
      }
    }

    const environment = installEnvironment(state.policy)
    // Nothing to install: the previous layer is already released above, so the
    // process is back to whatever the launcher established.
    if (environment === undefined) {
      // Switching off must release the children too: a relay left listening would keep
      // routing them through a proxy the user just turned off.
      await syncChildRouting()
      state.lastError = undefined
      state.appliedAt = new Date().toISOString()
      if (typeof refreshPromptNotice === 'function') refreshPromptNotice()
      return true
    }

    try {
      const dispose = await state.transport.install(environment)
      state.dispose = typeof dispose === 'function' ? dispose : undefined
      // Children need their own route: the transport above only reaches THIS process.
      // The relay forwards to the same credentialed upstream, so a command the model runs
      // travels the same proxy the Host does.
      await syncChildRouting()
      state.lastError = undefined
      state.appliedAt = new Date().toISOString()
      if (typeof refreshPromptNotice === 'function') refreshPromptNotice()
      return true
    } catch (error) {
      // Anything can be thrown, including a non-Error from a third-party transport. The
      // message has to survive that: "unknown error" tells a user nothing, and this string
      // is what the settings page shows.
      state.lastError = error instanceof Error
        ? error.message
        : String(error ?? 'the proxy could not be installed')
      return false
    }
  }

  /** One in-flight system read, so concurrent status requests share one child. */
  let systemRead

  /**
   * Fill `state.system` for display, without installing anything.
   *
   * {@link readSystemProxyIfNeeded} skips the read when routing cannot use it —
   * but the settings page still shows the reading under `system` mode, so a user
   * who has not enabled anything yet must not be told "unavailable". This runs
   * only for a snapshot that could consult the system source (so the common
   * disabled/custom case still pays nothing), and only when nothing was read
   * since the last install.
   */
  const refreshSystem = async () => {
    // Routing needs it, or the block has a panel to fill. Either way the read is
    // off the boot path and shared by every concurrent request.
    if (!needsSystemProxy(state.settings) && !showsSystemProxy(state.settings)) return
    if (state.system !== undefined) return
    if (systemRead === undefined) {
      systemRead = readSystemProxy().then(
        (reading) => {
          state.system = reading
          systemRead = undefined
          return reading
        },
        () => {
          systemRead = undefined
          return undefined
        },
      )
    }
    await systemRead
  }

  /** Read the settings file and install for the first time. */
  const boot = async () => {
    state.file = await settingsPath(ctx)
    const { settings, diagnostics } = await readSettings(state.file)
    state.settings = settings
    state.diagnostics = diagnostics
    await install()
  }

  // Created here, awaited only inside a request handler far below. That left the
  // rejection unhandled for the whole window between boot and the first status
  // request, and Node turns an unhandled rejection into a process exit — the Host
  // died mid-boot, the Desktop app's welcome page never mounted, and the user saw
  // "desktop welcome: Web authentication failed" instead of the real cause.
  // A proxy that cannot install is a degraded feature, not a fatal composition.
  const ready = boot().catch((error) => {
    state.lastError = error instanceof Error ? error.message : String(error)
    state.diagnostics = [...state.diagnostics, `proxy boot failed: ${state.lastError}`]
  })

  // The browser half reads and writes through a plain HTTP route on the shipped
  // web server. That is the ONLY channel a statically loaded client half has: its
  // sandbox provides `fetch` and no module loader, so `connection.rpc.handle` — a
  // service the browser side cannot even see — would leave the block with no data.
  // A plugin loaded from outside the profile faces the same constraint, which is why
  // this shape is the one that works rather than a plugin-specific invention.
  //
  // An exact route is matched BEFORE the server's own `/api` fence and therefore
  // never passes through the `/api` handler — but the WebServer still applies the
  // route's own admission policy before invoking this handler. Since DSH 0.2.2-rc.2
  // (including 0.3.0-rc.4) that policy defaults to `auth: 'required'`, and
  // `connection.requestRejection` is gone in favour of `connection.admit`. Declare
  // the requirement explicitly and let the host do the admission:
  //
  //   1. On a modern host (one exposing `connection.admit`) the WebServer has already
  //      authenticated the Peer. Do not re-check the Host header here: a deployment
  //      with `trustedHosts` is legitimately reached through a non-loopback name.
  //   2. Older hosts still get their own `connection.requestRejection` check, read
  //      per request because the connection service is constructed asynchronously and
  //      is absent when this plugin mounts. Only a host exposing neither API falls
  //      back to our loopback-only Host rule; without it that case would fail open.
  ctx.inject(['webServer'], (scoped) => {
    const webServer = scoped.get('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') return

    /**
     * Whether this request may be answered.
     *
     * @param request - the incoming request.
     * @returns the status to refuse with, or undefined to proceed.
     */
    const refusalOf = (request) => {
      const connection = ctx.get('connection')
      const gate = connection?.requestRejection
      if (typeof gate === 'function') {
        try {
          return gate.call(connection, request)
        } catch {
          // A gate that throws has admitted nothing; failing open here would turn a
          // host bug into the exposure this exists to close.
          return 403
        }
      }
      // Modern host: the WebServer has already admitted this request using the route's
      // `auth: 'required'`. Leave trusted non-loopback authorities alone.
      if (typeof connection?.admit === 'function') return undefined
      // No host gate available: accept loopback only. `Host` is the one header a
      // hostile page cannot forge, which is what makes this a real fence.
      const host = String(request.headers.host ?? '')
      const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
        ? undefined
        : 403
    }

    /** Read a size-capped JSON body: this route must not be a memory sink. */
    const readJson = async (request) => {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 64 * 1024) throw new Error('request body is too large')
        chunks.push(chunk)
      }
      if (size === 0) return {}
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    }

    /** Answer with one JSON payload. */
    const reply = (response, status, payload) => {
      response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(payload))
    }

    scoped.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: ROUTE_PATH,
          // Explicit even though 0.3.0-rc.4 already defaults to 'required': this is the
          // route's admission contract, and the handler no longer re-checks the Host.
          auth: 'required',
          handler: async (request, response) => {
            const refusal = refusalOf(request)
            if (refusal !== undefined) {
              reply(response, refusal, {
                ok: false,
                error: { message: 'this request was not admitted by the host' },
              })
              return
            }
            if (request.method !== 'POST') {
              reply(response, 405, { ok: false, error: { message: 'use POST' } })
              return
            }
            let payload
            try {
              payload = await readJson(request)
            } catch (error) {
              reply(response, 400, { ok: false, error: { message: error.message } })
              return
            }
            const endpoint = typeof payload?.endpoint === 'string' ? payload.endpoint : ''
            const body = payload?.payload ?? {}
            try {
              await ready
              if (endpoint === 'status') {
                // The block renders the system proxy reading, which boot may have
                // skipped for settings that cannot use it. Fill it here, off the
                // boot path, so opening Settings never costs a child process
                // unless the panel actually has a system section to show.
                await refreshSystem()
                reply(response, 200, { ok: true, value: describeState(state) })
                return
              }
              if (endpoint === 'save') {
                const previous = state.settings
                // Captured before install(): this is the old routing/source/URL view the
                // visible change notice compares against after a successful save.
                const beforeChange = describeState(state)
                const proposed = normalizeSettings({ ...state.settings, ...(body?.settings ?? {}) })
                // A value the user typed that the transport cannot honour is a
                // refusal, not a silent fall-through to a direct connection.
                const errors = checkProxyFields(proposed)
                if (errors.length > 0) {
                  reply(response, 200, { ok: false, error: { message: errors.join('; '), fields: errors } })
                  return
                }
                // A password typed in the same Save must be validated against the
                // PROPOSED user name, not the stored one: otherwise the first-ever
                // setup (new user name + new password together) would be refused by
                // a rule that is about to be satisfied by this very request.
                const typedSecret = typeof body?.secret === 'string' ? body.secret : ''
                if (typedSecret !== '') {
                  const credentials = ctx.get('credentials')
                  if (credentials === undefined) {
                    reply(response, 200, {
                      ok: false,
                      error: { message: 'the credential store is not available in this profile' },
                    })
                    return
                  }
                  if (proposed.authUser === '') {
                    reply(response, 200, {
                      ok: false,
                      error: { message: 'set a user name before storing a password', fields: ['authUser'] },
                    })
                    return
                  }
                  try {
                    await credentials.set(PASSWORD_REF, typedSecret)
                  } catch (error) {
                    // The settings are untouched: this request changed nothing, so
                    // reporting success or applying a half-pair would both lie.
                    reply(response, 200, {
                      ok: false,
                      error: { message: `the password could not be stored: ${error.message}` },
                    })
                    return
                  }
                }
                state.settings = proposed
                // A saved snapshot may now consult a source the old one did not
                // (or stop consulting one), so a reading kept from the previous
                // install must not be reported as describing this one.
                state.system = undefined
                const installed = await install()
                if (!installed) {
                  // Put the routing back where it was: a setting the transport
                  // rejects must not leave the process on a half-applied policy.
                  state.settings = previous
                  await install()
                  reply(response, 200, {
                    ok: false,
                    error: {
                      message: typedSecret === ''
                        ? `the proxy could not be installed: ${state.lastError ?? 'unknown error'}`
                        : `the password was stored, but the proxy could not be installed: ${state.lastError ?? 'unknown error'}`,
                      secretStored: typedSecret !== '',
                    },
                  })
                  return
                }
                state.diagnostics = []
                await writeSettings(state.file ?? (await settingsPath(ctx)), state.settings)
                const afterChange = describeState(state)
                // In append and system prompt modes a change is also a visible, durable
                // one-line hint in the live conversations. System mode must not rely on
                // DSH's native system-prompt update row (it can disappear with a tail-
                // windowed history). This runs after success: failures to write the
                // notice are contained inside the helper and never undo routing.
                appendProxyChangeNotice(ctx, beforeChange, afterChange)
                reply(response, 200, { ok: true, value: afterChange })
                return
              }
              if (endpoint === 'probe') {
                // Measure the snapshot the browser sent, not the applied policy.
                //
                // The form is the thing being judged: a user who picked a source and
                // typed an address wants to know whether THAT works, before committing
                // it. Testing the applied policy answered a different question — and
                // when the applied policy was "off", it answered "direct connection
                // succeeded", which reads as "your proxy works" and is false.
                //
                // The snapshot is installed for the duration of one request and then
                // released, so the measurement still travels the real transport: a
                // probe that built its own agent would pass while the Host's requests
                // keep failing.
                const draft = normalizeSettings({ ...state.settings, ...(body?.settings ?? {}) })
                const sources = {
                  system: draft.mode === 'system' ? await readSystemProxyIfNeeded(draft) : state.system,
                  env: readProxyEnvironment(process.env, OWN_ENV_NAMES),
                }
                const value = await probeWith(state.transport, draft, sources)
                reply(response, 200, { ok: true, value })
                return
              }
              if (endpoint === 'secret') {
                // The password is written HERE, never through the settings object,
                // and never read back: this branch can only store or remove it.
                //
                // Why the Host does it instead of the browser calling
                // `ctx.remote.credentials`: that generated namespace is reachable
                // only when the client half declares the `remote` service, and a
                // component whose whole job is one settings block must not lose its
                // authentication section because a future client drops that seam.
                // This route is already authenticated by the host's own gate, is
                // same-origin only, and is the single channel the block already uses.
                const credentials = ctx.get('credentials')
                if (credentials === undefined) {
                  reply(response, 200, {
                    ok: false,
                    error: { message: 'the credential store is not available in this profile' },
                  })
                  return
                }
                const action = body?.action
                if (action === 'set') {
                  const value = typeof body?.password === 'string' ? body.password : ''
                  if (value === '') {
                    reply(response, 200, { ok: false, error: { message: 'the password is empty' } })
                    return
                  }
                  if (state.settings.authUser === '') {
                    // Basic auth needs both halves; storing a password with no user
                    // name would promise a login this routing cannot perform.
                    reply(response, 200, {
                      ok: false,
                      error: { message: 'set a user name before storing a password' },
                    })
                    return
                  }
                  await credentials.set(PASSWORD_REF, value)
                } else if (action === 'unset') {
                  await credentials.unset(PASSWORD_REF)
                } else if (action !== 'describe') {
                  reply(response, 200, { ok: false, error: { message: `unknown secret action "${String(action)}"` } })
                  return
                }
                // Re-resolve immediately: the reported state must describe what is
                // stored NOW, including an ambient fallback that unset re-exposed.
                const described = await credentials.describe(PASSWORD_REF)
                reply(response, 200, {
                  ok: true,
                  value: {
                    configured: described?.configured === true,
                    writable: described?.writable === true,
                    source: typeof described?.source === 'string' ? described.source : undefined,
                  },
                })
                return
              }
              reply(response, 200, { ok: false, error: { message: `unknown endpoint "${endpoint}"` } })
            } catch (error) {
              reply(response, 200, {
                ok: false,
                error: { message: error instanceof Error ? error.message : String(error) },
              })
            }
          },
        }),
      'net-proxy: settings route',
    )
  })

  // Tell the model the proxy exists, in the way the user chose (`promptMode`).
  //
  // Without this the feature is incomplete in a way that does not show up in testing:
  // environment variables cover programs that read them, but plenty of tools only accept
  // an explicit flag or config entry (`npm --proxy`, `git -c http.proxy=…`, a JDK's
  // `-Dhttps.proxyHost`, a Go binary's own settings). A model that does not know a proxy
  // exists cannot choose to pass one on.
  //
  // The text is generated from live state on every assembly, so it only exists while a
  // proxy is actually installed — switched off means nothing in every mode. `system`
  // writes a system-prompt section; `append` supplies a runtime-context snapshot that
  // the loop materializes as a sourced user message at the END of conversation history;
  // `off` gives the model nothing.
  ctx.inject(['systemPrompt'], (scoped) => {
    // A profile can compose this component without the prompt service, and the service
    // itself may be absent from a bare context. Announcing the proxy is a courtesy, not a
    // prerequisite for routing: when it cannot be done, routing must still install.
    const sections = scoped?.systemPrompt
    if (sections === undefined || typeof sections.section !== 'function') return
    scoped.effect(() => {
      let disposeSection
      const refresh = () => {
        if (typeof disposeSection === 'function') disposeSection()
        disposeSection = undefined
        // Only `system` uses the system prompt. `off` writes nowhere, and `append` uses
        // the runtime-context registration below.
        if (state.settings.promptMode !== 'system') return
        const text = renderProxyPrompt(state)
        if (text === undefined) return
        disposeSection = sections.section({
          name: 'net-proxy:routing',
          order: 480,
          text,
        })
      }
      // Publishing the refresh makes every state change able to re-describe itself: the
      // section text is a plain string, evaluated when the prompt is built, so a section
      // registered once would keep announcing a port that no longer exists.
      refreshPromptNotice = refresh
      refresh()
      // Append mode. Runtime context is rendered at the end of the request history as a
      // sourced user-role snapshot; it never touches the system prompt, so toggling the
      // proxy keeps the existing prefix cache intact. The loop re-evaluates this provider
      // each step and emits a new snapshot only when the rendered sections change.
      // `required` keeps the reminder even in presets that suppress optional runtime
      // context: choosing append mode is an explicit request for it.
      const disposeContext = typeof sections.context === 'function'
        ? sections.context({
          name: 'net-proxy:routing',
          order: 480,
          text: () => (state.settings.promptMode === 'append'
            ? renderProxyPrompt(state) ?? ''
            : ''),
          interpolate: false,
          required: true,
        })
        : undefined
      return () => {
        refreshPromptNotice = undefined
        if (typeof disposeSection === 'function') disposeSection()
        disposeSection = undefined
        if (typeof disposeContext === 'function') disposeContext()
      }
    }, 'net-proxy: proxy notice')
  })

  // Unloading the component must hand routing back to whatever was there before:
  // the launcher's own policy, or a bare direct connection.
  //
  // The CHILD route is part of that hand-back, not an afterthought. A relay left
  // listening would keep serving a proxy the component no longer manages, and the
  // `http_proxy` it wrote into `process.env` would keep pointing at it — so a child
  // spawned after the unload would reach a port nobody owns any more. Both are
  // released here, in the reverse order of how they were acquired.
  ctx.effect(() => () => {
    const dispose = state.dispose
    state.dispose = undefined
    const releaseChildren = state.childEnvironmentDispose
    state.childEnvironmentDispose = undefined
    const relay = state.childRelay
    state.childRelay = undefined
    state.childProxyPort = undefined
    if (typeof releaseChildren === 'function') releaseChildren()
    if (relay !== undefined) {
      // Not awaited: waiting on a socket teardown would hold the unload open.
      // `closeRelay` forces its own connections down, so this settles promptly.
      closeRelay(relay).catch(() => {})
    }
    return typeof dispose === 'function' ? dispose() : undefined
  }, 'net-proxy: release routing')
}

/**
 * Build the paragraph that tells the model a proxy is in force.
 *
 * TWO CONSTRAINTS SHAPE THIS TEXT.
 *
 * 1. IT MUST NOT NAME AN ADDRESS. In system-prompt mode any byte that changes between
 *    turns invalidates the provider prompt cache for the whole conversation; in append
 *    mode it would add replay noise. The relay port is exactly such a byte: it is
 *    whatever was free when the relay started. The text points at the environment
 *    instead, which already holds the address, and the model reads it when it needs it.
 *
 * 2. IT EXISTS ONLY WHILE A PROXY IS ACTIVE. Switched off (or enabled with no usable
 *    route) means `undefined` and no text at all; active means this fixed paragraph.
 *    Whether it goes in the system prompt or an appended context is the user's
 *    `promptMode` choice.
 *
 * @param state - the live state.
 * @returns the text, or `undefined` when there is nothing to say.
 */
export function renderProxyPrompt(state) {
  if (state.policy?.active !== true) return undefined
  return [
    '## Network proxy',
    '',
    'Outbound traffic in this session goes through a proxy installed by the DSH network-proxy plugin, because some hosts are not reachable directly from this machine.',
    '',
    '- `http_proxy` and `https_proxy` are already set in the environment. Commands run through a shell inherit them, so no proxy flags are needed.',
    '- A tool that insists on being told the proxy explicitly wants that same value: read it from `$http_proxy` (or `%http_proxy%` in cmd) and pass it along. It is a plain HTTP proxy and needs no credentials.',
    '- Prefer that route over attempting a direct connection when a host fails. If going direct worked, this routing would not be needed.',
    '- This applies only while the plugin is switched on, and only to this machine.',
  ].join('\n')
}

/** Source kind stamped on the visible proxy-change notice written in prompt modes that inject routing. */
export const PROXY_CHANGE_SOURCE = 'net-proxy'

/** Prompt modes whose live conversations get a durable visible change notice. */
const NOTICE_PROMPT_MODES = new Set(['append', 'system'])

/** Human labels for the effective policy source shown in a change summary. */
const PROXY_SOURCE_LABELS = {
  custom: '自定义代理',
  system: '系统代理',
  env: '环境变量',
  direct: '直连',
  none: '无可用来源',
  off: '未启用',
  auto: '自动选择',
}

/** One-line source label; unknown by-value sources stay visible instead of working silently. */
function proxySourceLabel(source) {
  return PROXY_SOURCE_LABELS[source] ?? String(source ?? '未知')
}

/**
 * Describe a proxy change for the visible notice inserted in the app's own chat row.
 *
 * `before` and `after` are `describeState()` views: the URLs are already
 * redacted, and stripping userinfo again lets a credential change compare as a
 * credential change rather than as an address change. The summary is the
 * collapsed row text in Chat; `content` is the one-shot model-facing account.
 * Both `append` and `system` write this row: DSH's native system-prompt update row
 * is unreliable in long sessions that load only their tail, so the system prompt
 * placement must not depend on it for visible confirmation. `off` writes nothing.
 * Same-value saves and destinations that inject no routing stay silent; entering
 * an injecting mode is recorded only while the proxy is live.
 *
 * @param before - state description captured before the successful save.
 * @param after - state description after the proxy was installed.
 * @returns `{ summary, content }`, or `undefined` when no row belongs here.
 */
export function proxyChangeNotice(before, after) {
  const prior = before ?? {}
  const next = after ?? {}
  const oldSettings = prior.settings ?? {}
  const newSettings = next.settings ?? {}
  const promptMode = newSettings.promptMode
  if (!NOTICE_PROMPT_MODES.has(promptMode)) return undefined
  const oldPolicy = prior.policy ?? {}
  const newPolicy = next.policy ?? {}
  const wasSameMode = oldSettings.promptMode === promptMode
  const wasEnabled = oldSettings.enabled === true
  const nowEnabled = newSettings.enabled === true
  const wasActive = oldPolicy.active === true
  const nowActive = newPolicy.active === true
  const oldSource = oldPolicy.source ?? 'off'
  const newSource = newPolicy.source ?? 'off'
  const oldHttp = stripCredentials(oldPolicy.httpProxy ?? '')
  const newHttp = stripCredentials(newPolicy.httpProxy ?? '')
  const oldHttps = stripCredentials(oldPolicy.httpsProxy ?? '')
  const newHttps = stripCredentials(newPolicy.httpsProxy ?? '')
  const oldBypass = oldPolicy.noProxy ?? ''
  const newBypass = newPolicy.noProxy ?? ''
  const source = proxySourceLabel(newSource)
  const routeChanged = wasEnabled !== nowEnabled
    || wasActive !== nowActive
    || oldSource !== newSource
    || oldHttp !== newHttp
    || oldHttps !== newHttps
    || oldBypass !== newBypass
  // Switching into a routing-injecting mode is itself worth a visible record while
  // a proxy is live: the routing note now travels there. This also covers the
  // append <-> system move, which changes where the instructions live.
  if (!wasSameMode && !routeChanged) {
    if (!nowActive) return undefined
    if (promptMode === 'system') {
      return {
        summary: `已切换为系统提示词 · 代理生效中（${source}）`,
        content: `The system prompt now carries the network-proxy routing instructions. The proxy is active (source: ${newSource}).`,
      }
    }
    return {
      summary: `已切换为对话追加 · 代理生效中（${source}）`,
      content: `The conversation now records network-proxy notices as appended context messages. The proxy is active (source: ${newSource}).`,
    }
  }
  if (wasSameMode && !routeChanged) return undefined

  let summary
  if (nowActive) {
    if (wasActive) {
      if (oldSource !== newSource) summary = `代理来源已切换 · ${proxySourceLabel(oldSource)} → ${source}`
      else if (oldHttp !== newHttp || oldHttps !== newHttps) summary = `代理地址已更新 · ${source}`
      else if (oldBypass !== newBypass) summary = `代理绕过列表已更新 · ${source}`
      else if (!wasEnabled) summary = `代理已开启 · ${source}`
    } else {
      summary = !wasEnabled ? `代理已开启 · ${source}` : `代理已生效 · ${source}`
    }
  } else if (wasActive) {
    summary = newSource === 'off'
      ? '代理已关闭 · 当前直连'
      : newSource === 'direct'
        ? '代理已切换为主动直连 · 不走代理'
        : newSource === 'none'
          ? '代理已停用 · 暂无可用来源，当前直连'
          : `代理已停用 · 当前直连（${source}）`
  } else if (wasEnabled !== nowEnabled) {
    summary = nowEnabled
      ? (newSource === 'direct' ? '已启用主动直连 · 不走代理' : '已启用代理 · 暂无可用来源，当前直连')
      : '代理已关闭 · 当前直连'
  } else if (oldSource !== newSource || oldHttp !== newHttp || oldHttps !== newHttps || oldBypass !== newBypass) {
    summary = '代理设置已更新 · 当前直连'
  }
  if (summary === undefined) return undefined

  let content
  if (promptMode === 'system') {
    // The system prompt is the standing routing note here, so this visible row
    // is a change record only. Do not tell the model to apply an appended notice.
    if (nowActive) {
      content = wasActive
        ? `The network proxy configuration changed. The proxy remains active (source: ${newSource}). The system prompt carries the network-proxy routing instructions.`
        : `The network proxy configuration changed. The proxy is now active (source: ${newSource}). The system prompt now carries the network-proxy routing instructions.`
    } else if (wasActive) {
      content = 'The network proxy configuration changed. The proxy is no longer active; requests connect directly. The system prompt no longer carries the network-proxy routing instructions.'
    } else if (nowEnabled) {
      content = 'The network proxy is enabled but no usable proxy source is active; requests connect directly. The system prompt carries no network-proxy routing instructions.'
    } else {
      content = 'The network proxy was switched off; requests connect directly. The system prompt carries no network-proxy routing instructions.'
    }
  } else if (nowActive) {
    content = wasActive
      ? `The network proxy configuration changed. The proxy remains active (source: ${newSource}). Apply the latest network-proxy routing notice.`
      : `The network proxy configuration changed. The proxy is now active (source: ${newSource}). Apply the network-proxy routing notice.`
  } else if (wasActive) {
    content = 'The network proxy configuration changed. The proxy is no longer active; requests connect directly. Earlier network-proxy routing notices no longer apply.'
  } else if (nowEnabled) {
    content = 'The network proxy is enabled but no usable proxy source is active; requests connect directly. Earlier network-proxy routing notices do not apply.'
  } else {
    content = 'The network proxy was switched off; requests connect directly. Earlier network-proxy routing notices no longer apply.'
  }
  const bounded = summary.length <= 120 ? summary : `${summary.slice(0, 119)}…`
  return { summary: bounded, content }
}

/**
 * Append the change notice to every live, non-subagent conversation.
 *
 * The notice is written for both injecting prompt modes so the user gets a
 * visible confirmation even when DSH's own system-prompt update row is missing.
 * Writing the durable user/message directly makes the row visible now, even
 * while the agent is idle, without waking it into a model turn. The routing
 * instructions still come from their own placement (system section or runtime
 * context), so this notice stays a small record and never replaces them. A
 * failed notice is deliberately contained: the routing change and its settings
 * save already succeeded and must not be rolled back for a presentation detail.
 *
 * @param ctx - the Host context, used only to look up live agents.
 * @param before - state description before the save.
 * @param after - state description after the save succeeded.
 */
export function appendProxyChangeNotice(ctx, before, after) {
  const change = proxyChangeNotice(before, after)
  if (change === undefined) return
  const content = [{ type: 'text', text: change.content }]
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    if (agents === undefined || typeof agents.list !== 'function') return
    for (const agent of agents.list()) {
      if (agent?.session?.header?.origin === 'subagent') continue
      try {
        const message = {
          id: randomUUID(),
          role: 'user',
          content,
          source: { kind: PROXY_CHANGE_SOURCE, form: 'notice', summary: change.summary },
        }
        if (agent.status === 'idle') {
          // An idle log can show the row right away. Appending a user message in the
          // middle of a turn could interleave a tool call with its result, so only
          // the idle case may write the surface directly.
          if (typeof agent.session?.append === 'function') {
            agent.session.append('user/message', message, { surfaceOp: 'append' })
          }
        } else if (typeof agent.inject === 'function') {
          // A running agent claims injected context at its next pre-step boundary,
          // which keeps tool calls and their results adjacent in model history.
          agent.inject(message)
        }
      } catch {
        // One dead session must not prevent the other conversations from noting it.
      }
    }
  } catch {
    // A notice is a courtesy. Never fail the save that already changed routing.
  }
}
