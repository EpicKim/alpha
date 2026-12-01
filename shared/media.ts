export type MediaKind = 'image' | 'audio' | 'video'

const kinds: Record<string, MediaKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image', bmp: 'image', svg: 'image',
  mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', oga: 'audio', flac: 'audio', aac: 'audio',
  mp4: 'video', webm: 'video', m4v: 'video', mov: 'video', ogv: 'video',
}

export const mediaContentTypes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
  bmp: 'image/bmp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
  mp4: 'video/mp4', webm: 'video/webm', m4v: 'video/mp4', mov: 'video/quicktime', ogv: 'video/ogg',
}

/** Largest file accepted by the media route, including partial requests. */
export const mediaLimits = { bytes: 96 * 1024 * 1024 }

/** Extension of a path or URL, ignoring query strings, fragments and backslash separators. */
export function mediaExtension(value: string): string {
  let clean = value.split(/[?#]/)[0]
  try {
    clean = decodeURIComponent(clean)
  } catch {
    // A literal percent sign is valid in a local filename.
  }
  clean = clean.replace(/\\/g, '/')
  const name = clean.slice(clean.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function mediaKind(value: string): MediaKind | undefined {
  const extension = mediaExtension(value)
  return Object.hasOwn(kinds, extension) ? kinds[extension] : undefined
}

/** Markdown targets that browsers render on their own; anything else is shown as a link. */
export function isInlineMedia(value: string): boolean {
  return mediaKind(value) !== undefined
}
