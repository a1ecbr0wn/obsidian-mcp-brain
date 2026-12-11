#!/usr/bin/env node
/**
 * MCP server exposing one or more Obsidian vaults to remote MCP clients over HTTP.
 *   - Implements MCP Streamable HTTP transport (speaks the 2024-11-05, 2025-03-26 and 2025-06-18 specs; see lib/protocol.mjs)
 *   - Provides the OAuth 2.0 discovery endpoints Claude Code requires
 *   - Reads and writes vault files directly, with no child process dependency
 *
 * Usage: node obsidian-mcp-brain.mjs
 * Configuration is read from a JSON file — see loadConfig() below for its shape,
 * location, and validation. CONFIG_PATH is the only environment variable read.
 */

import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync, createReadStream, createWriteStream, constants as fsConstants } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import util from 'node:util';
import { normPath, moveDestination, isDenied as _isDenied, checkAccess as _checkAccess, compileBinaryPatterns, isBinaryReadDenied, checkBinaryMove, extensionPatternError } from './lib/access.mjs';
import { mimeTypeFor } from './lib/mime.mjs';
import { SETUP_INSTRUCTIONS, setupStatusText } from './lib/companions.mjs';
import { parseAuthConfig, KeyStore, verifyAccessToken, extractToken, toolAllowed, AuthError } from './lib/auth.mjs';
import {
  UploadSlots,
  normalizeAddress,
  compileTrustedProxies,
  callerAddress,
  addressesMatch,
  checkStagingDir,
  checkStagingDirOwner,
  defaultUploadTempDir,
  isValidUtf8File,
  hashFile,
  resolveDestination,
  sweepStaging,
  stagingFileName,
} from './lib/uploads.mjs';
import { parseTags as fmParseTags, addTags as fmAddTags, removeTags as fmRemoveTags, renameTag as fmRenameTag, setFrontmatterField, removeFrontmatterField, readFrontmatter } from './lib/frontmatter.mjs';
import { escRe } from './lib/utils.mjs';
import { replaceSection, deleteSection, toggleCheckbox, readSection, outlineSections, sectionTexts } from './lib/sections.mjs';
import { assertUnmodified, formatMtime, validateExpectedMtime, readHash } from './lib/preconditions.mjs';
import { fetchToBuffer } from './lib/fetch.mjs';
import { formatAudit, toolTarget, requestHost } from './lib/audit.mjs';
import { openLogFile } from './lib/logfile.mjs';
import { SessionTable } from './lib/sessions.mjs';
import { detectLineEnding, toLineEnding } from './lib/lineending.mjs';
import { trashDestination, copyToTrash, purgeVaults } from './lib/trash.mjs';
import { withTitles } from './lib/tool-titles.mjs';
import { negotiateProtocolVersion, protocolHeaderAcceptable } from './lib/protocol.mjs';
import {
  isNoteFile,
  listVaultFiles as libListVaultFiles,
  walkVault as libWalkVault,
  readNote as libReadNote,
  writeNote as libWriteNote,
  deleteNote as libDeleteNote,
  moveNote as libMoveNote,
  searchContent as libSearchContent,
  searchFilename as libSearchFilename,
  readBinaryFile as libReadBinaryFile,
  writeBinaryFile as libWriteBinaryFile,
  noteBytesError,
  deleteBinaryFile as libDeleteBinaryFile,
  moveBinaryFile as libMoveBinaryFile,
  findBacklinks as libFindBacklinks,
  resolveWikilink as libResolveWikilink,
} from './lib/vault.mjs';

const ts = () => new Date().toISOString();
// The log file (see the logFile setting), opened once the config is read. Every line goes to
// the console as well, so a service manager that collects it keeps working.
let logFile = null;
const emit = (write, args) => {
  const line = util.format(ts(), ...args);
  write(line);
  logFile?.write(line);
};
const log = (...a) => emit(console.log, a);
const logErr = (...a) => emit(console.error, a);
/** Writes an audit line: `AUDIT event=<event> key=value ...`. See lib/audit.mjs. */
const audit = (event, fields) => log(formatAudit(event, fields));

// ── Configuration (JSON file, not environment variables) ────────────────────
//
// CONFIG_PATH is the one setting still read from the environment, because
// something has to say where to find the file that contains everything else.
// Shape:
//   {
//     "listenPort": 3002,
//     "listenHost": "127.0.0.1",
//     "mcpBaseUrl": "https://host:4001",
//     "denyPaths": ["private"],
//     "graphifyQueryTimeoutMs": 60000,
//     "fetchMaxBytes": 10485760,
//     "fetchTimeoutMs": 30000,
//     "vaults": { "name": { "path": "/abs/path", "denyPaths": [] } }
//   }
// mcpBaseUrl and a non-empty vaults map (each with a path) are required;
// everything else has a default. Invalid or missing config exits the process,
// matching this file's existing synchronous-startup-validation style.

const CONFIG_PATH = process.env.CONFIG_PATH || path.join(os.homedir(), '.config', 'obsidian-mcp.json');

function normDenyPaths(list, configPath, fieldLabel) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some(p => typeof p !== 'string')) {
    logErr(`Config file at ${configPath}: "${fieldLabel}" must be an array of strings`);
    process.exit(1);
  }
  return list
    .map(p => p.trim().replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
}

/**
 * When any denyBinaryPaths are set, `.trash` is protected too. A non-permanent
 * delete-file moves a file there, and without this a protected file could be
 * deleted to the trash and then read, or moved out, from a path no pattern covers.
 * @param {string[]} patterns - A vault's merged denyBinaryPaths.
 * @returns {string[]} The same list plus `.trash`, or [] if nothing is protected.
 */
const withTrash = (patterns) => (patterns.length ? [...patterns, '.trash'] : patterns);

/**
 * Loads and validates the configuration file from the given path.
 * Config fields: listenPort (default 3002), listenHost (default "127.0.0.1"),
 * mcpBaseUrl (required), denyPaths (default []), denyBinaryPaths (default [], wildcard
 * patterns whose binary files read-file refuses to return), graphifyQueryTimeoutMs
 * (default 60000), fetchMaxBytes (default 10MB), fetchTimeoutMs (default 30000),
 * readMaxBytes (default 10MB), readNoteMaxChars (default 50000, the longest text read-note returns
 * before it asks for an outline or a heading instead), uploadMaxBytes (default 50MB), uploadTtlSeconds (default 300),
 * uploadStallSeconds (default 30, how long an upload may send nothing before it is cut off),
 * uploadTempDir (default: obsidian-mcp-uploads-<uid> under the OS temp dir for per-user isolation;
 * where uploads are staged, never inside a vault), trustedProxies (default [], addresses or CIDR
 * ranges of reverse proxies whose X-Forwarded-For is believed), auth (optional; when present the
 * server accepts only signed tokens from the configured issuer, for the configured users: see
 * lib/auth.mjs), and vaults (required). Each vault
 * may add its own denyPaths and denyBinaryPaths on top of the global lists. When any denyBinaryPaths
 * are configured, '.trash' is automatically added to protect against reads/moves of deleted files.
 * listenHost must be a non-empty string (e.g. "127.0.0.1", "0.0.0.0", or "::1").
 * Exits the process on validation failure.
 * @param {string} configPath - Path to the configuration JSON file.
 * @returns {object} Configuration object with validated and parsed fields.
 */
function loadConfig(configPath) {
  let raw;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (err) {
    logErr(`Could not read config file at ${configPath}: ${err.message}`);
    process.exit(1);
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    logErr(`Config file at ${configPath} is not valid JSON: ${err.message}`);
    process.exit(1);
  }

  if (!config.mcpBaseUrl) {
    logErr(`Config file at ${configPath} must set "mcpBaseUrl" to the public HTTPS base URL of this server (e.g. https://hostname:4001)`);
    process.exit(1);
  }

  const listenPort = parseInt(config.listenPort ?? 3002, 10);
  if (Number.isNaN(listenPort) || listenPort < 1 || listenPort > 65535) {
    logErr(`Config file at ${configPath}: "listenPort" must be a valid port number (1-65535)`);
    process.exit(1);
  }

  const listenHost = config.listenHost === undefined ? '127.0.0.1' : config.listenHost;
  if (typeof listenHost !== 'string' || !listenHost.trim()) {
    logErr(`Config file at ${configPath}: "listenHost" must be a non-empty string (e.g. "127.0.0.1" or "0.0.0.0")`);
    process.exit(1);
  }

  const graphifyQueryTimeoutMs = parseInt(config.graphifyQueryTimeoutMs ?? 60000, 10);
  if (Number.isNaN(graphifyQueryTimeoutMs) || graphifyQueryTimeoutMs < 1) {
    logErr(`Config file at ${configPath}: "graphifyQueryTimeoutMs" must be a positive number`);
    process.exit(1);
  }

  const fetchMaxBytes = parseInt(config.fetchMaxBytes ?? 10 * 1024 * 1024, 10);
  if (Number.isNaN(fetchMaxBytes) || fetchMaxBytes < 1) {
    logErr(`Config file at ${configPath}: "fetchMaxBytes" must be a positive number`);
    process.exit(1);
  }

  const fetchTimeoutMs = parseInt(config.fetchTimeoutMs ?? 30000, 10);
  if (Number.isNaN(fetchTimeoutMs) || fetchTimeoutMs < 1) {
    logErr(`Config file at ${configPath}: "fetchTimeoutMs" must be a positive number`);
    process.exit(1);
  }

  const readMaxBytes = parseInt(config.readMaxBytes ?? 10 * 1024 * 1024, 10);
  if (Number.isNaN(readMaxBytes) || readMaxBytes < 1) {
    logErr(`Config file at ${configPath}: "readMaxBytes" must be a positive number`);
    process.exit(1);
  }

  const readNoteMaxChars = parseInt(config.readNoteMaxChars ?? 50000, 10);
  if (Number.isNaN(readNoteMaxChars) || readNoteMaxChars < 1) {
    logErr(`Config file at ${configPath}: "readNoteMaxChars" must be a positive number`);
    process.exit(1);
  }

  const uploadMaxBytes = parseInt(config.uploadMaxBytes ?? 50 * 1024 * 1024, 10);
  if (Number.isNaN(uploadMaxBytes) || uploadMaxBytes < 1) {
    logErr(`Config file at ${configPath}: "uploadMaxBytes" must be a positive number`);
    process.exit(1);
  }

  const uploadTtlSeconds = parseInt(config.uploadTtlSeconds ?? 300, 10);
  if (Number.isNaN(uploadTtlSeconds) || uploadTtlSeconds < 1) {
    logErr(`Config file at ${configPath}: "uploadTtlSeconds" must be a positive number`);
    process.exit(1);
  }

  if (config.logFile !== undefined) {
    if (typeof config.logFile !== 'string' || !config.logFile.trim()) {
      logErr(`Config file at ${configPath}: "logFile" must be a non-empty string`);
      process.exit(1);
    }
    if (!path.isAbsolute(config.logFile)) {
      logErr(`Config file at ${configPath}: "logFile" must be an absolute path`);
      process.exit(1);
    }
  }

  const sessionTimeoutSeconds = config.sessionTimeoutSeconds ?? 1800;
  if (!Number.isInteger(sessionTimeoutSeconds) || sessionTimeoutSeconds < 60) {
    logErr(`Config file at ${configPath}: "sessionTimeoutSeconds" must be a whole number of at least 60`);
    process.exit(1);
  }

  // How long a file stays in .trash before the server deletes it: whole days, 0 to keep for ever.
  const parseRetention = (value, label) => {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < 0) {
      logErr(`Config file at ${configPath}: ${label} must be a whole number of days, 0 or more (0 keeps files in .trash for ever)`);
      process.exit(1);
    }
    return value;
  };
  const trashRetentionDays = parseRetention(config.trashRetentionDays, '"trashRetentionDays"') ?? 30;

  const uploadNetworkPrefix = config.uploadNetworkPrefix ?? 0;
  if (!Number.isInteger(uploadNetworkPrefix) || (uploadNetworkPrefix !== 0 && (uploadNetworkPrefix < 16 || uploadNetworkPrefix > 32))) {
    logErr(`Config file at ${configPath}: "uploadNetworkPrefix" must be 0 (no address check) or a whole number from 16 to 32`);
    process.exit(1);
  }

  const uploadStallSeconds = parseInt(config.uploadStallSeconds ?? 30, 10);
  if (Number.isNaN(uploadStallSeconds) || uploadStallSeconds < 1) {
    logErr(`Config file at ${configPath}: "uploadStallSeconds" must be a positive number`);
    process.exit(1);
  }

  const uploadTempDirIsDefault = config.uploadTempDir === undefined;
  const uploadTempDirRaw = config.uploadTempDir ?? defaultUploadTempDir();
  if (typeof uploadTempDirRaw !== 'string' || !uploadTempDirRaw.trim()) {
    logErr(`Config file at ${configPath}: "uploadTempDir" must be a non-empty string`);
    process.exit(1);
  }
  const uploadTempDir = uploadTempDirRaw.trim();

  if (config.trustedProxies !== undefined
      && (!Array.isArray(config.trustedProxies) || config.trustedProxies.some(p => typeof p !== 'string'))) {
    logErr(`Config file at ${configPath}: "trustedProxies" must be an array of strings`);
    process.exit(1);
  }
  let trustedProxies;
  try {
    trustedProxies = compileTrustedProxies(config.trustedProxies ?? []);
  } catch (err) {
    logErr(`Config file at ${configPath}: "trustedProxies": ${err.message}`);
    process.exit(1);
  }

  // A misspelling must not leave the server open without a word: a setting for
  // authentication under any other name is an error, and any other unknown key is reported.
  const knownKeys = new Set(['listenPort', 'listenHost', 'mcpBaseUrl', 'mcpPath', 'denyPaths', 'denyBinaryPaths',
    'graphifyQueryTimeoutMs', 'fetchMaxBytes', 'fetchTimeoutMs', 'readMaxBytes', 'readNoteMaxChars',
    'uploadMaxBytes', 'uploadTtlSeconds', 'uploadStallSeconds', 'uploadNetworkPrefix', 'logFile', 'sessionTimeoutSeconds', 'trashRetentionDays', 'uploadTempDir', 'trustedProxies', 'auth', 'vaults']);
  for (const key of Object.keys(config)) {
    if (knownKeys.has(key)) continue;
    if (/^(auth|oauth2?|authn|authentication|authorization|authorisation|tokens?|jwks|jwksuri|issuer|audience|users|readonlyusers|userclaim|tokenheader)$/i.test(key)) {
      logErr(`Config file at ${configPath}: "${key}" looks like an authentication setting, but only "auth" is read. Rename it, or the server would start with no authentication`);
      process.exit(1);
    }
    log(`WARNING: Config file at ${configPath}: "${key}" is not a known setting and is ignored`);
  }

  // The path of the MCP endpoint. Upload and OAuth paths keep their own fixed names, so a
  // value that starts with one of them would make two routes answer the same address.
  const mcpPath = config.mcpPath === undefined ? '/mcp' : config.mcpPath;
  // The value is compared with the raw request path, so a form that a client or proxy would
  // rewrite (an escape, a backslash, a "." or ".." segment) could never match.
  if (typeof mcpPath !== 'string' || !/^\/[^\s?#%\\]+$/.test(mcpPath) || mcpPath.endsWith('/')
      || mcpPath.includes('//') || mcpPath.split('/').some(seg => seg === '.' || seg === '..')) {
    logErr(`Config file at ${configPath}: "mcpPath" must start with "/", must not end with "/", and must have no spaces, empty segments, "." or ".." segments, or any of ? # % \\ (for example "/mcp")`);
    process.exit(1);
  }
  if (/^\/(up|\.well-known|authorize|token|register)(\/|$)/.test(mcpPath)) {
    logErr(`Config file at ${configPath}: "mcpPath" cannot be "${mcpPath}", because the server uses that path for something else`);
    process.exit(1);
  }

  // Resource server mode is on when "auth" is present. It is checked here, with mcpBaseUrl,
  // so an unsafe combination stops the server from starting.
  let auth = null;
  if (config.auth !== undefined) {
    try {
      auth = parseAuthConfig(config.auth, config.mcpBaseUrl, listenHost, mcpPath);
    } catch (err) {
      logErr(`Config file at ${configPath}: ${err.message}`);
      process.exit(1);
    }
  }

  const globalDenyPaths = normDenyPaths(config.denyPaths, configPath, 'denyPaths');
  const globalDenyBinaryPaths = normDenyPaths(config.denyBinaryPaths, configPath, 'denyBinaryPaths');

  const rawVaults = config.vaults;
  if (!rawVaults || typeof rawVaults !== 'object' || Array.isArray(rawVaults) || Object.keys(rawVaults).length === 0) {
    logErr(`Config file at ${configPath} must set "vaults" to a non-empty object of the form { "name": { "path": "/abs/path" } }`);
    process.exit(1);
  }

  const vaults = {};
  for (const [name, entry] of Object.entries(rawVaults)) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) {
      logErr(`Config file at ${configPath}: vault "${name}" must have a "path" string`);
      process.exit(1);
    }
    vaults[name] = {
      path: entry.path,
      trashRetentionDays: parseRetention(entry.trashRetentionDays, `vaults.${name}.trashRetentionDays`) ?? trashRetentionDays,
      denyPaths: [...globalDenyPaths, ...normDenyPaths(entry.denyPaths, configPath, `vaults.${name}.denyPaths`)],
      denyBinaryPaths: compileBinaryPatterns(withTrash([
        ...globalDenyBinaryPaths,
        ...normDenyPaths(entry.denyBinaryPaths, configPath, `vaults.${name}.denyBinaryPaths`),
      ])),
    };
  }

  const stagingProblem = checkStagingDir(uploadTempDir, Object.values(vaults).map(v => v.path));
  if (stagingProblem) {
    logErr(`Config file at ${configPath}: "uploadTempDir" ${stagingProblem}`);
    process.exit(1);
  }

  return {
    listenPort,
    listenHost: listenHost.trim(),
    baseUrl: config.mcpBaseUrl,
    mcpPath,
    graphifyQueryTimeoutMs,
    fetchMaxBytes,
    fetchTimeoutMs,
    readMaxBytes,
    readNoteMaxChars,
    uploadMaxBytes,
    uploadTtlSeconds,
    uploadStallSeconds,
    uploadNetworkPrefix,
    logFile: config.logFile,
    sessionTimeoutSeconds,
    uploadTempDir: path.resolve(uploadTempDir),
    uploadTempDirIsDefault,
    trustedProxies,
    auth,
    vaults,
  };
}

const {
  listenPort: LISTEN_PORT,
  listenHost: LISTEN_HOST,
  baseUrl: BASE_URL,
  mcpPath: MCP_PATH,
  graphifyQueryTimeoutMs: GRAPHIFY_QUERY_TIMEOUT_MS,
  fetchMaxBytes: FETCH_MAX_BYTES,
  fetchTimeoutMs: FETCH_TIMEOUT_MS,
  readMaxBytes: READ_MAX_BYTES,
  readNoteMaxChars: READ_NOTE_MAX_CHARS,
  uploadMaxBytes: UPLOAD_MAX_BYTES,
  uploadTtlSeconds: UPLOAD_TTL_SECONDS,
  uploadStallSeconds: UPLOAD_STALL_SECONDS,
  uploadNetworkPrefix: UPLOAD_NETWORK_PREFIX,
  logFile: LOG_FILE,
  sessionTimeoutSeconds: SESSION_TIMEOUT_SECONDS,
  uploadTempDir: CONFIGURED_UPLOAD_TEMP_DIR,
  uploadTempDirIsDefault: UPLOAD_TEMP_DIR_IS_DEFAULT,
  trustedProxies: TRUSTED_PROXIES,
  auth: AUTH,
  vaults: VAULTS,
} = loadConfig(CONFIG_PATH);

if (LOG_FILE) {
  try {
    logFile = openLogFile(LOG_FILE);
  } catch (err) {
    logErr(`Cannot open "logFile" ${LOG_FILE}: ${err.message}`);
    process.exit(1);
  }
  if (logFile.tightened) log(`restricted the permissions of ${LOG_FILE} to its owner`);
  // logrotate moves the file and sends SIGHUP; the server then starts a new one.
  process.on('SIGHUP', () => {
    try {
      logFile.reopen();
      log(`log file reopened: ${LOG_FILE}`);
    } catch (err) {
      logErr(`Cannot reopen "logFile" ${LOG_FILE}, so it keeps writing to the old file: ${err.message}`);
    }
  });
}
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    audit('stop', { signal });
    logFile?.close();
    process.exit(0);
  });
}

// Where uploads are staged. Starts as the configured path; prepareStagingDir() replaces it with
// the folder's real path once that has been checked, so a symbolic link re-pointed afterwards
// cannot move staging somewhere that was never checked.
let UPLOAD_TEMP_DIR = CONFIGURED_UPLOAD_TEMP_DIR;
// Set when the default staging folder cannot be created (a read-only container has no writable
// temporary directory). Uploads are optional, so the server still starts and only upload-file
// refuses, with this as the reason. A folder the owner configured is never excused like this.
let UPLOADS_UNAVAILABLE = null;

// ── Path access control ────────────────────────────────────────────────────

// Resolves args.vault's effective (global + per-vault) deny list before calling
// the shared, vault-agnostic checkAccess/isDenied functions. An unrecognised
// vault name falls back to an empty deny list here — the request fails
// downstream anyway ("Unknown vault"), so there's nothing extra to protect.
const checkAccess = (toolName, args) => _checkAccess(VAULTS[args.vault]?.denyPaths ?? [], toolName, args);

/**
 * Checks a tool call's arguments against the tool's schema before the tool runs, so that a
 * wrong call gets a message that says what to send. An argument in `required` that is missing
 * (undefined or null; an empty string is the tool's own business) is named together with the
 * arguments the tool takes, and any argument the tool does not take is named too, because it
 * usually explains the miss (`path` sent for `folder` and `filename`). An unrecognised argument
 * on a call that is otherwise complete is not an error: clients may add fields. A vault the
 * server does not have is reported with the names it does have. For edit-note, a missing
 * expectedMtime or expectedHash also says to read the note first.
 * @param {unknown} name - The tool's name.
 * @param {unknown} rawArgs - The call's `arguments`.
 * @returns {string|null} The message, or null when the call is fit to run (or the tool is unknown,
 *   which the dispatch reports itself).
 */
function checkArguments(name, rawArgs) {
  const schema = TOOLS.find(t => t.name === name)?.inputSchema;
  if (!schema) return null;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const required = schema.required ?? [];
  const vaults = Object.keys(VAULTS).sort().join(', ');
  const missing = required.filter(k => args[k] === undefined || args[k] === null);
  if (missing.length === 0) {
    if (required.includes('vault') && !Object.hasOwn(VAULTS, args.vault)) {
      return `Unknown vault: ${String(args.vault).slice(0, 100)}. Available vaults: ${vaults}.`;
    }
    return null;
  }
  const properties = Object.keys(schema.properties ?? {});
  const named = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}`;
  let text = `${named} ${missing.length === 1 ? 'is' : 'are'} required. ${name} takes: `
    + `${properties.map(p => (required.includes(p) ? `${p}*` : p)).join(', ')} (* required).`;
  const unrecognised = Object.keys(args).filter(k => !properties.includes(k));
  if (unrecognised.length) text += ` Unrecognised arguments: ${unrecognised.slice(0, 5).map(k => k.slice(0, 50)).join(', ')}.`;
  if (missing.includes('vault')) text += ` Available vaults: ${vaults}.`;
  if (name === 'edit-note' && missing.some(k => k.startsWith('expected'))) {
    text += ' Read the note with read-note and send its Last-Modified as expectedMtime and its Read-Hash as expectedHash.';
  }
  return text;
}

/**
 * Throws unless an edit-note call's expectedHash is the read hash of text that entitles it to
 * make the change: the whole note for any operation; also the section named, for the two section
 * operations; also any section, for the operations that remove nothing.
 * @param {string} content - The note as it is now.
 * @param {string} op - The edit-note operation.
 * @param {{expectedHash: unknown, heading?: string, occurrence?: number}} args
 * @throws {Error} If the hash matches none of the permitted texts, or, for the section operations,
 *   the heading is not found or is ambiguous.
 */
function assertWasRead(content, op, { expectedHash, heading, occurrence }) {
  if (expectedHash === readHash(content)) return;
  let texts = [];
  let wanted = 'the whole note';
  if (op === 'replace-section' || op === 'delete-section') {
    texts = [readSection(content, heading, occurrence)];
    wanted = 'that section (heading) or the whole note';
  } else if (op !== 'replace') {
    texts = sectionTexts(content);
    wanted = 'the whole note or any one section';
  }
  if (texts.some(text => expectedHash === readHash(text))) return;
  throw new Error(`Precondition failed: expectedHash does not match. ${op} needs the Read-Hash that read-note returns for ${wanted}. Read it and retry.`);
}

const toolOk  = (res, sid, id, text) => sendSse(res, 200, sid, [{ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }]);
const toolErr = (res, sid, id, text) => sendSse(res, 200, sid, [{ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } }]);
// A frontmatter field name must be a simple key with no YAML/regex-structural
// characters — otherwise a caller-supplied field could splice extra lines
// (including a spurious `---`) into the raw frontmatter block on write.
const FIELD_NAME_RE = /^[A-Za-z0-9_-]+$/;

// Static initialize response — every tool is native, so there's no child
// capabilities negotiation to wait on.
// The version comes from package.json (copied beside this file by npm and by the Dockerfile),
// so it is the release version; `instructions` points the agent at the companion skills.
const SERVER_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
// The protocolVersion is chosen per client (negotiateProtocolVersion), so it is not part of this.
const SERVER_CAPS = {
  capabilities: { tools: {} },
  serverInfo: { name: 'obsidian-mcp-brain', version: SERVER_VERSION },
  instructions: SETUP_INSTRUCTIONS,
};

// ── Native tools ────────────────────────────────────────────────────


/** What read-note can be asked to read (its `operation` argument). Without it, read is the default, unless the older outline or heading argument chooses. */
const READ_NOTE_OPERATIONS = ['read', 'outline', 'section', 'frontmatter'];

const TOOL_DEFINITIONS = [
  {
    name: 'list-notes',
    description: 'List the notes (.md files) in the vault, or scoped to a folder. To list other files, such as scripts, PDFs or images, use list-files. Returns sorted vault-relative paths, each with a tab-separated ISO 8601 last-modified timestamp.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Vault name' },
        path:  { type: 'string', description: 'Optional vault-relative folder to scope the listing' },
      },
      required: ['vault'],
    },
  },
  {
    name: 'list-files',
    description: 'List every file in the vault, or scoped to a folder, whatever its type: scripts, PDFs, images and other attachments as well as notes. This is the tool to find a file for read-file, replace-file, move-file or delete-file, or to check what is there before create-file, fetch-file or upload-file. Returns sorted vault-relative paths, each with a tab-separated ISO 8601 last-modified timestamp and the size in bytes. list-notes lists the notes only.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Vault name' },
        path:  { type: 'string', description: 'Optional vault-relative folder to scope the listing' },
        extension: { type: 'string', description: 'Optional file extension to list, without a dot, ignoring case. Default: * (every file). Wildcards: * matches any run of characters and ? one character, so pdf lists PDFs, p* lists pdf and png, and sh lists shell scripts.' },
      },
      required: ['vault'],
    },
  },
  {
    name: 'list-tags',
    description: 'List all unique tags (from YAML frontmatter) used across vault notes, one per line as tag<TAB>count, sorted by tag, where count is the number of notes carrying it. Optionally scope to a subdirectory.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Vault name' },
        path:  { type: 'string', description: 'Optional vault-relative path to scope the search' },
      },
      required: ['vault'],
    },
  },
  {
    name: 'search-tags',
    description: 'Find notes that have ALL of the specified tags (YAML frontmatter). Returns vault-relative paths.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Vault name' },
        tags:  { type: 'array', items: { type: 'string' }, description: 'Tags that notes must all have' },
        path:  { type: 'string', description: 'Optional vault-relative path to scope the search' },
      },
      required: ['vault', 'tags'],
    },
  },
  {
    name: 'new-notes',
    description: 'List notes created in the last 7 days, or since a provided ISO 8601 timestamp. Returns vault-relative paths.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Vault name' },
        since: { type: 'string', description: 'ISO 8601 timestamp; defaults to 7 days ago' },
        path:  { type: 'string', description: 'Optional vault-relative path to scope the search' },
      },
      required: ['vault'],
    },
  },
  {
    name: 'changed-notes',
    description: 'List notes modified in the last 7 days, or since a provided ISO 8601 timestamp. Returns vault-relative paths.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Vault name' },
        since: { type: 'string', description: 'ISO 8601 timestamp; defaults to 7 days ago' },
        path:  { type: 'string', description: 'Optional vault-relative path to scope the search' },
      },
      required: ['vault'],
    },
  },
  {
    name: 'list-vaults',
    description: 'List all configured Obsidian vaults.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get-setup-status',
    description: 'List the companion skills and agents that make this server\'s tools work better, the server version, and how to install them on each Claude surface (Claude Code, Cowork, Claude Desktop chat, claude.ai). Call it once before the first use of read-file or upload-file, unless those skills are already in your skill list. It does not know what you have installed: compare the list with your own skills, and a skill\'s metadata.version with the server version. Takes no parameters and touches no vault.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read-note',
    description: 'Read a note. operation chooses what: read (the default) returns the whole note as raw markdown; outline lists its headings, with line ranges and sizes; section returns one section, selected by heading (and occurrence, if the heading repeats); frontmatter returns only the frontmatter block, for checking many notes without their bodies. Every read but outline is followed by a second content item with the note\'s ISO 8601 last-modified timestamp (Last-Modified) and a third with a hash (Read-Hash), which edit-note requires as expectedMtime and expectedHash. The hash of a read or frontmatter read is the whole note\'s; a section read gives the hash of that section; outline gives no hash. A long note is refused rather than cut short: call again with operation outline to list its headings, then with operation section and heading to read one section. A section is the heading line and everything under it up to the next heading of the same or higher level, sub-sections included, the extent edit-note\'s section operations work on, without the blank lines that follow it. outline: true and a heading without operation still work, as older forms of outline and section.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:      { type: 'string', description: 'Vault name' },
        filename:   { type: 'string', description: 'Filename including .md extension' },
        folder:     { type: 'string', description: 'Optional vault-relative folder' },
        operation:  { type: 'string', enum: READ_NOTE_OPERATIONS, description: 'What to read: read (the whole note, the default), outline (its headings), section (one section; needs heading) or frontmatter (only the frontmatter block). outline, section and frontmatter work on markdown notes only.' },
        outline:    { type: 'boolean', description: 'Older form of operation outline: if true, return the note\'s list of headings instead of its content. Cannot be combined with heading or operation.' },
        heading:    { type: 'string', description: 'Exact heading text of the section to return, as edit-note\'s heading parameter selects it. Needs operation section, or no operation at all.' },
        occurrence: { type: 'integer', description: 'Disambiguates when heading matches more than once (1-based), as in edit-note. Needs heading.' },
      },
      required: ['vault', 'filename'],
    },
  },
  {
    name: 'create-note',
    description: 'Create a new note. Fails if the note already exists; to change an existing note use edit-note (append, prepend, replace, replace-section or delete-section).',
    inputSchema: {
      type: 'object',
      properties: {
        vault:    { type: 'string', description: 'Vault name' },
        filename: { type: 'string', description: 'Filename including .md extension' },
        folder:   { type: 'string', description: 'Optional vault-relative folder' },
        content:  { type: 'string', description: 'Markdown content' },
      },
      required: ['vault', 'filename'],
    },
  },
  {
    name: 'edit-note',
    description: 'Edit an existing note: append or prepend content, replace the whole note, replace or delete one section, or toggle a checkbox. Read the note with read-note first: every operation requires the Last-Modified and Read-Hash it returns. The version before each edit is kept in the vault\'s .trash and named in the result. A section is a heading line and everything under it up to the next heading of the same or higher level, so its sub-sections are part of it. replace-section keeps the heading line and replaces everything beneath it, sub-sections included, with content; it cannot change the heading itself, so to rename a heading use replace. delete-section removes the heading line and everything beneath it, sub-sections included. A line of only # characters is not a heading, so a section runs through it and both operations remove it with the rest. append, prepend and replace-section write content in the note\'s own line ending (CRLF or LF). Use read-note with outline: true to see a note\'s headings.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Filename including .md extension' },
        folder:        { type: 'string', description: 'Optional vault-relative folder' },
        operation:     { type: 'string', enum: ['append', 'prepend', 'replace', 'replace-section', 'delete-section', 'toggle-checkbox'], description: 'Edit operation. replace-section: replace everything under the heading (sub-sections included), keeping the heading line. delete-section: remove the heading line and everything under it.' },
        content:       { type: 'string', description: 'Content to apply (append/prepend/replace/replace-section). For replace-section this is the new body only: content that starts with the heading line is refused.' },
        heading:       { type: 'string', description: 'Exact heading text to match, without the leading # characters (replace-section/delete-section only)' },
        taskText:      { type: 'string', description: 'Exact checkbox text after the [ ]/[x] marker (toggle-checkbox only)' },
        checked:       { type: 'boolean', description: 'Explicit checkbox state (toggle-checkbox only); omit to flip the current state' },
        occurrence:    { type: 'integer', description: 'Disambiguates when heading/taskText matches more than once (1-based)' },
        expectedMtime: { type: 'string', description: 'The Last-Modified value from read-note; the edit is refused if the note has changed since' },
        expectedHash:  { type: 'string', description: 'The Read-Hash value from read-note. replace needs the hash of a whole-note read. replace-section and delete-section take the hash of a read of that heading, or of the whole note. append, prepend and toggle-checkbox take the hash of the whole note or of any one section.' },
      },
      required: ['vault', 'filename', 'operation', 'expectedMtime', 'expectedHash'],
    },
  },
  {
    name: 'delete-note',
    description: 'Delete a note, moving it to .trash by default.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Filename including .md extension' },
        folder:        { type: 'string', description: 'Optional vault-relative folder' },
        permanent:     { type: 'boolean', description: 'If true, permanently delete instead of trashing' },
        expectedMtime: { type: 'string', description: 'Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the delete is refused if the note has changed since' },
      },
      required: ['vault', 'filename'],
    },
  },
  {
    name: 'move-note',
    description: 'Move or rename a note, rewriting all vault-wide wikilinks to the old path.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Source filename including .md extension' },
        folder:        { type: 'string', description: 'Optional source vault-relative folder' },
        newFilename:   { type: 'string', description: 'Destination filename including .md extension' },
        newFolder:     { type: 'string', description: 'Optional destination vault-relative folder. Omit it to keep the file in its current folder (a rename); pass an empty string to move it to the vault root' },
        expectedMtime: { type: 'string', description: 'Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the move is refused if the source note has changed since' },
      },
      required: ['vault', 'filename', 'newFilename'],
    },
  },
  {
    name: 'create-file',
    description: 'Create a new file of any type (an image, a PDF, a .md note) from base64-encoded content. A .md note must be valid UTF-8; to write text you have composed, create-note is simpler. Fails if the file already exists; list-files shows what is there. The whole file travels as base64 text in the call, so use it for small files only: for a large file use upload-file (get-setup-status says how to set it up).',
    inputSchema: {
      type: 'object',
      properties: {
        vault:    { type: 'string', description: 'Vault name' },
        filename: { type: 'string', description: 'Filename including extension' },
        folder:   { type: 'string', description: 'Optional vault-relative folder' },
        content:  { type: 'string', description: 'Base64-encoded file content' },
      },
      required: ['vault', 'filename', 'content'],
    },
  },
  {
    name: 'fetch-file',
    description: 'Create a new file of any type by downloading a URL server-side, so the client only needs to send a URL rather than the full file content. A .md note must be valid UTF-8. Fails if the file already exists; list-files shows what is there. The URL must be http(s) and resolve to a public address.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:     { type: 'string', description: 'Vault name' },
        filename:  { type: 'string', description: 'Filename including extension' },
        folder:    { type: 'string', description: 'Optional vault-relative folder' },
        url:       { type: 'string', description: 'http(s) URL to download' },
        maxBytes:  { type: 'integer', description: 'Optional override for the maximum response size in bytes (default from server config)' },
        timeoutMs: { type: 'integer', description: 'Optional override for the request timeout in milliseconds (default from server config)' },
      },
      required: ['vault', 'filename', 'url'],
    },
  },
  {
    name: 'upload-file',
    description: 'Reserve a one-time URL for uploading a file (a PDF, an image) to the vault without sending its contents through the model. '
      + 'Give the destination, the file\'s size in bytes and its SHA-256, both computed with a tool such as `wc -c` and `sha256sum`, never by hand. '
      + 'The result is a URL and a ready-to-run command: `curl --fail-with-body -sS -T <file> <url>`. '
      + 'The URL works for ONE request only, for a few minutes, and only from the machine that called this tool; if the upload fails for any reason, call this tool again for a new URL. '
      + 'The server checks the received file against the declared size and hash and puts it in the vault only if both match, otherwise it discards it. '
      + 'A note (.md) can be uploaded too, if it is valid UTF-8: use this for a large or generated note that is already on disk, and create-note for text you have written yourself. '
      + 'Fails if the destination already exists; list-files shows what is there. '
      + 'If the upload-file skill is installed, use its upload-file.sh script, which does the hashing and the curl call for you; get-setup-status says how to install it. '
      + 'This needs a shell and curl. If the client refuses to run the command, the user can allow it for Claude Code with a permission rule, Bash(sh <path of the skill\'s upload-file.sh> *), in permissions.allow of ~/.claude/settings.json, written the way the command appears when it is refused. For a small file, create-file needs no curl.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:    { type: 'string', description: 'Vault name' },
        filename: { type: 'string', description: 'Filename including extension' },
        folder:   { type: 'string', description: 'Optional vault-relative folder' },
        size:     { type: 'integer', description: 'Size of the file in bytes (for example from `wc -c`)' },
        sha256:   { type: 'string', description: 'SHA-256 of the file as 64 hexadecimal characters (for example from `sha256sum`)' },
      },
      required: ['vault', 'filename', 'size', 'sha256'],
    },
  },
  {
    name: 'replace-file',
    description: 'Replace a file that is already in the vault (a PDF, an image) with a new version from the local disk, without sending its contents through the model. '
      + 'It works like upload-file: give the new file\'s size and SHA-256 (from `wc -c` and `sha256sum`, never by hand) and you get a one-time URL and a `curl` command. '
      + 'It also needs to know which version is being replaced: expectedSha256 and expectedMtime of the file in the vault, both from a prior read-file call (its sha256 and Last-Modified lines). '
      + 'The reservation is refused if the vault file does not match them, and the check is made again when the file arrives, so a file that someone changed in between is never overwritten; read it again and retry. '
      + 'The server checks the received file against the declared size and hash and, only if all of that matches, puts it in place and moves the old version to .trash, from where it can be restored. '
      + 'The file must already exist (list-files finds it; to add a new one use upload-file); a file under denyBinaryPaths cannot be replaced; a new file identical to the current one is refused. '
      + 'The URL works for ONE request only, for a few minutes; if the upload fails for any reason, call this tool again for a new URL. '
      + 'If the replace-file skill is installed, use its replace-file.sh script, which does the hashing and the curl call for you; get-setup-status says how to install it. '
      + 'This needs a shell and curl.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:          { type: 'string', description: 'Vault name' },
        filename:       { type: 'string', description: 'Filename of the file to replace, including extension' },
        folder:         { type: 'string', description: 'Optional vault-relative folder' },
        size:           { type: 'integer', description: 'Size of the NEW file in bytes (for example from `wc -c`)' },
        sha256:         { type: 'string', description: 'SHA-256 of the NEW file as 64 hexadecimal characters (for example from `sha256sum`)' },
        expectedSha256: { type: 'string', description: 'SHA-256 of the file in the vault that is being replaced, from read-file' },
        expectedMtime:  { type: 'string', description: 'ISO 8601 mtime of the file in the vault that is being replaced, from the Last-Modified line of read-file, or from list-notes or list-files' },
      },
      required: ['vault', 'filename', 'size', 'sha256', 'expectedSha256', 'expectedMtime'],
    },
  },
  {
    name: 'read-file',
    description: 'Read a file of any type (e.g. a PDF) from the vault and return it to the client as an embedded base64 resource. A .md note is returned too, as its raw bytes, but read-note is better for a note: it returns text and can read one section. To find a file, call list-files (give extension, for example pdf, to narrow the list). Claude Desktop chat shows only images from this result and silently drops a PDF or other non-image file (claude.ai chat is reported to do the same); Claude Code reads any file, so if only the text line comes back for a non-image file, tell the user to use a code mode chat instead of retrying. The result also gives the file\'s sha256 and Last-Modified, which replace-file takes as expectedSha256 and expectedMtime (a file over the limit is refused, but the refusal gives both). Fails if the file is larger than the configured limit or its path is read-protected. A large file (several MB) that has not been read recently can make the client report a timeout such as "The operation timed out" on the first call even though the server is still working and the next call is fast: if that happens, call the tool again, up to twice, and only then tell the user it failed. The read-file skill checks which surface you are on before reading; if it is not in your skill list, call get-setup-status.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:    { type: 'string', description: 'Vault name' },
        filename: { type: 'string', description: 'Filename including extension' },
        folder:   { type: 'string', description: 'Optional vault-relative folder' },
      },
      required: ['vault', 'filename'],
    },
  },
  {
    name: 'move-file',
    description: 'Move or rename a file of any type. For a .md note it rewrites the wikilinks that point at it, as move-note does; for any other file it rewrites the embeds that point at it. A note cannot be renamed to another file type or the reverse: use move-note for that. list-files finds the file to move.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Source filename including extension' },
        folder:        { type: 'string', description: 'Optional source vault-relative folder' },
        newFilename:   { type: 'string', description: 'Destination filename including extension' },
        newFolder:     { type: 'string', description: 'Optional destination vault-relative folder. Omit it to keep the file in its current folder (a rename); pass an empty string to move it to the vault root' },
        expectedMtime: { type: 'string', description: 'Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the move is refused if the source file has changed since' },
      },
      required: ['vault', 'filename', 'newFilename'],
    },
  },
  {
    name: 'delete-file',
    description: 'Delete a file of any type (a .md note too, as delete-note does), moving it to .trash by default.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Filename including extension' },
        folder:        { type: 'string', description: 'Optional vault-relative folder' },
        permanent:     { type: 'boolean', description: 'If true, permanently delete instead of trashing' },
        expectedMtime: { type: 'string', description: 'Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the delete is refused if the file has changed since' },
      },
      required: ['vault', 'filename'],
    },
  },
  {
    name: 'find-backlinks',
    description: 'Find all notes that link to or embed a given note or file. Returns sorted vault-relative paths.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:    { type: 'string', description: 'Vault name' },
        filename: { type: 'string', description: 'Target filename including extension' },
        folder:   { type: 'string', description: 'Optional vault-relative folder of the target' },
      },
      required: ['vault', 'filename'],
    },
  },
  {
    name: 'resolve-wikilink',
    description: 'Resolve a wikilink target string (e.g. the "folder/note" portion of [[folder/note#heading|alias]]) to the vault-relative file(s) it points to. Zero results means it doesn\'t resolve; more than one means it\'s ambiguous.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:  { type: 'string', description: 'Vault name' },
        target: { type: 'string', description: 'Raw wikilink target string, without [[ ]], heading, or alias' },
      },
      required: ['vault', 'target'],
    },
  },
  {
    name: 'create-folder',
    description: 'Create a new folder (and any missing parents) in the vault.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:  { type: 'string', description: 'Vault name' },
        folder: { type: 'string', description: 'Vault-relative path for the new folder' },
      },
      required: ['vault', 'folder'],
    },
  },
  {
    name: 'search-vault',
    description: 'Search vault notes by content, filename, or both (case-insensitive). Content results include line numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:      { type: 'string', description: 'Vault name' },
        query:      { type: 'string', description: 'Search query' },
        searchType: { type: 'string', enum: ['content', 'filename', 'both'], description: 'What to search (default content)' },
        path:       { type: 'string', description: 'Optional vault-relative path to scope the search' },
      },
      required: ['vault', 'query'],
    },
  },
  {
    name: 'add-tags',
    description: 'Add tags to notes in frontmatter and/or inline body content.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        files:         { type: 'array', items: { type: 'string' }, description: 'Vault-relative note paths' },
        tags:          { type: 'array', items: { type: 'string' }, description: 'Tags to add' },
        location:      { type: 'string', enum: ['frontmatter', 'content', 'both'], description: 'Where to add tags (default: frontmatter)' },
        expectedMtime: { type: 'object', description: 'Optional map of vault-relative path to ISO 8601 mtime; checked for every listed file before any file is written (all-or-nothing)' },
      },
      required: ['vault', 'files', 'tags'],
    },
  },
  {
    name: 'remove-tags',
    description: 'Remove tags from notes in frontmatter and/or inline body content.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        files:         { type: 'array', items: { type: 'string' }, description: 'Vault-relative note paths' },
        tags:          { type: 'array', items: { type: 'string' }, description: 'Tags to remove' },
        location:      { type: 'string', enum: ['frontmatter', 'content', 'both'], description: 'Where to remove tags (default: frontmatter)' },
        expectedMtime: { type: 'object', description: 'Optional map of vault-relative path to ISO 8601 mtime; checked for every listed file before any file is written (all-or-nothing)' },
      },
      required: ['vault', 'files', 'tags'],
    },
  },
  {
    name: 'rename-tag',
    description: 'Rename a tag throughout the entire vault (frontmatter and inline content).',
    inputSchema: {
      type: 'object',
      properties: {
        vault:  { type: 'string', description: 'Vault name' },
        oldTag: { type: 'string', description: 'Tag to rename' },
        newTag: { type: 'string', description: 'New tag name' },
      },
      required: ['vault', 'oldTag', 'newTag'],
    },
  },
  {
    name: 'set-frontmatter-field',
    description: 'Set a single frontmatter field (not tags) to a scalar value, creating the frontmatter block or the field if missing.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Filename including .md extension' },
        folder:        { type: 'string', description: 'Optional vault-relative folder' },
        field:         { type: 'string', description: 'Frontmatter key (any field except tags)' },
        value:         { description: 'Scalar value to set (string, number, or boolean)' },
        expectedMtime: { type: 'string', description: 'Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the write is refused if the note has changed since' },
      },
      required: ['vault', 'filename', 'field', 'value'],
    },
  },
  {
    name: 'remove-frontmatter-field',
    description: 'Remove a single frontmatter field (not tags) entirely. No-op if the field or frontmatter block doesn\'t exist.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:         { type: 'string', description: 'Vault name' },
        filename:      { type: 'string', description: 'Filename including .md extension' },
        folder:        { type: 'string', description: 'Optional vault-relative folder' },
        field:         { type: 'string', description: 'Frontmatter key (any field except tags)' },
        expectedMtime: { type: 'string', description: 'Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the write is refused if the note has changed since' },
      },
      required: ['vault', 'filename', 'field'],
    },
  },
  {
    name: 'query-graph',
    description: 'Ask a natural-language question against a vault\'s graphify knowledge graph. Errors clearly if that vault has no graph built.',
    inputSchema: {
      type: 'object',
      properties: {
        vault:    { type: 'string', description: 'Vault name' },
        question: { type: 'string', description: 'Natural-language question to ask the graph' },
      },
      required: ['vault', 'question'],
    },
  },
];

// Each tool also carries its display title (lib/tool-titles.mjs). A tool with no title, or a title
// for no tool, is logged as a warning; a tool with no title gets one made from its name, so a bad
// edit cannot stop the server.
const TOOLS = withTitles(TOOL_DEFINITIONS, undefined, (message) => logErr(`WARNING: ${message}`));

// ── SSE streams (GET on the MCP endpoint per session) ────────────────────────────────────

const sseStreams = new Map(); // sessionId → ServerResponse

// ── active HTTP sessions ───────────────────────────────────────────────────

const SESSION_GRACE_MS = 60_000; // a session with no GET stream open after this long is removed
const SESSIONS = new SessionTable({
  idleMs: SESSION_TIMEOUT_SECONDS * 1000,
  onExpired: (removed) => {
    for (const { sid, user, idleMs } of removed) {
      audit('session-expired', { user: user ?? null, sid: sid.slice(0, 8), reason: 'idle', idle: Math.round(idleMs / 1000) });
    }
  },
});

/**
 * Adds a session, and arranges for it to be removed if no notification stream is open on it a
 * minute later. A session that is used is removed later, once it has been idle for
 * sessionTimeoutSeconds (see the sweep below).
 * @param {string} sid
 * @param {string} [user] - Who the session belongs to, when authentication is on.
 * @returns {boolean} false if the table is full.
 */
function addSession(sid, user) {
  if (!SESSIONS.create(sid, user)) return false;
  setTimeout(() => {
    const owner = SESSIONS.user(sid);
    if (SESSIONS.graceCheck(sid)) audit('session-expired', { user: owner ?? null, sid: sid.slice(0, 8), reason: 'no_stream' });
  }, SESSION_GRACE_MS).unref();
  return true;
}

setInterval(() => SESSIONS.sweep(), 15_000).unref();

// ── resource server mode ───────────────────────────────────────────────────

const AUTH_KEYS = AUTH ? new KeyStore({ jwksUri: AUTH.jwksUri }) : null;
const PROTECTED_RESOURCE_URL = `${BASE_URL.replace(/\/+$/, '')}/.well-known/oauth-protected-resource`;
// `resource` is the address clients connect to, not the token audience: they compare it with
// the URL they were given, and an `audience` that is an opaque tag (Cloudflare Access) is not one.
const AUTH_RESOURCE = AUTH ? JSON.stringify({
  resource: `${BASE_URL.replace(/\/+$/, '')}${MCP_PATH}`,
  authorization_servers: [AUTH.issuer],
  bearer_methods_supported: ['header'],
}) : null;

/** Makes a value from a token safe to put in a log line. */
const logSafe = (v) => String(v).replace(/[^\x20-\x7e]/g, '?').slice(0, 100);

/**
 * Answers a request that has not been authenticated and closes the connection. Whatever
 * the client is still sending is read, up to a small limit, so that it can read the answer
 * and not see a reset; a client that sends more than that is cut off.
 */
function refuseBody(req, res, status, headers, body) {
  res.writeHead(status, { ...headers, Connection: 'close' });
  res.end(JSON.stringify(body));
  if (req.destroyed) return;
  let drained = 0;
  req.on('data', (chunk) => {
    drained += chunk.length;
    if (drained > 65_536) req.destroy();
  });
  req.resume();
}

/**
 * Checks the token on a request to the MCP endpoint. Answers the request itself when it is refused.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @returns {Promise<{user: string, role: 'full'|'readonly'}|null>} null when a response was sent.
 */
async function authenticate(req, res) {
  const refuse = (status, reason, user, invalid = true) => {
    audit('login-refused', { ...auditContext(req, undefined, user ? { user } : null), reason });
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (status === 401) {
      headers['WWW-Authenticate'] = `Bearer resource_metadata="${PROTECTED_RESOURCE_URL}"`
        + (invalid ? `, error="invalid_token", error_description="${reason}"` : '');
    }
    refuseBody(req, res, status, headers, { error: status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'authorization unavailable' });
    return null;
  };
  const token = extractToken(req.headers, AUTH);
  if (!token) return refuse(401, 'no token', undefined, false);
  try {
    const { user, role } = await verifyAccessToken(token, AUTH, AUTH_KEYS);
    return { user, role };
  } catch (err) {
    if (err instanceof AuthError) return refuse(err.status, err.reason, err.user);
    logErr('auth failed unexpectedly:', logSafe(err.message));
    return refuse(503, 'keys unavailable');
  }
}

// ── OAuth static responses ─────────────────────────────────────────────────

const OAUTH_RESOURCE = JSON.stringify({
  resource: BASE_URL,
  authorization_servers: [BASE_URL],
});

const OAUTH_SERVER = JSON.stringify({
  issuer: BASE_URL,
  authorization_endpoint: `${BASE_URL}/authorize`,
  token_endpoint:         `${BASE_URL}/token`,
  registration_endpoint:  `${BASE_URL}/register`,
  grant_types_supported:              ['client_credentials', 'authorization_code'],
  token_endpoint_auth_methods_supported: ['none'],
  response_types_supported:           ['code', 'token'],
  scopes_supported:                   [],
});

const TOKEN_RESPONSE = JSON.stringify({
  access_token: 'public',
  token_type:   'Bearer',
  expires_in:   86400,
  scope:        '',
});

// ── HTTP helpers ───────────────────────────────────────────────────────────

/**
 * The tool calls being audited, by response: set when a call starts, read when its answer is
 * sent. `denied` is set when a role or deny rule refused it.
 * @type {WeakMap<http.ServerResponse, {fields: object, started: number, denied?: string}>}
 */
const toolAudits = new WeakMap();

/**
 * Starts the audit of a tool call: logs it, and arranges for its outcome to be logged when the
 * answer is sent.
 * @param {http.ServerResponse} res
 * @param {object} context - From auditContext.
 * @param {unknown} params - The `params` of the `tools/call` request.
 */
function auditToolCall(res, context, params) {
  const fields = { ...context, tool: params?.name ?? '?', ...toolTarget(params?.arguments) };
  audit('tool', fields);
  toolAudits.set(res, { fields, started: Date.now() });
  // A client that goes away before the answer, or a call that throws, still gets an outcome line.
  res.once('close', () => auditToolEnd(res, null));
}

/** Records why a tool call was refused; the answer then logs as denied and not as a result. */
function auditDenied(res, reason) {
  const entry = toolAudits.get(res);
  if (entry) entry.denied = reason;
}

/** What a tool's own refusal begins with when it checks the deny rules itself. */
const DENIAL_TEXT = /^(Access denied|Reading is restricted for )/;

/**
 * Logs how a tool call ended: `denied` when a role or a deny rule refused it, otherwise
 * `tool-result`. Does nothing for a response that is not being audited, or one already logged.
 * @param {http.ServerResponse} res
 * @param {{result?: {isError?: boolean, content?: Array<{text?: string}>}, error?: unknown}|null} answer
 *   The JSON-RPC answer, or null when there was none (`outcome=aborted`).
 * @param {string} [failure] - Set to log the call as an error without an answer (`error`).
 */
function auditToolEnd(res, answer, failure) {
  const entry = toolAudits.get(res);
  if (!entry) return;
  toolAudits.delete(res);
  const text = answer?.result?.isError ? answer.result.content?.[0]?.text : undefined;
  const denied = entry.denied ?? (typeof text === 'string' && DENIAL_TEXT.test(text) ? text : undefined);
  if (denied !== undefined) {
    audit('denied', { ...entry.fields, reason: denied });
    return;
  }
  const outcome = failure ? 'error' : !answer ? 'aborted' : answer.error || answer.result?.isError ? 'error' : 'ok';
  audit('tool-result', { ...entry.fields, outcome, duration: Date.now() - entry.started });
}

function sendSse(res, statusCode, sessionId, msgs) {
  // Logged before the answer is sent, so a client that has its answer can rely on the line.
  auditToolEnd(res, msgs.find(m => m.result !== undefined || m.error !== undefined) ?? null);
  const headers = {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(statusCode, headers);
  for (const m of msgs) {
    res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
  }
  res.end();
}

// ── HTTP server ────────────────────────────────────────────────────────────

// ── upload state ───────────────────────────────────────────────────────────

const UPLOAD_PREFIX = '/up/';
const MAX_OUTSTANDING_UPLOADS = 16;
const MAX_CONCURRENT_UPLOADS = 4;
const UPLOAD_STALL_MS = UPLOAD_STALL_SECONDS * 1000; // an upload that sends nothing for this long is cut off
const UPLOAD_MIN_RATE = 50_000; // bytes per second a slow but steady upload is allowed to drop to

const uploads = new UploadSlots({ ttlMs: UPLOAD_TTL_SECONDS * 1000, maxOutstanding: MAX_OUTSTANDING_UPLOADS });
setInterval(() => uploads.sweep(), 30_000).unref();
let activeUploads = 0;
let warnedForwardedFor = false;

/**
 * The address a request really comes from (see callerAddress). Logs a hint, once, if a
 * request carries X-Forwarded-For but its connection is not a trusted proxy: that is usually
 * a server behind a reverse proxy that has not set trustedProxies, where every caller would
 * otherwise look like the proxy.
 * @param {http.IncomingMessage} req
 * @returns {string}
 */
function clientAddress(req) {
  if (!warnedForwardedFor && req.headers['x-forwarded-for']
      && !TRUSTED_PROXIES.check(normalizeAddress(req.socket.remoteAddress))) {
    warnedForwardedFor = true;
    log('NOTE: a request carried X-Forwarded-For from a connection that is not in "trustedProxies", so the header was ignored. '
      + 'If this server runs behind a reverse proxy, set "trustedProxies" so upload addresses are checked correctly.');
  }
  return callerAddress(req, TRUSTED_PROXIES);
}

/**
 * The fields every audit line about a request carries: who (the authenticated user, or none),
 * from where (the caller address, as trustedProxies resolves it), the host the request named
 * and the first part of the session id.
 * @param {http.IncomingMessage} req
 * @param {string} [sid]
 * @param {{user: string}|null} [principal] - The authenticated user, if authentication is on.
 * @returns {{user: string|null, addr: string|null, host: string|null, sid: string|null}}
 */
function auditContext(req, sid, principal) {
  return {
    user: principal?.user ?? null,
    addr: clientAddress(req) || null,
    host: requestHost(req, TRUSTED_PROXIES) || null,
    sid: sid ? sid.slice(0, 8) : null,
  };
}

/**
 * Handles all incoming HTTP requests, including those with Expect: 100-continue.
 * Routes to upload handling, OAuth endpoints, or the MCP request handler.
 * @param {http.IncomingMessage} req - The incoming HTTP request.
 * @param {http.ServerResponse} res - The HTTP response to send.
 */
async function handleRequest(req, res) {
  const url = req.url?.split('?')[0];
  // Only requests that say 'Expect: 100-continue' arrive through the 'checkContinue' listener,
  // and Node then leaves answering it to us. Upload requests are answered after their checks.
  if (EXPECTS_CONTINUE.test(req.headers.expect ?? '') && !url?.startsWith(UPLOAD_PREFIX)
      && !(AUTH && url === MCP_PATH)) res.writeContinue();
  // Validate session ID as a UUID — all legitimate IDs are created by randomUUID().
  // Non-matching values become '' so SESSIONS.has('') is always false.
  const rawSid = req.headers['mcp-session-id']?.trim() || '';
  const sid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawSid)
    ? rawSid : '';
  const safeMethod = req.method?.replace(/[^\w-]/g, '?') ?? 'UNKNOWN';
  // An upload URL's last part is a secret, so it is never logged.
  const safeUrl    = url?.startsWith(UPLOAD_PREFIX) ? '/up/<redacted>' : (url ?? '').replace(/[^\w/.-]/g, '?');
  const safeSid    = sid.slice(0, 8) || 'none';
  // An upload request also names the address and host it came from, which the URL alone cannot.
  const uploadFrom = url?.startsWith(UPLOAD_PREFIX)
    ? ` addr=${logSafe(clientAddress(req) || '-')} host=${logSafe(requestHost(req, TRUSTED_PROXIES) || '-')}` : '';
  log(`${safeMethod} ${safeUrl} sid=${safeSid}${uploadFrom}`);

  try {
    await route(req, res, url, sid);
  } catch (err) {
    logErr('unhandled:', err);
    auditToolEnd(res, null, 'unhandled');
    if (!res.headersSent) { res.writeHead(500); res.end(); }
  }
}

const server = http.createServer(handleRequest);
server.on('checkContinue', handleRequest);
// Node's default allows a whole request 300 s, and cannot be changed per request. The largest
// permitted upload must be able to finish at UPLOAD_MIN_RATE, so the limit is raised for every
// request on the server, but never beyond an hour. A stalled upload is cut off by UPLOAD_STALL_MS.
server.requestTimeout = Math.min(3_600_000, Math.max(300_000, Math.ceil(UPLOAD_MAX_BYTES / UPLOAD_MIN_RATE) * 1000));

// ── PUT /up/<token>: receiving an upload ───────────────────────────────────

// Node sends Expect: 100-continue requests to 'checkContinue' for any value containing the token.
const EXPECTS_CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;

/**
 * Logs a refused upload request and answers it, closing the connection afterwards. Does nothing
 * (and logs nothing) if a response has already started or the socket is destroyed. Whatever the
 * client is still sending (up to a limit) is read and discarded first, which gives it a chance to
 * read the answer instead of seeing the connection reset.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string|object} body - Plain text, or an object sent as JSON.
 * @param {object} [headers] - Extra response headers.
 * @param {string} [reason] - The cause, for the server log only. Defaults to the body's text or
 *   `error`; give one where the body is deliberately vaguer than the cause (a 403, a 404). It
 *   must not contain the upload URL.
 */
function rejectUpload(req, res, status, body, headers = {}, reason) {
  if (res.headersSent || res.destroyed) return;
  log(`upload refused (${status}) from ${clientAddress(req) || 'unknown address'} host=${logSafe(requestHost(req, TRUSTED_PROXIES) || '-')}: ${reason ?? (typeof body === 'string' ? body : body.error)}`);
  const isText = typeof body === 'string';
  res.writeHead(status, { 'Content-Type': isText ? 'text/plain' : 'application/json', Connection: 'close', ...headers });
  res.end(isText ? body : JSON.stringify(body));
  if (req.destroyed) return;
  let drained = 0;
  req.on('data', chunk => {
    drained += chunk.length;
    if (drained > 1_048_576) req.destroy();
  });
  req.resume();
}

/**
 * Reads an upload's body into a staging file, hashing it as it goes. Unlike stream.pipeline
 * this never destroys the request on failure, so the caller can still send an answer.
 * @param {http.IncomingMessage} req
 * @param {string} stagePath - Staging file to create (it must not exist).
 * @param {number} size - Declared size; more data than this is an error.
 * @returns {Promise<{received: number, digest: string}>}
 * @throws {Error} with message 'more data than declared', 'upload stalled',
 *   'upload aborted by the client', or the underlying file error.
 */
function receiveUpload(req, stagePath, size) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(stagePath, { flags: 'wx', mode: 0o600 });
    const hash = createHash('sha256');
    let received = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('timeout', onStall);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      out.destroy();
      reject(err);
    };
    const onStall = () => fail(new Error('upload stalled'));
    const onData = (chunk) => {
      received += chunk.length;
      if (received > size) return fail(new Error('more data than declared'));
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    };
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ received, digest: hash.digest('hex') });
    });
    req.on('data', onData);
    req.on('error', fail);
    req.on('end', () => { if (!settled) out.end(); });
    req.on('close', () => { if (!req.complete) fail(new Error('upload aborted by the client')); });
    // The listener is on the request, not the socket: when nothing listens on the request, the
    // response or the server, Node destroys an idle socket itself, and the 408 could not be sent.
    req.socket?.setTimeout(UPLOAD_STALL_MS);
    req.once('timeout', onStall);
  });
}

/**
 * Puts a received file in its place in the vault without overwriting anything. The file is
 * first copied to a hidden temporary name beside its destination (re-checking its hash as it
 * goes, and taking its permissions from the process's umask like any other file the vault
 * gets), then hard-linked to its real name, so the real name appears complete or not at all.
 * @param {object} vault - A configured vault.
 * @param {string} relPath - Vault-relative destination.
 * @param {string} stagePath - The received file.
 * @param {string} sha256 - The hash the received file must still have.
 * @returns {Promise<'ok'|'exists'|'denied'|'outside'|'corrupt'>}
 */
async function placeUpload(vault, relPath, stagePath, sha256) {
  if (_isDenied(vault.denyPaths, relPath)) return 'denied';
  const resolved = await resolveDestination(vault.path, relPath);
  if (!resolved.ok) return 'outside';
  if (_isDenied(vault.denyPaths, resolved.rel)) return 'denied';
  const dest = path.join(vault.path, relPath);
  try {
    await fs.access(dest);
    return 'exists';
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tmp = path.join(path.dirname(dest), `.${stagingFileName()}`);
  try {
    const hash = createHash('sha256');
    const hasher = new Transform({ transform(chunk, _e, cb) { hash.update(chunk); cb(null, chunk); } });
    await pipeline(createReadStream(stagePath), hasher, createWriteStream(tmp, { flags: 'wx' }));
    if (hash.digest('hex') !== sha256) return 'corrupt';
    try {
      await fs.link(tmp, dest);
    } catch (err) {
      if (err.code === 'EEXIST') return 'exists';
      // Filesystems without hard links: fall back to an exclusive copy.
      try {
        await fs.copyFile(tmp, dest, fsConstants.COPYFILE_EXCL);
      } catch (copyErr) {
        if (copyErr.code === 'EEXIST') return 'exists';
        await fs.unlink(dest).catch(() => {});
        throw copyErr;
      }
    }
    return 'ok';
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

/**
 * Replaces a file in the vault with a received one. The file being replaced must still be the
 * one the caller expects: its mtime is checked, then its mtime and SHA-256 again on the copy that
 * goes to .trash (the very file that is about to be swapped out), so a change after the reservation
 * is caught. The
 * received file is copied beside the destination under a hidden name (re-checking its hash,
 * and keeping the old file's permissions, without setuid, setgid or sticky bits), the old file
 * is hard-linked into .trash (copied where hard links fail), and the new file is renamed over
 * the destination, so the destination holds a complete file the whole time. Just before the
 * rename the destination is checked to still be the file that was trashed, which catches a
 * second replacement that got in first. A write in place by another process during the hash of
 * the old file, or in the few microseconds before the rename, is not prevented; the rename is
 * followed by a check of the trashed file and a change is reported as `raced`. trashedAs is the
 * old file's vault-relative path in .trash.
 * @param {object} vault - A configured vault.
 * @param {{relPath: string, sha256: string, expectedSha256: string, expectedMtime: string}} slot
 * @param {string} stagePath - The received file.
 * @returns {Promise<{outcome: 'ok', trashedAs: string, raced: boolean}|{outcome: 'missing'|'notfile'|'changed'|'denied'|'outside'|'corrupt'|'notutf8'}>}
 */
async function placeReplace(vault, slot, stagePath) {
  const { relPath, sha256, expectedSha256, expectedMtime } = slot;
  if (_isDenied(vault.denyPaths, relPath)) return { outcome: 'denied' };
  const resolved = await resolveDestination(vault.path, relPath);
  if (!resolved.ok) return { outcome: 'outside' };
  if (_isDenied(vault.denyPaths, resolved.rel)) return { outcome: 'denied' };
  // A protected binary file is judged where it really is, so a link cannot reach it.
  if (!isNoteFile(resolved.rel) && isBinaryReadDenied(vault.denyBinaryPaths, resolved.rel)) return { outcome: 'denied' };
  // A note is text that the note tools parse: judged by the name asked for and by the file really replaced.
  if ((isNoteFile(relPath) || isNoteFile(resolved.rel)) && !(await isValidUtf8File(stagePath))) return { outcome: 'notutf8' };
  // Replaced where the file really is: renaming over a link would swap the link, not its target.
  const dest = path.join(vault.path, resolved.rel);
  let stat;
  try {
    stat = await fs.stat(dest);
  } catch (err) {
    if (err.code === 'ENOENT') return { outcome: 'missing' };
    throw err;
  }
  if (!stat.isFile()) return { outcome: 'notfile' };
  if (formatMtime(stat) !== expectedMtime) return { outcome: 'changed' };
  const mode = stat.mode & 0o777;
  const tmp = path.join(path.dirname(dest), `.${stagingFileName()}`);
  let trash;
  try {
    const hash = createHash('sha256');
    const hasher = new Transform({ transform(chunk, _e, cb) { hash.update(chunk); cb(null, chunk); } });
    await pipeline(createReadStream(stagePath), hasher, createWriteStream(tmp, { flags: 'wx', mode }));
    if (hash.digest('hex') !== sha256) return { outcome: 'corrupt' };
    await fs.chmod(tmp, mode);
    // Hard-link the old file into .trash; a name that is taken is retried, and a filesystem
    // without hard links gets a copy. A copy that fails part way is removed.
    for (let attempt = 0; !trash; attempt++) {
      if (attempt === 5) throw new Error('no free name in .trash');
      const candidate = await trashDestination(dest, vault.path);
      try {
        await fs.link(dest, candidate);
        trash = candidate;
      } catch (err) {
        if (err.code === 'ENOENT' && !(await fs.access(dest).then(() => true, () => false))) return { outcome: 'missing' };
        if (err.code === 'EEXIST') { await new Promise(r => setTimeout(r, 2)); continue; }
        try {
          await fs.copyFile(dest, candidate, fsConstants.COPYFILE_EXCL);
          trash = candidate;
        } catch (copyErr) {
          if (copyErr.code === 'ENOENT') return { outcome: 'missing' };
          if (copyErr.code === 'EEXIST') { await new Promise(r => setTimeout(r, 2)); continue; }
          await fs.unlink(candidate).catch(() => {});
          throw copyErr;
        }
      }
    }
    const trashed = await fs.stat(trash);
    if (formatMtime(trashed) !== expectedMtime || (await hashFile(trash)) !== expectedSha256) {
      await fs.unlink(trash).catch(() => {});
      return { outcome: 'changed' };
    }
    // The destination must still be the file that was trashed: a replacement that finished
    // while the old file was being hashed has put another file there.
    const now = await fs.stat(dest).catch(() => null);
    if (!now || now.ino !== trashed.ino || now.dev !== trashed.dev) {
      await fs.unlink(trash).catch(() => {});
      return { outcome: now ? 'changed' : 'missing' };
    }
    try {
      await fs.rename(tmp, dest);
    } catch (err) {
      await fs.unlink(trash).catch(() => {});
      throw err;
    }
    // A write in place to the old file after it was checked would also have changed the trashed copy.
    const after = await fs.stat(trash).catch(() => null);
    const raced = !after || after.size !== trashed.size || after.mtimeMs !== trashed.mtimeMs;
    return { outcome: 'ok', trashedAs: path.relative(vault.path, trash).split(path.sep).join('/'), raced };
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

/**
 * Handles every request to /up/...: the one-time upload URL. The order matters: the slot is
 * used up first, so whatever the request turns out to be, the URL is dead afterwards. The
 * received file must match the declared size and hash, and a note (.md) must also be valid
 * UTF-8; a failed check is answered with an error status (for example 400 or 422) and the file
 * is not placed in the vault. The staging file is always removed before any answer (success or
 * error) is sent to the client.
 *
 * A create slot places the file at a new path and answers 201 with {path, bytes, sha256}. A
 * replace slot (from replace-file) goes through placeReplace, which moves the old file to
 * .trash, and answers 200 with {path, bytes, sha256, replaced: true, previousSha256, trashedAs},
 * where trashedAs is vault-relative, plus a warning if the old file was written to while it was
 * being replaced. For a replace, 403 means denied or outside the vault, 409 means the file is
 * missing, is not a regular file or has changed since it was read, 400 means a note that is not
 * UTF-8, and 500 means the placed file was corrupted; a create answers 409 when the destination
 * exists.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} url - The request path.
 */
async function handleUpload(req, res, url) {
  const slot = uploads.consume(url.slice(UPLOAD_PREFIX.length));
  if (!slot) return rejectUpload(req, res, 404, 'not found', {}, 'the URL is unknown, already used or expired');
  if (req.method !== 'PUT') return rejectUpload(req, res, 405, 'method not allowed', { Allow: 'PUT' }, `${logSafe(req.method)} is not allowed, only PUT`);
  if (req.headers.origin !== undefined) return rejectUpload(req, res, 403, 'forbidden origin', {}, 'the request carried an Origin header');
  const caller = clientAddress(req);
  if (!addressesMatch(caller, slot.address, UPLOAD_NETWORK_PREFIX)) {
    return rejectUpload(req, res, 403, 'forbidden', {}, `the caller address ${caller || 'unknown'} is not ${UPLOAD_NETWORK_PREFIX < 32 ? `in the same /${UPLOAD_NETWORK_PREFIX} network as` : 'the same as'} the address that reserved the URL, ${slot.address}`);
  }

  const contentLength = req.headers['content-length'];
  if (req.headers['transfer-encoding'] !== undefined || contentLength === undefined) {
    return rejectUpload(req, res, 411, { error: `Content-Length of ${slot.size} is required` });
  }
  if (!/^\d+$/.test(contentLength)) return rejectUpload(req, res, 400, { error: 'invalid Content-Length' });
  const length = Number(contentLength);
  if (length > slot.size) return rejectUpload(req, res, 413, { error: `Content-Length ${length} is larger than the declared size ${slot.size}` });
  if (length < slot.size) return rejectUpload(req, res, 400, { error: `Content-Length ${length} is smaller than the declared size ${slot.size}` });
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    return rejectUpload(req, res, 503, { error: 'too many uploads in progress; request a new URL and try again shortly' }, { 'Retry-After': '5' });
  }

  const vault = VAULTS[slot.vault];
  const stagePath = path.join(UPLOAD_TEMP_DIR, stagingFileName());
  // The staging file is removed before any answer is sent, so a client that gets one can rely on it being gone.
  const discard = () => fs.unlink(stagePath).catch(() => {});
  /**
   * Removes the staging file, then answers the request through rejectUpload. Used once the
   * upload has started, so the staging file is gone before the client reads the answer.
   * @param {number} status - HTTP status to send.
   * @param {string|object} body - Plain text, or an object sent as JSON.
   * @param {string} [reason] - Cause for the server log; see rejectUpload.
   * @returns {Promise<void>}
   */
  const answer = async (status, body, reason) => { await discard(); rejectUpload(req, res, status, body, {}, reason); };
  activeUploads++;
  try {
    if (EXPECTS_CONTINUE.test(req.headers.expect ?? '')) res.writeContinue();
    const { received, digest } = await receiveUpload(req, stagePath, slot.size);
    req.socket?.setTimeout(0);
    if (received !== slot.size) return await answer(400, { error: `received ${received} bytes, expected ${slot.size}` });
    if (digest !== slot.sha256) {
      return await answer(422, { error: 'sha256 does not match the declared hash', expected: slot.sha256, actual: digest });
    }
    // A note is text that the note tools parse, so only valid UTF-8 is accepted for one.
    // (A replacement is judged in placeReplace, on the file it really replaces too.)
    if (slot.mode !== 'replace' && isNoteFile(slot.relPath) && !(await isValidUtf8File(stagePath))) {
      return await answer(400, { error: 'a note must be valid UTF-8 text' });
    }
    if (slot.mode === 'replace') {
      const placed = await placeReplace(vault, slot, stagePath);
      if (placed.outcome === 'denied' || placed.outcome === 'outside') return await answer(403, { error: 'Access denied' }, `the destination ${logSafe(slot.relPath)} is denied or outside the vault`);
      if (placed.outcome === 'notutf8') return await answer(400, { error: 'a note must be valid UTF-8 text' });
      if (placed.outcome === 'notfile') return await answer(409, { error: 'the file to replace is not a regular file', path: slot.relPath });
      if (placed.outcome === 'missing') return await answer(409, { error: 'the file to replace no longer exists; use upload-file for a new file', path: slot.relPath });
      if (placed.outcome === 'changed') return await answer(409, { error: 'the file has changed since it was read; read it again with read-file and request a new URL', path: slot.relPath });
      if (placed.outcome === 'corrupt') return await answer(500, { error: 'the file changed while it was being placed; request a new URL and try again' });
      await discard();
      audit('upload-placed', {
        user: slot.user ?? null, addr: caller || null, reserved_from: slot.address, host: requestHost(req, TRUSTED_PROXIES) || null,
        vault: slot.vault, path: slot.relPath, bytes: received, sha256: digest, mode: 'replace', previous_sha256: slot.expectedSha256,
        ...(placed.raced ? { raced: true } : {}),
      });
      const warning = placed.raced ? `the old version was written to while it was being replaced, so the copy in ${placed.trashedAs} may hold newer content than previousSha256; check it` : undefined;
      if (warning) logErr(`replace of ${logSafe(slot.relPath)}: ${warning}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ path: slot.relPath, bytes: received, sha256: digest, replaced: true, previousSha256: slot.expectedSha256, trashedAs: placed.trashedAs, ...(warning ? { warning } : {}) }));
    }
    const outcome = await placeUpload(vault, slot.relPath, stagePath, slot.sha256);
    if (outcome === 'denied' || outcome === 'outside') return await answer(403, { error: 'Access denied' }, `the destination ${logSafe(slot.relPath)} is denied or outside the vault`);
    if (outcome === 'exists') return await answer(409, { error: 'destination already exists', path: slot.relPath });
    if (outcome === 'corrupt') return await answer(500, { error: 'the file changed while it was being placed; request a new URL and try again' });
    await discard();
    audit('upload-placed', {
      user: slot.user ?? null, addr: caller || null, reserved_from: slot.address, host: requestHost(req, TRUSTED_PROXIES) || null,
      vault: slot.vault, path: slot.relPath, bytes: received, sha256: digest,
    });
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ path: slot.relPath, bytes: received, sha256: digest }));
  } catch (err) {
    const message = err.message.replaceAll(vault.path + '/', '').replaceAll(UPLOAD_TEMP_DIR + '/', '');
    if (message === 'upload aborted by the client') {
      log('upload aborted by the client');
    } else if (message === 'more data than declared') {
      await answer(413, { error: 'more data than declared' });
    } else if (message === 'upload stalled') {
      await answer(408, { error: 'upload stalled' });
    } else {
      logErr('upload failed:', message);
      await answer(500, { error: 'upload failed' });
    }
  } finally {
    activeUploads--;
    if (!req.socket?.destroyed) req.socket?.setTimeout(0);
    await discard(); // a safety net for any path that did not already
  }
}

// The two listing tools share one handler and one walk (listVaultFiles); they differ in what they
// list, whether a line carries the size, and what an empty result says. Only list-files takes an
// `extension`: list-notes always passes 'md' and refuses the argument with a message naming list-files.
const noneWithExtension = (extension) => `No files with extension "${extension}" found`;
const LISTING_TOOLS = Object.freeze({
  'list-notes': {
    defaultExtension: 'md', takesExtension: false, withSize: false, errorPrefix: 'Error listing notes',
    none: () => 'No notes found',
  },
  'list-files': {
    defaultExtension: '*', takesExtension: true, withSize: true, errorPrefix: 'Error listing files',
    none: (extension) => (extension === '*' ? 'No files found' : noneWithExtension(extension)),
  },
});

/**
 * Whether a vault-relative path is a folder (a link to one is not: it is moved or deleted as the
 * link). The file tools refuse a folder, because the deny rules are judged on the path of a file
 * and moving or trashing a folder would carry files out from under them. A path that does not
 * exist, or cannot be looked at, is not a folder.
 * @param {object} vault - A configured vault.
 * @param {string} relPath - Vault-relative path.
 * @returns {Promise<boolean>}
 */
const isFolder = (vault, relPath) => fs.lstat(path.join(vault.path, relPath)).then(s => s.isDirectory(), () => false);

/**
 * The refusal a file tool gives when it is asked to act on a folder. `verb` is the operation
 * ('delete' or 'move') that the caller has to apply to the folder's files one at a time instead.
 * @param {string} relPath - Vault-relative path of the folder.
 * @param {'delete'|'move'} verb
 * @returns {string}
 */
const FOLDER_REFUSAL = (relPath, verb) => `'${relPath}' is a folder; ${verb} its files one at a time`;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

async function route(req, res, url, sid) {
  // Upload URLs are handled first: the one-time slot must be used up by the first request
  // that names it, before any other check (including the Origin check below) can turn it away.
  if (url?.startsWith(UPLOAD_PREFIX)) return handleUpload(req, res, url);

  // Reject cross-origin browser requests to defend against DNS-rebinding.
  // Direct tool/CLI calls don't send Origin so this only fires for browsers.
  const origin = req.headers['origin'];
  if (origin) {
    let originHost;
    try { originHost = new URL(origin).hostname; } catch { originHost = null; }
    if (!originHost || !LOOPBACK.has(originHost)) {
      res.writeHead(403); return res.end('forbidden origin');
    }
  }

  // ── OAuth ──────────────────────────────────────────────────────────────
  if (AUTH) {
    // This server issues no tokens in this mode. The stub endpoints would tell a client it does.
    if (url === '/.well-known/oauth-protected-resource' || url === `/.well-known/oauth-protected-resource${MCP_PATH}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(AUTH_RESOURCE);
    }
    if (url === '/.well-known/oauth-authorization-server' || url === '/authorize' || url === '/token' || url === '/register') {
      res.writeHead(404); return res.end('not found');
    }
  }
  if (url === '/.well-known/oauth-protected-resource') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(OAUTH_RESOURCE);
  }
  if (url === '/.well-known/oauth-authorization-server') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(OAUTH_SERVER);
  }
  if (url === '/authorize' && req.method === 'GET') {
    handleAuthorize(req, res);
    return;
  }
  if (url === '/token' && req.method === 'POST') {
    req.resume(); // drain and discard body
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(TOKEN_RESPONSE);
  }
  if (url === '/register' && req.method === 'POST') {
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) {
      if (body.length + chunk.length > 65536) { req.destroy(); res.writeHead(413); return res.end('request too large'); } // registration payloads are small
      body += chunk;
    }
    let redirect_uris = [];
    try {
      const parsed = JSON.parse(body).redirect_uris;
      if (Array.isArray(parsed)) {
        redirect_uris = parsed.filter(u => {
          try { return LOOPBACK.has(new URL(u).hostname); } catch { return false; }
        });
      }
    } catch { /* a malformed registration body keeps the default redirect_uris */ }
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      client_id:              'public-client',
      client_id_issued_at:    Math.floor(Date.now() / 1000),
      redirect_uris,
      grant_types:            ['client_credentials', 'authorization_code'],
      token_endpoint_auth_method: 'none',
    }));
  }

  if (url !== MCP_PATH) { res.writeHead(404); return res.end('not found'); }

  // ── resource server mode: every request to the MCP endpoint needs a valid token ───
  let principal = null;
  if (AUTH) {
    principal = await authenticate(req, res);
    if (!principal) return;
    const owner = sid ? SESSIONS.user(sid) : undefined;
    if (owner !== undefined && owner !== principal.user) {
      audit('session-refused', { ...auditContext(req, sid, principal), reason: 'session belongs to another user' });
      return refuseBody(req, res, 403, { 'Content-Type': 'application/json' }, { error: 'forbidden' });
    }
    // Only an authenticated client is invited to send a body.
    if (EXPECTS_CONTINUE.test(req.headers.expect ?? '')) res.writeContinue();
  }

  // A client that names a protocol version the server does not speak is told so (a request with
  // no such header is accepted; the specification says to assume 2025-03-26 then). A header sent
  // twice, or as a comma-separated list, is accepted when every version in it is spoken (lib/protocol.mjs).
  if (!protocolHeaderAcceptable(req.headers['mcp-protocol-version'])) {
    return refuseBody(req, res, 400, { 'Content-Type': 'application/json' }, {
      error: `unsupported MCP-Protocol-Version: ${logSafe(req.headers['mcp-protocol-version'])}`,
    });
  }

  // ── DELETE on the MCP endpoint — the client ends its session ────────────────────────
  if (req.method === 'DELETE') {
    if (!sid || !SESSIONS.has(sid)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'session not found' }));
    }
    audit('session-end', auditContext(req, sid, principal));
    const stream = sseStreams.get(sid);
    sseStreams.delete(sid);
    if (stream && !stream.writableEnded) {
      try { stream.end(); } catch { /* the stream is already gone */ }
    }
    SESSIONS.delete(sid);
    res.writeHead(204);
    return res.end();
  }

  // ── GET on the MCP endpoint — notification SSE stream ────────────────────────────────
  if (req.method === 'GET') {
    if (!sid || !SESSIONS.has(sid)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'session not found' }));
    }
    // End any previous SSE response for this session (e.g. reconnect after network blip).
    const prev = sseStreams.get(sid);
    if (prev && !prev.writableEnded) {
      try { prev.end(); } catch { /* the previous stream is already gone */ }
    }
    res.writeHead(200, {
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection':    'keep-alive',
      'mcp-session-id': sid,
    });
    res.flushHeaders();
    sseStreams.set(sid, res);
    SESSIONS.streamOpened(sid);
    // On close: remove the stream but keep the session so that POST requests (e.g. from a
    // shim that reconnects the SSE stream) still work. The session is then idle, and is
    // removed if it stays so for sessionTimeoutSeconds.
    const streamClosed = () => {
      if (sseStreams.get(sid) !== res) return;
      sseStreams.delete(sid);
      SESSIONS.streamClosed(sid);
    };
    req.on('close', streamClosed);
    // The client may already have gone while the token was checked, and 'close' fires only once.
    if (req.destroyed || res.destroyed || req.socket?.destroyed) streamClosed();
    return;
  }

  // ── POST on the MCP endpoint ──────────────────────────────────────────────────────────
  if (req.method !== 'POST') {
    res.writeHead(405);
    return res.end('method not allowed');
  }

  // A request in flight keeps its session from being counted idle, however long it runs. The
  // client may already have gone while the token was checked, and 'close' fires only once.
  if (sid && SESSIONS.has(sid)) {
    SESSIONS.begin(sid);
    let ended = false;
    const done = () => { if (!ended) { ended = true; SESSIONS.end(sid); } };
    res.once('close', done);
    if (res.destroyed || req.socket?.destroyed) done();
  }

  const ct = req.headers['content-type'] || '';
  if (!ct.includes('application/json')) {
    res.writeHead(415); return res.end('content-type must be application/json');
  }

  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    if (body.length + chunk.length > 10 * 1024 * 1024) { // generous ceiling for large tool-call payloads (e.g. base64 binary content)
      logErr(`request body too large at ${body.length + chunk.length} bytes (limit=10MB)`);
      req.destroy(); res.writeHead(413); return res.end('request too large');
    }
    body += chunk;
  }
  if (body.length > 10_000) log(`  → request body: ${body.length} bytes`);

  let msg;
  try { msg = JSON.parse(body); } catch {
    res.writeHead(400); return res.end('invalid json');
  }
  // One JSON-RPC message per request. Batches (an array) are refused: 2025-03-26 allowed them and
  // 2025-06-18 removed them, and this server never implemented them. Anything that is not an object
  // (null, a number, a string) is not a message.
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: send one JSON-RPC message per request; batches are not supported' } }));
  }

  // Clamp msg.id to valid JSON-RPC types (string | number | null) before echoing in responses.
  const msgId = (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null)
    ? msg.id : null;

  // Log the JSON-RPC method (and tool name for tools/call) so requests are traceable.
  const toolName = msg.method === 'tools/call' ? ` (${logSafe(msg.params?.name ?? '?')})` : '';
  log(`  → ${logSafe(msg.method ?? '?')}${toolName} sid=${sid.slice(0, 8) || 'none'}`);

  // initialize → new session, no forwarding needed. The answer names the protocol version chosen
  // for this client (negotiateProtocolVersion) and carries SERVER_CAPS.
  if (msg.method === 'initialize') {
    const newSid = randomUUID();
    if (!addSession(newSid, principal?.user)) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msgId, error: { code: -32603, message: 'session table full' } }));
    }
    audit('login', { ...auditContext(req, newSid, principal), role: principal?.role });
    return sendSse(res, 200, newSid, [{
      jsonrpc: '2.0',
      id: msgId,
      result: { protocolVersion: negotiateProtocolVersion(msg.params?.protocolVersion), ...SERVER_CAPS },
    }]);
  }

  // All other requests need a valid session — 404 signals the shim to re-initialize.
  if (!sid || !SESSIONS.has(sid)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'session not found' }));
  }

  // notifications (no id member per JSON-RPC 2.0) → 202, don't forward
  // Note: id:null is technically a malformed request, not a notification, but
  // no legitimate client sends one, so it's treated the same way.
  if (msg.id === undefined || msg.id === null) {
    res.writeHead(202);
    return res.end();
  }

  // base-protocol liveness check — capability-independent, so it's answered
  // unconditionally rather than falling through to the unknown-method error below.
  if (msg.method === 'ping') {
    return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {} }]);
  }

  // static responses for methods this server doesn't support server-side
  if (msg.method === 'resources/list') {
    return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: { resources: [] } }]);
  }
  if (msg.method === 'prompts/list') {
    return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: { prompts: [] } }]);
  }
  // tools/list: a read-only user is shown only the tools it may call. Each tool carries its title (see TOOLS).
  if (msg.method === 'tools/list') {
    const visible = principal ? TOOLS.filter(t => toolAllowed(principal.role, t.name)) : TOOLS;
    return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: { tools: visible } }]);
  }

  if (msg.method === 'tools/call') auditToolCall(res, auditContext(req, sid, principal), msg.params);

  // a read-only user may call the tools that read the vault, and no others
  if (principal && msg.method === 'tools/call' && !toolAllowed(principal.role, msg.params?.name)) {
    auditDenied(res, 'read-only user');
    return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
      content: [{ type: 'text', text: 'This account is read-only' }], isError: true,
    } }]);
  }

  // list-vaults is answered directly from the configured vaults map
  if (msg.method === 'tools/call' && msg.params?.name === 'list-vaults') {
    const names = Object.keys(VAULTS).sort();
    return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
      content: [{ type: 'text', text: `Available vaults:\n${names.map(n => `  - ${n}`).join('\n')}` }],
    } }]);
  }

  // get-setup-status describes the companion skills and agents; it touches no vault
  if (msg.method === 'tools/call' && msg.params?.name === 'get-setup-status') {
    return toolOk(res, sid, msgId, setupStatusText(SERVER_VERSION));
  }

  // a call with missing or wrong arguments is answered with what to send instead
  if (msg.method === 'tools/call') {
    const problem = checkArguments(msg.params?.name, msg.params?.arguments);
    if (problem) return toolErr(res, sid, msgId, problem);
  }

  // path access control for tool calls
  if (msg.method === 'tools/call') {
    const denied = checkAccess(msg.params?.name, msg.params?.arguments ?? {});
    if (denied) {
      auditDenied(res, denied);
      return sendSse(res, 200, sid, [{
        jsonrpc: '2.0',
        id: msgId,
        result: { content: [{ type: 'text', text: denied }], isError: true },
      }]);
    }
  }

  // ── native tool handlers ──────────────────────────────────────────
  if (msg.method === 'tools/call' && typeof msg.params?.name === 'string' && Object.hasOwn(LISTING_TOOLS, msg.params.name)) {
    const listing = LISTING_TOOLS[msg.params.name];
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Unknown vault: ${args.vault}` }], isError: true,
      } }]);
    }
    const relScope = args.path ? normPath(args.path) : null;
    if (relScope && _isDenied(vault.denyPaths, relScope)) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: 'Access denied' }], isError: true,
      } }]);
    }
    if (!listing.takesExtension && Object.hasOwn(args, 'extension')) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: 'list-notes lists notes only and takes no extension; use list-files to list other file types' }], isError: true,
      } }]);
    }
    const extension = args.extension === undefined ? listing.defaultExtension : args.extension;
    const extensionError = extensionPatternError(extension);
    if (extensionError) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: extensionError }], isError: true,
      } }]);
    }
    try {
      const files = await libListVaultFiles(vault.path, relScope, extension, vault.denyPaths);
      const lines = files.map(({ rel, stat }) => (
        listing.withSize ? `${rel}\t${formatMtime(stat)}\t${stat.size}` : `${rel}\t${formatMtime(stat)}`
      ));
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: lines.length ? lines.join('\n') : listing.none(extension) }],
      } }]);
    } catch (err) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `${listing.errorPrefix}: ${err.message.replaceAll(vault.path + '/', '')}` }], isError: true,
      } }]);
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'list-tags') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Unknown vault: ${args.vault}` }], isError: true,
      } }]);
    }
    const relScope = args.path ? normPath(args.path) : null;
    if (relScope && _isDenied(vault.denyPaths, relScope)) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: 'Access denied' }], isError: true,
      } }]);
    }
    const scopePath = relScope ? path.join(vault.path, relScope) : vault.path;
    try {
      const counts = new Map(); // tag -> number of notes carrying it
      await libWalkVault(scopePath, async (filePath) => {
        const rel = path.relative(vault.path, filePath);
        if (_isDenied(vault.denyPaths, rel)) return;
        const content = await fs.readFile(filePath, 'utf8');
        for (const tag of new Set(fmParseTags(content))) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      });
      const sorted = [...counts.keys()].sort().map(tag => `${tag}\t${counts.get(tag)}`);
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: sorted.length ? sorted.join('\n') : 'No tags found' }],
      } }]);
    } catch (err) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Error listing tags: ${err.message.replaceAll(vault.path + '/', '')}` }], isError: true,
      } }]);
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'search-tags') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Unknown vault: ${args.vault}` }], isError: true,
      } }]);
    }
    const queryTags = Array.isArray(args.tags) ? args.tags.map(t => String(t).toLowerCase()) : [];
    if (!queryTags.length) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: 'No tags specified' }], isError: true,
      } }]);
    }
    const relScope = args.path ? normPath(args.path) : null;
    if (relScope && _isDenied(vault.denyPaths, relScope)) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: 'Access denied' }], isError: true,
      } }]);
    }
    const scopePath = relScope ? path.join(vault.path, relScope) : vault.path;
    try {
      const matches = [];
      await libWalkVault(scopePath, async (filePath) => {
        const rel = path.relative(vault.path, filePath);
        if (_isDenied(vault.denyPaths, rel)) return;
        const content = await fs.readFile(filePath, 'utf8');
        const noteTags = fmParseTags(content).map(t => t.toLowerCase());
        if (queryTags.every(t => noteTags.includes(t))) matches.push(rel);
      });
      matches.sort();
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: matches.length ? matches.join('\n') : 'No notes found' }],
      } }]);
    } catch (err) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Error searching tags: ${err.message.replaceAll(vault.path + '/', '')}` }], isError: true,
      } }]);
    }
  }

  if (msg.method === 'tools/call' && (msg.params?.name === 'new-notes' || msg.params?.name === 'changed-notes')) {
    const toolName = msg.params.name;
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Unknown vault: ${args.vault}` }], isError: true,
      } }]);
    }
    let cutoffMs;
    if (args.since !== undefined) {
      cutoffMs = new Date(args.since).getTime();
      if (Number.isNaN(cutoffMs)) {
        return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
          content: [{ type: 'text', text: `Invalid since timestamp: ${args.since}` }], isError: true,
        } }]);
      }
    } else {
      cutoffMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    }
    const relScope = args.path ? normPath(args.path) : null;
    if (relScope && _isDenied(vault.denyPaths, relScope)) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: 'Access denied' }], isError: true,
      } }]);
    }
    const scopePath = relScope ? path.join(vault.path, relScope) : vault.path;
    try {
      const matches = [];
      await libWalkVault(scopePath, async (filePath) => {
        const rel = path.relative(vault.path, filePath);
        if (_isDenied(vault.denyPaths, rel)) return;
        const stat = await fs.stat(filePath);
        const timeMs = toolName === 'new-notes' ? stat.birthtimeMs : stat.mtimeMs;
        if (timeMs >= cutoffMs) matches.push(rel);
      });
      matches.sort();
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: matches.length ? matches.join('\n') : 'No notes found' }],
      } }]);
    } catch (err) {
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text: `Error: ${err.message.replaceAll(vault.path + '/', '')}` }], isError: true,
      } }]);
    }
  }

  // ── Phase 2 native handlers ──────────────────────────────────────

  if (msg.method === 'tools/call' && msg.params?.name === 'read-note') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    // read-note reads any file as text, so a non-markdown file under denyBinaryPaths
    // (an SVG, CSV, text-layer PDF...) must be refused here as well as in read-file.
    if (!isNoteFile(relPath) && isBinaryReadDenied(vault.denyBinaryPaths, relPath)) {
      return toolErr(res, sid, msgId, `Reading is restricted for '${relPath}'`);
    }
    if (args.operation !== undefined && !READ_NOTE_OPERATIONS.includes(args.operation)) {
      return toolErr(res, sid, msgId, `operation must be one of ${READ_NOTE_OPERATIONS.join(', ')}`);
    }
    if (args.outline !== undefined && typeof args.outline !== 'boolean') {
      return toolErr(res, sid, msgId, 'outline must be true or false');
    }
    if (args.heading !== undefined && (typeof args.heading !== 'string' || args.heading === '')) {
      return toolErr(res, sid, msgId, 'heading must be the exact text of a heading');
    }
    if (args.operation !== undefined && args.outline !== undefined) {
      return toolErr(res, sid, msgId, 'outline is the older form of operation outline: give operation or outline, not both');
    }
    if (args.operation === undefined && args.outline === true && args.heading !== undefined) {
      return toolErr(res, sid, msgId, 'outline and heading cannot be combined: use outline to list the headings, then heading to read one');
    }
    // Without operation, the older outline and heading arguments choose it.
    const operation = args.operation ?? (args.outline === true ? 'outline' : args.heading !== undefined ? 'section' : 'read');
    if (args.occurrence !== undefined && args.heading === undefined) {
      return toolErr(res, sid, msgId, 'occurrence needs a heading');
    }
    if (args.heading !== undefined && operation !== 'section') {
      return toolErr(res, sid, msgId, `heading and occurrence work with operation section only, not ${operation}`);
    }
    if (operation === 'section' && args.heading === undefined) {
      return toolErr(res, sid, msgId, 'operation section needs a heading');
    }
    if (operation !== 'read' && !isNoteFile(relPath)) {
      return toolErr(res, sid, msgId, 'outline, section and frontmatter work on markdown notes (.md files) only');
    }
    try {
      const absPath = path.join(vault.path, relPath);
      const content = await libReadNote(absPath);
      const stat = await fs.stat(absPath);
      const lastModified = { type: 'text', text: `Last-Modified: ${formatMtime(stat)}` };
      const reply = (text, ...more) => sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: {
        content: [{ type: 'text', text }, lastModified, ...more],
      } }]);
      const replyRead = (text) => reply(text, { type: 'text', text: `Read-Hash: ${readHash(text)}` });
      if (operation === 'outline') {
        const o = outlineSections(content);
        const count = o.headings.length === 0 ? 'no headings' : `${o.headings.length} heading${o.headings.length === 1 ? '' : 's'}`;
        const rows = o.headings.map(h =>
          `lines ${h.line}-${h.endLine} | ${h.chars} chars | occurrence ${h.occurrence} of ${h.total} | ${'#'.repeat(h.level)} ${h.text}`);
        return reply([`${o.chars} characters, ${o.lines} lines, ${count}`, ...rows].join('\n'));
      }
      if (operation === 'frontmatter') {
        // The whole note's hash, whatever its length, which edit-note accepts as expectedHash for any
        // operation. The size limit does not apply: the body is not sent.
        return reply(readFrontmatter(content), { type: 'text', text: `Read-Hash: ${readHash(content)}` });
      }
      if (operation === 'section') {
        const section = readSection(content, args.heading, args.occurrence);
        if (section.length > READ_NOTE_MAX_CHARS) {
          const base = `Section "${args.heading}" is ${section.length} characters, which exceeds the ${READ_NOTE_MAX_CHARS}-character read limit: ${relPath}.`;
          const { headings } = outlineSections(content);
          const target = headings.find(h => h.text === args.heading && h.occurrence === (args.occurrence ?? 1));
          const hasSubSections = headings.some(h => h.line > target.line && h.line <= target.endLine);
          return toolErr(res, sid, msgId, hasSubSections
            ? `${base} Call read-note with outline: true and read one of its sub-sections by heading instead.`
            : `${base} It has no sub-sections to read instead, so it cannot be read through read-note unless "readNoteMaxChars" in the server's config file is raised.`);
        }
        return replyRead(section);
      }
      if (content.length > READ_NOTE_MAX_CHARS) {
        const base = `Note is ${content.length} characters, which exceeds the ${READ_NOTE_MAX_CHARS}-character read limit: ${relPath}.`;
        const hasHeadings = isNoteFile(relPath) && outlineSections(content).headings.length > 0;
        return toolErr(res, sid, msgId, hasHeadings
          ? `${base} Call read-note with outline: true to list its sections, then call it again with heading (and occurrence, if the heading repeats) to read one.`
          : `${base} It has no headings to read it in parts by, so it cannot be read through read-note unless "readNoteMaxChars" in the server's config file is raised.`);
      }
      return replyRead(content);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'create-note') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    const absPath = path.join(vault.path, relPath);
    try {
      await fs.access(absPath);
      return toolErr(res, sid, msgId, `Note already exists: ${relPath}. To change it, use edit-note (append, prepend, replace, replace-section or delete-section).`);
    } catch (err) {
      if (err.code !== 'ENOENT') return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
    try {
      await libWriteNote(absPath, args.content ?? '');
      return toolOk(res, sid, msgId, `Created: ${relPath}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'edit-note') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    const op = args.operation;
    if (!['append', 'prepend', 'replace', 'replace-section', 'delete-section', 'toggle-checkbox'].includes(op))
      return toolErr(res, sid, msgId, `Invalid operation: ${op}`);
    if ((op === 'replace-section' || op === 'delete-section') && !args.heading)
      return toolErr(res, sid, msgId, `heading is required for ${op}`);
    if (op === 'toggle-checkbox' && !args.taskText)
      return toolErr(res, sid, msgId, 'taskText is required for toggle-checkbox');
    if (args.content !== undefined && typeof args.content !== 'string')
      return toolErr(res, sid, msgId, 'content must be a string');
    // What read-note will not show cannot be edited either: whether a hash matched would
    // confirm a guess at the content.
    if (!isNoteFile(relPath) && isBinaryReadDenied(vault.denyBinaryPaths, relPath)) {
      return toolErr(res, sid, msgId, `Reading is restricted for '${relPath}'`);
    }
    const absPath = path.join(vault.path, relPath);
    try {
      await assertUnmodified(absPath, args.expectedMtime);
      const existing = await libReadNote(absPath);
      assertWasRead(existing, op, args);
      let updated;
      if (op === 'replace') {
        updated = args.content ?? '';
      } else if (op === 'replace-section') {
        updated = replaceSection(existing, args.heading, args.content ?? '', args.occurrence);
      } else if (op === 'delete-section') {
        updated = deleteSection(existing, args.heading, args.occurrence);
      } else if (op === 'toggle-checkbox') {
        updated = toggleCheckbox(existing, args.taskText, args.checked, args.occurrence);
      } else {
        // The new text takes the note's own line ending. A note with no line break has none to
        // follow (an empty note, or a single line), so the text is written as it was sent.
        const given = args.content ?? '';
        const newContent = existing.includes('\n') ? toLineEnding(given, detectLineEnding(existing)) : given;
        updated = op === 'append' ? existing + newContent : newContent + existing;
      }
      if (updated === existing) return toolOk(res, sid, msgId, `No change (${op}): ${relPath}`);
      // Kept only once the edit is known to apply, and before the note is touched: if the copy
      // fails, so does the edit.
      const previous = await copyToTrash(absPath, vault.path);
      try {
        await libWriteNote(absPath, updated);
      } catch (err) {
        // A copy of a note that is still whole is not wanted. A note the failed write has
        // damaged has only the copy, so the error names it.
        const [now, kept] = await Promise.all([absPath, previous].map(p => fs.readFile(p).catch(() => null)));
        if (now && kept && now.equals(kept)) await fs.unlink(previous).catch(() => {});
        else err.message += `. Previous version: ${path.relative(vault.path, previous)}`;
        throw err;
      }
      return toolOk(res, sid, msgId, `Edited (${op}): ${relPath}. Previous version: ${path.relative(vault.path, previous)}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'delete-note') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (await isFolder(vault, relPath)) return toolErr(res, sid, msgId, FOLDER_REFUSAL(relPath, 'delete'));
    const absPath = path.join(vault.path, relPath);
    try {
      if (args.expectedMtime !== undefined) await assertUnmodified(absPath, args.expectedMtime);
      const permanent = args.permanent === true;
      await libDeleteNote(absPath, permanent, vault.path);
      return toolOk(res, sid, msgId, permanent ? `Deleted: ${relPath}` : `Moved to trash: ${relPath}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'move-note') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const srcRel = normPath(args.folder, args.filename);
    const dstRel = moveDestination(args);
    if (!srcRel) return toolErr(res, sid, msgId, 'filename is required');
    if (!dstRel) return toolErr(res, sid, msgId, 'newFilename is required');
    if (_isDenied(vault.denyPaths, srcRel)) return toolErr(res, sid, msgId, 'Access denied: source is restricted');
    if (_isDenied(vault.denyPaths, dstRel)) return toolErr(res, sid, msgId, 'Access denied: destination is restricted');
    if (await isFolder(vault, srcRel)) return toolErr(res, sid, msgId, FOLDER_REFUSAL(srcRel, 'move'));
    // move-note does a plain rename and accepts any file, so it must not be a route for
    // taking a protected non-markdown file out of protection; markdown notes are unaffected.
    if (!isNoteFile(srcRel)) {
      const escapes = checkBinaryMove(vault.denyBinaryPaths, srcRel, dstRel);
      if (escapes) return toolErr(res, sid, msgId, escapes);
      // A note is not protected, and read-file would return a renamed file as one.
      if (isNoteFile(dstRel) && isBinaryReadDenied(vault.denyBinaryPaths, srcRel)) {
        return toolErr(res, sid, msgId, `Reading is restricted for '${srcRel}' and the destination is a note`);
      }
    }
    try {
      if (args.expectedMtime !== undefined) await assertUnmodified(path.join(vault.path, srcRel), args.expectedMtime);
      await libMoveNote(vault.path, path.join(vault.path, srcRel), path.join(vault.path, dstRel), vault.denyPaths);
      return toolOk(res, sid, msgId, `Moved: ${srcRel} → ${dstRel}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'create-file') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (typeof args.content !== 'string') return toolErr(res, sid, msgId, 'content must be a base64-encoded string');
    const b64Body = args.content.replace(/\s/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64Body) || b64Body.length % 4 !== 0) {
      return toolErr(res, sid, msgId, 'content is not valid base64');
    }
    const absPath = path.join(vault.path, relPath);
    try {
      await fs.access(absPath);
      return toolErr(res, sid, msgId, `File already exists: ${relPath}`);
    } catch (err) {
      if (err.code !== 'ENOENT') return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
    try {
      const buffer = Buffer.from(args.content, 'base64');
      // A note is text that the note tools parse, so only valid UTF-8 is accepted for one.
      const unwritable = noteBytesError(relPath, buffer);
      if (unwritable) return toolErr(res, sid, msgId, unwritable);
      await libWriteBinaryFile(absPath, buffer, { exclusive: true });
      return toolOk(res, sid, msgId, `Created: ${relPath}`);
    } catch (err) {
      if (err.code === 'EEXIST') return toolErr(res, sid, msgId, `File already exists: ${relPath}`);
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'fetch-file') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (!args.url) return toolErr(res, sid, msgId, 'url is required');
    // Number(), not parseInt() — parseInt silently truncates a decimal or trailing
    // garbage ("1.5"/"100abc" -> 100) instead of rejecting it; these are caller
    // input, unlike the config file's own already-parseInt-style numeric fields.
    const maxBytes = args.maxBytes !== undefined ? Number(args.maxBytes) : FETCH_MAX_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) return toolErr(res, sid, msgId, 'maxBytes must be a positive integer');
    const timeoutMs = args.timeoutMs !== undefined ? Number(args.timeoutMs) : FETCH_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) return toolErr(res, sid, msgId, 'timeoutMs must be a positive integer');
    const absPath = path.join(vault.path, relPath);
    // Destination existence is confirmed before any network call, so a colliding
    // path never causes an outbound request; fetchToBuffer validates the URL (and
    // every redirect hop) before the request that follows it.
    try {
      await fs.access(absPath);
      return toolErr(res, sid, msgId, `File already exists: ${relPath}`);
    } catch (err) {
      if (err.code !== 'ENOENT') return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
    try {
      const buffer = await fetchToBuffer(args.url, { maxBytes, timeoutMs });
      const unwritable = noteBytesError(relPath, buffer);
      if (unwritable) return toolErr(res, sid, msgId, unwritable);
      await libWriteBinaryFile(absPath, buffer, { exclusive: true });
      return toolOk(res, sid, msgId, `Created: ${relPath} (${buffer.length} bytes)`);
    } catch (err) {
      if (err.code === 'EEXIST') return toolErr(res, sid, msgId, `File already exists: ${relPath}`);
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  // Both tools reserve a one-time URL here. replace-file also checks, now, that the vault
  // file is the one the caller read (expectedMtime and expectedSha256), and placeReplace checks
  // both again when the new file arrives. A new file identical to the current one is refused.
  if (msg.method === 'tools/call' && (msg.params?.name === 'upload-file' || msg.params?.name === 'replace-file')) {
    const replacing = msg.params.name === 'replace-file';
    if (UPLOADS_UNAVAILABLE) return toolErr(res, sid, msgId, `Uploads are not available: ${UPLOADS_UNAVAILABLE}`);
    const args = msg.params.arguments ?? {};
    const vault = Object.hasOwn(VAULTS, args.vault) ? VAULTS[args.vault] : undefined;
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    const { size, sha256 } = args;
    if (!Number.isInteger(size) || size < 1) return toolErr(res, sid, msgId, 'size must be a positive whole number of bytes');
    if (size > UPLOAD_MAX_BYTES) return toolErr(res, sid, msgId, `size ${size} is larger than the ${UPLOAD_MAX_BYTES}-byte upload limit`);
    if (typeof sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(sha256)) {
      return toolErr(res, sid, msgId, 'sha256 must be 64 hexadecimal characters: the SHA-256 of the file, from a tool such as sha256sum');
    }
    const { expectedSha256, expectedMtime } = args;
    if (replacing) {
      if (typeof expectedSha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(expectedSha256)) {
        return toolErr(res, sid, msgId, 'expectedSha256 must be 64 hexadecimal characters: the SHA-256 of the file in the vault, from read-file');
      }
      try { validateExpectedMtime(expectedMtime); } catch (err) { return toolErr(res, sid, msgId, err.message); }
      if (expectedSha256.toLowerCase() === sha256.toLowerCase()) {
        return toolErr(res, sid, msgId, `The new file is identical to the file in the vault (sha256 ${sha256.toLowerCase()}); nothing to replace`);
      }
    }
    try {
      const resolved = await resolveDestination(vault.path, relPath);
      if (!resolved.ok || _isDenied(vault.denyPaths, resolved.rel)) return toolErr(res, sid, msgId, 'Access denied');
      if (replacing) {
        // Judged on the file's own name and on where it really is, as read-file does: the
        // hash check would otherwise let a caller test guesses at a file it may not read.
        for (const rel of [relPath, resolved.rel]) {
          if (!isNoteFile(rel) && isBinaryReadDenied(vault.denyBinaryPaths, rel)) return toolErr(res, sid, msgId, `Reading is restricted for '${relPath}'`);
        }
        const current = path.join(vault.path, resolved.rel);
        let stat;
        try { stat = await fs.stat(current); } catch (err) {
          if (err.code === 'ENOENT') return toolErr(res, sid, msgId, `File does not exist: ${relPath}. To add a new file use upload-file`);
          throw err;
        }
        if (!stat.isFile()) return toolErr(res, sid, msgId, `Not a regular file: ${relPath}`);
        await assertUnmodified(current, expectedMtime);
        if ((await hashFile(current)) !== expectedSha256.toLowerCase()) {
          return toolErr(res, sid, msgId, `Precondition failed: the file has changed since it was read (sha256 differs). Read ${relPath} again with read-file and retry`);
        }
      } else {
        await fs.access(path.join(vault.path, relPath));
        return toolErr(res, sid, msgId, `File already exists: ${relPath}. To replace it use replace-file`);
      }
    } catch (err) {
      if (replacing || err.code !== 'ENOENT') return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
    let slot;
    try {
      slot = uploads.create({
        vault: args.vault, relPath, size, sha256, address: clientAddress(req) || (UPLOAD_NETWORK_PREFIX === 0 ? 'unknown' : ''), user: principal?.user,
        ...(replacing ? { mode: 'replace', expectedSha256, expectedMtime } : {}),
      });
    } catch (err) {
      if (err.code === 'TOO_MANY_SLOTS') {
        return toolErr(res, sid, msgId, 'Too many pending uploads. Wait for one to finish or expire, then try again');
      }
      if (err.code === 'NO_ADDRESS') {
        return toolErr(res, sid, msgId, 'Could not work out the address this request came from, so an upload cannot be reserved. If the server is behind a reverse proxy, check "trustedProxies"');
      }
      throw err;
    }
    audit('upload-reserved', { ...auditContext(req, sid, principal), vault: args.vault, path: relPath, size, ...(replacing ? { mode: 'replace' } : {}) });
    const url = `${BASE_URL.replace(/\/+$/, '')}${UPLOAD_PREFIX}${slot.token}`;
    return toolOk(res, sid, msgId, [
      `${replacing ? 'Replacement' : 'Upload'} reserved: ${relPath} (${size} bytes, sha256 ${sha256.toLowerCase()})${replacing ? `; it replaces the version with sha256 ${expectedSha256.toLowerCase()}, which moves to .trash` : ''}.`,
      `URL: ${url}`,
      `Valid for ${UPLOAD_TTL_SECONDS} seconds, for one request only${UPLOAD_NETWORK_PREFIX === 0 ? '' : UPLOAD_NETWORK_PREFIX === 32 ? ', and only from the address that made this request' : ', and only from the network of the request that reserved it'}.`,
      'Send the file with:',
      `curl --fail-with-body -sS -T "<path-to-file>" "${url}"`,
      'Replace <path-to-file> with the local file. If the upload fails for any reason, request a new URL.',
      'If the client refuses to run the command, call get-setup-status for the upload-file skill and the permission rule that allows its script. For a small file, create-file needs no curl.',
    ].join('\n'));
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'read-file') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    // A .md file is read like any other, but denyBinaryPaths protects binary files and never a
    // note (as for read-note). It is judged on the file actually read, below, so a .md link to a
    // protected file is still refused.
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (!isNoteFile(relPath) && isBinaryReadDenied(vault.denyBinaryPaths, relPath)) return toolErr(res, sid, msgId, `Reading is restricted for '${relPath}'`);
    const absPath = path.join(vault.path, relPath);
    try {
      // Resolve symlinks first and judge the real location, so a link can neither reach a
      // file outside the vault nor alias a protected or denied file from an open folder.
      const realVault = await fs.realpath(vault.path);
      const realAbs = await fs.realpath(absPath);
      const realRel = path.relative(realVault, realAbs);
      if (realRel === '..' || realRel.startsWith('..' + path.sep) || path.isAbsolute(realRel)) {
        return toolErr(res, sid, msgId, `Access denied: path resolves outside the vault: ${relPath}`);
      }
      const resolvedRel = realRel.split(path.sep).join('/');
      if (_isDenied(vault.denyPaths, resolvedRel)) return toolErr(res, sid, msgId, 'Access denied');
      if (!isNoteFile(resolvedRel) && isBinaryReadDenied(vault.denyBinaryPaths, resolvedRel)) return toolErr(res, sid, msgId, `Reading is restricted for '${relPath}'`);
      // Size is checked from stat before the file is read, so an oversized file is never loaded.
      const stat = await fs.stat(realAbs);
      if (!stat.isFile()) return toolErr(res, sid, msgId, `Not a regular file: ${relPath}`);
      if (stat.size > READ_MAX_BYTES) {
        // The file cannot be returned, but the version it is can still be named, for replace-file.
        return toolErr(res, sid, msgId, `File is ${stat.size} bytes, which exceeds the ${READ_MAX_BYTES}-byte read limit: ${relPath} (sha256 ${await hashFile(realAbs)}, Last-Modified ${formatMtime(stat)})`);
      }
      const buffer = await libReadBinaryFile(realAbs);
      // The file can grow between stat and read; the cap is enforced on what was actually read.
      if (buffer.length > READ_MAX_BYTES) {
        return toolErr(res, sid, msgId, `File is ${buffer.length} bytes, which exceeds the ${READ_MAX_BYTES}-byte read limit: ${relPath}`);
      }
      const mimeType = mimeTypeFor(relPath);
      const uri = `file:///${relPath.split('/').map(encodeURIComponent).join('/')}`;
      return sendSse(res, 200, sid, [{ jsonrpc: '2.0', id: msgId, result: { content: [
        { type: 'text', text: `${relPath} (${buffer.length} bytes, ${mimeType})` },
        { type: 'resource', resource: { uri, mimeType, blob: buffer.toString('base64') } },
        // The version that was read, as replace-file takes it: expectedSha256 is the hash of
        // the bytes, expectedMtime the Last-Modified from the stat taken just before the read.
        { type: 'text', text: `sha256: ${createHash('sha256').update(buffer).digest('hex')}` },
        { type: 'text', text: `Last-Modified: ${formatMtime(stat)}` },
      ] } }]);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'delete-file') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (await isFolder(vault, relPath)) return toolErr(res, sid, msgId, FOLDER_REFUSAL(relPath, 'delete'));
    const absPath = path.join(vault.path, relPath);
    try {
      if (args.expectedMtime !== undefined) await assertUnmodified(absPath, args.expectedMtime);
      const permanent = args.permanent === true;
      await libDeleteBinaryFile(absPath, permanent, vault.path);
      return toolOk(res, sid, msgId, permanent ? `Deleted: ${relPath}` : `Moved to trash: ${relPath}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'move-file') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const srcRel = normPath(args.folder, args.filename);
    const dstRel = moveDestination(args);
    if (!srcRel) return toolErr(res, sid, msgId, 'filename is required');
    if (!dstRel) return toolErr(res, sid, msgId, 'newFilename is required');
    if (await isFolder(vault, srcRel)) return toolErr(res, sid, msgId, FOLDER_REFUSAL(srcRel, 'move'));
    // A note moves as move-note moves it, and any other file has its embeds rewritten (see
    // moveBinaryFile). A rename between the two would change what the file is, and what protects it,
    // so it is refused.
    const movingNote = isNoteFile(srcRel);
    if (movingNote !== isNoteFile(dstRel)) {
      return toolErr(res, sid, msgId, 'move-file does not turn a note (.md) into another type of file or the reverse: use move-note to rename it');
    }
    if (_isDenied(vault.denyPaths, srcRel)) return toolErr(res, sid, msgId, 'Access denied: source is restricted');
    if (_isDenied(vault.denyPaths, dstRel)) return toolErr(res, sid, msgId, 'Access denied: destination is restricted');
    if (!movingNote) {
      const escapes = checkBinaryMove(vault.denyBinaryPaths, srcRel, dstRel);
      if (escapes) return toolErr(res, sid, msgId, escapes);
    }
    try {
      if (args.expectedMtime !== undefined) await assertUnmodified(path.join(vault.path, srcRel), args.expectedMtime);
      const move = movingNote ? libMoveNote : libMoveBinaryFile;
      await move(vault.path, path.join(vault.path, srcRel), path.join(vault.path, dstRel), vault.denyPaths);
      return toolOk(res, sid, msgId, `Moved: ${srcRel} → ${dstRel}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'find-backlinks') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    try {
      const results = await libFindBacklinks(vault.path, relPath, vault.denyPaths);
      return toolOk(res, sid, msgId, results.length ? results.join('\n') : 'No backlinks found');
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'resolve-wikilink') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    if (!args.target) return toolErr(res, sid, msgId, 'target is required');
    if (_isDenied(vault.denyPaths, normPath(args.target))) return toolErr(res, sid, msgId, 'Access denied');
    try {
      const results = await libResolveWikilink(vault.path, args.target, vault.denyPaths);
      return toolOk(res, sid, msgId, results.length ? results.join('\n') : `No file resolves wikilink target: ${args.target}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'query-graph') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    if (!args.question) return toolErr(res, sid, msgId, 'question is required');
    try {
      await fs.access(path.join(vault.path, 'graphify-out', 'graph.json'));
    } catch {
      return toolErr(res, sid, msgId, 'graphify-out/graph.json not found. Run graphify --obsidian against this vault.');
    }
    try {
      const output = await runGraphifyQuery(vault.path, args.question);
      return toolOk(res, sid, msgId, output);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'create-folder') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder);
    if (!relPath) return toolErr(res, sid, msgId, 'folder is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    try {
      await fs.mkdir(path.join(vault.path, relPath), { recursive: true });
      return toolOk(res, sid, msgId, `Created directory: ${relPath}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'search-vault') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    if (!args.query) return toolErr(res, sid, msgId, 'query is required');
    const sType = args.searchType || 'content';
    if (!['content', 'filename', 'both'].includes(sType))
      return toolErr(res, sid, msgId, `Invalid searchType: ${sType}`);
    const relScope = args.path ? normPath(args.path) : null;
    if (relScope && _isDenied(vault.denyPaths, relScope)) return toolErr(res, sid, msgId, 'Access denied');
    const scopeDir = relScope ? path.join(vault.path, relScope) : vault.path;
    try {
      const lines = [];
      if (sType === 'content' || sType === 'both') {
        const results = await libSearchContent(vault.path, args.query, scopeDir, vault.denyPaths);
        for (const { path: p, matches } of results)
          for (const { line, text } of matches)
            lines.push(`${p}:${line}: ${text.trim()}`);
      }
      if (sType === 'filename' || sType === 'both') {
        const results = await libSearchFilename(vault.path, args.query, scopeDir, vault.denyPaths);
        for (const p of results) lines.push(p);
      }
      return toolOk(res, sid, msgId, lines.length ? lines.join('\n') : 'No results found');
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && (msg.params?.name === 'add-tags' || msg.params?.name === 'remove-tags')) {
    const isAdd = msg.params.name === 'add-tags';
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const files = Array.isArray(args.files) ? args.files : [];
    const tags  = Array.isArray(args.tags)  ? args.tags  : [];
    if (!files.length) return toolErr(res, sid, msgId, 'files array is required');
    if (!tags.length)  return toolErr(res, sid, msgId, 'tags array is required');
    const location = args.location || 'frontmatter';
    if (args.expectedMtime !== undefined) {
      if (typeof args.expectedMtime !== 'object' || args.expectedMtime === null || Array.isArray(args.expectedMtime))
        return toolErr(res, sid, msgId, 'expectedMtime must be an object mapping vault-relative path to ISO 8601 mtime');
      // Validate every non-denied file's precondition before any file is written,
      // so a batch either applies wholly or not at all. This creates a window between
      // validating file N and writing it where drift can occur (proportional to batch
      // size), which is intentional and consistent with the compare-and-swap design
      // (not a lock). See assertUnmodified() JSDoc: we guard against realistic conflicts
      // (edits seconds/minutes old), not same-instant races.
      for (const file of files) {
        const relPath = normPath(file);
        if (_isDenied(vault.denyPaths, relPath)) continue; // will be skipped below regardless
        const expected = args.expectedMtime[file] ?? args.expectedMtime[relPath];
        if (expected === undefined) return toolErr(res, sid, msgId, `expectedMtime missing for ${relPath}`);
        try {
          await assertUnmodified(path.join(vault.path, relPath), expected);
        } catch (err) {
          return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
        }
      }
    }
    const updated = [], skipped = [];
    for (const file of files) {
      const relPath = normPath(file);
      if (_isDenied(vault.denyPaths, relPath)) { skipped.push(`${relPath} (access denied)`); continue; }
      try {
        let content = await libReadNote(path.join(vault.path, relPath));
        const original = content;
        if (location === 'frontmatter' || location === 'both') {
          content = isAdd ? fmAddTags(content, tags) : fmRemoveTags(content, tags);
        }
        if (location === 'content' || location === 'both') {
          if (isAdd) {
            const body = content.trimEnd();
            const boundary = `(?![a-zA-Z0-9_/\\-])`;
            const toAdd = tags.filter(t => !new RegExp(`(?:^|[ \\t])#${escRe(t)}${boundary}`, 'm').test(body));
            const ending = detectLineEnding(original);
            if (toAdd.length) content = body + ending + toAdd.map(t => `#${t}`).join(' ') + ending;
          } else {
            for (const tag of tags) {
              const esc = escRe(tag);
              const boundary = `(?![a-zA-Z0-9_/\\-])`;
              // Remove at start-of-line (consuming trailing whitespace so no blank gap)
              content = content.replace(new RegExp(`^#${esc}${boundary}[ \\t]*`, 'gm'), '');
              // Remove inline (preceded by whitespace — drop the space too)
              content = content.replace(new RegExp(`[ \\t]#${esc}${boundary}`, 'gm'), '');
            }
          }
        }
        if (content !== original) {
          await libWriteNote(path.join(vault.path, relPath), content);
          updated.push(relPath);
        }
      } catch (err) {
        skipped.push(`${relPath} (${err.message.replaceAll(vault.path + '/', '')})`);
      }
    }
    const parts = [];
    if (updated.length) parts.push(`Updated ${updated.length} note(s): ${updated.join(', ')}`);
    if (skipped.length) parts.push(`Skipped: ${skipped.join(', ')}`);
    return toolOk(res, sid, msgId, parts.join('\n') || 'No changes needed');
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'set-frontmatter-field') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (!args.field) return toolErr(res, sid, msgId, 'field is required');
    if (args.field === 'tags') return toolErr(res, sid, msgId, 'Use add-tags/remove-tags/rename-tag for the tags field');
    if (!FIELD_NAME_RE.test(args.field)) return toolErr(res, sid, msgId, 'field must be a simple key (letters, digits, _, -)');
    if (!['string', 'number', 'boolean'].includes(typeof args.value))
      return toolErr(res, sid, msgId, 'value must be a string, number, or boolean');
    try {
      const absPath = path.join(vault.path, relPath);
      if (args.expectedMtime !== undefined) await assertUnmodified(absPath, args.expectedMtime);
      const content = await libReadNote(absPath);
      const updated = setFrontmatterField(content, args.field, args.value);
      await libWriteNote(absPath, updated);
      return toolOk(res, sid, msgId, `Set ${args.field} on ${relPath}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'remove-frontmatter-field') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    const relPath = normPath(args.folder, args.filename);
    if (!relPath) return toolErr(res, sid, msgId, 'filename is required');
    if (_isDenied(vault.denyPaths, relPath)) return toolErr(res, sid, msgId, 'Access denied');
    if (!args.field) return toolErr(res, sid, msgId, 'field is required');
    if (args.field === 'tags') return toolErr(res, sid, msgId, 'Use add-tags/remove-tags/rename-tag for the tags field');
    if (!FIELD_NAME_RE.test(args.field)) return toolErr(res, sid, msgId, 'field must be a simple key (letters, digits, _, -)');
    try {
      const absPath = path.join(vault.path, relPath);
      if (args.expectedMtime !== undefined) await assertUnmodified(absPath, args.expectedMtime);
      const content = await libReadNote(absPath);
      const updated = removeFrontmatterField(content, args.field);
      if (updated === content) return toolOk(res, sid, msgId, 'No changes needed');
      await libWriteNote(absPath, updated);
      return toolOk(res, sid, msgId, `Removed ${args.field} from ${relPath}`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  if (msg.method === 'tools/call' && msg.params?.name === 'rename-tag') {
    const args = msg.params.arguments ?? {};
    const vault = VAULTS[args.vault];
    if (!vault) return toolErr(res, sid, msgId, `Unknown vault: ${args.vault}`);
    if (!args.oldTag) return toolErr(res, sid, msgId, 'oldTag is required');
    if (!args.newTag) return toolErr(res, sid, msgId, 'newTag is required');
    try {
      let count = 0;
      await libWalkVault(vault.path, async filePath => {
        const rel = path.relative(vault.path, filePath);
        if (_isDenied(vault.denyPaths, rel)) return;
        let content;
        try { content = await libReadNote(filePath); } catch { return; }
        const updated = fmRenameTag(content, args.oldTag, args.newTag);
        if (updated !== content) {
          try { await libWriteNote(filePath, updated); count++; } catch { /* a note that cannot be written is skipped and not counted */ }
        }
      });
      return toolOk(res, sid, msgId, `Renamed tag '${args.oldTag}' → '${args.newTag}' in ${count} note(s)`);
    } catch (err) {
      return toolErr(res, sid, msgId, err.message.replaceAll(vault.path + '/', ''));
    }
  }

  // Every named tool has its own handler above and returns before reaching here.
  if (msg.method === 'tools/call') {
    return toolErr(res, sid, msgId, `Unknown tool: ${msg.params?.name}`);
  }
  return sendSse(res, 200, sid, [{
    jsonrpc: '2.0',
    id: msgId,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  }]);
}

// Runs `graphify query "<question>"` in the given vault's directory. Array-form spawn
// args (no shell) so the question text can never be interpreted as shell syntax or reach
// graphify as anything other than a single literal argument — graphify's own CLI reads
// sys.argv[2] unconditionally as the question (it's a hand-rolled argv parser, not
// argparse, with no '--' end-of-options handling), so there's no separate flag-smuggling
// risk to guard against here; adding a '--' would instead shift the question to the wrong
// argv position and break every real query. Killed (SIGTERM, then SIGKILL after a short
// grace period if still alive) if it runs longer than GRAPHIFY_QUERY_TIMEOUT_MS, so a hung
// query can't hold a request open forever or leak an orphaned process if it ignores SIGTERM.
function runGraphifyQuery(vaultPath, question) {
  return new Promise((resolve, reject) => {
    const child = spawn('graphify', ['query', question], { cwd: vaultPath });
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); }, 2000);
      reject(new Error(`graphify query timed out after ${GRAPHIFY_QUERY_TIMEOUT_MS}ms`));
    }, GRAPHIFY_QUERY_TIMEOUT_MS);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });

    child.on('error', err => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT' ? 'graphify command not found on PATH' : err.message));
    });

    child.on('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`graphify query exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

function handleAuthorize(req, res) {
  req.resume(); // GET requests have no body, but drain anyway for keep-alive hygiene
  const qs          = new URL(req.url, BASE_URL).searchParams;
  const redirectUri = qs.get('redirect_uri');
  const state       = qs.get('state');
  if (!redirectUri) { res.writeHead(400); return res.end('missing redirect_uri'); }

  let dest;
  try { dest = new URL(redirectUri); } catch {
    res.writeHead(400); return res.end('invalid redirect_uri');
  }

  // Only redirect to loopback — the only legitimate client is Claude Code,
  // which always uses a local callback server.
  if (!LOOPBACK.has(dest.hostname)) {
    res.writeHead(400); return res.end('redirect_uri must target localhost');
  }

  // PKCE is not enforced; code is a fixed placeholder since token exchange is also a no-op.
  dest.searchParams.set('code', 'public-auth-code');
  if (state) dest.searchParams.set('state', state.slice(0, 512));

  res.writeHead(302, { Location: dest.toString() });
  res.end();
}

// ── start ──────────────────────────────────────────────────────────────────

/**
 * Creates the staging folder, checks (after resolving symbolic links) that it is not inside a
 * vault, and removes stale staging files left by an earlier run. Exits if it cannot be used.
 * The one exception: if the default folder cannot be created at all, uploads are switched off
 * (UPLOADS_UNAVAILABLE) and the server starts without them.
 */
async function prepareStagingDir() {
  const realOrResolved = async (p) => fs.realpath(p).catch(() => path.resolve(p));
  try {
    try {
      await fs.mkdir(CONFIGURED_UPLOAD_TEMP_DIR, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (!UPLOAD_TEMP_DIR_IS_DEFAULT || !['ENOENT', 'ENOTDIR', 'EROFS', 'EACCES', 'EPERM'].includes(err.code)) throw err;
      UPLOADS_UNAVAILABLE = `the default staging folder ${CONFIGURED_UPLOAD_TEMP_DIR} cannot be created (${err.code}). Set "uploadTempDir" in the config file to a writable folder, such as a mounted volume, to enable uploads`;
      logErr(`Uploads are disabled: ${UPLOADS_UNAVAILABLE}`);
      return;
    }
    // A symbolic link at the default location can only be someone else's doing, since the owner
    // never put it there. A configured folder may legitimately be a link, and is resolved once.
    if (UPLOAD_TEMP_DIR_IS_DEFAULT && (await fs.lstat(CONFIGURED_UPLOAD_TEMP_DIR)).isSymbolicLink()) {
      throw new Error('it is a symbolic link, which the default location must not be. Choose a folder of your own with "uploadTempDir"');
    }
    const realStaging = await fs.realpath(CONFIGURED_UPLOAD_TEMP_DIR);
    // mkdir's mode only applies to a folder it creates. A folder that already existed, in a
    // shared temporary directory for example, may belong to someone else or be open to them,
    // and whoever controls it could swap a file between its hash check and its placement.
    const stat = await fs.stat(realStaging);
    const ownerProblem = checkStagingDirOwner(stat, process.getuid?.());
    if (ownerProblem) throw new Error(`it ${ownerProblem}. Choose a folder of your own with "uploadTempDir"`);
    if (stat.mode & 0o077) {
      await fs.chmod(realStaging, 0o700);
      log(`restricted the permissions of ${realStaging} to its owner`);
    }
    const problem = checkStagingDir(
      realStaging,
      await Promise.all(Object.values(VAULTS).map(v => realOrResolved(v.path))),
    );
    if (problem) throw new Error(`it ${problem}`);
    UPLOAD_TEMP_DIR = realStaging;
    const removed = await sweepStaging(UPLOAD_TEMP_DIR);
    if (removed) log(`removed ${removed} stale upload file(s) from ${UPLOAD_TEMP_DIR}`);
  } catch (err) {
    logErr(`Cannot use "uploadTempDir" ${CONFIGURED_UPLOAD_TEMP_DIR}: ${err.message}`);
    process.exit(1);
  }
}
await prepareStagingDir();

// ── .trash purge ───────────────────────────────────────────────────────────

const TRASH_PURGE_FIRST_RUN_MS = 1000;
const TRASH_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

let trashPurgeRunning = false;

/**
 * Empties each vault's .trash of what has been there longer than the vault's trashRetentionDays
 * (see purgeVaults). A run that starts while the last is still going is skipped.
 * @returns {Promise<void>}
 */
async function purgeAllTrash() {
  if (trashPurgeRunning) return;
  trashPurgeRunning = true;
  try {
    await purgeVaults(VAULTS, { audit, log, logErr });
  } finally {
    trashPurgeRunning = false;
  }
}

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  const runPurge = () => purgeAllTrash().catch(err => logErr(`trash purge failed: ${err.message}`));
  setTimeout(runPurge, TRASH_PURGE_FIRST_RUN_MS).unref();
  setInterval(runPurge, TRASH_PURGE_INTERVAL_MS).unref();
  audit('start', {
    version: SERVER_VERSION, listen: `${LISTEN_HOST}:${LISTEN_PORT}`,
    auth: AUTH ? 'on' : 'off', logfile: LOG_FILE ? 'yes' : 'no',
  });
  log(`obsidian-mcp server listening on ${LISTEN_HOST}:${LISTEN_PORT}`);
  if (AUTH) {
    log(`authentication on: issuer ${AUTH.issuer}, audience ${AUTH.audience}, ${AUTH.users.size} user(s), ${AUTH.readOnlyUsers.size} read-only`);
    // Not waited for: the issuer may come up after this server. Requests that arrive while
    // its keys cannot be read are answered 503.
    AUTH_KEYS.prefetch().then((ok) => {
      if (!ok) logErr(`WARNING: the key endpoint ${AUTH.jwksUri} could not be read: ${AUTH_KEYS.lastError?.message}. Requests are refused until it can.`);
    });
  } else {
    log('authentication off: any client that can reach this server can use it');
  }
});
