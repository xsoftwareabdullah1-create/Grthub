const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const ROOT = path.resolve(process.env.GRTHUB_DATA_DIR || path.join(os.homedir(), ".grthub"), "vcs");
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const safeBranch = (name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) && !name.includes("..") && !name.endsWith("/") && !name.includes("//");

function repoPath(id) {
  if (!/^\d+$/.test(String(id))) throw new Error("Invalid repository id");
  return path.join(ROOT, String(id));
}
async function putObject(base, type, value) {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const id = hash(Buffer.concat([Buffer.from(type + "\0"), payload]));
  const dir = path.join(base, "objects", id.slice(0, 2));
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, id.slice(2));
  try { await fs.writeFile(target, payload, { flag: "wx" }); } catch (e) { if (e.code !== "EEXIST") throw e; }
  return id;
}
async function getObject(base, id) {
  if (!/^[a-f0-9]{64}$/.test(String(id))) throw new Error("Invalid object id");
  return fs.readFile(path.join(base, "objects", id.slice(0, 2), id.slice(2)));
}
async function readJson(base, id) {
  const raw = await getObject(base, id);
  return JSON.parse(raw.toString("utf8"));
}
async function writeRef(base, branch, commit) {
  if (!safeBranch(branch)) throw new Error("Invalid branch name");
  const refs = path.join(base, "refs");
  await fs.mkdir(refs, { recursive: true });
  const target = path.join(refs, branch + ".json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = target + "." + crypto.randomBytes(6).toString("hex") + ".tmp";
  await fs.writeFile(temp, JSON.stringify({ commit }), { mode: 0o600 });
  await fs.rename(temp, target);
}
async function readRef(base, branch) {
  if (!safeBranch(branch)) throw new Error("Invalid branch name");
  try { return JSON.parse(await fs.readFile(path.join(base, "refs", branch + ".json"), "utf8")).commit; }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
function normalizeFiles(files) {
  if (!Array.isArray(files) || files.length > 5000) throw new Error("Files must be an array with at most 5000 entries");
  const seen = new Set();
  return files.map((file) => {
    const filePath = String(file && file.path || "");
    const content = String((file && file.content) ?? "");
    if (!filePath || filePath.length > 500 || filePath.startsWith("/") || filePath.includes("\\") ||
      filePath.split("/").some(part => !part || part === "." || part === "..") || Buffer.byteLength(content) > 1024 * 1024) {
      throw new Error("Invalid file path or file exceeds the 1 MB per-file limit");
    }
    if (seen.has(filePath)) throw new Error("Duplicate file path: " + filePath);
    seen.add(filePath);
    return { path: filePath, content };
  }).sort((a,b) => a.path.localeCompare(b.path));
}
async function createCommit(base, files, parent, message, author) {
  const normalized = normalizeFiles(files);
  const entries = [];
  for (const file of normalized) {
    const blob = await putObject(base, "blob", Buffer.from(file.content, "utf8"));
    entries.push({ path: file.path, blob, size: Buffer.byteLength(file.content) });
  }
  const tree = await putObject(base, "tree", Buffer.from(JSON.stringify(entries)));
  const commitData = { version: 1, tree, parent: parent || null, message: String(message || "Update files").slice(0, 200), author: String(author || "Grthub user").slice(0, 80), createdAt: new Date().toISOString() };
  return putObject(base, "commit", Buffer.from(JSON.stringify(commitData)));
}
async function createRepository(id, name, description) {
  const base = repoPath(id);
  await fs.mkdir(path.join(base, "objects"), { recursive: true });
  try {
    const commit = await createCommit(base, [{ path: "README.md", content: "# " + name + "\n\n" + (description || "") + "\n" }], null, "Initial commit", "Grthub");
    await writeRef(base, "main", commit);
    return commit;
  } catch (error) {
    await fs.rm(base, { recursive: true, force: true });
    throw error;
  }
}
async function getSnapshot(id, branch = "main") {
  const base = repoPath(id);
  const commitId = await readRef(base, branch);
  if (!commitId) return null;
  const commit = await readJson(base, commitId);
  const entries = await readJson(base, commit.tree);
  const files = [];
  for (const entry of entries) files.push({ path: entry.path, content: (await getObject(base, entry.blob)).toString("utf8") });
  return { branch, head: commitId, commit, files };
}
async function pushSnapshot(id, branch, files, parent, message, author) {
  if (!safeBranch(branch)) throw new Error("Invalid branch name");
  const base = repoPath(id);
  const current = await readRef(base, branch);
  if (current !== (parent || null)) {
    const error = new Error("Branch has changed; pull the latest snapshot before pushing");
    error.code = "CONFLICT";
    error.current = current;
    throw error;
  }
  const commit = await createCommit(base, files, current, message, author);
  await writeRef(base, branch, commit);
  return { branch, head: commit, parent: current };
}
async function listBranches(id) {
  const base = repoPath(id), refsRoot = path.join(base, "refs"), files = [];
  async function walk(dir, prefix = "") {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (e) { if (e.code === "ENOENT") return; throw e; }
    for (const entry of entries) {
      const relative = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relative);
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(relative.slice(0, -5));
    }
  }
  await walk(refsRoot);
  const result = [];
  for (const branch of files) {
    const head = await readRef(base, branch);
    if (head) result.push({ name: branch, commit: head, current: branch === "main" });
  }
  return result.sort((a,b) => a.name.localeCompare(b.name));
}
async function listCommits(id, branch = "main", limit = 50) {
  const base = repoPath(id), result = [];
  let cursor = await readRef(base, branch);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
  while (cursor && result.length < safeLimit) {
    const commit = await readJson(base, cursor);
    result.push({ hash: cursor, shortHash: cursor.slice(0, 12), author: commit.author, date: commit.createdAt, message: commit.message });
    cursor = commit.parent;
  }
  return result;
}
async function createBranch(id, name, from = "main") {
  if (!safeBranch(name)) throw new Error("Invalid branch name");
  const base = repoPath(id);
  if (await readRef(base, name)) {
    const error = new Error("Branch already exists");
    error.code = "BRANCH_EXISTS";
    throw error;
  }
  const commit = await readRef(base, from);
  if (!commit) throw new Error("Source branch not found");
  await writeRef(base, name, commit);
  return { name, commit };
}
module.exports = { createRepository, getSnapshot, pushSnapshot, listBranches, listCommits, createBranch };
