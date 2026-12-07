const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

test("native Grthub VCS creates commits, snapshots, branches and rejects stale pushes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "grthub-vcs-test-"));
  process.env.GRTHUB_DATA_DIR = root;
  const vcs = require("../vcs-store");
  try {
    const initial = await vcs.createRepository(19, "demo", "Native engine");
    const createdBranch = await vcs.createBranch(19, "feature/first", "main");
    assert.equal(createdBranch.commit, initial);
    await assert.rejects(vcs.createBranch(19, "feature/first", "main"), error => error.code === "BRANCH_EXISTS");
    const first = await vcs.getSnapshot(19, "main");
    assert.equal(first.head, initial);
    assert.match(first.files.find(f => f.path === "README.md").content, /# demo/);
    const pushed = await vcs.pushSnapshot(19, "main", [
      { path: "README.md", content: "# demo\nupdated\n" },
      { path: "src/main.js", content: "console.log('Grthub');\n" }
    ], initial, "Add source", "tester");
    assert.notEqual(pushed.head, initial);
    const next = await vcs.getSnapshot(19, "main");
    assert.equal(next.files.length, 2);
    assert.equal(next.files.find(f => f.path === "src/main.js").content, "console.log('Grthub');\n");
    await assert.rejects(
      vcs.pushSnapshot(19, "main", [{ path: "x.txt", content: "stale" }], initial, "Stale write", "tester"),
      error => error.code === "CONFLICT"
    );
    const commits = await vcs.listCommits(19, "main", 10);
    assert.deepEqual(commits.map(c => c.message), ["Add source", "Initial commit"]);
    await vcs.pushSnapshot(19, "feature/demo", [{ path: "feature.txt", content: "branch content" }], null, "Start feature", "tester");
    assert.deepEqual((await vcs.listBranches(19)).map(b => b.name), ["feature/demo", "feature/first", "main"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
