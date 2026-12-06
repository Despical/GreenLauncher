import { useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, ChevronRight, FileArchive, LoaderCircle, UsersRound } from 'lucide-react'
import type { LauncherProfile, LauncherState } from '../../shared/types'
import { diagnoseError } from '../../shared/errors'
import { AccountAvatar, AccountDialog } from './AccountControls'
import { ProfileIcon } from './ProfileIcon'

type Translate = (source: string, values?: Record<string, string | number>) => string

export function ProfileImportMenu({ x, y, t, onFile, onAccount, onClose }: { x: number; y: number; t: Translate; onFile: () => void; onAccount: () => void; onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) onClose() }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
      const buttons = [...root.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []]
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      event.preventDefault()
      buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
    }
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key)
    root.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [])
  return <div ref={root} className="version-context-menu profile-import-menu" role="menu" aria-label={t('İçe aktar')} style={{ left: Math.max(10, Math.min(window.innerWidth - 290, x)), top: y }}>
    <button type="button" role="menuitem" onClick={() => { onClose(); onFile() }}><FileArchive size={16} /><span><strong>{t('Profil dosyasından')}</strong><small>{t('.glprofile veya .mrpack dosyası seç')}</small></span></button>
    <button type="button" role="menuitem" onClick={() => { onClose(); onAccount() }}><UsersRound size={16} /><span><strong>{t('Başka bir hesaptan')}</strong><small>{t('Diğer hesaplarındaki profilleri kopyala')}</small></span></button>
  </div>
}

export function AccountProfileImportDialog({ state, t, onClose, onImported, onNotice }: { state: LauncherState; t: Translate; onClose: () => void; onImported: (result: { state: LauncherState; profileId: string }) => void; onNotice: (message: string) => void }) {
  const [accountId, setAccountId] = useState<string | null>(null)
  const [profiles, setProfiles] = useState<LauncherProfile[] | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [pending, setPending] = useState(false)
  const accounts = state.accounts.filter(item => item.id !== state.selectedAccountId)
  const source = accounts.find(item => item.id === accountId)
  useEffect(() => {
    if (!accountId) return
    let cancelled = false
    setProfiles(null); setSelected([])
    window.launcher.getAccountProfiles(accountId).then(items => { if (!cancelled) setProfiles(items) }).catch(error => { if (!cancelled) { setProfiles([]); onNotice(t(diagnoseError(error).message)) } })
    return () => { cancelled = true }
  }, [accountId])
  const submit = async () => {
    if (!selected.length || pending) return
    setPending(true)
    const failed: string[] = []
    // Large profiles are copied one at a time to keep disk and memory use predictable.
    for (const id of selected) {
      try { onImported(await window.launcher.importProfileFromAccount(id)) }
      catch (error) { failed.push(id); onNotice(t(diagnoseError(error).message)) }
    }
    if (failed.length) { setSelected(failed); setPending(false) } else onClose()
  }
  return <AccountDialog title={t('Başka bir hesaptan içe aktar')} description={source ? t('Kopyalamak istediğin profilleri seç.') : t('Profillerini almak istediğin hesabı seç.')} closeLabel={t('Kapat')} onClose={onClose} locked={pending} className="import-profile-dialog">
    {!source ? <div className="import-account-list">{accounts.length ? accounts.map(item => <button type="button" key={item.id} onClick={() => setAccountId(item.id)}><AccountAvatar account={item} /><span className="account-identity"><strong>{item.name}</strong><small>{item.kind === 'offline' ? t('Çevrimdışı hesap') : t('Microsoft hesabı')}</small></span><ChevronRight size={16} /></button>) : <p className="skin-capes-empty">{t('Başka hesap bulunamadı.')}</p>}</div>
      : <>
        <div className="import-source-row"><AccountAvatar account={source} /><span className="account-identity"><strong>{source.name}</strong><small>{profiles ? `${profiles.length} ${t('profil')}` : t('Yükleniyor...')}</small></span><button type="button" disabled={pending} onClick={() => setAccountId(null)}>{t('Hesabı değiştir')}</button></div>
        {profiles === null ? <p className="skin-capes-empty"><LoaderCircle size={16} className="spin" /> {t('Yükleniyor...')}</p> : profiles.length ? <div className="skin-capes-grid import-profile-grid" role="group" aria-label={t('Profiller')}>{profiles.map(item => <button type="button" key={item.id} className={`cape-card ${selected.includes(item.id) ? 'selected' : ''}`} aria-pressed={selected.includes(item.id)} disabled={pending} onClick={() => setSelected(current => current.includes(item.id) ? current.filter(id => id !== item.id) : [...current, item.id])}><span className="cape-card-art"><span className="import-profile-icon"><ProfileIcon profile={item} /></span></span><span className="cape-card-label"><span className="cape-radio" /><strong>{item.name}</strong></span></button>)}</div> : <p className="skin-capes-empty">{t('Bu hesapta profil yok.')}</p>}
        <p className="import-profile-note">{t('Profil dosyalarıyla birlikte kopyalanır; asıl profil değişmez.')}</p>
        <div className="account-dialog-footer"><button type="button" className="account-cancel-button" disabled={pending} onClick={onClose}>{t('Vazgeç')}</button><button type="button" className="account-create-button" disabled={!selected.length || pending} onClick={() => void submit()}>{pending ? <LoaderCircle size={17} className="spin" /> : <ArrowDownToLine size={17} />}{selected.length > 1 ? `${t('İçe aktar')} (${selected.length})` : t('İçe aktar')}</button></div>
      </>}
  </AccountDialog>
}
