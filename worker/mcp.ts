// The parent's agents (Claude, ChatGPT, Claude Code...) manage the family's
// library over MCP. A parent approves an agent by signing in; the agent then
// works in that parent's family, and stops working the moment the parent
// leaves it. The agent does the finding and judging (which shows, which
// uploads are real full episodes, what season each belongs to) with its own
// search; the server only refuses what can't work: unknown ids, videos that
// can't be played outside YouTube, ids that don't belong.
//
// One account, the CATALOG_OWNER secret, also gets the tools that change the
// shared catalog, which reaches every family. For everyone else those tools
// don't exist: they aren't listed, and calling one is an unknown tool.
import { makeMcpAuth } from '../shared/functions/mcp-auth'
import { fail, makeMcpEndpoint, type McpTool } from '../shared/functions/mcp-server'
import { directory, familyStub, signedIn, type Env } from './auth'
import { announce, copyArt, getVersion, hasArt, history, isCatalogOwner, saveShow, undo } from './catalog'
import { MAX_VIDEOS } from './family'
import { EXTRAS_ID, slug, thumb, videoId, type Library, type Season, type Show, type Video } from './library'
import { checkVideos } from './videos'

export function mcpAuth(env: Env) {
  return makeMcpAuth({
    appName: 'YouLearn',
    consent: "see and change which shows and videos your child can watch in YouLearn. It can't see anything else.",
    scope: 'library',
    loginOrigin: env.LOGIN_ISSUER || undefined,
    // The agent acts as the parent who approved it, by email: that's how
    // families know their parents.
    identify: async (token) => {
      const user = await signedIn(token, env)
      if (!user) return null
      return (await directory(env).familyOf(user.email)) ? user.email.toLowerCase() : null
    },
  })
}

interface Ctx {
  env: Env
  email: string
}

const GUIDE = `YouLearn shows a child only the YouTube videos their parents chose, in our own player: no recommendations, no comments, no next-video pull. You are working for one of her parents. Everything you save appears on that child's devices within seconds.

Children
- Each child in the family has their own library. list_children names them; the other tools take the child's name (optional when there is only one). To give a show to two children, save it for each.

What the child sees
- The home page: one card per show, in library order, then "More videos" (single videos that belong to no show).
- A show: season tabs, then the episodes of that season in order. When an episode ends, the next one in the same show is offered; nothing else is.

The catalog
- list_catalog shows the shows we already built and checked by hand (only real full episodes, from official channels, in season order). Prefer add_catalog_show over building a show the catalog already has.

Building a show (save_show)
- You need every episode's YouTube video id. Web search rarely gives them and YouTube's pages need JavaScript, so building a show takes an agent that can run code: list the official channel's uploads (yt-dlp --flat-playlist --print "%(id)s %(duration)s %(title)s" <channel or playlist URL>, or the channel page's ytInitialData) and match them to the episode list. If you can't run code, say so to the parent: you can still add catalog shows and single videos they give you links to.
- Only real full episodes from the show's official channel(s) or its broadcaster (PBS KIDS, the studio, the distributor). No compilations, marathons, "best of", shorts, clips, songs, trailers or re-uploads by other channels. If the parent asks for something else, do what they ask.
- One video per episode. Channels upload the same episode several times; keep one.
- Seasons in order, episodes in broadcast order. The show's Wikipedia "List of ... episodes" page is the best source for both.
- Episode titles: the episode's own name ("The Gecko Effect"), without the show's name, "Full Episode", season numbers or emoji. Shows whose episodes are two stories may keep both names ("Big Cats / Little Cats").
- Give durations in seconds if you know them; otherwise leave them out.
- art_video picks the show's card picture from one of its videos' thumbnails. Choose one that shows the main characters.
- Every video is checked before saving: it must exist and be playable outside YouTube. If some fail, nothing is saved and you get the list; drop or replace them and call again. Checking is cached, so calling again is cheap.
- save_show replaces the whole show when the id exists (including a catalog show, which becomes the family's own copy). To change one episode, get_show, edit, save_show.

Single videos
- add_videos puts videos on "More videos". Use it for one-offs the parent asks for: a documentary, a science video, a song.

Be honest with the parent about what you couldn't find. Many shows have only clips or compilations on YouTube; say so rather than filling seasons with them.`

function show(s: Show) {
  return {
    id: s.id,
    title: s.title,
    from_catalog: !!s.catalog,
    art: s.art,
    seasons: s.seasons.map((x) => ({ title: x.title, videos: x.videos })),
  }
}

function summary(lib: Library) {
  return {
    shows: lib.shows.map((s) => ({
      id: s.id,
      title: s.title,
      from_catalog: !!s.catalog,
      seasons: s.seasons.map((x) => `${x.title}: ${x.videos.length}`),
      episodes: s.seasons.reduce((n, x) => n + x.videos.length, 0),
    })),
    more_videos: lib.extras,
  }
}

async function family(ctx: Ctx) {
  const f = await directory(ctx.env).familyOf(ctx.email)
  if (!f) throw new Error('This parent is no longer in a family.')
  return familyStub(ctx.env, f.id)
}

// The child a tool works on: by name or id, and optional when the family has
// only one. Throws a refusal the agent can act on.
async function scope(ctx: Ctx, which: unknown) {
  const stub = await family(ctx)
  const kids = await stub.children()
  const w = String(which ?? '').trim().toLowerCase()
  const child = w ? kids.find((k) => k.id.toLowerCase() === w || k.name.toLowerCase() === w) : kids.length === 1 ? kids[0] : null
  if (!child) {
    if (!kids.length) throw new Refusal('This family has no children yet. A parent adds one in the YouLearn console.')
    throw new Refusal(`Say which child: ${kids.map((k) => `"${k.name}"`).join(', ')}. Each has their own library.`)
  }
  const library = (await stub.getLibrary(child.id))!
  return { stub, child, library }
}

class Refusal extends Error {}

// Every tool but guide and list_children names a child.
const childArg = { child: { type: 'string', description: "The child's name (or id). Optional when the family has one child." } }
function withChild(t: McpTool<Ctx>): McpTool<Ctx> {
  const schema = t.inputSchema as { properties?: Record<string, unknown> }
  return {
    ...t,
    inputSchema: { ...schema, properties: { ...childArg, ...(schema.properties ?? {}) } },
    run: async (args, ctx) => {
      try {
        return await t.run(args, ctx)
      } catch (e) {
        if (e instanceof Refusal) return fail(e.message)
        throw e
      }
    },
  }
}

type VideoIn = string | { id?: string; url?: string; title?: string; duration?: number }

// Ids or links in, checked videos out, or every problem at once.
async function checked(stub: ReturnType<typeof familyStub>, inputs: VideoIn[]) {
  const wanted: { id: string; title?: string; duration?: number }[] = []
  const problems: string[] = []
  for (const v of inputs) {
    const raw = typeof v === 'string' ? v : (v.id ?? v.url ?? '')
    const id = videoId(String(raw))
    if (!id) problems.push(`"${raw}": not a YouTube video id or link`)
    else wanted.push({ id, title: typeof v === 'object' ? v.title : undefined, duration: typeof v === 'object' ? v.duration : undefined })
  }
  const results = await checkVideos(stub, wanted.map((w) => w.id))
  const videos: Video[] = []
  for (const w of wanted) {
    const r = results[w.id]
    if (!r?.ok) problems.push(`${w.id}: ${r?.reason ?? 'not checked'}`)
    else videos.push({ id: w.id, title: String(w.title || r.title).slice(0, 200), duration: Math.max(0, Math.round(Number(w.duration) || 0)) })
  }
  return { videos, problems }
}

type SeasonIn = { id?: string; title?: string; videos?: VideoIn[] }

// A show's seasons as an agent gives them, with every video checked, or what
// to fix. Seasons keep the ids they come with: devices remember which season
// a child was last in by its id.
async function buildSeasons(
  stub: ReturnType<typeof familyStub>,
  input: unknown,
  seasonId = (n: number) => `s${n}`
): Promise<{ seasons: Season[]; ids: Set<string> } | { problems: unknown }> {
  const seasonsIn = Array.isArray(input) ? (input as SeasonIn[]) : []
  if (!seasonsIn.length || seasonsIn.some((s) => !Array.isArray(s?.videos) || !s.videos.length)) return { problems: 'Give at least one season, each with at least one video.' }
  const all = await checked(stub, seasonsIn.flatMap((s) => s.videos!))
  if (all.problems.length) return { problems: { saved: false, fix_these: all.problems } }
  const byId = new Map(all.videos.map((v) => [v.id, v]))
  const ids = new Set<string>()
  const dupes: string[] = []
  const seasons = seasonsIn.map((s, i) => ({
    id: s.id ? String(s.id).slice(0, 60) : seasonId(i + 1),
    title: String(s.title || `Season ${i + 1}`).slice(0, 60),
    videos: s.videos!.flatMap((v) => {
      const vid = videoId(String(typeof v === 'string' ? v : (v.id ?? v.url ?? '')))!
      if (ids.has(vid)) return dupes.push(vid), []
      ids.add(vid)
      return [byId.get(vid)!]
    }),
  }))
  if (dupes.length) return { problems: { saved: false, fix_these: dupes.map((d) => `${d}: appears more than once`) } }
  if (new Set(seasons.map((s) => s.id)).size < seasons.length) return { problems: 'Two seasons have the same id.' }
  return { seasons, ids }
}

const videoItem = {
  oneOf: [
    { type: 'string', description: 'A video id (11 characters) or YouTube link' },
    {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Video id or link' },
        title: { type: 'string', description: "The episode's own name. Defaults to the YouTube title." },
        duration: { type: 'number', description: 'Length in seconds, if known' },
      },
      required: ['id'],
    },
  ],
}

const tools: McpTool<Ctx>[] = [
  {
    name: 'guide',
    description: 'How YouLearn works and the rules for choosing videos. Read this first.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => GUIDE,
  },
  {
    name: 'list_children',
    description: 'The children in this family. Each has their own library; the other tools take the child\'s name.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_, ctx) => (await (await family(ctx)).children()).map((k) => k.name),
  },
  {
    name: 'list_library',
    description: 'The shows the child can watch, in home-page order, with season and episode counts, plus "More videos".',
    inputSchema: { type: 'object', properties: {} },
    run: async (args, ctx) => {
      const { child, library } = await scope(ctx, args.child)
      return { child: child.name, ...summary(library) }
    },
  },
  {
    name: 'get_show',
    description: "One show in the library with every season and episode (ids, titles, durations). Use 'extras' for More videos.",
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async ({ id, child }, ctx) => {
      const { library: lib } = await scope(ctx, child)
      if (id === EXTRAS_ID) return { id: EXTRAS_ID, title: 'More videos', videos: lib.extras }
      const s = lib.shows.find((x) => x.id === id)
      return s ? show(s) : fail(`No show "${id}" in the library. list_library shows the ids.`)
    },
  },
  {
    name: 'list_catalog',
    description: 'Shows already built and checked by hand (only full episodes, in season order), and whether each is in the library.',
    inputSchema: { type: 'object', properties: {} },
    run: async (args, ctx) => {
      const { stub, library: lib } = await scope(ctx, args.child)
      return (await stub.catalog()).map((s) => ({
        id: s.id,
        title: s.title,
        seasons: s.seasons.map((x) => `${x.title}: ${x.videos.length}`),
        in_library: lib.shows.some((x) => x.id === s.id),
      }))
    },
  },
  {
    name: 'add_catalog_show',
    description: 'Add a catalog show to the library, at the end of the home page.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async ({ id, child }, ctx) => {
      const k = await scope(ctx, child)
      const r = await k.stub.addCatalogShow(k.child.id, String(id))
      return 'error' in r ? fail(r.error) : summary(r.library)
    },
  },
  {
    name: 'save_show',
    description:
      'Create a show, or replace a whole show with the same id. Every video is checked first; if any fail, nothing is saved and you get the list. Read the guide for what belongs in a show.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing show id to replace; leave out to create (made from the title)' },
        title: { type: 'string' },
        art_video: { type: 'string', description: "Video id whose thumbnail is the show's card picture. Defaults to the first episode." },
        seasons: {
          type: 'array',
          items: {
            type: 'object',
            properties: { title: { type: 'string', description: 'e.g. "Season 1"' }, videos: { type: 'array', items: videoItem } },
            required: ['title', 'videos'],
          },
        },
      },
      required: ['title', 'seasons'],
    },
    run: async (args, ctx) => {
      const title = String(args.title ?? '').trim().slice(0, 80)
      if (!title) return fail('Give the show a title.')
      const { stub, child, library: lib } = await scope(ctx, args.child)
      const built = await buildSeasons(stub, args.seasons)
      if ('problems' in built) return fail(built.problems)
      const { seasons, ids: seen } = built
      const id = args.id ? String(args.id) : uniqueId(slug(title), lib, await stub.catalog())

      const art = args.art_video ? videoId(String(args.art_video)) : null
      if (args.art_video && (!art || !seen.has(art))) return fail('art_video must be one of the show\'s own videos.')
      const r = await stub.saveShow(child.id, { id, title, art: thumb(art ?? seasons[0].videos[0].id, 'hq'), seasons })
      return 'error' in r ? fail(r.error) : { saved: true, show: id, episodes: seen.size, library: summary(r.library).shows.map((s) => s.title) }
    },
  },
  {
    name: 'remove_show',
    description: 'Take a show out of the library. Catalog shows can be added back any time.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async ({ id, child }, ctx) => {
      const k = await scope(ctx, child)
      const r = await k.stub.removeShow(k.child.id, String(id))
      return 'error' in r ? fail(r.error) : summary(r.library)
    },
  },
  {
    name: 'order_shows',
    description: 'Set the order of shows on the home page. Shows you leave out keep their place after the ones you list.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] },
    run: async ({ ids, child }, ctx) => {
      const k = await scope(ctx, child)
      const r = await k.stub.orderShows(k.child.id, (Array.isArray(ids) ? ids : []).map(String))
      return 'error' in r ? fail(r.error) : summary(r.library)
    },
  },
  {
    name: 'add_videos',
    description: 'Add single videos to "More videos" (for one-offs that belong to no show). Each is checked first; nothing is added if any fail.',
    inputSchema: { type: 'object', properties: { videos: { type: 'array', items: videoItem } }, required: ['videos'] },
    run: async ({ videos, child }, ctx) => {
      const { stub, child: kid } = await scope(ctx, child)
      const r = await checked(stub, Array.isArray(videos) ? (videos as VideoIn[]) : [])
      if (r.problems.length) return fail({ added: false, fix_these: r.problems })
      if (!r.videos.length) return fail('Give at least one video.')
      const e = await stub.addExtras(kid.id, r.videos)
      return 'error' in e ? fail(e.error) : { added: r.videos.map((v) => v.title), more_videos: e.library.extras.length }
    },
  },
  {
    name: 'remove_videos',
    description: 'Take videos off "More videos". To change a show, use get_show and save_show.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] },
    run: async ({ ids, child }, ctx) => {
      const list = (Array.isArray(ids) ? ids : []).map((x) => videoId(String(x)) ?? String(x))
      const k = await scope(ctx, child)
      const r = await k.stub.removeExtras(k.child.id, list)
      return 'error' in r ? fail(r.error) : { more_videos: r.library.extras }
    },
  },
]

function uniqueId(base: string, lib: Library, catalog: Show[]) {
  const taken = new Set([...lib.shows.map((s) => s.id), ...catalog.map((s) => s.id), EXTRAS_ID])
  let id = base
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
  return id
}

// --- the shared catalog, for its owner ----------------------------------------

// The picture for a card: a copy of any image on the web, a video's
// thumbnail, or one we already have. Nothing given keeps the show's picture.
async function pickArt(env: Env, given: unknown, current: Show | null, ids: Set<string>): Promise<{ art: string } | { error: string }> {
  const a = String(given ?? '').trim()
  if (!a) return { art: current?.art ?? thumb([...ids][0], 'hq') }
  if (a === current?.art || a.startsWith('https://i.ytimg.com/vi/')) return { art: a }
  if (a.startsWith('/')) return (await hasArt(env, a)) ? { art: a } : { error: `There's no picture at ${a} on YouLearn. Give art as an https link to the image and it will be copied here.` }
  const video = videoId(a)
  if (video) return ids.has(video) ? { art: thumb(video, 'hq') } : { error: "An art video must be one of the show's own videos." }
  if (!a.startsWith('https://')) return { error: 'art is an https link to an image, or the id of one of the show\'s videos.' }
  return copyArt(env.DB, a)
}

const catalogTools: McpTool<Ctx>[] = [
  {
    name: 'get_catalog_show',
    description: 'A show in the shared catalog, complete, in the shape save_catalog_show takes, and its saved versions, newest first. Give a version to see that one.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, version: { type: 'number' } }, required: ['id'] },
    run: async ({ id, version }, { env }) => {
      const versions = await history(env.DB, String(id))
      if (!versions.length) return fail(`"${id}" has never been in the catalog. list_catalog shows the ids.`)
      const s = await getVersion(env.DB, String(id), version == null ? undefined : Number(version))
      if (!s && version != null) return fail(`"${id}" has no version ${version}.`)
      return { show: s, versions }
    },
  },
  {
    name: 'save_catalog_show',
    description:
      "Add a show to the shared catalog, or replace the whole show with the same id. It reaches EVERY family within seconds: children whose shows were never changed see it at once, and other parents can add it. To change a show, start from get_catalog_show. Every video is checked first; if any fail, nothing is saved. undo_catalog_show takes it back. The guide's rules for shows apply.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Lowercase letters, digits and dashes, e.g. "wildkratts"' },
        title: { type: 'string' },
        channel: { type: 'string', description: 'The official channel, e.g. "@WildKratts"' },
        art: {
          type: 'string',
          description: "The card picture, 2:1, ideally 1200x600: an https link to an image (copied to YouLearn), or the id of one of the show's videos for its thumbnail. Left out, the show keeps its picture; a new one gets its first video's.",
        },
        seasons: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Keep the ids an existing show has. Made up if left out.' },
              title: { type: 'string' },
              videos: { type: 'array', items: videoItem },
            },
            required: ['title', 'videos'],
          },
        },
        note: { type: 'string', description: 'What changed, for the version list' },
      },
      required: ['id', 'title', 'seasons'],
    },
    run: async (args, ctx) => {
      const { env } = ctx
      const id = String(args.id ?? '')
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) || id === EXTRAS_ID) return fail('id must be lowercase letters, digits and dashes, up to 40, and not "extras".')
      const title = String(args.title ?? '').trim().slice(0, 80)
      if (!title) return fail('Give the show a title.')
      const built = await buildSeasons(await family(ctx), args.seasons, (n) => `${id}-s${n}`)
      if ('problems' in built) return fail(built.problems)
      if (built.ids.size > MAX_VIDEOS) return fail(`A show holds at most ${MAX_VIDEOS} videos.`)
      const art = await pickArt(env, args.art, await getVersion(env.DB, id), built.ids)
      if ('error' in art) return fail(art.error)
      const channel = String(args.channel ?? '').trim().slice(0, 80)
      const version = await saveShow(env.DB, { id, title, ...(channel && { channel }), art: art.art, seasons: built.seasons }, String(args.note ?? '').slice(0, 200))
      return { saved: true, show: id, version, episodes: built.ids.size, art: art.art, families: await announce(env) }
    },
  },
  {
    name: 'undo_catalog_show',
    description:
      'Take back the last change to a catalog show, for every family. Undoing a show that was just added takes it out of the catalog. Give a version (from get_catalog_show) to bring that one back instead.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, version: { type: 'number' } }, required: ['id'] },
    run: async ({ id, version }, { env }) => {
      const show = String(id)
      if (version != null) {
        const old = await getVersion(env.DB, show, Number(version))
        if (!old) return fail(`"${show}" has no version ${version}. get_catalog_show lists them.`)
        const v = await saveShow(env.DB, old, `version ${version} again`)
        return { show, live_version: v, same_as: Number(version), families: await announce(env) }
      }
      const r = await undo(env.DB, show)
      if ('error' in r) return fail(r.error)
      return { show, live_version: r.live ?? 'none: it is out of the catalog', families: await announce(env) }
    },
  },
]

export function mcpEndpoint(env: Env) {
  const auth = mcpAuth(env)
  const familyTools = tools.map((t) => (t.name === 'guide' || t.name === 'list_children' ? t : withChild(t)))
  return async (request: Request, db: D1Database) => {
    const email = request.method === 'POST' ? await auth.bearerSub(request, db) : null
    return endpoint(auth, env, email && isCatalogOwner(env, email) ? [...familyTools, ...catalogTools] : familyTools)(request, db)
  }
}

function endpoint(auth: ReturnType<typeof mcpAuth>, env: Env, tools: McpTool<Ctx>[]) {
  return makeMcpEndpoint<Ctx>({
    auth,
    name: 'youlearn',
    instructions:
      "YouLearn: the shows and videos a parent's child can watch, without the rest of YouTube. Call guide first: it has the rules (full episodes from official channels, one per episode, seasons in order). Changes reach the child's devices at once.",
    tools,
    context: (email) => ({ env, email }),
  })
}
