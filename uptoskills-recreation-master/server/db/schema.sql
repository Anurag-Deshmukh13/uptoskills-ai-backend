-- ============================================================================
-- UpToSkills & UpToSkills Interns OS PostgreSQL Database Schema
-- Version: 2.4.0 Production Specification
-- Target Engine: PostgreSQL 14+ / Supabase / Neon / CockroachDB
-- ============================================================================

-- Extensions (UUID generation)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. Users Table
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(32) NOT NULL DEFAULT 'candidate' CHECK (role IN ('candidate', 'intern', 'team_lead', 'admin', 'corporate', 'campus', 'guest')),
    avatar VARCHAR(512),
    coins INTEGER NOT NULL DEFAULT 20,
    xp INTEGER NOT NULL DEFAULT 100,
    profile_progress INTEGER NOT NULL DEFAULT 15,
    intern_id VARCHAR(64),
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    email_verified_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_intern_id ON users(intern_id);

-- 2. User Sessions & Auth Tokens
CREATE TABLE IF NOT EXISTS sessions (
    token VARCHAR(128) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role VARCHAR(32) NOT NULL,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    avatar VARCHAR(512),
    intern_id VARCHAR(64),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

-- 3. Intern Tasks & Proof Submissions
CREATE TABLE IF NOT EXISTS tasks (
    id VARCHAR(64) PRIMARY KEY,
    intern_id VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    domain VARCHAR(128) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'submitted', 'approved', 'rejected')),
    deadline DATE NOT NULL,
    proof_url VARCHAR(512),
    proof_notes TEXT,
    rating NUMERIC(3, 1),
    feedback TEXT,
    submitted_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tasks_intern_id ON tasks(intern_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

-- 4. Intern Requests & Leaves
CREATE TABLE IF NOT EXISTS requests (
    id VARCHAR(64) PRIMARY KEY,
    intern_id VARCHAR(64) NOT NULL,
    intern_name VARCHAR(255) NOT NULL,
    type VARCHAR(32) NOT NULL CHECK (type IN ('leave', 'dispensation', 'escalation', 'technical')),
    reason TEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    start_date DATE,
    end_date DATE,
    submitted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP WITH TIME ZONE,
    reviewed_by VARCHAR(64)
);

CREATE INDEX IF NOT EXISTS idx_requests_intern_id ON requests(intern_id);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);

-- 5. Competitions & Hackathons
CREATE TABLE IF NOT EXISTS competitions (
    id VARCHAR(64) PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    type VARCHAR(32) NOT NULL CHECK (type IN ('Hackathon', 'CTF', 'Coding', 'Design')),
    mode VARCHAR(32) NOT NULL CHECK (mode IN ('Online', 'Offline', 'Hybrid')),
    date VARCHAR(64) NOT NULL,
    registered BOOLEAN NOT NULL DEFAULT FALSE,
    banner_url VARCHAR(512),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 6. Knowledge Documents (Admin Dynamic Ingestion)
CREATE TABLE IF NOT EXISTS knowledge_documents (
    id VARCHAR(64) PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    category VARCHAR(64) NOT NULL,
    audience VARCHAR(32) NOT NULL CHECK (audience IN ('public', 'interns_os', 'shared', 'admin')),
    content TEXT NOT NULL,
    tags TEXT[] NOT NULL DEFAULT '{}',
    source_url VARCHAR(512) NOT NULL DEFAULT 'https://uptoskills.com',
    is_custom BOOLEAN NOT NULL DEFAULT TRUE,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_knowledge_audience ON knowledge_documents(audience);
CREATE INDEX IF NOT EXISTS idx_knowledge_category ON knowledge_documents(category);

-- 7. Password reset and email verification tokens
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token VARCHAR(128) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at ON password_reset_tokens(expires_at);

CREATE TABLE IF NOT EXISTS email_verification_tokens (
    token VARCHAR(128) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user_id ON email_verification_tokens(user_id);

CREATE TABLE IF NOT EXISTS intern_provisioning_tokens (
    token VARCHAR(128) PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    assigned_role VARCHAR(32) NOT NULL CHECK (assigned_role IN ('candidate', 'intern', 'team_lead')),
    intern_id VARCHAR(64),
    issued_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_intern_provisioning_tokens_email ON intern_provisioning_tokens(email);

-- 8. Certificates (public verification registry)
CREATE TABLE IF NOT EXISTS certificates (
    token VARCHAR(128) PRIMARY KEY,
    certificate_number VARCHAR(128) NOT NULL,
    student_name VARCHAR(255) NOT NULL,
    domain VARCHAR(255) NOT NULL DEFAULT 'Technology Cohort',
    role VARCHAR(64) NOT NULL DEFAULT 'Intern',
    issue_date VARCHAR(64),
    grade VARCHAR(64) NOT NULL DEFAULT 'Verified',
    cohort VARCHAR(255),
    issuer VARCHAR(255) NOT NULL DEFAULT 'UpToSkills Certification Board',
    status VARCHAR(32) NOT NULL DEFAULT 'VERIFIED',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_certificates_number ON certificates(certificate_number);

-- 9. Job applications and general inquiries
CREATE TABLE IF NOT EXISTS job_applications (
    id VARCHAR(64) PRIMARY KEY,
    job_id VARCHAR(128) NOT NULL,
    user_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL,
    note TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'submitted',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_job_applications_job_id ON job_applications(job_id);
CREATE INDEX IF NOT EXISTS idx_job_applications_email ON job_applications(email);

CREATE TABLE IF NOT EXISTS inquiries (
    id VARCHAR(64) PRIMARY KEY,
    kind VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
    name VARCHAR(255),
    email VARCHAR(255),
    organization VARCHAR(255),
    message TEXT,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(32) NOT NULL DEFAULT 'received',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_inquiries_kind ON inquiries(kind);
CREATE INDEX IF NOT EXISTS idx_inquiries_created_at ON inquiries(created_at);

-- Demo/prototype account purge removed from automatic migrations for production safety.
-- If a development database must be reset, use the documented manual procedure in
-- DATABASE_HANDOVER.md instead of running destructive statements automatically.

INSERT INTO competitions (id, title, type, mode, date, registered)
VALUES
    ('comp-01', 'CODEFEST 2026 National Hackathon', 'Hackathon', 'Online', 'Dec 15, 2026', false),
    ('comp-02', 'Evil Trust CTF Security Challenge', 'CTF', 'Online', 'Oct 24, 2026', false),
    ('comp-03', 'Startupthon 2.0 Venture Pitch', 'Coding', 'Hybrid', 'Jan 10, 2027', false)
ON CONFLICT (id) DO NOTHING;


-- 10. Conversation Management

CREATE TABLE IF NOT EXISTS conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id VARCHAR(64) NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,

    title VARCHAR(200),

    assistant_type VARCHAR(20) NOT NULL
        CHECK (assistant_type IN ('public', 'interns_os')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    conversation_id UUID NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE,

    role VARCHAR(20) NOT NULL
        CHECK (role IN ('user', 'assistant')),

    content TEXT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
    ON conversations(user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
    ON messages(conversation_id, created_at ASC, id ASC);


-- 14. AI Assistant Message Feedback
CREATE TABLE IF NOT EXISTS message_feedback (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    message_id UUID NOT NULL
        REFERENCES messages(id) ON DELETE CASCADE,

    user_id VARCHAR(64) NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,

    rating SMALLINT NOT NULL
        CHECK (rating BETWEEN 1 AND 5),

    comment VARCHAR(1000),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_message_feedback_user_message
        UNIQUE (message_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_message_feedback_user
    ON message_feedback(user_id);

CREATE INDEX IF NOT EXISTS idx_message_feedback_message
    ON message_feedback(message_id);

-- 15. Knowledge Contributions (Pending Review)
CREATE TABLE IF NOT EXISTS knowledge_contributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id VARCHAR(64) NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,

    category VARCHAR(120) NOT NULL,
    suggestion TEXT NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),

    reviewer_id VARCHAR(64)
        REFERENCES users(id) ON DELETE SET NULL,

    review_note VARCHAR(1000),
    reviewed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_contributions_status
    ON knowledge_contributions(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_knowledge_contributions_user
    ON knowledge_contributions(user_id);

-- =============================================================================
-- M1 Milestone: Conversation Memory, Anonymous Public Conversations,
-- Ordered Message Sequencing, Idempotency & Persistent Clarification State
-- =============================================================================
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'conversations'
          AND column_name = 'user_id'
          AND is_nullable = 'NO'
    ) THEN
        ALTER TABLE conversations ALTER COLUMN user_id DROP NOT NULL;
    END IF;
END $$;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS anonymous_token_hash VARCHAR(128);

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS clarification_pending BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS clarification_reason TEXT;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS clarification_candidate_domains JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS clarification_candidate_record_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS clarification_original_query TEXT;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS clarification_turns INTEGER NOT NULL DEFAULT 0;

UPDATE conversations
SET
    expires_at = COALESCE(expires_at, updated_at + INTERVAL '30 days'),
    last_activity_at = COALESCE(last_activity_at, updated_at)
WHERE expires_at IS NULL OR last_activity_at IS NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'chk_conversations_owner_scope'
    ) THEN
        ALTER TABLE conversations
            ADD CONSTRAINT chk_conversations_owner_scope
            CHECK (
                (user_id IS NOT NULL)
                OR (anonymous_token_hash IS NOT NULL AND assistant_type = 'public')
            );
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_anon_updated
    ON conversations(anonymous_token_hash, updated_at DESC)
    WHERE anonymous_token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_conversations_expires_at
    ON conversations(expires_at)
    WHERE expires_at IS NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'messages'
          AND column_name = 'seq'
    ) THEN
        ALTER TABLE messages
            ADD COLUMN seq BIGINT GENERATED BY DEFAULT AS IDENTITY;
    END IF;
END $$;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM messages WHERE seq IS NULL
    ) THEN
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS rn
            FROM messages
        )
        UPDATE messages m
        SET seq = o.rn
        FROM ordered o
        WHERE m.id = o.id AND m.seq IS NULL;
    END IF;
END $$;

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS client_request_id VARCHAR(128);

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS response_metadata JSONB;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_conv_seq_unique
    ON messages(conversation_id, seq);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_conv_client_req_unique
    ON messages(conversation_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_seq
    ON messages(conversation_id, seq DESC, created_at DESC, id DESC);
