// The shared catalog: the shows every family can have, kept in D1
// (migrations/0002_catalog.sql) so adding or changing one is a data change.
//
// Every save is a new version and the show points at its live one, so undo
// moves the pointer back. The families hear about a change through
// announce(): each family's Durable Object reads the catalog again, keeps its
// own copy, and tells its consoles and devices (family.ts). BUILT_IN, the
// five shows we started with, is what a family falls back on if it has never
// managed to read D1. New shows don't go in that file.
import { directory, familyStub, type Env } from './auth'
import builtIn from './catalog.json'
import type { Show } from './library'

export const BUILT_IN: Show[] = (builtIn as { shows: Show[] }).shows.map((s) => ({ ...s, catalog: true }))

const READ_TIMEOUT = 3000
const MAX_ART = 500_000 // bytes; a 1200x600 JPEG is about 120 KB
const ART_TYPES = ['image/jpeg', 'image/png', 'image/webp']

// The live catalog in order, or null when it can't be read. An empty answer
// counts as a failed read: the catalog is never empty (see undo), and an
// empty one would clear children's home pages.
export async function readCatalog(db: D1Database): Promise<Show[] | null> {
  try {
    const { results } = await timeout(
      db.prepare('SELECT v.data FROM catalog_shows s JOIN catalog_versions v ON v.version = s.live ORDER BY s.position').all<{ data: string }>()
    )
    if (!results.length) throw new Error('no shows')
    return results.map((r) => ({ ...(JSON.parse(r.data) as Show), catalog: true }))
  } catch (e) {
    console.error('[catalog] read failed:', String((e as Error)?.message ?? e))
    return null
  }
}

function timeout<T>(p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error('timed out')), READ_TIMEOUT)))]).finally(() => clearTimeout(t))
}

// Only this account may change the catalog. Without the secret, nobody can.
export function isCatalogOwner(env: Env, email: string): boolean {
  const owner = env.CATALOG_OWNER?.trim().toLowerCase()
  return !!owner && email.trim().toLowerCase() === owner
}

export interface Version {
  version: number
  saved_at: string
  note: string | null
  live: boolean
  episodes: number
}

export async function history(db: D1Database, id: string): Promise<Version[]> {
  const live = await liveVersion(db, id)
  const { results } = await db
    .prepare('SELECT version, saved_at, note, data FROM catalog_versions WHERE show = ? ORDER BY version DESC LIMIT 30')
    .bind(id)
    .all<{ version: number; saved_at: string; note: string | null; data: string }>()
  return results.map(({ data, ...v }) => ({ ...v, live: v.version === live, episodes: (JSON.parse(data) as Show).seasons.reduce((n, s) => n + s.videos.length, 0) }))
}

async function liveVersion(db: D1Database, id: string): Promise<number | null> {
  return (await db.prepare('SELECT live FROM catalog_shows WHERE id = ?').bind(id).first<{ live: number | null }>())?.live ?? null
}

export async function getVersion(db: D1Database, id: string, version?: number): Promise<Show | null> {
  const v = version ?? (await liveVersion(db, id))
  const row = v == null ? null : await db.prepare('SELECT data FROM catalog_versions WHERE show = ? AND version = ?').bind(id, v).first<{ data: string }>()
  return row ? (JSON.parse(row.data) as Show) : null
}

// Save a show as its new live version. A new show goes last; one that was
// there before keeps its place. The caller has checked everything in it.
export async function saveShow(db: D1Database, show: Show, note: string): Promise<number> {
  const { catalog: _, ...data } = show
  const [saved] = await db.batch<{ version: number }>([
    db
      .prepare('INSERT INTO catalog_versions (show, data, note, prev) VALUES (?1, ?2, ?3, (SELECT live FROM catalog_shows WHERE id = ?1)) RETURNING version')
      .bind(show.id, JSON.stringify(data), note || null),
    db
      .prepare(
        `INSERT INTO catalog_shows (id, live, position)
         VALUES (?1, (SELECT MAX(version) FROM catalog_versions WHERE show = ?1), (SELECT COALESCE(MAX(position), 0) + 1 FROM catalog_shows))
         ON CONFLICT (id) DO UPDATE SET live = excluded.live`
      )
      .bind(show.id),
  ])
  return saved.results[0].version
}

// Take back the last change to a show. Undoing a new show takes it out of
// the catalog, except the five we started with: they always stay.
export async function undo(db: D1Database, id: string): Promise<{ live: number | null } | { error: string }> {
  const row = await db
    .prepare('SELECT s.live, v.prev FROM catalog_shows s JOIN catalog_versions v ON v.version = s.live WHERE s.id = ?')
    .bind(id)
    .first<{ live: number; prev: number | null }>()
  if (!row) return { error: `"${id}" isn't in the catalog now. To bring back an old version, give its number (get_catalog_show lists them).` }
  if (row.prev == null && BUILT_IN.some((s) => s.id === id)) return { error: `"${id}" is at its first version; there's nothing to undo.` }
  // Only if nothing changed it meanwhile.
  const r = await db.prepare('UPDATE catalog_shows SET live = ? WHERE id = ? AND live = ?').bind(row.prev, id, row.live).run()
  return r.meta.changes ? { live: row.prev } : { error: 'Something else changed this show just now. Look at it again before undoing.' }
}

// Tell every family to read the catalog again. A family that misses this
// catches up the next time one of its consoles or devices connects. One call
// per family, and a request can make 1000: SIGNUP_LIMIT keeps us far below.
export async function announce(env: Env): Promise<{ told: number; missed: number }> {
  const ids = await directory(env).families()
  let told = 0
  for (let i = 0; i < ids.length; i += 20) {
    const done = await Promise.allSettled(ids.slice(i, i + 20).map((id) => familyStub(env, id).refreshCatalog()))
    told += done.filter((d) => d.status === 'fulfilled' && d.value).length
  }
  return { told, missed: ids.length - told }
}

// --- pictures ----------------------------------------------------------------

const ART_PATH = /^\/api\/art\/([0-9a-f]{64})$/

// Copy a picture into D1 and return its address here, so a show's card
// doesn't depend on another site.
export async function copyArt(db: D1Database, url: string): Promise<{ art: string } | { error: string }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
  if (!res?.ok) return { error: `Couldn't get the picture from ${url}${res ? ` (${res.status})` : ''}.` }
  const type = (res.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase()
  if (!ART_TYPES.includes(type)) return { error: `The picture must be a JPEG, PNG or WebP; ${url} is ${type || 'of no stated type'}.` }
  if (Number(res.headers.get('Content-Length')) > MAX_ART) return { error: TOO_BIG }
  const data = await res.arrayBuffer()
  if (data.byteLength > MAX_ART) return { error: TOO_BIG }
  const id = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('')
  await db.prepare('INSERT OR IGNORE INTO catalog_art (id, type, data) VALUES (?, ?, ?)').bind(id, type, data).run()
  return { art: `/api/art/${id}` }
}
const TOO_BIG = `The picture is over ${MAX_ART / 1000} KB. Cards are 2:1; 1200x600 is plenty.`

// Whether a picture address on this site leads to a picture.
export async function hasArt(env: Env, path: string): Promise<boolean> {
  const id = path.match(ART_PATH)?.[1]
  if (id) return !!(await env.DB.prepare('SELECT 1 FROM catalog_art WHERE id = ?').bind(id).first())
  const res = await env.ASSETS.fetch(new URL(path, 'https://assets.local'))
  await res.body?.cancel()
  // A missing file answers with the app's HTML.
  return res.ok && (res.headers.get('Content-Type') ?? '').startsWith('image/')
}

export async function serveArt(db: D1Database, path: string): Promise<Response> {
  const id = path.match(ART_PATH)?.[1]
  const row = id && (await db.prepare('SELECT type, data FROM catalog_art WHERE id = ?').bind(id).first<{ type: string; data: number[] }>())
  if (!row) return new Response('Not found', { status: 404 })
  return new Response(new Uint8Array(row.data), {
    headers: { 'Content-Type': row.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=31536000, immutable' },
  })
}
