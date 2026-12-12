/**
 * Integration tests for native tool handlers.
 * Writes a config file for a temp vault, spawns the server with CONFIG_PATH pointing at it, and
 * sends real HTTP POST requests and asserts on SSE responses.
 *
 * The config's denyPaths lists DENY_DIR, so access-control paths can be tested alongside
 * normal paths (which use projects/, inbox/, etc.).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readHash } from '../lib/preconditions.mjs';
import { COMPANIONS, SETUP_INSTRUCTIONS, setupStatusText } from '../lib/companions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(__dirname, '..', 'obsidian-mcp-brain.mjs');
const PORT         = 19742;
const BASE_URL     = `http://127.0.0.1:${PORT}`;
const DENY_DIR     = 'private'; // vault-relative path that DENY_PATHS blocks

let vaultDir;
let vaultName;
let serverProc;
let configPath;

// ── helpers ────────────────────────────────────────────────────────────────

/**
 * Writes a file directly to the temp vault.
 * @param {string} relPath - Vault-relative file path.
 * @param {string} content - File content to write.
 * @returns {Promise<void>}
 */
async function writeVaultNote(relPath, content) {
  const abs = path.join(vaultDir, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

/**
 * Sends a POST request to /mcp and returns the response.
 * @param {object} body - Request body as JSON object.
 * @param {string} [sid] - Optional session ID header (mcp-session-id).
 * @param {number} [port] - Port of the server to send to; defaults to PORT.
 * @returns {Promise<{status: number, headers: object, msgs: object[]}>} Status code, response headers, and parsed SSE messages.
 */
async function post(body, sid, port = PORT) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const headers = {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(bodyStr),
    };
    if (sid) headers['mcp-session-id'] = sid;
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers },
      res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => { data += c; });
        res.on('end', () => {
          const msgs = [];
          for (const line of data.split('\n')) {
            if (line.startsWith('data: ')) {
              try { msgs.push(JSON.parse(line.slice(6))); } catch { /* not a JSON event */ }
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, msgs });
        });
      },
    );
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

/**
 * Initializes an MCP session via the /mcp endpoint.
 * @param {number} [port] - Port of the server to initialize on; defaults to PORT.
 * @returns {Promise<string>} The session ID from the mcp-session-id response header.
 */
async function initSession(port = PORT) {
  const r = await post({
    jsonrpc: '2.0', id: '1', method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  }, undefined, port);
  assert.equal(r.status, 200, 'initialize should return 200');
  const sid = r.headers['mcp-session-id'];
  assert.ok(sid, 'initialize should return a session ID');
  return sid;
}

/**
 * Calls a native MCP tool with the given arguments, in a new session. Throws unless the answer
 * is exactly one SSE message.
 * @param {string} name - Tool name to invoke.
 * @param {object} args - Tool arguments (vault name is prepended automatically).
 * @returns {Promise<object>} The MCP result object from the tool call.
 */
async function callTool(name, args) {
  const sid = await initSession();
  const r = await post({
    jsonrpc: '2.0', id: '2', method: 'tools/call',
    params: { name, arguments: { vault: vaultName, ...args } },
  }, sid);
  assert.equal(r.msgs.length, 1, `${name}: expected exactly one SSE message`);
  return r.msgs[0].result;
}

/**
 * Calls edit-note as a caller that has just read the note: expectedMtime and expectedHash are
 * taken from the file on disk, unless the arguments give their own. For a note that does not
 * exist, placeholder values are sent.
 * @param {object} args - edit-note arguments.
 * @returns {Promise<object>} The MCP result object from the tool call.
 */
async function editNote(args) {
  const abs = path.join(vaultDir, args.folder ?? '', args.filename);
  let expectedMtime = '2026-01-01T00:00:00.000Z';
  let expectedHash = '0'.repeat(64);
  try {
    expectedMtime = (await fs.stat(abs)).mtime.toISOString();
    expectedHash = readHash(await fs.readFile(abs, 'utf8'));
  } catch { /* a missing note: the placeholders stand */ }
  return callTool('edit-note', { expectedMtime, expectedHash, ...args });
}

// ── global setup / teardown ───────────────────────────────────────────────

before(async () => {
  vaultDir  = await fs.mkdtemp(path.join(os.tmpdir(), 'server-test-'));
  vaultName = path.basename(vaultDir);

  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-test-config-'));
  configPath = path.join(configDir, 'obsidian-mcp.json');
  await fs.writeFile(configPath, JSON.stringify({
    listenPort: PORT,
    mcpBaseUrl: BASE_URL,
    denyPaths: [DENY_DIR],
    denyBinaryPaths: ['protected-bin', '**/*.locked.pdf'],
    readMaxBytes: 4096,
    readNoteMaxChars: 2000,
    vaults: { [vaultName]: { path: vaultDir } },
  }));

  serverProc = spawn('node', [SERVER_ENTRY], {
    env: {
      ...process.env,
      CONFIG_PATH: configPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    let out = '';
    const onData = chunk => {
      out += chunk.toString();
      if (out.includes('listening')) resolve();
    };
    serverProc.stdout.on('data', onData);
    serverProc.stderr.on('data', onData);
    serverProc.on('exit', code => reject(new Error(`server exited early with code ${code}\n${out}`)));
    setTimeout(() => reject(new Error(`server startup timeout\n${out}`)), 15_000);
  });
});

after(async () => {
  serverProc.kill();
  await fs.rm(vaultDir, { recursive: true, force: true });
  await fs.rm(path.dirname(configPath), { recursive: true, force: true });
});

// ── list-vaults ─────────────────────────────────────────────────

describe('list-vaults', () => {
  it('returns the vault name', async () => {
    const sid = await initSession();
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name: 'list-vaults', arguments: {} },
    }, sid);
    assert.equal(r.msgs.length, 1);
    const text = r.msgs[0].result.content[0].text;
    assert.ok(text.includes(vaultName), `expected vault name in: ${text}`);
    assert.ok(!r.msgs[0].result.isError);
  });
});

// ── ping ──────────────────────────────────────────────────────────────────

describe('companion skills and agents', () => {
  const PKG_VERSION = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;

  async function initialize(port = PORT) {
    const r = await post({
      jsonrpc: '2.0', id: '1', method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    }, undefined, port);
    return r.msgs[0].result;
  }

  async function toolsList() {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'tools/list' }, sid);
    return r.msgs[0].result.tools;
  }

  it('initialize carries instructions that name get-setup-status, under 1,000 characters', async () => {
    const { instructions } = await initialize();
    assert.equal(typeof instructions, 'string');
    assert.ok(instructions.length < 1000, `${instructions.length} characters`);
    assert.ok(instructions.includes('get-setup-status'));
    assert.equal(instructions, SETUP_INSTRUCTIONS);
  });

  it('the instructions are the same for every client', async () => {
    const a = await initialize();
    const r = await post({
      jsonrpc: '2.0', id: '1', method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'someone-else', version: '9' } },
    });
    assert.equal(r.msgs[0].result.instructions, a.instructions);
  });

  it('initialize reports the version in package.json', async () => {
    const { serverInfo } = await initialize();
    assert.equal(serverInfo.name, 'obsidian-mcp-brain');
    assert.equal(serverInfo.version, PKG_VERSION);
  });

  it('get-setup-status is listed and takes no parameters', async () => {
    const tool = (await toolsList()).find(t => t.name === 'get-setup-status');
    assert.ok(tool, 'get-setup-status is listed');
    assert.deepEqual(tool.inputSchema.properties ?? {}, {});
    assert.ok(!tool.inputSchema.required?.length);
  });

  it('get-setup-status returns the server version, every companion and every surface\'s steps', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'tools/call', params: { name: 'get-setup-status', arguments: {} } }, sid);
    const result = r.msgs[0].result;
    assert.ok(!result.isError);
    const text = result.content[0].text;
    assert.equal(text, setupStatusText(PKG_VERSION));
    assert.ok(text.includes(PKG_VERSION));
    for (const c of COMPANIONS) assert.ok(text.includes(c.name), c.name);
    assert.ok(text.includes('/plugin marketplace add'));
    assert.ok(text.includes('Upload plugin'));
    assert.ok(text.includes('Cowork'));
    assert.ok(text.includes('/home/claude'));
  });

  it('upload-file points to the setup tool and the permission rule, and offers create-file', async () => {
    const d = (await toolsList()).find(t => t.name === 'upload-file').description;
    assert.ok(d.includes('get-setup-status'));
    assert.ok(d.includes('permissions.allow'));
    assert.ok(d.includes('create-file'));
  });

  it('read-file points to the setup tool and names its skill', async () => {
    const d = (await toolsList()).find(t => t.name === 'read-file').description;
    assert.ok(d.includes('get-setup-status'));
    assert.ok(d.includes('read-file skill'));
  });

  it('create-file points to upload-file for a large file', async () => {
    const d = (await toolsList()).find(t => t.name === 'create-file').description;
    assert.ok(d.includes('upload-file'));
    assert.ok(d.includes('get-setup-status'));
  });

  it('the tool texts point to the setup tool and do not repeat the install steps', async () => {
    for (const name of ['upload-file', 'replace-file', 'read-file', 'create-file']) {
      const d = (await toolsList()).find(t => t.name === name).description;
      assert.ok(!d.includes('/plugin marketplace add'), name);
      assert.ok(!d.includes('Upload plugin'), name);
    }
  });
});

describe('ping', () => {
  it('answers with an empty result', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'ping' }, sid);
    assert.equal(r.msgs.length, 1);
    assert.deepEqual(r.msgs[0].result, {});
  });
});

// ── unknown method / unknown tool ───────────────────────────────────────────

describe('unrecognized requests', () => {
  it('returns a JSON-RPC Method not found error for an unknown top-level method', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'not-a-real-method' }, sid);
    assert.equal(r.msgs.length, 1);
    assert.equal(r.msgs[0].error?.code, -32601);
  });

  it('returns isError for an unknown tool name', async () => {
    const result = await callTool('not-a-real-tool', {});
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Unknown tool'));
  });
});

// ── list-notes ────────────────────────────────────────────────────────────

describe('list-notes', () => {
  before(async () => {
    await writeVaultNote('inbox/todo.md', '# Todo');
    await writeVaultNote('projects/alpha.md', '# Alpha');
    await writeVaultNote('projects/beta.md', '# Beta');
    await writeVaultNote(`${DENY_DIR}/secret.md`, '# Secret');
  });

  it('returns all non-denied notes sorted', async () => {
    const result = await callTool('list-notes', {});
    const text = result.content[0].text;
    assert.ok(text.includes('inbox/todo.md'));
    assert.ok(text.includes('projects/alpha.md'));
    assert.ok(!text.includes(`${DENY_DIR}/secret.md`), 'denied notes must not appear');
    assert.ok(!result.isError);
  });

  it('scopes to a subfolder', async () => {
    const result = await callTool('list-notes', { path: 'projects' });
    const text = result.content[0].text;
    assert.ok(text.includes('projects/alpha.md'));
    assert.ok(text.includes('projects/beta.md'));
    assert.ok(!text.includes('inbox/todo.md'));
    assert.ok(!result.isError);
  });

  it('includes a tab-separated ISO 8601 last-modified timestamp on each line', async () => {
    const result = await callTool('list-notes', { path: 'projects' });
    const lines = result.content[0].text.split('\n');
    assert.equal(lines.length, 2);
    for (const line of lines) {
      const [notePath, iso] = line.split('\t');
      assert.ok(notePath.startsWith('projects/'));
      assert.ok(!Number.isNaN(Date.parse(iso)), `expected valid ISO timestamp, got: ${iso}`);
    }
  });

  it('returns isError when path scope is denied', async () => {
    const result = await callTool('list-notes', { path: DENY_DIR });
    assert.ok(result.isError, 'denied scope should return isError');
  });

  it('unknown vault returns isError', async () => {
    const sid = await initSession();
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name: 'list-notes', arguments: { vault: 'no-such-vault' } },
    }, sid);
    assert.ok(r.msgs[0].result.isError);
  });

  describe('notes only', () => {
    const DIR = 'ext-list';
    const paths = (result) => result.content[0].text.split('\n').filter(Boolean).map(l => l.split('\t')[0]).sort();

    before(async () => {
      await writeVaultNote(`${DIR}/note.md`, '# Note');
      await writeVaultNote(`${DIR}/UPPER.MD`, '# Upper');
      await writeVaultNote(`${DIR}/scan.pdf`, '%PDF-1.4');
      await writeVaultNote(`${DIR}/README`, 'no extension');
      await writeVaultNote(`${DIR}/sub/deep.pdf`, '%PDF-1.4');
    });

    it('lists the .md notes only, each with path and mtime', async () => {
      const r = await callTool('list-notes', { path: DIR });
      assert.deepEqual(paths(r), [`${DIR}/UPPER.MD`, `${DIR}/note.md`].sort());
      for (const line of r.content[0].text.split('\n')) assert.equal(line.split('\t').length, 2);
    });

    it('refuses an extension argument of any value, naming list-files', async () => {
      for (const extension of ['md', 'pdf', '*', '', '.pdf', 'p*', 5, null, ['pdf']]) {
        const r = await callTool('list-notes', { path: DIR, extension });
        assert.ok(r.isError, JSON.stringify(extension));
        assert.ok(r.content[0].text.includes('list-files'), r.content[0].text);
        assert.ok(!/scan\.pdf|note\.md/.test(r.content[0].text), 'nothing is listed');
      }
    });

    it('refuses extension even when no path is given', async () => {
      const r = await callTool('list-notes', { extension: 'pdf' });
      assert.ok(r.isError);
      assert.ok(r.content[0].text.includes('list-files'));
    });

    it('judges the denied scope before the extension, so the refusal says nothing about either', async () => {
      const r = await callTool('list-notes', { path: DENY_DIR, extension: 'pdf' });
      assert.ok(r.isError);
      assert.equal(r.content[0].text, 'Access denied');
    });

    symlinkedScopeTests('list-notes');

    it('lists only notes when the scope is itself a hidden folder', async () => {
      await writeVaultNote('.hidden-scope/secret.pdf', '%PDF-1.4');
      await writeVaultNote('.hidden-scope/inside.md', '# Inside');
      const r = await callTool('list-notes', { path: '.hidden-scope' });
      assert.deepEqual(paths(r), ['.hidden-scope/inside.md']);
    });

    it('applies denyPaths to the scope and to each note', async () => {
      await writeVaultNote(`${DENY_DIR}/secret-note.md`, '# Secret');
      const scoped = await callTool('list-notes', { path: DENY_DIR });
      assert.ok(scoped.isError, 'denied scope refused');
      const whole = await callTool('list-notes', {});
      assert.ok(!paths(whole).includes(`${DENY_DIR}/secret-note.md`), 'denied note left out');
    });

    it('refuses a denied scope however it is written', async () => {
      for (const p of [`../${DENY_DIR}`, `/${DENY_DIR}`, `ext-list/../${DENY_DIR}`, `${DENY_DIR}/`]) {
        const r = await callTool('list-notes', { path: p });
        assert.ok(r.isError, p);
      }
    });

    it('declares no extension parameter and does not offer other file types', async () => {
      const sid = await initSession();
      const r = await post({ jsonrpc: '2.0', id: '9', method: 'tools/list' }, sid);
      const tool = r.msgs[0].result.tools.find(t => t.name === 'list-notes');
      assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['path', 'vault']);
      assert.ok(!/extension/i.test(tool.description), tool.description);
      assert.ok(tool.description.includes('list-files'), 'points to list-files for other files');
    });
  });
});



// A scope that is, or passes through, a symlink is not followed: not out of the vault, not into a
// denied folder, and not through a link in the middle of the path.
function symlinkedScopeTests(tool, args = {}) {
  describe('symlinked scope', () => {
    let outside;
    before(async () => {
      outside = await fs.mkdtemp(path.join(os.tmpdir(), 'lscope-outside-'));
      await fs.writeFile(path.join(outside, 'leak.md'), '# leak');
      await writeVaultNote(`${DENY_DIR}/inner.md`, '# denied');
      await writeVaultNote('lscope-real/ok.md', '# ok');
      await fs.symlink(outside, path.join(vaultDir, `${tool}-lnk-out`));
      await fs.symlink(path.join(vaultDir, DENY_DIR), path.join(vaultDir, `${tool}-lnk-deny`));
      await fs.symlink(outside, path.join(vaultDir, 'lscope-real', `${tool}-lnk-mid`));
    });
    after(() => fs.rm(outside, { recursive: true, force: true }));

    for (const [label, scope] of [
      ['a link to a folder outside the vault', `${tool}-lnk-out`],
      ['a link to a denied folder inside the vault', `${tool}-lnk-deny`],
      ['a path through a link', `lscope-real/${tool}-lnk-mid`],
    ]) {
      it(`lists nothing for ${label}`, async () => {
        const r = await callTool(tool, { path: scope, ...args });
        assert.ok(!/leak\.md|inner\.md/.test(r.content[0].text), r.content[0].text);
        assert.ok(r.isError || /^No /.test(r.content[0].text), r.content[0].text);
      });
    }
  });
}

// ── list-files ────────────────────────────────────────────────────────────

describe('list-files', () => {
  const DIR = 'lf-list';
  const lines = (result) => result.content[0].text.split('\n').filter(Boolean).map(l => l.split('\t'));
  const paths = (result) => lines(result).map(f => f[0]).sort();

  before(async () => {
    await writeVaultNote(`${DIR}/note.md`, '# Note');
    await writeVaultNote(`${DIR}/UPPER.MD`, '# Upper');
    await writeVaultNote(`${DIR}/scan.pdf`, '%PDF-1.4 scan');
    await writeVaultNote(`${DIR}/photo.PNG`, 'png');
    await writeVaultNote(`${DIR}/tool.sh`, '#!/bin/sh\necho hi\n');
    await writeVaultNote(`${DIR}/README`, 'no extension');
    await writeVaultNote(`${DIR}/sub/deep.pdf`, '%PDF-1.4 deep');
    await writeVaultNote(`${DIR}/.obsidian/workspace.json`, '{}');
    await writeVaultNote(`${DIR}/.hidden.pdf`, '%PDF-1.4');
    await writeVaultNote(`${DENY_DIR}/secret.pdf`, '%PDF-1.4');
    await writeVaultNote(`${DENY_DIR}/secret.md`, '# Secret');
    await writeVaultNote('protected-bin/locked.pdf', '%PDF-1.4 locked');
    await fs.symlink(path.join(vaultDir, DIR, 'scan.pdf'), path.join(vaultDir, DIR, 'link.pdf'));
  });

  symlinkedScopeTests('list-files');

  it('lists every file type by default, not only notes', async () => {
    const r = await callTool('list-files', { path: DIR });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.deepEqual(paths(r), [
      `${DIR}/README`, `${DIR}/UPPER.MD`, `${DIR}/note.md`, `${DIR}/photo.PNG`,
      `${DIR}/scan.pdf`, `${DIR}/sub/deep.pdf`, `${DIR}/tool.sh`,
    ].sort());
  });

  it('returns sorted lines of path, ISO 8601 mtime and size in bytes, and nothing else', async () => {
    const r = await callTool('list-files', { path: DIR });
    const rows = lines(r);
    assert.deepEqual(rows.map(f => f[0]), [...rows.map(f => f[0])].sort());
    for (const fields of rows) {
      assert.equal(fields.length, 3, fields.join('|'));
      const [name, iso, size] = fields;
      const stat = await fs.stat(path.join(vaultDir, name));
      assert.equal(iso, stat.mtime.toISOString());
      assert.equal(size, String(stat.size));
    }
    const pdf = rows.find(f => f[0] === `${DIR}/scan.pdf`);
    assert.equal(pdf[2], String(Buffer.byteLength('%PDF-1.4 scan')));
  });

  it('gives the same mtime for a file as list-notes does', async () => {
    const files = lines(await callTool('list-files', { path: DIR })).find(f => f[0] === `${DIR}/note.md`);
    const notes = lines(await callTool('list-notes', { path: DIR })).find(f => f[0] === `${DIR}/note.md`);
    assert.equal(files[1], notes[1]);
  });

  it('filters by extension, case-insensitively, with wildcards', async () => {
    assert.deepEqual(paths(await callTool('list-files', { path: DIR, extension: 'pdf' })),
      [`${DIR}/scan.pdf`, `${DIR}/sub/deep.pdf`].sort());
    assert.deepEqual(paths(await callTool('list-files', { path: DIR, extension: 'png' })), [`${DIR}/photo.PNG`]);
    assert.deepEqual(paths(await callTool('list-files', { path: DIR, extension: 'p*' })),
      [`${DIR}/photo.PNG`, `${DIR}/scan.pdf`, `${DIR}/sub/deep.pdf`].sort());
    assert.deepEqual(paths(await callTool('list-files', { path: DIR, extension: 'sh' })), [`${DIR}/tool.sh`]);
  });

  it('lists every file for the explicit extension *, including one with no extension', async () => {
    const got = paths(await callTool('list-files', { path: DIR, extension: '*' }));
    assert.deepEqual(got, paths(await callTool('list-files', { path: DIR })));
    assert.ok(got.includes(`${DIR}/README`));
  });

  it('scopes with path', async () => {
    assert.deepEqual(paths(await callTool('list-files', { path: `${DIR}/sub` })), [`${DIR}/sub/deep.pdf`]);
  });

  it('does not list hidden names or symbolic links', async () => {
    const got = paths(await callTool('list-files', { path: DIR }));
    assert.ok(!got.some(p => p.includes('.obsidian')), 'hidden folder skipped');
    assert.ok(!got.includes(`${DIR}/.hidden.pdf`), 'hidden file skipped');
    assert.ok(!got.includes(`${DIR}/link.pdf`), 'symbolic link not listed');
  });

  it('applies denyPaths to the scope and to each file', async () => {
    const scoped = await callTool('list-files', { path: DENY_DIR });
    assert.ok(scoped.isError, 'denied scope refused');
    const whole = paths(await callTool('list-files', {}));
    assert.ok(!whole.some(p => p.startsWith(`${DENY_DIR}/`)), 'denied files left out');
    assert.ok(whole.includes(`${DIR}/scan.pdf`));
  });

  it('refuses a denied scope however it is written', async () => {
    for (const p of [`../${DENY_DIR}`, `/${DENY_DIR}`, `${DIR}/../${DENY_DIR}`, `${DENY_DIR}/`]) {
      const r = await callTool('list-files', { path: p });
      assert.ok(r.isError, p);
    }
  });

  it('lists a file that denyBinaryPaths protects, with its size and mtime but nothing from inside it', async () => {
    const r = await callTool('list-files', { extension: 'pdf' });
    const row = lines(r).find(f => f[0] === 'protected-bin/locked.pdf');
    assert.ok(row, 'protected name is listed, as list-notes lists it');
    const stat = await fs.stat(path.join(vaultDir, 'protected-bin/locked.pdf'));
    assert.equal(row.join('\t'),
      `protected-bin/locked.pdf\t${stat.mtime.toISOString()}\t${Buffer.byteLength('%PDF-1.4 locked')}`);
  });

  it('lists only notes when the scope is itself a hidden folder', async () => {
    await writeVaultNote('.lf-hidden-scope/secret.pdf', '%PDF-1.4');
    await writeVaultNote('.lf-hidden-scope/inside.md', '# Inside');
    const r = await callTool('list-files', { path: '.lf-hidden-scope' });
    assert.deepEqual(paths(r), ['.lf-hidden-scope/inside.md']);
  });

  it('says which extension matched nothing, and that a folder holds no files', async () => {
    const none = await callTool('list-files', { path: DIR, extension: 'zip' });
    assert.ok(!none.isError);
    assert.ok(none.content[0].text.includes('zip'), none.content[0].text);
    await fs.mkdir(path.join(vaultDir, 'lf-empty'), { recursive: true });
    const empty = await callTool('list-files', { path: 'lf-empty' });
    assert.ok(!empty.isError);
    assert.ok(/no files/i.test(empty.content[0].text), empty.content[0].text);
  });

  it('refuses a bad extension pattern', async () => {
    for (const extension of ['a'.repeat(65), 'pdf ', 5, null, ['pdf'], '.pdf', '*.pdf', 'a/b', '']) {
      const r = await callTool('list-files', { path: DIR, extension });
      assert.ok(r.isError, JSON.stringify(extension));
      assert.ok(/extension/i.test(r.content[0].text));
    }
  });

  it('answers an unknown vault with an error', async () => {
    const sid = await initSession();
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name: 'list-files', arguments: { vault: 'no-such-vault' } },
    }, sid);
    assert.ok(r.msgs[0].result.isError);
  });

  it('takes no way to ask for a hash, and says every file type is listed', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '9', method: 'tools/list' }, sid);
    const tool = r.msgs[0].result.tools.find(t => t.name === 'list-files');
    assert.ok(tool, 'list-files is advertised');
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['extension', 'path', 'vault']);
    assert.deepEqual(tool.inputSchema.required, ['vault']);
    assert.ok(/every|any/i.test(tool.description));
    assert.ok(!/sha-?256|hash|digest/i.test(tool.description + JSON.stringify(tool.inputSchema)));
    assert.equal(tool.title, 'List files');
  });

  it('list-notes lists notes only, as path and mtime', async () => {
    const r = await callTool('list-notes', { path: DIR });
    assert.deepEqual(paths(r), [`${DIR}/UPPER.MD`, `${DIR}/note.md`].sort());
    for (const fields of lines(r)) assert.equal(fields.length, 2, 'list-notes still has path and mtime only');
  });

  it('is what the other file tools point to for finding a file', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '10', method: 'tools/list' }, sid);
    for (const name of ['create-file', 'fetch-file', 'replace-file', 'read-file', 'move-file']) {
      const tool = r.msgs[0].result.tools.find(t => t.name === name);
      assert.ok(tool.description.includes('list-files'), `${name} should point to list-files`);
      assert.ok(!/list-notes with extension/i.test(tool.description), `${name} still sends the agent to list-notes`);
    }
  });
});

// ── list-tags ─────────────────────────────────────────────────────────────

describe('list-tags', () => {
  before(async () => {
    await writeVaultNote('tagged/a.md', '---\ntags: [cooking, travel]\n---\nBody.');
    await writeVaultNote('tagged/b.md', '---\ntags:\n  - cooking\n  - photography\n---\nBody.');
    await writeVaultNote(`${DENY_DIR}/private-tags.md`, '---\ntags: [hidden]\n---\n');
  });

  it('returns each tag with its note count, sorted by tag, excluding denied paths', async () => {
    const result = await callTool('list-tags', {});
    assert.ok(!result.isError);
    const lines = result.content[0].text.split('\n');
    for (const line of lines) assert.match(line, /^[^\t]+\t[1-9][0-9]*$/);
    const tags = lines.map(l => l.split('\t')[0]);
    assert.deepEqual(tags, [...tags].sort());
    assert.ok(tags.includes('travel'));
    assert.ok(!tags.includes('hidden'), 'tags from denied notes must not appear');
  });

  it('scopes to a subfolder and counts only the notes there', async () => {
    const result = await callTool('list-tags', { path: 'tagged' });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, 'cooking\t2\nphotography\t1\ntravel\t1');
  });

  it('does not count a denied note towards a tag that others carry', async () => {
    await writeVaultNote('tagged-shared/a.md', '---\ntags: [shared-with-denied]\n---\n');
    await writeVaultNote(`${DENY_DIR}/shared.md`, '---\ntags: [shared-with-denied]\n---\n');
    const result = await callTool('list-tags', {});
    assert.ok(result.content[0].text.split('\n').includes('shared-with-denied\t1'));
  });

  it('counts a tag repeated within one note once', async () => {
    await writeVaultNote('tagged-twice/a.md', '---\ntags: [echo, echo]\n---\n');
    const result = await callTool('list-tags', { path: 'tagged-twice' });
    assert.equal(result.content[0].text, 'echo\t1');
  });

  it('returns isError when path scope is denied', async () => {
    const result = await callTool('list-tags', { path: DENY_DIR });
    assert.ok(result.isError);
  });
});

// ── search-tags ────────────────────────────────────────────────────────────

describe('search-tags', () => {
  before(async () => {
    await writeVaultNote('searchable/one.md', '---\ntags: [project, active]\n---\n');
    await writeVaultNote('searchable/two.md', '---\ntags: [project, archived]\n---\n');
    await writeVaultNote('searchable/three.md', '---\ntags: [personal]\n---\n');
    await writeVaultNote(`${DENY_DIR}/denied-tag.md`, '---\ntags: [project]\n---\n');
  });

  it('finds notes with a single tag', async () => {
    const result = await callTool('search-tags', { tags: ['project'] });
    const text = result.content[0].text;
    assert.ok(text.includes('searchable/one.md'));
    assert.ok(text.includes('searchable/two.md'));
    assert.ok(!text.includes(`${DENY_DIR}/denied-tag.md`));
    assert.ok(!result.isError);
  });

  it('requires ALL tags (AND logic)', async () => {
    const result = await callTool('search-tags', { tags: ['project', 'active'] });
    const text = result.content[0].text;
    assert.ok(text.includes('searchable/one.md'));
    assert.ok(!text.includes('searchable/two.md'), 'archived note should not match active+project');
    assert.ok(!result.isError);
  });

  it('returns no notes found when no match', async () => {
    const result = await callTool('search-tags', { tags: ['nonexistent-tag-xyz'] });
    assert.ok(result.content[0].text.includes('No notes found'));
    assert.ok(!result.isError);
  });

  it('returns isError for empty tags array', async () => {
    const result = await callTool('search-tags', { tags: [] });
    assert.ok(result.isError);
  });

  it('returns isError when path scope is denied', async () => {
    const result = await callTool('search-tags', { tags: ['project'], path: DENY_DIR });
    assert.ok(result.isError);
  });
});

// ── new-notes / changed-notes ─────────────────────────────────────────────

describe('new-notes', () => {
  before(async () => {
    await writeVaultNote(`${DENY_DIR}/denied-new.md`, '# Secret');
  });

  it('returns notes created within default 7-day window', async () => {
    await writeVaultNote('recent/new-note.md', '# New');
    const result = await callTool('new-notes', {});
    assert.ok(result.content[0].text.includes('recent/new-note.md'));
    assert.ok(!result.isError);
  });

  it('returns notes created since a provided timestamp', async () => {
    await writeVaultNote('recent/since-note.md', '# Since');
    const since = new Date(Date.now() - 5000).toISOString(); // 5 seconds ago
    const result = await callTool('new-notes', { since });
    assert.ok(result.content[0].text.includes('recent/since-note.md'));
    assert.ok(!result.isError);
  });

  it('returns isError for an invalid since timestamp', async () => {
    const result = await callTool('new-notes', { since: 'not-a-date' });
    assert.ok(result.isError);
  });

  it('returns isError when path scope is denied', async () => {
    const result = await callTool('new-notes', { path: DENY_DIR });
    assert.ok(result.isError);
  });

  it('excludes denied notes from vault-wide results', async () => {
    const result = await callTool('new-notes', {});
    assert.ok(!result.content[0].text.includes(`${DENY_DIR}/denied-new.md`));
  });
});

describe('changed-notes', () => {
  before(async () => {
    await writeVaultNote(`${DENY_DIR}/denied-changed.md`, '# Secret');
  });

  it('returns recently modified notes', async () => {
    await writeVaultNote('recent/changed-note.md', '# Changed');
    const result = await callTool('changed-notes', {});
    assert.ok(result.content[0].text.includes('recent/changed-note.md'));
    assert.ok(!result.isError);
  });

  it('excludes notes modified before the since timestamp', async () => {
    await writeVaultNote('recent/old-note.md', '# Old');
    const since = new Date(Date.now() + 5000).toISOString(); // 5 seconds in the future
    const result = await callTool('changed-notes', { since });
    assert.ok(!result.content[0].text.includes('recent/old-note.md'));
    assert.ok(!result.isError);
  });

  it('returns isError for an invalid since timestamp', async () => {
    const result = await callTool('changed-notes', { since: 'not-a-date' });
    assert.ok(result.isError);
  });

  it('returns isError when path scope is denied', async () => {
    const result = await callTool('changed-notes', { path: DENY_DIR });
    assert.ok(result.isError);
  });

  it('excludes denied notes from vault-wide results', async () => {
    const result = await callTool('changed-notes', {});
    assert.ok(!result.content[0].text.includes(`${DENY_DIR}/denied-changed.md`));
  });
});

// ── read-note ─────────────────────────────────────────────────────────────

describe('read-note', () => {
  before(async () => {
    await writeVaultNote('readable/hello.md', '# Hello\nsome content here');
    await writeVaultNote(`${DENY_DIR}/nope.md`, '# Secret');
  });

  it('reads an existing note', async () => {
    const result = await callTool('read-note', { folder: 'readable', filename: 'hello.md' });
    assert.ok(result.content[0].text.includes('some content here'));
    assert.ok(!result.isError);
  });

  it('includes the last-modified time as a second content item, without touching the note text', async () => {
    const result = await callTool('read-note', { folder: 'readable', filename: 'hello.md' });
    assert.equal(result.content[0].text, '# Hello\nsome content here');
    assert.ok(result.content[1].text.startsWith('Last-Modified: '));
    const iso = result.content[1].text.replace('Last-Modified: ', '');
    assert.ok(!Number.isNaN(Date.parse(iso)), `expected valid ISO timestamp, got: ${iso}`);
  });

  it('returns isError for a missing note', async () => {
    const result = await callTool('read-note', { filename: 'does-not-exist.md' });
    assert.ok(result.isError);
  });

  it('returns isError when note is in denied path', async () => {
    const result = await callTool('read-note', { folder: DENY_DIR, filename: 'nope.md' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('returns isError when filename is missing', async () => {
    const result = await callTool('read-note', { folder: 'readable', filename: '' });
    assert.ok(result.isError);
  });
});

// ── read-note: outline, heading, size limit ───────────────────────────────

describe('read-note sections', () => {
  const NOTE = '# Top\nintro\n## One\nfirst\n\n## Two\nsecond\n### Deep\nnested\n# Top\nagain\n';
  const filler = 'x'.repeat(1500);

  before(async () => {
    await writeVaultNote('sections/note.md', NOTE);
    await writeVaultNote('sections/crlf.md', '# A\r\nbody\r\n## B\r\ninner\r\n');
    await writeVaultNote('sections/plain.md', 'no headings here\n');
    await writeVaultNote('sections/big.md', `# Small\nshort\n# Big\n${filler}\n## Part 1\n${filler}\n## Part 2\nend\n`);
    await writeVaultNote('sections/huge.md', `# Only\n${'y'.repeat(2500)}\n`);
    await writeVaultNote('sections/nohead.md', `${'z'.repeat(2500)}\n`);
    await writeVaultNote('sections/pic.svg', '<svg/>');
    await writeVaultNote(`${DENY_DIR}/sections.md`, '# Secret\nbody');
  });

  const outline = (args) => callTool('read-note', { folder: 'sections', outline: true, ...args });

  describe('outline', () => {
    it('lists headings with line range, size, occurrence and text', async () => {
      const r = await outline({ filename: 'note.md' });
      assert.ok(!r.isError, JSON.stringify(r));
      const lines = r.content[0].text.split('\n');
      assert.match(lines[0], /^\d+ characters, 11 lines, 5 headings$/);
      const row = (range, heading, occurrence, total, text) =>
        `lines ${range} | ${outlineChars(NOTE, heading, occurrence)} chars | occurrence ${occurrence} of ${total} | ${text}`;
      assert.deepEqual(lines.slice(1), [
        row('1-9', 'Top', 1, 2, '# Top'),
        row('3-4', 'One', 1, 1, '## One'),
        row('6-9', 'Two', 1, 1, '## Two'),
        row('8-9', 'Deep', 1, 1, '### Deep'),
        row('10-11', 'Top', 2, 2, '# Top'),
      ]);
    });

    it('also returns the last-modified time', async () => {
      const r = await outline({ filename: 'note.md' });
      assert.ok(r.content[1].text.startsWith('Last-Modified: '));
    });

    it('says so when a note has no headings', async () => {
      const r = await outline({ filename: 'plain.md' });
      assert.ok(!r.isError);
      assert.match(r.content[0].text, /no headings/i);
    });

    it('finds the headings of a CRLF note', async () => {
      const r = await outline({ filename: 'crlf.md' });
      assert.match(r.content[0].text, /2 headings/);
      assert.ok(r.content[0].text.includes('| # A'));
    });

    it('is not subject to the size limit', async () => {
      const r = await outline({ filename: 'huge.md' });
      assert.ok(!r.isError, JSON.stringify(r));
    });

    it('is refused for a denied path', async () => {
      const r = await callTool('read-note', { folder: DENY_DIR, filename: 'sections.md', outline: true });
      assert.ok(r.isError);
      assert.ok(r.content[0].text.includes('Access denied'));
    });

    it('is refused for a file that is not a markdown note', async () => {
      const r = await outline({ filename: 'pic.svg' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /\.md/);
    });
  });

  describe('heading', () => {
    it('returns the heading line and the section, sub-sections included', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', heading: 'Two' });
      assert.ok(!r.isError, JSON.stringify(r));
      assert.equal(r.content[0].text, '## Two\nsecond\n### Deep\nnested');
      assert.ok(r.content[1].text.startsWith('Last-Modified: '));
    });

    it('uses occurrence to choose between repeated headings', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', heading: 'Top', occurrence: 2 });
      assert.equal(r.content[0].text, '# Top\nagain');
    });

    it('lists the matches when a heading is ambiguous', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', heading: 'Top' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /ambiguous/i);
      assert.match(r.content[0].text, /occurrence/);
    });

    it('is an error for an unknown heading', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', heading: 'Nope' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /not found/i);
    });

    it('reads a section of a CRLF note', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'crlf.md', heading: 'A' });
      assert.equal(r.content[0].text, '# A\r\nbody\r\n## B\r\ninner');
    });

    it('accepts a heading exactly as the outline printed it, then edit-note accepts the same', async () => {
      const o = await outline({ filename: 'note.md' });
      const line = o.content[0].text.split('\n').find(l => l.endsWith('| ## One'));
      const text = line.split(' | ').slice(3).join(' | ').replace(/^#+ /, '');
      const read = await callTool('read-note', { folder: 'sections', filename: 'note.md', heading: text });
      assert.equal(read.content[0].text, '## One\nfirst');
      const edit = await editNote({ folder: 'sections', filename: 'note.md', operation: 'replace-section', heading: text, content: 'first' });
      assert.ok(!edit.isError, JSON.stringify(edit));
    });

    it('is refused for a denied path', async () => {
      const r = await callTool('read-note', { folder: DENY_DIR, filename: 'sections.md', heading: 'Secret' });
      assert.ok(r.isError);
      assert.ok(r.content[0].text.includes('Access denied'));
    });

    it('is refused for a file that is not a markdown note', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'pic.svg', heading: 'x' });
      assert.ok(r.isError);
    });
  });

  describe('argument combinations', () => {
    it('refuses outline together with heading', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', outline: true, heading: 'One' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /outline.*heading|heading.*outline/i);
    });

    it('refuses occurrence without heading', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', occurrence: 1 });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /occurrence/i);
    });

    it('refuses an empty heading', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', heading: '' });
      assert.ok(r.isError);
    });
  });

  describe('operation', () => {
    const FM = '---\ntitle: T\ntags: [a]\n---';
    const FM_NOTE = `${FM}\n# Body\ntext\n`;
    const read = (args) => callTool('read-note', { folder: 'sections-op', ...args });
    const hashOf = (r) => r.content.find(c => c.text.startsWith('Read-Hash: '))?.text.slice('Read-Hash: '.length);
    const mtimeOf = (r) => r.content.find(c => c.text.startsWith('Last-Modified: '))?.text.slice('Last-Modified: '.length);

    before(async () => {
      await writeVaultNote('sections-op/fm.md', FM_NOTE);
      await writeVaultNote('sections-op/crlf.md', '---\r\ntitle: T\r\n---\r\n# Body\r\n');
      await writeVaultNote('sections-op/plain.md', '# Just a heading\ntext\n');
      await writeVaultNote('sections-op/big.md', `---\ntitle: Big\n---\n${'y'.repeat(2500)}\n`);
      await writeVaultNote('sections-op/pic.svg', '<svg/>');
      await writeVaultNote(`${DENY_DIR}/sections-op.md`, '---\ntitle: Secret\n---\nbody');
    });

    it('read returns the whole note, as no operation does', async () => {
      const explicit = await read({ filename: 'fm.md', operation: 'read' });
      const implicit = await read({ filename: 'fm.md' });
      assert.ok(!explicit.isError, JSON.stringify(explicit));
      assert.deepEqual(explicit.content, implicit.content);
      assert.equal(explicit.content[0].text, FM_NOTE);
    });

    it('outline lists the headings, as outline: true does', async () => {
      const viaOperation = await read({ filename: 'fm.md', operation: 'outline' });
      const viaAlias = await read({ filename: 'fm.md', outline: true });
      assert.ok(!viaOperation.isError, JSON.stringify(viaOperation));
      assert.deepEqual(viaOperation.content, viaAlias.content);
    });

    it('section reads one section, as heading alone does', async () => {
      const viaOperation = await read({ filename: 'fm.md', operation: 'section', heading: 'Body' });
      const viaAlias = await read({ filename: 'fm.md', heading: 'Body' });
      assert.ok(!viaOperation.isError, JSON.stringify(viaOperation));
      assert.deepEqual(viaOperation.content, viaAlias.content);
    });

    it('section takes occurrence', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md', operation: 'section', heading: 'Top', occurrence: 2 });
      assert.ok(!r.isError, JSON.stringify(r));
      assert.equal(r.content[0].text, '# Top\nagain');
    });

    it('refuses an operation that is not one of the four', async () => {
      const r = await read({ filename: 'fm.md', operation: 'delete' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /operation/);
    });

    it('refuses section without a heading', async () => {
      const r = await read({ filename: 'fm.md', operation: 'section' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /heading/);
    });

    for (const operation of ['read', 'outline', 'frontmatter']) {
      it(`refuses heading with ${operation}`, async () => {
        const r = await read({ filename: 'fm.md', operation, heading: 'Body' });
        assert.ok(r.isError);
        assert.match(r.content[0].text, /section/);
      });

      it(`refuses occurrence with ${operation}`, async () => {
        const r = await read({ filename: 'fm.md', operation, occurrence: 1 });
        assert.ok(r.isError);
        assert.match(r.content[0].text, /occurrence/);
      });
    }

    it('refuses outline given together with operation', async () => {
      for (const operation of ['read', 'outline', 'frontmatter']) {
        const r = await read({ filename: 'fm.md', operation, outline: true });
        assert.ok(r.isError, operation);
        assert.match(r.content[0].text, /outline/);
      }
    });

    for (const operation of ['outline', 'section', 'frontmatter']) {
      it(`refuses ${operation} on a file that is not a markdown note`, async () => {
        const r = await read({ filename: 'pic.svg', operation, heading: operation === 'section' ? 'x' : undefined });
        assert.ok(r.isError);
        assert.match(r.content[0].text, /markdown/);
      });
    }

    describe('frontmatter', () => {
      it('returns only the frontmatter block, with the note\'s last-modified time and read hash', async () => {
        const r = await read({ filename: 'fm.md', operation: 'frontmatter' });
        assert.ok(!r.isError, JSON.stringify(r));
        assert.equal(r.content.length, 3);
        assert.equal(r.content[0].text, FM);
        assert.ok(!JSON.stringify(r).includes('# Body'));
        assert.match(mtimeOf(r), /^\d{4}-\d{2}-\d{2}T/);
        assert.equal(hashOf(r), readHash(FM), 'the hash is the block\'s, not the whole note\'s');
        assert.notEqual(hashOf(r), hashOf(await read({ filename: 'fm.md' })));
      });

      it('gives a hash that edit-note accepts for a frontmatter field, and not for the body', async () => {
        await writeVaultNote('sections-op/editable.md', FM_NOTE);
        const fm = await read({ filename: 'editable.md', operation: 'frontmatter' });
        const edit = args => callTool('edit-note', {
          folder: 'sections-op', filename: 'editable.md',
          expectedMtime: mtimeOf(fm), expectedHash: hashOf(fm), ...args,
        });
        const refused = await edit({ operation: 'append', content: 'more\n' });
        assert.ok(refused.isError, JSON.stringify(refused));
        const set = await edit({ operation: 'set-frontmatter-field', field: 'priority', value: 'high' });
        assert.ok(!set.isError, JSON.stringify(set));
      });

      it('keeps the note\'s own line ending', async () => {
        const r = await read({ filename: 'crlf.md', operation: 'frontmatter' });
        assert.equal(r.content[0].text, '---\r\ntitle: T\r\n---');
      });

      it('returns an empty frontmatter, not an error, for a note without one', async () => {
        const r = await read({ filename: 'plain.md', operation: 'frontmatter' });
        assert.ok(!r.isError, JSON.stringify(r));
        assert.equal(r.content[0].text, '');
        assert.ok(mtimeOf(r));
        assert.equal(hashOf(r), readHash(''));
      });

      it('returns the frontmatter and its hash for a note over the limit', async () => {
        const r = await read({ filename: 'big.md', operation: 'frontmatter' });
        assert.ok(!r.isError, JSON.stringify(r));
        assert.equal(r.content[0].text, '---\ntitle: Big\n---');
        assert.ok(mtimeOf(r));
        assert.equal(hashOf(r), readHash('---\ntitle: Big\n---'));
        assert.equal(r.content.length, 3);
      });

      it('gives a note over the limit a hash that edit-note accepts, though the note cannot be read whole', async () => {
        await writeVaultNote('sections-op/big-edit.md', `---\ntitle: Big\n---\n${'y'.repeat(2500)}\n`);
        assert.ok((await read({ filename: 'big-edit.md' })).isError, 'a whole read is still refused');
        const fm = await read({ filename: 'big-edit.md', operation: 'frontmatter' });
        const edit = await callTool('edit-note', {
          folder: 'sections-op', filename: 'big-edit.md', operation: 'set-frontmatter-field', field: 'title', value: 'Bigger',
          expectedMtime: mtimeOf(fm), expectedHash: hashOf(fm),
        });
        assert.ok(!edit.isError, JSON.stringify(edit));
      });

      it('is refused for a note in a denied path', async () => {
        const r = await callTool('read-note', { folder: DENY_DIR, filename: 'sections-op.md', operation: 'frontmatter' });
        assert.ok(r.isError);
        assert.ok(r.content[0].text.includes('Access denied'));
        assert.ok(!JSON.stringify(r).includes('Secret'));
      });
    });
  });

  describe('size limit (readNoteMaxChars)', () => {
    it('refuses a whole note over the limit and points at the section reads', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'big.md' });
      assert.ok(r.isError);
      const text = r.content[0].text;
      assert.match(text, /\d+ characters/);
      assert.ok(text.includes('2000'), text);
      assert.match(text, /outline/);
      assert.match(text, /heading/);
      assert.equal(r.content.length, 1, 'no part of the note is returned');
      assert.ok(!text.includes('xxxxx'));
    });

    it('reads a whole note at or under the limit', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'note.md' });
      assert.ok(!r.isError);
    });

    it('reads one section of an over-limit note', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'big.md', heading: 'Small' });
      assert.ok(!r.isError, JSON.stringify(r));
      assert.equal(r.content[0].text, '# Small\nshort');
    });

    it('refuses a section over the limit and suggests a sub-section', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'big.md', heading: 'Big' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /sub-section|outline/i);
    });

    it('says plainly that a too-long section with no sub-sections needs a higher limit', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'huge.md', heading: 'Only' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /no sub-sections/i);
      assert.ok(r.content[0].text.includes('readNoteMaxChars'), r.content[0].text);
      assert.ok(!/read one of its sub-sections/i.test(r.content[0].text));
    });

    it('says plainly that a too-long note with no headings needs a higher limit', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'nohead.md' });
      assert.ok(r.isError);
      assert.match(r.content[0].text, /no headings/i);
      assert.ok(r.content[0].text.includes('readNoteMaxChars'), r.content[0].text);
    });

    it('reads a sub-section of that section', async () => {
      const r = await callTool('read-note', { folder: 'sections', filename: 'big.md', heading: 'Part 2' });
      assert.ok(!r.isError);
      assert.equal(r.content[0].text, '## Part 2\nend');
    });
  });
});

describe('edit-note section wording (#30)', () => {
  let tool;
  before(async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '3', method: 'tools/list' }, sid);
    tool = r.msgs[0].result.tools.find(t => t.name === 'edit-note');
  });

  it('says a section includes its sub-sections', () => {
    assert.match(tool.description, /sub-sections/i);
  });

  it('says replace-section keeps the heading line and cannot rename it', () => {
    assert.match(tool.description, /replace-section keeps the heading line/i);
    assert.match(tool.description, /rename/i);
  });

  it('says delete-section removes the heading too', () => {
    assert.match(tool.description, /delete-section removes the heading line/i);
  });

  it('tells the caller that a repeated heading in content is refused', () => {
    assert.match(tool.inputSchema.properties.content.description, /content that starts with the heading line is refused/i);
  });

  it('points at read-note outline for finding headings', () => {
    assert.match(tool.description, /read-note.*outline/i);
  });
});

/**
 * The character length of a heading's section, computed from the note's raw text: from the
 * heading line to the next heading of the same or higher level (or the end of the note), with
 * trailing blank lines dropped.
 * @param {string} note - The whole note.
 * @param {string} heading - Heading text, without the leading # characters.
 * @param {number} occurrence - 1-based index among headings with that text.
 * @returns {number}
 */
function outlineChars(note, heading, occurrence) {
  const lines = note.split('\n');
  const heads = lines.map((l, i) => ({ l, i })).filter(({ l }) => /^#{1,6} /.test(l));
  const target = heads.filter(h => h.l.replace(/^#+ /, '') === heading)[occurrence - 1];
  const level = target.l.match(/^#+/)[0].length;
  let end = lines.length;
  for (const h of heads) {
    if (h.i > target.i && h.l.match(/^#+/)[0].length <= level) { end = h.i; break; }
  }
  const body = lines.slice(target.i, end);
  while (body.length > 1 && body[body.length - 1].trim() === '') body.pop();
  return body.join('\n').length;
}

// ── create-note ───────────────────────────────────────────────────────────

describe('create-note', () => {
  it('creates a new note', async () => {
    const result = await callTool('create-note', { filename: 'create-test-1.md', content: '# Created' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('Created'));
    const content = await fs.readFile(path.join(vaultDir, 'create-test-1.md'), 'utf8');
    assert.equal(content, '# Created');
  });

  it('creates note with empty content when content is omitted', async () => {
    const result = await callTool('create-note', { filename: 'create-test-empty.md' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'create-test-empty.md'), 'utf8');
    assert.equal(content, '');
  });

  it('returns isError if note already exists', async () => {
    await writeVaultNote('create-test-exists.md', 'existing');
    const result = await callTool('create-note', { filename: 'create-test-exists.md', content: 'new' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('already exists'));
    // Verify original content is untouched
    const content = await fs.readFile(path.join(vaultDir, 'create-test-exists.md'), 'utf8');
    assert.equal(content, 'existing');
  });

  it('creates notes in subdirectories', async () => {
    const result = await callTool('create-note', { folder: 'subdir/nested', filename: 'deep.md', content: 'deep' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'subdir/nested/deep.md'), 'utf8');
    assert.equal(content, 'deep');
  });

  it('returns isError when note is in denied path', async () => {
    const result = await callTool('create-note', { folder: DENY_DIR, filename: 'blocked.md' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

// ── edit-note ─────────────────────────────────────────────────────────────

describe('edit-note', () => {
  before(async () => {
    await writeVaultNote('editable/target.md', 'original content');
  });

  it('appends content', async () => {
    await writeVaultNote('editable/append-test.md', 'line one\n');
    const result = await editNote({ folder: 'editable', filename: 'append-test.md', operation: 'append', content: 'line two\n' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/append-test.md'), 'utf8');
    assert.equal(content, 'line one\nline two\n');
  });

  it('prepends content', async () => {
    await writeVaultNote('editable/prepend-test.md', 'existing\n');
    const result = await editNote({ folder: 'editable', filename: 'prepend-test.md', operation: 'prepend', content: 'new first\n' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/prepend-test.md'), 'utf8');
    assert.equal(content, 'new first\nexisting\n');
  });

  it('replaces content', async () => {
    await writeVaultNote('editable/replace-test.md', 'old content');
    const result = await editNote({ folder: 'editable', filename: 'replace-test.md', operation: 'replace', content: 'new content' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/replace-test.md'), 'utf8');
    assert.equal(content, 'new content');
  });

  it('treats absent content as empty string (null guard)', async () => {
    await writeVaultNote('editable/null-content.md', 'base\n');
    // Omit content field — args.content will be undefined
    const result = await editNote({ folder: 'editable', filename: 'null-content.md', operation: 'append' });
    assert.ok(!result.isError, 'missing content should not cause an error');
    const content = await fs.readFile(path.join(vaultDir, 'editable/null-content.md'), 'utf8');
    assert.equal(content, 'base\n', 'content should be unchanged when appending empty string');
  });

  it('returns isError for invalid operation', async () => {
    const result = await editNote({ folder: 'editable', filename: 'target.md', operation: 'upsert', content: 'x' });
    assert.ok(result.isError);
  });

  it('returns isError for a missing note', async () => {
    const result = await editNote({ filename: 'ghost.md', operation: 'append', content: 'x' });
    assert.ok(result.isError);
  });

  it('returns isError when note is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/edit-blocked.md`, 'content');
    const result = await editNote({ folder: DENY_DIR, filename: 'edit-blocked.md', operation: 'replace', content: 'x' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('replace-section replaces content under a heading', async () => {
    await writeVaultNote('editable/section-test.md', '# A\nold\n## B\nkeep');
    const result = await editNote({ folder: 'editable', filename: 'section-test.md', operation: 'replace-section', heading: 'A', content: 'new' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/section-test.md'), 'utf8');
    assert.equal(content, '# A\nnew');
  });

  it('replace-section refuses content that repeats the heading, writing nothing', async () => {
    await writeVaultNote('editable/section-repeat.md', '# A\nold');
    const trash = async () => (await fs.readdir(path.join(vaultDir, '.trash')).catch(() => [])).filter(n => n.startsWith('section-repeat'));
    const result = await editNote({ folder: 'editable', filename: 'section-repeat.md', operation: 'replace-section', heading: 'A', content: '# A\nnew' });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /body only/);
    assert.equal(await fs.readFile(path.join(vaultDir, 'editable/section-repeat.md'), 'utf8'), '# A\nold');
    assert.deepEqual(await trash(), []);
  });

  it('replace-section returns isError with heading required for a missing heading param', async () => {
    await writeVaultNote('editable/section-missing-heading.md', '# A\nx');
    const result = await editNote({ folder: 'editable', filename: 'section-missing-heading.md', operation: 'replace-section', content: 'new' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('heading is required'));
  });

  it('replace-section returns isError for a heading not found in the note', async () => {
    await writeVaultNote('editable/section-not-found.md', '# A\nx');
    const result = await editNote({ folder: 'editable', filename: 'section-not-found.md', operation: 'replace-section', heading: 'Missing', content: 'new' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('not found'));
  });

  it('replace-section returns isError listing matches for an ambiguous heading', async () => {
    await writeVaultNote('editable/section-ambiguous.md', '# Dup\na\n# Dup\nb');
    const result = await editNote({ folder: 'editable', filename: 'section-ambiguous.md', operation: 'replace-section', heading: 'Dup', content: 'new' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Ambiguous'));
    assert.ok(result.content[0].text.includes('line 1'));
    assert.ok(result.content[0].text.includes('line 3'));
  });

  it('replace-section occurrence disambiguates a repeated heading', async () => {
    await writeVaultNote('editable/section-occurrence.md', '# Dup\na\n# Dup\nb');
    const result = await editNote({ folder: 'editable', filename: 'section-occurrence.md', operation: 'replace-section', heading: 'Dup', content: 'z', occurrence: 2 });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/section-occurrence.md'), 'utf8');
    assert.equal(content, '# Dup\na\n# Dup\nz');
  });

  it('replace-section returns isError when note is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/section-blocked.md`, '# A\nx');
    const result = await editNote({ folder: DENY_DIR, filename: 'section-blocked.md', operation: 'replace-section', heading: 'A', content: 'y' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('toggle-checkbox flips an unchecked box to checked', async () => {
    await writeVaultNote('editable/checkbox-test.md', '- [ ] task one');
    const result = await editNote({ folder: 'editable', filename: 'checkbox-test.md', operation: 'toggle-checkbox', taskText: 'task one' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/checkbox-test.md'), 'utf8');
    assert.equal(content, '- [x] task one');
  });

  it('toggle-checkbox sets an explicit checked state', async () => {
    await writeVaultNote('editable/checkbox-explicit.md', '- [ ] task two');
    const result = await editNote({ folder: 'editable', filename: 'checkbox-explicit.md', operation: 'toggle-checkbox', taskText: 'task two', checked: true });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/checkbox-explicit.md'), 'utf8');
    assert.equal(content, '- [x] task two');
  });

  it('toggle-checkbox returns isError with taskText required for a missing taskText param', async () => {
    await writeVaultNote('editable/checkbox-missing-tasktext.md', '- [ ] x');
    const result = await editNote({ folder: 'editable', filename: 'checkbox-missing-tasktext.md', operation: 'toggle-checkbox' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('taskText is required'));
  });

  it('toggle-checkbox returns isError for a task not found in the note', async () => {
    await writeVaultNote('editable/checkbox-not-found.md', '- [ ] x');
    const result = await editNote({ folder: 'editable', filename: 'checkbox-not-found.md', operation: 'toggle-checkbox', taskText: 'missing' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('not found'));
  });

  it('toggle-checkbox returns isError listing matches for ambiguous task text', async () => {
    await writeVaultNote('editable/checkbox-ambiguous.md', '- [ ] dup\n- [x] dup');
    const result = await editNote({ folder: 'editable', filename: 'checkbox-ambiguous.md', operation: 'toggle-checkbox', taskText: 'dup' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Ambiguous'));
    assert.ok(result.content[0].text.includes('line 1'));
    assert.ok(result.content[0].text.includes('line 2'));
  });

  it('toggle-checkbox occurrence disambiguates a repeated task', async () => {
    await writeVaultNote('editable/checkbox-occurrence.md', '- [ ] dup\n- [ ] dup');
    const result = await editNote({ folder: 'editable', filename: 'checkbox-occurrence.md', operation: 'toggle-checkbox', taskText: 'dup', occurrence: 2 });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/checkbox-occurrence.md'), 'utf8');
    assert.equal(content, '- [ ] dup\n- [x] dup');
  });

  it('toggle-checkbox returns isError when note is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/checkbox-blocked.md`, '- [ ] x');
    const result = await editNote({ folder: DENY_DIR, filename: 'checkbox-blocked.md', operation: 'toggle-checkbox', taskText: 'x' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('delete-section removes the heading and its body', async () => {
    await writeVaultNote('editable/delsection-test.md', '# A\nkeep\n# B\ngone\n# C\nkeep');
    const result = await editNote({ folder: 'editable', filename: 'delsection-test.md', operation: 'delete-section', heading: 'B' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/delsection-test.md'), 'utf8');
    assert.equal(content, '# A\nkeep\n# C\nkeep');
  });

  it('delete-section keeps the final newline of the note when it removes the last section', async () => {
    await writeVaultNote('editable/delsection-eof.md', 'intro\n\n# A\nbody\n');
    const result = await editNote({ folder: 'editable', filename: 'delsection-eof.md', operation: 'delete-section', heading: 'A' });
    assert.ok(!result.isError);
    assert.equal(await fs.readFile(path.join(vaultDir, 'editable/delsection-eof.md'), 'utf8'), 'intro\n');
  });

  it('replace-section with a body of only white space clears the section', async () => {
    await writeVaultNote('editable/replace-blank.md', '# A\nold\n# B\nkeep\n');
    const result = await editNote({ folder: 'editable', filename: 'replace-blank.md', operation: 'replace-section', heading: 'A', content: '  \n\t\n' });
    assert.ok(!result.isError);
    assert.equal(await fs.readFile(path.join(vaultDir, 'editable/replace-blank.md'), 'utf8'), '# A\n# B\nkeep\n');
  });

  it('an empty heading is not listed in the outline and is not addressable', async () => {
    await writeVaultNote('editable/empty-heading.md', '# A\none\n# \ntwo\n# B\nx\n');
    const outline = await callTool('read-note', { folder: 'editable', filename: 'empty-heading.md', outline: true });
    assert.ok(/2 headings/.test(outline.content[0].text), outline.content[0].text);
    const empty = await callTool('read-note', { folder: 'editable', filename: 'empty-heading.md', heading: '' });
    assert.equal(empty.isError, true);
    const section = await callTool('read-note', { folder: 'editable', filename: 'empty-heading.md', heading: 'A' });
    assert.ok(section.content[0].text.includes('two'), 'the section above runs on through the empty heading');
  });

  it('delete-section returns isError with heading required for a missing heading param', async () => {
    await writeVaultNote('editable/delsection-missing-heading.md', '# A\nx');
    const result = await editNote({ folder: 'editable', filename: 'delsection-missing-heading.md', operation: 'delete-section' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('heading is required'));
  });

  it('delete-section returns isError for a heading not found in the note', async () => {
    await writeVaultNote('editable/delsection-not-found.md', '# A\nx');
    const result = await editNote({ folder: 'editable', filename: 'delsection-not-found.md', operation: 'delete-section', heading: 'Missing' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('not found'));
  });

  it('delete-section returns isError listing matches for an ambiguous heading', async () => {
    await writeVaultNote('editable/delsection-ambiguous.md', '# Dup\na\n# Dup\nb');
    const result = await editNote({ folder: 'editable', filename: 'delsection-ambiguous.md', operation: 'delete-section', heading: 'Dup' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Ambiguous'));
    assert.ok(result.content[0].text.includes('line 1'));
    assert.ok(result.content[0].text.includes('line 3'));
  });

  it('delete-section occurrence disambiguates a repeated heading', async () => {
    await writeVaultNote('editable/delsection-occurrence.md', '# Dup\na\n# Dup\nb\n# Z\nkeep');
    const result = await editNote({ folder: 'editable', filename: 'delsection-occurrence.md', operation: 'delete-section', heading: 'Dup', occurrence: 2 });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/delsection-occurrence.md'), 'utf8');
    assert.equal(content, '# Dup\na\n# Z\nkeep');
  });

  it('delete-section returns isError when note is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/delsection-blocked.md`, '# A\nx');
    const result = await editNote({ folder: DENY_DIR, filename: 'delsection-blocked.md', operation: 'delete-section', heading: 'A' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

// ── delete-note ───────────────────────────────────────────────────────────

describe('delete-note', () => {
  it('moves note to .trash by default', async () => {
    await writeVaultNote('deletable/to-trash.md', 'bye');
    const result = await callTool('delete-note', { folder: 'deletable', filename: 'to-trash.md' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('trash'));
    // file should be gone from original location
    await assert.rejects(fs.access(path.join(vaultDir, 'deletable/to-trash.md')));
    // file should be in .trash
    const trashEntries = await fs.readdir(path.join(vaultDir, '.trash'));
    assert.ok(trashEntries.some(e => e.includes('to-trash')));
  });

  it('permanently deletes when permanent=true', async () => {
    await writeVaultNote('deletable/permanent.md', 'gone');
    const result = await callTool('delete-note', { folder: 'deletable', filename: 'permanent.md', permanent: true });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('Deleted'));
    await assert.rejects(fs.access(path.join(vaultDir, 'deletable/permanent.md')));
  });

  it('returns isError when note is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/delete-blocked.md`, 'secret');
    const result = await callTool('delete-note', { folder: DENY_DIR, filename: 'delete-blocked.md' });
    assert.ok(result.isError);
  });

  it('returns isError for missing note', async () => {
    const result = await callTool('delete-note', { filename: 'ghost.md' });
    assert.ok(result.isError);
  });
});

// ── move-note ─────────────────────────────────────────────────────────────

describe('move-note', () => {
  it('moves a note to a new location', async () => {
    await writeVaultNote('moveable/source.md', '# Source');
    const result = await callTool('move-note', {
      folder: 'moveable', filename: 'source.md',
      newFolder: 'moved', newFilename: 'destination.md',
    });
    assert.ok(!result.isError);
    await assert.rejects(fs.access(path.join(vaultDir, 'moveable/source.md')));
    const content = await fs.readFile(path.join(vaultDir, 'moved/destination.md'), 'utf8');
    assert.equal(content, '# Source');
  });

  it('rewrites wikilinks in other notes after move', async () => {
    await writeVaultNote('wikilink-src/original.md', '# Original');
    await writeVaultNote('wikilink-ref/linker.md', 'See [[original]] for details.');
    await callTool('move-note', {
      folder: 'wikilink-src', filename: 'original.md',
      newFolder: 'wikilink-dst', newFilename: 'renamed.md',
    });
    const linker = await fs.readFile(path.join(vaultDir, 'wikilink-ref/linker.md'), 'utf8');
    assert.ok(linker.includes('[[wikilink-dst/renamed]]') || linker.includes('[[renamed]]'),
      `linker should point to new name, got: ${linker}`);
  });

  it('keeps the note in its folder when newFolder is omitted', async () => {
    await writeVaultNote('stay-put/deep/old.md', '# Old');
    const result = await callTool('move-note', { folder: 'stay-put/deep', filename: 'old.md', newFilename: 'new.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(await fs.readFile(path.join(vaultDir, 'stay-put/deep/new.md'), 'utf8'), '# Old');
    await assert.rejects(fs.access(path.join(vaultDir, 'new.md')));
    await assert.rejects(fs.access(path.join(vaultDir, 'stay-put/deep/old.md')));
  });

  it('moves the note to the vault root when newFolder is an empty string', async () => {
    await writeVaultNote('to-root/old.md', '# Old');
    const result = await callTool('move-note', { folder: 'to-root', filename: 'old.md', newFolder: '', newFilename: 'rooted.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(await fs.readFile(path.join(vaultDir, 'rooted.md'), 'utf8'), '# Old');
  });

  it('refuses a rename inside a denied folder when newFolder is omitted', async () => {
    await writeVaultNote(`${DENY_DIR}/keep.md`, 'secret');
    const result = await callTool('move-note', { folder: DENY_DIR, filename: 'keep.md', newFilename: 'kept.md' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('returns isError if destination already exists', async () => {
    await writeVaultNote('collision/a.md', 'A');
    await writeVaultNote('collision/b.md', 'B');
    const result = await callTool('move-note', {
      folder: 'collision', filename: 'a.md',
      newFolder: 'collision', newFilename: 'b.md',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.toLowerCase().includes('exist'));
  });

  it('returns isError when source is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/move-src.md`, 'secret');
    const result = await callTool('move-note', {
      folder: DENY_DIR, filename: 'move-src.md',
      newFolder: 'inbox', newFilename: 'move-src.md',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('returns isError when destination is in denied path', async () => {
    await writeVaultNote('move-allowed-src.md', 'content');
    const result = await callTool('move-note', {
      filename: 'move-allowed-src.md',
      newFolder: DENY_DIR, newFilename: 'move-allowed-src.md',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

// ── create-file ────────────────────────────────────────────────────

describe('create-file', () => {
  it('creates a new binary file from base64 content', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const result = await callTool('create-file', {
      filename: 'create-bin-1.png', content: bytes.toString('base64'),
    });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('Created'));
    const content = await fs.readFile(path.join(vaultDir, 'create-bin-1.png'));
    assert.deepEqual(content, bytes);
  });

  it('creates binary files in subdirectories', async () => {
    const bytes = Buffer.from([0x01, 0x02, 0x03]);
    const result = await callTool('create-file', {
      folder: 'attachments', filename: 'deep.png', content: bytes.toString('base64'),
    });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'attachments/deep.png'));
    assert.deepEqual(content, bytes);
  });

  it('returns isError if file already exists', async () => {
    const abs = path.join(vaultDir, 'create-bin-exists.png');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from([0xaa]));
    const result = await callTool('create-file', {
      filename: 'create-bin-exists.png', content: Buffer.from([0xbb]).toString('base64'),
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('already exists'));
    // Verify original content is untouched
    const content = await fs.readFile(abs);
    assert.deepEqual(content, Buffer.from([0xaa]));
  });

  it('returns isError when file is in denied path', async () => {
    const result = await callTool('create-file', {
      folder: DENY_DIR, filename: 'blocked.png', content: Buffer.from([0x01]).toString('base64'),
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('creates a .md note from valid UTF-8 bytes, exactly as given', async () => {
    const text = '---\ntitle: Café ☕\n---\n\n# 日本語\n';
    const result = await callTool('create-file', { filename: 'created-as-file.md', content: Buffer.from(text, 'utf8').toString('base64') });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(await fs.readFile(path.join(vaultDir, 'created-as-file.md'), 'utf8'), text);
    const read = await callTool('read-note', { filename: 'created-as-file.md' });
    assert.equal(read.content[0].text, text);
  });

  it('refuses a .md note that is not valid UTF-8, and writes nothing', async () => {
    const result = await callTool('create-file', { filename: 'bad-utf8.md', content: Buffer.from([0x23, 0x20, 0xff, 0xfe]).toString('base64') });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('valid UTF-8'));
    await assert.rejects(fs.access(path.join(vaultDir, 'bad-utf8.md')));
  });

  it('refuses a .md note in a denied folder, and one that already exists', async () => {
    const denied = await callTool('create-file', { folder: DENY_DIR, filename: 'n.md', content: Buffer.from('x').toString('base64') });
    assert.ok(denied.isError && denied.content[0].text.includes('Access denied'));
    await writeVaultNote('exists-as-file.md', 'old');
    const again = await callTool('create-file', { filename: 'exists-as-file.md', content: Buffer.from('new').toString('base64') });
    assert.ok(again.isError && again.content[0].text.includes('already exists'));
    assert.equal(await fs.readFile(path.join(vaultDir, 'exists-as-file.md'), 'utf8'), 'old');
  });

  it('returns isError when content is not a string', async () => {
    const result = await callTool('create-file', { filename: 'bad-content.png', content: 12345 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('base64-encoded string'));
  });

  it('returns isError for malformed base64 content', async () => {
    const result = await callTool('create-file', {
      filename: 'malformed.png', content: 'not valid base64!!! @#$',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('not valid base64'));
    await assert.rejects(fs.access(path.join(vaultDir, 'malformed.png')));
  });
});

// ── fetch-file ────────────────────────────────────────────────────
// Full network-fetch coverage (success, redirects, oversize, timeout) lives in
// test/fetch.test.mjs with mocked node:http/https and dns.lookup, since a real local
// test server is necessarily loopback — which this tool must legitimately refuse to
// fetch from. These integration tests instead confirm the real spawned server process
// enforces that refusal end-to-end against an actual reachable local server (proving
// the SSRF check runs for real, not just in the mocked unit tests), plus the
// pre-network validation paths (missing url, denied/colliding destination, bad param
// values).

describe('fetch-file', () => {
  let probeServer, probePort, probeHits;

  before(async () => {
    probeHits = 0;
    probeServer = http.createServer((req, res) => { probeHits++; res.writeHead(200); res.end('ok'); });
    await new Promise(resolve => probeServer.listen(0, '127.0.0.1', resolve));
    probePort = probeServer.address().port;
  });

  after(async () => {
    await new Promise(resolve => probeServer.close(resolve));
  });

  it('returns isError for a URL that resolves to a private/loopback address, and makes no request', async () => {
    const result = await callTool('fetch-file', { filename: 'ssrf-blocked.png', url: `http://127.0.0.1:${probePort}/image.png` });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('disallowed address'));
    assert.equal(probeHits, 0, 'the server must never actually issue the request');
    await assert.rejects(fs.access(path.join(vaultDir, 'ssrf-blocked.png')));
  });

  it('returns isError for a non-http(s) URL scheme', async () => {
    const result = await callTool('fetch-file', { filename: 'bad-scheme.png', url: 'ftp://127.0.0.1/x' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('scheme'));
  });

  it('returns isError when url is missing', async () => {
    const result = await callTool('fetch-file', { filename: 'no-url.png' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('url is required'));
  });

  it('takes a .md filename as far as the download: the private address is what stops it', async () => {
    const result = await callTool('fetch-file', { filename: 'fetched-note.md', url: `http://127.0.0.1:${probePort}/x` });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('disallowed address'), result.content[0].text);
    assert.ok(!result.content[0].text.includes('create-note'));
    await assert.rejects(fs.access(path.join(vaultDir, 'fetched-note.md')));
  });

  it('returns isError when the destination already exists, without making a request', async () => {
    await writeVaultNote('fetch-existing.png', 'already here');
    const result = await callTool('fetch-file', { filename: 'fetch-existing.png', url: `http://127.0.0.1:${probePort}/x` });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('already exists'));
    assert.equal(probeHits, 0);
  });

  it('returns isError when destination is in a denied path, without making a request', async () => {
    const result = await callTool('fetch-file', { folder: DENY_DIR, filename: 'fetch-denied.png', url: `http://127.0.0.1:${probePort}/x` });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
    assert.equal(probeHits, 0);
  });

  it('returns isError for a non-positive-integer maxBytes override', async () => {
    const result = await callTool('fetch-file', { filename: 'bad-maxbytes.png', url: `http://127.0.0.1:${probePort}/x`, maxBytes: -1 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('maxBytes'));
  });

  it('returns isError for a non-positive-integer timeoutMs override', async () => {
    const result = await callTool('fetch-file', { filename: 'bad-timeout.png', url: `http://127.0.0.1:${probePort}/x`, timeoutMs: 0 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('timeoutMs'));
  });

  it('returns isError for a decimal maxBytes rather than silently truncating it', async () => {
    const result = await callTool('fetch-file', { filename: 'decimal-maxbytes.png', url: `http://127.0.0.1:${probePort}/x`, maxBytes: 1.5 });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('maxBytes'));
  });

  it('returns isError for a non-numeric-string timeoutMs rather than silently truncating it', async () => {
    const result = await callTool('fetch-file', { filename: 'garbage-timeout.png', url: `http://127.0.0.1:${probePort}/x`, timeoutMs: '100abc' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('timeoutMs'));
  });
});

// ── delete-file ────────────────────────────────────────────────────

describe('delete-file', () => {
  it('moves binary file to .trash by default', async () => {
    const abs = path.join(vaultDir, 'deletable-bin/to-trash.png');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from([0x01]));
    const result = await callTool('delete-file', { folder: 'deletable-bin', filename: 'to-trash.png' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('trash'));
    await assert.rejects(fs.access(abs));
    const trashEntries = await fs.readdir(path.join(vaultDir, '.trash'));
    assert.ok(trashEntries.some(e => e.includes('to-trash')));
  });

  it('permanently deletes when permanent=true', async () => {
    const abs = path.join(vaultDir, 'deletable-bin/permanent.png');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from([0x01]));
    const result = await callTool('delete-file', { folder: 'deletable-bin', filename: 'permanent.png', permanent: true });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('Deleted'));
    await assert.rejects(fs.access(abs));
  });

  it('returns isError when file is in denied path', async () => {
    const abs = path.join(vaultDir, `${DENY_DIR}/delete-blocked.png`);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from([0x01]));
    const result = await callTool('delete-file', { folder: DENY_DIR, filename: 'delete-blocked.png' });
    assert.ok(result.isError);
  });

  it('returns isError for missing file', async () => {
    const result = await callTool('delete-file', { filename: 'ghost.png' });
    assert.ok(result.isError);
  });

  it('deletes a .md note as delete-note does: to .trash under a timestamped name, or for good', async () => {
    await writeVaultNote('del-as-file.md', 'content');
    const trashed = await callTool('delete-file', { filename: 'del-as-file.md' });
    assert.ok(!trashed.isError, JSON.stringify(trashed));
    await assert.rejects(fs.access(path.join(vaultDir, 'del-as-file.md')));
    const names = await fs.readdir(path.join(vaultDir, '.trash'));
    assert.ok(names.some(n => /^del-as-file_\d{13}\.md$/.test(n)), names.join(','));
    await writeVaultNote('del-as-file-perm.md', 'content');
    const gone = await callTool('delete-file', { filename: 'del-as-file-perm.md', permanent: true });
    assert.ok(gone.content[0].text.includes('Deleted'));
    await assert.rejects(fs.access(path.join(vaultDir, 'del-as-file-perm.md')));
  });

  it('refuses a .md note in a denied folder, and honours expectedMtime', async () => {
    await writeVaultNote(`${DENY_DIR}/secret.md`, 'x');
    const denied = await callTool('delete-file', { folder: DENY_DIR, filename: 'secret.md' });
    assert.ok(denied.isError && denied.content[0].text.includes('Access denied'));
    await writeVaultNote('del-mtime.md', 'x');
    const stale = await callTool('delete-file', { filename: 'del-mtime.md', expectedMtime: '2020-01-01T00:00:00.000Z' });
    assert.ok(stale.isError && stale.content[0].text.includes('Precondition failed'));
    await fs.access(path.join(vaultDir, 'del-mtime.md'));
  });
});

// ── move-file ──────────────────────────────────────────────────────

describe('move-file', () => {
  it('moves a binary file to a new location', async () => {
    const src = path.join(vaultDir, 'moveable-bin/source.png');
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, Buffer.from([0x01]));
    const result = await callTool('move-file', {
      folder: 'moveable-bin', filename: 'source.png',
      newFolder: 'moved-bin', newFilename: 'destination.png',
    });
    assert.ok(!result.isError);
    await assert.rejects(fs.access(src));
    const content = await fs.readFile(path.join(vaultDir, 'moved-bin/destination.png'));
    assert.deepEqual(content, Buffer.from([0x01]));
  });

  it('rewrites wikilink embeds in other notes after move', async () => {
    const src = path.join(vaultDir, 'embed-src/original.png');
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, Buffer.from([0x01]));
    await writeVaultNote('embed-ref/linker.md', 'See ![[original.png]] for details.');
    await callTool('move-file', {
      folder: 'embed-src', filename: 'original.png',
      newFolder: 'embed-dst', newFilename: 'renamed.png',
    });
    const linker = await fs.readFile(path.join(vaultDir, 'embed-ref/linker.md'), 'utf8');
    assert.ok(linker.includes('![[embed-dst/renamed.png]]') || linker.includes('![[renamed.png]]'),
      `linker should point to new name, got: ${linker}`);
  });

  it('returns isError if destination already exists', async () => {
    const a = path.join(vaultDir, 'collision-bin/a.png');
    const b = path.join(vaultDir, 'collision-bin/b.png');
    await fs.mkdir(path.dirname(a), { recursive: true });
    await fs.writeFile(a, Buffer.from([0x01]));
    await fs.writeFile(b, Buffer.from([0x02]));
    const result = await callTool('move-file', {
      folder: 'collision-bin', filename: 'a.png',
      newFolder: 'collision-bin', newFilename: 'b.png',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.toLowerCase().includes('exist'));
  });

  it('returns isError when source is in denied path', async () => {
    const src = path.join(vaultDir, `${DENY_DIR}/move-src.png`);
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, Buffer.from([0x01]));
    const result = await callTool('move-file', {
      folder: DENY_DIR, filename: 'move-src.png',
      newFolder: 'inbox', newFilename: 'move-src.png',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('returns isError when destination is in denied path', async () => {
    const src = path.join(vaultDir, 'move-allowed-src.png');
    await fs.writeFile(src, Buffer.from([0x01]));
    const result = await callTool('move-file', {
      filename: 'move-allowed-src.png',
      newFolder: DENY_DIR, newFilename: 'move-allowed-src.png',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('moves a .md note and rewrites the wikilinks that point at it, as move-note does', async () => {
    await writeVaultNote('mvf-src/target.md', '# Target\n');
    await writeVaultNote('mvf-ref/linker.md', 'See [[target]] and [[mvf-src/target]].');
    const result = await callTool('move-file', { folder: 'mvf-src', filename: 'target.md', newFolder: 'mvf-dst', newFilename: 'target.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    await assert.rejects(fs.access(path.join(vaultDir, 'mvf-src/target.md')));
    assert.equal(await fs.readFile(path.join(vaultDir, 'mvf-dst/target.md'), 'utf8'), '# Target\n');
    const linker = await fs.readFile(path.join(vaultDir, 'mvf-ref/linker.md'), 'utf8');
    assert.equal(linker, 'See [[mvf-dst/target]] and [[mvf-dst/target]].', 'both links follow the note, as with move-note');
  });

  it('keeps the file in its folder when newFolder is omitted', async () => {
    await writeVaultNote('mvf-stay/old.md', '# Old\n');
    const result = await callTool('move-file', { folder: 'mvf-stay', filename: 'old.md', newFilename: 'new.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(await fs.readFile(path.join(vaultDir, 'mvf-stay/new.md'), 'utf8'), '# Old\n');
    await assert.rejects(fs.access(path.join(vaultDir, 'new.md')));
  });

  it('moves a note out of a denyBinaryPaths folder freely, since a note is never protected', async () => {
    await writeVaultNote('protected-bin/free.md', '# free\n');
    const result = await callTool('move-file', { folder: 'protected-bin', filename: 'free.md', newFolder: 'mvf-open', newFilename: 'free.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    await fs.access(path.join(vaultDir, 'mvf-open/free.md'));
  });

  it('refuses to turn a protected file into a note, and leaves it where it is', async () => {
    await fs.mkdir(path.join(vaultDir, 'protected-bin'), { recursive: true });
    await fs.writeFile(path.join(vaultDir, 'protected-bin/secret.pdf'), Buffer.from('%PDF-secret'));
    const result = await callTool('move-file', { folder: 'protected-bin', filename: 'secret.pdf', newFolder: 'protected-bin', newFilename: 'secret.md' });
    assert.ok(result.isError);
    await fs.access(path.join(vaultDir, 'protected-bin/secret.pdf'));
    await assert.rejects(fs.access(path.join(vaultDir, 'protected-bin/secret.md')));
  });

  it('leaves an existing note unchanged when a move onto it is refused', async () => {
    await writeVaultNote('mvf-keep/a.md', 'moving');
    await writeVaultNote('mvf-keep/b.md', 'the one that must survive');
    const result = await callTool('move-file', { folder: 'mvf-keep', filename: 'a.md', newFolder: 'mvf-keep', newFilename: 'b.md' });
    assert.ok(result.isError);
    assert.equal(await fs.readFile(path.join(vaultDir, 'mvf-keep/b.md'), 'utf8'), 'the one that must survive');
    assert.equal(await fs.readFile(path.join(vaultDir, 'mvf-keep/a.md'), 'utf8'), 'moving');
  });

  it('refuses to turn a note into another file type, or the reverse, and moves nothing', async () => {
    await writeVaultNote('mvf-mixed/note.md', 'text');
    await fs.writeFile(path.join(vaultDir, 'mvf-mixed/pic.png'), Buffer.from([1]));
    const toPng = await callTool('move-file', { folder: 'mvf-mixed', filename: 'note.md', newFolder: 'mvf-mixed', newFilename: 'note.png' });
    assert.ok(toPng.isError && toPng.content[0].text.includes('move-note'));
    const toMd = await callTool('move-file', { folder: 'mvf-mixed', filename: 'pic.png', newFolder: 'mvf-mixed', newFilename: 'pic.md' });
    assert.ok(toMd.isError && toMd.content[0].text.includes('move-note'));
    await fs.access(path.join(vaultDir, 'mvf-mixed/note.md'));
    await fs.access(path.join(vaultDir, 'mvf-mixed/pic.png'));
    await assert.rejects(fs.access(path.join(vaultDir, 'mvf-mixed/note.png')));
    await assert.rejects(fs.access(path.join(vaultDir, 'mvf-mixed/pic.md')));
  });

  it('refuses a .md note into or out of a denied folder, and one over an existing note', async () => {
    await writeVaultNote('mvf-deny/n.md', 'x');
    const into = await callTool('move-file', { folder: 'mvf-deny', filename: 'n.md', newFolder: DENY_DIR, newFilename: 'n.md' });
    assert.ok(into.isError && into.content[0].text.includes('Access denied'));
    await writeVaultNote(`${DENY_DIR}/m.md`, 'x');
    const out = await callTool('move-file', { folder: DENY_DIR, filename: 'm.md', newFolder: 'mvf-deny', newFilename: 'm.md' });
    assert.ok(out.isError && out.content[0].text.includes('Access denied'));
    await writeVaultNote('mvf-deny/o.md', 'other');
    const over = await callTool('move-file', { folder: 'mvf-deny', filename: 'n.md', newFolder: 'mvf-deny', newFilename: 'o.md' });
    assert.ok(over.isError && over.content[0].text.toLowerCase().includes('exist'));
  });
});

describe('the file tools refuse a folder', () => {
  it('move-file, move-note, delete-file and delete-note refuse a folder, which would carry files out from under the deny rules', async () => {
    await fs.mkdir(path.join(vaultDir, 'a-folder'), { recursive: true });
    await fs.writeFile(path.join(vaultDir, 'a-folder/inside.pdf'), Buffer.from([1]));
    const calls = [
      ['move-file', { filename: 'a-folder', newFilename: 'moved-folder' }],
      ['move-note', { filename: 'a-folder', newFilename: 'moved-folder' }],
      ['delete-file', { filename: 'a-folder' }],
      ['delete-note', { filename: 'a-folder', permanent: true }],
    ];
    for (const [name, args] of calls) {
      const result = await callTool(name, args);
      assert.ok(result.isError, name);
      assert.match(result.content[0].text, /is a folder/, name);
    }
    await fs.access(path.join(vaultDir, 'a-folder/inside.pdf'));
    await assert.rejects(fs.access(path.join(vaultDir, 'moved-folder')));
  });
});

describe('create-file never replaces what is already there', () => {
  it('refuses a dangling link at the destination without writing through it', async () => {
    const target = path.join(vaultDir, 'cf-target-never-created.png');
    await fs.symlink(target, path.join(vaultDir, 'cf-dangling.png'));
    const result = await callTool('create-file', { filename: 'cf-dangling.png', content: Buffer.from('x').toString('base64') });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('already exists'), result.content[0].text);
    await assert.rejects(fs.access(target));
  });

  it('lets exactly one of two simultaneous calls create the file', async () => {
    const results = await Promise.all(['one', 'two'].map(text =>
      callTool('create-file', { filename: 'cf-race.md', content: Buffer.from(`# ${text}\n`).toString('base64') })));
    assert.equal(results.filter(r => !r.isError).length, 1, JSON.stringify(results));
    const winner = (await fs.readFile(path.join(vaultDir, 'cf-race.md'), 'utf8'));
    assert.ok(winner === '# one\n' || winner === '# two\n');
  });
});

// ── find-backlinks ────────────────────────────────────────────────────────

describe('read-file', () => {
  const PDF_BYTES = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0x00, 0xff, 0x80, 0x0a, 0x25, 0x25]), Buffer.from('\n%%EOF')]);

  async function writeBin(rel, bytes) {
    const abs = path.join(vaultDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, bytes);
  }

  it('returns a text block then an embedded resource carrying the exact bytes, then the version read', async () => {
    await writeBin('read-bin/report.pdf', PDF_BYTES);
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'report.pdf' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(result.content.length, 4);
    assert.equal(result.content[2].text, `sha256: ${crypto.createHash('sha256').update(PDF_BYTES).digest('hex')}`);
    assert.match(result.content[3].text, /^Last-Modified: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(result.content[0].type, 'text');
    assert.equal(result.content[0].text, `read-bin/report.pdf (${PDF_BYTES.length} bytes, application/pdf)`);
    assert.equal(result.content[1].type, 'resource');
    assert.equal(result.content[1].resource.mimeType, 'application/pdf');
    assert.equal(result.content[1].resource.uri, 'file:///read-bin/report.pdf');
    assert.deepEqual(Buffer.from(result.content[1].resource.blob, 'base64'), PDF_BYTES);
  });

  it('URI-encodes each path segment', async () => {
    await writeBin('read-bin/my folder/my file.pdf', PDF_BYTES);
    const result = await callTool('read-file', { folder: 'read-bin/my folder', filename: 'my file.pdf' });
    assert.ok(!result.isError);
    assert.equal(result.content[1].resource.uri, 'file:///read-bin/my%20folder/my%20file.pdf');
  });

  it('reads a file at the vault root', async () => {
    await writeBin('root-read.png', Buffer.from([0x89, 0x50]));
    const result = await callTool('read-file', { filename: 'root-read.png' });
    assert.ok(!result.isError);
    assert.equal(result.content[1].resource.mimeType, 'image/png');
  });

  it('labels an unknown extension application/octet-stream', async () => {
    await writeBin('read-bin/data.xyz', Buffer.from([1, 2, 3]));
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'data.xyz' });
    assert.ok(!result.isError);
    assert.equal(result.content[1].resource.mimeType, 'application/octet-stream');
  });

  it('reads a file of exactly readMaxBytes', async () => {
    await writeBin('read-bin/exact.bin', Buffer.alloc(4096, 7));
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'exact.bin' });
    assert.ok(!result.isError, JSON.stringify(result));
  });

  it('refuses a file over readMaxBytes without returning any content', async () => {
    await writeBin('read-bin/big.bin', Buffer.alloc(4097, 7));
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'big.bin' });
    assert.ok(result.isError);
    assert.equal(result.content.length, 1);
    assert.match(result.content[0].text, /exceeds|limit/i);
    assert.ok(result.content[0].text.includes('4096'));
  });

  it('returns a .md file with its exact bytes and text/markdown', async () => {
    const bytes = Buffer.from('---\r\ntitle: T\r\n---\r\n# hi\r\n\u00e9\n', 'utf8');
    await writeBin('read-bin/note.md', bytes);
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'note.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.match(result.content[0].text, new RegExp(`read-bin/note\\.md \\(${bytes.length} bytes, text/markdown\\)`));
    const res = result.content[1].resource;
    assert.equal(res.mimeType, 'text/markdown');
    assert.deepEqual(Buffer.from(res.blob, 'base64'), bytes);
  });

  it('returns a .md file whatever the case of its extension', async () => {
    await writeBin('read-bin/Upper.MD', Buffer.from('# up'));
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'Upper.MD' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(result.content[1].resource.mimeType, 'text/markdown');
  });

  it('still refuses a .md file under denyPaths', async () => {
    await writeVaultNote(`${DENY_DIR}/hidden-note.md`, '# secret');
    const result = await callTool('read-file', { folder: DENY_DIR, filename: 'hidden-note.md' });
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('does not apply denyBinaryPaths to a .md file, as for read-note', async () => {
    await writeBin('protected-bin/open-note.md', Buffer.from('# open'));
    const result = await callTool('read-file', { folder: 'protected-bin', filename: 'open-note.md' });
    assert.ok(!result.isError, JSON.stringify(result));
    const other = await callTool('read-file', { folder: 'protected-bin', filename: 'closed.pdf' });
    assert.equal(other.isError, true, 'a PDF in the same folder is still protected');
  });

  it('judges a .md symlink by its target: a link to a protected PDF is refused', async () => {
    await writeBin('protected-bin/target-for-md-link.pdf', PDF_BYTES);
    await fs.mkdir(path.join(vaultDir, 'link-dir'), { recursive: true });
    await fs.symlink(path.join(vaultDir, 'protected-bin/target-for-md-link.pdf'), path.join(vaultDir, 'link-dir/looks-like-a-note.md'));
    const result = await callTool('read-file', { folder: 'link-dir', filename: 'looks-like-a-note.md' });
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes('Reading is restricted'), result.content[0].text);
  });

  it('move-note will not turn a protected file into a note, which read-file would then return', async () => {
    await writeBin('protected-bin/renamed.pdf', PDF_BYTES);
    const moved = await callTool('move-note', { folder: 'protected-bin', filename: 'renamed.pdf', newFolder: 'protected-bin', newFilename: 'renamed.md' });
    assert.equal(moved.isError, true);
    assert.match(moved.content[0].text, /Reading is restricted/);
    assert.deepEqual(await fs.readFile(path.join(vaultDir, 'protected-bin/renamed.pdf')), PDF_BYTES, 'the file is where it was');
    const read = await callTool('read-file', { folder: 'protected-bin', filename: 'renamed.pdf' });
    assert.equal(read.isError, true, 'and still protected');
  });

  it('move-note still turns an unprotected file into a note', async () => {
    await writeBin('read-bin/open.pdf', PDF_BYTES);
    const moved = await callTool('move-note', { folder: 'read-bin', filename: 'open.pdf', newFolder: 'read-bin', newFilename: 'open-renamed.md' });
    assert.ok(!moved.isError, JSON.stringify(moved));
  });

  it('reads a .md file from .trash while a trashed PDF stays protected', async () => {
    await writeVaultNote('read-bin/trash-note-zq.md', '# bin me');
    await writeBin('protected-bin/trash-pdf-zq.pdf', PDF_BYTES);
    assert.ok(!(await callTool('delete-note', { folder: 'read-bin', filename: 'trash-note-zq.md' })).isError);
    assert.ok(!(await callTool('delete-file', { folder: 'protected-bin', filename: 'trash-pdf-zq.pdf' })).isError);
    const entries = await fs.readdir(path.join(vaultDir, '.trash'));
    const note = await callTool('read-file', { folder: '.trash', filename: entries.find(f => f.startsWith('trash-note-zq')) });
    assert.ok(!note.isError, JSON.stringify(note));
    const pdf = await callTool('read-file', { folder: '.trash', filename: entries.find(f => f.startsWith('trash-pdf-zq')) });
    assert.equal(pdf.isError, true);
    assert.match(pdf.content[0].text, /Reading is restricted/);
  });

  it('refuses a .md file over the read limit', async () => {
    await writeBin('read-bin/big-note.md', Buffer.alloc(5000, 0x61));
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'big-note.md' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /exceeds|limit/i);
  });

  it('requires a filename', async () => {
    const result = await callTool('read-file', {});
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('filename is required'));
  });

  it('returns isError for an unknown vault', async () => {
    const sid = await initSession();
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name: 'read-file', arguments: { vault: 'no-such-vault', filename: 'a.pdf' } },
    }, sid);
    assert.ok(r.msgs[0].result.isError);
    assert.ok(r.msgs[0].result.content[0].text.includes('Unknown vault'));
  });

  it('reports a missing file with a vault-relative message only', async () => {
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'absent.pdf' });
    assert.ok(result.isError);
    assert.ok(!result.content[0].text.includes(vaultDir), result.content[0].text);
  });

  it('refuses a path under denyPaths and does not leak the content', async () => {
    await writeBin(`${DENY_DIR}/secret.pdf`, PDF_BYTES);
    const result = await callTool('read-file', { folder: DENY_DIR, filename: 'secret.pdf' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
    assert.equal(result.content.length, 1);
  });

  it('refuses a ..-traversal into a denied path', async () => {
    await writeBin(`${DENY_DIR}/secret2.pdf`, PDF_BYTES);
    const result = await callTool('read-file', { folder: `read-bin/../${DENY_DIR}`, filename: 'secret2.pdf' });
    assert.ok(result.isError);
    assert.equal(result.content.length, 1);
  });

  describe('denyBinaryPaths', () => {
    it('refuses a file under a protected folder, saying reading is restricted', async () => {
      await writeBin('protected-bin/a.pdf', PDF_BYTES);
      const result = await callTool('read-file', { folder: 'protected-bin', filename: 'a.pdf' });
      assert.ok(result.isError);
      assert.equal(result.content.length, 1);
      assert.equal(result.content[0].text, "Reading is restricted for 'protected-bin/a.pdf'");
    });

    it('refuses a file nested below a protected folder', async () => {
      await writeBin('protected-bin/x/y/deep.pdf', PDF_BYTES);
      const result = await callTool('read-file', { folder: 'protected-bin/x/y', filename: 'deep.pdf' });
      assert.ok(result.isError);
      assert.ok(result.content[0].text.includes('Reading is restricted'));
    });

    it('refuses a file matching a wildcard entry anywhere in the vault', async () => {
      await writeBin('anywhere/at/all/plan.locked.pdf', PDF_BYTES);
      const result = await callTool('read-file', { folder: 'anywhere/at/all', filename: 'plan.locked.pdf' });
      assert.ok(result.isError);
      assert.ok(result.content[0].text.includes('Reading is restricted'));
    });

    it('refuses a ..-traversal into a protected folder', async () => {
      await writeBin('protected-bin/trav.pdf', PDF_BYTES);
      const result = await callTool('read-file', { folder: 'read-bin/../protected-bin', filename: 'trav.pdf' });
      assert.ok(result.isError);
      assert.equal(result.content.length, 1);
    });

    it('still reads unprotected files, including near-matches', async () => {
      await writeBin('protected-bin-not/a.pdf', PDF_BYTES);
      await writeBin('anywhere/plan.pdf', PDF_BYTES);
      for (const [folder, filename] of [['protected-bin-not', 'a.pdf'], ['anywhere', 'plan.pdf']]) {
        const result = await callTool('read-file', { folder, filename });
        assert.ok(!result.isError, `${folder}/${filename}: ${JSON.stringify(result)}`);
      }
    });

    it('leaves the other binary tools working on a protected file', async () => {
      await writeBin('protected-bin/other.pdf', PDF_BYTES);
      await writeVaultNote('protected-bin-linker.md', 'See ![[protected-bin/other.pdf]]');
      const backlinks = await callTool('find-backlinks', { folder: 'protected-bin', filename: 'other.pdf' });
      assert.ok(!backlinks.isError);
      assert.ok(backlinks.content[0].text.includes('protected-bin-linker.md'));

      const created = await callTool('create-file', {
        folder: 'protected-bin', filename: 'created.pdf', content: PDF_BYTES.toString('base64'),
      });
      assert.ok(!created.isError, JSON.stringify(created));

      const deleted = await callTool('delete-file', { folder: 'protected-bin', filename: 'created.pdf', permanent: true });
      assert.ok(!deleted.isError, JSON.stringify(deleted));
    });
  });
});

describe('denyBinaryPaths cannot be sidestepped through other tools or paths', () => {
  async function writeBin(rel, bytes = Buffer.from('%PDF-bypass')) {
    const abs = path.join(vaultDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, bytes);
  }

  it('a non-permanent delete leaves the file in .trash, where it is still unreadable and cannot be moved out', async () => {
    await writeBin('protected-bin/trash-me.pdf');
    const del = await callTool('delete-file', { folder: 'protected-bin', filename: 'trash-me.pdf' });
    assert.ok(!del.isError, JSON.stringify(del));
    const trashed = (await fs.readdir(path.join(vaultDir, '.trash'))).find(f => f.startsWith('trash-me'));
    assert.ok(trashed, 'file should be in .trash');

    const read = await callTool('read-file', { folder: '.trash', filename: trashed });
    assert.ok(read.isError);
    assert.ok(read.content[0].text.includes('Reading is restricted'));

    const out = await callTool('move-file', {
      folder: '.trash', filename: trashed, newFolder: 'inbox-open', newFilename: trashed,
    });
    assert.ok(out.isError);
    assert.ok(out.content[0].text.includes('Reading is restricted'));
  });

  it('move-note cannot relocate a protected non-markdown file', async () => {
    await writeBin('protected-bin/via-move-note.pdf');
    const result = await callTool('move-note', {
      folder: 'protected-bin', filename: 'via-move-note.pdf', newFolder: 'inbox-open', newFilename: 'via-move-note.pdf',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Reading is restricted'));
    await fs.access(path.join(vaultDir, 'protected-bin/via-move-note.pdf'));
  });

  it('move-note still moves a markdown note out of a protected folder', async () => {
    await writeVaultNote('protected-bin/a-note.md', '# note');
    const result = await callTool('move-note', {
      folder: 'protected-bin', filename: 'a-note.md', newFolder: 'inbox-open', newFilename: 'a-note.md',
    });
    assert.ok(!result.isError, JSON.stringify(result));
  });

  it('read-note refuses a protected non-markdown file, but reads a markdown note in the same folder', async () => {
    await writeBin('protected-bin/data.txt', Buffer.from('secret text'));
    const refused = await callTool('read-note', { folder: 'protected-bin', filename: 'data.txt' });
    assert.ok(refused.isError);
    assert.ok(refused.content[0].text.includes('Reading is restricted'));
    assert.ok(!refused.content.some(c => c.text?.includes('secret text')));

    await writeVaultNote('protected-bin/readable.md', '# fine');
    const ok = await callTool('read-note', { folder: 'protected-bin', filename: 'readable.md' });
    assert.ok(!ok.isError, JSON.stringify(ok));
  });

  it('read-file follows a symlink to its real path before checking protection', async () => {
    await writeBin('protected-bin/target.pdf');
    await fs.mkdir(path.join(vaultDir, 'link-dir'), { recursive: true });
    await fs.symlink(path.join(vaultDir, 'protected-bin/target.pdf'), path.join(vaultDir, 'link-dir/alias.pdf'));
    const result = await callTool('read-file', { folder: 'link-dir', filename: 'alias.pdf' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Reading is restricted'));
    assert.equal(result.content.length, 1);
  });

  it('read-file refuses a symlink to a file outside the vault', async () => {
    const outside = path.join(os.tmpdir(), `outside-${Date.now()}.pdf`);
    await fs.writeFile(outside, 'outside content');
    try {
      await fs.symlink(outside, path.join(vaultDir, 'link-dir/outside.pdf'));
      const result = await callTool('read-file', { folder: 'link-dir', filename: 'outside.pdf' });
      assert.ok(result.isError);
      assert.ok(result.content[0].text.includes('outside the vault'));
      assert.equal(result.content.length, 1);
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it('read-file follows a symlink that stays inside the vault and is unprotected', async () => {
    await writeBin('read-bin/real-open.pdf');
    await fs.symlink(path.join(vaultDir, 'read-bin/real-open.pdf'), path.join(vaultDir, 'link-dir/open-alias.pdf'));
    const result = await callTool('read-file', { folder: 'link-dir', filename: 'open-alias.pdf' });
    assert.ok(!result.isError, JSON.stringify(result));
  });

  it('read-file refuses a directory', async () => {
    await fs.mkdir(path.join(vaultDir, 'read-bin/a-dir.pdf'), { recursive: true });
    const result = await callTool('read-file', { folder: 'read-bin', filename: 'a-dir.pdf' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Not a regular file'));
  });
});

describe('the tools that were called *-binary-file', () => {
  it('no longer exist under the old names', async () => {
    for (const name of ['create', 'fetch', 'upload', 'replace', 'read', 'move', 'delete']) {
      const result = await callTool(`${name}-binary-file`, { filename: 'x.bin' });
      assert.equal(result.isError, true, name);
      assert.ok(result.content[0].text.includes('Unknown tool'), `${name}: ${result.content[0].text}`);
    }
  });

  it('are all listed under their new names', async () => {
    const sid = await initSession();
    const listed = await post({ jsonrpc: '2.0', id: '2', method: 'tools/list' }, sid);
    const names = listed.msgs[0].result.tools.map(t => t.name);
    for (const name of ['create-file', 'fetch-file', 'upload-file', 'replace-file', 'read-file', 'move-file', 'delete-file']) {
      assert.ok(names.includes(name), name);
    }
    assert.deepEqual(names.filter(n => n.includes('binary')), []);
  });
});

describe('move-file with denyBinaryPaths', () => {
  async function writeBin(rel, bytes = Buffer.from([0x01, 0x02])) {
    const abs = path.join(vaultDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, bytes);
  }

  it('refuses to move a protected file to an unprotected folder, leaving file and embeds untouched', async () => {
    await writeBin('protected-bin/escape.pdf');
    await writeVaultNote('mv-prot/linker.md', 'See ![[protected-bin/escape.pdf]]');
    const result = await callTool('move-file', {
      folder: 'protected-bin', filename: 'escape.pdf', newFolder: 'inbox-open', newFilename: 'escape.pdf',
    });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /Reading is restricted for 'protected-bin\/escape\.pdf'/);
    await fs.access(path.join(vaultDir, 'protected-bin/escape.pdf'));
    await assert.rejects(fs.access(path.join(vaultDir, 'inbox-open/escape.pdf')));
    const linker = await fs.readFile(path.join(vaultDir, 'mv-prot/linker.md'), 'utf8');
    assert.equal(linker, 'See ![[protected-bin/escape.pdf]]');
  });

  it('refuses an in-place rename that takes a file out of a wildcard entry', async () => {
    await writeBin('mv-prot/doc.locked.pdf');
    const result = await callTool('move-file', {
      folder: 'mv-prot', filename: 'doc.locked.pdf', newFolder: 'mv-prot', newFilename: 'doc.pdf',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Reading is restricted'));
    await fs.access(path.join(vaultDir, 'mv-prot/doc.locked.pdf'));
  });

  it('refuses a ..-disguised escape', async () => {
    await writeBin('protected-bin/sneaky.pdf');
    const result = await callTool('move-file', {
      folder: 'protected-bin', filename: 'sneaky.pdf', newFolder: 'protected-bin/../inbox-open', newFilename: 'sneaky.pdf',
    });
    assert.ok(result.isError);
    await fs.access(path.join(vaultDir, 'protected-bin/sneaky.pdf'));
  });

  it('allows moving within the protected area', async () => {
    await writeBin('protected-bin/inside.pdf');
    const result = await callTool('move-file', {
      folder: 'protected-bin', filename: 'inside.pdf', newFolder: 'protected-bin/sub', newFilename: 'inside.pdf',
    });
    assert.ok(!result.isError, JSON.stringify(result));
    await fs.access(path.join(vaultDir, 'protected-bin/sub/inside.pdf'));
  });

  it('allows moving an unprotected file into the protected area', async () => {
    await writeBin('inbox-open/into.pdf');
    const result = await callTool('move-file', {
      folder: 'inbox-open', filename: 'into.pdf', newFolder: 'protected-bin', newFilename: 'into.pdf',
    });
    assert.ok(!result.isError, JSON.stringify(result));
    await fs.access(path.join(vaultDir, 'protected-bin/into.pdf'));
  });

  it('allows moving between unprotected folders', async () => {
    await writeBin('inbox-open/free.pdf');
    const result = await callTool('move-file', {
      folder: 'inbox-open', filename: 'free.pdf', newFolder: 'archive-open', newFilename: 'free.pdf',
    });
    assert.ok(!result.isError, JSON.stringify(result));
  });
});

describe('find-backlinks', () => {
  it('finds notes linking to a target note', async () => {
    await writeVaultNote('backlink-target/note.md', '# Target');
    await writeVaultNote('backlink-linker/linker.md', 'See [[note]] for details.');
    const result = await callTool('find-backlinks', { folder: 'backlink-target', filename: 'note.md' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('backlink-linker/linker.md'));
  });

  it('finds notes embedding a target binary file', async () => {
    const abs = path.join(vaultDir, 'backlink-img/photo.png');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from([0x01]));
    await writeVaultNote('backlink-embedder/embedder.md', 'See ![[photo.png]] below.');
    const result = await callTool('find-backlinks', { folder: 'backlink-img', filename: 'photo.png' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('backlink-embedder/embedder.md'));
  });

  it('returns "No backlinks found" when nothing references the target', async () => {
    await writeVaultNote('lonely-backlink-target.md', '# Lonely');
    const result = await callTool('find-backlinks', { filename: 'lonely-backlink-target.md' });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, 'No backlinks found');
  });

  it('returns isError when target is in denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/backlink-secret.md`, 'secret');
    const result = await callTool('find-backlinks', { folder: DENY_DIR, filename: 'backlink-secret.md' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('excludes denied notes from the results', async () => {
    await writeVaultNote('backlink-target2/note2.md', '# Target 2');
    await writeVaultNote(`${DENY_DIR}/refs-note2.md`, 'See [[note2]].');
    const result = await callTool('find-backlinks', { folder: 'backlink-target2', filename: 'note2.md' });
    assert.ok(!result.content[0].text.includes(`${DENY_DIR}/refs-note2.md`));
  });
});

// ── resolve-wikilink ──────────────────────────────────────────────────────

describe('resolve-wikilink', () => {
  it('resolves a bare basename to its full path', async () => {
    await writeVaultNote('resolve-target/unique-note.md', '# Unique');
    const result = await callTool('resolve-wikilink', { target: 'unique-note' });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, 'resolve-target/unique-note.md');
  });

  it('resolves a binary file target with its extension', async () => {
    const abs = path.join(vaultDir, 'resolve-img/unique-photo.png');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, Buffer.from([0x01]));
    const result = await callTool('resolve-wikilink', { target: 'unique-photo.png' });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, 'resolve-img/unique-photo.png');
  });

  it('returns a clear message when the target does not resolve', async () => {
    const result = await callTool('resolve-wikilink', { target: 'no-such-target-anywhere' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('No file resolves wikilink target'));
  });

  it('returns multiple lines when the target is ambiguous', async () => {
    await writeVaultNote('ambig-a/dup-note.md', '# A');
    await writeVaultNote('ambig-b/dup-note.md', '# B');
    const result = await callTool('resolve-wikilink', { target: 'dup-note' });
    assert.ok(!result.isError);
    const lines = result.content[0].text.split('\n');
    assert.equal(lines.length, 2);
    assert.ok(lines.includes('ambig-a/dup-note.md'));
    assert.ok(lines.includes('ambig-b/dup-note.md'));
  });

  it('returns isError when target string itself looks like a denied path', async () => {
    const result = await callTool('resolve-wikilink', { target: `${DENY_DIR}/whatever` });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });

  it('excludes denied files from resolution results', async () => {
    await writeVaultNote(`${DENY_DIR}/hidden-unique-note.md`, '# Hidden');
    const result = await callTool('resolve-wikilink', { target: 'hidden-unique-note' });
    assert.ok(!result.isError);
    assert.ok(result.content[0].text.includes('No file resolves'));
  });

  it('returns isError when target is missing', async () => {
    const result = await callTool('resolve-wikilink', {});
    assert.ok(result.isError);
  });
});

// ── create-folder ──────────────────────────────────────────────────────

describe('create-folder', () => {
  it('creates a directory (and parents)', async () => {
    const result = await callTool('create-folder', { folder: 'newdir/nested' });
    assert.ok(!result.isError);
    const stat = await fs.stat(path.join(vaultDir, 'newdir/nested'));
    assert.ok(stat.isDirectory());
  });

  it('succeeds even if directory already exists (idempotent)', async () => {
    await fs.mkdir(path.join(vaultDir, 'already-exists'), { recursive: true });
    const result = await callTool('create-folder', { folder: 'already-exists' });
    assert.ok(!result.isError);
  });

  it('returns isError when folder is in denied path', async () => {
    const result = await callTool('create-folder', { folder: `${DENY_DIR}/subdir` });
    assert.ok(result.isError);
  });

  it('returns isError when folder is missing', async () => {
    const result = await callTool('create-folder', { folder: '' });
    assert.ok(result.isError);
  });
});

// ── search-vault ──────────────────────────────────────────────────────────

describe('search-vault', () => {
  before(async () => {
    await writeVaultNote('searchable-content/a.md', 'The quick brown fox\njumps over the lazy dog');
    await writeVaultNote('searchable-content/b.md', 'Nothing matches here');
    await writeVaultNote('searchable-content/unique-filename-xyz.md', 'content');
    await writeVaultNote(`${DENY_DIR}/hidden-content.md`, 'quick brown fox');
  });

  it('returns content matches with file and line number', async () => {
    const result = await callTool('search-vault', { query: 'quick brown fox', searchType: 'content' });
    const text = result.content[0].text;
    assert.ok(text.includes('searchable-content/a.md'));
    assert.ok(text.includes(':1:'), 'should include line number');
    assert.ok(!text.includes(`${DENY_DIR}/`), 'denied files must not appear');
    assert.ok(!result.isError);
  });

  it('returns filename matches', async () => {
    const result = await callTool('search-vault', { query: 'unique-filename-xyz', searchType: 'filename' });
    const text = result.content[0].text;
    assert.ok(text.includes('unique-filename-xyz.md'));
    assert.ok(!result.isError);
  });

  it('returns both content and filename matches', async () => {
    const result = await callTool('search-vault', { query: 'unique-filename-xyz', searchType: 'both' });
    const text = result.content[0].text;
    assert.ok(text.includes('unique-filename-xyz.md'));
    assert.ok(!result.isError);
  });

  it('returns no results found when nothing matches', async () => {
    const result = await callTool('search-vault', { query: 'zzz-no-match-guaranteed', searchType: 'content' });
    assert.ok(result.content[0].text.includes('No results found'));
    assert.ok(!result.isError);
  });

  it('returns isError when path scope is denied', async () => {
    const result = await callTool('search-vault', { query: 'fox', searchType: 'content', path: DENY_DIR });
    assert.ok(result.isError);
  });

  it('returns isError for missing query', async () => {
    const result = await callTool('search-vault', { searchType: 'content' });
    assert.ok(result.isError);
  });
});

// ── add-tags ──────────────────────────────────────────────────────────────

describe('add-tags', () => {
  it('adds tags to frontmatter', async () => {
    await writeVaultNote('tag-ops/fm-add.md', '---\ntags: [existing]\n---\nBody.');
    const result = await callTool('add-tags', { files: ['tag-ops/fm-add.md'], tags: ['new-tag'], location: 'frontmatter' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/fm-add.md'), 'utf8');
    assert.ok(content.includes('new-tag'), 'new-tag should be in frontmatter');
    assert.ok(content.includes('existing'), 'existing tag should be preserved');
  });

  it('adds inline tags to content without duplicating existing ones', async () => {
    await writeVaultNote('tag-ops/inline-add.md', 'Hello world\n#already-there\n');
    const result = await callTool('add-tags', {
      files: ['tag-ops/inline-add.md'],
      tags: ['already-there', 'brand-new'],
      location: 'content',
    });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/inline-add.md'), 'utf8');
    // already-there should appear exactly once
    const matches = content.match(/#already-there/g) ?? [];
    assert.equal(matches.length, 1, 'duplicate inline tag should not be added');
    assert.ok(content.includes('#brand-new'));
  });

  it('adds tags to both frontmatter and content', async () => {
    await writeVaultNote('tag-ops/both-add.md', '---\ntags: []\n---\nBody.');
    const result = await callTool('add-tags', { files: ['tag-ops/both-add.md'], tags: ['mytag'], location: 'both' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/both-add.md'), 'utf8');
    const fmEnd = content.indexOf('---', 3);
    assert.ok(content.slice(0, fmEnd).includes('mytag'), 'tag should appear in frontmatter');
    assert.ok(content.includes('#mytag'), 'tag should appear inline');
  });

  it('blocks the call when all files are in denied paths', async () => {
    await writeVaultNote(`${DENY_DIR}/denied-add.md`, 'content');
    const result = await callTool('add-tags', {
      files: [`${DENY_DIR}/denied-add.md`],
      tags: ['new'],
    });
    // checkAccess pre-flights the call and returns isError before the per-file loop runs
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

// ── remove-tags ───────────────────────────────────────────────────────────

describe('remove-tags', () => {
  it('removes tags from frontmatter', async () => {
    await writeVaultNote('tag-ops/fm-remove.md', '---\ntags: [keep, remove-me]\n---\nBody.');
    const result = await callTool('remove-tags', { files: ['tag-ops/fm-remove.md'], tags: ['remove-me'], location: 'frontmatter' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/fm-remove.md'), 'utf8');
    assert.ok(!content.includes('remove-me'));
    assert.ok(content.includes('keep'));
  });

  it('removes inline tags without leaving double spaces', async () => {
    await writeVaultNote('tag-ops/inline-remove.md', 'word1 #remove-me word2\n');
    const result = await callTool('remove-tags', { files: ['tag-ops/inline-remove.md'], tags: ['remove-me'], location: 'content' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/inline-remove.md'), 'utf8');
    assert.ok(!content.includes('#remove-me'));
    assert.ok(!content.includes('  '), 'should not leave double spaces');
    assert.ok(content.includes('word1') && content.includes('word2'));
  });

  it('removes standalone inline tag at start of line without leaving blank clutter', async () => {
    await writeVaultNote('tag-ops/standalone-remove.md', 'content\n#standalone-tag\nmore\n');
    const result = await callTool('remove-tags', { files: ['tag-ops/standalone-remove.md'], tags: ['standalone-tag'], location: 'content' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/standalone-remove.md'), 'utf8');
    assert.ok(!content.includes('#standalone-tag'));
  });

  it('removes tags from both frontmatter and content', async () => {
    await writeVaultNote('tag-ops/both-remove.md', '---\ntags: [zap]\n---\nBody #zap here.');
    const result = await callTool('remove-tags', { files: ['tag-ops/both-remove.md'], tags: ['zap'], location: 'both' });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'tag-ops/both-remove.md'), 'utf8');
    assert.ok(!content.includes('zap'), 'tag should be removed from both frontmatter and content');
  });

  it('blocks the call when all files are in denied paths', async () => {
    await writeVaultNote(`${DENY_DIR}/denied-remove.md`, '---\ntags: [old]\n---\n');
    const result = await callTool('remove-tags', { files: [`${DENY_DIR}/denied-remove.md`], tags: ['old'] });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

// ── rename-tag ────────────────────────────────────────────────────────────

describe('rename-tag', () => {
  it('renames a tag across the vault and reports count', async () => {
    const oldTag = 'rename-old-unique';
    const newTag = 'rename-new-unique';
    await writeVaultNote('renameables/x.md', `---\ntags: [${oldTag}]\n---\nInline #${oldTag} here.`);
    await writeVaultNote('renameables/y.md', `---\ntags: [${oldTag}, other]\n---\n`);

    const result = await callTool('rename-tag', { oldTag, newTag });
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /\bin 2 note/, 'should report 2 notes updated');

    const x = await fs.readFile(path.join(vaultDir, 'renameables/x.md'), 'utf8');
    const y = await fs.readFile(path.join(vaultDir, 'renameables/y.md'), 'utf8');
    assert.ok(!x.includes(oldTag));
    assert.ok(x.includes(newTag));
    assert.ok(!y.includes(oldTag));
    assert.ok(y.includes(newTag));
  });

  it('returns isError when oldTag is missing', async () => {
    const result = await callTool('rename-tag', { oldTag: '', newTag: 'something' });
    assert.ok(result.isError);
  });

  it('returns isError for unknown vault', async () => {
    const sid = await initSession();
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name: 'rename-tag', arguments: { vault: 'wrong-vault', oldTag: 'x', newTag: 'y' } },
    }, sid);
    assert.ok(r.msgs[0].result.isError);
  });
});

// ── edit-note: frontmatter field operations ──────────────────────────────

describe('edit-note set-frontmatter-field', () => {
  const set = (filename, extra) => editNote({ filename, operation: 'set-frontmatter-field', ...extra });
  const text = (rel) => fs.readFile(path.join(vaultDir, rel), 'utf8');

  it('creates the field and frontmatter block when neither exists', async () => {
    await writeVaultNote('fm-ops/no-fm.md', '# Body\n');
    const result = await set('fm-ops/no-fm.md', { field: 'priority', value: 'high' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.ok((await text('fm-ops/no-fm.md')).startsWith('---\npriority: high\n---\n'));
  });

  it('overwrites an existing field value', async () => {
    await writeVaultNote('fm-ops/overwrite.md', '---\npriority: low\n---\nBody.');
    const result = await set('fm-ops/overwrite.md', { field: 'priority', value: 'high' });
    assert.ok(!result.isError, JSON.stringify(result));
    const content = await text('fm-ops/overwrite.md');
    assert.ok(content.includes('priority: high'));
    assert.ok(!content.includes('priority: low'));
  });

  it('accepts numeric and boolean values', async () => {
    await writeVaultNote('fm-ops/scalar.md', '---\ntitle: Note\n---\nBody.');
    assert.ok(!(await set('fm-ops/scalar.md', { field: 'count', value: 3 })).isError);
    assert.ok(!(await set('fm-ops/scalar.md', { field: 'done', value: false })).isError);
    const content = await text('fm-ops/scalar.md');
    assert.ok(content.includes('count: 3'));
    assert.ok(content.includes('done: false'));
  });

  it('rejects field: tags', async () => {
    await writeVaultNote('fm-ops/reject-tags.md', '---\ntags: [x]\n---\n');
    const result = await set('fm-ops/reject-tags.md', { field: 'tags', value: 'y' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('add-tags'));
    assert.equal(await text('fm-ops/reject-tags.md'), '---\ntags: [x]\n---\n');
  });

  it('rejects a non-scalar value', async () => {
    await writeVaultNote('fm-ops/reject-nonscalar.md', '---\ntitle: Note\n---\n');
    assert.ok((await set('fm-ops/reject-nonscalar.md', { field: 'meta', value: { nested: true } })).isError);
    assert.ok((await set('fm-ops/reject-nonscalar.md', { field: 'meta' })).isError, 'no value at all');
  });

  it('returns isError when field is missing', async () => {
    await writeVaultNote('fm-ops/missing-field.md', '---\ntitle: Note\n---\n');
    const result = await set('fm-ops/missing-field.md', { value: 'x' });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /field/);
  });

  it('rejects a field name containing structural characters', async () => {
    await writeVaultNote('fm-ops/reject-field-chars.md', '---\ntitle: Note\n---\n');
    const result = await set('fm-ops/reject-field-chars.md', { field: 'evil\n---\ninjected: true\nfake', value: 'x' });
    assert.ok(result.isError);
  });

  it('does not let a value with an embedded newline break out of the frontmatter block', async () => {
    await writeVaultNote('fm-ops/reject-value-newline.md', '---\ntitle: Note\n---\n# Body\n');
    const result = await set('fm-ops/reject-value-newline.md', { field: 'notes', value: 'foo\n---\nmalicious body content' });
    assert.ok(!result.isError, JSON.stringify(result));
    const content = await text('fm-ops/reject-value-newline.md');
    assert.equal((content.match(/^---$/gm) ?? []).length, 2, 'no extra frontmatter delimiter injected');
    assert.ok(content.includes('# Body'), 'original body preserved');
  });

  it('keeps the previous version in .trash, as every edit-note operation does', async () => {
    await writeVaultNote('fm-ops/previous.md', '---\npriority: low\n---\nBody.');
    const result = await set('fm-ops/previous.md', { field: 'priority', value: 'high' });
    assert.ok(!result.isError, JSON.stringify(result));
    const named = /Previous version: (\S+)/.exec(result.content[0].text)?.[1];
    assert.ok(named, result.content[0].text);
    assert.equal(await text(named), '---\npriority: low\n---\nBody.');
  });

  it('reports no change, and keeps no copy, when the field already has that value', async () => {
    await writeVaultNote('fm-ops/same.md', '---\npriority: high\n---\nBody.');
    const result = await set('fm-ops/same.md', { field: 'priority', value: 'high' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.match(result.content[0].text, /No change/);
    assert.ok(!result.content[0].text.includes('Previous version'));
  });

  it('writes a value that looks like a replacement pattern exactly, and leaves the rest of the note alone', async () => {
    for (const [i, value] of ["$'", '$&', '$`'].entries()) {
      const rel = `fm-ops/dollar-${i}.md`;
      await writeVaultNote(rel, '---\na: 1\npriority: low\nb: 2\n---\nbody\n');
      const result = await set(rel, { field: 'priority', value });
      assert.ok(!result.isError, JSON.stringify(result));
      const content = await text(rel);
      assert.ok(content.startsWith('---\na: 1\npriority: ') && content.endsWith('\nb: 2\n---\nbody\n'), JSON.stringify(content));
      assert.equal(content.split('\n').length, 7, JSON.stringify(content));
    }
  });

  it('refuses a field that is not a string, such as an array holding tags', async () => {
    await writeVaultNote('fm-ops/array-field.md', '---\ntags: [x]\n---\n');
    for (const field of [['tags'], { a: 1 }, 5]) {
      const result = await set('fm-ops/array-field.md', { field, value: 'y' });
      assert.ok(result.isError, JSON.stringify(field));
    }
    assert.equal(await text('fm-ops/array-field.md'), '---\ntags: [x]\n---\n');
  });

  it('works on a note too long to read whole, with the hash of a frontmatter read', async () => {
    await writeVaultNote('fm-ops/long.md', `---\npriority: low\n---\n${'y'.repeat(2500)}\n`);
    assert.ok((await callTool('read-note', { filename: 'fm-ops/long.md' })).isError, 'a whole read is refused');
    const fm = await callTool('read-note', { filename: 'fm-ops/long.md', operation: 'frontmatter' });
    const hash = fm.content.find(c => c.text.startsWith('Read-Hash: ')).text.slice('Read-Hash: '.length);
    const mtime = fm.content.find(c => c.text.startsWith('Last-Modified: ')).text.slice('Last-Modified: '.length);
    const result = await callTool('edit-note', {
      filename: 'fm-ops/long.md', operation: 'set-frontmatter-field', field: 'priority', value: 'high',
      expectedMtime: mtime, expectedHash: hash,
    });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.ok((await text('fm-ops/long.md')).startsWith('---\npriority: high\n---\n'));
  });

  it('blocks the call when the target is in a denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/denied-set.md`, '---\ntitle: Note\n---\n');
    const result = await set('denied-set.md', { folder: DENY_DIR, field: 'priority', value: 'high' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

describe('edit-note remove-frontmatter-field', () => {
  const remove = (filename, extra) => editNote({ filename, operation: 'remove-frontmatter-field', ...extra });
  const text = (rel) => fs.readFile(path.join(vaultDir, rel), 'utf8');

  it('removes an existing field', async () => {
    await writeVaultNote('fm-ops/remove-existing.md', '---\ntitle: Note\npriority: high\n---\nBody.');
    const result = await remove('fm-ops/remove-existing.md', { field: 'priority' });
    assert.ok(!result.isError, JSON.stringify(result));
    const content = await text('fm-ops/remove-existing.md');
    assert.ok(!content.includes('priority'));
    assert.ok(content.includes('title: Note'));
  });

  it('reports no change when the field is absent', async () => {
    await writeVaultNote('fm-ops/remove-absent.md', '---\ntitle: Note\n---\nBody.');
    const result = await remove('fm-ops/remove-absent.md', { field: 'nonexistent' });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.match(result.content[0].text, /No change/);
  });

  it('rejects field: tags', async () => {
    await writeVaultNote('fm-ops/remove-reject-tags.md', '---\ntags: [x]\n---\n');
    const result = await remove('fm-ops/remove-reject-tags.md', { field: 'tags' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('add-tags'));
  });

  it('returns isError when field is missing', async () => {
    await writeVaultNote('fm-ops/remove-missing-field.md', '---\ntitle: Note\n---\n');
    assert.ok((await remove('fm-ops/remove-missing-field.md')).isError);
  });

  it('rejects a field name containing structural characters', async () => {
    await writeVaultNote('fm-ops/remove-reject-field-chars.md', '---\ntitle: Note\n---\n');
    assert.ok((await remove('fm-ops/remove-reject-field-chars.md', { field: 'evil\n---\ninjected: true\nfake' })).isError);
  });

  it('blocks the call when the target is in a denied path', async () => {
    await writeVaultNote(`${DENY_DIR}/denied-remove-field.md`, '---\npriority: high\n---\n');
    const result = await remove('denied-remove-field.md', { folder: DENY_DIR, field: 'priority' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Access denied'));
  });
});

describe('edit-note frontmatter field operations: the read proof', () => {
  const NOTE = '---\ntitle: Note\npriority: low\n---\n# One\nbody\n## Two\nmore\n';
  const read = (args) => callTool('read-note', { folder: 'fm-proof', ...args });
  const hashIn = (r) => r.content.find(c => c.text.startsWith('Read-Hash: ')).text.slice('Read-Hash: '.length);
  const mtimeIn = (r) => r.content.find(c => c.text.startsWith('Last-Modified: ')).text.slice('Last-Modified: '.length);
  const edit = (filename, operation, extra) => callTool('edit-note', {
    folder: 'fm-proof', filename, operation, field: 'priority', ...(operation === 'set-frontmatter-field' ? { value: 'high' } : {}), ...extra,
  });
  const unchanged = async (name) => assert.equal(await fs.readFile(path.join(vaultDir, 'fm-proof', name), 'utf8'), NOTE);

  for (const operation of ['set-frontmatter-field', 'remove-frontmatter-field']) {
    describe(operation, () => {
      it('is refused without expectedHash, and without expectedMtime', async () => {
        await writeVaultNote('fm-proof/missing.md', NOTE);
        const whole = await read({ filename: 'missing.md' });
        const noHash = await edit('missing.md', operation, { expectedMtime: mtimeIn(whole) });
        assert.ok(noHash.isError);
        assert.match(noHash.content[0].text, /expectedHash/);
        const noMtime = await edit('missing.md', operation, { expectedHash: hashIn(whole) });
        assert.ok(noMtime.isError);
        assert.match(noMtime.content[0].text, /expectedMtime/);
        await unchanged('missing.md');
      });

      it('is refused with a wrong hash', async () => {
        await writeVaultNote('fm-proof/wrong.md', NOTE);
        const whole = await read({ filename: 'wrong.md' });
        const r = await edit('wrong.md', operation, { expectedMtime: mtimeIn(whole), expectedHash: '0'.repeat(64) });
        assert.ok(r.isError);
        assert.match(r.content[0].text, /Precondition failed/);
        await unchanged('wrong.md');
      });

      it('is refused with the plain SHA-256 of the note', async () => {
        await writeVaultNote('fm-proof/plain.md', NOTE);
        const whole = await read({ filename: 'plain.md' });
        const r = await edit('plain.md', operation, {
          expectedMtime: mtimeIn(whole), expectedHash: crypto.createHash('sha256').update(NOTE).digest('hex'),
        });
        assert.ok(r.isError);
        await unchanged('plain.md');
      });

      it('is refused with the hash of a section, which is not within a section', async () => {
        await writeVaultNote('fm-proof/section.md', NOTE);
        const whole = await read({ filename: 'section.md' });
        const section = await read({ filename: 'section.md', heading: 'One' });
        const r = await edit('section.md', operation, { expectedMtime: mtimeIn(whole), expectedHash: hashIn(section) });
        assert.ok(r.isError);
        assert.match(r.content[0].text, /whole note/);
        await unchanged('section.md');
      });

      it('is refused when expectedMtime has drifted', async () => {
        await writeVaultNote('fm-proof/drift.md', NOTE);
        const whole = await read({ filename: 'drift.md' });
        const r = await edit('drift.md', operation, { expectedMtime: '2026-01-01T00:00:00.000Z', expectedHash: hashIn(whole) });
        assert.ok(r.isError);
        assert.ok(r.content[0].text.includes('Precondition failed'));
        await unchanged('drift.md');
      });

      it('is accepted with the hash of a whole-note read', async () => {
        await writeVaultNote('fm-proof/whole.md', NOTE);
        const whole = await read({ filename: 'whole.md' });
        const r = await edit('whole.md', operation, { expectedMtime: mtimeIn(whole), expectedHash: hashIn(whole) });
        assert.ok(!r.isError, JSON.stringify(r));
      });

      it('is accepted with the hash of a frontmatter read', async () => {
        await writeVaultNote('fm-proof/fm-read.md', NOTE);
        const fm = await read({ filename: 'fm-read.md', operation: 'frontmatter' });
        const r = await edit('fm-read.md', operation, { expectedMtime: mtimeIn(fm), expectedHash: hashIn(fm) });
        assert.ok(!r.isError, JSON.stringify(r));
      });
    });
  }

  it('a hash from before another edit is refused once the note has changed', async () => {
    await writeVaultNote('fm-proof/stale.md', NOTE);
    const fm = await read({ filename: 'stale.md', operation: 'frontmatter' });
    const first = await edit('stale.md', 'set-frontmatter-field', { expectedMtime: mtimeIn(fm), expectedHash: hashIn(fm) });
    assert.ok(!first.isError, JSON.stringify(first));
    const second = await edit('stale.md', 'remove-frontmatter-field', { expectedMtime: mtimeIn(fm), expectedHash: hashIn(fm) });
    assert.ok(second.isError);
  });
});

describe('the frontmatter field tools are edit-note operations', () => {
  let tools;
  before(async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '3', method: 'tools/list' }, sid);
    tools = r.msgs[0].result.tools;
  });

  it('no longer lists set-frontmatter-field or remove-frontmatter-field as tools', () => {
    const names = tools.map(t => t.name);
    assert.ok(!names.includes('set-frontmatter-field'));
    assert.ok(!names.includes('remove-frontmatter-field'));
  });

  it('lists them as edit-note operations, with field and value, and requires the hash for every operation', () => {
    const edit = tools.find(t => t.name === 'edit-note');
    assert.ok(edit.inputSchema.properties.operation.enum.includes('set-frontmatter-field'));
    assert.ok(edit.inputSchema.properties.operation.enum.includes('remove-frontmatter-field'));
    assert.ok('field' in edit.inputSchema.properties && 'value' in edit.inputSchema.properties);
    assert.ok(edit.inputSchema.required.includes('expectedHash'));
  });

  it('answers a call to a removed tool as an unknown tool', async () => {
    const r = await callTool('set-frontmatter-field', { filename: 'fm-ops/no-fm.md', field: 'priority', value: 'high' });
    assert.ok(r.isError || r.error, JSON.stringify(r));
  });
});

// ── edit-note: read proof and previous versions ─────────────────────────────

describe('edit-note read proof (expectedHash)', () => {
  const NOTE = '# A\nalpha\n- [ ] task\n\n# B\nbeta\n';
  const OPERATIONS = {
    'append':          { content: 'x\n' },
    'prepend':         { content: 'x\n' },
    'replace':         { content: 'x\n' },
    'replace-section': { heading: 'A', content: 'x' },
    'delete-section':  { heading: 'A' },
    'toggle-checkbox': { taskText: 'task' },
  };
  const abs = name => path.join(vaultDir, 'proof', name);
  const mtimeOf = async name => (await fs.stat(abs(name))).mtime.toISOString();
  const read = args => callTool('read-note', { folder: 'proof', ...args });
  const hashIn = result => /^Read-Hash: ([0-9a-f]{64})$/.exec(result.content[2].text)[1];
  const make = async (name, text = NOTE) => { await writeVaultNote(`proof/${name}`, text); return name; };
  const call = async (name, operation, extra = {}) => callTool('edit-note', {
    folder: 'proof', filename: name, operation, ...OPERATIONS[operation], expectedMtime: await mtimeOf(name), ...extra,
  });

  for (const operation of Object.keys(OPERATIONS)) {
    it(`${operation} is refused without expectedMtime, without expectedHash, and with a wrong hash`, async () => {
      const name = await make(`${operation}-refused.md`);
      const base = { folder: 'proof', filename: name, operation, ...OPERATIONS[operation] };
      const noMtime = await callTool('edit-note', { ...base, expectedHash: readHash(NOTE) });
      assert.equal(noMtime.isError, true);
      assert.match(noMtime.content[0].text, /expectedMtime is required.*read-note/s);
      const noHash = await callTool('edit-note', { ...base, expectedMtime: await mtimeOf(name) });
      assert.equal(noHash.isError, true);
      assert.match(noHash.content[0].text, /expectedHash is required.*read-note/s);
      const wrong = await call(name, operation, { expectedHash: 'f'.repeat(64) });
      assert.equal(wrong.isError, true);
      assert.match(wrong.content[0].text, /expectedHash.*read-note/s);
      assert.ok(!wrong.content[0].text.includes(readHash(NOTE)), 'the refusal must not give the value away');
      assert.equal(await fs.readFile(abs(name), 'utf8'), NOTE);
    });

    it(`${operation} accepts the hash read-note gives for the whole note`, async () => {
      const name = await make(`${operation}-ok.md`);
      const expectedHash = hashIn(await read({ filename: name }));
      const result = await call(name, operation, { expectedHash });
      assert.ok(!result.isError, result.content[0].text);
      assert.notEqual(await fs.readFile(abs(name), 'utf8'), NOTE);
    });
  }

  it('read-note gives a section its own hash, and outline gives none', async () => {
    const name = await make('hashes.md');
    const whole = await read({ filename: name });
    const section = await read({ filename: name, heading: 'A' });
    assert.notEqual(hashIn(whole), hashIn(section));
    assert.equal(hashIn(section), readHash(section.content[0].text));
    const outline = await read({ filename: name, outline: true });
    assert.equal(outline.content.length, 2);
  });

  it('a plain SHA-256 of the note, as read-file reports it, is not accepted', async () => {
    const name = await make('plain-sha.md');
    const result = await call(name, 'replace', { expectedHash: crypto.createHash('sha256').update(NOTE).digest('hex') });
    assert.equal(result.isError, true);
  });

  it('a section hash authorises its own section, not replace nor another section', async () => {
    const name = await make('section-scope.md');
    const expectedHash = hashIn(await read({ filename: name, heading: 'B' }));
    for (const [operation, extra] of [['replace', {}], ['replace-section', {}], ['delete-section', {}]]) {
      const refused = await call(name, operation, { ...extra, expectedHash });
      assert.equal(refused.isError, true, operation);
    }
    assert.equal(await fs.readFile(abs(name), 'utf8'), NOTE);
    const own = await call(name, 'replace-section', { heading: 'B', expectedHash });
    assert.ok(!own.isError, own.content[0].text);
  });

  for (const operation of ['append', 'prepend']) {
    it(`${operation} accepts the hash of any section`, async () => {
      const name = await make(`${operation}-any.md`);
      const expectedHash = hashIn(await read({ filename: name, heading: 'B' }));
      const result = await call(name, operation, { expectedHash });
      assert.ok(!result.isError, result.content[0].text);
    });
  }

  const BOXES = '- [ ] above\n\n# Top\n## Inner\n- [ ] inner\n- [ ] dup\n\n# Other\n- [ ] dup\n';

  it('toggle-checkbox accepts the hash of a section containing the checkbox, a parent section included', async () => {
    for (const [i, heading] of ['Inner', 'Top'].entries()) {
      const name = await make(`box-own-${i}.md`, BOXES);
      const expectedHash = hashIn(await read({ filename: name, heading }));
      const result = await call(name, 'toggle-checkbox', { taskText: 'inner', expectedHash });
      assert.ok(!result.isError, result.content[0].text);
    }
  });

  it('toggle-checkbox refuses the hash of a section that does not contain the checkbox', async () => {
    const name = await make('box-other.md', BOXES);
    const expectedHash = hashIn(await read({ filename: name, heading: 'Other' }));
    const result = await call(name, 'toggle-checkbox', { taskText: 'inner', expectedHash });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /contains the checkbox/);
    assert.equal(await fs.readFile(abs(name), 'utf8'), BOXES);
  });

  it('toggle-checkbox judges containment by the occurrence it would change', async () => {
    const name = await make('box-occurrence.md', BOXES);
    const expectedHash = hashIn(await read({ filename: name, heading: 'Other' }));
    const first = await call(name, 'toggle-checkbox', { taskText: 'dup', occurrence: 1, expectedHash });
    assert.equal(first.isError, true);
    const second = await call(name, 'toggle-checkbox', { taskText: 'dup', occurrence: 2, expectedHash });
    assert.ok(!second.isError, second.content[0].text);
  });

  it('toggle-checkbox needs the note hash for a checkbox above the first heading', async () => {
    const name = await make('box-above.md', BOXES);
    const section = hashIn(await read({ filename: name, heading: 'Top' }));
    const refused = await call(name, 'toggle-checkbox', { taskText: 'above', expectedHash: section });
    assert.equal(refused.isError, true);
    const whole = hashIn(await read({ filename: name }));
    const result = await call(name, 'toggle-checkbox', { taskText: 'above', expectedHash: whole });
    assert.ok(!result.isError, result.content[0].text);
  });

  it('a frontmatter hash authorises the field operations only', async () => {
    const text = '---\na: 1\n---\n' + NOTE;
    const name = await make('fm-only.md', text);
    const expectedHash = hashIn(await read({ filename: name, operation: 'frontmatter' }));
    for (const operation of Object.keys(OPERATIONS)) {
      const refused = await call(name, operation, { expectedHash });
      assert.equal(refused.isError, true, operation);
    }
    assert.equal(await fs.readFile(abs(name), 'utf8'), text);
    const removed = await call(name, 'remove-frontmatter-field', { field: 'a', expectedHash });
    assert.ok(!removed.isError, removed.content[0].text);
  });

  it('a field operation refuses a section hash', async () => {
    const text = '---\na: 1\n---\n' + NOTE;
    const name = await make('fm-section.md', text);
    const expectedHash = hashIn(await read({ filename: name, heading: 'A' }));
    const result = await call(name, 'set-frontmatter-field', { field: 'a', value: 2, expectedHash });
    assert.equal(result.isError, true);
    assert.equal(await fs.readFile(abs(name), 'utf8'), text);
  });

  it('the empty frontmatter hash creates frontmatter on a note without it, and is refused on a note with it', async () => {
    const plain = await make('empty-plain.md');
    const expectedHash = hashIn(await read({ filename: plain, operation: 'frontmatter' }));
    const set = await call(plain, 'set-frontmatter-field', { field: 'a', value: 1, expectedHash });
    assert.ok(!set.isError, set.content[0].text);
    assert.equal(await fs.readFile(abs(plain), 'utf8'), '---\na: 1\n---\n' + NOTE);
    const has = await make('empty-has.md', '---\nb: 2\n---\n' + NOTE);
    const refused = await call(has, 'set-frontmatter-field', { field: 'a', value: 1, expectedHash });
    assert.equal(refused.isError, true);
  });

  it('refuses a file that denyBinaryPaths protects from reading', async () => {
    await writeVaultNote('protected-bin/secret.sh', '# Config\nvalue\n');
    const result = await editNote({ folder: 'protected-bin', filename: 'secret.sh', operation: 'append', content: 'x' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Reading is restricted/);
    assert.equal(await fs.readFile(path.join(vaultDir, 'protected-bin/secret.sh'), 'utf8'), '# Config\nvalue\n');
  });

  it('matches a section hash on a CRLF note with a repeated heading', async () => {
    const name = await make('crlf-repeat.md', '# D\r\none\r\n\r\n# D\r\ntwo\r\n');
    const expectedHash = hashIn(await read({ filename: name, heading: 'D', occurrence: 2 }));
    const other = await call(name, 'delete-section', { heading: 'D', occurrence: 1, expectedHash });
    assert.equal(other.isError, true);
    const own = await call(name, 'delete-section', { heading: 'D', occurrence: 2, expectedHash });
    assert.ok(!own.isError, own.content[0].text);
  });

  it('edit-note and read-note describe the hash', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '9', method: 'tools/list', params: {} }, sid);
    const tool = name => r.msgs[0].result.tools.find(t => t.name === name);
    assert.ok(tool('edit-note').inputSchema.required.includes('expectedMtime'));
    assert.ok(tool('edit-note').inputSchema.required.includes('expectedHash'));
    assert.match(tool('edit-note').description, /read-note/);
    assert.match(tool('edit-note').description, /\.trash/);
    assert.doesNotMatch(tool('edit-note').inputSchema.properties.expectedMtime.description, /Optional/);
    assert.match(tool('read-note').description, /Read-Hash/);
  });
});

describe('edit-note keeps the previous version in .trash', () => {
  const previousIn = result => /Previous version: (\.trash\/\S+)$/.exec(result.content[0].text)[1];
  const copiesOf = async stem => (await fs.readdir(path.join(vaultDir, '.trash')).catch(() => []))
    .filter(n => n.startsWith(`${stem}_`));

  it('keeps a byte-identical, timestamped copy and names it', async () => {
    const text = '# A\r\nold\r\n';
    await writeVaultNote('previous/keep-me.md', text);
    const result = await editNote({ folder: 'previous', filename: 'keep-me.md', operation: 'replace', content: 'new' });
    const previous = previousIn(result);
    assert.match(previous, /^\.trash\/keep-me_\d{13}\.md$/);
    assert.equal(await fs.readFile(path.join(vaultDir, previous), 'utf8'), text);
    assert.equal(await fs.readFile(path.join(vaultDir, 'previous/keep-me.md'), 'utf8'), 'new');
  });

  it('keeps every version of edits made in quick succession', async () => {
    await writeVaultNote('previous/often.md', '0');
    for (let i = 1; i <= 5; i++) {
      await editNote({ folder: 'previous', filename: 'often.md', operation: 'append', content: String(i) });
    }
    const copies = await copiesOf('often');
    assert.equal(copies.length, 5);
  });

  it('leaves nothing in .trash when the write fails', { skip: process.getuid?.() === 0 }, async () => {
    await writeVaultNote('previous/read-only.md', 'original');
    await fs.chmod(path.join(vaultDir, 'previous/read-only.md'), 0o444);
    const result = await editNote({ folder: 'previous', filename: 'read-only.md', operation: 'replace', content: 'x' });
    assert.equal(result.isError, true);
    assert.deepEqual(await copiesOf('read-only'), []);
  });

  it('refuses content that is not a string, leaving nothing in .trash', async () => {
    await writeVaultNote('previous/not-text.md', 'original');
    const result = await editNote({ folder: 'previous', filename: 'not-text.md', operation: 'replace', content: 5 });
    assert.equal(result.isError, true);
    assert.deepEqual(await copiesOf('not-text'), []);
  });

  it('keeps no copy and leaves the note alone when nothing changes', async () => {
    await writeVaultNote('previous/same.md', '- [x] done\n');
    const before = (await fs.stat(path.join(vaultDir, 'previous/same.md'))).mtimeMs;
    const result = await editNote({ folder: 'previous', filename: 'same.md', operation: 'toggle-checkbox', taskText: 'done', checked: true });
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /^No change/);
    assert.equal((await fs.stat(path.join(vaultDir, 'previous/same.md'))).mtimeMs, before);
    assert.deepEqual(await copiesOf('same'), []);
  });

  it('leaves nothing in .trash when the call is refused', async () => {
    await writeVaultNote('previous/refused.md', '# A\n');
    const result = await editNote({ folder: 'previous', filename: 'refused.md', operation: 'replace-section', heading: 'Missing', content: 'x' });
    assert.equal(result.isError, true);
    assert.deepEqual(await copiesOf('refused'), []);
  });

  it('refuses the edit, with the note unchanged, when the copy cannot be made', async () => {
    await writeVaultNote('previous/no-copy.md', 'original');
    const trash = path.join(vaultDir, '.trash');
    const aside = path.join(vaultDir, '.trash-aside');
    await fs.mkdir(trash, { recursive: true });
    await fs.rename(trash, aside);
    await fs.writeFile(trash, 'in the way');
    try {
      const result = await editNote({ folder: 'previous', filename: 'no-copy.md', operation: 'replace', content: 'x' });
      assert.equal(result.isError, true);
      assert.equal(await fs.readFile(path.join(vaultDir, 'previous/no-copy.md'), 'utf8'), 'original');
    } finally {
      await fs.rm(trash);
      await fs.rename(aside, trash);
    }
  });
});

// ── write preconditions (expectedMtime) ─────────────────────────────────────

describe('write preconditions (expectedMtime)', () => {
  it('edit-note succeeds when expectedMtime matches the current mtime', async () => {
    await writeVaultNote('editable/precond-ok.md', 'original');
    const stat = await fs.stat(path.join(vaultDir, 'editable/precond-ok.md'));
    const result = await editNote({
      folder: 'editable', filename: 'precond-ok.md', operation: 'replace', content: 'updated',
      expectedMtime: stat.mtime.toISOString(),
    });
    assert.ok(!result.isError);
    const content = await fs.readFile(path.join(vaultDir, 'editable/precond-ok.md'), 'utf8');
    assert.equal(content, 'updated');
  });

  it('edit-note is refused, with no modification, when the note was touched since expectedMtime', async () => {
    await writeVaultNote('editable/precond-stale.md', 'original');
    const stat = await fs.stat(path.join(vaultDir, 'editable/precond-stale.md'));
    const stale = new Date(stat.mtime.getTime() - 60_000).toISOString();
    const result = await editNote({
      folder: 'editable', filename: 'precond-stale.md', operation: 'replace', content: 'updated',
      expectedMtime: stale,
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Precondition failed'));
    const content = await fs.readFile(path.join(vaultDir, 'editable/precond-stale.md'), 'utf8');
    assert.equal(content, 'original', 'no write should occur on a precondition failure');
  });

  it('edit-note reports a precondition failure for a note that no longer exists', async () => {
    const result = await editNote({
      folder: 'editable', filename: 'precond-ghost.md', operation: 'replace', content: 'x',
      expectedMtime: '2026-01-01T00:00:00.000Z',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('no longer exists'));
  });

  it('delete-note is refused when expectedMtime has drifted', async () => {
    await writeVaultNote('editable/precond-delete.md', 'x');
    const result = await callTool('delete-note', { folder: 'editable', filename: 'precond-delete.md', expectedMtime: '2026-01-01T00:00:00.000Z' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Precondition failed'));
    await assert.doesNotReject(() => fs.access(path.join(vaultDir, 'editable/precond-delete.md')));
  });

  it('move-note checks the precondition against the source file', async () => {
    await writeVaultNote('editable/precond-move-src.md', 'x');
    const result = await callTool('move-note', {
      folder: 'editable', filename: 'precond-move-src.md',
      newFolder: 'editable', newFilename: 'precond-move-dst.md',
      expectedMtime: '2026-01-01T00:00:00.000Z',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Precondition failed'));
    await assert.doesNotReject(() => fs.access(path.join(vaultDir, 'editable/precond-move-src.md')));
  });

  it('delete-file is refused when expectedMtime has drifted', async () => {
    const abs = path.join(vaultDir, 'editable/precond-bin-delete.png');
    await fs.writeFile(abs, Buffer.from([0x01]));
    const result = await callTool('delete-file', {
      folder: 'editable', filename: 'precond-bin-delete.png',
      expectedMtime: '2026-01-01T00:00:00.000Z',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Precondition failed'));
    await assert.doesNotReject(() => fs.access(abs));
  });

  it('move-file checks the precondition against the source file', async () => {
    const src = path.join(vaultDir, 'editable/precond-bin-move-src.png');
    await fs.writeFile(src, Buffer.from([0x01]));
    const result = await callTool('move-file', {
      folder: 'editable', filename: 'precond-bin-move-src.png',
      newFolder: 'editable', newFilename: 'precond-bin-move-dst.png',
      expectedMtime: '2026-01-01T00:00:00.000Z',
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Precondition failed'));
    await assert.doesNotReject(() => fs.access(src));
  });

  it('add-tags with expectedMtime rejects a malformed (non-object) value', async () => {
    await writeVaultNote('editable/precond-batch-shape.md', 'x');
    const result = await callTool('add-tags', { files: ['editable/precond-batch-shape.md'], tags: ['t'], expectedMtime: 'not-a-map' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('expectedMtime must be an object'));
  });

  it('add-tags batch refuses the whole write when one file in the set has drifted', async () => {
    await writeVaultNote('editable/precond-batch-a.md', 'a');
    await writeVaultNote('editable/precond-batch-b.md', 'b');
    const statA = await fs.stat(path.join(vaultDir, 'editable/precond-batch-a.md'));
    const result = await callTool('add-tags', {
      files: ['editable/precond-batch-a.md', 'editable/precond-batch-b.md'],
      tags: ['newtag'],
      expectedMtime: {
        'editable/precond-batch-a.md': statA.mtime.toISOString(),
        'editable/precond-batch-b.md': '2026-01-01T00:00:00.000Z', // stale
      },
    });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Precondition failed'));
    const contentA = await fs.readFile(path.join(vaultDir, 'editable/precond-batch-a.md'), 'utf8');
    assert.equal(contentA, 'a', 'no file in the batch should be written when any precondition fails');
  });

  it('add-tags batch succeeds when every listed file matches its expectedMtime', async () => {
    await writeVaultNote('editable/precond-batch-ok-a.md', 'a');
    await writeVaultNote('editable/precond-batch-ok-b.md', 'b');
    const statA = await fs.stat(path.join(vaultDir, 'editable/precond-batch-ok-a.md'));
    const statB = await fs.stat(path.join(vaultDir, 'editable/precond-batch-ok-b.md'));
    const result = await callTool('add-tags', {
      files: ['editable/precond-batch-ok-a.md', 'editable/precond-batch-ok-b.md'],
      tags: ['newtag'],
      expectedMtime: {
        'editable/precond-batch-ok-a.md': statA.mtime.toISOString(),
        'editable/precond-batch-ok-b.md': statB.mtime.toISOString(),
      },
    });
    assert.ok(!result.isError);
    const contentA = await fs.readFile(path.join(vaultDir, 'editable/precond-batch-ok-a.md'), 'utf8');
    assert.ok(contentA.includes('newtag'));
  });
});

// ── query-graph ───────────────────────────────────────────────────────────
// The main server instance above has no graphify-out/ in its vault, so query-graph
// should never appear for it. The positive-path tests spawn a dedicated second server
// instance whose vault does have graphify-out/, with a mock `graphify` binary on PATH.

describe('query-graph (no graph built)', () => {
  it('is listed in tools/list regardless (availability is per-vault, per-call)', async () => {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'tools/list', params: {} }, sid);
    const names = r.msgs[0].result.tools.map(t => t.name);
    assert.ok(names.includes('query-graph'));
  });

  it('returns a clear isError when the vault has no graph', async () => {
    const result = await callTool('query-graph', { question: 'anything' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('graph.json not found'));
  });
});

describe('query-graph (graph built)', () => {
  const GPORT = 19744;
  const GBASE_URL = `http://127.0.0.1:${GPORT}`;
  let gVaultDir, gVaultName, gProc, gMockBinDir, gConfigDir;

  async function gCallTool(name, args) {
    const sid = await initSession(GPORT);
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name, arguments: { vault: gVaultName, ...args } },
    }, sid, GPORT);
    assert.equal(r.msgs.length, 1);
    return r.msgs[0].result;
  }

  before(async () => {
    gVaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-graphify-test-'));
    gVaultName = path.basename(gVaultDir);
    await fs.mkdir(path.join(gVaultDir, 'graphify-out'), { recursive: true });
    await fs.writeFile(path.join(gVaultDir, 'graphify-out', 'graph.json'), '{}');

    gMockBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mock-graphify-bin-'));
    const mockPath = path.join(gMockBinDir, 'graphify');
    await fs.writeFile(mockPath, [
      '#!/usr/bin/env node',
      "const question = process.argv[3];", // argv: node, script, 'query', question — matches graphify's real sys.argv[2]
      "if (question === '__FAIL__') {",
      "  process.stderr.write('mock failure\\n');",
      '  process.exit(1);',
      "} else if (question === '__HANG__') {",
      '  setTimeout(() => {}, 10000);',
      '} else {',
      "  process.stdout.write('Answer: ' + question);",
      '}',
      '',
    ].join('\n'));
    await fs.chmod(mockPath, 0o755);

    gConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-graphify-config-'));
    const gConfigPath = path.join(gConfigDir, 'obsidian-mcp.json');
    await fs.writeFile(gConfigPath, JSON.stringify({
      listenPort: GPORT,
      mcpBaseUrl: GBASE_URL,
      graphifyQueryTimeoutMs: 1500, // long enough for a loaded machine to start the mock, short enough for the hang test
      vaults: { [gVaultName]: { path: gVaultDir } },
    }));

    gProc = spawn('node', [SERVER_ENTRY], {
      env: {
        ...process.env,
        PATH:        `${gMockBinDir}:${process.env.PATH}`,
        CONFIG_PATH: gConfigPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise((resolve, reject) => {
      let out = '';
      const onData = chunk => { out += chunk.toString(); if (out.includes('listening')) resolve(); };
      gProc.stdout.on('data', onData);
      gProc.stderr.on('data', onData);
      gProc.on('exit', code => reject(new Error(`graphify server exited early with code ${code}\n${out}`)));
      setTimeout(() => reject(new Error(`graphify server startup timeout\n${out}`)), 15_000);
    });
  });

  after(async () => {
    gProc.kill();
    await fs.rm(gVaultDir, { recursive: true, force: true });
    await fs.rm(gMockBinDir, { recursive: true, force: true });
    await fs.rm(gConfigDir, { recursive: true, force: true });
  });

  it('is listed in tools/list', async () => {
    const sid = await initSession(GPORT);
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'tools/list', params: {} }, sid, GPORT);
    const names = r.msgs[0].result.tools.map(t => t.name);
    assert.ok(names.includes('query-graph'));
  });

  it('returns the mock graphify output for a successful query', async () => {
    const result = await gCallTool('query-graph', { question: 'What is X?' });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, 'Answer: What is X?');
  });

  it('returns isError when graphify exits non-zero', async () => {
    const result = await gCallTool('query-graph', { question: '__FAIL__' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('exited with code'));
  });

  it('returns isError on timeout', async () => {
    const result = await gCallTool('query-graph', { question: '__HANG__' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('timed out'));
  });

  it('returns isError when graph.json is missing at call time', async () => {
    const graphJsonPath = path.join(gVaultDir, 'graphify-out', 'graph.json');
    await fs.rename(graphJsonPath, `${graphJsonPath}.bak`);
    try {
      const result = await gCallTool('query-graph', { question: 'anything' });
      assert.ok(result.isError);
      assert.ok(result.content[0].text.includes('graph.json not found'));
    } finally {
      await fs.rename(`${graphJsonPath}.bak`, graphJsonPath);
    }
  });

  it('returns isError when question is missing', async () => {
    const result = await gCallTool('query-graph', {});
    assert.ok(result.isError);
  });
});

// ── multi-vault configuration ────────────────────────────────────────────
// A dedicated third server instance configured with two vaults: "alpha" has no
// deny paths of its own (inherits only the global list), "beta" adds its own
// deny path on top of the global one — proving the global+per-vault merge.

describe('multi-vault configuration', () => {
  const MPORT = 19745;
  const MBASE_URL = `http://127.0.0.1:${MPORT}`;
  let mAlphaDir, mBetaDir, mProc, mConfigDir;

  async function mCallTool(vault, name, args) {
    const sid = await initSession(MPORT);
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name, arguments: { vault, ...args } },
    }, sid, MPORT);
    assert.equal(r.msgs.length, 1);
    return r.msgs[0].result;
  }

  before(async () => {
    mAlphaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-multivault-alpha-'));
    mBetaDir  = await fs.mkdtemp(path.join(os.tmpdir(), 'server-multivault-beta-'));
    await fs.mkdir(path.join(mAlphaDir, 'globally-denied'), { recursive: true });
    await fs.writeFile(path.join(mAlphaDir, 'globally-denied', 'secret.md'), '# Secret');
    await fs.writeFile(path.join(mAlphaDir, 'visible.md'), '# Visible');
    await fs.mkdir(path.join(mBetaDir, 'beta-only-denied'), { recursive: true });
    await fs.writeFile(path.join(mBetaDir, 'beta-only-denied', 'secret.md'), '# Beta secret');
    await fs.writeFile(path.join(mBetaDir, 'visible.md'), '# Visible');

    mConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-multivault-config-'));
    const mConfigPath = path.join(mConfigDir, 'obsidian-mcp.json');
    await fs.writeFile(mConfigPath, JSON.stringify({
      listenPort: MPORT,
      mcpBaseUrl: MBASE_URL,
      denyPaths: ['globally-denied'],
      denyBinaryPaths: ['global-locked'],
      vaults: {
        alpha: { path: mAlphaDir },
        beta:  { path: mBetaDir, denyPaths: ['beta-only-denied'], denyBinaryPaths: ['beta-locked'] },
      },
    }));

    mProc = spawn('node', [SERVER_ENTRY], {
      env: { ...process.env, CONFIG_PATH: mConfigPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise((resolve, reject) => {
      let out = '';
      const onData = chunk => { out += chunk.toString(); if (out.includes('listening')) resolve(); };
      mProc.stdout.on('data', onData);
      mProc.stderr.on('data', onData);
      mProc.on('exit', code => reject(new Error(`multi-vault server exited early with code ${code}\n${out}`)));
      setTimeout(() => reject(new Error(`multi-vault server startup timeout\n${out}`)), 15_000);
    });
  });

  after(async () => {
    mProc.kill();
    await fs.rm(mAlphaDir, { recursive: true, force: true });
    await fs.rm(mBetaDir, { recursive: true, force: true });
    await fs.rm(mConfigDir, { recursive: true, force: true });
  });

  it('list-vaults lists every configured vault', async () => {
    const sid = await initSession(MPORT);
    const r = await post({
      jsonrpc: '2.0', id: '2', method: 'tools/call',
      params: { name: 'list-vaults', arguments: {} },
    }, sid, MPORT);
    const text = r.msgs[0].result.content[0].text;
    assert.ok(text.includes('alpha'));
    assert.ok(text.includes('beta'));
  });

  it('serves each vault from its own configured path', async () => {
    const alphaResult = await mCallTool('alpha', 'read-note', { filename: 'visible.md' });
    assert.ok(!alphaResult.isError);
    assert.equal(alphaResult.content[0].text, '# Visible');

    const betaResult = await mCallTool('beta', 'read-note', { filename: 'visible.md' });
    assert.ok(!betaResult.isError);
    assert.equal(betaResult.content[0].text, '# Visible');
  });

  it('applies the global deny list to every vault', async () => {
    const alphaResult = await mCallTool('alpha', 'read-note', { folder: 'globally-denied', filename: 'secret.md' });
    assert.ok(alphaResult.isError);
    assert.ok(alphaResult.content[0].text.includes('Access denied'));

    // beta has no "globally-denied" folder, but list-notes scoped there should
    // still be denied rather than erroring for a missing folder — global deny
    // paths apply vault-wide regardless of whether the vault happens to have that folder.
    const betaScoped = await mCallTool('beta', 'list-notes', { path: 'globally-denied' });
    assert.ok(betaScoped.isError);
    assert.ok(betaScoped.content[0].text.includes('Access denied'));
  });

  it('applies a per-vault deny path only to that vault', async () => {
    const betaResult = await mCallTool('beta', 'read-note', { folder: 'beta-only-denied', filename: 'secret.md' });
    assert.ok(betaResult.isError);
    assert.ok(betaResult.content[0].text.includes('Access denied'));

    // alpha has no such restriction — an equivalent path there is not denied
    // (it simply doesn't exist, so the call fails with a not-found error instead).
    const alphaResult = await mCallTool('alpha', 'read-note', { folder: 'beta-only-denied', filename: 'secret.md' });
    assert.ok(alphaResult.isError);
    assert.ok(!alphaResult.content[0].text.includes('Access denied'));
  });

  it('merges global and per-vault denyBinaryPaths, applying the per-vault ones only to that vault', async () => {
    for (const dir of ['global-locked', 'beta-locked']) {
      await fs.mkdir(path.join(mAlphaDir, dir), { recursive: true });
      await fs.writeFile(path.join(mAlphaDir, dir, 'f.pdf'), 'x');
      await fs.mkdir(path.join(mBetaDir, dir), { recursive: true });
      await fs.writeFile(path.join(mBetaDir, dir, 'f.pdf'), 'x');
    }
    const read = async (vault, folder) => mCallTool(vault, 'read-file', { folder, filename: 'f.pdf' });

    // global entry protects both vaults
    assert.ok((await read('alpha', 'global-locked')).content[0].text.includes('Reading is restricted'));
    assert.ok((await read('beta', 'global-locked')).content[0].text.includes('Reading is restricted'));
    // per-vault entry protects beta only
    assert.ok((await read('beta', 'beta-locked')).content[0].text.includes('Reading is restricted'));
    const alphaOpen = await read('alpha', 'beta-locked');
    assert.ok(!alphaOpen.isError, JSON.stringify(alphaOpen));
  });

  it('returns isError for an unknown vault name', async () => {
    const result = await mCallTool('no-such-vault', 'read-note', { filename: 'visible.md' });
    assert.ok(result.isError);
    assert.ok(result.content[0].text.includes('Unknown vault'));
  });
});

// ── listenHost ──────────────────────────────────────────────────────────────

describe('listenHost configuration', () => {
  const HPORT = 19746;
  let hVaultDir;
  let hConfigDir;

  before(async () => {
    hVaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-host-vault-'));
    hConfigDir = await fs.mkdtemp(path.join(os.tmpdir(), 'server-host-config-'));
  });

  after(async () => {
    await fs.rm(hVaultDir, { recursive: true, force: true });
    await fs.rm(hConfigDir, { recursive: true, force: true });
  });

  /**
   * Starts a server with the given extra config and resolves once it has either
   * announced it is listening or exited.
   * @param {object} extra - Config fields merged over the required ones.
   * @returns {Promise<{ proc: import('node:child_process').ChildProcess, out: string, code: number|null }>}
   */
  async function startWith(extra) {
    const cfgPath = path.join(hConfigDir, `cfg-${Math.random().toString(36).slice(2)}.json`);
    await fs.writeFile(cfgPath, JSON.stringify({
      listenPort: HPORT,
      mcpBaseUrl: `http://127.0.0.1:${HPORT}`,
      vaults: { host: { path: hVaultDir } },
      ...extra,
    }));
    const proc = spawn('node', [SERVER_ENTRY], {
      env: { ...process.env, CONFIG_PATH: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => { proc.kill(); reject(new Error(`startup timeout\n${out}`)); }, 15_000);
      const onData = chunk => {
        out += chunk.toString();
        if (out.includes('listening')) { clearTimeout(timer); resolve({ proc, out, code: null }); }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      // 'close' (not 'exit') so stdout/stderr are fully drained before we inspect `out`.
      proc.on('close', code => { clearTimeout(timer); resolve({ proc, out, code }); });
    });
  }

  /**
   * Kills a server process and waits for it to exit so the port is free for the next test.
   * No-op if the process has already exited.
   * @param {import('node:child_process').ChildProcess} proc - The process to stop.
   * @returns {Promise<void>}
   */
  function stop(proc) {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => { proc.once('exit', resolve); proc.kill(); });
  }

  it('listens on 127.0.0.1 when listenHost is not set', async () => {
    const { proc, out } = await startWith({});
    try {
      assert.ok(out.includes(`listening on 127.0.0.1:${HPORT}`), out);
    } finally {
      await stop(proc);
    }
  });

  it('listens on the configured listenHost', async () => {
    const { proc, out } = await startWith({ listenHost: '0.0.0.0' });
    try {
      assert.ok(out.includes(`listening on 0.0.0.0:${HPORT}`), out);
    } finally {
      await stop(proc);
    }
  });

  for (const bad of [123, '', '   ', null, ['0.0.0.0']]) {
    it(`rejects listenHost ${JSON.stringify(bad)} with a clear error`, async () => {
      const { proc, out, code } = await startWith({ listenHost: bad });
      await stop(proc);
      assert.equal(code, 1, out);
      assert.ok(out.includes('"listenHost" must be a non-empty string'), out);
    });
  }

  describe('read-file settings', () => {
    for (const bad of [0, -1, 'abc']) {
      it(`rejects readMaxBytes ${JSON.stringify(bad)} with a clear error`, async () => {
        const { proc, out, code } = await startWith({ readMaxBytes: bad });
        await stop(proc);
        assert.equal(code, 1, out);
        assert.ok(out.includes('"readMaxBytes" must be a positive number'), out);
      });
    }

    for (const bad of ['**/*.pdf', [1], [['a']], {}]) {
      it(`rejects denyBinaryPaths ${JSON.stringify(bad)} with a clear error`, async () => {
        const { proc, out, code } = await startWith({ denyBinaryPaths: bad });
        await stop(proc);
        assert.equal(code, 1, out);
        assert.ok(out.includes('"denyBinaryPaths" must be an array of strings'), out);
      });
    }

    it('rejects a per-vault denyBinaryPaths that is not an array of strings', async () => {
      const { proc, out, code } = await startWith({ vaults: { host: { path: hVaultDir, denyBinaryPaths: 'x' } } });
      await stop(proc);
      assert.equal(code, 1, out);
      assert.ok(out.includes('"vaults.host.denyBinaryPaths" must be an array of strings'), out);
    });

    for (const bad of [0, -1, 'abc']) {
      it(`rejects readNoteMaxChars ${JSON.stringify(bad)} with a clear error`, async () => {
        const { proc, out, code } = await startWith({ readNoteMaxChars: bad });
        await stop(proc);
        assert.equal(code, 1, out);
        assert.ok(out.includes('"readNoteMaxChars" must be a positive number'), out);
      });
    }

    it('starts with valid readMaxBytes and denyBinaryPaths', async () => {
      const { proc, out } = await startWith({ readMaxBytes: 1024, denyBinaryPaths: ['**/*.pdf', 'scans'] });
      try {
        assert.ok(out.includes('listening'), out);
      } finally {
        await stop(proc);
      }
    });
  });
});

// ── line endings ──────────────────────────────────────────────────────────────

describe('notes with CRLF line endings', () => {
  const CRLF = '---\r\ntitle: T\r\ntags:\r\n  - a\r\n---\r\n# H\r\nbody #inline\r\n- [ ] task\r\n';
  const noBareLf = text => !/(?<!\r)\n/.test(text);
  const read = rel => fs.readFile(path.join(vaultDir, rel), 'utf8');
  const edit = (rel, operation, content) => {
    const i = rel.lastIndexOf('/');
    return editNote({ folder: rel.slice(0, i), filename: rel.slice(i + 1), operation, content });
  };

  it('edit-note append writes the new text in the note\'s ending', async () => {
    await writeVaultNote('crlf/append.md', '# H\r\nold\r\n');
    assert.ok(!(await edit('crlf/append.md', 'append', 'new1\nnew2\n')).isError);
    assert.equal(await read('crlf/append.md'), '# H\r\nold\r\nnew1\r\nnew2\r\n');
  });

  it('edit-note prepend writes the new text in the note\'s ending', async () => {
    await writeVaultNote('crlf/prepend.md', '# H\r\nold\r\n');
    assert.ok(!(await edit('crlf/prepend.md', 'prepend', 'new\n\n')).isError);
    assert.equal(await read('crlf/prepend.md'), 'new\r\n\r\n# H\r\nold\r\n');
  });

  it('edit-note append to an LF note turns CRLF text into LF', async () => {
    await writeVaultNote('crlf/lf-append.md', '# H\nold\n');
    await edit('crlf/lf-append.md', 'append', 'a\r\nb\r\n');
    assert.equal(await read('crlf/lf-append.md'), '# H\nold\na\nb\n');
  });

  it('edit-note append to a mixed note uses its first line break', async () => {
    await writeVaultNote('crlf/mixed-append.md', '# H\nold\r\n');
    await edit('crlf/mixed-append.md', 'append', 'a\nb');
    assert.equal(await read('crlf/mixed-append.md'), '# H\nold\r\na\nb');
  });

  it('edit-note append to an empty note writes the text as it was sent', async () => {
    await writeVaultNote('crlf/empty-append.md', '');
    await edit('crlf/empty-append.md', 'append', 'a\r\nb\n');
    assert.equal(await read('crlf/empty-append.md'), 'a\r\nb\n');
  });

  it('edit-note append to a note with no line break writes the text as it was sent', async () => {
    await writeVaultNote('crlf/one-line.md', 'x');
    await edit('crlf/one-line.md', 'append', '\r\na\r\nb');
    assert.equal(await read('crlf/one-line.md'), 'x\r\na\r\nb');
    await writeVaultNote('crlf/one-line-lf.md', 'x');
    await edit('crlf/one-line-lf.md', 'prepend', 'a\nb');
    assert.equal(await read('crlf/one-line-lf.md'), 'a\nbx');
  });

  it('edit-note replace writes the text as it was sent', async () => {
    await writeVaultNote('crlf/replace.md', '# H\r\nold\r\n');
    await edit('crlf/replace.md', 'replace', 'a\nb\n');
    assert.equal(await read('crlf/replace.md'), 'a\nb\n');
  });

  it('add-tags to the frontmatter keeps the note CRLF throughout', async () => {
    await writeVaultNote('crlf/add-fm.md', CRLF);
    assert.ok(!(await callTool('add-tags', { files: ['crlf/add-fm.md'], tags: ['b'], location: 'frontmatter' })).isError);
    const out = await read('crlf/add-fm.md');
    assert.ok(noBareLf(out), JSON.stringify(out));
    assert.ok(out.includes('  - b\r\n---\r\n# H\r\n'), JSON.stringify(out));
  });

  it('add-tags to the content writes the tag line in the note\'s ending', async () => {
    await writeVaultNote('crlf/add-content.md', CRLF);
    assert.ok(!(await callTool('add-tags', { files: ['crlf/add-content.md'], tags: ['fresh'], location: 'content' })).isError);
    const out = await read('crlf/add-content.md');
    assert.ok(noBareLf(out), JSON.stringify(out));
    assert.ok(out.endsWith('- [ ] task\r\n#fresh\r\n'), JSON.stringify(out));
  });

  it('add-tags to the content of an LF note adds no carriage return', async () => {
    await writeVaultNote('crlf/add-content-lf.md', 'text\n');
    await callTool('add-tags', { files: ['crlf/add-content-lf.md'], tags: ['fresh'], location: 'content' });
    assert.equal(await read('crlf/add-content-lf.md'), 'text\n#fresh\n');
  });

  it('remove-tags and rename-tag keep the note CRLF throughout', async () => {
    await writeVaultNote('crlf/remove.md', CRLF);
    await callTool('remove-tags', { files: ['crlf/remove.md'], tags: ['a'], location: 'both' });
    assert.ok(noBareLf(await read('crlf/remove.md')));
    await writeVaultNote('crlf/rename.md', CRLF);
    const r = await callTool('rename-tag', { oldTag: 'a', newTag: 'z' });
    assert.ok(!r.isError, JSON.stringify(r));
    const out = await read('crlf/rename.md');
    assert.ok(noBareLf(out) && out.includes('  - z\r\n'), JSON.stringify(out));
  });

  it('the frontmatter field operations of edit-note keep the note CRLF throughout and round-trip', async () => {
    await writeVaultNote('crlf/field.md', CRLF);
    assert.ok(!(await editNote({ folder: 'crlf', filename: 'field.md', operation: 'set-frontmatter-field', field: 'status', value: 'draft' })).isError);
    const set = await read('crlf/field.md');
    assert.ok(noBareLf(set) && set.includes('status: draft\r\n---\r\n'), JSON.stringify(set));
    assert.ok(!(await editNote({ folder: 'crlf', filename: 'field.md', operation: 'remove-frontmatter-field', field: 'status' })).isError);
    assert.equal(await read('crlf/field.md'), CRLF);
  });

  it('edit-note replace-section and toggle-checkbox keep the note CRLF', async () => {
    await writeVaultNote('crlf/section.md', CRLF);
    await editNote({ folder: 'crlf', filename: 'section.md', operation: 'replace-section', heading: 'H', content: 'one\ntwo' });
    assert.ok(noBareLf(await read('crlf/section.md')));
    await editNote({ folder: 'crlf', filename: 'section.md', operation: 'toggle-checkbox', taskText: 'task' });
    assert.ok(noBareLf(await read('crlf/section.md')));
  });

  it('search-vault returns a matching line without its carriage return', async () => {
    await writeVaultNote('crlf/search.md', '# H\r\nneedle-crlf-search here\r\n');
    const r = await callTool('search-vault', { query: 'needle-crlf-search', searchType: 'content' });
    const text = r.content[0].text;
    assert.ok(text.includes('crlf/search.md:2:'), text);
    assert.ok(!text.includes('\r'), JSON.stringify(text));
  });

  it('move-note rewrites links in CRLF notes and find-backlinks finds them, leaving every line break as it was', async () => {
    await writeVaultNote('crlf-move/target.md', '# Target\r\n');
    await writeVaultNote('crlf-move/linker.md', 'See [[target]] and\r\n[[crlf-move/target|alias]]\r\nend\r\n');
    const backlinks = await callTool('find-backlinks', { folder: 'crlf-move', filename: 'target.md' });
    assert.ok(backlinks.content[0].text.includes('crlf-move/linker.md'), backlinks.content[0].text);
    const moved = await callTool('move-note', { folder: 'crlf-move', filename: 'target.md', newFolder: 'crlf-moved', newFilename: 'renamed.md' });
    assert.ok(!moved.isError, JSON.stringify(moved));
    const out = await read('crlf-move/linker.md');
    assert.ok(noBareLf(out), JSON.stringify(out));
    assert.ok(out.includes('renamed'), JSON.stringify(out));
  });
});

// ── errors for wrong arguments ────────────────────────────────────────────────

describe('a call with the wrong arguments says what to do', () => {
  /** Calls a tool with exactly these arguments (callTool adds a vault). */
  async function callRaw(name, args) {
    const sid = await initSession();
    const r = await post({ jsonrpc: '2.0', id: '2', method: 'tools/call', params: { name, arguments: args } }, sid);
    return r.msgs[0].result;
  }
  async function listTools() {
    const sid = await initSession();
    return (await post({ jsonrpc: '2.0', id: '9', method: 'tools/list' }, sid)).msgs[0].result.tools;
  }

  it('names every missing argument and the ones the tool takes, for every tool that needs one', async () => {
    const tools = (await listTools()).filter(t => t.inputSchema.required?.length);
    assert.ok(tools.length > 10);
    for (const tool of tools) {
      const required = tool.inputSchema.required;
      const r = await callRaw(tool.name, {});
      assert.equal(r.isError, true, tool.name);
      const text = r.content[0].text;
      const lead = required.length === 1 ? `${required[0]} is required`
        : `${required.slice(0, -1).join(', ')} and ${required.at(-1)} are required`;
      assert.ok(text.startsWith(lead), `${tool.name}: ${text}`);
      for (const name of Object.keys(tool.inputSchema.properties)) {
        assert.ok(text.includes(required.includes(name) ? `${name}*` : name), `${tool.name} should list ${name}: ${text}`);
      }
    }
  });

  it('lists the vaults when the vault is missing', async () => {
    const r = await callRaw('read-note', { filename: 'x.md' });
    assert.equal(r.isError, true);
    assert.ok(r.content[0].text.startsWith('vault is required'), r.content[0].text);
    assert.ok(r.content[0].text.includes(`Available vaults: ${vaultName}`), r.content[0].text);
  });

  it('names an argument the tool does not take when a required one is missing', async () => {
    const r = await callRaw('read-note', { vault: vaultName, path: 'some/note.md' });
    assert.equal(r.isError, true);
    const text = r.content[0].text;
    assert.ok(text.startsWith('filename is required'), text);
    assert.ok(text.includes('Unrecognised arguments: path'), text);
    assert.ok(text.includes('folder'), 'it should list folder among the arguments');
  });

  it('search-vault does not need searchType, which defaults to content', async () => {
    await writeVaultNote('args/findme.md', 'needle-without-search-type');
    const r = await callTool('search-vault', { query: 'needle-without-search-type' });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.ok(r.content[0].text.includes('args/findme.md'), r.content[0].text);
  });

  it('treats null as missing, but an empty string as given', async () => {
    const nul = await callRaw('read-note', { vault: vaultName, filename: null });
    assert.ok(nul.content[0].text.startsWith('filename is required'), nul.content[0].text);
    assert.ok(nul.content[0].text.includes('read-note takes:'), 'the generic message, with the argument list');
    const empty = await callRaw('read-note', { vault: vaultName, filename: '' });
    assert.equal(empty.isError, true);
    assert.ok(!empty.content[0].text.includes('read-note takes:'), 'an empty string is the tool\'s own business');
  });

  it('does not fail a call just for an argument the tool does not take', async () => {
    await writeVaultNote('args/ok.md', '# Fine');
    const r = await callRaw('read-note', { vault: vaultName, folder: 'args', filename: 'ok.md', bogus: 1, _meta: { x: 1 } });
    assert.ok(!r.isError, JSON.stringify(r));
    assert.ok(r.content[0].text.includes('# Fine'));
  });

  it('lists the configured vaults when a vault is not known, for any tool', async () => {
    for (const [name, extra] of [['read-note', { filename: 'x.md' }], ['list-notes', {}], ['create-note', { filename: 'x.md' }], ['search-vault', { query: 'q' }]]) {
      const r = await callRaw(name, { vault: 'no-such-vault', ...extra });
      assert.equal(r.isError, true, name);
      assert.ok(r.content[0].text.startsWith('Unknown vault: no-such-vault'), `${name}: ${r.content[0].text}`);
      assert.ok(r.content[0].text.includes(`Available vaults: ${vaultName}`), `${name}: ${r.content[0].text}`);
    }
  });

  it('refuses a vault named like a property of every object', async () => {
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const r = await callRaw('read-note', { vault: name, filename: 'x.md' });
      assert.equal(r.isError, true, name);
      assert.ok(r.content[0].text.startsWith(`Unknown vault: ${name}`), `${name}: ${r.content[0].text}`);
    }
  });

  it('says what to send, and reveals nothing about a denied path, when an argument is missing', async () => {
    const r = await callRaw('read-note', { vault: vaultName, folder: DENY_DIR });
    assert.equal(r.isError, true);
    assert.ok(r.content[0].text.startsWith('filename is required'), r.content[0].text);
    assert.ok(!r.content[0].text.includes(DENY_DIR), r.content[0].text);
  });

  it('create-note on an existing note says to use edit-note', async () => {
    await writeVaultNote('args/exists.md', '# Here');
    const r = await callTool('create-note', { folder: 'args', filename: 'exists.md', content: 'new' });
    assert.equal(r.isError, true);
    const text = r.content[0].text;
    assert.ok(text.startsWith('Note already exists: args/exists.md'), text);
    assert.match(text, /edit-note \(append, prepend, replace, replace-section or delete-section\)/);
  });

  it('says in the create-note description what to use for an existing note', async () => {
    const tool = (await listTools()).find(t => t.name === 'create-note');
    assert.match(tool.description, /edit-note/);
  });
});
