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
- Native Git smart-HTTP public clone/fetch via `git clone`

This is not yet a complete GitHub replacement. Git clone/fetch is implemented for public repositories. Push is intentionally disabled in this milestone; private Git access, authenticated push, branch management UI, issues, pull requests, code review, email verification, password reset, and production hardening remain future milestones.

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

## Deployment

Deploy the Node.js application to a Node-compatible host and attach a managed PostgreSQL database. GitHub stores the source code; GitHub Pages alone cannot host the server-side API or database. Set `NODE_ENV=production`, `DATABASE_URL`, and `SESSION_SECRET` in the hosting provider's secret environment settings. The host must include the Git CLI and provide persistent storage; set `GRTHUB_DATA_DIR` to a persistent writable directory. Enable HTTPS.

## Security notes

- Passwords are hashed with bcrypt.
- Sessions are stored in PostgreSQL and use HTTP-only, SameSite cookies.
- Set a unique random session secret in production.
- Configure HTTPS and database TLS at the hosting provider.
- Add CSRF protection, email verification, password reset, audit logging, and security review before opening public registration to production traffic.
- Git repositories are stored as bare Git object databases on local persistent disk. This version exposes public clone/fetch only; push and private Git transport are not enabled.

## License

Not selected yet.
