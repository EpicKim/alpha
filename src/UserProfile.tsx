import { t } from './locale'
import { useRef, useState, useSyncExternalStore } from 'react'
import { getPreference, setPreference, subscribePreferences } from './client-preferences'
import './user-profile.css'

const avatarKey = 'alpha.user-avatar'
function readAvatar() { return getPreference(avatarKey) }

export function UserAvatar() {
  const avatar = useSyncExternalStore(subscribePreferences, readAvatar)
  return <span className="user-avatar" aria-hidden="true">{avatar ? <img src={avatar} alt="" /> : t('我', 'Me')}</span>
}

export function UserProfile() {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  async function upload(file: File) {
    setError('')
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      setError(t('请选择 PNG、JPEG、WebP 或 GIF 图片。', 'Choose a PNG, JPEG, WebP, or GIF image.'))
      return
    }
    setBusy(true)
    const url = URL.createObjectURL(file)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 256
      const context = canvas.getContext('2d')!
      const side = Math.min(image.naturalWidth, image.naturalHeight)
      context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 256, 256)
      await setPreference(avatarKey, canvas.toDataURL('image/png'))
    } catch {
      setError(t('头像保存失败，请换一张图片重试。', 'Could not save your avatar. Try a different image.'))
    } finally {
      URL.revokeObjectURL(url)
      setBusy(false)
    }
  }
  return <section className="surface" aria-label={t('个人资料', 'Profile')}>
    <header className="panel-heading"><h2>{t('个人资料', 'Profile')}</h2></header>
      <div className="user-profile-content">
        <UserAvatar />
        <button type="button" className="btn" disabled={busy} onClick={() => picker.current?.click()}>{busy ? t('正在保存…', 'Saving…') : t('更换头像', 'Change avatar')}</button>
        <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" aria-label={t('上传我的头像', 'Upload my avatar')} onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void upload(file)
        }} />
        {error && <p role="alert">{error}</p>}
      </div>
  </section>
}
