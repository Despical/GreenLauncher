import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ServedProfile } from './skin-server'

// The shared skin service on launcher.despical.dev (services/skin-service). Offline accounts publish their
// chosen skin and cape there so other Green Launcher players see them on offline-mode servers.
const serviceUrl = (process.env.GREEN_LAUNCHER_SKIN_SERVICE ?? 'https://launcher.despical.dev/skins/v1').replace(/\/+$/, '')
const foundTtl = 10 * 60_000
const missingTtl = 2 * 60_000
const maxTexture = 256 * 1024

type RemoteProfile = { id: string; name: string; skin: { hash: string; slim: boolean } | null; cape: { hash: string } | null }
export type PublishResult = 'published' | 'unchanged' | 'removed' | 'taken' | 'failed'

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const validName = (name: string) => /^[A-Za-z0-9_]{1,16}$/.test(name)
const png = (bytes: Buffer) => bytes.length > 8 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'

export class SharedSkins {
  private readonly file: string
  private tokens: Record<string, string> | null = null
  private readonly published = new Map<string, string>()
  private readonly profiles = new Map<string, { at: number; value: Promise<ServedProfile | null> }>()
  private readonly textures = new Map<string, Promise<Buffer | null>>()

  constructor(private readonly directory: string, private readonly fetcher: typeof fetch = fetch) {
    this.file = join(directory, 'tokens.json')
  }

  // A random secret per offline account id; the first one to publish a name owns it on the service.
  private loadTokens(): Record<string, string> {
    if (!this.tokens) {
      try { this.tokens = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string> } catch { this.tokens = {} }
      if (!this.tokens || typeof this.tokens !== 'object' || Array.isArray(this.tokens)) this.tokens = {}
    }
    return this.tokens
  }

  private hasToken(accountId: string): boolean { return typeof this.loadTokens()[accountId] === 'string' }

  private token(accountId: string): string {
    const tokens = this.loadTokens()
    const key = accountId.toLowerCase()
    const existing = tokens[key]
    if (typeof existing === 'string' && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing
    const created = randomBytes(32).toString('base64url')
    tokens[key] = created
    mkdirSync(this.directory, { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(tokens), 'utf8')
    renameSync(`${this.file}.tmp`, this.file)
    return created
  }

  // Publishes the account's skin and cape, or removes them when sharing is off or nothing is chosen.
  async publish(profile: ServedProfile, share: boolean): Promise<PublishResult> {
    if (!validName(profile.name) || profile.name.length < 3) return 'failed'
    const empty = !share || (!profile.skin && !profile.cape)
    const signature = empty ? 'none' : sha256(JSON.stringify([profile.name, profile.skin && sha256(profile.skin.bytes), profile.skin?.slim, profile.cape && sha256(profile.cape)]))
    const key = profile.id.toLowerCase()
    if (this.published.get(key) === signature) return 'unchanged'
    // Never create a token or a request just to remove something that was never shared.
    if (empty && !this.published.has(key) && !this.hasToken(key)) return 'unchanged'
    try {
      const url = `${serviceUrl}/profiles/${encodeURIComponent(profile.name)}`
      const headers = { Authorization: `Bearer ${this.token(key)}`, 'Content-Type': 'application/json' }
      const response = empty
        ? await this.fetcher(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(8000) })
        : await this.fetcher(url, { method: 'PUT', headers, signal: AbortSignal.timeout(8000), body: JSON.stringify({ skin: profile.skin?.bytes.toString('base64') ?? null, slim: profile.skin?.slim === true, cape: profile.cape?.toString('base64') ?? null }) })
      if (response.status === 403) { this.published.set(key, signature); return 'taken' }
      if (!response.ok) return 'failed'
      this.published.set(key, signature)
      this.profiles.delete(`name:${profile.name}`)
      this.profiles.delete(`id:${key}`)
      return empty ? 'removed' : 'published'
    } catch { return 'failed' }
  }

  lookupName(name: string): Promise<ServedProfile | null> {
    return validName(name) ? this.cached(`name:${name}`, `/profiles/name/${encodeURIComponent(name)}`) : Promise.resolve(null)
  }

  lookupId(id: string): Promise<ServedProfile | null> {
    const clean = id.replace(/-/g, '').toLowerCase()
    return /^[0-9a-f]{32}$/.test(clean) ? this.cached(`id:${clean}`, `/profiles/id/${clean}`) : Promise.resolve(null)
  }

  private cached(key: string, path: string): Promise<ServedProfile | null> {
    const now = Date.now()
    const hit = this.profiles.get(key)
    if (hit && now - hit.at < foundTtl) return hit.value
    const value = this.fetchProfile(path)
    const entry = { at: now, value }
    this.profiles.set(key, entry)
    // Missing profiles and failures are retried sooner than found ones.
    void value.then(found => { if (!found && this.profiles.get(key) === entry) entry.at = now - foundTtl + missingTtl })
    if (this.profiles.size > 2000) this.profiles.delete(this.profiles.keys().next().value as string)
    return value
  }

  private async fetchProfile(path: string): Promise<ServedProfile | null> {
    try {
      const response = await this.fetcher(`${serviceUrl}${path}`, { signal: AbortSignal.timeout(4000) })
      if (!response.ok) return null
      const remote = await response.json() as RemoteProfile
      if (!remote || !/^[0-9a-f]{32}$/.test(remote.id) || !validName(remote.name)) return null
      const [skin, cape] = await Promise.all([remote.skin ? this.texture(remote.skin.hash) : null, remote.cape ? this.texture(remote.cape.hash) : null])
      if (!skin && !cape) return null
      return { id: remote.id, name: remote.name, ...(skin && { skin: { bytes: skin, slim: remote.skin?.slim === true } }), ...(cape && { cape }) }
    } catch { return null }
  }

  private texture(hash: string): Promise<Buffer | null> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return Promise.resolve(null)
    let pending = this.textures.get(hash)
    if (!pending) {
      pending = (async () => {
        const response = await this.fetcher(`${serviceUrl}/textures/${hash}`, { signal: AbortSignal.timeout(6000) })
        if (!response.ok) return null
        const bytes = Buffer.from(await response.arrayBuffer())
        return bytes.length <= maxTexture && png(bytes) && sha256(bytes) === hash ? bytes : null
      })().catch(() => null)
      this.textures.set(hash, pending)
      void pending.then(bytes => { if (!bytes) this.textures.delete(hash) })
      if (this.textures.size > 500) this.textures.delete(this.textures.keys().next().value as string)
    }
    return pending
  }
}
