/**
 * Integration tests for the batch tool: spawns a server with small batch caps and makes real
 * HTTP requests. Port 20900.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_ENTRY = fileURLToPath(new URL('../obsidian-mcp-brain.mjs', import.meta.url));
const PORT = 20900;
const MAX_ITEMS = 4;
const MAX_BYTES = 4096;

let proc, root, vaultDir, sid;
let log = '';

async function post(body, session) {
  const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split('\n').find(l => l.startsWith('data: '));
  return { session: res.headers.get('mcp-session-id'), msg: data ? JSON.parse(data.slice(6)) : null };
}

/** Calls the batch tool; resolves to the MCP result. */
async function batch(args) {
  const r = await post({ jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'batch', arguments: { vault: 'v', ...args } } }, sid);
  return r.msg.result;
}

const resultsOf = (result) => {
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const exists = (rel) => fs.access(path.join(vaultDir, rel)).then(() => true, () => false);
const put = async (rel, text = `${rel}\n`) => {
  await fs.mkdir(path.dirname(path.join(vaultDir, rel)), { recursive: true });
  await fs.writeFile(path.join(vaultDir, rel), text);
};

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-test-'));
  vaultDir = path.join(root, 'vault');
  await fs.mkdir(vaultDir);
  const configPath = path.join(root, 'cfg.json');
  await fs.writeFile(configPath, JSON.stringify({
    listenPort: PORT, mcpBaseUrl: `http://127.0.0.1:${PORT}`, denyPaths: ['secret'],
    batchMaxItems: MAX_ITEMS, batchMaxBytes: MAX_BYTES, vaults: { v: { path: vaultDir } },
  }));
  proc = spawn('node', [SERVER_ENTRY], { env: { ...process.env, CONFIG_PATH: configPath }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start\n${log}`)), 15_000);
    const collect = (c) => { log += c; if (log.includes('listening')) { clearTimeout(timer); resolve(); } };
    proc.stdout.on('data', collect);
    proc.stderr.on('data', collect);
    proc.on('exit', (code) => reject(new Error(`server exited ${code}\n${log}`)));
  });
  sid = (await post({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: {} })).session;
});

after(async () => {
  proc.kill();
  await fs.rm(root, { recursive: true, force: true });
});

const create = (name, extra = {}) => ({ filename: name, content: `${name}\n`, ...extra });

describe('batch', () => {
  it('runs every item and reports each in submission order', async () => {
    await put('order/taken.md');
    const out = resultsOf(await batch({ operation: 'create-note', items: [
      create('order/a.md'), create('order/taken.md'), create('order/b.md'),
    ] }));
    assert.equal(out.operation, 'create-note');
    assert.deepEqual(out.results.map(r => [r.index, r.ok]), [[0, true], [1, false], [2, true]]);
    assert.equal(out.results[0].result, 'Created: order/a.md');
    assert.match(out.results[1].error, /already exists/);
    assert.ok(await exists('order/b.md'));
  });

  it('stops at the first failure with stopOnError, reporting the rest as not attempted', async () => {
    await put('stop/taken.md');
    const out = resultsOf(await batch({ operation: 'create-note', stopOnError: true, items: [
      create('stop/a.md'), create('stop/taken.md'), create('stop/b.md'),
    ] }));
    assert.deepEqual(out.results.map(r => r.ok), [true, false, false]);
    assert.match(out.results[2].error, /^Not attempted/);
    assert.ok(!await exists('stop/b.md'));
  });

  it('moves notes, checking each item\'s expectedMtime as a single call does', async () => {
    await put('move/one.md');
    await put('move/two.md');
    const mtime = (await fs.stat(path.join(vaultDir, 'move/one.md'))).mtime.toISOString();
    const out = resultsOf(await batch({ operation: 'move-note', items: [
      { folder: 'move', filename: 'one.md', newFilename: 'uno.md', expectedMtime: mtime },
      { folder: 'move', filename: 'two.md', newFilename: 'dos.md', expectedMtime: '2000-01-01T00:00:00.000Z' },
    ] }));
    assert.deepEqual(out.results.map(r => r.ok), [true, false]);
    assert.ok(await exists('move/uno.md'));
    assert.ok(await exists('move/two.md'));
  });

  it('fails a denied item alone, as a single call would', async () => {
    const out = resultsOf(await batch({ operation: 'create-note', items: [create('secret/x.md'), create('deny/ok.md')] }));
    assert.deepEqual(out.results.map(r => r.ok), [false, true]);
    assert.match(out.results[0].error, /Access denied/);
    assert.ok(!await exists('secret/x.md'));
  });

  for (const [name, args, message] of [
    ['an operation that is not allowed', { operation: 'delete-note', items: [{ filename: 'x.md' }] }, /operation must be one of/],
    ['delete-file', { operation: 'delete-file', items: [{ filename: 'x.md' }] }, /operation must be one of/],
    ['a batch of batches', { operation: 'batch', items: [{}] }, /operation must be one of/],
    ['no items', { operation: 'create-note', items: [] }, /items/],
    ['items that are not a list', { operation: 'create-note', items: {} }, /items/],
    ['an item that is not an object', { operation: 'create-note', items: ['x'] }, /item 0/],
    ['an item missing an argument', { operation: 'create-note', items: [create('shape/a.md'), { content: 'x' }] }, /item 1.*filename/s],
    ['an item whose filename is not a string', { operation: 'create-note', items: [create('shape/a.md'), { filename: 5, content: '' }] }, /item 1.*filename/s],
    ['an item naming a vault', { operation: 'create-note', items: [create('shape/a.md', { vault: 'v' })] }, /item 0.*vault/s],
    ['a stopOnError that is not a boolean', { operation: 'create-note', items: [create('shape/a.md')], stopOnError: 'yes' }, /stopOnError/],
  ]) {
    it(`refuses ${name}, doing nothing`, async () => {
      const result = await batch(args);
      assert.ok(result.isError);
      assert.match(result.content[0].text, message);
      assert.ok(!await exists('shape/a.md'));
    });
  }

  it('refuses a batch naming one file twice, however the path is written, doing nothing', async () => {
    const result = await batch({ operation: 'create-note', items: [
      create('dup/a.md'), create('dup/b.md'), create('a.md', { folder: './dup/' }),
    ] });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /same file.*dup\/a\.md.*items 0 and 2/s);
    assert.ok(!await exists('dup/a.md'));
    assert.ok(!await exists('dup/b.md'));
  });

  it('counts a move\'s destination as a file the item names', async () => {
    await put('chain/a.md');
    await put('chain/b.md');
    for (const items of [
      [{ folder: 'chain', filename: 'a.md', newFilename: 'c.md' }, { folder: 'chain', filename: 'b.md', newFilename: 'c.md' }],
      [{ folder: 'chain', filename: 'b.md', newFilename: 'c.md' }, { folder: 'chain', filename: 'a.md', newFilename: 'b.md' }],
    ]) {
      const result = await batch({ operation: 'move-note', items });
      assert.ok(result.isError);
      assert.match(result.content[0].text, /same file/);
    }
    assert.ok(await exists('chain/a.md') && await exists('chain/b.md'));
  });

  it('refuses a batch over either cap, stating both caps', async () => {
    const many = await batch({ operation: 'create-note', items: Array.from({ length: MAX_ITEMS + 1 }, (_, i) => create(`cap/${i}.md`)) });
    const big = await batch({ operation: 'create-note', items: [create('cap/big.md', { content: 'x'.repeat(MAX_BYTES) })] });
    for (const result of [many, big]) {
      assert.ok(result.isError);
      assert.match(result.content[0].text, new RegExp(`batchMaxItems.*${MAX_ITEMS}.*batchMaxBytes.*${MAX_BYTES}`, 's'));
    }
    assert.match(many.content[0].text, /5 items/);
    assert.ok(!await exists('cap/0.md') && !await exists('cap/big.md'));
  });

  it('refuses each fetch-file item as a single call would, fetching nothing', async () => {
    await put('fetch/taken.png');
    const out = resultsOf(await batch({ operation: 'fetch-file', items: [
      { filename: 'fetch/a.png', url: `http://127.0.0.1:${PORT}/x.png` },
      { filename: 'secret/b.png', url: 'https://example.com/b.png' },
      { filename: 'fetch/taken.png', url: 'https://example.com/c.png' },
    ] }));
    assert.deepEqual(out.results.map(r => r.ok), [false, false, false]);
    assert.match(out.results[1].error, /Access denied/);
    assert.match(out.results[2].error, /already exists/);
    assert.ok(!await exists('fetch/a.png') && !await exists('secret/b.png'));
  });

  it('audit-logs each item as its own call, tied to the batch by one identifier', async () => {
    resultsOf(await batch({ operation: 'create-note', items: [create('audit/a.md'), create('audit/b.md')] }));
    const lines = () => log.split('\n').filter(l => l.includes('AUDIT event=tool '));
    for (let i = 0; i < 100 && !lines().some(l => l.includes('audit/b.md')); i++) await new Promise(r => setTimeout(r, 20));
    const items = lines().filter(l => l.includes('filename=audit/'));
    assert.equal(items.length, 2, log);
    const ids = items.map(l => /batch=(\S+)/.exec(l)?.[1]);
    assert.ok(ids[0] && ids[0] === ids[1], items.join('\n'));
    assert.ok(items.every(l => l.includes('tool=create-note')));
    assert.ok(lines().some(l => l.includes('tool=batch') && l.includes(`batch=${ids[0]}`)));
  });

  it('is listed with a warning about two operations on one file', async () => {
    const r = await post({ jsonrpc: '2.0', id: 't', method: 'tools/list' }, sid);
    const tool = r.msg.result.tools.find(t => t.name === 'batch');
    assert.match(tool.description, /same file/);
  });
});
