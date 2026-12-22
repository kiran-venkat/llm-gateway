-- Billing slice 4: rate cards and rating.

-- CreateTable
CREATE TABLE "rate_cards" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID,
    "name" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rate_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_card_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "rate_card_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "effective_from" TIMESTAMPTZ NOT NULL,
    "markup_bps" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rate_card_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_card_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "version_id" UUID NOT NULL,
    "provider" VARCHAR(50) NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "direction" TEXT NOT NULL,
    "tier_start_tokens" BIGINT NOT NULL,
    "ucr_per_1k_tokens" BIGINT NOT NULL,

    CONSTRAINT "rate_card_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_period_totals" (
    "tenant_id" UUID NOT NULL,
    "period_start" TIMESTAMPTZ NOT NULL,
    "provider" VARCHAR(50) NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "output_tokens" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_period_totals_pkey" PRIMARY KEY ("tenant_id","period_start","provider","model")
);

-- CreateTable
CREATE TABLE "usage_charges" (
    "usage_event_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "rate_card_version_id" UUID,
    "period_start" TIMESTAMPTZ NOT NULL,
    "input_ucr" BIGINT NOT NULL,
    "output_ucr" BIGINT NOT NULL,
    "markup_ucr" BIGINT NOT NULL,
    "total_ucr" BIGINT NOT NULL,
    "billable" BOOLEAN NOT NULL,
    "non_billable_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_charges_pkey" PRIMARY KEY ("usage_event_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rate_cards_tenant_id_key" ON "rate_cards"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "rate_card_versions_rate_card_id_version_key" ON "rate_card_versions"("rate_card_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "rate_card_versions_rate_card_id_effective_from_key" ON "rate_card_versions"("rate_card_id", "effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "rate_card_items_version_id_provider_model_direction_tier_st_key" ON "rate_card_items"("version_id", "provider", "model", "direction", "tier_start_tokens");

-- CreateIndex
CREATE INDEX "usage_charges_tenant_id_period_start_idx" ON "usage_charges"("tenant_id", "period_start");

-- CreateIndex
CREATE INDEX "usage_charges_rate_card_version_id_idx" ON "usage_charges"("rate_card_version_id");

-- AddForeignKey
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_card_versions" ADD CONSTRAINT "rate_card_versions_rate_card_id_fkey" FOREIGN KEY ("rate_card_id") REFERENCES "rate_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_card_items" ADD CONSTRAINT "rate_card_items_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "rate_card_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_period_totals" ADD CONSTRAINT "usage_period_totals_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_usage_event_id_fkey" FOREIGN KEY ("usage_event_id") REFERENCES "usage_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_rate_card_version_id_fkey" FOREIGN KEY ("rate_card_version_id") REFERENCES "rate_card_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ─── Hand-written: constraints Prisma cannot express ─────────────────────────

-- At most one platform default card (tenant_id IS NULL). One card per tenant
-- is the plain unique index above (NULLs are distinct there).
CREATE UNIQUE INDEX "rate_cards_single_default_key" ON "rate_cards" ((true))
  WHERE "tenant_id" IS NULL;

ALTER TABLE "rate_card_versions" ADD CONSTRAINT "rate_card_versions_version_check"
  CHECK ("version" >= 1);
ALTER TABLE "rate_card_versions" ADD CONSTRAINT "rate_card_versions_markup_bps_check"
  CHECK ("markup_bps" BETWEEN 0 AND 100000);

ALTER TABLE "rate_card_items" ADD CONSTRAINT "rate_card_items_direction_check"
  CHECK ("direction" IN ('input', 'output'));
ALTER TABLE "rate_card_items" ADD CONSTRAINT "rate_card_items_tier_start_check"
  CHECK ("tier_start_tokens" >= 0);
ALTER TABLE "rate_card_items" ADD CONSTRAINT "rate_card_items_price_check"
  CHECK ("ucr_per_1k_tokens" >= 0);

ALTER TABLE "usage_period_totals" ADD CONSTRAINT "usage_period_totals_tokens_check"
  CHECK ("input_tokens" >= 0 AND "output_tokens" >= 0);

ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_amounts_check"
  CHECK ("input_ucr" >= 0 AND "output_ucr" >= 0 AND "markup_ucr" >= 0 AND "total_ucr" >= 0);
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_total_check"
  CHECK ("total_ucr" = "input_ucr" + "output_ucr" + "markup_ucr");
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_reason_check"
  CHECK ("non_billable_reason" IN ('pre_output_error', 'cache_hit', 'unknown_model', 'zero_tokens'));
-- A charge is billable exactly when it has no reason; a non-billable charge
-- is 0 µcr; a billable charge names the rate-card version that priced it.
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_billable_check"
  CHECK ("billable" = ("non_billable_reason" IS NULL));
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_non_billable_zero_check"
  CHECK ("billable" OR "total_ucr" = 0);
ALTER TABLE "usage_charges" ADD CONSTRAINT "usage_charges_billable_version_check"
  CHECK (NOT "billable" OR "rate_card_version_id" IS NOT NULL);

-- ─── Rate-card versions are immutable once effective ─────────────────────────
--
-- A version is frozen once effective_from <= now(), except inside the
-- transaction that created it (its row's xmin is the current transaction
-- id). That exception is what lets a version and its items be inserted
-- together in one transaction, including the backdated default card seed.
-- The API only accepts future effective_from; the DB does not police INSERT.

CREATE FUNCTION "rate_card_version_created_here"(p_version_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT v.xmin = pg_current_xact_id()::xid
       FROM "rate_card_versions" v WHERE v.id = p_version_id),
    false);
$$;

CREATE FUNCTION "rate_card_version_frozen"(p_version_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT v.effective_from <= now()
       FROM "rate_card_versions" v WHERE v.id = p_version_id),
    false)
    AND NOT "rate_card_version_created_here"(p_version_id);
$$;

CREATE FUNCTION "rate_card_versions_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "rate_card_version_frozen"(OLD.id) THEN
    RAISE EXCEPTION 'rate card version % is effective and immutable: % is not allowed', OLD.id, TG_OP
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.effective_from <= now()
     AND NOT "rate_card_version_created_here"(OLD.id) THEN
    RAISE EXCEPTION 'rate card version % cannot be moved to an effective_from that is not in the future', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "rate_card_versions_immutable"
  BEFORE UPDATE OR DELETE ON "rate_card_versions"
  FOR EACH ROW EXECUTE FUNCTION "rate_card_versions_guard"();

CREATE FUNCTION "rate_card_items_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND "rate_card_version_frozen"(OLD.version_id) THEN
    RAISE EXCEPTION 'rate card version % is effective and immutable: % of its items is not allowed', OLD.version_id, TG_OP
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND "rate_card_version_frozen"(NEW.version_id) THEN
    RAISE EXCEPTION 'rate card version % is effective and immutable: % of its items is not allowed', NEW.version_id, TG_OP
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "rate_card_items_immutable"
  BEFORE INSERT OR UPDATE OR DELETE ON "rate_card_items"
  FOR EACH ROW EXECUTE FUNCTION "rate_card_items_guard"();

-- ─── usage_charges is append-only (same rule as usage_events) ───────────────

CREATE FUNCTION "usage_charges_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'usage_charges is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "usage_charges_append_only"
  BEFORE UPDATE OR DELETE ON "usage_charges"
  FOR EACH ROW EXECUTE FUNCTION "usage_charges_reject_mutation"();
