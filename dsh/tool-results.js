// Consume canonical DSH result values, never parse model-visible success/error prose.
export function shellSucceeded(result) {
  const v = result.value
  return result.isError === false && v?.kind === 'foreground' && v.exitCode === 0 &&
    v.signal === null && v.aborted === false && v.timedOut === false && v.stopped === undefined &&
    !v.sandbox?.denied && !v.sandbox?.runnerFailed
}

export function permissionDenied(exec, result) {
  if (!result.isError) return exec.name === 'bash' && result.value?.kind === 'foreground' &&
    result.value.sandbox?.denied === true && !result.value.sandbox.runnerFailed
  const info = result.error?.info
  return (info?.name === 'ApprovalError' && ['APPROVAL_REJECTED', 'APPROVAL_UNAVAILABLE'].includes(info.code)) ||
    (info?.name === 'SandboxEscalationError' && ['SANDBOX_ESCALATION_REJECTED', 'SANDBOX_ESCALATION_UNAVAILABLE'].includes(info.code)) ||
    (info?.name === 'FsError' && info.code === 'FS_SANDBOX_DENIED')
}

// Only an actual answer may grant a founder word. Timed/pending, skips, non-unique
// questions (Claude's result keys are question text), and unknown selected labels
// carry no grant. Never interpret a model-written option as free-form user text.
export function dialogAnswer(input, value) {
  if (value?.pending || !Array.isArray(value?.answers) || !Array.isArray(input.questions)) return null
  const byId = new Map(), texts = new Set(), seen = new Set(), answers = Object.create(null)
  for (const q of input.questions) {
    if (typeof q?.id !== 'string' || typeof q.question !== 'string' || byId.has(q.id) || texts.has(q.question)) return null
    byId.set(q.id, q); texts.add(q.question)
  }
  for (const answer of value.answers) {
    const q = byId.get(answer?.id)
    if (!q || seen.has(q.id) || !Array.isArray(answer.selected) || (answer.custom != null && typeof answer.custom !== 'string')) return null
    seen.add(q.id)
    const labels = new Set((q.options ?? []).map(o => o.label))
    if (!answer.selected.every(label => typeof label === 'string' && labels.has(label))) return null
    if (answer.selected.length || answer.custom) answers[q.question] = [...answer.selected, ...(answer.custom ? [answer.custom] : [])]
  }
  return seen.size === byId.size && Object.keys(answers).length ? { answers } : null
}

// DSH exposes before/after instead of Claude structuredPatch. For a literal
// edit, every old-string occurrence selected by the tool has a known new line
// range. Do not send full file snapshots (possibly secrets) to the post hook.
export function editResponse(input, value, literal) {
  const out = { filePath: value.path, type: value.operation ?? 'update' }
  if (literal && typeof value.before === 'string' && input.old_string && typeof input.new_string === 'string') {
    const hunks = [], countNL = s => s.split('\n').length - 1
    let pos = 0, line = 1
    while (pos < value.before.length) {
      const at = value.before.indexOf(input.old_string, pos)
      if (at < 0) break
      line += countNL(value.before.slice(pos, at))
      const added = countNL(input.new_string)
      hunks.push({ newStart: line, newLines: added + 1 }); line += added
      pos = at + input.old_string.length
      if (!input.replace_all) break
    }
    out.structuredPatch = hunks
  }
  return out
}
