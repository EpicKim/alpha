import { t } from './locale'
export function DiffPatch({ patch, path, wrap = false }: { patch: string; path?: string; wrap?: boolean }) {
  return <pre className="git-patch" data-wrap={wrap || /\.txt$/i.test(path ?? '')} tabIndex={0} aria-label={t('差异正文', 'Diff content')}><code>{patch.split('\n').map((line, i) => {
    const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : 'context'
    const marked = kind === 'add' || kind === 'del'
    return <span key={i} data-kind={kind}>{marked && <b>{kind === 'del' ? '−' : '+'}</b>}{marked ? line.slice(1) : line}{'\n'}</span>
  })}</code></pre>
}
