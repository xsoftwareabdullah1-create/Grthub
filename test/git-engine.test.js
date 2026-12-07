const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

test("supports clone, commits, branches, push and pull using Git", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "grthub-git-test-"));
  process.env.GRTHUB_DATA_DIR = root;
  const { createBareRepository, listBranches, listCommits } = require("../git-store");
  const bare = await createBareRepository(91, "engine-check", "Git engine test");
  const clone = path.join(root, "working-copy");
  const run = (args) => execFileSync("git", args, { cwd: clone, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    execFileSync("git", ["clone", bare, clone], { stdio: "pipe" });
    await fs.writeFile(path.join(clone, "feature.txt"), "first version\n");
    run(["add", "feature.txt"]);
    run(["-c", "user.name=Test User", "-c", "user.email=test@example.invalid", "commit", "-m", "Add feature"]);
    run(["switch", "-c", "feature/demo"]);
    await fs.writeFile(path.join(clone, "feature.txt"), "second version\n");
    run(["add", "feature.txt"]);
    run(["-c", "user.name=Test User", "-c", "user.email=test@example.invalid", "commit", "-m", "Update feature"]);
    run(["push", "-u", "origin", "feature/demo"]);
    const branches = await listBranches(91);
    assert.deepEqual(branches.map(branch => branch.name).sort(), ["feature/demo", "main"]);
    const commits = await listCommits(91, "feature/demo", 10);
    assert.equal(commits[0].message, "Update feature");
    assert.equal(commits[1].message, "Add feature");
    run(["switch", "main"]);
    run(["pull", "origin", "feature/demo"]);
    assert.equal((await fs.readFile(path.join(clone, "feature.txt"), "utf8")), "second version\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
