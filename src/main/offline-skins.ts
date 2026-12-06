import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GameAccount, OfflineSkin } from '../shared/types'

const maxSkins = 24
const maxBytes = 1_000_000
const packName = 'GreenLauncherSkin'
const defaultNames = ['alex', 'ari', 'efe', 'kai', 'makena', 'noor', 'steve', 'sunny', 'zuri']
type Entry = { id: string; name: string; addedAt: string }
type Index = { active: string | null; skins: Entry[]; cape?: string }

export function validSkinPng(bytes: Buffer): boolean {
  return bytes.length >= 24 && bytes.length <= maxBytes && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && bytes.readUInt32BE(16) === 64 && [32, 64].includes(bytes.readUInt32BE(20))
}

export function offlinePackFormat(version: string): { legacyPaths: boolean; prefixed: boolean; mcmeta: object } {
  const match = /^1\.(\d+)(?:\.(\d+))?/.exec(version)
  const minor = match ? Number(match[1]) : Infinity
  const patch = match?.[2] ? Number(match[2]) : 0
  const table: Array<[number, number, number]> = [[8, 0, 1], [9, 0, 2], [11, 0, 3], [13, 0, 4], [15, 0, 5], [16, 2, 6], [17, 0, 7], [18, 0, 8], [19, 0, 9], [19, 3, 12], [19, 4, 13], [20, 0, 15], [20, 2, 18], [20, 3, 22], [20, 5, 32], [21, 0, 34], [21, 2, 42], [21, 4, 46], [21, 5, 55], [21, 6, 63], [21, 7, 64]]
  const description = 'Green Launcher offline skin'
  let format = 0
  for (const [m, p, f] of table) if (minor > m || (minor === m && patch >= p)) format = f
  const modern = !match || minor > 21 || (minor === 21 && patch >= 9)
  const mcmeta = modern
    ? { pack: { description, min_format: 1, max_format: 9999 } }
    : format >= 18 ? { pack: { description, pack_format: format, supported_formats: { min_inclusive: 1, max_inclusive: 9999 } } }
      : { pack: { description, pack_format: format || 1 } }
  return { legacyPaths: !!match && (minor < 19 || (minor === 19 && patch < 3)), prefixed: !match || minor >= 13, mcmeta }
}

// Changes one key of a Minecraft options file, retaining every other line and the line endings.
function setOption(file: string, key: string, value: string, create: boolean): void {
  const exists = existsSync(file)
  if (!exists && !create) return
  const previous = exists ? readFileSync(file, 'utf8') : ''
  const newline = previous.includes('\r\n') ? '\r\n' : '\n'
  const pattern = new RegExp(`^${key}:[^\\r\\n]*`, 'm')
  const line = `${key}:${value}`
  const next = pattern.test(previous) ? previous.replace(new RegExp(pattern.source, 'gm'), line) : `${previous}${previous && !previous.endsWith('\n') ? newline : ''}${line}${newline}`
  if (next !== previous) { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, next, 'utf8') }
}

// Updates the resourcePacks entry of options.txt while retaining all other settings.
function setPackEnabled(gamePath: string, entry: string, enabled: boolean): void {
  const file = join(gamePath, 'options.txt')
  const previous = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const newline = previous.includes('\r\n') ? '\r\n' : '\n'
  const line = /^resourcePacks:([^\r\n]*)/m.exec(previous)
  let packs: string[] | null = null
  try { const parsed = line ? JSON.parse(line[1]) : null; if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) packs = parsed } catch { /* A damaged list is left for Minecraft to repair. */ }
  if (line && !packs) return
  const others = (packs ?? []).filter(item => item !== entry && item !== packName && item !== `file/${packName}`)
  if (!enabled && !line) return
  const list = enabled ? [...(packs === null && entry.startsWith('file/') ? ['vanilla'] : []), ...others, entry] : others
  const value = `resourcePacks:${JSON.stringify(list)}`
  const next = line ? previous.replace(/^resourcePacks:[^\r\n]*/m, value) : `${previous}${previous && !previous.endsWith('\n') ? newline : ''}${value}${newline}`
  if (next !== previous) { mkdirSync(gamePath, { recursive: true }); writeFileSync(file, next, 'utf8') }
}

// Offline players have no session, so Minecraft shows a built-in default skin. A
// launcher-managed resource pack replaces those defaults with the chosen texture.
export class OfflineSkins {
  constructor(private readonly directory: string, private readonly changed: (account: GameAccount) => void = () => {}) {}

  private folder(account: GameAccount): string {
    if (!/^[0-9a-f]{32}$/i.test(account.id)) throw new Error('Hesap bulunamadı.')
    return join(this.directory, account.id.toLowerCase())
  }

  private read(account: GameAccount): Index {
    try {
      const value = JSON.parse(readFileSync(join(this.folder(account), 'index.json'), 'utf8')) as Index
      const skins = (Array.isArray(value.skins) ? value.skins : []).filter(item => /^[0-9a-f-]{36}$/.test(item?.id) && existsSync(join(this.folder(account), `${item.id}.png`)))
        .map(item => ({ id: item.id, name: String(item.name ?? '').slice(0, 40) || 'Skin', addedAt: String(item.addedAt ?? '') }))
      return { active: skins.some(item => item.id === value.active) ? value.active : null, skins, ...(typeof value.cape === 'string' && value.cape.length <= 80 && { cape: value.cape }) }
    } catch { return { active: null, skins: [] } }
  }

  private write(account: GameAccount, index: Index): void {
    mkdirSync(this.folder(account), { recursive: true })
    writeFileSync(join(this.folder(account), 'index.json'), JSON.stringify(index), 'utf8')
  }

  private image(account: GameAccount, id: string): string {
    return `data:image/png;base64,${readFileSync(join(this.folder(account), `${id}.png`)).toString('base64')}`
  }

  list(account: GameAccount): OfflineSkin[] {
    const index = this.read(account)
    return index.skins.map(item => ({ ...item, image: this.image(account, item.id), active: item.id === index.active })).sort((a, b) => b.addedAt.localeCompare(a.addedAt))
  }

  activeImage(account: GameAccount): string | null {
    if (account.kind !== 'offline') return null
    try { const index = this.read(account); return index.active ? this.image(account, index.active) : null } catch { return null }
  }

  add(account: GameAccount, bytes: Buffer, name: string, activate = true): OfflineSkin[] {
    if (account.kind !== 'offline') throw new Error('Bu özellik yalnızca çevrimdışı hesaplar için kullanılabilir.')
    if (!validSkinPng(bytes)) throw new Error('Geçerli bir Minecraft skin dosyası seç (64×64 veya 64×32 PNG).')
    const index = this.read(account)
    const hash = createHash('sha256').update(bytes).digest('hex')
    const existing = index.skins.find(item => createHash('sha256').update(readFileSync(join(this.folder(account), `${item.id}.png`))).digest('hex') === hash)
    if (existing) { if (activate) index.active = existing.id }
    else {
      if (index.skins.length >= maxSkins) throw new Error('En fazla 24 skin kaydedebilirsin. Önce birini sil.')
      const id = randomUUID()
      mkdirSync(this.folder(account), { recursive: true })
      writeFileSync(join(this.folder(account), `${id}.png`), bytes)
      index.skins.push({ id, name: name.trim().slice(0, 40) || 'Skin', addedAt: new Date().toISOString() })
      if (activate) index.active = id
    }
    this.write(account, index)
    this.changed(account)
    return this.list(account)
  }

  select(account: GameAccount, id: string | null): OfflineSkin[] {
    const index = this.read(account)
    if (id !== null && !index.skins.some(item => item.id === id)) throw new Error('Skin bulunamadı.')
    index.active = id
    this.write(account, index)
    this.changed(account)
    return this.list(account)
  }

  remove(account: GameAccount, id: string): OfflineSkin[] {
    const index = this.read(account)
    if (!index.skins.some(item => item.id === id)) throw new Error('Skin bulunamadı.')
    index.skins = index.skins.filter(item => item.id !== id)
    if (index.active === id) index.active = null
    rmSync(join(this.folder(account), `${id}.png`), { force: true })
    this.write(account, index)
    this.changed(account)
    return this.list(account)
  }

  // The chosen cape id, 'none' for no cape, or null when the player never chose.
  cape(account: GameAccount): string | null { return this.read(account).cape ?? null }

  setCape(account: GameAccount, capeId: string): string {
    const index = this.read(account)
    index.cape = capeId
    this.write(account, index)
    return capeId
  }

  // Removes the account's folder when the account itself is deleted.
  purge(account: GameAccount): void { try { rmSync(this.folder(account), { recursive: true, force: true }) } catch { /* Best effort. */ } }

  // Writes or removes the launcher-managed resource pack for one game directory.
  prepareGame(account: GameAccount, gamePath: string, minecraftVersion: string, agentActive = false): void {
    // Only an explicit choice changes the game's own setting, which hides just the player's own cape.
    if (account.kind === 'offline') {
      try {
        const cape = this.read(account).cape
        if (cape !== undefined) {
          setOption(join(gamePath, 'options.txt'), 'modelPart_cape', String(cape !== 'none'), true)
          // OptiFine's own switch would hide the served cape; it is only turned on, never off.
          if (cape !== 'none' && agentActive) setOption(join(gamePath, 'optionsof.txt'), 'ofShowCapes', 'true', false)
        }
      } catch { /* Cape preferences must never prevent a launch. */ }
    }
    const layout = offlinePackFormat(minecraftVersion)
    const root = join(gamePath, 'resourcepacks', packName)
    const entry = layout.prefixed ? `file/${packName}` : packName
    let bytes: Buffer | null = null
    try {
      if (account.kind === 'offline' && !agentActive) {
        const index = this.read(account)
        if (index.active) bytes = readFileSync(join(this.folder(account), `${index.active}.png`))
      }
    } catch { bytes = null }
    if (!bytes) {
      rmSync(root, { recursive: true, force: true })
      setPackEnabled(gamePath, entry, false)
      return
    }
    rmSync(root, { recursive: true, force: true })
    const textures = join(root, 'assets', 'minecraft', 'textures', 'entity')
    const targets = layout.legacyPaths ? [join(textures, 'steve.png'), join(textures, 'alex.png')]
      : ['wide', 'slim'].flatMap(kind => defaultNames.map(name => join(textures, 'player', kind, `${name}.png`)))
    for (const target of targets) {
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, bytes)
    }
    writeFileSync(join(root, 'pack.mcmeta'), JSON.stringify(layout.mcmeta), 'utf8')
    setPackEnabled(gamePath, entry, true)
  }
}
