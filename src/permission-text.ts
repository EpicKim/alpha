import { t } from './locale'
// Show invisible controls literally in security-sensitive values. Do not change
// the original strings sent back to the server when answering a question.
export function permissionText(value: string) {
  const invisible = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu
  if (!invisible.test(value)) return value
  return t('（含控制字符，转义显示）', '(Control characters shown as escape sequences) ') + value.replaceAll('\\', '\\\\').replace(invisible, char =>
    '\\u' + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'))
}
