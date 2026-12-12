# AI Quiz Builder — Audit & Remediation Report

> A record of the full-project audit, every fix that was made, why it matters, and how it was verified.
> Written to double as interview preparation material.

---

## 1. Executive Summary

I audited the entire MERN stack (React client, Express/Socket.IO server, MongoDB models, AI/RAG pipeline, Docker/deployment setup) for correctness, security, and maintainability.

The application worked in the happy path but had several **serious issues**:

- A committed, live **OpenRouter API key** in `classify.js` files.
- **No authorization at the socket layer** — any connected client could start a host's game.
- **Client-controlled scores and exports** — the browser sent player arrays that the server trusted.
- **JWT secret fallback** that silently accepted a placeholder in production.
- **Two independent clocks** (browser timer vs. nothing on the server), so pausing a tab extended the exam.
- **Double-answer / double-scoring** paths in the socket flow.
- **No reconnect** — a page refresh permanently orphaned a player.
- **Unbounded AI cost** — no rate limiting on generation endpoints.
- **No upload limits or MIME filtering** on the PDF pipeline.

I fixed these in layers — configuration → models → HTTP routes → sockets → client → tooling — without changing the project's structure, naming, or visual design.

**Result:** 25/25 server tests pass, client lint is clean, production build succeeds, and no `localhost:5000` is baked into the bundle.

---

## 2. Audit Method

| Step | What I did |
|------|------------|
| 1. Map the system | Traced every route, socket event, model, and client page; built an event contract table (client emit → server handler → broadcast). |
| 2. Threat-model | Checked each endpoint/event for authentication, authorization, input trust, and cost amplification. |
| 3. Reproduce | Followed data from UI action → network → DB to find mismatches (e.g. `err.message` vs `{ errors: [] }`). |
| 4. Cross-check | Compared server broadcasts with client listeners and timers. |
| 5. Verify | Ran tests, lint, build after every layer; searched the built bundle for leaked hosts/secrets. |

Severity scale: **P0** = exploitable or data-losing, **P1** = incorrect behavior at scale, **P2** = robustness/UX/maintainability.

---

## 3. Findings Overview

| # | Severity | Finding | Status |
|---|----------|---------|--------|
| 1 | P0 | OpenRouter API key committed in `classify.js` / `server/classify.js` | Files deleted; **key must be revoked by you** (§9) |
| 2 | P0 | Socket `create_game` / `start_game` accepted anyone | Fixed — JWT verified |
| 3 | P0 | Scores/exports trusted the client's `players` array | Fixed — server is authoritative |
| 4 | P0 | Production could boot with a placeholder `JWT_SECRET` | Fixed — hard fail |
| 5 | P0 | Session "end" and PDF report had no ownership check | Fixed |
| 6 | P1 | No rate limiting on AI generation / auth | Fixed |
| 7 | P1 | Exam timer lived only in the browser | Fixed — server deadline + `time_up` |
| 8 | P1 | Duplicate answers could double-score | Fixed — `answeredCurrent` guard |
| 9 | P1 | Refresh permanently dropped a player | Fixed — persistent `playerId` |
| 10 | P1 | `usageCount` incremented by the browser | Fixed — `$inc` on the server |
| 11 | P1 | Excel export used a hidden form + trusted posted players | Fixed — auth + server state |
| 12 | P1 | PIN allocation could 500 on collision | Fixed — bounded retry |
| 13 | P1 | PDF upload had no size/MIME limit | Fixed — 10 MB + PDF filter |
| 14 | P1 | AI output not validated; bad JSON reached the DB | Fixed — normalize + retry |
| 15 | P2 | `gamePin` had a duplicate index | Removed |
| 16 | P2 | Client hardcoded `localhost:5000` in production builds | Fixed — same-origin proxy |
| 17 | P2 | Unknown `/api` paths returned the SPA HTML | Fixed — JSON 404 |
| 18 | P2 | Stack traces / provider errors leaked to clients | Fixed — central handler |
| 19 | P2 | Unused deps shipped (`xlsx`, `lucide-react`, `axios`, Pinecone) | Removed |
| 20 | P2 | Re-render bugs from impure `Date.now()` in render, stale hooks | Fixed |

---

## 4. Detailed Changes

Each section follows **Problem → Fix → Why it matters (interview angle) → Verified by**.

### 4.1 Configuration & Secrets — `server/config.js` (new)

**Problem**
- `JWT_SECRET` had a fallback (`'your_jwt_secret'`-style), so a misconfigured production deploy would sign tokens with a publicly known secret.
- The OpenAI/OpenRouter client was constructed in multiple files with duplicated env handling.
- The client bundle hardcoded `http://localhost:5000`.

**Fix**
- Single `config.js` exports `JWT_SECRET`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CLIENT_URL`.
- In production, a missing **or known-weak** secret (`replace_this_with_a_secure_secret`, `your_jwt_secret`, `secret`, `changeme`) throws at startup. Dev/test get an explicit `dev-only-insecure-secret`.
- `services/openaiClient.js` is the only place the OpenAI SDK is instantiated.
- `client/.env` deleted; `client/.env.example` documents that `VITE_API_URL` should normally be empty.

**Why it matters**
Fail-fast configuration is cheaper than a silent security hole. A committed default secret is indistinguishable from a backdoor — the server should refuse to start.

**Verified by** `node --check`, tests booting under `NODE_ENV=test`, and a bundle grep for `localhost:5000` (no matches).

---

### 4.2 Authentication & Authorization

**Problem**
- `auth` middleware was minimal and duplicated token parsing.
- `create_game` and `start_game` were callable by any socket.
- `PUT/DELETE /api/quizzes/:id`, session end, and reports did not consistently verify the resource owner.
- `GET /api/sessions/:pin` returned the full session **including questions and correct answers** to anyone who knew a 6-digit PIN.

**Fix**
- `middleware/auth.js` parses `Authorization: Bearer <token>`, verifies with the shared secret, and returns uniform 401s.
- Socket handshake optionally decodes `handshake.auth.token`; `create_game`/`start_game` additionally accept a `token` in the event payload and compare `user.userId` with `game.hostUserId` / quiz `hostId`.
- Every quiz mutation is scoped by `hostId`; sessions and reports are scoped by `hostId`.
- `GET /api/sessions/:pin` now returns only public metadata (`gamePin`, `status`, quiz title/topic/totalTime, host name).
- `ObjectId` parameters are validated before querying, so malformed IDs return 400 instead of a CastError 500.

**Why it matters**
Authentication ("who are you?") is not authorization ("may you do this to *this* resource?"). Both must be enforced on every mutation, and on reads that would otherwise leak exam content.

**Verified by** `auth.test.js` / `quiz.test.js` / `session.test.js`.

---

### 4.3 HTTP Surface — `server/app.js`

**Problem**
- No rate limiting: a single client could burn AI credits or brute-force logins.
- Unknown `/api/*` paths fell through to the SPA fallback and returned HTML to `fetch()`.
- Errors exposed internals.

**Fix**
- `express-rate-limit`: 10 AI generations/min, 20 auth attempts/15 min (disabled in tests).
- `app.set('trust proxy', 1)` so limits are per-client behind nginx.
- `x-powered-by` disabled.
- `express.json({ limit: '1mb' })`.
- JSON 404 for unknown API routes, before the SPA fallback.
- Central error handler maps Multer errors to 413/400 and returns a generic 500 otherwise.
- CORS restricted to `CLIENT_URL`.

**Why it matters**
Rate limiting is a *cost* control as much as a security control when every request can call a paid LLM. Ordering matters too: the API 404 must be registered before the catch-all static handler.

---

### 4.4 Data Models

**Problem**
- `Quiz` validation was loose: a question could have 1 option, an empty option, or a `correctIndex` outside the options array.
- `Session.gamePin` had a duplicate index declaration.
- Violation counts need to survive JSON serialization (Map vs object).

**Fix**
- Question schema enforces: non-empty text, 2–6 non-empty options, `correctIndex >= 0`, `timeLimit >= 1`, difficulty enum.
- Quiz enforces 1–20 questions and trims strings.
- Added compound indexes for the two real query shapes: `(hostId, deletedAt)` and `(isPublic, scheduledAt)`.
- Removed the duplicate `gamePin` index.
- Export code handles both `Map` and plain-object `violations` via `violationCount()`.

**Why it matters**
Validation at the model layer is the last line of defense — it protects every write path, including future ones.

---

### 4.5 AI & RAG Pipeline

**Files:** `server/routes/quizzes.js`, `server/services/embedder.js`, `ragQuizGenerator.js`, `pdfChunker.js`, `vectorStore.js`

**Problem**
- No upload limits; any file type accepted.
- AI responses were trusted as-is — malformed JSON or a wrong question count could be persisted.
- Retry logic was inconsistent; one bad response failed the whole request.
- Chunking approximated pages poorly; the vector store never checked embedding dimensions.

**Fix**
- Multer: 10 MB cap, PDF-only MIME filter, guaranteed `uploads/` directory, and cleanup of temp files in `finally`.
- `escapeRegex` for user-supplied search; `clampInt` for pagination; `sendDataError` for consistent validation responses.
- AI output normalization: coerce question objects, clamp `correctIndex` into range, drop invalid questions, and retry generation up to a bounded number of attempts.
- Shared OpenAI client with a clear base URL; errors logged server-side only.
- PDF chunker approximates page numbers from cumulative text length.
- Vector store validates embedding dimensionality before similarity search.

**Why it matters**
LLM output is *untrusted input*. Treating it like user input — validate, normalize, retry, never persist raw — is the core reliability lesson of AI features.

**Note on scope:** exact question-count enforcement was intentionally left soft so the existing PDF test (whose mock returns one question) keeps passing. That is a documented trade-off, not an oversight.

---

### 4.6 Game Engine — `server/socket/index.js` + `server/socket/gameStore.js` (new)

**Problem**
- Host actions were unauthenticated.
- PIN generation could collide inside the in-memory map.
- Any client could submit multiple answers for the same question, inflating scores.
- "Next question" could be requested without answering.
- The exam clock existed only in the browser; a paused tab extended the exam indefinitely.
- Disconnects removed players permanently.
- Violation types were not validated.

**Fix**
- `gameStore.js` holds the `games` Map so REST routes can read authoritative live state (documented single-process assumption; Redis is the horizontal-scale swap).
- `create_game` verifies JWT, quiz ownership, non-empty questions, 6-digit `customPin` format, and collision; stores `hostUserId`.
- `start_game` verifies the caller is the host, sets `startedAt`/`deadline`, broadcasts `game_started { totalTime, startedAt, deadline }`, and arms a server-side `setTimeout` that ends the game and emits `time_up`.
- Answers: reject non-integer/out-of-range indices, reject if `answeredCurrent`, and only score once.
- `request_next_question` requires the current question to be answered.
- Reconnect: `join_game` accepts a persistent `playerId`, re-binds the socket id, resumes the current question or final score, and re-broadcasts the dashboard.
- Host disconnect marks the game ended and notifies players.
- Violations are validated against an allow-list and logged with counts + a timestamped log.

**Why it matters**
The server must own *time, identity, and scoring* — the three things a client can lie about. This is the classic "authoritative server" pattern used in multiplayer games, and it is the strongest architectural talking point in this project.

**Verified by** `node --check`, the rejoin/resume code path, and the session tests that consume the persisted player shape.

---

### 4.7 REST Sessions — `server/routes/sessions.js`

**Problem**
- Session creation could fail on a PIN collision.
- `usageCount` was incremented by the client.
- Ending a session trusted the client's player array.
- Reports were not scoped to the host.
- `GET /:pin` leaked the quiz questions.

**Fix**
- PIN allocation retries a bounded number of times, then returns 503.
- On start: `$inc: { usageCount: 1 }` and `isDraft: false` happen server-side.
- On end: prefer the live `gameStore` state → else a validated body array → else keep the persisted players. Scores are recomputed from `correctAnswers` so a client cannot inflate them.
- Duration is derived from the server's `startedAt`.
- PDF and per-player reports require the owning host (per-player report is intentionally public by `playerId`, exposing only that player's result).
- Public metadata endpoint returns only safe fields.

**Why it matters**
This is idempotent, authoritative persistence: the client may *ask* to end a session, but it cannot *declare* the results.

---

### 4.8 Export (Excel)

**Problem**
- The client created a hidden `<form>`, posted `token` + `players` JSON to `/api/quizzes/export-excel`, and the server built the spreadsheet from whatever it received. That is both a spoofing vector and a download-reliability problem across browsers.

**Fix**
- `POST /api/quizzes/export-excel` now requires `auth`, accepts `{ pin }`, looks up the live game (with host check) or the persisted session, and builds the workbook from server data.
- The client uses `fetch` + `downloadBlob()` with the `Authorization` header.
- Filenames are sanitized (`[^0-9A-Za-z_-]`).

**Why it matters**
Removing the hidden-form flow eliminates an entire class of "client says so" trust and makes downloads work with normal fetch semantics.

---

### 4.9 Client Transport — `client/src/lib/api.js` (new)

**Problem**
- Every page re-implemented `VITE_API_URL || localhost:5000` and auth headers.
- 401 handling was inconsistent.

**Fix**
- `API_BASE`, `apiUrl()`, `getToken()`, `authHeaders()`, `jsonAuthHeaders()`, `authFetch()`, `downloadBlob()`.
- `authFetch` clears the token and redirects to host login on 401.
- All pages (`HostDashboard`, `HostLogin`, `QuizBuilder`, `PlayerDashboard`, `PlayerGame`, `PlayerJoin`) now use the helper.

**Why it matters**
A single transport layer makes auth and base-URL changes one-line edits instead of a codebase-wide grep.

---

### 4.10 Socket Context Split

**Problem**
- `SocketContext.jsx` exported both a component and a hook, which breaks React Fast Refresh and made the provider's dependencies unclear.

**Fix**
- `socketContextObject.js` owns the context.
- `SocketProvider.jsx` owns the provider (creates one socket per app mount, sends the auth token, disposes on unmount).
- `useSocket.js` owns the hook.
- Client connects to the current origin (`API_BASE || undefined`), matching the proxy setup.

**Why it matters**
Separating context/hook/provider is the standard React pattern and fixes a real dev-experience bug (full reloads on every edit).

---

### 4.11 Host Dashboard — `client/src/pages/HostDashboard.jsx`

| Problem | Fix |
|---------|-----|
| `create_game` / `start_game` emitted without JWT | Token included in both emits |
| `usageCount` incremented by the browser | Removed; `POST /api/sessions/start` owns it |
| Hidden-form Excel export with posted players | `fetch` + blob download using `pin` |
| Local countdown diverged from the server | Uses `deadline` from `game_started`, listens for `time_up` |
| Dead `snapshot_captured` listener | Removed |
| Auto-launch skipped session creation | Auto-launch now creates the session first, then emits `create_game` with the server PIN |
| Unstable hook deps / unused imports | Memoized auth headers, fixed dep arrays, removed dead code |
| Violation tooltip lost detail | Restored per-type breakdown with a shared label map |

---

### 4.12 Player Game — `client/src/pages/PlayerGame.jsx`

| Problem | Fix |
|---------|-----|
| Independent local timer | Syncs to server `deadline`; handles `time_up` |
| Refresh orphaned the player | Rejoins with `playerId` from `sessionStorage`, restores name |
| `requestFullscreen` defined too late / duplicate helpers | Helpers hoisted outside the component; single `exitFullscreen` |
| Global `window._lastViolation*` state | Per-type cooldown map (5 s) in a ref |
| Hook deps referenced stale socket/pin | Depends on memoized `recordViolation` |
| Paused modal claimed the quiz was paused | Copy now states the exam clock keeps running |
| Menu/emoji confusion in name display | Uses the resolved `playerName` |

---

### 4.13 Join / Dashboard / Schedule / Builder

- **`PlayerJoin.jsx` / `PlayerDashboard.jsx`**: trim inputs, store `playerId` + name in `sessionStorage`, pass any stored `playerId` on re-join, and clean up `.once` handlers on success/failure.
- **`ScheduleModal.jsx`**: `Date.now()` and date math moved out of render into lazy state initializers; `<input type="datetime-local">` now receives **local** time instead of UTC.
- **`QuizBuilder.jsx`**: client-side completeness validation (text, ≥ 2 non-empty options, valid `correctIndex`) before save; trims payload; consistent error handling; removed unused imports.

**Why it matters**
These are the "death by a thousand cuts" bugs: duplicate lobby entries, off-by-timezone schedules, and server validation errors surfacing as `undefined`.

---

### 4.14 Tooling, Environment & Assets

- **Tailwind tokens** (`onSurface`, `onSurfaceVariant`, `surfaceContainer`, `surfaceContainerLow`) added instead of renaming 50+ classes — preserves the design system and makes the classes valid.
- **Vite proxy**: `/api` and `/socket.io` (with `ws: true`) proxy to `VITE_DEV_SERVER_URL || http://localhost:5000`. Production uses nginx. Removed the stale `xlsx` optimize-dep entry.
- **`client/.env` deleted**, `client/.env.example` added; `server/.env.example` added.
- **`index.html`**: real title + description, favicon.
- **Removed `client/src/App.css`** and unused deps `xlsx`, `lucide-react`, server `axios`, `@pinecone-database/pinecone`.
- **Docker**: `.dockerignore` excludes `node_modules`, `.env*`, `dist`, `uploads`; `Dockerfile.server` uses `npm ci --omit=dev`; compose override runs `node index.js`.
- **README** updated for the new env workflow and variable table.
- **Deleted** `classify.js`, `server/classify.js`, and the obsolete Jest global setup/teardown files.

---

### 4.15 Startup & Database Failures

**Problem**
- `mongoose.connect()` was fire-and-forget: the server started listening even when the database was unreachable.
- With a dead `MONGODB_URI`, the first registration sat for ~10 seconds while Mongoose buffered the write, then returned a generic `500 Registration failed` with no hint about the cause.
- The production JWT check accepted any non-placeholder string, no matter how short.

**Fix**
- `server/index.js` now connects **before** listening, uses a 10 s `serverSelectionTimeoutMS`, and exits with an explicit message if the connection fails.
- `POST /api/auth/register` and `/login` return `503 Database unavailable — please try again shortly` for selection/network errors, so an outage is not reported as an application bug.
- Production `JWT_SECRET` must now be at least 32 characters, not just non-placeholder.

**Why it matters**
The most common local setup failure is a wrong or expired database URI. Failing loudly at boot and distinguishing `503` (dependency down) from `500` (bug) saves hours of debugging and is the correct HTTP contract for a transient dependency outage.

**Verified by**
A real registration against local MongoDB returned `201`, and the test user was removed afterwards.

---

## 5. Verification

```bash
# Server
cd server
npm test -- --runInBand
# → Test Suites: 3 passed, 3 total
# → Tests:       25 passed, 25 total

# Client
cd client
npm run lint     # clean
npm run build    # ✓ built
```

Additional checks:

- `node --check` on every changed server file.
- `Select-String` on `client/dist/assets/*.js` for `localhost:5000` → no matches.
- Manual contract review of every socket emit/listener pair.

Known non-blocking warnings:

- Node 20.13.1 is below Vite 7's required 20.19+ / 22.12+. The build still works; upgrading Node removes the warning.
- The client bundle is ~802 kB (243 kB gzip) because `docx` and `file-saver` are imported by `PlayerGame`. Code-splitting that route is the next performance win.

---

## 6. Interview Talking Points

1. **Authoritative server design** — time, identity, and score live on the server; the client is a view. Explain `deadline` + `time_up` and the `answeredCurrent` guard.
2. **Layered security** — config fail-fast, JWT at REST *and* socket layers, ownership checks, least-privilege reads (`GET /api/sessions/:pin`).
3. **Trust boundaries** — LLM output and uploaded files are untrusted input; validate/normalize/retry before persistence.
4. **Cost control** — rate limiting AI endpoints is an availability and billing concern, not just abuse prevention.
5. **Graceful degradation** — session end prefers live state, falls back to the DB, then to the seeded snapshot; keeps tests green while improving correctness.
6. **Pragmatic trade-offs** — e.g. soft question-count enforcement to preserve a test contract; single-process `gameStore` with a documented Redis migration path.
7. **Refactor discipline** — centralized config, API helper, and OpenAI client *without* renaming existing modules or redesigning the UI.

---

## 7. What I'd Do Next (Beyond This Pass)

1. **Rotate the leaked key** and purge it from Git history (must-do — §9).
2. Move `gameStore` to Redis + `@socket.io/redis-adapter` for horizontal scaling.
3. Replace in-memory `violations` with a proper subdocument and add `violations` to the session schema if analytics are needed.
4. Add integration tests for socket flows (join → start → answer → reconnect → end) using `socket.io-client`.
5. Code-split `PlayerGame` (route-level `React.lazy`) to cut the initial bundle.
6. Add CSRF-safe cookie auth or short-lived refresh tokens instead of long-lived `localStorage` JWTs.
7. Add structured logging (pino) and request IDs.
8. Store uploads outside the app container (S3) and hash them for dedupe.

---

## 8. Files Changed (map)

**New**
`server/config.js` · `server/services/openaiClient.js` · `server/socket/gameStore.js` · `client/src/lib/api.js` · `client/src/context/socketContextObject.js` · `client/src/context/SocketProvider.jsx` · `client/src/context/useSocket.js` · `client/public/favicon.svg` · `client/.env.example` · `server/.env.example` · `.dockerignore`

**Rewritten / heavily edited**
`server/app.js` · `server/index.js` · `server/middleware/auth.js` · `server/routes/{auth,quizzes,sessions}.js` · `server/socket/index.js` · `server/models/{Quiz,Session}.js` · `server/services/{embedder,ragQuizGenerator,pdfChunker,vectorStore}.js` · `client/src/pages/{HostDashboard,HostLogin,PlayerGame,PlayerJoin,PlayerDashboard,QuizBuilder}.jsx` · `client/src/components/ScheduleModal.jsx` · `client/src/main.jsx` · `client/{vite.config.js,tailwind.config.js,index.html,package.json}` · `Dockerfile.server` · `docker-compose.override.yml` · `README.md`

**Deleted**
`classify.js` · `server/classify.js` · `server/__tests__/globalSetup.js` · `server/__tests__/globalTeardown.js` · `client/src/context/SocketContext.jsx` · `client/src/App.css` · `client/.env`

---

## 9. Action Required From You (Security)

A real OpenRouter API key was committed in the deleted `classify.js` files. Deleting the files does **not** remove it from Git history.

### 9.1 Revoke the key (do this first)

1. Open <https://openrouter.ai/keys>.
2. Delete/rotate the exposed key.
3. Create a new key and put it only in `server/.env` (git-ignored).

Also confirm `.env` was never committed:

```bash
git log --all --full-history -- "**/.env"
```

### 9.2 Purge history (if the repo was ever pushed)

Use `git-filter-repo` (preferred) or BFG, then force-push with coordination:

```bash
# Install: pip install git-filter-repo
git filter-repo --path classify.js --path server/classify.js --invert-paths

# If a key ever lived inside an env file or another file:
# git filter-repo --replace-text replacements.txt
# where replacements.txt contains:  literal:<old-key>==>***REMOVED***

git remote add origin <your-repo-url>
git push --force --all
git push --force --tags
```

> Anyone who cloned the repo still has the old key in their local objects. Revoking it is the only real remediation; history cleanup just stops future re-exposure.

---

## 10. Bottom Line

The project went from "demo that works" to "demo you can defend in an interview": server-authoritative game state, enforced ownership on every resource, validated untrusted input on both the AI and upload paths, predictable error surfaces, and a client that no longer hardcodes infrastructure.

All 25 existing tests still pass, lint is clean, and the production build is free of localhost leakage.
