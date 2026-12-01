// Exercise the installed release in a fresh Cordis context. Never start a profile,
// install a bundle, contact MCP endpoints or send a model request.
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';

async function check() {
  const assert = require('node:assert/strict');
  const { createRequire } = require('node:module');
  const fs = require('node:fs');
  const path = require('node:path');
  const req = createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json'));
  const { Context } = req('@deepseek-ai/cordis');
  const { createScope, bindScopeParent } = req('@deepseek-ai/dsh-scope');
  const { FileSystemSkillProvider } = req('@deepseek-ai/dsh-skill-filesystem');
  const { installResources } = require('./dsh/resources.js');
  const { bundleRoot, mcpNames, markdown, packNames, roleIds } = require('./dsh/resources-catalog.js');
  const { rolePreset } = require('./dsh/resources-presets.js');
  const signal = new AbortController().signal;
  const baseUrl = require('node:url').pathToFileURL(path.resolve('cordis.patch.yml')).href;
  const patch = req('js-yaml').load(fs.readFileSync('cordis.patch.yml','utf8'), {schema:req('@deepseek-ai/cordis-plugin-include').entryListSchema});
  const rows = patch.flatMap(p=>p.insert || []);
  // Evaluate exactly the shipped resource expressions against this bundle's own
  // resolver anchor. The test uses no profile or synthetic node_modules tree.
  const evalField = v => Function('baseUrl',`return (${v.__jsExpr})`)(baseUrl);
  for (const name of ['core',...packNames()]) {
    const row = rows.find(r=>r.id===`bp-skills-${name}`);
    assert.equal(row.name,'@deepseek-ai/dsh-skill-filesystem');
    assert.equal(row.disabled === true,!['core','curated'].includes(name));
    const config = {...row.config, customSkillDirs:evalField(row.config.customSkillDirs)};
    const ctx = { logger: {warn: console.warn}, get(){} };
    const provider = new FileSystemSkillProvider(ctx,{signal,invalidate(){}},config);
    try {
      const candidates = await provider.list({signal});
      assert.ok(Array.isArray(candidates)); assert.ok(candidates.length);
      for(const x of candidates) {
        const skill = await provider.get(x,{signal});
        assert.ok(skill.content.length && fs.statSync(skill.resourceBase.path).isDirectory());
        assert.equal(skill.invocation.modelInvocable, x.name !== 'scope-rules');
      }
    } finally { await provider.dispose(); }
  }
  for(const name of mcpNames()) {
    const row = rows.find(r=>r.id===`bp-mcp-${name}`);
    const config = req('@deepseek-ai/dsh-mcp-client').Config({...row.config, url:evalField(row.config.url)});
    assert.equal(config.serverName,name); assert.equal(config.transport,'streamable-http');
    assert.ok(config.url.startsWith('https://'));
  }
  const d = rows.find(r=>r.id==='bp-role-delegation').config;
  const options = req('@deepseek-ai/dsh-tool-subagent').Config({...d, allowedAgentPresets:evalField(d.allowedAgentPresets)});
  assert.equal(options.provider,'spawn'); assert.ok(options.allowedAgentPresets.includes(options.agentPreset));
  assert.deepEqual(options.allowedAgentPresets,roleIds());

  const ctx = new Context();
  try {
    for(const pkg of ['dsh-commands','dsh-shell-env','dsh-system-prompt','dsh-tools']) {
      const plugin = req('@deepseek-ai/'+pkg);
      await ctx.plugin(plugin.default ?? plugin);
    }
    const resourceFiber = ctx.plugin({ apply: child=>installResources(child,{root:bundleRoot}) });
    await resourceFiber;
    const events = []; const agent = {session:{append:(...args)=>events.push(args)}, followup(message){ this.message=message; }};
    const names = ctx.commands.list(agent).map(c=>c.name);
    assert.ok(names.includes('bp-help') && names.includes('bp-plan') && names.includes('bp-doctor'));
    const result = await ctx.commands.execute(agent,'/bp-plan add "one title"',[],signal);
    assert.equal(result.result.kind,'success'); assert.deepEqual(events.map(e=>e[0]),['command/run','command/done']);
    assert.match(agent.message.content[0].text,/one title/);
    assert.equal(ctx.shellEnv.collect({}).DSH_BESTPRACTICE_BIN,path.join(bundleRoot,'bin'));
    const reg = (ctx,name) => ctx.tools.register({ name,description:name,parameters:{type:'object',properties:{}},output:{schema:{type:'string'},render:()=>[]},execute:async()=>'' });
    reg(ctx,'outside');
    for(const doc of markdown(bundleRoot,'agents')) {
      const preset = rolePreset(doc);
      for(const row of preset.plugins) {
        const mod = row.id === 'role-tools' ? require('./dsh/resources-role-tools.js') : req(row.name);
        if (mod.Config) mod.Config(row.config ?? {});
      }
      const key = {};
      const role = createScope(ctx,key);
      const roleAgent = {};
      bindScopeParent(roleAgent,key);
      try {
        const allow = preset.plugins.find(p=>p.id==='role-tools').config.allow;
        await role.ctx.plugin({ inject:['tools'], apply: c => { reg(c,allow[0]); } });
        await role.ctx.plugin(require('./dsh/resources-role-tools.js'),{allow});
        assert.equal(ctx.tools.get('outside',roleAgent),undefined);
        assert.ok(ctx.tools.get(allow[0],roleAgent));
        assert.ok(ctx.tools.checkGuards({agent:roleAgent,name:'outside'}));
        assert.equal(ctx.tools.checkGuards({agent:roleAgent,name:allow[0]}),undefined);
        const late='unexpected_late';const drop=reg(ctx,late);
        assert.equal(ctx.tools.get(late,roleAgent),undefined);drop();
      } finally { await role.dispose(); }
    }
    await resourceFiber.dispose();
    assert.ok(!ctx.commands.find(agent,'bp-plan'));
    assert.equal(ctx.shellEnv.collect({}).DSH_BESTPRACTICE_BIN,undefined);
  } finally { await ctx.fiber.dispose(); }
}

test('installed DSH: real command, skill, MCP config, scope and tool-guard contracts (no profile)', { skip: !process.env.DSH_NODE_EXECUTABLE || !process.env.DSH_INSTALL_DIR }, () => {
  execFileSync(process.env.DSH_NODE_EXECUTABLE, ['-e',`(${check})().catch(e=>{console.error(e);process.exitCode=1})`], {
    cwd:new URL('../',import.meta.url), env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, stdio:'inherit',timeout:30000,
  });
});
