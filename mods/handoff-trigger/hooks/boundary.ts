// Pure helpers for the turn-boundary handoff. No $ in this file: the loader
// follows $ only inside the hook's own file (idle.ts).

// At or past this share of the compaction window a granted turn end hands off.
export const BOUNDARY_SHARE = 0.6
// Hands-free continues per person prompt on the boundary path.
export const CHAIN_MAX = 6

const GRANTS_HEADING = '## Standing grants'
// The handoff skill writes "nothing" when there are no grants; real files
// also say `- "Nothing."` or `nothing. The export was a one-off request`.
// Other ways to write no grant count too (`No standing grants.`, `N/A`,
// `Not granted.`). A grant that opens with "No" reads as none: a missed grant
// costs a question, a wrongly read one runs /clear and continues unasked.
const NO_GRANT = /^(nothing|none|no|not|n\/a)\b/
const BULLET = /^[-*+]\s+/
const MARKUP = /["'`“”*_()]/g
const WORD = /[\p{L}\p{N}]/u

// `Grants file: <path>` as the first grant line points at the chain's grants file.
const POINTER = /^\**grants file:\**\s*`?([^\s`]+)/i

// The first non-blank line under `## Standing grants`, bullet removed;
// undefined for a missing heading or an empty section.
function firstGrantLine(handoffText: string): string | undefined {
  const lines = handoffText.split(/\r?\n/)
  const start = lines.indexOf(GRANTS_HEADING)
  if (start === -1) return undefined

  const after = lines.slice(start + 1)
  const nextHeading = after.findIndex((line) => line.startsWith('## '))
  const end = nextHeading === -1 ? after.length : nextHeading
  const section = after.slice(0, end)
  const trimmed = section.map((line) => line.trim())
  const first = trimmed.find((line) => line !== '')
  if (first === undefined) return undefined

  return first.replace(BULLET, '')
}

// The path a `Grants file:` first grant line names, else undefined.
export function grantsPointer(handoffText: string): string | undefined {
  const first = firstGrantLine(handoffText)
  const match = first === undefined ? null : POINTER.exec(first)

  return match?.[1]
}

// Granted when the first non-blank line under `## Standing grants` holds a
// letter or digit and is not a no-grant line. A missing heading or an empty
// section is not. A `Grants file:` pointer is granted only when grantsText,
// the file it names, holds a non-blank line: a missing or empty file is none.
export function isGranted(handoffText: string, grantsText?: string): boolean {
  const unbulleted = firstGrantLine(handoffText)
  if (unbulleted === undefined) return false

  const isPointer = POINTER.test(unbulleted)
  if (isPointer) return grantsText !== undefined && grantsText.trim() !== ''

  const unmarked = unbulleted.replace(MARKUP, '')
  const lowered = unmarked.toLowerCase()
  const bare = lowered.trim()
  const hasWord = WORD.test(bare)
  const isNoGrant = NO_GRANT.test(bare)

  return hasWord && !isNoGrant
}

// tokens over the compaction window: autoCompactWindow when it is a positive
// number, else the model window. 0 when there is no usable window.
export function fillShare(tokens: number | undefined, modelWindow: number | undefined, autoCompactWindow: unknown): number {
  const isCompactWindow = typeof autoCompactWindow === 'number' && autoCompactWindow > 0
  const window = isCompactWindow ? autoCompactWindow : modelWindow
  const isUsableWindow = window !== undefined && window > 0
  if (!isUsableWindow) return 0

  const used = tokens ?? 0

  return used / window
}
