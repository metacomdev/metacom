'use strict';
// What is sent to an agent in own mode: no terminal to type it into, so the host (the MCP client)
// is told with a notification, and the message stays queued on the hub until the host acks it
// (metacom/ack) or the agent takes it (hub_inbox).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { connect } = require('../lib/client.js');
const { startHub, startMcp, sleep, until } = require('./mcp-host.js');

const METHOD = 'notifications/metacom/message';

test('commands to an agent with no terminal', async (t) => {
  let hub = await startHub();
  const procs = [];
  t.after(async () => {
    for (const p of procs) p.kill();
    await hub.stop();
  });
  const home = fs.mkdtempSync(path.join(hub.dir, 'home-'));
  const { token } = await hub.owner.api.admin.createToken({ name: 'agents', role: 'agent' });
  const env = { MC_AGENT_TOKEN: token, MC_AGENT: 'inside', MC_ROOM: 'dev' };
  const start = (options = {}) => {
    const mcp = startMcp({ url: hub.url, home, env, ...options });
    procs.push(mcp.proc);
    return mcp;
  };
  const messages = (mcp) => mcp.notifications.filter((n) => n.method === METHOD).map((n) => n.params);
  const told = (mcp, id, from = 0) => until(() => messages(mcp).slice(from).find((p) => p.id === id));
  // the agent's queue on the hub, as its own connection sees it
  const queued = async () => {
    const peer = await connect({ url: hub.url, token });
    try {
      await peer.api.agents.register({ name: 'inside', room: 'dev', kind: 'agent' });
      return (await peer.api.agents.inbox()).map((m) => m.id);
    } finally {
      peer.m.close();
    }
  };
  const online = () => until(async () => ((await hub.memberOf('inside', 'dev')) || {}).connected);

  let mcp = start();
  await mcp.initialize();
  await online();
  let first;

  await t.test('a command is announced to the client, as hub_read prints it', async () => {
    const sent = await hub.owner.api.agents.send({ to: 'inside@dev', text: 'fix the failing test' });
    assert.strictEqual(sent.delivered, true);
    first = sent.id;
    const p = await told(mcp, first);
    assert.ok(p, mcp.err());
    assert.deepStrictEqual({ ...p, ts: null, line: null }, { id: first, kind: 'command', from: 'env-owner', role: 'owner', room: 'dev', ts: null, text: 'fix the failing test', line: null });
    assert.match(p.ts, /^\d{4}-\d\d-\d\dT/);
    assert.match(p.line, /^\d\d:\d\d:\d\d env-owner → inside \[command\]: fix the failing test$/);
  });

  await t.test('it is not acked on arrival', async () => {
    await sleep(300);
    assert.deepStrictEqual(await queued(), [first]);
  });

  await t.test('a note (info) is announced too, with its kind', async () => {
    const sent = await hub.owner.api.agents.send({ to: 'inside@dev', text: 'fyi: main is green', kind: 'info' });
    const p = await told(mcp, sent.id);
    assert.strictEqual(p.kind, 'info');
    await mcp.request('metacom/ack', { ids: [sent.id] });
  });

  await t.test('after a reconnect what is not acked is announced again', async () => {
    const before = messages(mcp).length;
    const { dir, port } = hub;
    await hub.stop();
    hub = await startHub(dir, port);
    assert.ok(await online(), mcp.err());
    const again = await told(mcp, first, before);
    assert.ok(again, mcp.err());
    assert.strictEqual(again.text, 'fix the failing test');
    // and only that: the note was acked
    assert.deepStrictEqual(messages(mcp).slice(before).map((p) => p.id), [first]);
  });

  await t.test('metacom/ack takes it off the queue', async () => {
    const r = await mcp.request('metacom/ack', { ids: [first] });
    assert.deepStrictEqual(r.result, { pending: 0 });
    assert.deepStrictEqual(await queued(), []);
    const bad = await mcp.request('metacom/ack', {});
    assert.strictEqual(bad.error.code, -32602);
  });

  await t.test('what came while the server was away is announced when its client is ready', async () => {
    mcp.close();
    await mcp.exited;
    await until(async () => (await hub.memberOf('inside', 'dev')).connected === false);
    const sent = await hub.owner.api.agents.send({ to: 'inside@dev', text: 'while you were out' });
    assert.strictEqual(sent.queued, true);
    mcp = start();
    await sleep(500);
    // not before the client has said it is initialized
    assert.deepStrictEqual(messages(mcp), []);
    await mcp.initialize();
    assert.strictEqual((await told(mcp, sent.id)).text, 'while you were out');
  });

  await t.test('hub_inbox returns what is queued and acks it', async () => {
    const tools = (await mcp.request('tools/list', {})).result.tools.map((x) => x.name);
    assert.ok(tools.includes('hub_inbox'));
    const sent = await hub.owner.api.agents.send({ to: 'inside@dev', text: 'and one more' });
    await told(mcp, sent.id);
    const out = await mcp.tool('hub_inbox');
    const lines = out.split('\n');
    assert.strictEqual(lines.length, 2);
    assert.match(lines[0], /env-owner → inside \[command\]: while you were out \[id [^\]]+\]$/);
    assert.match(lines[1], new RegExp(`and one more \\[id ${sent.id}\\]$`));
    assert.deepStrictEqual(await queued(), []);
    assert.strictEqual(await mcp.tool('hub_inbox'), '(nothing waiting)');
  });

  await t.test('the owner\'s answer to a question the host reported comes as a control message', async () => {
    const asked = await mcp.request('metacom/status', { status: 'blocked', question: { text: 'Run the deploy?', options: [{ label: 'Yes' }, { label: 'No' }] } });
    const sent = await hub.owner.api.agents.send({ to: 'inside@dev', text: '1' });
    assert.strictEqual(sent.kind, 'answer');
    const p = await told(mcp, sent.id);
    assert.strictEqual(p.kind, 'control');
    assert.strictEqual(p.role, 'owner');
    assert.strictEqual(p.text, `!answer ${asked.result.question} 1`);
    await mcp.request('metacom/ack', { ids: sent.id });
    await mcp.request('metacom/status', { status: 'working' });
  });

  await t.test('under the wrapper there is no hub_inbox, no ack, and nothing is announced', async () => {
    const wrapper = await connect({ url: hub.url, token });
    try {
      await wrapper.api.agents.register({ name: 'wrapped', room: 'dev', kind: 'agent' });
      const got = [];
      wrapper.api.agents.on('message', (m) => got.push(m.id));
      const bridge = start({ env: { ...env, MC_AGENT: 'wrapped' }, args: [] });
      await bridge.initialize();
      const tools = (await bridge.request('tools/list', {})).result.tools.map((x) => x.name);
      assert.ok(tools.includes('hub_say') && !tools.includes('hub_inbox'));
      assert.strictEqual((await bridge.request('metacom/ack', { ids: ['x'] })).error.code, -32601);
      const sent = await hub.owner.api.agents.send({ to: 'wrapped@dev', text: 'typed by the wrapper' });
      await until(() => got.includes(sent.id));
      await sleep(300);
      assert.deepStrictEqual(messages(bridge), []);
      // still the wrapper's to type and ack
      assert.deepStrictEqual((await wrapper.api.agents.inbox()).map((m) => m.id), [sent.id]);
    } finally {
      wrapper.m.close();
    }
  });
});
