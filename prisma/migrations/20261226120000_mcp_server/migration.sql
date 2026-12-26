-- Fail fast instead of queueing behind a long transaction: statements below
-- need brief locks on live tables (api_keys for the new column, tenants for
-- the FK). Waiting for one would also queue every application query on that
-- table behind this migration. If a lock is not granted within 5 s the
-- script fails as a whole (Prisma sends it as one implicit transaction, so
-- nothing is left half-applied; verified locally), start-prod.sh exits and
-- the host keeps the previous version running. To retry:
--   prisma migrate resolve --rolled-back 20261226120000_mcp_server
-- then deploy again. Reset at the end so the setting does not leak into
-- later migrations on the same connection.
SET lock_timeout = '5s';

-- MCP server (docs/plans/mcp.md, ADR-007).
--
-- 1. api_keys.scopes: extra permissions per key. The only scope today is
--    'budget:write' (the MCP set_budget tool). Additive, default empty, so
--    every existing key keeps exactly the access it had.
-- 2. mcp_tool_calls: one audit row per authenticated MCP tools/call.
--    Append-only, the same stance as usage_events: UPDATE is always
--    rejected, and DELETE is allowed only through demo_purge_tenant() for
--    that demo tenant (the transaction-local llmgw.demo_purge_tenant setting
--    plus the isDemo check, via demo_purge_allowed()). The tenant FK is
--    ON DELETE CASCADE, but the cascade's DELETE goes through this trigger
--    too, so deleting a real tenant that has audit rows is rejected.
--    Row triggers do not fire on TRUNCATE (the test harness resets with it).
-- 3. demo_purge_tenant() also deletes the tenant's mcp_tool_calls rows.

-- ─── 1. api_keys.scopes ──────────────────────────────────────────────────────

ALTER TABLE "api_keys" ADD COLUMN "scopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- ─── 2. mcp_tool_calls ───────────────────────────────────────────────────────

CREATE TABLE "mcp_tool_calls" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "api_key_id" UUID,
    "request_id" VARCHAR,
    "tool" VARCHAR(64) NOT NULL,
    "args" JSONB NOT NULL,
    "outcome" VARCHAR(8) NOT NULL,
    "error_code" VARCHAR(32),
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_tool_calls_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mcp_tool_calls_outcome_check" CHECK ("outcome" IN ('ok', 'error')),
    CONSTRAINT "mcp_tool_calls_error_code_check"
      CHECK (("outcome" = 'ok') = ("error_code" IS NULL)),
    CONSTRAINT "mcp_tool_calls_duration_ms_check" CHECK ("duration_ms" >= 0)
);

CREATE INDEX "mcp_tool_calls_tenant_id_created_at_idx" ON "mcp_tool_calls"("tenant_id", "created_at" DESC);

ALTER TABLE "mcp_tool_calls" ADD CONSTRAINT "mcp_tool_calls_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE FUNCTION "mcp_tool_calls_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF "demo_purge_allowed"(OLD.tenant_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'mcp_tool_calls is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "mcp_tool_calls_append_only"
  BEFORE UPDATE OR DELETE ON "mcp_tool_calls"
  FOR EACH ROW EXECUTE FUNCTION "mcp_tool_calls_reject_mutation"();

-- ─── 3. Demo purge covers mcp_tool_calls ─────────────────────────────────────

-- Same body as 20261224120000_demo_tenants, plus the mcp_tool_calls DELETE.
CREATE OR REPLACE FUNCTION "demo_purge_tenant"(p_tenant uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  -- Lock the tenant row: a second purge of the same tenant waits, then sees
  -- it gone.
  PERFORM 1 FROM "tenants" WHERE id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "tenants" WHERE id = p_tenant AND "isDemo") THEN
    RAISE EXCEPTION 'tenant % is not a demo tenant; only demo tenants can be purged', p_tenant
      USING ERRCODE = 'restrict_violation';
  END IF;

  PERFORM set_config('llmgw.demo_purge_tenant', p_tenant::text, true);

  -- Billing: charges and reservations reference journal entries and events.
  DELETE FROM "usage_charges" WHERE tenant_id = p_tenant;
  DELETE FROM "reservations" WHERE tenant_id = p_tenant;
  DELETE FROM "usage_ingest_conflicts" WHERE tenant_id = p_tenant;
  DELETE FROM "usage_events" WHERE tenant_id = p_tenant;
  DELETE FROM "ledger_postings"
    WHERE account_id IN (SELECT id FROM "ledger_accounts" WHERE tenant_id = p_tenant);
  -- Reversing entries first (same-tenant FK reverses_entry_id, RESTRICT).
  DELETE FROM "journal_entries" WHERE tenant_id = p_tenant AND reverses_entry_id IS NOT NULL;
  DELETE FROM "journal_entries" WHERE tenant_id = p_tenant;
  DELETE FROM "ledger_accounts" WHERE tenant_id = p_tenant;
  DELETE FROM "billing_accounts" WHERE tenant_id = p_tenant;
  DELETE FROM "usage_period_totals" WHERE tenant_id = p_tenant;

  -- Analytics and configuration.
  DELETE FROM "request_spans" WHERE "tenantId" = p_tenant;
  DELETE FROM "requests" WHERE "tenantId" = p_tenant;
  DELETE FROM "usage_daily" WHERE "tenantId" = p_tenant;
  DELETE FROM "cache_entries" WHERE "tenantId" = p_tenant;
  DELETE FROM "routing_rules" WHERE "tenantId" = p_tenant;
  DELETE FROM "provider_configs" WHERE "tenantId" = p_tenant;
  DELETE FROM "api_keys" WHERE "tenantId" = p_tenant;

  -- MCP audit log (append-only; the purge setting allows this DELETE).
  DELETE FROM "mcp_tool_calls" WHERE tenant_id = p_tenant;

  DELETE FROM "tenants" WHERE id = p_tenant;

  PERFORM set_config('llmgw.demo_purge_tenant', '', true);
  RETURN true;
END;
$$;

RESET lock_timeout;
