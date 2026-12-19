/**
 * Offline verification of the Host route: boot the Host half against a stub
 * context, drive the registered HTTP handler, and check every endpoint's contract.
 *
 * A local origin stands in for the network so the probe endpoint can be exercised
 * without leaving the machine, and every file write lands in a temporary profile.
 *
 * usage: node test/verify-route.mjs
 */
import http from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, finish, section } from './_harness.mjs'

const directory = await mkdtemp(join(tmpdir(), 'net-proxy-route-'))
process.env.DSH_PROFILE_DIR = directory

const host = await import(new URL('../index.js', import.meta.url).href)

/** A loopback origin the probe endpoint can reach. */
const origin = http.createServer((request, response) => {
  response.writeHead(204)
  response.end()
})
await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve))
const originUrl = `http://127.0.0.1:${origin.address().port}/`

const routes = []
const stored = new Map()
let connection

const credentials = {
  async resolve(ref) {
    return stored.has(ref) ? { value: stored.get(ref), source: 'store' } : undefined
  },
  async describe(ref) {
    return { configured: stored.has(ref), writable: true }
  },
  async set(ref, value) {
    if (value === '') throw new Error('empty values are rejected')
    stored.set(ref, value)
  },
  async unset(ref) {
    stored.delete(ref)
  },
}

const promptSections = []
const promptContexts = []
/** Every attempt to append a visible proxy-change notice, in call order. */
const noticeCalls = []
const noticeAgents = [
  {
    label: 'root',
    status: 'idle',
    session: {
      header: {},
      append(type, message, options) {
        noticeCalls.push({ label: 'root', via: 'append', type, message, options })
        return { type, data: message, seq: 1, time: 0 }
      },
    },
  },
  {
    label: 'running',
    status: 'running',
    session: {
      header: {},
      append(type, message, options) {
        noticeCalls.push({ label: 'running', via: 'append', type, message, options })
      },
    },
    inject(message) {
      noticeCalls.push({ label: 'running', via: 'inject', message })
    },
  },
  {
    label: 'subagent',
    status: 'idle',
    session: {
      header: { origin: 'subagent' },
      append(type, message, options) {
        noticeCalls.push({ label: 'subagent', type, message, options })
        return { type, data: message, seq: 1, time: 0 }
      },
    },
  },
  {
    // One dead session must not turn a successful save into an error.
    label: 'broken',
    status: 'idle',
    session: {
      header: {},
      append(type, message, options) {
        noticeCalls.push({ label: 'broken', type, message, options })
        throw new Error('this session is gone')
      },
    },
  },
]

/** Register one prompt definition in a stub registry and return its exact disposer. */
function trackPrompt(registry, definition) {
  registry.push(definition)
  return () => {
    const index = registry.indexOf(definition)
    if (index !== -1) registry.splice(index, 1)
  }
}

const services = {
  credentials,
  agents: { list: () => noticeAgents },
  webServer: {
    register(entry) {
      routes.push(entry)
      return () => {}
    },
  },
  // The two registrations the Host uses to tell the model about the proxy. The real
  // service owns persistence and snapshot dedupe; this stub only records which
  // placement is live and lets the test call its text provider.
  systemPrompt: {
    section(definition) { return trackPrompt(promptSections, definition) },
    context(definition) { return trackPrompt(promptContexts, definition) },
  },
}

const ctx = {
  get(name) {
    if (name === 'connection') return connection
    return services[name]
  },
  inject(deps, callback) {
    const scoped = {
      ...services,
      get: (name) => services[name],
      effect: (fn) => {
        const dispose = fn()
        return typeof dispose === 'function' ? dispose : undefined
      },
    }
    callback(scoped)
  },
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : undefined
  },
}

host.apply(ctx)
// One turn of the event loop is not enough: boot() reads the settings file first.
await new Promise((resolve) => setTimeout(resolve, 50))

await section('registration', () => {
  check('exactly one web route is registered', routes.length === 1, String(routes.length))
  check('the route is an exact route', routes[0]?.kind === 'exact', routes[0]?.kind)
  check('the route path is the namespaced one', routes[0]?.path === '/net-proxy/state', routes[0]?.path)
  check('the handler is a function', typeof routes[0]?.handler === 'function')
  check('the route asks the host to require authentication', routes[0]?.auth === 'required', String(routes[0]?.auth))
})

/** Start the registered handler on a loopback port for the duration of the run. */
const server = http.createServer(routes[0].handler)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/net-proxy/state`

/**
 * Send one raw HTTP request to the registered handler.
 *
 * Deliberately `node:http` rather than `fetch`: the legacy fallback decides from the
 * `Host` header (a forbidden header name in Fetch, so a fetch-based test would send
 * the real loopback host), and forging Host is also how a trusted non-loopback
 * authority is simulated without DNS.
 *
 * @param options - method, body, and extra headers.
 * @returns the status and the parsed body.
 */
function request({ method = 'POST', body, headers = {} } = {}) {
  const { hostname, port } = new URL(base)
  return new Promise((resolve, reject) => {
    const call = http.request(
      {
        hostname,
        port,
        path: '/net-proxy/state',
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = text
          }
          resolve({ status: response.statusCode, body: parsed })
        })
      },
    )
    call.on('error', reject)
    if (body !== undefined) call.write(body)
    call.end()
  })
}

/**
 * POST one endpoint.
 *
 * @param endpoint - the plugin's endpoint name.
 * @param payload - the payload object.
 * @param init - overrides for the body or headers.
 * @returns the status and the parsed body.
 */
async function post(endpoint, payload = {}, init = {}) {
  return request({
    method: 'POST',
    body: init.body ?? JSON.stringify({ endpoint, payload }),
    headers: init.headers ?? {},
  })
}

await section('request framing', async () => {
  const wrongMethod = await request({ method: 'GET' })
  check('a GET is refused with 405', wrongMethod.status === 405, String(wrongMethod.status))

  const brokenBody = await post('status', {}, { body: '{ not json' })
  check('an unparseable body is refused with 400', brokenBody.status === 400, String(brokenBody.status))
  check('the refusal explains itself', typeof brokenBody.body?.error?.message === 'string')

  const unknown = await post('nonsense')
  check('an unknown endpoint is a refusal, not an error status', unknown.status === 200 && unknown.body?.ok === false)
  check('the unknown endpoint is named in the refusal', /nonsense/.test(String(unknown.body?.error?.message)))
})

await section('status endpoint', async () => {
  const reply = await post('status')
  check('status succeeds', reply.body?.ok === true)
  const value = reply.body?.value ?? {}
  check('the reply carries settings', typeof value.settings === 'object' && value.settings !== null)
  check('the reply carries the policy', typeof value.policy === 'object' && value.policy !== null)
  check('the reply carries the transport', value.transport?.kind === 'native' || value.transport?.kind === 'undici', value.transport?.kind)
  check('the reply carries everything the page renders', 'settings' in value && 'policy' in value && 'transport' in value && 'authenticated' in value)
  check('the proxy is off before anything is saved', value.policy?.active === false && value.policy?.source === 'off', String(value.policy?.source))
  check('no secret appears anywhere in the reply', !JSON.stringify(value).includes('hunter2'))
})

await section('save endpoint', async () => {
  const refused = await post('save', { settings: { enabled: true, mode: 'custom', proxy: 'ftp://nowhere' } })
  check('an unusable address is refused', refused.body?.ok === false)
  check('the refusal names the field', /proxy/.test(String(refused.body?.error?.message)), String(refused.body?.error?.message))

  const afterRefusal = await post('status')
  check('a refused save changed nothing', afterRefusal.body?.value?.settings?.mode === 'auto', afterRefusal.body?.value?.settings?.mode)
  check('a refused save left routing off', afterRefusal.body?.value?.policy?.active === false)

  const saved = await post('save', { settings: { enabled: true, mode: 'custom', proxy: '127.0.0.1:7890', probeUrl: originUrl } })
  check('a usable address is saved', saved.body?.ok === true, JSON.stringify(saved.body?.error))
  check('the saved reply reports the active policy', saved.body?.value?.policy?.active === true)
  check('the saved reply redacts nothing that has no credentials', saved.body?.value?.policy?.httpsProxy === 'http://127.0.0.1:7890', saved.body?.value?.policy?.httpsProxy)

  const file = join(directory, host.SETTINGS_FILE)
  const raw = await readFile(file, 'utf8')
  check('the settings file was written beside the profile', raw.includes('127.0.0.1:7890'))
  check('the settings file is valid JSON', (() => { try { JSON.parse(raw); return true } catch { return false } })())

  const reread = await post('status')
  check('the saved settings are what a fresh read reports', reread.body?.value?.settings?.proxy === '127.0.0.1:7890')

  // Switching the proxy OFF must actually release routing, not just flip a flag the
  // page happens to render. The chip on screen reads `policy.active`, so a Host that
  // kept the transport installed while reporting `active: false` would make the
  // indicator honest about a state the process is not in.
  const off = await post('save', { settings: { enabled: false } })
  check('switching the proxy off is accepted', off.body?.ok === true, JSON.stringify(off.body?.error))
  check('the off reply reports an inactive policy', off.body?.value?.policy?.active === false)
  check('the off reply names the off source', off.body?.value?.policy?.source === 'off', String(off.body?.value?.policy?.source))
  check('the off reply carries no proxy address', off.body?.value?.policy?.httpsProxy === undefined, String(off.body?.value?.policy?.httpsProxy))
  const afterOff = await post('status')
  check('a fresh read agrees that routing is off', afterOff.body?.value?.policy?.active === false)
  check('the switch itself was persisted', afterOff.body?.value?.settings?.enabled === false)

  // Put it back, so the sections after this one still see an active proxy.
  await post('save', { settings: { enabled: true } })
  check('routing comes back on', (await post('status')).body?.value?.policy?.active === true)
})

await section('credential endpoint', async () => {
  const describe = await post('secret', { action: 'describe' })
  check('describing an empty store succeeds', describe.body?.ok === true)
  check('nothing is configured yet', describe.body?.value?.configured === false)

  const noUser = await post('secret', { action: 'set', password: 'hunter2' })
  check('a password with no user name is refused', noUser.body?.ok === false)
  check('the refusal explains the rule', /user name/.test(String(noUser.body?.error?.message)), String(noUser.body?.error?.message))

  await post('save', { settings: { enabled: true, mode: 'custom', proxy: '127.0.0.1:7890', authUser: 'alice' } })
  const stored = await post('secret', { action: 'set', password: 'hunter2' })
  check('a password with a user name is stored', stored.body?.ok === true, JSON.stringify(stored.body?.error))
  check('the reply never echoes the password', !JSON.stringify(stored.body).includes('hunter2'))
  check('the password did reach the credential store', storedCount() === 1)

  const cleared = await post('secret', { action: 'unset' })
  check('the password can be removed', cleared.body?.ok === true)
  check('the store is empty again', storedCount() === 0)

  const unknown = await post('secret', { action: 'rotate' })
  check('an unknown secret action is refused', unknown.body?.ok === false)
})

/** @returns how many credentials the stub store holds. */
function storedCount() {
  return stored.size
}

await section('probe endpoint', async () => {
  // The endpoint tests the SNAPSHOT it is given, which is what makes it able to answer
  // "does the configuration I am looking at work?" before that configuration is saved.
  const probe = await post('probe', { settings: { enabled: true, mode: 'custom', proxy: '127.0.0.1:7890', probeUrl: originUrl } })
  check('the probe succeeds against a reachable target', probe.body?.ok === true, JSON.stringify(probe.body?.error))
  const value = probe.body?.value ?? {}
  check('the probe reports a status', value.status === 204, String(value.status))
  check('the probe reports elapsed time', typeof value.elapsedMs === 'number' && value.elapsedMs >= 0)
  check('the probe names the proxy the snapshot describes', value.route?.proxy === 'http://127.0.0.1:7890', value.route?.proxy)
  // The reported figure is the SECOND request: a cold first request against a fresh
  // endpoint pays for DNS, the TCP handshake and TLS, which is not what the proxy costs.
  check('the probe warms up before timing', value.warm === true)

  // A warm measurement must not be slower than the cold one it replaced, and it must be
  // measured against the same target — the two runs go through the same code path.
  const again = await post('probe', { settings: { enabled: true, mode: 'custom', proxy: '127.0.0.1:7890', probeUrl: originUrl } })
  check('a repeated probe stays warm', again.body?.value?.warm === true)
  check('the repeated probe still reports its route', again.body?.value?.route?.proxied === true)

  // The enable switch decides whether the Host APPLIES the routing, not whether a
  // configuration can be tested. A user who typed an address must be able to check it
  // before turning anything on, so a switched-off snapshot still resolves and still
  // reports the source it would use.
  const offButSet = await post('probe', { settings: { enabled: false, mode: 'custom', proxy: '127.0.0.1:7890', probeUrl: originUrl } })
  const offValue = offButSet.body?.value ?? {}
  check('a switched-off snapshot is still routed for testing', offValue.route?.proxied === true, JSON.stringify(offValue.route))
  check('the switched-off probe still reaches the target', offValue.ok === true && offValue.status === 204)

  // Direct is a SOURCE, and the probe reports it honestly: nothing was routed.
  const direct = await post('probe', { settings: { enabled: true, mode: 'direct', probeUrl: originUrl } })
  const directValue = direct.body?.value ?? {}
  check('a direct snapshot reports no routing', directValue.route?.proxied === false, JSON.stringify(directValue.route))
  check('the direct snapshot still measures the request', directValue.ok === true && directValue.status === 204)

  // Direct must never be dressed up as proxied, and vice versa: the route travels with
  // the result so the caller can word the verdict.
  const proxiedAgain = await post('probe', { settings: { enabled: true, mode: 'custom', proxy: '127.0.0.1:7890', probeUrl: originUrl } })
  check('a later snapshot still reports its own route', proxiedAgain.body?.value?.route?.proxied === true)
  check('the probe leaves the applied policy alone', (await post('status')).body?.value?.settings?.enabled === true)
})

await section('prompt placement', async () => {
  const initial = await post('status')
  check('fresh settings default to append mode', initial.body?.value?.settings?.promptMode === 'append', String(initial.body?.value?.settings?.promptMode))
  check('the append context registers exactly once', promptContexts.length === 1 && promptContexts[0].name === 'net-proxy:routing', String(promptContexts.length))
  const context = promptContexts[0]
  check('the context uses the shared routing slot order', context.order === 480, String(context.order))
  check('the context text is not prompt-variable interpolated', context.interpolate === false)
  check('the context is required so runtime-context suppression cannot silently drop it', context.required === true)
  check('append mode registers no system-prompt section', promptSections.length === 0, String(promptSections.length))
  check('append mode supplies the notice while routing is active',
    typeof context.text() === 'string' && context.text().includes('http_proxy') && context.text().includes('## Network proxy'))

  // System prompt: one section appears while the mode is system and routing is active.
  const systemSave = await post('save', { settings: { promptMode: 'system' } })
  check('switching to system mode is accepted', systemSave.body?.ok === true, JSON.stringify(systemSave.body?.error))
  check('the reply reports the chosen mode', systemSave.body?.value?.settings?.promptMode === 'system')
  check('system mode registers one system-prompt section', promptSections.length === 1 && promptSections[0].name === 'net-proxy:routing', String(promptSections.length))
  check('the section uses the documented order', promptSections[0]?.order === 480, String(promptSections[0]?.order))
  check('the section carries the routing notice', typeof promptSections[0]?.text === 'string' && promptSections[0].text.includes('http_proxy'))
  check('the append context goes silent in system mode', context.text() === '')
  const persisted = JSON.parse(await readFile(join(directory, host.SETTINGS_FILE), 'utf8'))
  check('the prompt mode is written to settings', persisted.promptMode === 'system', String(persisted.promptMode))
  check('no second context registration appeared', promptContexts.length === 1, String(promptContexts.length))

  // Off: neither placement is live.
  const offSave = await post('save', { settings: { promptMode: 'off' } })
  check('switching to off is accepted', offSave.body?.ok === true)
  check('off mode removes the system-prompt section', promptSections.length === 0, String(promptSections.length))
  check('off mode silences the append context', context.text() === '')

  // Back to append: the same context definition is reused, never duplicated.
  const appendSave = await post('save', { settings: { promptMode: 'append' } })
  check('switching back to append is accepted', appendSave.body?.ok === true)
  check('append mode still has no system-prompt section', promptSections.length === 0)
  check('append mode restores the contextual notice', context.text().includes('http_proxy'))
  check('the context registration was not duplicated', promptContexts.length === 1, String(promptContexts.length))

  // The placement does not change the routing gate: switching the proxy off must hide
  // the notice in every mode, and switching it on must bring it back.
  await post('save', { settings: { enabled: false } })
  check('routing off silences the append context', context.text() === '')
  await post('save', { settings: { enabled: true } })
  check('routing back on restores the append context', context.text().includes('http_proxy'))
})

await section('proxy change notices', async () => {
  const save = async settings => post('save', { settings })
  const roots = () => noticeCalls.filter((call) => call.label === 'root')
  const reset = () => { noticeCalls.length = 0 }
  const baseline = {
    enabled: true, mode: 'custom', proxy: '127.0.0.1:7890', noProxy: '', promptMode: 'append',
  }
  const prepared = await save(baseline)
  check('the notice baseline is active in append mode', prepared.body?.ok === true && prepared.body?.value?.policy?.active === true && prepared.body?.value?.settings?.promptMode === 'append', JSON.stringify(prepared.body?.error))
  reset()

  let saved = await save(baseline)
  check('saving the same append settings writes no visible notice', saved.body?.ok === true && noticeCalls.length === 0, String(noticeCalls.length))

  // One actual change: the root conversation gets one durable notice, the
  // subagent is skipped, and the deliberately broken session cannot fail the save.
  reset()
  saved = await save({ enabled: false })
  const offCall = roots()[0]
  check('turning the proxy off still succeeds with a broken agent present', saved.body?.ok === true, JSON.stringify(saved.body?.error))
  check('exactly one root conversation receives the off notice', roots().length === 1, String(roots().length))
  check('the subagent conversation is skipped', noticeCalls.every((call) => call.label !== 'subagent'))
  check('the dead conversation is attempted and contained', noticeCalls.some((call) => call.label === 'broken'))
  const runningInject = noticeCalls.find((call) => call.label === 'running')
  check('a running conversation receives the notice through inject at a safe boundary', runningInject?.via === 'inject' && runningInject?.message?.source?.summary === '代理已关闭 · 当前直连', String(runningInject?.via))
  check('a running conversation is never appended to its in-flight surface', noticeCalls.every((call) => !(call.label === 'running' && call.via === 'append')))
  check('the injected notice is a separately identified user message', runningInject?.message?.role === 'user' && typeof runningInject?.message?.id === 'string' && runningInject.message.id !== offCall?.message?.id && runningInject?.message?.source?.form === 'notice')
  check('the notice is appended as a user message', offCall?.type === 'user/message' && offCall?.options?.surfaceOp === 'append')
  check('the notice carries a fresh message identity', typeof offCall?.message?.id === 'string' && /^[0-9a-f-]{36}$/.test(offCall.message.id), String(offCall?.message?.id))
  check('the notice source selects the collapsed notice presentation', offCall?.message?.source?.kind === 'net-proxy' && offCall.message.source.form === 'notice')
  check('the collapsed line records the proxy turn-off', offCall?.message?.source?.summary === '代理已关闭 · 当前直连', String(offCall?.message?.source?.summary))
  check('the model-facing content explains the new direct state', offCall?.message?.content?.[0]?.type === 'text' && offCall.message.content[0].text.includes('no longer active') && offCall.message.content[0].text.includes('no longer apply'))
  check('the notice carries no password field', !JSON.stringify(offCall?.message).includes('secret'))

  reset()
  saved = await save({ enabled: true })
  const onCall = roots()[0]
  check('turning the proxy back on writes an on notice', saved.body?.ok === true && roots().length === 1 && onCall?.message?.source?.summary === '代理已开启 · 自定义代理', String(onCall?.message?.source?.summary))
  check('the on notice tells the model the proxy is now active', onCall?.message?.content?.[0]?.text?.includes('now active') === true && onCall.message.content[0].text.includes('source: custom'))

  reset()
  saved = await save({ proxy: '127.0.0.1:7891' })
  check('changing the address while active writes an address notice', saved.body?.ok === true && roots().length === 1 && roots()[0]?.message?.source?.summary === '代理地址已更新 · 自定义代理', String(roots()[0]?.message?.source?.summary))

  reset()
  saved = await save({ noProxy: 'example.com' })
  check('changing the bypass list while active writes a bypass notice', saved.body?.ok === true && roots().length === 1 && roots()[0]?.message?.source?.summary === '代理绕过列表已更新 · 自定义代理', String(roots()[0]?.message?.source?.summary))

  // Both injecting prompt modes write notices. System mode deliberately does not
  // rely on DSH's native system-prompt update row, which can disappear in a long
  // session that only loaded its tail. `off` remains silent on mode switches.
  reset()
  saved = await save({ promptMode: 'system' })
  const enteredSystemCall = roots()[0]
  check('switching to system prompt mode with a live proxy writes a visible notice', saved.body?.ok === true && roots().length === 1 && enteredSystemCall?.message?.source?.summary === '已切换为系统提示词 · 代理生效中（自定义代理）', String(enteredSystemCall?.message?.source?.summary))
  check('the system-mode switch notice explains that routing lives in the system prompt', enteredSystemCall?.message?.content?.[0]?.text?.includes('system prompt') === true && !enteredSystemCall.message.content[0].text.includes('appended context messages'))
  reset()
  saved = await save({ enabled: false })
  check('proxy changes in system prompt mode write a visible notice', saved.body?.ok === true && roots().length === 1 && roots()[0]?.message?.source?.summary === '代理已关闭 · 当前直连', String(roots()[0]?.message?.source?.summary))
  check('the system-mode off notice tells the model the system prompt no longer carries routing', roots()[0]?.message?.content?.[0]?.text?.includes('system prompt no longer carries') === true)
  reset()
  saved = await save({ promptMode: 'append' })
  check('entering append with no live proxy writes no notice', saved.body?.ok === true && noticeCalls.length === 0, String(noticeCalls.length))

  reset()
  saved = await save({ enabled: true })
  check('enabling while already in append writes the activation notice', saved.body?.ok === true && roots().length === 1 && roots()[0]?.message?.source?.summary === '代理已开启 · 自定义代理', String(roots()[0]?.message?.source?.summary))
  reset()
  saved = await save({ promptMode: 'system' })
  check('switching to system prompt mode again records the live mode change', saved.body?.ok === true && roots().length === 1 && roots()[0]?.message?.source?.summary === '已切换为系统提示词 · 代理生效中（自定义代理）', String(roots()[0]?.message?.source?.summary))
  reset()
  saved = await save({ promptMode: 'append' })
  const enteredCall = roots()[0]
  check('entering append with a live proxy records the current state', saved.body?.ok === true && roots().length === 1 && enteredCall?.message?.source?.summary === '已切换为对话追加 · 代理生效中（自定义代理）', String(enteredCall?.message?.source?.summary))
  check('entering append does not resend credentials or an address', !JSON.stringify(enteredCall?.message).includes('alice') && !JSON.stringify(enteredCall?.message).includes('127.0.0.1'))

  // A registry that throws while listing agents is also just a missed notice: the
  // routing change and its save response must remain intact.
  const workingAgents = services.agents
  reset()
  try {
    services.agents = { list() { throw new Error('agent registry unavailable') } }
    saved = await save({ enabled: false })
  } finally {
    services.agents = workingAgents
  }
  check('a failing agent registry cannot fail the save', saved?.body?.ok === true && noticeCalls.length === 0, String(saved?.body?.ok))
  await save({ enabled: true })
})

await section('request gate', async () => {
  // DSH 0.3.0-rc.4: the WebServer admits the request before calling the handler, and
  // connection exposes admit() but no requestRejection(). A trusted non-loopback
  // authority must pass through — re-checking Host here would break trustedHosts.
  connection = { admit: () => ({ peer: { id: 'test-peer' } }) }
  const trustedHost = await post('status', {}, { headers: { host: 'trusted.example' } })
  check('an admitted non-loopback Host is not refused again by the handler',
    trustedHost.status === 200 && trustedHost.body?.ok === true, String(trustedHost.status))

  // Older hosts keep their own gate, and a throwing gate still fails closed.
  connection = { requestRejection: () => 403 }
  const gated = await post('status')
  check('the legacy host gate is still honoured', gated.status === 403, String(gated.status))
  connection = { requestRejection: () => undefined }
  const admitted = await post('status')
  check('the legacy gate can admit too', admitted.status === 200)
  connection = { requestRejection: () => { throw new Error('gate exploded') } }
  const thrown = await post('status')
  check('a throwing legacy gate fails closed', thrown.status === 403, String(thrown.status))

  // No connection service at all: loopback-only fallback, as on very old hosts.
  connection = undefined
  const foreignHost = await post('status', {}, { headers: { host: 'evil.example' } })
  check('without any host gate a non-loopback Host is refused', foreignHost.status === 403, String(foreignHost.status))
  check('the refusal is a JSON refusal', foreignHost.body?.ok === false)

  const loopbackHost = await post('status', {}, { headers: { host: '127.0.0.1' } })
  check('without any host gate a loopback Host is admitted', loopbackHost.status === 200 && loopbackHost.body?.ok === true)
})




await new Promise((resolve) => server.close(resolve))
await new Promise((resolve) => origin.close(resolve))
await rm(directory, { recursive: true, force: true })

finish('the Host route')
