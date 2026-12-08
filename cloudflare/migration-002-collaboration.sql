CREATE TABLE IF NOT EXISTS issues (
 id INTEGER PRIMARY KEY AUTOINCREMENT, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open',
 author_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE(repository_id,number)
);
CREATE TABLE IF NOT EXISTS pull_requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', head_branch TEXT NOT NULL,
 base_branch TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', author_id INTEGER NOT NULL REFERENCES users(id),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), merged_at TEXT,
 UNIQUE(repository_id,number)
);
CREATE TABLE IF NOT EXISTS releases (
 id INTEGER PRIMARY KEY AUTOINCREMENT, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 tag TEXT NOT NULL, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', target_branch TEXT NOT NULL DEFAULT 'main',
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE(repository_id,tag)
);
CREATE TABLE IF NOT EXISTS collaborators (
 repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 permission TEXT NOT NULL DEFAULT 'read' CHECK(permission IN ('read','write','admin')),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(repository_id,user_id)
);
CREATE INDEX IF NOT EXISTS issues_repo_state ON issues(repository_id,state);
CREATE INDEX IF NOT EXISTS prs_repo_state ON pull_requests(repository_id,state);
