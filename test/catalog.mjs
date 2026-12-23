// The shared catalog as data (worker/catalog.ts): who may change it, undo, a
// show added while devices are connected, and D1 failing. It starts its own
// login service and wrangler dev, on their own ports with a throwaway
// database, so it can break the database and restart the Worker.
//   npm run build && node test/catalog.mjs
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = new URL('..', import.meta.url).pathname
const SEED = JSON.parse(readFileSync(join(root, 'worker/catalog.json'))).shows
const [PORT, LOGIN_PORT] = [8797, 8798]
const H = `http://localhost:${PORT}`
const LOGIN = `http://localhost:${LOGIN_PORT}`
const dir = mkdtempSync(join(tmpdir(), 'youlearn-catalog-'))
const [OWNER, SECOND, OTHER, LATE] = ['owner@example.com', 'second@example.com', 'other@example.com', 'late@example.com']

let failed = 0
const ok = (name, cond, extra = '') => {
  if (!cond) failed++
  console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return true
  return false
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// --- servers -------------------------------------------------------------------

const wrangler = join(root, 'node_modules/.bin/wrangler')
const login = spawn('node', [join(root, 'test/fake-login.mjs')], { env: { ...process.env, PORT: LOGIN_PORT }, stdio: 'ignore' })
let server
async function start(owner = OWNER) {
  const vars = { LOGIN_ISSUER: LOGIN, SIGNUPS: 'open', SEED_FAMILY: JSON.stringify({ owner: OWNER, parents: [SECOND] }), CATALOG_OWNER: owner }
  server = spawn(wrangler, ['dev', '--port', PORT, '--inspector-port', 0, '--persist-to', dir, ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  server.log = ''
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (server.log += d))
  if (!(await until(() => fetch(`${H}/api/me`).then((r) => r.status === 401, () => false), 40_000))) throw new Error('wrangler dev did not start:\n' + server.log)
}
async function stop() {
  const gone = new Promise((r) => server.once('exit', r))
  process.kill(-server.pid, 'SIGTERM')
  await gone
}
const sql = (q) => {
  const d1 = join(dir, 'v3/d1/miniflare-D1DatabaseObject')
  const db = new DatabaseSync(join(d1, readdirSync(d1).find((f) => /^[0-9a-f]+\.sqlite$/.test(f))))
  db.exec('PRAGMA busy_timeout = 5000')
  try { return /^SELECT/.test(q) ? db.prepare(q).all() : db.exec(q) } finally { db.close() }
}

// --- people, agents and devices --------------------------------------------------

const token = async (email) => (await (await fetch(`${LOGIN}/mint?email=${email}&aud=http://localhost:8787`)).json()).token
const api = async (email, method, path, body) => (await fetch(H + path, { method, headers: { Authorization: `Bearer ${await token(email)}` }, body: body && JSON.stringify(body) })).json()

// An agent approved by this parent, through the real OAuth flow.
async function agent(email) {
  const redirect = 'https://agent.example/cb'
  const { client_id } = await (await fetch(`${H}/oauth/register`, { method: 'POST', body: JSON.stringify({ client_name: 'Test', redirect_uris: [redirect] }) })).json()
  const verifier = randomBytes(32).toString('base64url')
  const q = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })
  const page = await (await fetch(`${H}/oauth/authorize?${q}`)).text()
  const pending = decodeURIComponent(page.match(/oauth%2Flogin%3Fp%3D([^&"]+)/)[1])
  const back = await fetch(`${H}/oauth/login?p=${encodeURIComponent(pending)}&finereli_code=${encodeURIComponent(email)}`, { redirect: 'manual' })
  const code = new URL(back.headers.get('location')).searchParams.get('code')
  const { access_token } = await (await fetch(`${H}/oauth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id, code, redirect_uri: redirect, code_verifier: verifier }) })).json()
  const rpc = async (method, params) => (await fetch(`${H}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args })
    const text = r.result?.content[0].text ?? r.error.message
    let data = text
    try { data = JSON.parse(text) } catch {}
    return { error: !!r.error || !!r.result.isError, data, text }
  }
  return { call, tools: async () => (await rpc('tools/list')).result.tools.map((t) => t.name) }
}

// A socket to a family that remembers the newest library per child, the
// newest catalog, and how many libraries it was sent.
async function connect(family, tok) {
  const ws = new WebSocket(`${H.replace('http', 'ws')}/ws/${family}`)
  const c = { libs: {}, count: 0, catalog: null, kids: [], code: null, ws, send: (m) => ws.send(JSON.stringify(m)) }
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.type === 'library') (c.libs[m.child] = m.library), c.count++
    if (m.type === 'catalog') c.catalog = m.shows
    if (m.type === 'family') c.kids = m.children
    if (m.type === 'code') c.code = m.code
  }
  await new Promise((r) => (ws.onopen = r))
  c.send({ type: 'auth', token: tok })
  return c
}
async function parent(email) {
  const me = await api(email, 'GET', '/api/me')
  const p = await connect(me.family.id, await token(email))
  await until(() => p.catalog) // signed in
  return p
}
async function addKid(p, name) {
  p.send({ type: 'child:add', name })
  await until(() => p.kids.some((k) => k.name === name))
  return p.kids.find((k) => k.name === name).id
}
async function pair(p, child) {
  p.code = null
  p.send({ type: 'pair', child })
  await until(() => p.code)
  return (await fetch(`${H}/api/pair`, { method: 'POST', body: JSON.stringify({ code: p.code, name: 'iPad' }) })).json()
}
// A child's device, connected, with its shows as they are now.
async function device(pairing) {
  const d = await connect(pairing.family, pairing.token)
  await until(() => d.count)
  d.shows = () => d.libs[pairing.child.id]?.shows ?? []
  d.title = (id) => d.shows().find((s) => s.id === id)?.title
  return d
}

try {
  execFileSync(wrangler, ['d1', 'migrations', 'apply', 'youlearn', '--local', '--persist-to', dir], { cwd: root, stdio: 'ignore', env: { ...process.env, CI: '1' } })
  await start()
  ok('the migration holds the five shows exactly', same(sql('SELECT data FROM catalog_shows s JOIN catalog_versions v ON v.version = s.live ORDER BY position').map((r) => JSON.parse(r.data)), SEED))

  // Two families. Ann and Cy never had their shows changed; Ben did.
  await api(OTHER, 'POST', '/api/family')
  const P = await parent(OWNER)
  const Q = await parent(OTHER)
  const ann = await addKid(P, 'Ann')
  const ben = await addKid(P, 'Ben')
  const cy = await addKid(Q, 'Cy')
  await api(OWNER, 'POST', '/api/library', { child: ben, op: 'remove-show', id: 'zoboomafoo' })
  const pairs = { ann: await pair(P, ann), ben: await pair(P, ben), cy: await pair(Q, cy) }
  const A = await device(pairs.ann)
  const B = await device(pairs.ben)
  const C = await device(pairs.cy)
  ok('an untouched library is the catalog, exactly as before', same(A.shows(), SEED.map((s) => ({ ...s, catalog: true }))) && same(C.shows(), A.shows()))
  ok('a changed one keeps its change', B.shows().length === SEED.length - 1 && !B.title('zoboomafoo'))

  // --- who may change it
  const CATALOG_TOOLS = ['get_catalog_show', 'save_catalog_show', 'undo_catalog_show']
  const mine = await agent(OWNER)
  const mineTools = await mine.tools()
  const strangers = { "another family's parent": await agent(OTHER), "the owner's co-parent": await agent(SECOND) }
  const show = { id: 'new-show', title: 'New Show', channel: '@new', seasons: [{ id: 'new-one', title: 'One', videos: [{ id: 'RHhi8Lnb8Pc', title: 'First', duration: 60 }] }] }
  const before = sql('SELECT * FROM catalog_versions v LEFT JOIN catalog_shows s ON s.live = v.version')
  for (const [who, a] of Object.entries(strangers)) {
    ok(`${who} isn't shown the catalog tools`, !(await a.tools()).some((t) => CATALOG_TOOLS.includes(t)))
    const tries = [await a.call('save_catalog_show', show), await a.call('save_catalog_show', { ...show, id: 'octonauts' }), await a.call('undo_catalog_show', { id: 'octonauts' }), await a.call('get_catalog_show', { id: 'octonauts' })]
    ok(`${who} is refused when calling them anyway`, tries.every((r) => r.error && /unknown tool/.test(r.text)), tries.map((r) => r.text).join())
    ok(`${who} can still use the family tools`, !(await a.call('list_children')).error)
  }
  ok('their attempts changed nothing', same(sql('SELECT * FROM catalog_versions v LEFT JOIN catalog_shows s ON s.live = v.version'), before))
  ok('the owner has them', CATALOG_TOOLS.every((t) => mineTools.includes(t)), String(mineTools))

  // --- a show added while everyone is connected
  let r = await mine.call('save_catalog_show', { ...show, seasons: [{ title: 'One', videos: ['RHhi8Lnb8Pc', 'aaaaaaaaaaa', 'junk'] }] })
  ok('a missing video or junk saves nothing', r.error && r.data.fix_these?.length === 2 && sql('SELECT * FROM catalog_versions').length === SEED.length, r.text)
  r = await mine.call('save_catalog_show', { ...show, art: '/shows/nothing.jpg' })
  ok("a picture that isn't there is refused", r.error && /no picture/.test(r.text), r.text)
  r = await mine.call('save_catalog_show', { ...show, art: `${LOGIN.replace('http', 'https')}/mint` })
  ok("a picture that can't be fetched is refused", r.error && /Couldn't get/.test(r.text), r.text)
  const benCount = B.count
  r = await mine.call('save_catalog_show', { ...show, art: 'https://img.youtube.com/vi/RHhi8Lnb8Pc/hqdefault.jpg', note: 'first try' })
  ok('the owner adds a show, and every family hears', !r.error && r.data.families.told === 2 && r.data.families.missed === 0, r.text)
  ok("it reaches a connected device, last on the home page", await until(() => A.shows().at(-1)?.id === 'new-show'))
  ok("…and one in another family", await until(() => C.shows().at(-1)?.id === 'new-show'))
  ok('the other shows are untouched', same(A.shows().slice(0, -1), SEED.map((s) => ({ ...s, catalog: true }))))
  ok("season ids survive", A.shows().at(-1)?.seasons[0].id === 'new-one')
  ok("a child whose shows were changed doesn't get it unasked, or any message", !B.title('new-show') && B.count === benCount)
  ok('both consoles can offer it', (await until(() => [P, Q].every((p) => p.catalog?.at(-1)?.id === 'new-show'))) && P.catalog.at(-1).episodes === 1)
  const pic = await fetch(H + A.shows().at(-1).art)
  ok('its picture is copied here', /^\/api\/art\//.test(A.shows().at(-1).art) && pic.ok && pic.headers.get('content-type') === 'image/jpeg' && (await pic.arrayBuffer()).byteLength > 1000)
  await api(OWNER, 'POST', '/api/library', { child: ben, op: 'add-show', id: 'new-show' })
  ok('a parent adds it for the other child', await until(() => B.title('new-show')))

  // --- changing and undoing
  const everywhere = (id, title) => until(() => [A, B, C].every((d) => d.title(id) === title))
  const got = (await mine.call('get_catalog_show', { id: 'new-show' })).data
  r = await mine.call('save_catalog_show', { ...got.show, title: 'Bad Edit' })
  ok('what get_catalog_show gives can be saved back, changed', !r.error && (await everywhere('new-show', 'Bad Edit')), r.text)
  r = await mine.call('undo_catalog_show', { id: 'new-show' })
  ok('undo takes it back everywhere', !r.error && (await everywhere('new-show', 'New Show')), r.text)
  await mine.call('save_catalog_show', { ...got.show, title: 'Good Edit' })
  await mine.call('undo_catalog_show', { id: 'new-show' })
  ok('undoing an edit made after an undo never lands on the bad one', await everywhere('new-show', 'New Show'))
  r = await mine.call('undo_catalog_show', { id: 'new-show' })
  ok('undoing a new show takes it out everywhere', !r.error && (await everywhere('new-show', undefined)) && A.shows().length === SEED.length, r.text)
  r = await mine.call('undo_catalog_show', { id: 'new-show' })
  ok('then there is nothing left to undo', r.error, r.text)
  const versions = (await mine.call('get_catalog_show', { id: 'new-show' })).data.versions
  r = await mine.call('undo_catalog_show', { id: 'new-show', version: versions.at(-1).version })
  ok('any old version can come back, also for the child who had added it', !r.error && (await everywhere('new-show', 'New Show')), r.text)
  r = await mine.call('undo_catalog_show', { id: 'octonauts', version: versions.at(-1).version })
  ok("a version of another show is refused", r.error, r.text)

  const octo = (await mine.call('get_catalog_show', { id: 'octonauts' })).data.show
  ok('get_catalog_show gives the one-show shape of catalog.json', same(octo, SEED.find((s) => s.id === 'octonauts')))
  await mine.call('save_catalog_show', { ...octo, title: 'Octo', seasons: octo.seasons.slice(0, 1) })
  ok('changing one of the first five reaches everyone, in its old place', (await everywhere('octonauts', 'Octo')) && A.shows()[1].id === 'octonauts' && A.shows()[1].seasons.length === 1)
  await mine.call('undo_catalog_show', { id: 'octonauts' })
  ok('…and so does undoing it, exactly', (await everywhere('octonauts', 'Octonauts')) && same(A.shows()[1], { ...octo, catalog: true }))
  r = await mine.call('undo_catalog_show', { id: 'octonauts' })
  ok('the first five can never be undone away', r.error && /nothing to undo/.test(r.text), r.text)

  // --- D1 failing: nobody loses a show
  const full = JSON.stringify(A.shows())
  const again = async (p) => { const d = await device(p); await sleep(500); const s = JSON.stringify(d.shows()); d.ws.close(); return s }
  sql('ALTER TABLE catalog_shows RENAME TO gone')
  ok('a failed read: a device connecting keeps every show', (await again(pairs.ann)) === full)
  await api(LATE, 'POST', '/api/family')
  const L = await parent(LATE)
  const dot = await addKid(L, 'Dot')
  const late = await pair(L, dot)
  ok('a failed read: a family that never read the catalog gets the first five', same(JSON.parse(await again(late)).map((s) => s.id), SEED.map((s) => s.id)))
  await stop()
  await start('')
  ok('…and after the Worker restarts, still broken, too', (await again(pairs.ann)) === full)
  sql('ALTER TABLE gone RENAME TO catalog_shows')
  sql('CREATE TABLE kept AS SELECT * FROM catalog_shows')
  sql('DELETE FROM catalog_shows')
  ok('an empty read changes nothing either', (await again(pairs.ann)) === full && JSON.parse(await again(late)).length === SEED.length)
  ok('the failures are in the log', /\[catalog\] read failed/.test(server.log))
  sql('INSERT INTO catalog_shows SELECT * FROM kept')
  const D = await device(late)
  ok('once D1 is back, a family that missed the news catches up by connecting', await until(() => D.title('new-show')))

  // Restarted with no owner set.
  ok('with no CATALOG_OWNER, nobody has the catalog tools', !(await mine.tools()).some((t) => CATALOG_TOOLS.includes(t)) && (await mine.call('save_catalog_show', show)).error)
} catch (e) {
  failed++
  console.log('FAIL', e, server?.log.slice(-2000))
} finally {
  if (server) await stop().catch(() => {})
  login.kill()
  rmSync(dir, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
