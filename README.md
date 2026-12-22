# Bank Statement Converter

Converts bank statement PDFs (and scanned images) to Excel.

## Structure

```
/frontend   React SPA (Vite + TanStack Router), calls the backend over /api
/backend    Plain Node HTTP server: POST /api/convert, serves frontend/dist statically
```

The backend is the only thing that talks to bank-parsing logic, OCR.space, and the
filesystem. The frontend never touches PDFs directly — it uploads to `/api/convert`
and downloads the returned `.xlsx`.

## Setup

```
npm install          # installs both workspaces
```

Copy env examples and fill in real values:

```
cp frontend/.env.example frontend/.env   # VITE_API_BASE_URL
cp backend/.env.example backend/.env     # OCR_SPACE_API_KEY
```

## Development

Run both in separate terminals (or use `run-dev.cmd` on Windows, which does this for you):

```
npm run dev:backend    # http://localhost:8080  (POST /api/convert)
npm run dev:frontend   # http://localhost:5200  (proxies /api to :8080)
```

## Production

```
npm run build   # builds frontend/dist
npm run start   # builds, then runs the backend, which also serves frontend/dist
```

Single process, single port — same deploy model as before (e.g. Render), just backed
by a plain Node server instead of TanStack Start's SSR entry.

## Deployment

This is a single monorepo, but `/frontend` and `/backend` deploy as two independent
processes on two different platforms:

- **Frontend → Vercel.** Set the project's root directory to `frontend`. Build
  command `npm run build`, output directory `dist`. Required env vars:
  - `VITE_API_BASE_URL` — the backend's deployed URL (e.g. `https://api.example.com`).
    Leave empty only if frontend and backend somehow share one origin.
  - `VITE_APP_BASE_PATH` (optional, defaults to `/`)

- **Backend → Hostinger.** Set the app's root directory to `backend`, start command
  `npm run start` (runs `node src/server.js`). Required env vars:
  - `PORT` — leave unset if Hostinger assigns its own; the server reads it from
    the environment and falls back to `8080` locally.
  - `ALLOWED_ORIGIN` — comma-separated list of origins allowed to call `/api/*`
    (the deployed frontend's URL, plus any Vercel preview-deployment URLs).
  - `OCR_SPACE_API_KEY`
  - the Gemini settings in the table below; without them scans are read by OCR only

  `GET /api/health` answers `{ status, commit, invoiceEnabled }`: compare `commit` with the pushed one to see
  that a deploy went live.

  For an SSH-accessible Hostinger VPS, `.github/workflows/deploy-backend.yml` deploys
  the backend when changes are pushed to `main`, or when run manually from GitHub
  Actions. Configure these repository secrets/settings first:

  - Secrets: `HOSTINGER_HOST`, `HOSTINGER_SSH_USER`, `HOSTINGER_SSH_PRIVATE_KEY`,
    `HOSTINGER_SSH_KNOWN_HOSTS`, and `HOSTINGER_RESTART_COMMAND`.
  - Variables: `HOSTINGER_DEPLOY_PATH` (absolute backend app directory) and optional
    `HOSTINGER_SSH_PORT` (defaults to `22`).

  `HOSTINGER_RESTART_COMMAND` must restart the Node process managed on the VPS. Keep
  the private key out of the repository; add its contents as the GitHub secret. This
  SSH workflow is for VPS deployments. Hostinger's managed Node.js Web/Cloud hosting
  should use its GitHub integration in hPanel, which handles builds and restarts.

Each folder has its own `package.json`, `.env.example`, and `.gitignore` and builds/
runs correctly with the other folder absent — neither depends on files outside its
own directory. Because the two are on different origins in this deploy, the backend's
CORS headers are driven entirely by `ALLOWED_ORIGIN`, not hardcoded to localhost.

## Environment variables

Backend (`backend/.env` or the host's settings). `backend/.env.example` explains them.

| Variable | Needed | Default | What it does |
| --- | --- | --- | --- |
| `ALLOWED_ORIGIN` | yes | `http://localhost:5200` | Web addresses allowed to call the API, comma separated |
| `OCR_SPACE_API_KEY` | yes | none | OCR for pages Gemini did not read; without it only local Tesseract is used |
| `BANK_AI_FALLBACK` | yes | off | `true`: Gemini reads scans and statements that fail the checks |
| `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` | A or B | none | A: Gemini through Vertex AI (`True`, project id, `global`). Outside Google Cloud the server user also needs `gcloud auth application-default login` |
| `GEMINI_API_KEY`, `GEMINI_BILLING_CONFIRMED` | A or B | none | B: Gemini with an API key, and `true`. Leave the three settings of A unset |
| `PORT` | no | `8080` | Port to listen on |
| `INVOICE_ENABLED` | no | on | `false`: turns off `/api/invoice/*` and `/api/fuel-register/*` |
| `TESSERACT_PATH` | no | found by itself | Full path of the Tesseract program |
| `GEMINI_MODEL_BANK` | no | `gemini-3.8-flash` | Model for bank statements |
| `BANK_AI_MAX_PAGES` | no | `60` | Pages per file sent to Gemini |
| `BANK_AI_CONCURRENCY` | no | `4` | Gemini calls at once per file |
| `GEMINI_MAX_CONCURRENT` | no | `6` | Gemini calls at once for all users |
| `BANK_AI_IMAGE_PX` | no | `1600` | Long side of the page pictures |
| `OCR_BUDGET_SECONDS` | no | `60` | Time limit for OCR per file |
| `OCR_CONCURRENCY` | no | `4` | Pages in OCR at once |
| `BANK_AI_THINKING` | no | `low` | Gemini reasoning level; `off` sends none |
| `BANK_READER_PRIMARY`, `BANK_READER_ESCALATE` | no | `gemini`, none | Reader for all pages, and another one for the failing pages (`claude` or `gemini-pro`) |
| `GEMINI_MODEL_BANK_PRO`, `BANK_CLAUDE_MODEL`, `ANTHROPIC_API_KEY` | no | none | Used only with those two |
| `GEMINI_USAGE_LOG`, `USD_INR`, `GEMINI_PRICE_INPUT_PER_M`, `GEMINI_PRICE_OUTPUT_PER_M` | no | on, `88`, price list | Cost lines in the server log |

Not used when `INVOICE_ENABLED=false`: `INVOICE_PROVIDER`, `INVOICE_PARTY_SIDE`, `INVOICE_CLIENT`, `INVOICE_DATA_DIR`,
`INVOICE_HSN_DICTIONARY`, `INVOICE_HSN_REREAD`, `INVOICE_DEBUG_RAW`, `INVOICE_LLM_API_KEY`, `INVOICE_LLM_MODEL`,
`INVOICE_LLM_CONCURRENCY`, `INVOICE_LLM_TIMEOUT_MS`, `GEMINI_MODEL`, `GEMINI_MODEL_INVOICE`, `GEMINI_MODEL_HANDWRITTEN`,
`GEMINI_MODEL_FUEL_FIRST`, `GEMINI_MODEL_FUEL_SECOND`, `GEMINI_MODEL_FUEL_ARBITER`, `GEMINI_CONCURRENCY`,
`FUEL_REGISTER_SAVED_READING`, `SARVAM_API_KEY`, `SARVAM_DPA_CONFIRMED`, `SARVAM_TIMEOUT_MS`.

Frontend (set before the build): `VITE_API_BASE_URL` (the backend's address), `VITE_APP_BASE_PATH` (optional),
`VITE_INVOICE_ENABLED` (`false` hides the Invoices and Doc OCR tabs; shown by default).

## Tests

```
npm test   # runs backend/tests via node --test
```

Some tests are skipped unless you drop real sample PDFs into `backend/tmp/` (see the
test files for expected filenames) — these are optional local fixtures, not committed.

## Notes on this structure

- The app used to run as a single TanStack Start (SSR) process. This restructure
  converts the frontend to a plain client-side SPA and the backend to a plain Node
  `http` server, so the two can live and deploy as clearly separate concerns. This
  means the app no longer does server-side rendering — routes are client-rendered
  only, and per-route `<title>`/meta tags set via TanStack Router's `head()` option
  are not applied to the document (only the static `<title>` in `frontend/index.html`
  is used). If SEO/SSR matters for public marketing pages, that's a tradeoff worth
  revisiting.
- Client-side auth is a localStorage session only. `/api/convert`
  still has no server-side auth check — same as before this restructure.
# bankstatement_converter
