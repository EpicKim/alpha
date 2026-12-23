import { clarificationMarkers } from './clarification.js'

export interface AssistantText {
  write(delta: string): void
  end(): void
}

// A stream chunk or a clipped preview can end in the middle of a credential.
function credentialOverlap(text: string, keys: ReadonlySet<string>) {
  let overlap = 0
  for (const key of keys) {
    let length = Math.min(text.length, key.length - 1)
    while (length > overlap && !text.endsWith(key.slice(0, length))) length--
    overlap = Math.max(overlap, length)
  }
  return overlap
}

export function redactKeys(text: string, keys: ReadonlySet<string>, truncated = false) {
  for (const key of keys) if (key) text = text.replaceAll(key, '[已隐藏凭据]')
  const overlap = truncated ? credentialOverlap(text, keys) : 0
  return overlap ? text.slice(0, -overlap) + '[已隐藏凭据]' : text
}

const thinkingLimit = 16384

export function thinkingPreview(keys: ReadonlySet<string>) {
  let tail = ''
  const clip = (text: string) => {
    if (text.length <= thinkingLimit) return text
    // Copy the suffix so a small preview cannot retain a large provider string.
    return Buffer.from(text.slice(-thinkingLimit).replace(/^[\uDC00-\uDFFF]/, '')).toString()
  }
  // Mask split credentials before discarding any part of the stream.
  const stream = assistantText(delta => {
    tail += delta
    if (tail.length > thinkingLimit * 2) tail = clip(tail)
  }, false, false, keys)
  return {
    write: stream.write,
    current: () => clip(tail).trim(),
    end(content: string) {
      stream.end()
      // Some providers only supply the authoritative text in the end event.
      const summary = clip(content.trim() ? redactKeys(content, keys) : tail).trim()
      tail = ''
      return summary
    },
  }
}

// The first line can be a clarification request, and loop reports finish with
// a control line. Hold only ambiguous prefixes while emitting ordinary prose.
export function assistantText(
  emit: (delta: string) => void, clarify: boolean, loopReport: boolean, secret: string | ReadonlySet<string> = '',
): AssistantText {
  const secrets = typeof secret === 'string' ? new Set(secret ? [secret] : []) : secret
  let credentialPrefix = ''
  let firstLine = clarify
  let question = false
  let lineStart = true
  let pending = ''
  let printedBlock = false
  let printedAny = false

  function publish(text: string) {
    if (!text) return
    emit((printedAny && !printedBlock ? '\n\n' : '') + text)
    printedAny = true
    printedBlock = true
  }

  function processText(text: string, ending = false) {
    if (question) return
    let value = pending + text
    pending = ''
    if (firstLine) {
      const trimmed = value.trimStart()
      const first = trimmed.split('\n', 1)[0].trimEnd()
      if (clarificationMarkers.includes(first) && (trimmed.includes('\n') || ending)) {
        question = true
        return
      }
      if (!ending && !trimmed.includes('\n') && clarificationMarkers.some(marker => marker.startsWith(first))) {
        pending = value
        return
      }
      firstLine = false
    }
    if (loopReport) {
      // Keep a possible trailing control line until it is disambiguated.
      const meaningful = value.trimEnd()
      const lineIndex = meaningful.lastIndexOf('\n') + 1
      const lastLine = meaningful.slice(lineIndex)
      if ((lineIndex > 0 || lineStart) && (['ALPHA_REMAINING=', 'GOAT_REMAINING='].some(marker => marker.startsWith(lastLine)) || /^(?:ALPHA|GOAT)_REMAINING=\d+$/.test(lastLine))) {
        const candidate = value.slice(lineIndex)
        if (!ending) pending = candidate
        if (!ending || /^(?:ALPHA|GOAT)_REMAINING=(0|[1-9]\d*)$/.test(candidate.trimEnd())) value = value.slice(0, lineIndex)
      }
      if (value) lineStart = value.endsWith('\n')
    }
    publish(value)
  }

  return {
    write(delta) {
      if (!delta) return
      const redacted = redactKeys(credentialPrefix + delta, secrets)
      // Release safe characters immediately, retaining a suffix that could
      // become the credential when the next provider event arrives.
      const overlap = credentialOverlap(redacted, secrets)
      credentialPrefix = redacted.slice(redacted.length - overlap)
      processText(redacted.slice(0, redacted.length - overlap))
    },
    end() {
      processText(credentialPrefix, true)
      credentialPrefix = ''
      pending = ''
      printedBlock = false
      question = false
      firstLine = clarify
      lineStart = true
    },
  }
}
