-- Billing slice 6a: reservations (reserve before the provider call, settle or
-- release after) and the link from usage_charges to its settle journal.

-- CreateTable
CREATE TABLE "reservations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "api_key_id" UUID NOT NULL,
    "usage_event_id" UUID NOT NULL,
    "amount_ucr" BIGINT NOT NULL,
    "rate_card_version_id" UUID NOT NULL,
    "prompt_token_bound" INTEGER NOT NULL,
    "max_output_tokens" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'held',
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ,
    "written_off_ucr" BIGINT NOT NULL DEFAULT 0,
    "reserve_entry_id" UUID NOT NULL,

    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "reservations_usage_event_id_key" ON "reservations"("usage_event_id");
CREATE INDEX "reservations_tenant_id_idx" ON "reservations"("tenant_id");
CREATE INDEX "reservations_api_key_id_idx" ON "reservations"("api_key_id");
CREATE INDEX "reservations_rate_card_version_id_idx" ON "reservations"("rate_card_version_id");
CREATE INDEX "reservations_reserve_entry_id_idx" ON "reservations"("reserve_entry_id");
-- The sweeper's only query: held reservations by expiry.
CREATE INDEX "reservations_held_expires_at_idx" ON "reservations"("status", "expires_at")
  WHERE "status" = 'held';

-- AddForeignKey
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_api_key_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "api_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_rate_card_version_id_fkey" FOREIGN KEY ("rate_card_version_id") REFERENCES "rate_card_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The reserve entry belongs to the same tenant (composite FK on the
-- journal_entries (id, tenant_id) unique index).
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_reserve_entry_fkey" FOREIGN KEY ("reserve_entry_id", "tenant_id") REFERENCES "journal_entries"("id", "tenant_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ─── Hand-written: constraints Prisma cannot express ─────────────────────────

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_amount_check"
  CHECK ("amount_ucr" > 0);
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_bounds_check"
  CHECK ("prompt_token_bound" >= 0 AND "max_output_tokens" >= 0);
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_status_check"
  CHECK ("status" IN ('held', 'settled', 'released', 'expired'));
-- resolved_at is set exactly when the reservation leaves 'held'.
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_resolved_at_check"
  CHECK (("resolved_at" IS NULL) = ("status" = 'held'));
-- Only a settle can write off; the amount is never negative.
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_written_off_check"
  CHECK ("written_off_ucr" >= 0 AND ("written_off_ucr" = 0 OR "status" = 'settled'));

-- Immutable columns, one-way status (held → settled | released | expired),
-- and no DELETE. Only the settle and sweep transactions write this table.
CREATE FUNCTION "reservations_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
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

CREATE TRIGGER "reservations_guard"
  BEFORE UPDATE OR DELETE ON "reservations"
  FOR EACH ROW EXECUTE FUNCTION "reservations_guard"();

-- ─── usage_charges → its settle journal ─────────────────────────────────────
-- Inserted after the journal entry, so the id is known. Non-billable charges
-- have no journal. Charges written before this slice have none either, so the
-- rule is NOT VALID: it applies to every new row and not to history.

ALTER TABLE "usage_charges" ADD COLUMN "journal_entry_id" UUID;

ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_journal_entry_fkey"
  FOREIGN KEY ("journal_entry_id", "tenant_id") REFERENCES "journal_entries"("id", "tenant_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_settle_journal_check"
  CHECK (NOT "billable" OR "journal_entry_id" IS NOT NULL) NOT VALID;

-- partial_waived: a midstream provider error that the tenant does not pay for
-- (billing_accounts.charge_partial_on_provider_error = false). zero_amount: a
-- billable call priced at 0 µcr with no held reservation, which has no
-- journal to post.
ALTER TABLE "usage_charges" DROP CONSTRAINT "usage_charges_reason_check";
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_reason_check"
  CHECK ("non_billable_reason" IN ('pre_output_error', 'cache_hit', 'unknown_model',
                                   'zero_tokens', 'partial_waived', 'zero_amount'));
