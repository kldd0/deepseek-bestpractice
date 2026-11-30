import { isAbsolute, join } from 'node:path';
import { markdown } from './resources-catalog.js';
import { rolePreset } from './resources-presets.js';
import { registerCommands } from './resources-commands.js';

export { skillDirs, mcpUrl, roleIds } from './resources-catalog.js';

/** Host registries are optional in headless compositions. No network, subprocesses or profile writes at mount. */
export function installResources(ctx, bridge, review) {
  if (!isAbsolute(bridge.root)) throw new Error('Bestpractice resource root must be absolute.');
  ctx.inject(['shellEnv'], child => {
    child.shellEnv.register({ name: 'bestpractice-cli', variables: {
      DSH_BESTPRACTICE_BIN: { description: 'Directory of the packaged Bestpractice CLI scripts.' },
    }, resolve: () => ({ DSH_BESTPRACTICE_BIN: join(bridge.root, 'bin') }) });
  });
  ctx.inject(['commands'], child => { registerCommands(child, bridge, review); });
  ctx.inject(['systemPrompt', 'tools', 'shellEnv'], child => {
    const roster = markdown(bridge.root, 'agents').map(a => `bp-${a.name}: ${a.fields.description}`).join('\n');
    child.systemPrompt.section({ name: 'bestpractice:access', order: child.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: ({ scope, toolSet }) => {
        const has = name => child.tools.get(name, scope, toolSet) !== undefined;
        const hints = [];
        if (has('bash')) hints.push('For packaged claude-bp* commands, use the ordinary bash tool and the managed directory, e.g. "$DSH_BESTPRACTICE_BIN/claude-bp" --help. Do not assume they are on PATH.');
        if (has('pwsh')) hints.push('For packaged claude-bp* commands, use the ordinary pwsh tool, e.g. python (Join-Path $env:DSH_BESTPRACTICE_BIN claude-bp) --help.');
        if (has('bestpractice_agent')) hints.push(`Choose a fresh bestpractice_agent by agent_preset:\n${roster}`);
        return hints.join('\n');
      } });
  });
  ctx.inject(['agentPresets'], child => {
    for (const doc of markdown(bridge.root, 'agents')) {
      // register() is asynchronous and transfers ownership of the returned disposer.
      child.effect(async function* () { yield await child.agentPresets.register(rolePreset(doc)); });
    }
  });
}
