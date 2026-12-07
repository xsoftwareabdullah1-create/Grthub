# Grthub

Grthub is an independent code-hosting platform with its own version-control storage and transfer API.

## Current status

**Early development — v0.2.0.** The project now includes:
- Responsive landing page with light/dark theme
- Account registration and login with bcrypt password hashing
- PostgreSQL-backed sessions
- Public and private repository metadata
- A Grthub-native content-addressed object store using SHA-256
- Native Grthub commits, file trees, branches and snapshots
- Session-authenticated owner-only push
- Public snapshot pull; private snapshot pull requires the owner to sign in
- Optimistic concurrency checks that reject stale pushes with HTTP 409
- Branch and commit-history read APIs

## Independence: important distinction

The application runtime does **not** call Git, run \`git http-backend\`, or use GitHub APIs to store or transfer project history. Grthub stores its own blobs, trees, commits and branch references under \`GRTHUB_DATA_DIR/vcs\`.

Grthub uses its own JSON snapshot protocol. It is **not Git-wire-compatible**: standard \`git clone\`, \`git push\`, and \`git pull\` commands do not work with this protocol. A dedicated Grthub CLI/client and browser repository editor are planned next. The source code for this project is currently hosted in a GitHub repository, but the running Grthub product does not depend on GitHub as its hosting engine.

## Native VCS API

Pull a branch snapshot:

\`\`\`http
GET /api/vcs/:owner/:name/snapshot?branch=main
\`\`\`

Push a new snapshot (requires a signed-in owner session):

\`\`\`http
POST /api/vcs/:owner/:name/push
Content-Type: application/json
\`\`\`

Example request body:

\`\`\`json
{
  "branch": "main",
  "parent": "previous-commit-sha256-or-null",
  "message": "Add application source",
  "files": [
    { "path": "README.md", "content": "# My project" },
    { "path": "src/main.js", "content": "console.log('hello');" }
  ]
}
\`\`\`

The server returns the new commit ID. If the branch head no longer matches \`parent\`, Grthub returns HTTP 409 and the client must pull and reconcile before retrying. Pushes are limited to 5000 files and 1 MB per file; the HTTP JSON request limit is 12 MB.

Branch listing:

\`\`\`http
GET /api/repositories/:owner/:name/branches
\`\`\`

Commit history:

\`\`\`http
GET /api/repositories/:owner/:name/commits?branch=main&limit=50
\`\`\`

Public snapshots can be pulled without signing in. Private snapshots are hidden from everyone except the owner. Push always requires an authenticated owner session. The first version does not yet support team collaborators, merge requests, conflict-resolution UI, binary-large-file optimization, or a dedicated CLI.

## Stack

- Node.js 20+
- Express
- PostgreSQL
- SHA-256 content-addressed file storage
- HTML, CSS and browser JavaScript

## Run locally

1. Install Node.js 20+ and PostgreSQL.
2. Create a database named \`grthub\`.
3. Copy \`.env.example\` to \`.env\` and set \`DATABASE_URL\` and a long random \`SESSION_SECRET\`.
4. Install and start:

\`\`\`sh
npm install
npm run check
npm start
\`\`\`

Open http://localhost:3000.

## Deployment

### GitHub Pages frontend

The static frontend is configured to deploy from `.github/workflows/pages.yml`. In the repository, open **Settings → Pages** and set **Build and deployment → Source** to **GitHub Actions**. Then rerun the Pages workflow or push to `main`.

Set the repository Actions variable `GRTHUB_API_URL` to the HTTPS base URL of the separately hosted backend (no trailing slash). Until it is set, the Pages site displays a setup notice and account/repository actions remain unavailable.

### Backend

Deploy the Node.js application to a Node-compatible host and attach PostgreSQL. The host must provide persistent writable storage; set `GRTHUB_DATA_DIR` to that directory. Set `NODE_ENV=production`, `DATABASE_URL`, `SESSION_SECRET`, and `FRONTEND_ORIGIN=https://xsoftwareabdullah1-create.github.io` in the host's environment settings. Enable HTTPS. Cross-origin sessions require secure cookies and the exact Pages origin.

GitHub Pages does not host Node.js, PostgreSQL, or the VCS object store. A Pages deployment alone is only the static frontend; the backend must be deployed separately and configured before the app is fully functional.


## Security notes

- Passwords are hashed with bcrypt.
- Sessions are stored in PostgreSQL and use HTTP-only, SameSite cookies.
- Authenticated writes are protected by the login session and repository-owner check.
- Use HTTPS in production and set a unique random session secret.
- Add CSRF protection, email verification, password reset, audit logging, backup/restore tests, and an independent security review before opening public registration to production traffic.
- Repository objects are stored on persistent disk. Back up the VCS data directory; ephemeral host storage will lose repository history after redeploys.

## License

Not selected yet.

## Native Grthub CLI (first client milestone)

The repository now includes a standalone Grthub client at `bin/grthub.js`. It speaks only the Grthub JSON snapshot API; it does not invoke Git, GitHub, or a Git-compatible server.

Install dependencies, then run it directly:

```sh
npm install
node bin/grthub.js help
```

You can also install the package globally from a local checkout with `npm link`, which exposes the `grthub` command.

Sign in to your Grthub server (the password prompt is hidden in an interactive terminal):

```sh
grthub login https://your-grthub-server.example your-username
```

The client stores the session cookie in `~/.grthub/config.json` with owner-only file permissions. Keep that file private and use HTTPS.

Native client workflow:

```sh
grthub clone owner/repository
cd repository
grthub status
grthub pull
grthub push -m "Describe this change"
grthub branch list
grthub branch create feature/example
grthub logout
```

A clone records its remote, branch, and last known commit in `.grthub/state.json`. Pull updates the working directory from the selected branch. Push sends the full text-file snapshot and uses the recorded parent commit; a stale parent is rejected with HTTP 409 rather than silently overwriting a newer commit. The initial client supports UTF-8 text files up to 1 MB each and 5000 files per snapshot. Binary file support, merge/conflict UI, binary-safe file transfer, and a desktop/mobile client remain future milestones.
