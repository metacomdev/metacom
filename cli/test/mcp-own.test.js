'use strict';
// `metacom mcp --own`: the MCP server is the member, for an agent inside a host program that has
// no terminal to wrap. It joins, holds the member's presence, and leaves when its stdin closes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { connect } = require('../lib/client.js');
const { OWNER, startHub, startMcp, sleep, until } = require('./mcp-host.js');

test('metacom mcp --own', async (t) => {
  const hub = await startHub();
  const procs = [];
  t.after(async () => {
    for (const p of procs) p.kill();
    await hub.stop();
  });
  const home = fs.mkdtempSync(path.join(hub.dir, 'home-'));
  const { token } = await hub.owner.api.admin.createToken({ name: 'agents', role: 'agent' });
  const env = { MC_AGENT_TOKEN: token, MC_AGENT: 'inside', MC_ROOM: 'dev', MC_REPO: '/work/thing' };
  const start = (options) => {
    const mcp = startMcp({ url: hub.url, home, ...options });
    procs.push(mcp.proc);
    return mcp;
  };
  // joined, and past the "starting" every agent registers as
  const online = (name) => until(async () => {
    const m = await hub.memberOf(name, 'dev');
    return m && m.connected && m.status !== 'starting' ? m : null;
  });
  const offline = (name, ms) => until(async () => {
    const m = await hub.memberOf(name, 'dev');
    return m && !m.connected ? m : null;
  }, ms);

  const mcp = start({ env });

  await t.test('registers the member itself, with no wrapper and no key', async () => {
    const m = await online('inside');
    assert.ok(m, mcp.err());
    assert.strictEqual(m.kind, 'agent');
    assert.strictEqual(m.room, 'dev');
    assert.strictEqual(m.repo, '/work/thing');
    assert.strictEqual(m.host, os.hostname());
    // nothing reads a screen: it is not left "starting"
    assert.strictEqual(m.status, 'waiting');
  });

  await t.test('the tools work as under the wrapper', async () => {
    const init = await mcp.initialize();
    assert.strictEqual(init.result.serverInfo.name, 'metacom');
    assert.match(await mcp.tool('hub_say', { text: 'hello from inside' }), /^posted /);
    const history = await hub.owner.api.room.history({ room: 'dev', limit: 5 });
    assert.strictEqual(history.find((x) => x.text === 'hello from inside').from.name, 'inside');
    assert.match(await mcp.tool('hub_room'), /- inside \(you\): waiting/);
  });

  await t.test('another process cannot follow it on the token alone', async () => {
    const other = await connect({ url: hub.url, token });
    try {
      await assert.rejects(other.api.agents.register({ name: 'inside', room: 'dev', follow: true }), /own processes/);
    } finally {
      other.m.close();
    }
  });

  await t.test('leaves when stdin closes', async () => {
    mcp.close();
    assert.strictEqual(await mcp.exited, 0);
    assert.strictEqual((await offline('inside')).status, 'stopped');
  });

  await t.test('MC_OWN=1 is the flag', async () => {
    const byEnv = start({ env: { ...env, MC_AGENT: 'byenv', MC_OWN: '1' }, args: [] });
    assert.ok(await online('byenv'), byEnv.err());
  });

  await t.test('leaves at once when the host ends it with a signal', async () => {
    const ended = start({ env: { ...env, MC_AGENT: 'ended' } });
    assert.ok(await online('ended'), ended.err());
    ended.proc.kill('SIGTERM');
    await ended.exited;
    // a closed connection, not a cut one: no waiting for the hub to notice
    assert.ok(await until(async () => (await hub.memberOf('ended', 'dev')).connected === false, 2000));
  });

  await t.test('leaves when the process is killed outright', async () => {
    const killed = start({ env: { ...env, MC_AGENT: 'killed' } });
    assert.ok(await online('killed'), killed.err());
    killed.proc.kill('SIGKILL');
    assert.ok(await offline('killed', 30000));
  });

  await t.test('never on the owner token', async () => {
    const boss = start({ env: { MC_TOKEN: OWNER, MC_AGENT: 'boss', MC_ROOM: 'dev' } });
    assert.notStrictEqual(await boss.exited, 0);
    assert.match(boss.err(), /owner token/);
    assert.strictEqual(await hub.memberOf('boss', 'dev'), undefined);
  });

  await t.test('a bridge its wrapper started stays a follower, whatever MC_OWN says', async () => {
    start({ env: { ...env, MC_AGENT: 'wrapped', MC_OWN: '1', MC_WRAPPER_PID: String(process.pid) }, args: [] });
    await sleep(1500);
    assert.strictEqual(await hub.memberOf('wrapped', 'dev'), undefined);
  });
});
