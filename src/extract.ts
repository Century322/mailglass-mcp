/**
 * Ad-hoc regex field extraction, mirroring the hosted MCP extract_fields tool:
 * apply each named regex to the message body and return the first capture
 * group (or full match), trimmed and capped at 256 chars. Fields that do
 * not match are absent from the result.
 */

export const MAX_FIELDS = 8
export const MAX_FIELD_NAME = 32
export const MAX_PATTERN = 256
export const MAX_BODY_CHARS = 128 * 1024
export const MAX_VALUE_CHARS = 256

const FIELD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/

/**
 * Heuristic guard against catastrophic-backtracking patterns: reject a
 * quantified group whose contents already contain an unbounded quantifier,
 * e.g. (a+)+ or (?:a|b*)*. Same intent as the hosted service's check.
 */
export function hasNestedQuantifier(source: string): boolean {
  const stack: boolean[] = [] // per open group: does its content contain a quantifier?
  let prevAtom = false
  let lastClosedHasQuant = false
  let i = 0
  const markQuant = () => {
    if (stack.length > 0) stack[stack.length - 1] = true
  }
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      i += 2
      prevAtom = true
      lastClosedHasQuant = false
      continue
    }
    if (ch === '[') {
      i++
      if (source[i] === '^') i++
      if (source[i] === ']') i++
      while (i < source.length && source[i] !== ']') {
        if (source[i] === '\\') i++
        i++
      }
      i++
      prevAtom = true
      lastClosedHasQuant = false
      continue
    }
    if (ch === '(') {
      stack.push(false)
      prevAtom = false
      lastClosedHasQuant = false
      i++
      continue
    }
    if (ch === ')') {
      const inner = stack.pop() ?? false
      if (inner) markQuant()
      lastClosedHasQuant = inner
      prevAtom = true
      i++
      continue
    }
    if (ch === '+' || ch === '*') {
      if (prevAtom && lastClosedHasQuant) return true
      markQuant()
      // lazy marker ? after a quantifier is handled below as non-quantifier
      prevAtom = false
      lastClosedHasQuant = false
      i++
      continue
    }
    if (ch === '?') {
      if (!prevAtom) {
        // group prefix (?: (?= (?! (?<= (?<! (?<name> — not a quantifier
        i++
        continue
      }
      if (lastClosedHasQuant) return true
      markQuant()
      prevAtom = false
      lastClosedHasQuant = false
      i++
      continue
    }
    if (ch === '{') {
      const m = /^\{\d+(,\d*)?\}/.exec(source.slice(i))
      if (m && prevAtom) {
        const unbounded = m[1] === ',' || m[1] === undefined ? m[0].includes(',') && !/\{\d+,\d+\}/.test(m[0]) : false
        if (lastClosedHasQuant && (unbounded || m[0].includes(','))) return true
        markQuant()
        prevAtom = false
        lastClosedHasQuant = false
        i += m[0].length
        continue
      }
      prevAtom = true
      lastClosedHasQuant = false
      i++
      continue
    }
    prevAtom = true
    lastClosedHasQuant = false
    i++
  }
  return false
}

export function validateFields(fields: Record<string, string>): Array<{ name: string; re: RegExp }> {
  const entries = Object.entries(fields)
  if (entries.length < 1) throw new Error('At least one field is required')
  if (entries.length > MAX_FIELDS) throw new Error(`At most ${MAX_FIELDS} fields per call`)
  return entries.map(([name, source]) => {
    if (name.length > MAX_FIELD_NAME || !FIELD_NAME_RE.test(name)) {
      throw new Error(`Invalid field name "${name}": use letters, digits and underscores, starting with a letter`)
    }
    if (typeof source !== 'string' || source.trim().length < 1 || source.length > MAX_PATTERN) {
      throw new Error(`Invalid pattern for field "${name}": 1-${MAX_PATTERN} characters required`)
    }
    if (hasNestedQuantifier(source)) {
      throw new Error(
        `Regex for field "${name}" uses a nested quantifier (e.g. (a+)+) that can hang the matcher — simplify the pattern`,
      )
    }
    let re: RegExp
    try {
      re = new RegExp(source)
    } catch (err) {
      throw new Error(`Invalid regex for field "${name}": ${err instanceof Error ? err.message : String(err)}`)
    }
    return { name, re }
  })
}

export function applyFields(
  compiled: Array<{ name: string; re: RegExp }>,
  body: string,
): Record<string, string> {
  const text = body.length > MAX_BODY_CHARS ? body.slice(0, MAX_BODY_CHARS) : body
  const out: Record<string, string> = {}
  for (const field of compiled) {
    if (field.name in out) continue
    const m = field.re.exec(text)
    if (m) out[field.name] = (m[1] ?? m[0]).trim().slice(0, MAX_VALUE_CHARS)
  }
  return out
}

/** Small HTML-to-text stripper for message bodies (good enough for regex extraction). */
export function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
}
