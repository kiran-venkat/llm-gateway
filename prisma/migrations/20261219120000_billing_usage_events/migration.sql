-- AlterTable
ALTER TABLE "requests" ADD COLUMN     "clientRequestId" VARCHAR(128);

-- CreateTable
CREATE TABLE "usage_events" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "api_key_id" UUID NOT NULL,
    "client_request_id" VARCHAR(128),
    "provider" VARCHAR(50) NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "requested_model" VARCHAR(100) NOT NULL,
    "stream" BOOLEAN NOT NULL,
    "cache_hit" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "prompt_tokens" INTEGER NOT NULL,
    "completion_tokens" INTEGER NOT NULL,
    "usage_source" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ NOT NULL,
    "completed_at" TIMESTAMPTZ NOT NULL,
    "received_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload_hash" CHAR(64) NOT NULL,
    "provider_cost_usd_micros" BIGINT NOT NULL DEFAULT 0,
    "clock_skew_clamped" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_ingest_conflicts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "usage_event_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "existing_payload_hash" CHAR(64) NOT NULL,
    "incoming_payload_hash" CHAR(64) NOT NULL,
    "incoming_payload" JSONB NOT NULL,
    "detected_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_ingest_conflicts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "usage_events_tenant_id_occurred_at_idx" ON "usage_events"("tenant_id", "occurred_at");

-- CreateIndex
CREATE INDEX "usage_events_api_key_id_occurred_at_idx" ON "usage_events"("api_key_id", "occurred_at");

-- CreateIndex
CREATE INDEX "usage_ingest_conflicts_tenant_id_detected_at_idx" ON "usage_ingest_conflicts"("tenant_id", "detected_at");

-- CreateIndex
CREATE UNIQUE INDEX "usage_ingest_conflicts_usage_event_id_incoming_payload_hash_key" ON "usage_ingest_conflicts"("usage_event_id", "incoming_payload_hash");

-- CreateIndex
CREATE INDEX "requests_tenantId_clientRequestId_idx" ON "requests"("tenantId", "clientRequestId");

-- AddForeignKey
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_ingest_conflicts" ADD CONSTRAINT "usage_ingest_conflicts_usage_event_id_fkey" FOREIGN KEY ("usage_event_id") REFERENCES "usage_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─── Hand-written: constraints Prisma cannot express ─────────────────────────

-- Enum-like columns are text + CHECK (easier to evolve than Postgres enums).
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_outcome_check"
  CHECK ("outcome" IN ('success', 'provider_error_before_output', 'provider_error_midstream', 'client_disconnected', 'cache_hit'));
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_usage_source_check"
  CHECK ("usage_source" IN ('provider', 'estimated', 'none'));
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_tokens_check"
  CHECK ("prompt_tokens" >= 0 AND "completion_tokens" >= 0);
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_provider_cost_check"
  CHECK ("provider_cost_usd_micros" >= 0);
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_payload_hash_check"
  CHECK ("payload_hash" ~ '^[0-9a-f]{64}$');
-- A cache hit is exactly the cache_hit outcome.
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_cache_hit_check"
  CHECK ("cache_hit" = ("outcome" = 'cache_hit'));

-- usage_events is append-only. Row triggers do not fire on TRUNCATE, which
-- the integration tests use for cleanup.
CREATE FUNCTION "usage_events_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'usage_events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "usage_events_append_only"
  BEFORE UPDATE OR DELETE ON "usage_events"
  FOR EACH ROW EXECUTE FUNCTION "usage_events_reject_mutation"();
