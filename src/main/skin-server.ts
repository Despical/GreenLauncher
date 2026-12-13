import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { skinAgentJar } from './skin-agent-jar'

const injectorVersion = '1.2.8'
const injectorSha256 = '9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10'
const injectorUrls = [
  'https://authlib-injector.yushi.moe/artifact/56/authlib-injector-1.2.8.jar',
  'https://github.com/yushijinhun/authlib-injector/releases/download/v1.2.8/authlib-injector-1.2.8.jar'
]

export interface ServedProfile { id: string; name: string; skin?: { bytes: Buffer; slim: boolean }; cape?: Buffer }
// Looks up other Green Launcher players' shared appearance (see shared-skins.ts).
export interface RemoteProfiles { lookupName(name: string): Promise<ServedProfile | null>; lookupId(id: string): Promise<ServedProfile | null> }

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

// A minimal Yggdrasil-compatible session server that serves the appearance of the launcher's own
// offline players and, through the shared skin service, of other Green Launcher players. It listens
// on the loopback interface exclusively, so the game only ever loads textures from 127.0.0.1.
export class SkinServer {
  constructor(private readonly remote: RemoteProfiles | null = null) {}

  private server: Server | null = null
  private starting: Promise<string> | null = null
  private readonly profiles = new Map<string, ServedProfile>()
  private readonly textures = new Map<string, Buffer>()

  set(profile: ServedProfile): void { this.profiles.set(profile.id.toLowerCase(), profile) }

  start(): Promise<string> {
    this.starting ??= new Promise<string>((resolve, reject) => {
      const server = createServer((request, response) => this.handle(request, response))
      server.once('error', error => { this.starting = null; reject(error) })
      server.listen(0, '127.0.0.1', () => {
        server.unref()
        this.server = server
        resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
      })
    })
    return this.starting
  }

  close(): void { this.server?.close(); this.server = null; this.starting = null }

  private texture(bytes: Buffer, root: string): string {
    const hash = sha256(bytes)
    this.textures.set(hash, bytes)
    return `${root}/textures/${hash}`
  }

  // The base64 "textures" property value of a served profile, or null when it has no skin or cape.
  texturesValue(profile: ServedProfile, root: string, profileId = profile.id): string | null {
    if (!profile.skin && !profile.cape) return null
    const textures: Record<string, unknown> = {}
    if (profile.skin) textures.SKIN = { url: this.texture(profile.skin.bytes, root), ...(profile.skin.slim && { metadata: { model: 'slim' } }) }
    if (profile.cape) textures.CAPE = { url: this.texture(profile.cape, root) }
    return Buffer.from(JSON.stringify({ timestamp: Date.now(), profileId: profileId.replace(/-/g, '').toLowerCase(), profileName: profile.name, textures })).toString('base64')
  }

  private profileJson(profile: ServedProfile, root: string, withTextures: boolean) {
    const base = { id: profile.id.toLowerCase(), name: profile.name }
    const value = withTextures ? this.texturesValue(profile, root) : null
    return value ? { ...base, properties: [{ name: 'textures', value }] } : base
  }

  private async body(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of request) {
      total += (chunk as Buffer).length
      if (total > 64 * 1024) throw new Error('Request too large')
      chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    void (async () => {
      const root = `http://${request.headers.host ?? '127.0.0.1'}`
      const url = new URL(request.url ?? '/', root)
      const json = (status: number, value?: unknown) => {
        if (value === undefined) { response.writeHead(status); response.end(); return }
        response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify(value))
      }
      try {
        const path = url.pathname
        const profile = /^\/sessionserver\/session\/minecraft\/profile\/([0-9a-fA-F-]{32,36})$/.exec(path)
        const lookup = /^\/api\/users\/profiles\/minecraft\/([A-Za-z0-9_]{1,16})$/.exec(path)
        const texture = /^\/textures\/([0-9a-f]{64})$/.exec(path)
        const shared = /^\/greenlauncher\/textures\/([A-Za-z0-9_]{1,16})\/([0-9a-fA-F-]{32,36})$/.exec(path)
        if (path === '/') json(200, { meta: { serverName: 'Green Launcher', implementationName: 'green-launcher', implementationVersion: '1' }, skinDomains: ['127.0.0.1'] })
        else if (profile) {
          const id = profile[1].replace(/-/g, '').toLowerCase()
          const found = this.profiles.get(id) ?? await this.remote?.lookupId(id)
          if (found) json(200, this.profileJson(found, root, true)); else json(204)
        } else if (shared) {
          // The skin agent asks for players whose profile came without textures (offline-mode servers).
          const id = shared[2].replace(/-/g, '').toLowerCase()
          const found = this.profiles.get(id) ?? await this.remote?.lookupName(shared[1])
          const value = found ? this.texturesValue(found, root, id) : null
          if (value) { response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end(value) } else json(204)
        } else if (lookup) {
          const found = [...this.profiles.values()].find(item => item.name.toLowerCase() === lookup[1].toLowerCase())
          if (found) json(200, this.profileJson(found, root, false)); else json(204)
        } else if (path === '/api/profiles/minecraft' && request.method === 'POST') {
          const names = JSON.parse(await this.body(request)) as unknown
          const wanted = new Set((Array.isArray(names) ? names : []).filter((item): item is string => typeof item === 'string').map(item => item.toLowerCase()))
          json(200, [...this.profiles.values()].filter(item => wanted.has(item.name.toLowerCase())).map(item => this.profileJson(item, root, false)))
        } else if (path === '/sessionserver/session/minecraft/join') { await this.body(request); json(204) }
        else if (texture && this.textures.has(texture[1])) {
          response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' })
          response.end(this.textures.get(texture[1]))
        } else json(404, { error: 'NotFound' })
      } catch { json(400, { error: 'BadRequest' }) }
    })()
  }
}

// Downloads the pinned authlib-injector agent once and verifies its checksum on every use.
export class InjectorAgent {
  private pending: Promise<string | null> | null = null

  constructor(private readonly directory: string) {}

  ensure(): Promise<string | null> {
    this.pending ??= this.load().then(path => { if (!path) this.pending = null; return path }, () => { this.pending = null; return null })
    return this.pending
  }

  private async load(): Promise<string | null> {
    const file = join(this.directory, `authlib-injector-${injectorVersion}.jar`)
    try { if (existsSync(file) && sha256(await readFile(file)) === injectorSha256) return file } catch { /* Download again. */ }
    await mkdir(this.directory, { recursive: true })
    for (const url of injectorUrls) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(30000) })
        if (!response.ok) continue
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.length > 2_000_000 || sha256(bytes) !== injectorSha256) continue
        await writeFile(`${file}.tmp`, bytes)
        await rm(file, { force: true })
        await rename(`${file}.tmp`, file)
        return file
      } catch { /* Try the next mirror. */ }
    }
    return null
  }
}

// Writes the launcher's own skin agent (src/agent) next to authlib-injector. Offline-mode servers send
// profiles without textures and newer clients then fall back to a default skin; the agent supplies the
// local player's textures in that case. The file name carries its checksum, so it is rewritten on change.
export async function ensureSkinAgent(directory: string): Promise<string> {
  const bytes = Buffer.from(skinAgentJar, 'base64')
  const file = join(directory, `green-skin-agent-${sha256(bytes).slice(0, 16)}.jar`)
  try { if (existsSync(file) && sha256(await readFile(file)) === sha256(bytes)) return file } catch { /* Write again. */ }
  await mkdir(directory, { recursive: true })
  await writeFile(`${file}.tmp`, bytes)
  await rm(file, { force: true })
  await rename(`${file}.tmp`, file)
  return file
}
