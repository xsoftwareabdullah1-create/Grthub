const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(process.env.GRTHUB_DATA_DIR || path.join(os.homedir(), ".grthub"), "repositories");

async function git(args, options = {}) {
  return execFileAsync("git", args, { ...options, maxBuffer: 8 * 1024 * 1024 });
}

function repositoryPath(id) {
  if (!/^\d+$/.test(String(id))) throw new Error("Invalid repository id");
  return path.join(ROOT, String(id) + ".git");
}

async function createBareRepository(id, name, description) {
  await fs.mkdir(ROOT, { recursive: true });
  const bareDir = repositoryPath(id);
  await git(["init", "--bare", "--initial-branch=main", bareDir]);
  await git(["--git-dir", bareDir, "config", "http.receivepack", "false"]);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "grthub-seed-"));
  try {
    await git(["init", "--initial-branch=main"], { cwd: workDir });
    await fs.writeFile(path.join(workDir, "README.md"), "# " + name + "\n\n" + (description || "") + "\n");
    await git(["add", "README.md"], { cwd: workDir });
    await git(["-c", "user.name=Grthub", "-c", "user.email=noreply@grthub.local", "commit", "-m", "Initial commit"], { cwd: workDir });
    await git(["--git-dir", bareDir, "fetch", workDir, "main:refs/heads/main"]);
    await git(["--git-dir", bareDir, "symbolic-ref", "HEAD", "refs/heads/main"]);
  } catch (error) {
    await fs.rm(bareDir, { recursive: true, force: true });
    throw error;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
  return bareDir;
}

async function listBranches(id) {
  const { stdout } = await git(["--git-dir", repositoryPath(id), "for-each-ref", "--format=%(refname:short)%09%(objectname)%09%(HEAD)", "refs/heads"]);
  return stdout.trim().split("\n").filter(Boolean).map(line => {
    const [name, commit, current] = line.split("\t");
    return { name, commit, current: current === "*" };
  });
}

async function listCommits(id, branch = "main", limit = 50) {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || branch.includes("..") || branch.startsWith("-")) throw new Error("Invalid branch name");
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
  const { stdout } = await git(["--git-dir", repositoryPath(id), "log", branch, "-n", String(safeLimit), "--format=%H%x09%h%x09%an%x09%aI%x09%s"]);
  return stdout.trim().split("\n").filter(Boolean).map(line => {
    const [hash, shortHash, author, date, ...subject] = line.split("\t");
    return { hash, shortHash, author, date, message: subject.join("\t") };
  });
}

function handleGitHttp(req, res, repositoryId, suffix, authenticatedUser) {
  const chunks = [];
  const maxBodyBytes = 100 * 1024 * 1024;
  let bodyBytes = 0, tooLarge = false, child = null;
  req.on("data", chunk => {
    bodyBytes += chunk.length;
    if (bodyBytes > maxBodyBytes) {
      tooLarge = true;
      chunks.length = 0;
      if (!res.headersSent) res.status(413).end("Git request exceeds 100 MB limit");
      return;
    }
    if (!tooLarge) chunks.push(chunk);
  });
  req.on("aborted", () => { if (child) child.kill(); });
  req.on("end", () => {
    if (tooLarge || res.writableEnded) return;
    const body = Buffer.concat(chunks);
    if (process.env.GRTHUB_DEBUG_GIT) console.log("Git CGI request", req.method, suffix, "bytes", body.length, "type", req.headers["content-type"]);
    const gitPath = "/" + repositoryId + ".git/" + suffix;
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "";
    const env = {
      ...process.env,
      GIT_PROJECT_ROOT: ROOT,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: gitPath,
      REQUEST_METHOD: req.method,
      QUERY_STRING: query,
      CONTENT_TYPE: req.headers["content-type"] || "",
      CONTENT_LENGTH: String(body.length),
      SERVER_PROTOCOL: "HTTP/" + req.httpVersion,
      SERVER_NAME: req.headers.host || "localhost",
      SERVER_PORT: String(req.socket.localPort || 443),
      REMOTE_ADDR: req.socket.remoteAddress || "",
      REMOTE_USER: authenticatedUser ? String(authenticatedUser.id) : ""
    };
    if (req.headers["git-protocol"]) env.HTTP_GIT_PROTOCOL = req.headers["git-protocol"];
    if (authenticatedUser) {
      env.GIT_CONFIG_COUNT = "1";
      env.GIT_CONFIG_KEY_0 = "http.receivepack";
      env.GIT_CONFIG_VALUE_0 = "true";
    }
    child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let headerBuffer = Buffer.alloc(0), headersSent = false, stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.stdout.on("data", chunk => {
      if (headersSent) return res.write(chunk);
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const crlf = headerBuffer.indexOf("\r\n\r\n");
      const lf = headerBuffer.indexOf("\n\n");
      const split = crlf >= 0 ? crlf : lf;
      if (split < 0) return;
      const separatorLength = crlf >= 0 ? 4 : 2;
      const headerText = headerBuffer.subarray(0, split).toString("utf8");
      for (const line of headerText.split(/\r?\n/)) {
        const index = line.indexOf(":");
        if (index <= 0) continue;
        const key = line.slice(0, index).trim().toLowerCase();
        const value = line.slice(index + 1).trim();
        if (key === "status") res.status(Number(value.split(" ")[0]) || 200);
        else if (["content-type", "cache-control", "expires", "pragma"].includes(key)) res.setHeader(key, value);
      }
      headersSent = true;
      const responseBody = headerBuffer.subarray(split + separatorLength);
      if (responseBody.length) res.write(responseBody);
      headerBuffer = null;
    });
    child.on("error", () => { if (!res.headersSent) res.status(500).end("Git backend unavailable"); });
    child.on("close", code => {
      if (process.env.GRTHUB_DEBUG_GIT) console.log("Git CGI closed", suffix, code, stderr);
      if (!headersSent && !res.headersSent) res.status(code === 0 ? 200 : 502).end(code === 0 ? "" : "Git backend failed");
      else if (!res.writableEnded) res.end();
      if (code !== 0) console.error("git-http-backend failed:", stderr);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(body);
    res.on("close", () => { if (!res.writableEnded && child) child.kill(); });
  });
}

module.exports = { createBareRepository, listBranches, listCommits, handleGitHttp };
