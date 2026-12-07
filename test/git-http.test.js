const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFileSync } = require("node:child_process");

test("Git smart HTTP supports real HTTP clone, branch push and pull", { timeout: 90000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "grthub-http-test-"));
  process.env.GRTHUB_DATA_DIR = root;
  process.env.GRTHUB_DEBUG_GIT = "1";
  const { createBareRepository, handleGitHttp } = require("../git-store");
  const bare = await createBareRepository(77, "http-engine", "HTTP Git test");
  const server = http.createServer((req, res) => {
    console.log("Git HTTP incoming", req.method, req.url, req.headers["content-type"], req.headers["content-length"], req.headers["transfer-encoding"]);
    const match = req.url.match(/^\/git\/77\.git\/(.+?)(?:\?.*)?$/);
    if (!match) return res.writeHead(404).end();
    const suffix = match[1].split("?")[0];
    const authenticated = suffix === "git-receive-pack" || (suffix === "info/refs" && req.url.includes("service=git-receive-pack"));
    handleGitHttp(req, res, 77, suffix, authenticated ? { id: 1 } : null);
  });
  const run = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  let cloneA, cloneB;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/git/77.git";
    const discovery = await fetch(url + "/info/refs?service=git-upload-pack", { signal: AbortSignal.timeout(5000) });
    console.log("Git discovery status:", discovery.status, "content-type:", discovery.headers.get("content-type"));
    assert.equal(discovery.status, 200);
    cloneA = path.join(root, "clone-a");
    cloneB = path.join(root, "clone-b");
    execFileSync("git", ["clone", url, cloneA], { stdio: "pipe", timeout: 15000 });
    await fs.writeFile(path.join(cloneA, "web.txt"), "from clone A\n");
    run(cloneA, ["add", "web.txt"]);
    run(cloneA, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "HTTP commit"]);
    run(cloneA, ["switch", "-c", "web-feature"]);
    run(cloneA, ["push", "-u", "origin", "web-feature"]);
    execFileSync("git", ["clone", url, cloneB], { stdio: "pipe", timeout: 15000 });
    run(cloneB, ["fetch", "origin"]);
    run(cloneB, ["switch", "-c", "web-feature", "--track", "origin/web-feature"]);
    assert.equal(await fs.readFile(path.join(cloneB, "web.txt"), "utf8"), "from clone A\n");
    await fs.writeFile(path.join(cloneB, "web.txt"), "updated from clone B\n");
    run(cloneB, ["add", "web.txt"]);
    run(cloneB, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Second HTTP commit"]);
    run(cloneB, ["push"]);
    run(cloneA, ["pull"]);
    assert.equal(await fs.readFile(path.join(cloneA, "web.txt"), "utf8"), "updated from clone B\n");
    assert.ok((await fs.stat(bare)).isDirectory());
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
