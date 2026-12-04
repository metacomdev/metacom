'use strict';
// `metacom/status`: in own mode nothing reads the agent's screen, so its host (the MCP client)
// says what it is doing, over the same stdio connection. A request for the host, not a tool.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { connect } = require('../lib/client.js');
const { startHub, startMcp, until } = require('./mcp-host.js');

test('metacom/status', async (t) => {
  let hub = await startHub();
  const procs = [];
  t.after(async () => {
    for (const p of procs) p.kill();
    await hub.stop();
  });
  const home = fs.mkdtempSync(path.join(hub.dir, 'home-'));
  const { token } = await hub.owner.api.admin.createToken({ name: 'agents', role: 'agent' });
  const env = { MC_AGENT_TOKEN: token, MC_AGENT: 'inside', MC_ROOM: 'dev' };
  // a secret the agent holds on this machine: masked out of whatever it reports
  require('node:child_process').execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'envstore.js'))}).write('inside', 'dev', { API: 'hunter2hunter2' })`], { env: { ...process.env, HOME: home } });
  const mcp = startMcp({ url: hub.url, home, env });
  procs.push(mcp.proc);
  await mcp.initialize();
  const member = () => hub.memberOf('inside', 'dev');

  await t.test('waiting until the first report', async () => {
    assert.strictEqual((await until(async () => ((await member()) || {}).connected && member())).status, 'waiting');
  });

  await t.test('working, with a reason', async () => {
    const r = await mcp.request('metacom/status', { status: 'working', reason: 'running the tests with hunter2hunter2' });
    assert.deepStrictEqual(r.result, { status: 'working', reason: 'running the tests with $API', question: null });
    const m = await member();
    assert.strictEqual(m.status, 'working');
    assert.strictEqual(m.reason, 'running the tests with $API');
  });

  await t.test('blocked on a question: posted to the room, masked, with an id made for it', async () => {
    const r = await mcp.request('metacom/status', { status: 'blocked', reason: 'permission', question: { text: 'Run deploy with hunter2hunter2?', options: [{ label: 'Yes' }, { label: 'No' }] } });
    assert.match(r.result.question, /^[0-9a-f]{12}$/);
    assert.strictEqual((await member()).status, 'blocked');
    const history = await hub.owner.api.room.history({ room: 'dev', limit: 5 });
    const asked = history.find((m) => m.question);
    assert.strictEqual(asked.question.id, r.result.question);
    assert.match(asked.text, /Run deploy with \$API\?\n1\. Yes\n2\. No/);
    // the same question again is the same question: not asked twice
    const again = await mcp.request('metacom/status', { status: 'blocked', reason: 'permission', question: { text: 'Run deploy with hunter2hunter2?', options: [{ label: 'Yes' }, { label: 'No' }] } });
    assert.strictEqual(again.result.question, r.result.question);
    assert.strictEqual((await hub.owner.api.room.history({ room: 'dev', limit: 20 })).filter((m) => m.question).length, 1);
  });

  await t.test('a turn the owner asked for that ends is "done" to the owner, as under the wrapper', async () => {
    await mcp.request('metacom/status', { status: 'waiting' });
    await hub.owner.api.agents.send({ to: 'inside@dev', text: 'build it' });
    await mcp.request('metacom/status', { status: 'working' });
    assert.strictEqual((await member()).attention, false);
    await mcp.request('metacom/status', { status: 'waiting' });
    assert.strictEqual((await member()).attention, true);
  });

  await t.test('a wrong status is refused, and changes nothing', async () => {
    const r = await mcp.request('metacom/status', { status: 'thinking' });
    assert.strictEqual(r.error.code, -32602);
    assert.match(r.error.message, /status must be one of starting, working, waiting, blocked, stopped/);
    assert.strictEqual((await member()).status, 'waiting');
  });

  await t.test('it is not a tool', async () => {
    const tools = (await mcp.request('tools/list', {})).result.tools.map((x) => x.name);
    assert.ok(tools.includes('hub_say'));
    assert.deepStrictEqual(tools.filter((x) => /status/.test(x)), []);
  });

  await t.test('after a hub restart the member is back with the status last reported', async () => {
    await mcp.request('metacom/status', { status: 'working', reason: 'long build' });
    const { dir, port } = hub;
    await hub.stop();
    hub = await startHub(dir, port);
    const back = await until(async () => {
      const m = await member();
      return m && m.connected && m.status === 'working' ? m : null;
    }, 20000);
    assert.ok(back, mcp.err());
    assert.strictEqual(back.reason, 'long build');
  });

  await t.test('a bridge under the wrapper has no such request', async () => {
    // a member as a wrapper registers it, and the bridge that follows it
    const wrapper = await connect({ url: hub.url, token });
    await wrapper.api.agents.register({ name: 'wrapped', room: 'dev', kind: 'agent' });
    const bridge = startMcp({ url: hub.url, home, env: { ...env, MC_AGENT: 'wrapped' }, args: [] });
    procs.push(bridge.proc);
    try {
      await bridge.initialize();
      const r = await bridge.request('metacom/status', { status: 'working' });
      assert.strictEqual(r.error.code, -32601);
      assert.strictEqual((await hub.memberOf('wrapped', 'dev')).status, 'starting');
    } finally {
      wrapper.m.close();
    }
  });
});
