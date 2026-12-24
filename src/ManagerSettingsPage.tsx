import { useEffect, useState, useSyncExternalStore } from 'react'
import { getPreference, setPreference, subscribePreferences } from './client-preferences'
import { getLanguage, setLanguage, t } from './locale'
import { Languages, Cable, GitCommitHorizontal, ShieldCheck, Trash2 } from 'lucide-react'
import type { ComputerUsePermissions, ComputerUseSettingsTarget, ManagerPermissions } from '../shared/file-access'
import type { ChatCleanupSettings } from '../shared/manager'
import { RtkSettings } from './RtkSettings'
import { McpSettings } from './McpSettings'
import { api } from './workspace'
import { GrantedAccess } from './GrantedAccess'
import { readCommitOption, saveCommitOption } from './commit-preference'
import { commitLabels, displayLanguages, replyLanguage, replyLanguageKey, replyLanguages, type CommitOption, type ReplyLanguage } from '../shared/alpha-settings'
import './manager-skills.css'

const sections = () => [
  { id: 'mcp', panel: 'mcp-settings', label: 'MCP', icon: Cable },
  { id: 'permissions', panel: 'permission-settings', label: t('权限', 'Permissions'), icon: ShieldCheck },
  { id: 'commit', panel: 'commit-settings', label: t('开发', 'Development'), icon: GitCommitHorizontal },
  { id: 'language', panel: 'language-settings', label: t('语言', 'Language'), icon: Languages },
  { id: 'cleanup', panel: 'chat-cleanup-settings', label: t('会话', 'Chats'), icon: Trash2 },
] as const

function CommitSwitch({ option }: { option: CommitOption }) {
  const [zh, en] = commitLabels[option]
  const enabled = useSyncExternalStore(subscribePreferences, () => readCommitOption(option))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  async function toggle() {
    setSaving(true)
    setError('')
    try {
      await saveCommitOption(option, !enabled)
    } catch { setError(t('无法保存开发偏好，请重试。', 'Could not save development preferences. Please try again.')) }
    finally { setSaving(false) }
  }
  return <>
    <div className="commit-option"><span>{t(zh, en)}</span>
      <button type="button" className="skill-switch" role="switch" aria-label={t(zh, en)} aria-checked={enabled} disabled={saving} onClick={toggle}>
        <span>{enabled ? t('已启用', 'On') : t('已关闭', 'Off')}</span><span className="skill-track" aria-hidden="true" />
      </button>
    </div>
    {error && <p role="alert" className="form-error">{error}</p>}
  </>
}

function CommitSettings() {
  return <section className="surface" aria-label={t('开发设置', 'Development settings')}>
    <header className="panel-heading"><h2>{t('开发设置', 'Development settings')}</h2></header>
    {(Object.keys(commitLabels) as CommitOption[]).map(option => <CommitSwitch key={option} option={option} />)}
  </section>
}

function PermissionSettings() {
  const [settings, setSettings] = useState<ManagerPermissions>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const url = '/manager/settings/permissions'

  useEffect(() => {
    let active = true
    void api<ManagerPermissions>(url).then(value => {
      if (active) setSettings(value)
    }).catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [url])

  async function save(change: Pick<ManagerPermissions, 'mode'> | { windowsHostTerminal: boolean }) {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      setSettings(await api<ManagerPermissions>(url, 'PUT', change))
    } catch (err) { setError((err as Error).message) }
    finally { setSaving(false) }
  }

  return <>
    <section className="surface permission-settings" aria-label={t('alpha 权限', 'Alpha permissions')}>
      <div className="panel-heading">
        <h2>{t('alpha 权限', 'Alpha permissions')}</h2>
        <div className="permission-options" role="group" aria-label={t('权限模式', 'Permission mode')}>
          {(['ask', 'yolo'] as const).map(value => <button type="button" key={value}
            aria-pressed={settings?.mode === value} className={settings?.mode === value ? 'selected' : ''}
            disabled={!settings || saving} onClick={() => { if (settings?.mode !== value) void save({ mode: value }) }}>{value === 'ask' ? 'Ask' : 'YOLO'}</button>)}
        </div>
      </div>
      <div className="permission-notes">
        <p>{t('Ask 会在访问未授权的工作区外目录或执行新命令前询问。YOLO 会自动允许这些操作。桌面操作始终逐应用授权。', 'Ask requests approval before accessing unapproved directories outside the workspace or running new commands. YOLO allows these actions automatically. Desktop access always requires approval for each app.')}</p>
        {settings?.windowsHostTerminal !== undefined ? <>
          <div className="commit-option"><span>{t('本机 PowerShell', 'Host PowerShell')}</span>
            <button type="button" role="switch" className="skill-switch" aria-label={t('本机 PowerShell', 'Host PowerShell')} aria-describedby="host-powershell-description"
              aria-checked={settings.windowsHostTerminal} disabled={saving} onClick={() => void save({ windowsHostTerminal: !settings.windowsHostTerminal })}>
              <span>{settings.windowsHostTerminal ? t('已启用', 'On') : t('已关闭', 'Off')}</span><span className="skill-track" aria-hidden="true" />
            </button>
          </div>
          <p id="host-powershell-description">{t('启用后，命令以 Alpha 服务账户的权限运行，可访问工作区外的文件和本机服务。', 'When enabled, commands run with the Alpha service account’s permissions and can access files outside the workspace and local services.')}</p>
        </> : settings && <p>{t('YOLO 直接在沙箱外运行终端命令。Ask 默认使用沙箱，命令可申请在沙箱外运行。', 'YOLO runs terminal commands outside the sandbox. Ask uses the sandbox by default and can request approval to run outside it.')}</p>}
        {(settings?.sandboxUnavailable || settings?.terminalNetwork) && <small role="status">{settings.sandboxUnavailable || settings.terminalNetwork}</small>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <GrantedAccess />
    </section>
    <ComputerUseSettings />
  </>
}

const computerUseRows = () => [
  { key: 'accessibility', label: t('辅助功能', 'Accessibility'), target: 'accessibility' },
  { key: 'screenRecording', label: t('屏幕录制', 'Screen recording'), target: 'screenRecording' },
  { key: 'postEvents', label: t('发送事件', 'Send events'), target: 'accessibility' },
] as const satisfies readonly { key: keyof Pick<ComputerUsePermissions, 'accessibility' | 'screenRecording' | 'postEvents'>; label: string; target: ComputerUseSettingsTarget }[]

function ComputerUseSettings() {
  const [settings, setSettings] = useState<ComputerUsePermissions>()
  const [error, setError] = useState('')
  const [open, setOpen] = useState<ComputerUseSettingsTarget>()
  const url = '/manager/settings/computer-use'

  useEffect(() => {
    let active = true
    const load = () => { void api<ComputerUsePermissions>(url).then(value => {
      if (active) { setSettings(value); setError('') }
    }).catch(err => { if (active) setError(err.message) }) }
    load()
    window.addEventListener('focus', load)
    return () => { active = false; window.removeEventListener('focus', load) }
  }, [url])

  async function openSettings(target: ComputerUseSettingsTarget) {
    setOpen(target)
    setError('')
    try { await api(url, 'POST', { target }) }
    catch (err) { setError((err as Error).message) }
    finally { setOpen(undefined) }
  }

  if (!settings?.supported) return null
  return <section className="surface computer-use-settings" aria-label={t('本机控制', 'Desktop control')}>
    <header className="panel-heading"><h2>{t('本机控制', 'Desktop control')}</h2></header>
    <div className="computer-use-list">
      {computerUseRows().map(row => <div className="commit-option" key={row.key}>
        <span>{row.label}</span>
        <span className={'computer-use-state' + (settings[row.key] ? ' granted' : '')}>
          {settings[row.key] ? t('已允许', 'Allowed') : <>
            <span>{t('未允许', 'Not allowed')}</span>
            <button type="button" className="btn compact" disabled={!!open} onClick={() => void openSettings(row.target)}>{t('打开设置', 'Open settings')}</button>
          </>}
        </span>
      </div>)}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}

function ChatCleanupSettingsPage() {
  const [settings, setSettings] = useState<ChatCleanupSettings>()
  const [days, setDays] = useState('7')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void api<ChatCleanupSettings>('/manager/settings/chat-cleanup').then(value => {
      setSettings(value)
      setDays(String(value.retentionDays))
    }).catch(err => setError(err.message))
  }, [])
  async function save() {
    const retentionDays = Number(days)
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
      setError(t('请输入 1 到 3650 之间的整数。', 'Enter a whole number between 1 and 3650.'))
      return
    }
    setSaving(true); setError('')
    try {
      const next = await api<ChatCleanupSettings>('/manager/settings/chat-cleanup', 'PUT', { retentionDays })
      setSettings(next); setDays(String(next.retentionDays))
    } catch (err) { setError((err as Error).message) }
    finally { setSaving(false) }
  }
  return <section id="chat-cleanup-settings" className="surface" aria-label={t('会话清理', 'Chat cleanup')}>
    <header className="panel-heading"><h2>{t('会话清理', 'Chat cleanup')}</h2></header>
    <div className="commit-option"><label htmlFor="chat-retention-days">{t('保留会话', 'Keep chats for')}</label>
      <span><input id="chat-retention-days" type="number" min="1" max="3650" step="1" value={days} disabled={saving || !settings}
        onChange={event => setDays(event.target.value)} onBlur={() => void save()} /> {t('天', 'days')}</span>
    </div>
    <p>{t('定时删除超过保留期限且未在运行的会话。默认保留一周。', 'Automatically deletes chats older than the retention period when they are not running. The default is one week.')}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}

function LanguageChoice<L extends ReplyLanguage>({ title, options, selected, save }: {
  title: string; options: readonly L[]; selected: L; save: (value: L) => Promise<unknown>
}) {
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  async function change(value: L) {
    if (value === selected || saving) return
    setSaving(true)
    setFailed(false)
    try { await save(value) }
    catch { setFailed(true) }
    finally { setSaving(false) }
  }
  return <section className="surface" aria-label={title}>
    <header className="panel-heading">
      <h2>{title}</h2>
      <div className="permission-options" role="group" aria-label={title}>
        {options.map(value => <button key={value} type="button" lang={value === 'auto' ? undefined : value}
          aria-pressed={selected === value} className={selected === value ? 'selected' : ''}
          disabled={saving} onClick={() => void change(value)}>{value === 'auto' ? t('跟随对话', 'Match conversation') : value === 'en' ? 'English' : '简体中文'}</button>)}
      </div>
    </header>
    {failed && <p role="alert" className="form-error">{t('无法保存语言设置，请重试。', 'Could not save the language. Please try again.')}</p>}
  </section>
}

function LanguageSettings({ workspace }: { workspace: string }) {
  const key = replyLanguageKey(workspace)
  const reply = useSyncExternalStore(subscribePreferences, () => replyLanguage(getPreference(key)))
  return <div id="language-settings">
    <LanguageChoice title={t('界面语言', 'Display language')} options={displayLanguages} selected={getLanguage()} save={setLanguage} />
    <LanguageChoice title={t('当前 Agent 的回复语言', 'Current agent reply language')} options={replyLanguages} selected={reply} save={value => setPreference(key, value)} />
  </div>
}

export function ManagerSettingsPage({ initialSection, workspace }: { initialSection: 'permissions' | 'mcp'; workspace: string }) {
  const [section, setSection] = useState<ReturnType<typeof sections>[number]['id']>(initialSection)
  return <section className="manager-settings">
    <nav className="settings-nav" aria-label={t('设置栏目', 'Settings sections')}>
      {sections().map(({ id, panel, label, icon: Icon }) => <button key={id} type="button"
        aria-controls={panel} aria-pressed={section === id} onClick={() => setSection(id)}>
        <Icon size={16} aria-hidden="true" />{label}
      </button>)}
    </nav>
    {section === 'mcp' && <div id="mcp-settings"><McpSettings /></div>}
    {section === 'language' && <LanguageSettings workspace={workspace} />}
    {section === 'permissions' && <div id="permission-settings"><PermissionSettings /></div>}
    {section === 'cleanup' && <ChatCleanupSettingsPage />}
    <div id="commit-settings" hidden={section !== 'commit'}><CommitSettings />{section === 'commit' && <RtkSettings />}</div>
  </section>
}
