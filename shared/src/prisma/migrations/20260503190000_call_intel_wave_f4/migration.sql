-- Wave F4 — pgvector transcript RAG + local-presence area-code rotation.

CREATE EXTENSION IF NOT EXISTS vector;

-- Local-presence pool.
CREATE TYPE "LocalPresenceStatus" AS ENUM ('ACTIVE','PAUSED','RELEASED');

CREATE TABLE "LocalPresenceNumber" (
  "id"                TEXT PRIMARY KEY,
  "organizationId"    TEXT NOT NULL,
  "vapiPhoneNumberId" TEXT NOT NULL,
  "e164"              TEXT NOT NULL,
  "areaCode"          TEXT NOT NULL,
  "state"             TEXT,
  "status"            "LocalPresenceStatus" NOT NULL DEFAULT 'ACTIVE',
  "monthlyCostCents"  INTEGER NOT NULL DEFAULT 200,
  "lastUsedAt"        TIMESTAMP(3),
  "callsLast30d"      INTEGER NOT NULL DEFAULT 0,
  "spamScore"         DOUBLE PRECISION,
  "provisionedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "releasedAt"        TIMESTAMP(3)
);
CREATE UNIQUE INDEX "LocalPresenceNumber_vapiPhoneNumberId_key"
  ON "LocalPresenceNumber"("vapiPhoneNumberId");
CREATE INDEX "LocalPresenceNumber_organizationId_status_areaCode_idx"
  ON "LocalPresenceNumber"("organizationId", "status", "areaCode");
CREATE INDEX "LocalPresenceNumber_areaCode_status_idx"
  ON "LocalPresenceNumber"("areaCode", "status");

-- Transcript embeddings.
CREATE TYPE "CallOutcomeBucket" AS ENUM ('WON','LOST','OPEN','UNKNOWN');

CREATE TABLE "CallEmbedding" (
  "id"             TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "callLogId"      TEXT NOT NULL,
  "leadId"         TEXT,
  "chunkIndex"     INTEGER NOT NULL DEFAULT 0,
  "content"        TEXT NOT NULL,
  "outcome"        "CallOutcomeBucket" NOT NULL DEFAULT 'UNKNOWN',
  "embedding"      vector(768),
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CallEmbedding_callLogId_chunkIndex_key"
  ON "CallEmbedding"("callLogId", "chunkIndex");
CREATE INDEX "CallEmbedding_organizationId_outcome_idx"
  ON "CallEmbedding"("organizationId", "outcome");
CREATE INDEX "CallEmbedding_leadId_idx" ON "CallEmbedding"("leadId");

-- ANN index. ivfflat needs at least one row to build optimally; we create
-- an unbuilt index that backfills naturally as embeddings land. Tune
-- `lists` upward (~sqrt(N)) once the corpus crosses ~10k rows via a
-- separate REINDEX op.
CREATE INDEX "CallEmbedding_embedding_cosine_idx"
  ON "CallEmbedding" USING ivfflat ("embedding" vector_cosine_ops)
  WITH (lists = 50);
