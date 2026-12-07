# Grthub

Grthub is an open-source Git hosting and developer collaboration platform.

## Current status

**Early development — v0.1.0.** This repository contains the first application slice:
- Responsive landing page with light/dark theme
- Account registration and login using hashed passwords
- PostgreSQL-backed user sessions
- Public and private repository metadata
- Repository README creation and text-file storage
- Public repository discovery and repository/file read APIs
- Bare Git repository initialization with an initial README commit
- Native Git smart-HTTP clone, fetch, push and pull
- Owner-authenticated Git write access and private repository transport
- Git branch and commit history APIs

This is an early Git hosting platform, not yet a complete GitHub replacement. The Git transport supports public anonymous clone/fetch and owner-authenticated push and private clone/fetch over HTTPS. Branches and commits are stored in the Git object database and can be managed with standard Git commands; read APIs expose branch names and recent commit history. Issues, pull requests, code review, deploy keys, personal access tokens, email verification, password reset, and production hardening remain future milestones.

## Stack

- Node.js 20+
- Git CLI (including `git http-backend`)
- Persistent writable disk for bare repositories (`GRTHUB_DATA_DIR`)
- Express
- PostgreSQL
- HTML, CSS and browser JavaScript

## Run locally

1. Install Node.js 20+ and PostgreSQL.
2. Create a database named `grthub`.
3. Copy `.env.example` to `.env` and set `DATABASE_URL` and a long random `SESSION_SECRET`.
4. Install and start:

```sh
npm install
npm run check
npm start
```

Open http://localhost:3000.


## Using Git

For a public repository, clone without signing in:

```sh
git clone https://YOUR-GRTHUB-HOST/git/USERNAME/REPOSITORY.git
cd REPOSITORY
```

Make changes, commit, and push:

```sh
git add .
git -c user.name="Your Name" -c user.email="you@example.com" commit -m "Describe the change"
git push -u origin main
```

Create and publish a branch:

```sh
git switch -c feature/my-change
git push -u origin feature/my-change
```

Get updates:

```sh
git pull
```

Git clients prompt for HTTP Basic credentials when pushing or accessing a private repository. Use your Grthub username and account password only over HTTPS, and use a unique password that you do not reuse on other services. Private repositories are restricted to their owner in this first implementation. Public repositories can be cloned anonymously.

## Deployment

Deploy the Node.js application to a Node-compatible host and attach a managed PostgreSQL database. GitHub stores the source code; GitHub Pages alone cannot host the server-side API or database. Set `NODE_ENV=production`, `DATABASE_URL`, and `SESSION_SECRET` in the hosting provider's secret environment settings. The host must include the Git CLI and provide persistent storage; set `GRTHUB_DATA_DIR` to a persistent writable directory. Enable HTTPS.

## Security notes

- Passwords are hashed with bcrypt.
- Sessions are stored in PostgreSQL and use HTTP-only, SameSite cookies.
- Set a unique random session secret in production.
- Configure HTTPS and database TLS at the hosting provider.
- Add CSRF protection, email verification, password reset, audit logging, and security review before opening public registration to production traffic.
- Git repositories are stored as bare Git object databases on persistent local disk. The HTTP Git transport is protected by repository visibility checks and owner authentication for write operations. HTTPS is required for credentials in production. Use a persistent disk and back it up; ephemeral host storage will lose repositories on restart or redeploy.

## License

Not selected yet.
