import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { bundleRoot as root, cliNames, markdown, packNames, mcpNames, mcpUrl, roleIds, skillDirs } from '../dsh/resources-catalog.js';
import { rolePreset } from '../dsh/resources-presets.js';
import { words, commandTask, shellLine, registerCommands } from '../dsh/resources-commands.js';
import { apply as guardRole } from '../dsh/resources-role-tools.js';
import { installResources } from '../dsh/resources.js';

const signal = new AbortController().signal;
const plain = path => JSON.parse(readFileSync(path, 'utf8'));
const docs = Object.fromEntries(markdown(root, 'commands').map(d => [d.name, d]));

test('native filesystem roots point to shipped SKILL.md trees; curated follows the pack manifest', () => {
  const deps = plain(join(root, '../packs/curated/.claude-plugin/plugin.json')).dependencies;
  assert.deepEqual(skillDirs('curated'), deps.flatMap(n => skillDirs(n)));
  const cards = ['core','curated'].flatMap(n => skillDirs(n)).flatMap(dir => readdirSync(dir).map(k => join(dir,k,'SKILL.md')));
  assert.equal(cards.length, 15);
  assert.ok(cards.every(p => existsSync(p)));
  assert.ok(existsSync(join(skillDirs()[0], 'llm-first-code/references/PATTERNS.md')));
  assert.ok(cards.some(p => readFileSync(p, 'utf8').includes('disable-model-invocation: true')));
  assert.deepEqual(packNames().filter(p => p !== 'curated'), [...deps].sort());
  assert.throws(() => skillDirs('../plugin'));
});

test('URLs and CLI names are discovered from the shipped files, not cwd or PATH', () => {
  const servers = plain(join(root,'.mcp.json')).mcpServers;
  assert.deepEqual(mcpNames(), Object.keys(servers));
  for (const [n, s] of Object.entries(servers)) assert.equal(mcpUrl(n),s.url);
  assert.throws(() => mcpUrl('constructor'));
  assert.equal(cliNames().length,13);
  assert.ok(!cliNames().includes('claude-bp-statusline'));
});

test('role presets preserve source instructions and source model/effort without inventing a route', () => {
  const agents = markdown(root, 'agents');
  assert.deepEqual(roleIds(), agents.map(a => `bp-${a.name}`));
  for (const agent of agents) {
    const preset = rolePreset(agent);
    assert.ok(preset.plugins.find(p => p.id === 'persona').config.prefix.startsWith(agent.body));
    assert.ok(preset.description.includes(agent.fields.model) && preset.description.includes(agent.fields.effort));
    const allow = preset.plugins.find(p => p.id === 'role-tools').config.allow;
    if (agent.name === 'independent-reviewer') assert.deepEqual(allow, ['glob','grep','read']);
    if (agent.name === 'web-researcher') assert.ok(allow.every(n => n.startsWith('web_') || n.startsWith('mcp__parallel__') || n.startsWith('mcp__exa__')));
  }
});

test('role policy denies unrelated tools even on MCP reconnect or a new scoped registration', () => {
  const state = { global: ['write','bash','other'], masks: [] };
  const ctx = { on(_event,cb) { this.changed = cb; }, tools: {
    definitions: () => state.global.map(name => ({ name })),
    guard(fn) { state.guard = fn; }, restrict(mask) { state.masks.push(mask); ctx.changed?.(); return () => ctx.changed?.(); },
  } };
  guardRole(ctx,{ allow: ['read','mcp__exa__web_search_exa'] });
  assert.deepEqual(new Set(state.masks[0].deny), new Set(state.global));
  state.global.push('mcp__exa__web_search_exa','added-later'); ctx.changed();
  assert.equal(state.guard({ name: 'mcp__exa__web_search_exa' }),undefined);
  assert.ok(!state.masks.at(-1).deny.includes('mcp__exa__web_search_exa'));
  for (const n of ['write','added-later','terminal_send']) assert.ok(state.guard({ name:n }));
});

test('slash commands queue commands only after explicit human invocation, under session policy', async () => {
  const commands = new Map(); const sent = [];
  registerCommands({ commands: { register: def => commands.set(def.name,def) } },{ root, payload: async () => ({ cwd:'/a b', session_id:'dsh-42' }), run() { assert.fail('never spawn commands from the host'); } });
  assert.deepEqual([...commands.keys()].sort(),['bp-doctor','bp-help','bp-plan','bp-review','bp-setup','bp-status']);
  assert.equal(commands.get('bp-plan').input.hint,docs.plan.fields['argument-hint']);
  const invoke = (name,rawInput='') => commands.get(name).handler({agent:{ followup: value => sent.push(value) },rawInput,signal});
  const help = invoke('bp-help');
  for(const cli of cliNames()) assert.ok(help.text.includes(cli));
  assert.equal(sent.length,0);
  assert.equal(invoke('bp-status','unexpected').kind,'error');
  assert.equal(invoke('bp-review','--output=/tmp/bad').kind,'error');
  assert.equal((await invoke('bp-setup','xx')).kind,'error');
  assert.equal(sent.length,0);
  for (const [name,arg] of [['bp-status',''],['bp-plan','add "fix time zones"'],['bp-review','HEAD~1'],['bp-setup','']]) assert.equal((await invoke(name,arg)).kind,'success');
  assert.equal(sent.length,4);
  assert.ok(sent.every(m => m.source.kind !== 'user' && m.id && m.role === 'user'));
  assert.match(sent[1].content[0].text, /'add' 'fix time zones'/);
  assert.match(sent[2].content[0].text, /agent_preset="bp-independent-reviewer"/);
  assert.match(sent[3].content[0].text, /"session_id":"dsh-42"/);
  assert.throws(() => commands.get('bp-plan').handler({ agent: {}, rawInput:'', signal: AbortSignal.abort() }));
  assert.equal(sent.length,4);
});

test('only explicit --pr obtains a canonical review grant', () => {
  const commands = new Map(), sent = [], grants = [];
  const agent = {followup:m => sent.push(m)};
  registerCommands({commands:{register:d => commands.set(d.name,d)}}, {root}, {
    authorize: (a, s) => { grants.push([a,s]); return 'exact one-use task'; },
  });
  const invoke = rawInput => commands.get('bp-review').handler({agent,rawInput,signal});
  assert.equal(invoke('HEAD').kind,'success');
  assert.equal(invoke('--pr HEAD').kind,'error');
  assert.deepEqual(grants,[]);
  assert.equal(invoke('--pr').kind,'success');
  assert.deepEqual(grants,[[agent,signal]]);
  assert.match(sent[1].content[0].text,/exact one-use task/);
  assert.doesNotMatch(sent[1].content[0].text,/git --no-pager diff|delivery_token/);
});

test('quoted argv survive shell metacharacters literally; no Markdown macro evaluator', () => {
  assert.deepEqual(words(' add "" "don\'t $(exit 42);"'), ['add', '', "don't $(exit 42);"]);
  assert.throws(() => words('add "incomplete'));
  assert.throws(() => words('add foo\nbar'));
  const dangerous = "don't $(exit 42); `false` $x";
  if (process.platform !== 'win32') {
    const command = shellLine('/dir with spaces/','name', [dangerous], false);
    assert.equal(execFileSync('sh',['-c',`set -- ${command}; printf '%s' "$2"`], { encoding:'utf8' }),dangerous);
  }
  const ps = shellLine('/dir with spaces','name',[dangerous],true);
  assert.match(ps,/^python '/); assert.ok(ps.includes("'don''t $(exit 42); `false` $x'")); assert.ok(!ps.includes('.cmd'));
  const changed = { ...docs.status, body:'!`other script`' };
  assert.throws(() => commandTask(changed,'',root),/Source command/);
  for (const d of Object.values(docs)) assert.ok(!commandTask(d,'',root).includes('!`'));
});

test('installResources declares optional services; shellEnv contributes only a DSH key', async () => {
  const commands = [], presets = [], effects = []; let env, section;
  const visible = new Set();
  const ctx = { inject(_needs, fn) { fn({ systemPrompt: { getSectionOrder: () => 1, section: s => { section = s; } }, tools:{ get:n => visible.has(n) ? {} : undefined }, shellEnv:{register: v => { env=v; }}, commands:{ register:v => commands.push(v) }, agentPresets:{ register:async p => { presets.push(p); return () => presets.splice(presets.indexOf(p),1); } }, effect(gen) { effects.push(gen()); } }); } };
  installResources(ctx,{root});
  assert.deepEqual(env.resolve({}),{ DSH_BESTPRACTICE_BIN:join(root,'bin') });
  assert.equal(section.text({}), '');
  visible.add('bash'); visible.add('bestpractice_agent');
  assert.match(section.text({}), /DSH_BESTPRACTICE_BIN/); assert.match(section.text({}), /bp-planner: Writes a card/);
  assert.ok(commands.some(c => c.name==='bp-plan'));
  const disposers = await Promise.all(effects.map(g => g.next()));
  assert.deepEqual(presets.map(p => p.id).sort(),roleIds().sort());
  for(const { value } of disposers) value();
  assert.deepEqual(presets,[]);
  assert.throws(() => installResources(ctx,{root:relative(process.cwd(),root)}));
});

test('doctor reports the selected GPT route without a provider request; failed settings never pass', async () => {
  const commands = new Map();
  const ctx = { commands: { register: d => commands.set(d.name,d) } };
  const agent = { model: { current: () => ({ provider:'openai-codex', model:'gpt-test', reasoningEffort:'high' }) } };
  const bridge = {root, identity: () => ({cwd:'/repo',session_id:'doctor'}), run: async () => ({code:0,stdout:'{"enforcing":true}'})};
  registerCommands(ctx, bridge);
  const run = (rawInput='') => commands.get('bp-doctor').handler({agent,rawInput,signal});
  const ok = await run(); assert.equal(ok.kind,'success'); assert.match(ok.text,/openai-codex\/gpt-test/); assert.match(ok.text,/high/);
  assert.equal((await run('unexpected')).kind,'error');
  bridge.run = async () => ({code:1,stderr:'private diagnostic'});
  const failed = await run(); assert.equal(failed.kind,'error'); assert.doesNotMatch(failed.text,/private diagnostic/);
  bridge.run = async () => ({code:0,stdout:'{}'}); assert.equal((await run()).kind,'error');
  bridge.run = async () => ({code:0,stdout:'{"enforcing":false}'}); assert.match((await run()).text,/not enforcing/i);
  agent.model.current = () => undefined; const missing = await run(); assert.match(missing.text,/not selected/i); assert.doesNotMatch(missing.text,/gpt-test/);
});
