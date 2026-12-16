/**
 * Offline verification of the child relay: the loopback proxy children are given.
 *
 * TWO OF THESE CHECKS EXIST BECAUSE OF REAL DEFECTS.
 *
 *   - A CONNECT handler that installed its socket error listener only AFTER the
 *     upstream answered left a window with no listener at all. Node detaches its own
 *     listener from the socket right before emitting `connect`, so an `error` in that
 *     window was an uncaughtException 鈥?a Ctrl-C'd `curl` could take the Host down.
 *   - `server.close()` alone never calls back while a forwarded tunnel is open, so
 *     changing a setting hung the save route until the browser gave up.
 *
 * The crash scenarios run in a CHILD process: the failure mode being tested is
 * process death, and a verifier that dies cannot report anything. The child exits
 * with a distinctive code and the parent reads it.
 *
 * usage: node test/verify-relay.mjs
 *        node test/verify-relay.mjs --child window   (internal: one crash scenario)
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { check, finish, section } from './_harness.mjs'

const here = fileURLToPath(import.meta.url)
const host = await import(new URL('../index.js', import.meta.url).href)

/** Exit codes the child uses to describe what happened. */
const CHILD_SAFE = 0
const CHILD_CRASHED = 41
const CHILD_INCONCLUSIVE = 42

/**
 * Start a server on loopback and resolve with it and its port.
 *
 * @param server - the server to start.
 * @returns the port it bound.
 */
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(server.address().port)
    })
  })
}

/**
 * Stop a test server this script owns, keep-alive sockets included.
 *
 * A bare `close()` waits for every connection a previous request or `connect` left
 * behind — and Node untracks a socket the moment it hands it to a `connect` listener,
 * so `closeAllConnections()` cannot reach the silent-upstream fixtures either. These
 * servers are fixtures, not the subject under test: the verifier must never hang on
 * cleaning one up, so this gives up after a bounded wait.
 *
 * @param server - the server to stop.
 */
function shutdown(server) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000)
    server.close(() => {
      clearTimeout(timer)
      resolve(undefined)
    })
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  })
}

/**
 * Start an upstream that answers CONNECT in a controllable way.
 *
 * @param behavior - `silent` never answers; `refuse` answers 407 then resets.
 * @returns the server.
 */
function upstreamWith(behavior) {
  const server = http.createServer()
  server.on('connect', (request, socket) => {
    if (behavior === 'silent') return
    socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    // A misbehaving upstream that hangs up hard right after refusing. Before the fix
    // this socket was dropped by the relay unlistened and undestroyed.
    setTimeout(() => socket.resetAndDestroy(), 100)
  })
  return server
}

// ---------------------------------------------------------------- child mode

if (process.argv.includes('--child')) {
  const scenario = process.argv[process.argv.indexOf('--child') + 1]
  let crashed = null
  process.on('uncaughtException', (error) => { crashed = error })

  const upstream = upstreamWith(scenario === 'refused' ? 'refuse' : 'silent')
  const upstreamPort = await listen(upstream)
  const relay = host.createChildRelay(`http://127.0.0.1:${upstreamPort}`)
  const relayPort = await listen(relay)

  const client = net.connect(relayPort, '127.0.0.1', () => {
    client.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n')
  })
  client.on('error', () => {})

  if (scenario === 'refused') {
    // Long enough for the refusal and the upstream's reset to both land.
    await new Promise((resolve) => setTimeout(resolve, 900))
  } else {
    // Inside the handshake window: the upstream has not answered yet.
    await new Promise((resolve) => setTimeout(resolve, 300))
    client.resetAndDestroy()
    await new Promise((resolve) => setTimeout(resolve, 600))
  }

  const stillListening = relay.listening
  // The child does not need a graceful shutdown: the question is whether the process
  // SURVIVED, and the pending upstream CONNECT would keep `close` from ever calling
  // back. The parent tears its own relays down properly; this one just reports.
  if (crashed !== null) {
    console.log(`CRASH ${crashed.code ?? crashed.message}`)
    process.exit(CHILD_CRASHED)
  }
  if (!stillListening) {
    console.log('the relay stopped listening after the client went away')
    process.exit(CHILD_INCONCLUSIVE)
  }
  console.log('survived')
  process.exit(CHILD_SAFE)
}

// --------------------------------------------------------------- parent mode

/**
 * Run one crash scenario in a child and report whether it survived.
 *
 * @param label - what the scenario does.
 * @param scenario - the child scenario name.
 * @returns the child's exit code and output.
 */
function runScenario(label, scenario) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [here, '--child', scenario], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    child.on('error', (error) => resolve({ code: -1, out: error.message, label }))
    child.on('close', (code) => resolve({ code, out: out.trim(), label }))
  })
}

await section('CONNECT handshake window', async () => {
  // Node detaches its socket error listener immediately before emitting `connect`.
  // The relay then waits for the upstream, which is exactly when a client can reset.
  const result = await runScenario('client resets before the upstream answers', 'window')
  check(
    'a client reset during the upstream handshake does not kill the process',
    result.code === CHILD_SAFE,
    `exit ${result.code}: ${result.out}`,
  )
})

await section('refused tunnel', async () => {
  // A non-200 answer used to leave BOTH sockets unlistened, and the upstream socket
  // was dropped without ever being destroyed.
  const result = await runScenario('the upstream refuses then resets', 'refused')
  check(
    'a refused CONNECT does not kill the process when the upstream resets',
    result.code === CHILD_SAFE,
    `exit ${result.code}: ${result.out}`,
  )
})

await section('shutdown with an open tunnel', async () => {
  // The upstream accepts and stays silent, so the relay holds an open client socket.
  // `server.close()` alone waits for that socket forever; closeRelay must not.
  const upstream = upstreamWith('silent')
  const upstreamPort = await listen(upstream)
  const relay = host.createChildRelay(`http://127.0.0.1:${upstreamPort}`)
  const relayPort = await listen(relay)

  // Open a tunnel and keep it open: the client side is intentionally left connected.
  const tunnel = net.connect(relayPort, '127.0.0.1', () => {
    tunnel.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n')
  })
  tunnel.on('error', () => {})
  const clientSawClose = new Promise((resolve) => tunnel.on('close', () => resolve(true)))
  await new Promise((resolve) => setTimeout(resolve, 250))

  const started = Date.now()
  const closed = await Promise.race([
    host.closeRelay(relay).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ])
  const elapsed = Date.now() - started

  check('closeRelay settles while a forwarded tunnel is still open', closed === true, `waited ${elapsed}ms`)
  check('the relay is no longer listening once closeRelay settles', relay.listening === false)

  // The tunnel really is gone, not merely forgotten: the CLIENT has to observe the
  // hang-up. `tunnel.destroyed` would only say what this process did locally.
  const tornDown = await Promise.race([
    clientSawClose,
    new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
  ])
  check('closeRelay releases the tunnel rather than leaving it dangling', tornDown === true)

  tunnel.destroy()
  await shutdown(upstream)
})

await section('relay forwarding', async () => {
  // The relay is only worth anything if it actually forwards. One plain origin.
  const origin = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end(`origin-saw:${request.url}`)
  })
  const originPort = await listen(origin)

  // An upstream that accepts absolute-form requests and forwards them itself.
  const upstream = http.createServer((request, response) => {
    const destination = new URL(request.url)
    const forwarded = http.request(
      { host: destination.hostname, port: destination.port, method: request.method, path: destination.pathname, headers: request.headers },
      (answer) => { response.writeHead(answer.statusCode, answer.headers); answer.pipe(response) },
    )
    forwarded.on('error', () => response.writeHead(502).end())
    request.pipe(forwarded)
  })
  const upstreamPort = await listen(upstream)
  const relay = host.createChildRelay(`http://127.0.0.1:${upstreamPort}`)
  const relayPort = await listen(relay)

  const answer = await new Promise((resolve) => {
    const request = http.request({
      host: '127.0.0.1',
      port: relayPort,
      method: 'GET',
      path: `http://127.0.0.1:${originPort}/through`,
      headers: { host: `127.0.0.1:${originPort}` },
    }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('error', (error) => resolve({ status: 0, body: error.message }))
    request.end()
  })

  check('an absolute-form request is forwarded to its destination', answer.status === 200 && answer.body === 'origin-saw:/through', JSON.stringify(answer))

  await host.closeRelay(relay)
  await shutdown(upstream)
  await shutdown(origin)
})

await section('relay rejects what it cannot forward', async () => {
  const relay = host.createChildRelay('http://127.0.0.1:1')
  const relayPort = await listen(relay)

  const answer = await new Promise((resolve) => {
    const request = http.request({ host: '127.0.0.1', port: relayPort, method: 'GET', path: '/not-absolute' }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('error', (error) => resolve({ status: 0, body: error.message }))
    request.end()
  })

  check('a relative-form request is refused', answer.status === 400, JSON.stringify(answer))
  check('the refusal explains itself', answer.body.includes('absolute-form'), answer.body)

  await host.closeRelay(relay)
})

finish('the child relay')
