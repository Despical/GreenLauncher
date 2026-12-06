import { useEffect, useRef, useState } from 'react'
import { FileUp, Info, LoaderCircle, RotateCcw, Rotate3D, Trash2, UserRound } from 'lucide-react'
import type { SkinViewer } from 'skinview3d'
import type { AccountCape, GameAccount, OfflineSkin } from '../../shared/types'
import { AccountAvatar } from './AccountControls'

const portraits = new Map<string, string>()
const maxPortraitCacheBytes = 8 * 1024 * 1024

function CapePortrait({ image }: { image: string }) {
  const [portrait, setPortrait] = useState(() => portraits.get(image) ?? '')
  useEffect(() => {
    const cached = portraits.get(image)
    if (cached) { setPortrait(cached); return }
    setPortrait('')
    let cancelled = false
    const source = new Image()
    source.onload = () => {
      if (cancelled) return
      const scale = source.naturalWidth === source.naturalHeight * 2 ? source.naturalWidth / 64
        : source.naturalWidth * 17 === source.naturalHeight * 22 ? source.naturalWidth / 22
          : source.naturalWidth * 11 === source.naturalHeight * 23 ? source.naturalWidth / 46 : 0
      if (!scale) return
      const canvas = document.createElement('canvas')
      canvas.width = 10 * scale
      canvas.height = 16 * scale
      const context = canvas.getContext('2d')
      if (!context) return
      context.imageSmoothingEnabled = false
      // The outward face shown by Minecraft is the 10×16 panel at (1, 1).
      context.drawImage(source, scale, scale, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height)
      const value = canvas.toDataURL('image/png')
      if (image.length + value.length <= maxPortraitCacheBytes) {
        portraits.set(image, value)
        let bytes = [...portraits].reduce((total, [source, output]) => total + source.length + output.length, 0)
        while (portraits.size > 64 || bytes > maxPortraitCacheBytes) {
          const oldest = portraits.keys().next().value!
          bytes -= oldest.length + portraits.get(oldest)!.length
          portraits.delete(oldest)
        }
      }
      setPortrait(value)
    }
    source.src = image
    return () => { cancelled = true; source.onload = null }
  }, [image])
  return <span className="cape-portrait" aria-hidden="true">{portrait && <img src={portrait} alt="" draggable={false} />}</span>
}

// Front view of a skin texture, drawn from the same regions Minecraft uses.
function SkinFigure({ image }: { image: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const target = canvas.current
    const context = target?.getContext('2d')
    if (!target || !context) return
    let cancelled = false
    const source = new Image()
    source.onload = () => {
      if (cancelled) return
      const legacy = source.naturalHeight === 32
      const probe = document.createElement('canvas')
      probe.width = source.naturalWidth; probe.height = source.naturalHeight
      const reader = probe.getContext('2d', { willReadFrequently: true })
      reader?.drawImage(source, 0, 0)
      // A slim skin leaves the fourth arm column fully transparent.
      const slim = !legacy && !!reader && reader.getImageData(54, 20, 2, 12).data.every((value, index) => index % 4 !== 3 || value === 0)
      const arm = slim ? 3 : 4
      context.clearRect(0, 0, 16, 32)
      context.imageSmoothingEnabled = false
      const part = (sx: number, sy: number, w: number, h: number, dx: number, dy: number, mirror = false) => {
        if (!mirror) { context.drawImage(source, sx, sy, w, h, dx, dy, w, h); return }
        context.save(); context.translate(dx + w, dy); context.scale(-1, 1); context.drawImage(source, sx, sy, w, h, 0, 0, w, h); context.restore()
      }
      part(8, 8, 8, 8, 4, 0); part(4, 20, 4, 12, 4, 20); part(20, 20, 8, 12, 4, 8); part(44, 20, arm, 12, 4 - arm, 8)
      if (legacy) { part(4, 20, 4, 12, 8, 20, true); part(44, 20, arm, 12, 12, 8, true) }
      else {
        part(20, 52, 4, 12, 8, 20); part(36, 52, arm, 12, 12, 8)
        part(4, 36, 4, 12, 4, 20); part(4, 52, 4, 12, 8, 20); part(20, 36, 8, 12, 4, 8); part(44, 36, arm, 12, 4 - arm, 8); part(52, 52, arm, 12, 12, 8)
      }
      part(40, 8, 8, 8, 4, 0)
    }
    source.src = image
    return () => { cancelled = true; source.onload = null }
  }, [image])
  return <canvas ref={canvas} className="offline-skin-figure" width={16} height={32} aria-hidden="true" />
}

export function SkinPreview({ account, t, onNotify, active = true, onViewChange }: { onViewChange?: (view: 'account' | 'capes') => void; active?: boolean; account: GameAccount; t: (source: string) => string; onNotify: (message: string) => void }) {
  const accountId = account.id
  const officialAccount = account.kind !== 'offline'
  const canvas = useRef<HTMLCanvasElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const viewer = useRef<SkinViewer | null>(null)
  const turnFrame = useRef<number | null>(null)
  const cancelTurn = () => {
    if (turnFrame.current !== null) cancelAnimationFrame(turnFrame.current)
    turnFrame.current = null
  }
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>('loading')
  const [skin, setSkin] = useState<string | null>()
  const [capes, setCapes] = useState<AccountCape[]>([])
  const [capesLoading, setCapesLoading] = useState(true)
  const [capesError, setCapesError] = useState(false)
  const [selectedCapeId, setSelectedCapeId] = useState('none')
  const [autoRotate, setAutoRotate] = useState(false)
  const [backEquipment, setBackEquipment] = useState<'cape' | 'elytra'>('cape')
  const [applyingCape, setApplyingCape] = useState(false)
  const [detailsTab, setDetailsTab] = useState<'account' | 'capes' | 'skins'>('account')
  useEffect(() => { onViewChange?.(detailsTab === 'capes' ? 'capes' : 'account') }, [detailsTab, onViewChange])
  const [library, setLibrary] = useState<OfflineSkin[]>([])
  const [libraryReady, setLibraryReady] = useState(false)
  const [skinBusy, setSkinBusy] = useState(false)
  const [skinAction, setSkinAction] = useState<'file' | 'name' | null>(null)
  const [skinUser, setSkinUser] = useState('')
  const [nameField, setNameField] = useState(false)
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [defaultSkin, setDefaultSkin] = useState<string | null>(null)
  useEffect(() => {
    if (officialAccount) { setLibrary([]); return }
    let cancelled = false
    setLibraryReady(false)
    setDefaultSkin(null); setNameField(false); setRemoveId(null)
    window.launcher.getOfflineDefaultSkin(accountId).then(value => { if (!cancelled) setDefaultSkin(value) }).catch(() => {})
    window.launcher.getOfflineSkins(accountId).then(items => { if (!cancelled) setLibrary(items) }).catch(() => {}).finally(() => { if (!cancelled) setLibraryReady(true) })
    return () => { cancelled = true }
  }, [accountId, officialAccount])
  useEffect(() => { if (officialAccount && detailsTab === 'skins') setDetailsTab('account') }, [officialAccount, detailsTab])
  const runSkin = async (work: () => Promise<OfflineSkin[] | null>, message?: string, action: 'file' | 'name' | null = null) => {
    if (skinBusy) return
    setSkinBusy(true)
    setSkinAction(action)
    try {
      const items = await work()
      if (items) { setLibrary(items); if (message) onNotify(message) }
    } catch (error) { onNotify(error instanceof Error ? t(error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')) : t('Skin güncellenemedi.')) }
    finally { setSkinBusy(false); setSkinAction(null) }
  }
  const activeRef = useRef(active)
  activeRef.current = active
  useEffect(() => { if (viewer.current) viewer.current.renderPaused = document.hidden || !active }, [active])
  const rotation = useRef(autoRotate)
  rotation.current = autoRotate

  useEffect(() => {
    let cancelled = false
    let revision = 0
    setSkin(undefined)
    setStatus('loading')
    const unsubscribe = window.launcher.on('skinUpdated', update => {
      if (update.accountId === accountId) { revision++; setSkin(update.skin) }
    })
    window.launcher.getAccountSkin(accountId).then(value => {
      if (!cancelled && revision === 0) setSkin(value)
    }).catch(() => { if (!cancelled && revision === 0) setSkin(null) })
    return () => { cancelled = true; unsubscribe() }
  }, [accountId])

  useEffect(() => {
    let cancelled = false
    setCapes([])
    setCapesLoading(true)
    setCapesError(false)
    window.launcher.getAccountCapes(accountId).then(items => {
      if (cancelled) return
      setCapes(items)
      const saved = localStorage.getItem(`preview-cape:${accountId}`)
      if (!officialAccount) void window.launcher.getOfflineCape(accountId).then(stored => { if (!cancelled && stored && (stored === 'none' || items.some(item => item.id === stored))) setSelectedCapeId(stored) }).catch(() => {})
      setSelectedCapeId(saved && (saved === 'none' || items.some(item => item.id === saved)) ? saved : items.find(item => item.active)?.id ?? items[0]?.id ?? 'none')
    }).catch(() => { if (!cancelled) { setCapes([]); setSelectedCapeId('none'); setCapesError(true) } }).finally(() => { if (!cancelled) setCapesLoading(false) })
    return () => { cancelled = true }
  }, [accountId])

  useEffect(() => {
    let cancelled = false
    let preview: SkinViewer | null = null
    let observer: ResizeObserver | null = null
    const visibility = () => { if (preview) preview.renderPaused = document.hidden || !activeRef.current }
    if (!active) return
    if (skin === undefined) { setStatus('loading'); return }
    if (!skin) { setStatus('missing'); return }
    setStatus('loading')
    void (async () => {
      try {
        // Three.js is only parsed when this page actually displays a skin.
        const { SkinViewer } = await import('skinview3d')
        if (cancelled || !canvas.current || !stage.current) return
        preview = new SkinViewer({
          canvas: canvas.current,
          width: Math.round(stage.current.clientWidth),
          height: Math.round(stage.current.clientHeight),
          pixelRatio: Math.min(2, window.devicePixelRatio || 1),
          zoom: 0.8
        })
        viewer.current = preview
        preview.controls.enableRotate = true
        preview.controls.enableZoom = true
        preview.controls.enablePan = false
        preview.controls.addEventListener('start', cancelTurn)
        preview.autoRotate = rotation.current
        preview.autoRotateSpeed = 0.45
        observer = new ResizeObserver(() => {
          if (stage.current && preview && !preview.disposed) preview.setSize(Math.round(stage.current.clientWidth), Math.round(stage.current.clientHeight))
        })
        observer.observe(stage.current)
        document.addEventListener('visibilitychange', visibility)
        visibility()
        await preview.loadSkin(skin)
        if (cancelled) return
        setStatus('ready')
      } catch {
        if (!cancelled) {
          observer?.disconnect(); preview?.dispose(); viewer.current = null
          document.removeEventListener('visibilitychange', visibility)
          setStatus('missing')
        }
      }
    })()
    return () => {
      cancelled = true
      cancelTurn()
      preview?.controls.removeEventListener('start', cancelTurn)
      observer?.disconnect()
      document.removeEventListener('visibilitychange', visibility)
      preview?.dispose()
      if (viewer.current === preview) viewer.current = null
    }
  }, [skin, active])

  useEffect(() => { if (viewer.current) viewer.current.autoRotate = autoRotate }, [autoRotate])

  useEffect(() => {
    if (status !== 'ready' || !viewer.current) return
    const preview = viewer.current
    const cape = capes.find(item => item.id === selectedCapeId)
    if (!cape) { preview.loadCape(null); return }
    let cancelled = false
    const image = new Image()
    image.onload = () => {
      if (!cancelled && viewer.current === preview) preview.loadCape(image, { backEquipment })
    }
    image.src = cape.image
    return () => { cancelled = true; image.onload = null }
  }, [status, capes, selectedCapeId, backEquipment])

  const faceCape = (back: boolean) => {
    const preview = viewer.current
    if (!preview) return
    cancelTurn()
    setAutoRotate(false)
    preview.autoRotate = false
    const startAngle = preview.playerWrapper.rotation.y
    // Dragging rotates the camera independently of the model; face the current camera.
    const cameraAngle = preview.controls.getAzimuthalAngle()
    const polarAngle = preview.controls.getPolarAngle()
    const radius = preview.camera.position.distanceTo(preview.controls.target)
    const target = cameraAngle + (back ? Math.PI : 0)
    const distance = Math.atan2(Math.sin(target - startAngle), Math.cos(target - startAngle))
    const start = performance.now()
    const step = (now: number) => {
      if (preview.disposed) return
      const progress = Math.min(1, (now - start) / 360)
      const eased = 1 - Math.pow(1 - progress, 3)
      preview.playerWrapper.rotation.y = startAngle + distance * eased
      const polar = polarAngle + (Math.PI / 2 - polarAngle) * eased
      preview.camera.position.set(radius * Math.sin(polar) * Math.sin(cameraAngle), radius * Math.cos(polar), radius * Math.sin(polar) * Math.cos(cameraAngle)).add(preview.controls.target)
      preview.controls.update()
      if (progress === 1) preview.playerWrapper.rotation.y = target
      turnFrame.current = progress < 1 ? requestAnimationFrame(step) : null
    }
    turnFrame.current = requestAnimationFrame(step)
  }

  const chooseCape = (id: string) => {
    setSelectedCapeId(id)
    localStorage.setItem(`preview-cape:${accountId}`, id)
    faceCape(id !== 'none')
    // On an offline account "no cape" also hides the player's own cape in the game.
    if (!officialAccount) window.launcher.setOfflineCape(accountId, id).catch(() => onNotify(t('Ayar kaydedilemedi.')))
  }

  const [capeBusy, setCapeBusy] = useState(false)
  const [capeAction, setCapeAction] = useState<'file' | 'name' | null>(null)
  const [capeNameField, setCapeNameField] = useState(false)
  const [capeUser, setCapeUser] = useState('')
  const [capeRemoveId, setCapeRemoveId] = useState<string | null>(null)
  useEffect(() => { setCapeNameField(false); setCapeRemoveId(null); setCapeUser('') }, [accountId])
  const runCape = async (action: 'file' | 'name' | 'remove', work: () => Promise<{ capes: AccountCape[]; added: string[] } | AccountCape[] | null>, message: string) => {
    if (capeBusy) return false
    setCapeBusy(true)
    setCapeAction(action === 'remove' ? null : action)
    try {
      const result = await work()
      if (!result) return false
      const list = Array.isArray(result) ? result : result.capes
      setCapes(list)
      if (!Array.isArray(result) && result.added[0]) { chooseCape(result.added[0]) }
      else if (!list.some(item => item.id === selectedCapeId)) chooseCape('none')
      onNotify(message)
      return true
    } catch (error) {
      onNotify(error instanceof Error ? t(error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')) : t('Pelerin güncellenemedi.'))
      return false
    } finally { setCapeBusy(false); setCapeAction(null) }
  }
  const activeCapeId = capes.find(cape => cape.source === 'minecraft' && cape.active)?.id ?? 'none'
  const selectedCape = capes.find(cape => cape.id === selectedCapeId)
  const canApply = officialAccount && (selectedCapeId === 'none' || selectedCape?.source === 'minecraft') && selectedCapeId !== activeCapeId && !applyingCape && !capesLoading && !capesError
  const applyCape = async () => {
    if (!canApply) return
    setApplyingCape(true)
    try {
      const updated = await window.launcher.setAccountCape(accountId, selectedCapeId)
      setCapes(updated)
      onNotify(t('Pelerin Minecraft hesabında güncellendi.'))
    } catch (error) {
      onNotify(error instanceof Error ? error.message : t('Pelerin güncellenemedi.'))
    } finally { setApplyingCape(false) }
  }

  return <div className="account-page-layout">
    <div className="account-page-skin-column"><div className="skin-preview">
    <div className="skin-preview-stage">
      <div className="skin-preview-grid" />
      <div className="skin-preview-viewport" ref={stage}><canvas ref={canvas} aria-label={t('Döndürülebilir Minecraft skini')} /></div>
      {detailsTab === 'capes' && selectedCapeId !== 'none' && <div className="cape-preview-toolbar"><div className="cape-view-switch" role="group" aria-label={t('Görünüm türü')}><button type="button" className={backEquipment === 'cape' ? 'active' : ''} aria-pressed={backEquipment === 'cape'} onClick={() => { setBackEquipment('cape'); faceCape(true) }}>{t('Pelerin görünümü')}</button><button type="button" className={backEquipment === 'elytra' ? 'active' : ''} aria-pressed={backEquipment === 'elytra'} onClick={() => { setBackEquipment('elytra'); faceCape(true) }}>{t('Elytra görünümü')}</button></div></div>}
      {status !== 'ready' && <div className="skin-preview-status">{status === 'loading' ? <><LoaderCircle className="spin" size={22} /> {t('Skin yükleniyor...')}</> : t('Skin şu anda gösterilemiyor.')}</div>}
      {status === 'ready' && <div className="skin-preview-hint"><Rotate3D size={15} /> {t('Sürükleyerek döndür · Kaydırarak yakınlaştır')}</div>}
    </div>
    <div className="skin-preview-actions">
      <button disabled={status !== 'ready'} onClick={() => { const preview = viewer.current; if (preview) faceCape(Math.cos(preview.playerWrapper.rotation.y - preview.controls.getAzimuthalAngle()) >= 0) }}><RotateCcw size={16} /> {t('Ön / arka görünüm')}</button>
      <button className={autoRotate ? 'active' : ''} disabled={status !== 'ready'} aria-pressed={autoRotate} onClick={() => { cancelTurn(); setAutoRotate(value => !value) }}><Rotate3D size={16} /> {t('Otomatik döndür')}</button>
    </div>
    {detailsTab === 'capes' && officialAccount && !capesLoading && !capesError && <div className="cape-apply-row"><button type="button" className="cape-apply-button heading-action primary" disabled={!canApply} onClick={() => void applyCape()}>{applyingCape ? <><LoaderCircle className="spin" size={16} />{t('Uygulanıyor...')}</> : selectedCape?.source === 'optifine' ? t('Yalnızca önizleme') : selectedCapeId === activeCapeId ? t('Hesabında etkin') : t('Minecraft hesabımda kullan')}</button></div>}
    </div><div className="account-page-note"><Info size={17} /><span>{officialAccount ? t('Skinin Minecraft hesabından alınır. Buradaki görünüm oyun içindeki karakterindir.') : t('Çevrimdışı hesap ile çevrimiçi sunucu oturumlarına katılamazsın.')}</span></div>{!officialAccount && detailsTab === 'skins' && <div className="account-page-note"><Info size={17} /><span>{t('Seçtiğin skin oyun açılırken uygulanır. Oyun açıksa bir sonraki başlatmada geçerli olur.')}</span></div>}</div>
    <div className="account-page-details">
      <div className="account-details-tabs" role="tablist" aria-label={t('Profil bölümleri')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const tabs: Array<'account' | 'capes' | 'skins'> = officialAccount ? ['account', 'capes'] : ['account', 'capes', 'skins']
        const at = tabs.indexOf(detailsTab)
        const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1] : tabs[(at + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]
        setDetailsTab(next)
        requestAnimationFrame(() => document.getElementById(`${next}-tab`)?.focus())
      }}>
        <button type="button" role="tab" id="account-tab" aria-controls="account-panel" aria-selected={detailsTab === 'account'} tabIndex={detailsTab === 'account' ? 0 : -1} className={detailsTab === 'account' ? 'active' : ''} onClick={() => setDetailsTab('account')}>{t('Hesabım')}</button>
        <button type="button" role="tab" id="capes-tab" aria-controls="capes-panel" aria-selected={detailsTab === 'capes'} tabIndex={detailsTab === 'capes' ? 0 : -1} className={detailsTab === 'capes' ? 'active' : ''} onClick={() => setDetailsTab('capes')}>{t('Pelerinlerim')}</button>
        {!officialAccount && <button type="button" role="tab" id="skins-tab" aria-controls="skins-panel" aria-selected={detailsTab === 'skins'} tabIndex={detailsTab === 'skins' ? 0 : -1} className={detailsTab === 'skins' ? 'active' : ''} onClick={() => setDetailsTab('skins')}>{t('Skinlerim')}</button>}
      </div>
      {detailsTab === 'account' ? <div role="tabpanel" id="account-panel" aria-labelledby="account-tab" className="account-details-panel">
        <div className="account-section-heading"><h3>{t('Hesabım')}</h3><p>{t('Minecraft hesabının bilgilerini ve karakter görünümünü incele.')}</p></div>
        <div className="account-page-identity"><AccountAvatar account={account} className="account-page-avatar" /><div><h3>{account.name}</h3><p>{officialAccount ? t('Microsoft hesabı bağlı') : t('Çevrimdışı hesap')}</p></div></div>
        <div className="account-page-divider" />
        <div className="account-page-field"><span>{t('Oyuncu adı')}</span><strong>{account.name}</strong></div>
        <div className="account-page-field"><span>{t('Minecraft kimliği')}</span><code>{account.id}</code></div>
        {officialAccount && <div className="account-page-field"><span>{t('Karakter görünümü')}</span><strong>{account.skinUrl ? t('Hesabınla eşitleniyor') : t('Skin bilgisi bulunamadı')}</strong></div>}
      </div> : detailsTab === 'skins' && !officialAccount ? <div role="tabpanel" id="skins-panel" aria-labelledby="skins-tab" className="skin-capes offline-skins">
        <div className="account-section-heading"><div className="skin-capes-heading"><h3>{t('Skinlerim')}</h3><span>{`${library.length} ${t('skin')}`}</span></div><p>{t('Bir skin seç; oyun bir sonraki açılışta bu skini kullanır.')}</p></div>
        <div className="offline-skin-add">
          <button type="button" className="heading-action" disabled={skinBusy} onClick={() => void runSkin(() => window.launcher.addOfflineSkin(accountId, { kind: 'file' }), t('Skin eklendi ve seçildi.'), 'file')}>{skinAction === 'file' ? <LoaderCircle className="spin" size={16} /> : <FileUp size={16} />}{t('Dosyadan ekle')}</button>
          <button type="button" className={`heading-action ${nameField ? 'active' : ''}`} aria-expanded={nameField} disabled={skinBusy} onClick={() => setNameField(value => !value)}>{skinAction === 'name' ? <LoaderCircle className="spin" size={16} /> : <UserRound size={16} />}{t('Oyuncu adından al')}</button>
          {nameField && <form onSubmit={event => { event.preventDefault(); const name = skinUser.trim(); if (name) void runSkin(() => window.launcher.addOfflineSkin(accountId, { kind: 'username', name }), t('Skin eklendi ve seçildi.'), 'name').then(() => { setSkinUser(''); setNameField(false) }) }}>
            <input autoFocus value={skinUser} maxLength={16} disabled={skinBusy} onChange={event => setSkinUser(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setNameField(false) } }} placeholder="Notch" aria-label={t('Oyuncu adından al')} autoComplete="off" spellCheck={false} />
            <button type="submit" className="heading-action primary" disabled={skinBusy || !/^[A-Za-z0-9_]{3,16}$/.test(skinUser.trim())}>{t('Ekle')}</button>
          </form>}
        </div>
        {libraryReady && <div className="skin-capes-grid" role="group" aria-label={t('Skinlerim')}>
          <button type="button" className={`cape-card ${!library.some(item => item.active) ? 'selected' : ''}`} aria-pressed={!library.some(item => item.active)} disabled={skinBusy} onClick={() => void runSkin(() => window.launcher.selectOfflineSkin(accountId, null))}><span className="cape-card-art">{defaultSkin ? <SkinFigure image={defaultSkin} /> : <span className="offline-skin-thumb"><UserRound size={34} /></span>}</span><span className="cape-card-label"><span className="cape-radio" /><strong>{t('Varsayılan')}</strong></span></button>
          {library.map(item => <div key={item.id} className="offline-skin-item"><button type="button" className={`cape-card ${item.active ? 'selected' : ''}`} aria-pressed={item.active} disabled={skinBusy} onClick={() => { if (!item.active) void runSkin(() => window.launcher.selectOfflineSkin(accountId, item.id)) }}><span className="cape-card-art"><SkinFigure image={item.image} /></span><span className="cape-card-label"><span className="cape-radio" /><strong>{item.name}</strong>{item.active && <small>{t('Etkin')}</small>}</span></button><button type="button" className="offline-skin-remove" disabled={skinBusy} aria-label={`${item.name} — ${t('Skini sil')}`} title={t('Skini sil')} onClick={() => setRemoveId(item.id)}><Trash2 size={14} /></button>
            {removeId === item.id && <div className="offline-skin-confirm" role="alertdialog" aria-label={t('Skin silinsin mi?')} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRemoveId(null) } }}><strong>{t('Skin silinsin mi?')}</strong><span>{item.name}</span><div><button type="button" autoFocus disabled={skinBusy} onClick={() => setRemoveId(null)}>{t('Vazgeç')}</button><button type="button" className="danger" disabled={skinBusy} onClick={() => void runSkin(() => window.launcher.removeOfflineSkin(accountId, item.id), t('Skin silindi.')).then(() => setRemoveId(null))}>{t('Sil')}</button></div></div>}</div>)}
        </div>}
        {!libraryReady && <p className="skin-capes-empty">{t('Yükleniyor...')}</p>}
      </div> : <div role="tabpanel" id="capes-panel" aria-labelledby="capes-tab" className="skin-capes">
      <div className="account-section-heading"><div className="skin-capes-heading"><h3>{t('Pelerinler')}</h3><span>{capesLoading ? t('Yükleniyor...') : `${capes.length} ${t('pelerin')}`}</span></div>
      <p>{t('Bir pelerin seçerek karakterinin üzerinde önizle.')}</p></div>
      {!officialAccount && <div className="offline-skin-add">
        <button type="button" className="heading-action" disabled={capeBusy} onClick={() => void runCape('file', () => window.launcher.addOfflineCape(accountId, { kind: 'file' }), t('Pelerin eklendi.'))}>{capeAction === 'file' ? <LoaderCircle className="spin" size={16} /> : <FileUp size={16} />}{t('Dosyadan ekle')}</button>
        <button type="button" className={`heading-action ${capeNameField ? 'active' : ''}`} aria-expanded={capeNameField} disabled={capeBusy} onClick={() => setCapeNameField(value => !value)}>{capeAction === 'name' ? <LoaderCircle className="spin" size={16} /> : <UserRound size={16} />}{t('Oyuncu adından al')}</button>
        {capeNameField && <form onSubmit={event => { event.preventDefault(); const name = capeUser.trim(); if (name) void runCape('name', () => window.launcher.addOfflineCape(accountId, { kind: 'username', name }), t('Pelerin eklendi.')).then(done => { if (done) { setCapeUser(''); setCapeNameField(false) } }) }}>
          <input autoFocus value={capeUser} maxLength={16} disabled={capeBusy} onChange={event => setCapeUser(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setCapeNameField(false) } }} placeholder="Dinnerbone" aria-label={t('Oyuncu adından al')} autoComplete="off" spellCheck={false} />
          <button type="submit" className="heading-action primary" disabled={capeBusy || !/^[A-Za-z0-9_]{3,16}$/.test(capeUser.trim())}>{t('Ekle')}</button>
        </form>}
      </div>}
      {!capesLoading && !capesError && <div className="skin-capes-grid" role="group" aria-label={t('Önizleme pelerini')}>
        <button type="button" className={`cape-card ${selectedCapeId === 'none' ? 'selected' : ''}`} aria-pressed={selectedCapeId === 'none'} onClick={() => chooseCape('none')}><span className="cape-card-art"><span className="cape-none" /></span><span className="cape-card-label"><span className="cape-radio" /><strong>{t('Pelerinsiz')}</strong>{activeCapeId === 'none' && officialAccount && <small>{t('Etkin')}</small>}</span></button>
        {capes.filter(cape => cape.source !== 'popular').map(cape => <div key={cape.id} className="offline-skin-item"><button type="button" className={`cape-card ${selectedCapeId === cape.id ? 'selected' : ''}`} aria-pressed={selectedCapeId === cape.id} onClick={() => chooseCape(cape.id)}><span className="cape-card-art"><CapePortrait image={cape.image} /></span><span className="cape-card-label"><span className="cape-radio" /><strong>{cape.name}</strong>{cape.active && <small>{t('Etkin')}</small>}</span></button>
          {cape.source === 'custom' && <><button type="button" className="offline-skin-remove" disabled={capeBusy} aria-label={`${cape.name} — ${t('Pelerini sil')}`} title={t('Pelerini sil')} onClick={() => setCapeRemoveId(cape.id)}><Trash2 size={14} /></button>
            {capeRemoveId === cape.id && <div className="offline-skin-confirm" role="alertdialog" aria-label={t('Pelerin silinsin mi?')} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setCapeRemoveId(null) } }}><strong>{t('Pelerin silinsin mi?')}</strong><span>{cape.name}</span><div><button type="button" autoFocus disabled={capeBusy} onClick={() => setCapeRemoveId(null)}>{t('Vazgeç')}</button><button type="button" className="danger" disabled={capeBusy} onClick={() => void runCape('remove', () => window.launcher.removeOfflineCape(accountId, cape.id), t('Pelerin silindi.')).then(() => setCapeRemoveId(null))}>{t('Sil')}</button></div></div>}</>}
        </div>)}
      </div>}
      {!capesLoading && !capesError && capes.some(cape => cape.source === 'popular') && <>
        <div className="skin-capes-subheading"><h4>{t('Popüler pelerinler')}</h4></div>
        <div className="skin-capes-grid" role="group" aria-label={t('Popüler pelerinler')}>{capes.filter(cape => cape.source === 'popular').map(cape => <button type="button" key={cape.id} className={`cape-card ${selectedCapeId === cape.id ? 'selected' : ''}`} aria-pressed={selectedCapeId === cape.id} onClick={() => chooseCape(cape.id)}><span className="cape-card-art"><CapePortrait image={cape.image} /></span><span className="cape-card-label"><span className="cape-radio" /><strong>{cape.name}</strong></span></button>)}</div>
      </>}
      {(capesLoading || capesError) && <p className="skin-capes-empty">{capesLoading ? t('Pelerinler aranıyor...') : t('Pelerinler şu anda alınamadı.')}</p>}
      {!capesLoading && !capesError && !capes.length && !officialAccount && <p className="skin-capes-empty">{t('Bu oyuncu için pelerin bulunamadı.')}</p>}
      {!officialAccount && capes.length > 0 && <p className="skin-capes-note">{t('Seçtiğin pelerin oyun açılırken uygulanır. “Pelerinsiz” seçiliyse oyunda pelerin görünmez.')}</p>}
    </div>}
    </div>
  </div>
}
