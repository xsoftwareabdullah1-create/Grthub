const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(process.env.GRTHUB_DATA_DIR || path.join(os.homedir(), ".grthub"), "repositories");

async function git(args, options = {}) {
  return execFileAsync("git", args, { ...options, maxBuffer: 2 * 1024 * 1024 });
}

async function createBareRepository(id, name, description) {
  await fs.mkdir(ROOT, { recursive: true });
  const bareDir = path.join(ROOT, String(id) + ".git");
  await git(["init", "--bare", "--initial-branch=main", bareDir]);
  await git(["--git-dir", bareDir, "config", "http.receivepack", "false"]);
  await git(["--git-dir", bareDir, "config", "core.repositoryformatversion", "0"]);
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

function handleGitHttp(req, res, repositoryId, suffix) {
  const gitPath = "/" + repositoryId + ".git/" + suffix;
  const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "";
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: ROOT,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: gitPath,
      REQUEST_METHOD: req.method,
      QUERY_STRING: query,
      CONTENT_TYPE: req.headers["content-type"] || "",
      CONTENT_LENGTH: req.headers["content-length"] || "",
      SERVER_PROTOCOL: req.httpVersion === "2.0" ? "HTTP/2" : "HTTP/" + req.httpVersion,
      SERVER_NAME: req.headers.host || "localhost",
      SERVER_PORT: String(req.socket.localPort || 443),
      REMOTE_ADDR: req.socket.remoteAddress || "",
      REMOTE_USER: ""
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let headerBuffer = Buffer.alloc(0);
  let headersSent = false;
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString().slice(0, 2000); });
  child.stdout.on("data", chunk => {
    if (headersSent) return res.write(chunk);
    headerBuffer = Buffer.concat([headerBuffer, chunk]);
    const boundary = headerBuffer.indexOf("\r\n\r\n");
    const alternate = headerBuffer.indexOf("\n\n");
    const split = boundary >= 0 ? boundary : alternate;
    if (split < 0) return;
    const separatorLength = boundary >= 0 ? 4 : 2;
    const headerText = headerBuffer.subarray(0, split).toString("utf8");
    for (const line of headerText.split(/\r?\n/)) {
      const index = line.indexOf(":");
      if (index > 0) {
        const key = line.slice(0, index).trim().toLowerCase();
        const value = line.slice(index + 1).trim();
        if (key === "status") res.status(Number(value.split(" ")[0]) || 200);
        else if (key === "content-type" || key === "cache-control" || key === "expires" || key === "pragma") res.setHeader(key, value);
      }
    }
    headersSent = true;
    const body = headerBuffer.subarray(split + separatorLength);
    if (body.length) res.write(body);
    headerBuffer = null;
  });
  child.on("error", () => { if (!res.headersSent) res.status(500).end("Git backend unavailable"); });
  child.on("close", code => {
    if (!headersSent) {
      if (!res.headersSent) res.status(code === 0 ? 200 : 502).end(code === 0 ? "" : "Git backend failed");
    } else if (!res.writableEnded) res.end();
    if (code !== 0) console.error("git-http-backend failed:", stderr.slice(0, 1000));
  });
  req.pipe(child.stdin);
  req.on("aborted", () => child.kill());
}

module.exports = { createBareRepository, handleGitHttp };
