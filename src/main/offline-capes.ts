import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AccountCape, GameAccount } from '../shared/types'

// Official Minecraft capes, identified by the texture hashes Mojang serves.
export const popularCapes: Array<{ hash: string; name: string }> = [
  { hash: '5786fe99be377dfb6858859f926c4dbc995751e91cee373468c5fbf4865e7151', name: 'Mojang' },
  { hash: '9e507afc56359978a3eb3e32367042b853cddd0995d17d0da995662913fb00f7', name: 'Mojang Studios' },
  { hash: '2340c0e03dd24a11b15a8b33c2a7e9e32abb2051b2481d0ba7defd635ca7a933', name: 'Migrator' },
  { hash: 'f9a76537647989f9a0b6d001e320dac591c359e9e61a31f4ce11c88f207f0ad4', name: 'Vanilla' },
  { hash: 'afd553b39358a24edfe3b8a9a939fa5fa4faa4d9a9c3d6af8eafb377fa05c2bb', name: 'Cherry Blossom' },
  { hash: '56c35628fe1c4d59dd52561a3d03bfa4e1a76d397c8b9c476c2f77cb6aebb1df', name: '15th Anniversary' },
  { hash: '953cac8b779fe41383e675ee2b86071a71658f2180f56fbce8aa315ea70e2ed6', name: 'MINECON 2011' },
  { hash: 'a2e8d97ec79100e90a75d369d1b3ba81273c4f82bc1b737e934eed4a854be1b6', name: 'MINECON 2012' },
  { hash: '153b1a0dfcbae953cdeb6f2c2bf6bf79943239b1372780da44bcbb29273131da', name: 'MINECON 2013' },
  { hash: 'b0cc08840700447322d953a02b965f1d65a13a603bf64b17c803c21446fe1635', name: 'MINECON 2015' },
  { hash: 'e7dfea16dc83c97df01a12fabbd1216359c0cd0ea42f9999b6e97c584963e980', name: 'MINECON 2016' },
  { hash: '17912790ff164b93196f08ba71d0e62129304776d0f347334f8a6eae509f8a56', name: 'Realms MapMaker' }
]

export function validCapePng(bytes: Buffer): boolean {
  if (bytes.length < 24 || bytes.length > 1_000_000 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
  return width >= 22 && height >= 17 && width <= 2048 && height <= 1024 && (width === height * 2 || width * 17 === height * 22 || width * 11 === height * 23)
}

// Downloads the curated capes once; later launches read them from disk.
export class PopularCapes {
  private loaded: Promise<AccountCape[]> | null = null

  constructor(private readonly directory: string) {}

  list(): Promise<AccountCape[]> {
    this.loaded ??= (async () => {
      await mkdir(this.directory, { recursive: true }).catch(() => {})
      const items = await Promise.all(popularCapes.map(async (item): Promise<AccountCape | null> => {
        const file = join(this.directory, `${item.hash}.png`)
        try {
          let bytes: Buffer | null = null
          try { const stored = await readFile(file); if (validCapePng(stored)) bytes = stored } catch { /* Not cached yet. */ }
          if (!bytes) {
            const response = await fetch(`https://textures.minecraft.net/texture/${item.hash}`, { signal: AbortSignal.timeout(8000), redirect: 'error' })
            if (!response.ok) return null
            bytes = Buffer.from(await response.arrayBuffer())
            if (!validCapePng(bytes)) return null
            await writeFile(`${file}.tmp`, bytes).then(() => rename(`${file}.tmp`, file)).catch(() => {})
          }
          return { id: `popular:${item.hash}`, name: item.name, source: 'popular', active: false, image: `data:image/png;base64,${bytes.toString('base64')}` }
        } catch { return null }
      }))
      const result = items.filter((item): item is AccountCape => item !== null)
      // A partial download is retried on the next visit instead of being remembered.
      if (result.length < popularCapes.length) this.loaded = null
      return result
    })()
    return this.loaded
  }
}

type Entry = { id: string; name: string; addedAt: string }

// Capes an offline player added by file or by copying another player's name.
export class CapeLibrary {
  constructor(private readonly directory: string) {}

  private folder(account: GameAccount): string {
    if (!/^[0-9a-f]{32}$/i.test(account.id)) throw new Error('Hesap bulunamadı.')
    return join(this.directory, account.id.toLowerCase())
  }

  private read(account: GameAccount): Entry[] {
    try {
      const value = JSON.parse(readFileSync(join(this.folder(account), 'index.json'), 'utf8')) as { capes?: Entry[] }
      return (Array.isArray(value.capes) ? value.capes : []).filter(item => /^[0-9a-f-]{36}$/.test(item?.id) && existsSync(join(this.folder(account), `${item.id}.png`)))
        .map(item => ({ id: item.id, name: String(item.name ?? '').slice(0, 40) || 'Cape', addedAt: String(item.addedAt ?? '') }))
    } catch { return [] }
  }

  private write(account: GameAccount, capes: Entry[]): void {
    mkdirSync(this.folder(account), { recursive: true })
    writeFileSync(join(this.folder(account), 'index.json'), JSON.stringify({ capes }), 'utf8')
  }

  list(account: GameAccount): AccountCape[] {
    return this.read(account).sort((a, b) => b.addedAt.localeCompare(a.addedAt)).map(item => ({
      id: `custom:${item.id}`, name: item.name, source: 'custom' as const, active: false,
      image: `data:image/png;base64,${readFileSync(join(this.folder(account), `${item.id}.png`)).toString('base64')}`
    }))
  }

  // Returns the ids of capes that were not already in the library.
  add(account: GameAccount, items: Array<{ bytes: Buffer; name: string }>): string[] {
    if (account.kind !== 'offline') throw new Error('Bu özellik yalnızca çevrimdışı hesaplar için kullanılabilir.')
    const capes = this.read(account)
    const seen = new Set(capes.map(item => createHash('sha256').update(readFileSync(join(this.folder(account), `${item.id}.png`))).digest('hex')))
    const added: string[] = []
    for (const item of items) {
      if (!validCapePng(item.bytes)) throw new Error('Geçerli bir pelerin dosyası seç (PNG, 64×32 düzeninde).')
      const hash = createHash('sha256').update(item.bytes).digest('hex')
      if (seen.has(hash)) continue
      if (capes.length >= 48) throw new Error('En fazla 48 pelerin kaydedebilirsin. Önce birini sil.')
      const id = randomUUID()
      mkdirSync(this.folder(account), { recursive: true })
      writeFileSync(join(this.folder(account), `${id}.png`), item.bytes)
      capes.push({ id, name: item.name.trim().slice(0, 40) || 'Cape', addedAt: new Date().toISOString() })
      seen.add(hash)
      added.push(`custom:${id}`)
    }
    this.write(account, capes)
    return added
  }

  remove(account: GameAccount, capeId: string): void {
    const id = capeId.replace(/^custom:/, '')
    const capes = this.read(account)
    if (!capes.some(item => item.id === id)) throw new Error('Pelerin bulunamadı.')
    rmSync(join(this.folder(account), `${id}.png`), { force: true })
    this.write(account, capes.filter(item => item.id !== id))
  }

  purge(account: GameAccount): void { try { rmSync(this.folder(account), { recursive: true, force: true }) } catch { /* Best effort. */ } }
}
