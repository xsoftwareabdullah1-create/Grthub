const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

test("creates a bare repository with a readable initial commit", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "grthub-test-"));
  process.env.GRTHUB_DATA_DIR = root;
  const { createBareRepository } = require("../git-store");
  const bare = await createBareRepository(42, "sample-project", "A test repository");
  assert.equal(execFileSync("git", ["--git-dir", bare, "rev-parse", "--is-bare-repository"], { encoding: "utf8" }).trim(), "true");
  assert.match(execFileSync("git", ["--git-dir", bare, "config", "--get", "http.receivepack"], { encoding: "utf8" }).trim(), /false/);
  const cloneDir = path.join(root, "clone");
  execFileSync("git", ["clone", bare, cloneDir], { stdio: "pipe" });
  const readme = await fs.readFile(path.join(cloneDir, "README.md"), "utf8");
  assert.match(readme, /# sample-project/);
  assert.match(readme, /A test repository/);
  await fs.rm(root, { recursive: true, force: true });
});
