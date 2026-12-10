# UpToSkills Recreation

A full-stack recreation and improvement of the UpToSkills public platform and Interns OS portal. The project combines a React frontend, a Node.js/TypeScript backend, PostgreSQL persistence, authentication, AI assistant interfaces, and a foundation for Retrieval-Augmented Generation (RAG).

**GitHub repository:** https://github.com/Anurag-Deshmukh13/uptoskills-ai-backend

## Table of Contents

- [Project Overview](#project-overview)
- [Features](#features)
- [Technology Stack](#technology-stack)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Environment Configuration](#environment-configuration)
- [Database](#database)
- [Backend API](#backend-api)
- [AI and RAG Integration](#ai-and-rag-integration)
- [Testing and Verification](#testing-and-verification)
- [Project Status](#project-status)
- [Security](#security)
- [Collaboration](#collaboration)
- [Future Work](#future-work)

## Project Overview

UpToSkills Recreation aims to recreate and improve the UpToSkills public platform while maintaining the Interns OS workspace experience.

The application includes:

- A public-facing website and user workflows.
- Authentication, registration, and role-based access.
- Candidate dashboards and Interns OS workspace screens.
- Public and Interns OS AI assistant interfaces.
- A Node.js backend with REST APIs.
- PostgreSQL database integration.
- Conversation history and session-specific chat management.
- Message feedback and knowledge contribution workflows.
- Admin review and approval of knowledge contributions.
- An AI provider gateway configured to use NVIDIA Nemotron.

## Features

### Frontend

- Public website pages for jobs, internships, events, competitions, and other platform services.
- Authentication and registration interfaces.
- Protected routes and role-aware UI.
- Candidate dashboards and Interns OS workspace pages.
- Public and Interns OS AI assistant interfaces.
- Movable AI assistant widget.
- Responsive layouts and reusable components.

### Backend

- Native Node.js HTTP server using TypeScript.
- REST API endpoints.
- PostgreSQL connection through the `pg` package.
- Database schema migrations.
- Authentication using Bearer tokens and HttpOnly cookies.
- Password hashing using scrypt.
- Hashed session tokens and session expiry.
- Role-based authorization.
- Conversation creation, retrieval, message persistence, and reset.
- Message feedback with rating and comments.
- Knowledge contribution submission.
- Admin-only contribution listing, approval, and rejection.
- Transactional knowledge document promotion.

### User Roles

The backend supports role-aware access for users such as:

- Candidate
- Intern
- Team Lead
- Admin

Administrative operations are restricted to authorized admin accounts.

## Technology Stack

| Area | Technologies |
|---|---|
| Frontend | React 18, TypeScript, Vite 6 |
| Styling | Tailwind CSS |
| Routing | React Router 7 |
| Backend | Node.js, TypeScript, native HTTP |
| Database | PostgreSQL |
| Database driver | `pg` |
| AI provider | NVIDIA Nemotron |
| AI gateway | OpenRouter |
| Testing | Vitest |
| Development | tsx, npm |
| Deployment | Vercel for the existing frontend deployment |

## Architecture

The application follows a frontend/backend architecture.

```text
React Frontend
      |
      | HTTP / REST API
      v
Node.js + TypeScript Backend
      |
      +---- Authentication and Authorization
      |
      +---- Conversation Management
      |
      +---- Message Feedback
      |
      +---- Knowledge Contribution Management
      |
      +---- AI Gateway
      |
      v
PostgreSQL Database
      |
      +---- Users and Sessions
      +---- Conversations and Messages
      +---- Message Feedback
      +---- Knowledge Contributions
      +---- Knowledge Documents
```

The AI gateway currently uses NVIDIA Nemotron as its configured production provider. RAG retrieval integration is a separate pending integration with the RAG team.

## Project Structure

```text
uptoskills-recreation/
│
├── public/                 # Static assets
├── src/                    # React frontend
│   ├── components/
│   ├── pages/
│   ├── services/
│   └── ...
│
├── server/                 # Node.js backend
│   ├── ai/                 # AI providers, router and prompts
│   ├── db/                 # PostgreSQL schema and database services
│   ├── index.ts            # HTTP server and API routes
│   ├── security.ts         # Authentication and security utilities
│   └── ...
│
├── docs/                   # Project documentation
├── api/                    # API deployment-related files
├── .env.example            # Environment variable template
├── package.json
├── tsconfig.json
├── tsconfig.server.json
└── README.md
```

## Getting Started

### Prerequisites

Install the following:

- Node.js (compatible with the project's package configuration)
- npm
- PostgreSQL
- Git

### 1. Clone the repository

```bash
git clone https://github.com/Anurag-Deshmukh13/uptoskills-ai-backend.git
cd uptoskills-ai-backend
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a local environment file using the example:

**PowerShell:**

```powershell
Copy-Item .env.example .env
```

Update the local `.env` file with your database and AI provider configuration.

Never commit `.env` or expose API keys.

### 4. Configure PostgreSQL

Create a PostgreSQL database named:

```sql
CREATE DATABASE uptoskills_ai;
```

Configure the database connection using `DATABASE_URL` or the supported PostgreSQL environment variables.

The backend runs the database schema migrations during startup.

### 5. Start the backend

```bash
npm run server:dev
```

The development API server runs at:

```text
http://localhost:5000
```

### 6. Start the frontend

Open another terminal:

```bash
npm run dev
```

Vite runs the frontend development server and proxies `/api` requests to the backend. The proxy target can be configured using `API_PROXY_TARGET`.

## Environment Configuration

Use `.env.example` as the configuration reference.

Important configuration rules:

- Keep API keys and passwords in server-side environment variables.
- Never expose secrets through variables prefixed with `VITE_`.
- Configure PostgreSQL using `DATABASE_URL` or supported `PG*` variables.
- Configure the NVIDIA Nemotron provider using the project's OpenRouter configuration.
- Keep `.env` out of Git.

The active AI configuration uses:

| Setting | Value |
|---|---|
| Provider | OpenRouter – NVIDIA Nemotron |
| Model | `nvidia/nemotron-3.5-super-vl:free` |
| Provider order | `openrouter_nemotron` |
| Model policy | Free-tier model only |

Provider credentials remain server-side.

## Database

The project uses PostgreSQL with the `pg` Node.js package.

Main schema file:

```text
server/db/schema.sql
```

Important database tables include:

| Table | Purpose |
|---|---|
| `users` | User accounts and roles |
| `sessions` | Authentication sessions |
| `conversations` | Conversation metadata |
| `messages` | Persisted conversation messages |
| `message_feedback` | Ratings and feedback on assistant messages |
| `knowledge_contributions` | User-submitted knowledge suggestions and review status |
| `knowledge_documents` | Approved knowledge documents |

### Conversation Management

Conversation functionality includes:

- Unique conversation IDs.
- Separate conversation ownership by user.
- Conversation history retrieval.
- Message persistence.
- Bounded history retrieval.
- Conversation reset while preserving the conversation record.

### Knowledge Contribution Workflow

```text
Intern submits a suggestion
          |
          v
Knowledge contribution saved
          |
          v
       Pending
          |
          v
     Admin review
       /     \
      /       \
 Approve      Reject
    |            |
    v            v
Knowledge     Rejected
 document
 created
```

Approval promotes the contribution into `knowledge_documents` and updates its review metadata within a database transaction. Rejected and pending contributions are not promoted.

## Backend API

The backend exposes REST endpoints under `/api`.

Important endpoint groups include:

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/health` | Health check |
| POST | `/api/auth/register` | User registration |
| POST | `/api/auth/login` | User login |
| POST | `/api/auth/logout` | Logout |
| GET | `/api/conversations` | List conversations |
| POST | `/api/conversations` | Create conversation |
| GET | `/api/conversations/:id` | Retrieve conversation |
| GET | `/api/conversations/:id/messages` | Retrieve messages |
| POST | `/api/conversations/:id/messages` | Save a user message |
| POST | `/api/conversations/:id/reset` | Reset conversation history |
| POST | `/api/messages/:id/feedback` | Submit or update message feedback |
| POST | `/api/interns/suggestions` | Submit a knowledge contribution |
| GET | `/api/admin/knowledge-contributions` | Admin contribution listing |
| POST | `/api/admin/knowledge-contributions/:id/approve` | Approve and promote a contribution |
| POST | `/api/admin/knowledge-contributions/:id/reject` | Reject a contribution |
| POST | `/api/ai/chat` | AI chat |
| GET | `/api/ai/status` | Public AI provider status |

Protected endpoints require authentication. Administrative endpoints require the admin role. Ownership and role checks are enforced by the backend.

Refer to the API documentation and implementation for complete request and response schemas.

## AI and RAG Integration

### AI Provider

The backend AI gateway is configured to use only:

**NVIDIA Nemotron through OpenRouter**

- Model: `nvidia/nemotron-3.5-super-vl:free`
- Provider credentials are kept on the server.
- No alternate production model provider or model fallback is enabled.

### RAG Integration Status

The backend provides:

- Knowledge contribution submission.
- Admin review and approval.
- PostgreSQL storage for approved knowledge documents.
- An AI chat endpoint capable of receiving evidence.

**The RAG team's retrieval integration is still pending.**

The current backend does not independently retrieve approved `knowledge_documents` from PostgreSQL and inject them into AI prompts. The existing chat endpoint accepts evidence supplied in the request. This needs to be replaced or validated through trusted server-side retrieval as part of the RAG integration.

The RAG team should coordinate on:

1. Retrieval of approved documents.
2. Document filtering by audience (`public` or `interns_os`).
3. Evidence formatting and metadata.
4. Retrieval and relevance testing.
5. End-to-end integration with the Nemotron AI gateway.

Pending and rejected contributions must never be included in active knowledge retrieval.

## Testing and Verification

The project uses Vitest for automated tests.

Run the full test suite:

```bash
npm test
```

Run server TypeScript validation:

```bash
npx tsc -p tsconfig.server.json --noEmit
```

Run the frontend TypeScript check:

```bash
npm run typecheck
```

Run the production build:

```bash
npm run build
```

### Latest Backend Verification

| Check | Result |
|---|---|
| Server TypeScript validation | PASS |
| Full automated test suite | PASS |
| Test files | 26 |
| Tests passed | 204 |
| Conversation APIs | Manually verified |
| Authentication and role enforcement | Manually verified |
| PostgreSQL migrations | Manually verified |
| Feedback workflow | Manually verified |
| Knowledge contribution submission | Manually verified |
| Admin approval and rejection | Manually verified |
| Duplicate approval/rejection protection | Manually verified |

These results reflect the latest local verification. They do not constitute production deployment, penetration testing, or end-to-end RAG verification.

## Project Status

### Implemented

- Public frontend and Interns OS interfaces.
- Authentication and role-based authorization.
- PostgreSQL database integration and schema migrations.
- Conversation and message management.
- Message feedback.
- Knowledge contribution submission.
- Admin contribution review, approval, and rejection.
- Transactional knowledge document promotion.
- NVIDIA Nemotron AI provider configuration.
- Backend automated tests.

### Pending

- RAG team retrieval integration.
- Trusted server-side evidence retrieval.
- Production backend hosting and API configuration.
- Production PostgreSQL provisioning and verification.
- End-to-end production AI and RAG testing.
- Production monitoring, backups, and operational hardening.
- Formal security and accessibility reviews.

## Security

Security measures include:

- Server-side password hashing using scrypt.
- Hashed session tokens.
- HttpOnly cookie support.
- Session expiry and logout handling.
- Role-based access control.
- Conversation ownership checks.
- Server-side input validation.
- Admin-only knowledge review endpoints.
- Transactional knowledge document promotion.
- Provider credentials kept outside browser code.

Never commit secrets, passwords, session tokens, or production environment files.

Formal penetration testing and security approval remain pending.

## Collaboration

The project is intended for collaboration between frontend, backend, and RAG contributors.

### Ownership boundaries

- Frontend contributors own the React UI, routes, styling, and user experience.
- Backend contributors own `server/`, API behavior, database integration, and backend security.
- RAG contributors own retrieval, embeddings, indexing, and integration with the backend evidence interface.

Changes affecting another team's responsibilities should be discussed and coordinated before implementation.

### Recommended Branch Naming

```text
feat/*
fix/*
backend/*
ai/*
database/*
frontend/*
docs/*
```

Use pull requests for collaborative changes and review before merging.

## Future Work

- Complete RAG retrieval integration.
- Connect approved PostgreSQL knowledge documents to retrieval.
- Complete production backend deployment.
- Provision and secure production PostgreSQL.
- Verify production authentication and database workflows.
- Add production monitoring, backups, and persistent rate-limit storage.
- Complete security, accessibility, and end-to-end QA.
- Coordinate final frontend, backend, and RAG integration.

---

**Maintained by the UpToSkills Recreation development team.**
