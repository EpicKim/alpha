import { t } from './locale'
import { useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { desktopAccessLevel, fileLabels, type FileDecision, type FileQuestion } from '../shared/file-access'
import { api } from './workspace'
import { dismissDialog } from './dialog-motion'
import { permissionText } from './permission-text'

export function FileAccessDialog({ chat, question, specialist }: { chat: string; question: FileQuestion; specialist?: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  async function answer(choice: FileDecision) {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await api((specialist ? '/runs/' : '/manager/chats/') + encodeURIComponent(chat) + '/file-access', 'POST', { ...question, choice })
      dismissDialog(dialog.current, () => dialog.current?.close())
    } catch (err) { submitting.current = false; setError((err as Error).message); setBusy(false) }
  }
  const desktop = question.operation === 'desktop_access'
  const screen = question.desktopScope === 'screen'
  const singleUse = desktop && (question.desktopScope || desktopAccessLevel(question.target) === 'once')
  const escalated = question.sandboxPermissions === 'danger-full-access'
  const choices: [FileDecision, string][] = desktop
    ? [['deny', t('拒绝', 'Deny')], ['once', t('仅此一次', 'Just once')], ['session', t('本会话', 'This session')], ['always', t('始终允许', 'Always allow')]]
    : escalated
      ? [['deny', t('拒绝', 'Deny')], ['once', t('允许一次', 'Allow once')], ['always', t('总是允许此命令', 'Always allow this command')]]
      : [['deny', t('拒绝', 'Deny')], ['once', t('允许一次', 'Allow once')], ['always', t('总是允许', 'Always allow')]]
  if (singleUse) choices.splice(2)
  const actor = specialist || 'alpha'
  const action = screen ? t('截取整个屏幕', 'capture the entire screen') : question.background ? t('启动后台终端', 'start a background terminal') : t(fileLabels[question.operation], {
    read_file: 'read a file', write_file: 'write a file', edit_file: 'edit a file', run_terminal: 'run a terminal command', desktop_access: 'control a desktop app',
  }[question.operation])
  const scope = specialist ? t('本次运行', 'this run') : t('本对话', 'this chat')
  const mode = question.background ? t('后台', 'background') : t('前台', 'foreground')
  const access = question.operation === 'write_file' || question.operation === 'edit_file' ? t('写入和编辑', 'write and edit') : t('读取', 'read')
  const target = permissionText(question.target)
  return <dialog className="file-access-dialog" ref={dialog} aria-labelledby="file-access-title" onCancel={event => { event.preventDefault(); event.stopPropagation(); void answer('deny') }}>
    <header className="access-heading"><ShieldCheck size={20} aria-hidden="true" /><h3 id="file-access-title">{t(`允许 ${actor} ${action}？`, `Allow ${actor} to ${action}?`)}</h3></header>
    <div className="access-details">
    {desktop ? <>
      {!screen && <><p>{t('目标应用', 'Target application')}</p><code dir="ltr">{target}</code></>}
      <p>{t('当前模型提供商：', 'Current model provider: ')}<bdi>{permissionText(question.provider)}</bdi></p>
      <p>{screen ? t('当前屏幕上所有可见内容将发送给上述提供商。仅截图一次，不授权输入。', 'Everything visible on this screen will be sent to this provider. One screenshot only, no input.') : t(`允许后，${actor} 可启动该应用、查看并操作其窗口，窗口截图会发送给上述提供商。请先移开敏感内容。`, `If allowed, ${actor} can launch this app and view and control its windows. Screenshots will be sent to the provider listed above. Move sensitive content out of view first.`)}</p>
      {!screen && <p>{question.desktopScope === 'transient' ? t('本次操作会短暂切到前台，完成后恢复焦点。', 'This action briefly brings the window forward and then restores focus.')
        : question.desktopScope === 'persistent' ? t('该窗口将切到前台并保持置前。', 'This window will come to the front and stay there.')
        : singleUse ? t('此应用仅支持单次授权。', 'This app requires one-time approval.') : t('「本会话」在 Alpha 重启前有效，对所有对话生效；「始终允许」保存在本机，可在设置中撤销。', '“This session” applies to all chats until Alpha restarts. “Always allow” is saved locally and can be revoked in Settings.')}</p>}
    </> : question.operation === 'run_terminal' ? <>
      <p>{t('工作目录 ', 'Working directory ')}<bdi>{target}</bdi></p>
      <code dir="ltr">{permissionText(question.command ?? '')}</code>
      {escalated
        ? <p>{t('命令将在沙箱外执行，以本机用户权限访问所有文件、网络和进程。', 'The command will run outside the sandbox with access to all files, networks, and processes as the local user. ')}{question.justification && <>{t('原因：', 'Reason: ')}<bdi>{permissionText(question.justification)}</bdi>{t('。', '. ')}</>}{question.background && t('后台任务会在本轮结束后继续运行。', 'The background task will continue after this turn ends. ')}</p>
        : <p>{question.windowsHostTerminal ? t('PowerShell 将以 Alpha 服务账户的权限在本机执行，可访问工作区外的文件和本机服务。', 'PowerShell will run locally as the Alpha service account and can access files outside the workspace and local services. ') : t('命令可写入工作区、临时目录和已授权的目录。', 'The command can write to the workspace, temporary directory, and authorized directories. ')}{question.background && t('后台任务会在本轮结束后继续运行。', 'The background task will continue after this turn ends. ')}{t(`「总是允许」允许${scope}在此目录重复执行这条${mode}命令，并保存在本机。`, `“Always allow” lets ${scope} repeat this ${mode} command in this directory. The permission is saved locally.`)}</p>}
    </> : <>
      <code dir="ltr">{target}</code>
      {question.directory && question.directory !== question.target && <p>{t('授权目录 ', 'Authorized directory ')}<bdi>{permissionText(question.directory)}</bdi></p>}
      <p>{t(`「总是允许」将允许${scope}${access}此目录及其子目录中的内容，并保存在本机，可在设置中撤销。`, `“Always allow” lets ${scope} ${access} files in this directory and its subdirectories. The permission is saved locally and can be revoked in Settings.`)}</p>
    </>}
    {error && <p role="alert">{error}</p>}
    </div>
    <footer>{choices.map(([choice, label]) => <button type="button" className={choice === 'once' ? 'btn primary' : 'btn'} autoFocus={choice === 'deny'} disabled={busy} key={choice} onClick={() => void answer(choice)}>{label}</button>)}</footer>
  </dialog>
}
