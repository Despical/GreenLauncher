// Green Launcher shared skin service. Offline accounts publish their chosen skin and cape here so that
// other Green Launcher players can see them on offline-mode servers. Plain Node.js, no dependencies.
//
// GET    /skins/v1/profiles/name/<name>   public profile by player name
// GET    /skins/v1/profiles/id/<uuid>     public profile by offline UUID
// GET    /skins/v1/textures/<sha256>      PNG texture
// PUT    /skins/v1/profiles/<name>        publish (Authorization: Bearer <token>); the first token claims the name
// DELETE /skins/v1/profiles/<name>        stop sharing (same token)
// GET    /skins/health
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const port = Number(process.env.PORT ?? 8095)
const dataDir = process.env.DATA_DIR ?? '/data'
const profileDir = join(dataDir, 'profiles')
const textureDir = join(dataDir, 'textures')
const maxBody = 256 * 1024
const prefix = '/skins'
mkdirSync(profileDir, { recursive: true })
mkdirSync(textureDir, { recursive: true })

const sha256 = value => createHash('sha256').update(value).digest('hex')
const validName = name => /^[A-Za-z0-9_]{3,16}$/.test(name)

// Offline-mode UUID: md5("OfflinePlayer:" + name) as a version 3 UUID, the same value servers use.
function offlineId(name) {
  const hash = createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest()
  hash[6] = (hash[6] & 0x0f) | 0x30
  hash[8] = (hash[8] & 0x3f) | 0x80
  return hash.toString('hex')
}

// Parses a PNG and rebuilds it from its essential chunks only, dropping metadata and trailing data.
// Returns { bytes, width, height } or null for anything that is not a well-formed PNG.
function cleanPng(input) {
  if (input.length < 45 || input.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null
  const keep = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'])
  const parts = [input.subarray(0, 8)]
  let offset = 8, width = 0, height = 0, ended = false, first = true
  while (offset + 12 <= input.length) {
    const length = input.readUInt32BE(offset)
    const type = input.subarray(offset + 4, offset + 8).toString('latin1')
    const end = offset + 12 + length
    if (!/^[A-Za-z]{4}$/.test(type) || end > input.length) return null
    if (first && (type !== 'IHDR' || length !== 13)) return null
    if (type === 'IHDR') { width = input.readUInt32BE(offset + 8); height = input.readUInt32BE(offset + 12) }
    if (keep.has(type)) parts.push(input.subarray(offset, end))
    else if ((input[offset + 4] & 0x20) === 0) return null // An unknown critical chunk.
    first = false
    offset = end
    if (type === 'IEND') { ended = true; break }
  }
  if (!ended || !width || !height) return null
  return { bytes: Buffer.concat(parts), width, height }
}

const skinSize = (w, h) => w === 64 && (h === 64 || h === 32)
const capeSize = (w, h) => w <= 512 && h <= 512 && ((w % 64 === 0 && w === h * 2) || (w % 22 === 0 && h % 17 === 0 && w / 22 === h / 17))

// In-memory index of every profile, loaded from disk at start.
const profiles = new Map() // lower-case name -> record
const byId = new Map() // uuid -> lower-case name
for (const file of readdirSync(profileDir)) {
  if (!file.endsWith('.json')) continue
  try {
    const record = JSON.parse(readFileSync(join(profileDir, file), 'utf8'))
    if (validName(record.name)) { profiles.set(record.name.toLowerCase(), record); byId.set(record.id, record.name.toLowerCase()) }
  } catch { /* Skip a damaged record. */ }
}

function atomicWrite(file, bytes) {
  writeFileSync(`${file}.tmp`, bytes)
  renameSync(`${file}.tmp`, file)
}

function saveRecord(record) {
  atomicWrite(join(profileDir, `${record.name.toLowerCase()}.json`), JSON.stringify(record))
}

function storeTexture(png) {
  const hash = sha256(png)
  const file = join(textureDir, `${hash}.png`)
  if (!existsSync(file)) atomicWrite(file, png)
  return hash
}

function dropUnusedTextures(hashes) {
  for (const hash of hashes) {
    if (!hash) continue
    const used = [...profiles.values()].some(record => record.skin?.hash === hash || record.cape?.hash === hash)
    if (!used) rmSync(join(textureDir, `${hash}.png`), { force: true })
  }
}

const publicProfile = record => ({ id: record.id, name: record.name, skin: record.skin ?? null, cape: record.cape ?? null, updatedAt: record.updatedAt })

// Fixed-window rate limits per client address.
const windows = new Map()
function limited(key, limit, windowMs) {
  const now = Date.now()
  const entry = windows.get(key)
  if (!entry || entry.reset <= now) { windows.set(key, { count: 1, reset: now + windowMs }); return false }
  entry.count++
  return entry.count > limit
}
setInterval(() => { const now = Date.now(); for (const [key, entry] of windows) if (entry.reset <= now) windows.delete(key) }, 60_000).unref()

async function readBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > maxBody) throw Object.assign(new Error('Too large'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function tokenMatches(record, token) {
  const expected = Buffer.from(record.tokenHash, 'hex')
  const actual = Buffer.from(sha256(token), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function decodeImage(value, accepts) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || value.length > maxBody) throw Object.assign(new Error('Invalid image'), { status: 400 })
  const png = cleanPng(Buffer.from(value, 'base64'))
  if (!png || !accepts(png.width, png.height)) throw Object.assign(new Error('Invalid image'), { status: 400 })
  return png.bytes
}

async function handle(request, response) {
  const send = (status, value, headers = {}) => {
    const body = value === undefined ? '' : JSON.stringify(value)
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers })
    response.end(body)
  }
  const address = String(request.headers['x-real-ip'] ?? request.socket.remoteAddress ?? '')
  const url = new URL(request.url ?? '/', 'http://localhost')
  const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname
  const method = request.method ?? 'GET'

  if (path === '/health') return send(200, { ok: true, profiles: profiles.size })

  const texture = /^\/v1\/textures\/([0-9a-f]{64})$/.exec(path)
  if (texture && (method === 'GET' || method === 'HEAD')) {
    if (limited(`get:${address}`, 600, 60_000)) return send(429, { error: 'TooManyRequests' })
    const file = join(textureDir, `${texture[1]}.png`)
    if (!existsSync(file)) return send(404, { error: 'NotFound' })
    const bytes = readFileSync(file)
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" })
    return response.end(method === 'HEAD' ? undefined : bytes)
  }

  const byName = /^\/v1\/profiles\/name\/([A-Za-z0-9_]{1,16})$/.exec(path)
  const byUuid = /^\/v1\/profiles\/id\/([0-9a-fA-F-]{32,36})$/.exec(path)
  if ((byName || byUuid) && method === 'GET') {
    if (limited(`get:${address}`, 600, 60_000)) return send(429, { error: 'TooManyRequests' })
    const key = byName ? byName[1].toLowerCase() : byId.get(byUuid[1].replace(/-/g, '').toLowerCase())
    const record = key && profiles.get(key)
    // A UUID lookup must match the exact name the UUID was made from.
    if (!record || (byName && record.name !== byName[1])) return send(404, { error: 'NotFound' }, { 'Cache-Control': 'public, max-age=60' })
    return send(200, publicProfile(record), { 'Cache-Control': 'public, max-age=60' })
  }

  const own = /^\/v1\/profiles\/([A-Za-z0-9_]{3,16})$/.exec(path)
  if (own && (method === 'PUT' || method === 'DELETE')) {
    if (limited(`write:${address}`, 30, 10 * 60_000)) return send(429, { error: 'TooManyRequests' })
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(String(request.headers.authorization ?? ''))?.[1]
    if (!token) return send(401, { error: 'Unauthorized' })
    const name = own[1]
    const key = name.toLowerCase()
    const existing = profiles.get(key)
    if (existing && !tokenMatches(existing, token)) return send(403, { error: 'NameTaken' })

    if (method === 'DELETE') {
      if (!existing) return send(204)
      profiles.delete(key)
      byId.delete(existing.id)
      rmSync(join(profileDir, `${key}.json`), { force: true })
      dropUnusedTextures([existing.skin?.hash, existing.cape?.hash])
      return send(204)
    }

    if (!existing && limited(`claim:${address}`, 10, 24 * 60 * 60_000)) return send(429, { error: 'TooManyRequests' })
    let input
    try { input = JSON.parse(await readBody(request)) } catch (error) { return send(error.status ?? 400, { error: 'BadRequest' }) }
    if (!input || typeof input !== 'object') return send(400, { error: 'BadRequest' })
    let skin, cape
    try {
      skin = decodeImage(input.skin, skinSize)
      cape = decodeImage(input.cape, capeSize)
    } catch (error) { return send(error.status ?? 400, { error: 'InvalidImage' }) }

    const record = {
      id: offlineId(name),
      name,
      tokenHash: existing?.tokenHash ?? sha256(token),
      skin: skin ? { hash: storeTexture(skin), slim: input.slim === true } : null,
      cape: cape ? { hash: storeTexture(cape) } : null,
      updatedAt: new Date().toISOString()
    }
    if (existing && existing.name !== name) {
      byId.delete(existing.id)
    }
    profiles.set(key, record)
    byId.set(record.id, key)
    saveRecord(record)
    if (existing) dropUnusedTextures([existing.skin?.hash, existing.cape?.hash])
    return send(200, publicProfile(record))
  }

  return send(404, { error: 'NotFound' })
}

const server = createServer((request, response) => {
  handle(request, response).catch(() => { if (!response.headersSent) { response.writeHead(500); response.end() } })
})
server.requestTimeout = 15_000
server.headersTimeout = 10_000
server.listen(port, () => console.log(`Skin service on :${port}, ${profiles.size} profiles`))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)))
