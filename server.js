require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");
const path = require("path");
const { createBareRepository, listBranches, listCommits, handleGitHttp } = require("./git-store");

const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined });
const PORT = Number(process.env.PORT || 3000);

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  store: new PgSession({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "development-only-change-this-secret",
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 1000 * 60 * 60 * 24 * 7 }
}));
app.use("/api", rateLimit({ windowMs: 15 * 60 * 1000, limit: 180, standardHeaders: "draft-7", legacyHeaders: false }));
app.use("/git", rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY, username VARCHAR(39) UNIQUE NOT NULL,
      email VARCHAR(254) UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      display_name VARCHAR(80), bio VARCHAR(300) DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS repositories (
      id BIGSERIAL PRIMARY KEY, owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL, description VARCHAR(350) DEFAULT '',
      visibility VARCHAR(10) NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','private')),
      default_branch VARCHAR(100) NOT NULL DEFAULT 'main', created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(owner_id, name)
    );
    CREATE TABLE IF NOT EXISTS repo_files (
      id BIGSERIAL PRIMARY KEY, repository_id BIGINT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      file_path VARCHAR(500) NOT NULL, content TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(repository_id, file_path)
    );
  `);
}
const auth = (req, res, next) => req.session.userId ? next() : res.status(401).json({ error: "Sign in required" });
const usernameOk = s => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(s || "");
const repoNameOk = s => /^[a-zA-Z0-9._-]{1,100}$/.test(s || "");

app.get("/api/health", (req, res) => res.json({ ok: true, name: "Grthub API", version: "0.1.0" }));
app.get("/api/me", async (req, res) => {
  if (!req.session.userId) return res.json({ user: null });
  const { rows } = await pool.query("SELECT id, username, email, display_name, bio, created_at FROM users WHERE id=$1", [req.session.userId]);
  res.json({ user: rows[0] || null });
});
app.post("/api/register", async (req, res) => {
  const username = String(req.body.username || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!usernameOk(username)) return res.status(400).json({ error: "Username must be 1–39 letters, numbers or hyphens." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (password.length < 10 || password.length > 200) return res.status(400).json({ error: "Password must be at least 10 characters." });
  try {
    const hash = await bcrypt.hash(password, 12);
    const { rows } = await pool.query("INSERT INTO users(username,email,password_hash,display_name) VALUES($1,$2,$3,$1) RETURNING id,username,email,display_name,bio,created_at", [username,email,hash]);
    req.session.userId = rows[0].id;
    req.session.username = rows[0].username;
    res.status(201).json({ user: rows[0] });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Username or email is already registered." });
    throw e;
  }
});
app.post("/api/login", async (req, res) => {
  const login = String(req.body.login || "").trim();
  const { rows } = await pool.query("SELECT * FROM users WHERE LOWER(username)=LOWER($1) OR email=LOWER($1)", [login]);
  if (!rows[0] || !(await bcrypt.compare(String(req.body.password || ""), rows[0].password_hash))) return res.status(401).json({ error: "Incorrect username/email or password." });
  req.session.userId = rows[0].id;
  req.session.username = rows[0].username;
  res.json({ user: { id: rows[0].id, username: rows[0].username, email: rows[0].email, display_name: rows[0].display_name, bio: rows[0].bio } });
});
app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));

app.get("/api/repositories", async (req, res) => {
  const { rows } = await pool.query(`SELECT r.id,r.name,r.description,r.visibility,r.default_branch,r.created_at,u.username AS owner
    FROM repositories r JOIN users u ON u.id=r.owner_id
    WHERE r.visibility='public' OR r.owner_id=$1 ORDER BY r.created_at DESC LIMIT 100`, [req.session.userId || 0]);
  res.json({ repositories: rows });
});
app.post("/api/repositories", auth, async (req, res) => {
  const name = String(req.body.name || "").trim();
  const description = String(req.body.description || "").trim().slice(0,350);
  const visibility = req.body.visibility === "private" ? "private" : "public";
  if (!repoNameOk(name)) return res.status(400).json({ error: "Repository name can contain letters, numbers, dots, underscores and hyphens." });
  try {
    const { rows } = await pool.query("INSERT INTO repositories(owner_id,name,description,visibility) VALUES($1,$2,$3,$4) RETURNING *", [req.session.userId,name,description,visibility]);
    try {
      await createBareRepository(rows[0].id, name, description);
      await pool.query("INSERT INTO repo_files(repository_id,file_path,content) VALUES($1,'README.md',$2)", [rows[0].id, `# ${name}\n\n${description}\n`]);
    } catch (storageError) {
      await pool.query("DELETE FROM repositories WHERE id=$1", [rows[0].id]);
      throw storageError;
    }
    res.status(201).json({ repository: rows[0], clone_url: "/git/" + req.session.username + "/" + name + ".git" });
  } catch(e) {
    if (e.code === "23505") return res.status(409).json({ error: "You already have a repository with that name." });
    throw e;
  }
});
app.get("/api/repositories/:owner/:name", async (req,res) => {
  const { rows } = await pool.query(`SELECT r.*,u.username AS owner FROM repositories r JOIN users u ON u.id=r.owner_id WHERE LOWER(u.username)=LOWER($1) AND LOWER(r.name)=LOWER($2)`, [req.params.owner,req.params.name]);
  const repo = rows[0];
  if (!repo || (repo.visibility === "private" && Number(repo.owner_id) !== Number(req.session.userId))) return res.status(404).json({ error: "Repository not found." });
  const files = await pool.query("SELECT file_path,updated_at FROM repo_files WHERE repository_id=$1 ORDER BY file_path", [repo.id]);
  res.json({ repository: repo, files: files.rows });
});
app.get("/api/repositories/:owner/:name/file", async (req,res) => {
  const { rows } = await pool.query(`SELECT r.id,r.owner_id,r.visibility FROM repositories r JOIN users u ON u.id=r.owner_id WHERE LOWER(u.username)=LOWER($1) AND LOWER(r.name)=LOWER($2)`, [req.params.owner,req.params.name]);
  const repo = rows[0];
  if (!repo || (repo.visibility === "private" && Number(repo.owner_id) !== Number(req.session.userId))) return res.status(404).json({ error: "Repository not found." });
  const filePath = String(req.query.path || "");
  const file = await pool.query("SELECT file_path,content,updated_at FROM repo_files WHERE repository_id=$1 AND file_path=$2", [repo.id,filePath]);
  if (!file.rows[0]) return res.status(404).json({ error: "File not found." });
  res.json({ file: file.rows[0] });
});
app.put("/api/repositories/:id/files", auth, async (req,res) => {
  const id = Number(req.params.id), filePath = String(req.body.path || "").trim(), content = String(req.body.content || "");
  if (!Number.isSafeInteger(id) || !filePath || filePath.length > 500 || filePath.startsWith("/") || filePath.split("/").some(p => !p || p === "." || p === "..") || content.length > 500000) return res.status(400).json({ error: "Invalid path or file is too large (500 KB max)." });
  const { rows } = await pool.query("SELECT id FROM repositories WHERE id=$1 AND owner_id=$2", [id,req.session.userId]);
  if (!rows[0]) return res.status(404).json({ error: "Repository not found." });
  await pool.query(`INSERT INTO repo_files(repository_id,file_path,content) VALUES($1,$2,$3)
    ON CONFLICT(repository_id,file_path) DO UPDATE SET content=EXCLUDED.content,updated_at=NOW()`, [id,filePath,content]);
  res.json({ ok: true, path: filePath });
});

async function authenticateGitRequest(req) {
  const header = String(req.headers.authorization || "");
  if (!header.startsWith("Basic ")) return null;
  let decoded;
  try { decoded = Buffer.from(header.slice(6), "base64").toString("utf8"); } catch { return null; }
  const separator = decoded.indexOf(":");
  if (separator < 1) return null;
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  const { rows } = await pool.query("SELECT id,username,password_hash FROM users WHERE LOWER(username)=LOWER($1) OR email=LOWER($1)", [username]);
  if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) return null;
  return rows[0];
}

// Native Git smart-HTTP. Anonymous public clone/fetch; owner-authenticated push and private access.
app.all("/git/:owner/:name.git/*", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT r.id,r.owner_id,r.visibility FROM repositories r JOIN users u ON u.id=r.owner_id WHERE LOWER(u.username)=LOWER($1) AND LOWER(r.name)=LOWER($2)",
      [req.params.owner, req.params.name]
    );
    const repo = rows[0];
    if (!repo) return res.status(404).send("Repository not found");
    const suffix = String(req.params[0] || "");
    const service = String(req.query.service || "");
    const discovery = req.method === "GET" && suffix === "info/refs" && ["git-upload-pack","git-receive-pack"].includes(service);
    const upload = req.method === "POST" && suffix === "git-upload-pack" && req.headers["content-type"] === "application/x-git-upload-pack-request";
    const receive = req.method === "POST" && suffix === "git-receive-pack" && req.headers["content-type"] === "application/x-git-receive-pack-request";
    if (!discovery && !upload && !receive) return res.status(404).send("Git operation not available");
    const needsAuth = repo.visibility === "private" || service === "git-receive-pack" || receive;
    let gitUser = null;
    if (needsAuth) {
      if (!req.secure && !["localhost", "127.0.0.1", "::1"].includes(req.hostname)) return res.status(400).send("HTTPS is required for authenticated Git operations");
      gitUser = await authenticateGitRequest(req);
      if (!gitUser) {
        res.set("WWW-Authenticate", 'Basic realm="Grthub Git"');
        return res.status(401).send("Git authentication required");
      }
    }
    if (gitUser && String(gitUser.id) !== String(repo.owner_id)) return res.status(403).send("Only the repository owner can push or access private Git data");
    if (repo.visibility !== "public" && !gitUser) return res.status(404).send("Repository not found");
    if ((service === "git-receive-pack" || receive) && (!gitUser || String(gitUser.id) !== String(repo.owner_id))) return res.status(403).send("Push permission denied");
    handleGitHttp(req, res, repo.id, suffix, gitUser);
  } catch (error) { next(error); }
});

app.get("/api/repositories/:owner/:name/branches", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT r.id,r.owner_id,r.visibility FROM repositories r JOIN users u ON u.id=r.owner_id WHERE LOWER(u.username)=LOWER($1) AND LOWER(r.name)=LOWER($2)", [req.params.owner,req.params.name]);
    const repo = rows[0];
    if (!repo || (repo.visibility === "private" && String(repo.owner_id) !== String(req.session.userId))) return res.status(404).json({ error: "Repository not found." });
    res.json({ branches: await listBranches(repo.id) });
  } catch (error) { next(error); }
});
app.get("/api/repositories/:owner/:name/commits", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT r.id,r.owner_id,r.visibility FROM repositories r JOIN users u ON u.id=r.owner_id WHERE LOWER(u.username)=LOWER($1) AND LOWER(r.name)=LOWER($2)", [req.params.owner,req.params.name]);
    const repo = rows[0];
    if (!repo || (repo.visibility === "private" && String(repo.owner_id) !== String(req.session.userId))) return res.status(404).json({ error: "Repository not found." });
    res.json({ commits: await listCommits(repo.id, String(req.query.branch || "main"), req.query.limit) });
  } catch (error) { next(error); }
});
app.use(express.static(path.join(__dirname, "public")));
app.get("*", (req,res) => res.sendFile(path.join(__dirname,"public","index.html")));
app.use((err,req,res,next) => { console.error(err); res.status(500).json({ error: "Internal server error" }); });

initDb().then(() => app.listen(PORT, () => console.log(`Grthub running on port ${PORT}`))).catch(err => { console.error("Database initialization failed:",err); process.exit(1); });
