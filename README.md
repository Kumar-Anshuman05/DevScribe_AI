# DevScribe AI — Intelligent Technical Content Platform

> **"Think. Research. Write. Validate."**  
> **Course Context**: B.Tech CSE (AI/ML) — Generative AI Applications (BTIN337) CIA-P Project  
> **Architecture Baseline**: `4.3.3`

DevScribe AI is a full-stack agentic technical authoring platform built with Next.js, TypeScript, LangGraph.js, Groq LPU inference, Supabase Auth, PostgreSQL, Prisma, and Inngest. Users can submit technical blog or tutorial generation requests, close their browser or sign out while background agents run durably on the server, and return later to track telemetry and read validated articles.

---

## 1. Main Features

- **5-Agent Cognitive Pipeline + Supervisor (`LangGraph.js` + `Groq SDK`)**:
  1. **Research Agent**: Performs grounded web search (`duckduckgo` or `tavily`) with untrusted data isolation (`<untrusted_research_data>` envelopes) and structured synthesis.
  2. **Planning Agent**: Produces a pedagogical outline with section target word counts and learning objectives.
  3. **Content Writer Agent**: Authors production-grade Markdown prose with language-tagged fenced code blocks.
  4. **AST Code Validator**: Deterministically parses generated code blocks using `@babel/parser` (JavaScript/TypeScript), native JSON, YAML, and delimiter/structural checks (Python/Go/Rust/SQL) without ever executing generated code on the host runtime.
  5. **Quality Reviewer Agent**: Evaluates drafts on a strict 100-point rubric (30 Technical Accuracy, 30 Code Completeness, 20 Pedagogy, 20 Formatting/SEO) with a bounded cyclic revision loop (up to 2 revisions, passing threshold `>= 85`).
- **Centralized Multi-Model Groq Allocation & Pipeline Wait Budget**:
  - Role-specific model mapping (`openai/gpt-oss-20b` for Research, Planning, Review; `openai/gpt-oss-120b` for Writer and Code Validator configuration) with bounded cross-model fallback chains and opt-in preview fallback (`qwen/qwen3.8-27b` disabled by default).
  - Header-aware rate-limit handling (`retry-after`, Groq reset headers), per-model serialization, and a shared 120-second cumulative wait budget (`PIPELINE_MAX_WAIT_BUDGET_MS`) per workflow run.
- **Browser-Independent Durable Background Execution (`Inngest` + `PostgreSQL`)**:
  - Job submission persists `GenerationJob` and `OutboxEvent` records atomically, dispatches to Inngest, and executes server-side workflows even if the user closes their tab or signs out.
  - Durable LangGraph checkpoints (`@langchain/langgraph-checkpoint-postgres`), monotonic progress tracking, and periodic outbox recovery cron (`recoverOutboxEvents`).
- **Authentication & User Profile (`Supabase Auth SSR` + `Prisma`)**:
  - Dedicated Sign In and Sign Up pages with show/hide password controls, password matching validation, Full Name metadata capture, and email verification support.
  - Profile dropdown and dedicated **Account Profile** page (`/dashboard/profile`) displaying initials avatar, name, email, member-since date, user-scoped job statistics (`Total`, `Completed`, `Currently Processing`), display name editing, and safe **Sign Out** (which never cancels active background jobs).
- **Dashboard, Job History & Article Reader**:
  - Overview metrics, dedicated Job History (`/dashboard/jobs`) with status filters (`All`, `Processing`, `Completed`, `Failed`), live 5-agent job telemetry (`/dashboard/jobs/[id]`), Article Library (`/dashboard/articles`), and GFM syntax-highlighted Markdown reader (`/dashboard/articles/[id]`).
- **Security & Enterprise Reliability Controls**:
  - Edge middleware, server layout, and API authorization checks on every protected route; strict `userId` tenant isolation.
  - Fenced idempotency engine (`Idempotency-Key` + canonical deep JSON hashing + reservation leases).
  - Dual outbox dispatchers (`job.created` -> Inngest; `job.completed` / `job.failed` -> signed webhooks), SHA-256 scoped API keys, AES-256-GCM encrypted webhook secrets, DNS socket pinning, and anti-SSRF protections.

---

## 2. Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend & App Router** | Next.js 15, React 19, TypeScript, Tailwind CSS, Lucide Icons, `react-markdown`, `remark-gfm`, `rehype-highlight` |
| **Authentication** | Supabase Auth (`@supabase/supabase-js`, `@supabase/ssr`) |
| **Database & ORM** | PostgreSQL (Supabase / PgBouncer), Prisma ORM (`@prisma/client`), `pg` |
| **Background Orchestration** | Inngest (`inngest`) + PostgreSQL Transactional Outbox |
| **AI & Agent Workflow** | LangGraph.js (`@langchain/langgraph`, `@langchain/langgraph-checkpoint-postgres`), Groq SDK (`groq-sdk`), Zod |
| **Validation & Parsing** | `@babel/parser`, `yaml`, JSON parser, Zod |
| **Testing** | Node.js built-in test runner (`node --test`) with custom `@/` TS module loader (`tests/register.mjs`) |

---

## 3. Five-Agent Architecture & Groq Model Registry

```text
[User Submits Topic]
        │
        ▼
  POST /api/v1/jobs  ──► Transactional DB Commit (GenerationJob + OutboxEvent)
        │
        ▼
  Inngest Workflow ("devscribe/job.created")  [Independent of browser session]
        │
        ▼
  LangGraph.js Supervisor + PostgresSaver Checkpointer
   ├─► 1. Research Agent        (openai/gpt-oss-20b   -> fallback: openai/gpt-oss-120b)
   ├─► 2. Planning Agent        (openai/gpt-oss-20b   -> fallback: openai/gpt-oss-120b)
   ├─► 3. Content Writer Agent  (openai/gpt-oss-120b  -> fallback: openai/gpt-oss-20b)
   ├─► 4. Code Validator Node   Deterministic Babel/JSON/YAML/delimiter AST checks
   └─► 5. Quality Reviewer      (openai/gpt-oss-20b   -> fallback: openai/gpt-oss-120b)
            │
            ├── score < 85 & revisionCount < 2 ──► Route back to Writer (Revision Loop)
            └── score >= 85 or max revisions   ──► persistCompletedJobArticle()
```

---

## 4. Background Job Execution & Session Independence

Background generation never runs inside React components and never depends on an open browser tab or active login cookie:

1. **Request & Persistence**: `POST /api/v1/jobs` authenticates the user via Supabase cookie session or scoped Bearer API key (`ds_live_*`), checks `Idempotency-Key`, and atomically creates a `GenerationJob` (`QUEUED`) + `OutboxEvent` (`job.created`).
2. **Durable Dispatch**: `dispatchJobOutboxEvent` hands the event to Inngest (backed up every 2 minutes by the `recoverOutboxEvents` cron in `src/lib/inngest/functions/outboxRecovery.ts`).
3. **Server-Side Execution**: Inngest invokes `generationWorkflow` at `/api/inngest`. The workflow loads job parameters directly from PostgreSQL, calls Groq using server-side `GROQ_API_KEY`, writes node progress (`progress` `0` -> `95%` -> `100%`) and `GenerationEvent` logs to PostgreSQL, and checkpoints graph state with `PostgresSaver`.
4. **Survival Across Logout / Browser Closure**: Signing out only clears the client's Supabase Auth session cookie. Neither Sign Out nor closing the tab touches `GenerationJob` or `OutboxEvent` records.
5. **Return & Retrieval**: When the user logs back in from any session, `/dashboard` and `/dashboard/jobs` query persisted PostgreSQL records strictly scoped by `where: { userId }`, allowing the user to inspect live progress or reopen the completed article (`/dashboard/articles/[id]`).

---

## 5. Authentication Flow & User Profile

- **Sign Up (`/signup`)**: Collects Full Name, Email, Password, and Confirm Password with visibility toggles and validation. Calls `supabase.auth.signUp()` storing `full_name` in user metadata while respecting Supabase email verification settings.
- **Sign In (`/login`)**: Validates credentials with show/hide password toggle, sanitizes `redirectedFrom` against open redirects, and authenticates via `supabase.auth.signInWithPassword()`.
- **Route & API Protection**:
  - `src/middleware.ts` protects `/dashboard/*` and redirects unauthenticated visitors to `/login`.
  - `src/app/dashboard/layout.tsx` enforces server-side user verification and syncs the Prisma `User` record cleanly.
  - `/api/v1/*` routes verify the caller independently via Supabase session or scoped Bearer API key and enforce `userId` ownership checks.
- **User Profile (`/dashboard/profile` & `/api/v1/profile`)**:
  - Displays initials avatar, display name, email address, account creation date, and user-scoped stats (`totalJobs`, `completedJobs`, `processingJobs`).
  - `PATCH /api/v1/profile` validates and updates the authenticated user's own display name in PostgreSQL and Supabase `user_metadata` without exposing sensitive credentials or internal IDs.
- **Sign Out**: Available in both the header profile dropdown (`src/components/layout/Navbar.tsx`) and `/dashboard/profile`. Signs out via `supabase.auth.signOut()`, refreshes client router state, redirects to `/login`, and preserves all jobs and articles.

---

## 6. Project Folder Structure

```text
├── prisma/
│   ├── schema.prisma                     # Relational PostgreSQL schema
│   └── migrations/                       # Prisma SQL migrations
├── src/
│   ├── middleware.ts                     # Next.js edge route guard (/dashboard/*, /login, /signup)
│   ├── app/
│   │   ├── page.tsx                      # Public landing page
│   │   ├── layout.tsx                    # Root HTML shell
│   │   ├── (auth)/
│   │   │   ├── login/page.tsx            # Sign In page
│   │   │   └── signup/page.tsx           # Registration page
│   │   ├── dashboard/
│   │   │   ├── layout.tsx                # Protected server dashboard shell + profile nav sync
│   │   │   ├── loading.tsx               # Dashboard loading skeleton
│   │   │   ├── page.tsx                  # Overview metrics & recent generation jobs
│   │   │   ├── generate/page.tsx         # Generation Studio form with safe Idempotency-Key retries
│   │   │   ├── jobs/page.tsx             # Full Job History with status filters
│   │   │   ├── jobs/[id]/page.tsx        # Live 5-agent job telemetry & progress monitor
│   │   │   ├── articles/page.tsx         # User Article Library
│   │   │   ├── articles/[id]/page.tsx    # GFM Markdown reader + quality rubric + sources
│   │   │   ├── profile/page.tsx          # Account Profile & user job statistics
│   │   │   ├── api-keys/page.tsx         # Scoped SHA-256 API key management
│   │   │   └── webhooks/page.tsx         # Webhook subscription management
│   │   └── api/
│   │       ├── inngest/route.ts          # Inngest background workflow serve handler
│   │       ├── docs/route.ts             # OpenAPI 3.1 specification endpoint
│   │       └── v1/
│   │           ├── profile/route.ts      # GET / PATCH authenticated user profile & stats
│   │           ├── jobs/                 # POST (fenced idempotency) & GET jobs + [id] telemetry
│   │           ├── articles/             # Authenticated user articles list & detail ([id]/slug)
│   │           ├── api-keys/             # Create, list, and revoke API keys
│   │           ├── webhooks/             # Register and manage webhook endpoints
│   │           └── health/route.ts       # PostgreSQL & Groq health probe
│   ├── components/
│   │   ├── articles/ArticleMarkdown.tsx  # Syntax-highlighted Markdown renderer
│   │   ├── layout/Navbar.tsx             # Responsive header, profile dropdown & Sign Out
│   │   ├── profile/ProfileView.tsx       # Profile details, stats & display-name editor
│   │   └── ui/index.tsx                  # Reusable UI primitives
│   └── lib/
│       ├── agents/                       # LangGraph workflow, 5 agent nodes, progress, telemetry, checkpointer
│       ├── auth/                         # Auth validation, resolveUserAuth, API key hashing
│       ├── forms/generationForm.ts       # Pure form validation & payload builder
│       ├── groq/                         # Model registry, rate limiter, pipeline wait budget, health check
│       ├── idempotency/                  # Canonical JSON serializer & fenced idempotency guard
│       ├── inngest/                      # Inngest client, generationWorkflow, outboxRecovery
│       ├── jobs/jobPolling.ts            # StrictMode-safe job poller & safe submission helper
│       ├── outbox/inngestDispatcher.ts   # Reliable SKIP LOCKED job.created dispatcher
│       ├── profile/profileService.ts     # User profile sync, validation & scoped job stats
│       ├── search/search.ts              # DuckDuckGo / Tavily grounding search
│       ├── supabase/                     # Supabase SSR client & server helpers
│       └── webhooks/                     # AES-256-GCM crypto, pinned HTTP client, dispatcher, verifier
└── tests/                                # Automated production-module tests (`npm test`)
```

---

## 7. Required Environment Variable Names

Configure these variables in `.env.local` or `.env` (see `.env.example` for template format; never commit real secrets):

| Variable Name | Purpose |
| :--- | :--- |
| `DATABASE_URL` | PostgreSQL connection string for Prisma queries (supports PgBouncer pooler) |
| `DIRECT_URL` | Direct PostgreSQL connection string for Prisma migrations |
| `CHECKPOINTER_DATABASE_URL` | Dedicated session PostgreSQL URL for LangGraph `PostgresSaver` |
| `DATABASE_SSL` | Enables explicit SSL configuration (`true` / `false`) in non-production environments |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | Controls TLS verification in non-production; production enforces `true` |
| `DATABASE_SSL_CERT` | Optional custom CA PEM certificate |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL for Auth SSR & client auth |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase public anonymous key for Auth SSR & browser client |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase server-only service role key (optional if used by admin scripts) |
| `GROQ_API_KEY` | Server-side Groq API key for LLM inference |
| `GROQ_MODEL_FAST` | Legacy fallback identifier for fast Groq model |
| `GROQ_MODEL_REASONING` | Legacy fallback identifier for reasoning Groq model |
| `GROQ_MODEL_RESEARCHER` | Optional per-agent override for Research Agent |
| `GROQ_MODEL_PLANNER` | Optional per-agent override for Planning Agent |
| `GROQ_MODEL_WRITER` | Optional per-agent override for Content Writer Agent |
| `GROQ_MODEL_CODE_VALIDATOR` | Optional per-agent override for Code Validator config |
| `GROQ_MODEL_REVIEWER` | Optional per-agent override for Quality Reviewer Agent |
| `GROQ_ENABLE_PREVIEW_FALLBACK` | Opt-in flag (`true`) to enable `qwen/qwen3.8-27b` fallback (disabled by default) |
| `RESEARCH_SEARCH_PROVIDER` | Search provider (`duckduckgo` or `tavily`) |
| `TAVILY_API_KEY` | Optional API key when `RESEARCH_SEARCH_PROVIDER=tavily` |
| `INNGEST_EVENT_KEY` | Inngest event key (`local` for local Inngest Dev Server) |
| `INNGEST_SIGNING_KEY` | Inngest signing key (`local` for local Inngest Dev Server) |
| `INNGEST_BASE_URL` | Optional Inngest base URL override |
| `WEBHOOK_ENCRYPTION_KEY` | 64-character hex string (32 bytes) for AES-256-GCM webhook secret encryption |
| `NEXT_PUBLIC_APP_URL` | Public base URL of the application (`http://localhost:3000` locally) |

---

## 8. Local Setup & Running the Application

```bash
# 1. Install dependencies
npm install

# 2. Copy the environment template and configure your credentials
cp .env.example .env.local

# 3. Validate schema, generate Prisma client, and apply migrations
npx prisma validate
npx prisma generate
npx prisma migrate deploy

# 4. Run Next.js development server
npm run dev

# 5. (In a separate terminal) Run the Inngest Dev Server for local background jobs
npx inngest-cli@latest dev -u http://localhost:3000/api/inngest
```

Open `http://localhost:3000` to access DevScribe AI.

---

## 9. Running Tests & Quality Checks

```bash
# Run the full automated test suite
npm test

# TypeScript strict type verification
npx tsc --noEmit

# ESLint check
npm run lint

# Production build check (Prisma generate + Next.js build)
npm run build
```

---

## 10. Deployment Overview

DevScribe AI targets **Vercel** (Next.js App Router & `/api/inngest`), **Supabase** (Auth + PostgreSQL), and **Inngest Cloud** (durable workflow orchestration & `/api/inngest` cron recovery):

1. Configure all required environment variables in Vercel Project Settings (production uses `NODE_ENV=production` with strict TLS `rejectUnauthorized: true`).
2. Ensure Prisma schema migrations are applied to the production PostgreSQL database (`npx prisma migrate deploy`).
3. Sync the deployed `/api/inngest` endpoint with Inngest Cloud so `generate-technical-article` and `recover-outbox-events` execute reliably in the background.
