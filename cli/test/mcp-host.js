'use strict';
// What the tests of `metacom mcp --own` share: a hub of their own in a fresh directory, an agent
// token, and the server driven over stdio as a host program would drive it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { connect } = require('../lib/client.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MC = path.join(__dirname, '..', 'bin', 'metacom.js');
const OWNER = 'mcp-host-owner-token-0123456789abcdef';

/// `check()` until it returns something, or null after `ms`.
const until = async (check, ms = 10000) => {
  for (let t = 0; t < ms / 50; t++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  return null;
};

const startHub = async (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-host-')), port = 20000 + Math.floor(Math.random() * 20000)) => {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', '..', 'hub', 'server.js')], { env: { ...process.env, HUB_PORT: String(port), HUB_DATA: path.join(dir, 'hub'), HUB_OWNER_TOKEN: OWNER }, stdio: 'ignore' });
  const up = await until(() => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false));
  if (!up) throw new Error('the hub did not start');
  const url = `ws://127.0.0.1:${port}/`;
  const owner = await connect({ url, token: OWNER });
  const stop = () => new Promise((resolve) => {
    owner.m.close();
    proc.on('exit', resolve);
    proc.kill();
  });
  const memberOf = async (name, room) => (await owner.api.agents.list({ room })).find((m) => m.name === name);
  return { dir, port, url, owner, stop, memberOf };
};

/// `metacom mcp` as a child, with a JSON-RPC client on its stdio. `env` is all it gets of MC_*.
const startMcp = ({ url, home, env = {}, args = ['--own'] }) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MC_')));
  const proc = spawn(process.execPath, [MC, 'mcp', ...args], { env: { ...clean, HOME: home, MC_HUB_URL: url, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  proc.stderr.on('data', (d) => (err += d));
  const waiting = new Map();
  const notifications = [];
  let buffer = '';
  proc.stdout.on('data', (d) => {
    buffer += d;
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const msg = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      if (msg.id !== undefined && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      } else if (msg.method) notifications.push(msg);
    }
  });
  let next = 1;
  const write = (msg) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  /// The whole response: `result` or `error`.
  const request = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    write({ id, method, params });
  });
  const initialize = async () => {
    const r = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'host', version: '0' } });
    write({ method: 'notifications/initialized' });
    return r;
  };
  const tool = async (name, args = {}) => {
    const r = await request('tools/call', { name, arguments: args });
    return r.result ? r.result.content.map((c) => c.text).join('\n') : `error: ${r.error.message}`;
  };
  const exited = new Promise((resolve) => proc.on('exit', resolve));
  return { proc, request, initialize, tool, notifications, exited, err: () => err, close: () => proc.stdin.end() };
};

module.exports = { OWNER, sleep, until, startHub, startMcp };
