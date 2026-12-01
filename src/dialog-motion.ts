// Let the backdrop and sheet finish together before React removes the dialog.
export function dismissDialog(dialog: HTMLDialogElement | null, after: () => void) {
  if (!dialog?.open) return after()
  if (dialog.hasAttribute('data-leaving')) return
  dialog.setAttribute('data-leaving', '')
  const transitions = dialog.getAnimations().filter(animation => animation instanceof CSSTransition)
  if (!transitions.length) {
    dialog.removeAttribute('data-leaving')
    after()
    return
  }
  dialog.inert = true
  void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
    if (!dialog.isConnected) return
    dialog.inert = false
    dialog.removeAttribute('data-leaving')
    after()
  })
}
