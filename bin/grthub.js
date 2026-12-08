#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');

const CONFIG_DIR = path.join(os.homedir(), '.grthub');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const STATE_DIR = '.grthub';
const SKIP_DIRS = new Set(['.git', '.grthub', 'node_modules']);

async function readConfig() {
  try { return JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
async function saveConfig(config) {
  await fs.mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await fs.writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
  await fs.chmod(CONFIG_FILE, 0o600);
}
function hiddenInput(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      reject(new Error('Password prompt needs an interactive terminal. Set GRTHUB_PASSWORD instead.'));
      return;
    }
    process.stdout.write(prompt);
    let value = '';
    const previousRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    const onData = chunk => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\u0003') {
          cleanup();
          reject(new Error('Cancelled.'));
          return;
        }
        if (char === '\r' || char === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          process.stdout.write('\b \b');
        } else if (char >= ' ') {
          value += char;
          process.stdout.write('*');
        }
      }
    };
    function cleanup() {
      input.removeListener('data', onData);
      input.setRawMode(previousRaw);
      input.pause();
    }
    input.on('data', onData);
  });
}
function apiUrl(config, route) {
  if (!config.api) throw new Error('Run "grthub login <api-url> <username>" first.');
  return config.api.replace(/\/$/, '') + route;
}
async function request(config, route, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (config.cookie) headers.Cookie = config.cookie;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(apiUrl(config, route), { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Request failed with HTTP ' + response.status);
  return body;
}
async function loadState(cwd = process.cwd()) {
  const file = path.join(cwd, STATE_DIR, 'state.json');
  try { return { state: JSON.parse(await fs.readFile(file, 'utf8')), file }; }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('This folder is not a Grthub clone. Run "grthub clone owner/repo" first.');
    throw error;
  }
}
async function saveState(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}
function safeTarget(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.startsWith('/') || relative.includes('\\') ||
      relative.split('/').some(part => !part || part === '.' || part === '..') || ['.grthub', '.git'].includes(relative.split('/')[0])) {
    throw new Error('Server returned an unsafe file path.');
  }
  const target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('File path escapes clone directory.');
  return target;
}
async function writeSnapshot(root, snapshot, oldFiles = []) {
  const nextFiles = new Set(snapshot.files.map(file => file.path));
  for (const oldPath of oldFiles) {
    if (!nextFiles.has(oldPath)) {
      const target = safeTarget(root, oldPath);
      await fs.rm(target, { force: true });
    }
  }
  for (const file of snapshot.files) {
    const target = safeTarget(root, file.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content);
  }
}
async function collectFiles(root, current = root, result = []) {
  for (const entry of await fs.readdir(current, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) await collectFiles(root, full, result);
    else if (entry.isFile()) {
      const relative = path.relative(root, full).split(path.sep).join('/');
      const stat = await fs.stat(full);
      if (stat.size > 1024 * 1024) throw new Error(relative + ' exceeds the 1 MB per-file limit.');
      result.push({ path: relative, content: await fs.readFile(full, 'utf8') });
      if (result.length > 5000) throw new Error('Clone contains more than 5000 files.');
    }
  }
  return result;
}
function parseRemote(remote) {
  const parts = String(remote || '').split('/');
  if (parts.length !== 2 || !parts.every(Boolean)) throw new Error('Remote must use owner/repository format.');
  return parts.map(encodeURIComponent);
}
function help() {
  console.log(`Grthub native client — no Git executable or GitHub API required

Commands:
  grthub login <api-url> <username>   Sign in to a Grthub server
  grthub clone <owner/repo> [folder]  Download a repository snapshot
  grthub pull                         Update the current clone
  grthub push [-m message]            Push local files as a new commit
  grthub branch list                  List branches
  grthub branch create <name>         Create a branch from the current branch
  grthub branch checkout <name>       Switch the working copy to a branch
  grthub status                       Show clone and commit information
  grthub logout                       Remove the saved session

The client uses Grthub's native snapshot protocol. It does not invoke Git.`);
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') return help();

  const config = await readConfig();
  if (command === 'login') {
    const [api, username] = args;
    if (!api || !username || !/^https?:\/\//i.test(api)) throw new Error('Usage: grthub login https://server.example username');
    const password = process.env.GRTHUB_PASSWORD || await hiddenInput('Password: ');
    const response = await fetch(api.replace(/\/$/, '') + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: username, password })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Login failed.');
    const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || ''];
    const session = cookies.map(value => value.split(';')[0]).find(value => value.startsWith('grthub_session='));
    if (!session) throw new Error('Server did not return a session cookie.');
    await saveConfig({ api: api.replace(/\/$/, ''), cookie: session, username: body.user.username });
    console.log('Signed in as ' + body.user.username + '. Session saved with owner-only file permissions.');
    return;
  }
  if (command === 'logout') {
    await saveConfig({});
    console.log('Local Grthub session removed.');
    return;
  }
  if (command === 'clone') {
    const [remote, folder = remote && remote.split('/')[1], ...flags] = args;
    const [owner, name] = parseRemote(remote);
    const branchIndex = flags.indexOf('--branch');
    const branch = branchIndex >= 0 ? flags[branchIndex + 1] : 'main';
    if (!folder) throw new Error('Usage: grthub clone owner/repo [folder] [--branch name]');
    const snapshot = await request(config, '/api/vcs/' + owner + '/' + name + '/snapshot?branch=' + encodeURIComponent(branch));
    const root = path.resolve(folder);
    await fs.mkdir(root, { recursive: true });
    const existing = await fs.readdir(root);
    if (existing.length) throw new Error('Target folder must be empty.');
    await writeSnapshot(root, snapshot);
    const state = { remote, branch, head: snapshot.head, files: snapshot.files.map(file => file.path), api: config.api, username: config.username };
    await saveState(path.join(root, STATE_DIR, 'state.json'), state);
    console.log('Cloned ' + remote + ' (' + branch + ') at ' + snapshot.head.slice(0, 12));
    return;
  }
  if (command === 'pull') {
    const { state, file } = await loadState();
    const snapshot = await request(config, '/api/vcs/' + parseRemote(state.remote).join('/') + '/snapshot?branch=' + encodeURIComponent(state.branch));
    await writeSnapshot(process.cwd(), snapshot, state.files || []);
    state.head = snapshot.head;
    state.files = snapshot.files.map(item => item.path);
    await saveState(file, state);
    console.log('Updated to ' + snapshot.head.slice(0, 12));
    return;
  }
  if (command === 'push') {
    const { state, file } = await loadState();
    const messageIndex = args.indexOf('-m');
    const message = messageIndex >= 0 ? args.slice(messageIndex + 1).join(' ') : 'Update files';
    const files = await collectFiles(process.cwd());
    const [owner, name] = parseRemote(state.remote);
    const result = await request(config, '/api/vcs/' + owner + '/' + name + '/push', {
      method: 'POST', body: JSON.stringify({ branch: state.branch, parent: state.head, message, files })
    });
    state.head = result.head;
    state.files = files.map(item => item.path);
    await saveState(file, state);
    console.log('Pushed commit ' + result.head.slice(0, 12));
    return;
  }
  if (command === 'branch') {
    const { state } = await loadState();
    const [action, branchName] = args;
    const [owner, name] = parseRemote(state.remote);
    const route = '/api/vcs/' + owner + '/' + name + '/branches';
    if (action === 'list') {
      const result = await request(config, route);
      for (const branch of result.branches) console.log((branch.name === state.branch ? '* ' : '  ') + branch.name + ' ' + branch.commit.slice(0, 12));
      return;
    }
    if (action === 'create' && branchName) {
      const result = await request(config, route, { method: 'POST', body: JSON.stringify({ name: branchName, from: state.branch }) });
      console.log('Created branch ' + result.branch.name + ' at ' + result.branch.commit.slice(0, 12));
      return;
    }
    if (action === 'checkout' && branchName) {
      const snapshot = await request(config, '/api/vcs/' + owner + '/' + name + '/snapshot?branch=' + encodeURIComponent(branchName));
      await writeSnapshot(process.cwd(), snapshot, state.files || []);
      state.branch = branchName;
      state.head = snapshot.head;
      state.files = snapshot.files.map(item => item.path);
      const loaded = await loadState();
      await saveState(loaded.file, state);
      console.log('Switched to ' + branchName + ' at ' + snapshot.head.slice(0, 12));
      return;
    }
    throw new Error('Usage: grthub branch list | grthub branch create <name> | grthub branch checkout <name>');
  }
  if (command === 'status') {
    const { state } = await loadState();
    console.log(state.remote + ' [' + state.branch + ']');
    console.log('HEAD ' + state.head);
    console.log((state.files || []).length + ' tracked files');
    return;
  }
  throw new Error('Unknown command: ' + command);
}
main().catch(error => {
  console.error('grthub: ' + error.message);
  process.exitCode = 1;
});
