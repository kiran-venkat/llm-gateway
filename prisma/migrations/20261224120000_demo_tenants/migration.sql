-- Public demo: throwaway demo tenants and the daily session caps.
--
-- 1. tenants."isDemo": set when the tenant is inserted, never changed (trigger),
--    so a real tenant can never become purgeable.
-- 2. demo_sessions: one row per session handed out (salted IP hash only).
-- 3. demo_purge_tenant(): deletes a demo tenant and every row it owns, in one
--    statement. The append-only and no-delete triggers on the billing tables
--    (usage_events, usage_charges, journal_entries, ledger_postings,
--    ledger_accounts, reservations) keep rejecting UPDATE and DELETE for every
--    tenant, with one exception: a DELETE of a row that belongs to the demo
--    tenant named in the transaction-local setting llmgw.demo_purge_tenant,
--    which only demo_purge_tenant() sets. Removing a whole tenant (its events,
--    charges, journal and accounts together) leaves nothing behind for the
--    invariants (I1-I6, trial balance, reservations vs ledger) to disagree
--    with, and no other tenant's rows are touched.

-- ─── 1. tenants."isDemo" ─────────────────────────────────────────────────────

ALTER TABLE "tenants" ADD COLUMN "isDemo" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "tenants_isDemo_createdAt_idx" ON "tenants"("isDemo", "createdAt");

CREATE FUNCTION "tenants_is_demo_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."isDemo" IS DISTINCT FROM OLD."isDemo" THEN
    RAISE EXCEPTION 'tenant %: isDemo is set at creation and cannot change', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "tenants_is_demo_immutable"
  BEFORE UPDATE OF "isDemo" ON "tenants"
  FOR EACH ROW EXECUTE FUNCTION "tenants_is_demo_immutable"();

-- ─── 2. demo_sessions ────────────────────────────────────────────────────────

CREATE TABLE "demo_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID,
    "ip_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "demo_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "demo_sessions_created_at_idx" ON "demo_sessions"("created_at");
CREATE INDEX "demo_sessions_ip_hash_created_at_idx" ON "demo_sessions"("ip_hash", "created_at");

-- ─── 3. Purge of a demo tenant ───────────────────────────────────────────────

-- True only inside demo_purge_tenant() for that tenant, and only if the
-- tenant is a demo tenant. Row triggers call it on DELETE.
CREATE FUNCTION "demo_purge_allowed"(p_tenant uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_tenant IS NOT NULL
     AND current_setting('llmgw.demo_purge_tenant', true) = p_tenant::text
     AND EXISTS (SELECT 1 FROM "tenants" WHERE id = p_tenant AND "isDemo");
$$;

CREATE OR REPLACE FUNCTION "usage_events_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND "demo_purge_allowed"(OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'usage_events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION "usage_charges_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND "demo_purge_allowed"(OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'usage_charges is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Shared by journal_entries and ledger_postings. A posting has no tenant_id;
-- its account's tenant is the entry's tenant (the posting trigger enforces it).
CREATE OR REPLACE FUNCTION "ledger_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_tenant uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'journal_entries' THEN
      v_tenant := OLD.tenant_id;
    ELSE
      SELECT tenant_id INTO v_tenant FROM "ledger_accounts" WHERE id = OLD.account_id;
    END IF;
    IF "demo_purge_allowed"(v_tenant) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION "ledger_accounts_reject_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "demo_purge_allowed"(OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'ledger_accounts rows cannot be deleted'
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Same body as billing_reservations, plus the purge exception on DELETE.
CREATE OR REPLACE FUNCTION "reservations_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF "demo_purge_allowed"(OLD.tenant_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'reservations rows cannot be deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.api_key_id IS DISTINCT FROM OLD.api_key_id
     OR NEW.usage_event_id IS DISTINCT FROM OLD.usage_event_id
     OR NEW.amount_ucr IS DISTINCT FROM OLD.amount_ucr
     OR NEW.rate_card_version_id IS DISTINCT FROM OLD.rate_card_version_id
     OR NEW.prompt_token_bound IS DISTINCT FROM OLD.prompt_token_bound
     OR NEW.max_output_tokens IS DISTINCT FROM OLD.max_output_tokens
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.reserve_entry_id IS DISTINCT FROM OLD.reserve_entry_id THEN
    RAISE EXCEPTION 'reservation %: only status, resolved_at and written_off_ucr may change', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'held' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'reservation % is already %', OLD.id, OLD.status
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Delete a demo tenant and everything it owns, children before parents.
-- Raises restrict_violation for a tenant that is not a demo tenant. Any
-- tenant-owned table not listed here keeps its ON DELETE RESTRICT foreign key,
-- so the final DELETE fails rather than leaving orphans (a tenant rate card,
-- for example: demo tenants never get one). Returns false if the tenant is
-- already gone.
CREATE FUNCTION "demo_purge_tenant"(p_tenant uuid) RETURNS boolean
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

  DELETE FROM "tenants" WHERE id = p_tenant;

  PERFORM set_config('llmgw.demo_purge_tenant', '', true);
  RETURN true;
END;
$$;
