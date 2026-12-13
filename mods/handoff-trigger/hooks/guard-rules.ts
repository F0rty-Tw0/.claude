// Pure rules for the grant guard (guard.ts). No $ in this file: the loader
// follows $ only inside the hook's own file.

// Nobody has typed for this long: the person is away and the grant decides.
export const LIVE_MS = 15 * 60_000
// How much of a reply's end a question must sit in.
const TAIL_CHARS = 800

// Words for an act outside the repo, public or costly: rule 3a still asks first.
export const OUTWARD = /\b(push|force|release|publish|deploy|prs?|pull requests?|merge[^".?]*\b(in)?to (main|master)|reset --hard|(install|i|add) +(-g|--global)|reply to|upload\w*|overwrite\w*|(curl|wget)\b[^|"]*\| *(sudo +)?\w*sh|api[ _-]?keys?|github|(review|issue) comments?|tag|spend|pay|purchase|billing|credits?|subscription|sudo|rm -rf|delete|remove|drop|migrat\w*|production|prod|secret|token|credential|password|email|post|send|someone else'?s|other(s'|'s)? repo)\b/i
const SAY_GO = /\bsay go\b/i
const RECOMMENDED = '(Recommended)'

export const DENY_TEXT = 'grant-guard: a standing grant is in force and nobody has typed for 15 min. Decide per AGENTS.md 3a and log it in decisions.md with the tag [grant-guard]. A product call goes to Blocked in the morning report; keep working on the rest.'
export const STOP_TEXT = 'grant-guard: this turn ends on a question under a standing grant with nobody typing for 15 min. Decide per AGENTS.md 3a and log it in decisions.md with the tag [grant-guard], or put a product call under Blocked in the morning report, then continue with the rest. If every open item needs the user, end the turn again with that list.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isRecommended(option: unknown): boolean {
  const label = isRecord(option) ? option.label : undefined

  return typeof label === 'string' && label.includes(RECOMMENDED)
}

function hasRecommended(question: unknown): boolean {
  const options = isRecord(question) ? question.options : undefined
  if (!Array.isArray(options)) return false

  return options.some(isRecommended)
}

// An AskUserQuestion whose every question has a Recommended option and that
// names nothing outward. Anything malformed is not routine: the ask goes through.
export function isRoutineAsk(questions: unknown): boolean {
  const isList = Array.isArray(questions) && questions.length > 0
  if (!isList) return false

  const isAllRecommended = questions.every(hasRecommended)
  const isOutward = OUTWARD.test(JSON.stringify(questions))

  return isAllRecommended && !isOutward
}

// A reply that ends asking the person (❓ or "say go" in its tail) about
// nothing outward.
export function isQuestionEnd(text: string | undefined): boolean {
  if (text === undefined) return false

  const tail = text.slice(-TAIL_CHARS)
  const isQuestion = tail.includes('❓') || SAY_GO.test(tail)
  const isOutward = OUTWARD.test(tail)

  return isQuestion && !isOutward
}
