# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Product

An image-sorting service. It takes a user's photos from a connected source,
works out when each one was taken, and files them under a `pictures` folder
by year and month name: `pictures/YYYY/Mon`, e.g. `pictures/2023/Jun`.
Photos with no date at all go to `pictures/Unsorted`. An agent built on the Anthropic SDK drives the work: it lists
sources, reads metadata, resolves conflicting or missing dates, and proposes a
sort for the user to approve. Phase 1 is operated from Slack.

Core ideas:

- **Image**: one file from a source, with its resolved `taken_at` and the
  evidence behind it.
- **Date evidence**, in order of trust: EXIF `DateTimeOriginal` (with
  `OffsetTimeOriginal` when present), other EXIF/XMP dates, a date in the
  filename, the source's own "created" timestamp, then file modified time.
  Every resolved date records which evidence won, so a sort can be explained
  and corrected.
- **Sort run**: one proposed or applied reorganisation of a source. Runs are
  previewed first and applied only after approval; an applied run can be
  reversed from its record.
- **ToolCredential**: the stored credential for a connected source or tool
  (for example a cloud-storage API token). Encrypted at rest.
- **Review deck** (`.pptx`): summary of a sort run for approval: counts by
  month, images with low-confidence dates, conflicts.
- **Monthly Report** (`.pdf`): per-user summary of what was sorted that month.

## Tech stack

Use exactly this stack. Do not add a dependency without asking.

- **Python 3.12**, **FastAPI**, **SQLAlchemy 2.x (async)**, **Alembic**,
  **Pydantic v2**, **`pydantic-settings`** for config, **`httpx`** (async).
- **PostgreSQL** through the **`asyncpg`** driver. **`uvicorn`** runs the app.
- **`cryptography` (Fernet)** encrypts `ToolCredential` secrets at rest, and
  the TOTP secrets stored beside them.
- **`argon2-cffi`** hashes passwords (argon2id).
- **Anthropic Python SDK** for the agent loop.
- **Slack Bolt** for the Phase 1 interface.
- **`python-pptx`** renders the review deck; **`reportlab`** renders the
  Monthly Report PDF.
- **`tzdata`** for the IANA time zone database.
- **`exifread`** reads EXIF capture dates (JPEG, TIFF, HEIC, PNG, WebP). Pure
  Python; it reads metadata only and never decodes the image.
- **`python-multipart`**, which FastAPI needs to accept file uploads.
- Tests: **`pytest`** + **`pytest-asyncio`**, **`respx`** for HTTP mocking.
- Quality: **`ruff`** (lint and format), **`mypy --strict`** on `app/`.

Deployment target is Render's native Python runtime: no system packages.
Every dependency must ship as a pure Python wheel or a manylinux wheel.

Metadata extraction stays behind the `DateExtractor` protocol in
`app/dates/exif.py`, so the parser can be swapped. XMP dates are not read yet.

## Layout

```
app/
  main.py            FastAPI app factory, router wiring, lifespan
  config.py          Settings (pydantic-settings); the only place env is read
  db/                engine, async session factory, Base
  models/            SQLAlchemy ORM models
  schemas/           Pydantic v2 request/response models
  api/               FastAPI routers (thin: validate, call a service, return)
  services/          business logic; no FastAPI or Slack imports here
  dates/             date evidence (EXIF, filename, timestamps) and resolution
  static/            the web page served at / (plain HTML, CSS and ES modules)
  sources/           httpx clients for connected photo sources
  agent/             Anthropic SDK agent loop and its tools
  slack/             Slack Bolt app (Phase 1 interface)
  reports/           review deck (python-pptx) and Monthly Report (reportlab)
  security/
    crypto.py        Fernet encrypt/decrypt; the only module that sees keys
    passwords.py     argon2id hash/verify
    totp.py          RFC 6238 one-time codes
alembic/             migrations
tests/               mirrors app/; unit and integration tests
```

## Rules

### Configuration

- All configuration comes from env through `app/config.py` (`Settings`,
  `pydantic-settings`). No `os.environ` / `os.getenv` anywhere else.
- **The Claude model name is a setting** (e.g. `ANTHROPIC_MODEL`), never a
  constant in code. The same goes for the API key, Slack tokens, the
  database URL and the encryption keys.
- `Settings` fields holding secrets use `SecretStr`.

### Security

- **Encryption keys come from env and are handled only in
  `app/security/crypto.py`.** No other module imports `Fernet`, reads a key,
  or holds a key in a variable. Callers pass plaintext in and get ciphertext
  out (and back).
- Support key rotation with `MultiFernet`: first key encrypts, all keys
  decrypt.
- `ToolCredential` secrets and TOTP secrets are stored only as Fernet
  ciphertext. Never log, return from the API, or send to the model a
  decrypted secret.
- **Passwords are hashed with `argon2-cffi` (argon2id) and nothing else.**
  Do not write a KDF or use `hashlib`/`pbkdf2`/`bcrypt` for passwords. Use
  `PasswordHasher.check_needs_rehash` on successful login.
- **One-time codes are RFC 6238 TOTP implemented with the standard library's
  `hmac`** (and `hashlib`, `struct`, `base64`, `secrets`) in
  `app/security/totp.py`. Do not add a TOTP dependency. Defaults: SHA-1,
  6 digits, 30-second step, ±1 step window. Compare codes with
  `hmac.compare_digest`, and reject a code already used in its step.
  Test against the RFC 6238 Appendix B vectors.

### Time and dates

- Store timestamps as `timestamptz`; in Python, only timezone-aware
  `datetime`s. A naive datetime is a bug, except a raw EXIF value before
  resolution, which is kept alongside its source offset if one exists.
- Load zones with `zoneinfo.ZoneInfo("America/Chicago")` etc.; `tzdata` is a
  runtime dependency so this works on Windows dev machines too. Never fall
  back to UTC silently when a zone fails to load: raise.
- The SLA clock runs in `America/Chicago`. Business-day and due-time logic
  takes the zone from settings and is tested across DST changes.
- An image's sort folder is the local year and month at capture, as
  `YYYY/Mon` with fixed English month abbreviations (`Jan` … `Dec`, from
  `MONTHS` in `app/dates/resolve.py`, never the locale). Lists of folders are
  ordered by calendar (`folder_sort_key`), not alphabetically. If no offset is
  known, use the user's configured zone and mark the date as lower confidence.

### Database

- SQLAlchemy 2.x style only: `Mapped[...]`, `mapped_column`, `select()`,
  `AsyncSession`. No legacy `Query` API.
- One `AsyncSession` per request or job, from a dependency/context manager.
  Do not share sessions across tasks.
- Every schema change ships an Alembic migration in the same change. Review
  autogenerated migrations by hand. Do not edit a migration that has been
  merged.

### Agent

- The agent loop lives in `app/agent/`, using the Anthropic Python SDK with
  tool use. Tools are thin wrappers over `app/services/`.
- The agent proposes; it never applies a sort run, moves or deletes files,
  or changes credentials without explicit user approval through the
  interface.
- Tool results sent to the model contain no secrets and no raw credential
  data.

### Documents

- The review deck is rendered with `python-pptx` and the Monthly Report with
  `reportlab`. **Nothing else writes a document.** No HTML-to-PDF, no
  LibreOffice, no system binaries.

### Web page (`app/static/`)

- One page: choose photos (files, drag and drop, or a folder including its
  subfolders), choose a folder on the user's computer to save into, check the
  plan, copy. Photos are **copied** into `<chosen>/pictures/YYYY/Mon/`; if
  the chosen folder is itself named `pictures`, it's used directly. Choosing a
  source folder (Chrome and Edge) also makes it the place to save, unless one
  was chosen already, so a folder can be sorted where it is in one step; its
  own top-level `pictures` folder is never read as source photos. The
  `pictures` folder is created only when copying starts. Saving
  uses the File System Access API (Chrome and Edge only); in other browsers
  the plan still shows but nothing can be saved.
- The server never sees the folders or stores photos: it only reads dates
  from the bytes the page sends (the first 1 MB of each file, or the whole
  file when that held no EXIF date). Rules the page must keep:
  - Never change, move or delete an original.
  - Show the plan and get confirmation before writing anything.
  - Never overwrite. If the same photo (identical bytes) is already in its
    folder, skip it; a different file with the same name gets ` (1)`, ….
  - Write the `pictures/photo-sort-log-*.json` undo log before the first
    copy. Undo deletes only copies that run made, and keeps any whose size
    or modified time changed since.
- There is no JavaScript test runner in the stack: check page changes in a
  real browser (Playwright, with the browser's private file system standing
  in for a picked folder) before finishing. Don't intercept `/api/preview`
  with `route.fetch()`: it corrupts uploads of folder-picked files; adjust
  responses inside the page instead.

### HTTP

- Outbound HTTP uses a shared `httpx.AsyncClient` with explicit timeouts.
- Tests mock HTTP with `respx`; no test touches the real network.

### Slack (Phase 1)

- Slack Bolt (async) in `app/slack/`. Handlers acknowledge within 3 seconds
  and push longer work to a background task.
- Slack handlers call services; they hold no business logic.

## Code style

- Full type hints. `mypy --strict` must pass on `app/`.
- `ruff check` and `ruff format` must pass. Let `ruff format` decide layout.
- Pydantic v2 APIs only (`model_validate`, `model_dump`, `ConfigDict`,
  `field_validator`). No v1 `class Config` or `.dict()`.
- `async` all the way down for I/O; no blocking calls (file I/O on large
  images, CPU-heavy parsing) on the event loop: use `asyncio.to_thread`.

## Commands

```bash
uvicorn app.main:app --reload
```

```bash
alembic revision --autogenerate -m "describe change"
```

```bash
alembic upgrade head
```

```bash
pytest
```

```bash
ruff check . && ruff format --check .
```

```bash
mypy app/
```

## Testing

- `pytest-asyncio` for async tests. Integration tests run against a real
  PostgreSQL (from `TEST_DATABASE_URL`), each test in a rolled-back
  transaction.
- Date resolution has table-driven tests: every evidence source, conflicts
  between them, missing offsets, DST edges, leap days, bad EXIF values.
- Crypto, password and TOTP modules have their own tests, including RFC 6238
  vectors and key rotation.
- Before finishing a change, run `ruff`, `mypy` and `pytest`, and report any
  failure as it is.
