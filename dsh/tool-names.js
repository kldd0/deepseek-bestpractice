// Name and input projection shared by live hooks and the durable transcript reader.
// A legacy hook may interpret otherwise unused fields as facts about the call.
// In particular a DSH subagent's name is an address, NOT a role/preset file.
const aliases = new Map(Object.entries({
  read: 'Read', write: 'Write', edit: 'Edit', bash: 'Bash', skill: 'Skill',
  list_agents: 'ListAgents', web_search: 'WebSearch', web_fetch: 'WebFetch',
  ask_user_question: 'AskUserQuestion', create_worktree: 'EnterWorktree',
  schedule_create: 'CronCreate', schedule_edit: 'CronCreate', send_message: 'SendMessage',
  interrupt_agent: 'TaskStop', job_kill: 'TaskStop', grep: 'Grep', glob: 'Glob',
}))

const roles = new Map(['implementer', 'independent-reviewer', 'planner', 'web-researcher']
  .map(role => [`bp-${role}`, `bestpractice:${role}`]))

export function normalizeTool(name, args) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  if (['subagent', 'subagent_fork', 'bestpractice_agent'].includes(name)) {
    const { provider, model, reasoning_effort: effort, description, prompt, name: address } = input
    const role = name === 'bestpractice_agent' ? roles.get(input.agent_preset ?? 'bp-independent-reviewer') : undefined
    return { name: 'Agent', input: { name: address, provider, model, effort, description, prompt,
      // Some compositions expose route overrides even for a seeded child.
      // Such a call is not entitled to the same-model fork exemption.
      subagent_type: name === 'subagent_fork' && !provider && !model && !effort ? 'fork' : role ?? '' } }
  }
  if (name === 'str_replace_editor') {
    const file_path = input.path
    if (input.command === 'create') return { name: 'Write', input: { file_path, content: input.file_text } }
    if (input.command === 'insert' || input.command === 'str_replace') return { name: 'Edit', input: {
      file_path, old_string: input.old_str ?? '', new_string: input.new_str ?? '',
    } }
    if (input.command === 'view') return { name: 'Read', input: { file_path } }
  }
  if (name === 'skill') return { name: 'Skill', input: { skill: input.name } }
  if (name === 'create_worktree') return { name: 'EnterWorktree', input: { name: input.name, from: input.from } }
  if (name === 'bash') return { name: 'Bash', input: { command: input.command, description: input.description,
    run_in_background: input.run_in_background } }
  if (name === 'edit') return { name: 'Edit', input: { file_path: input.file_path, old_string: input.old_string,
    new_string: input.new_string, replace_all: input.replace_all } }
  if (name === 'write') return { name: 'Write', input: { file_path: input.file_path, content: input.content } }
  if (name === 'web_search') return { name: 'WebSearch', input: { queries: input.queries,
    query: Array.isArray(input.queries) ? input.queries.join('\n') : '' } }
  if (name === 'schedule_edit' && typeof input.prompt !== 'string') return { name, input }
  return { name: aliases.get(name) ?? name, input }
}
