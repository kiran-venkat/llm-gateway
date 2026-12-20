-- Billing slice 5: double-entry ledger and prepaid wallet.

-- CreateTable
CREATE TABLE "billing_accounts" (
    "tenant_id" UUID NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'prepaid',
    "default_max_tokens" INTEGER NOT NULL DEFAULT 4096,
    "credit_limit_ucr" BIGINT NOT NULL DEFAULT 0,
    "stripe_customer_id" VARCHAR(255),
    "stripe_subscription_id" VARCHAR(255),
    "charge_partial_on_provider_error" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_accounts_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "normal_side" TEXT NOT NULL,
    "balance" BIGINT NOT NULL DEFAULT 0,
    "min_balance" BIGINT,
    "version" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "journal_entries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "reference_type" VARCHAR(50),
    "reference_id" VARCHAR(255),
    "effective_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "posted_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "memo" VARCHAR(500),
    "reverses_entry_id" UUID,
    "request_hash" CHAR(64) NOT NULL,

    CONSTRAINT "journal_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_postings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "entry_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_postings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ledger_accounts_tenant_id_code_key" ON "ledger_accounts"("tenant_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "journal_entries_idempotency_key_key" ON "journal_entries"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "journal_entries_id_tenant_id_key" ON "journal_entries"("id", "tenant_id");

-- CreateIndex
CREATE INDEX "journal_entries_tenant_id_posted_at_id_idx" ON "journal_entries"("tenant_id", "posted_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "ledger_postings_entry_id_idx" ON "ledger_postings"("entry_id");

-- CreateIndex
CREATE INDEX "ledger_postings_account_id_created_at_id_idx" ON "ledger_postings"("account_id", "created_at", "id");

-- AddForeignKey
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_postings" ADD CONSTRAINT "ledger_postings_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_postings" ADD CONSTRAINT "ledger_postings_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ─── Hand-written: constraints Prisma cannot express ─────────────────────────

ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_mode_check"
  CHECK ("mode" IN ('prepaid', 'postpaid'));
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_default_max_tokens_check"
  CHECK ("default_max_tokens" > 0);
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_credit_limit_check"
  CHECK ("credit_limit_ucr" >= 0);

ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_code_check"
  CHECK ("code" IN ('customer_available', 'customer_reserved', 'revenue_usage', 'grants',
                    'accounts_receivable', 'stripe_cash', 'write_off', 'refunds'));
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_normal_side_check"
  CHECK ("normal_side" IN ('debit', 'credit'));
-- The code → normal side mapping is fixed: the customer's money and revenue
-- are credit-normal, everything else is debit-normal.
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_code_side_check"
  CHECK (("code" IN ('customer_available', 'customer_reserved', 'revenue_usage'))
         = ("normal_side" = 'credit'));
-- I3: overspend is a constraint violation (D3). LedgerService maps it to a
-- typed InsufficientCredits error (402).
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_min_balance_check"
  CHECK ("min_balance" IS NULL OR "balance" >= "min_balance");

ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_kind_check"
  CHECK ("kind" IN ('grant', 'reserve', 'settle', 'release', 'refund', 'invoice',
                    'payment', 'adjustment', 'write_off'));
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_request_hash_check"
  CHECK ("request_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_idempotency_key_check"
  CHECK (length("idempotency_key") >= 1);
-- A reversing entry reverses an entry of the same tenant (composite FK on
-- the (id, tenant_id) unique index; NULL reverses_entry_id skips the check).
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_reverses_fkey"
  FOREIGN KEY ("reverses_entry_id", "tenant_id") REFERENCES "journal_entries"("id", "tenant_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "ledger_postings" ADD CONSTRAINT "ledger_postings_amount_check"
  CHECK ("amount" <> 0);

-- ─── 1. Posting insert → account balance ────────────────────────────────────
--
-- AFTER INSERT, so the balance moves by exactly the row that was stored
-- (after every BEFORE trigger and the row's own CHECK/FK checks) and never
-- for a row that was not inserted. Postings are signed (+ debit, − credit);
-- balance is in the account's normal-side orientation.
--
-- The account row is locked first with FOR NO KEY UPDATE (the lock a plain
-- UPDATE takes). Not FOR UPDATE: the posting's FK check on account_id runs
-- first (RI triggers sort before this one) and holds FOR KEY SHARE on the
-- same row, which FOR UPDATE conflicts with, so two concurrent postings
-- would deadlock. NO KEY UPDATE still serialises writers per account.
-- LedgerService inserts an entry's postings sorted by account id, so locks
-- are always taken in the same order and concurrent entries on one tenant
-- cannot deadlock. The
-- min_balance test is done here, under that lock, to raise a check_violation
-- that names the account and the amounts; the CHECK on ledger_accounts is
-- the backstop for any other writer.

CREATE FUNCTION "ledger_postings_apply"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  acct RECORD;
  entry_tenant uuid;
  delta bigint;
BEGIN
  SELECT a.tenant_id, a.code, a.normal_side, a.balance, a.min_balance
    INTO acct
    FROM "ledger_accounts" a
   WHERE a.id = NEW.account_id
   FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger account % does not exist', NEW.account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT e.tenant_id INTO entry_tenant
    FROM "journal_entries" e WHERE e.id = NEW.entry_id;
  IF entry_tenant IS DISTINCT FROM acct.tenant_id THEN
    RAISE EXCEPTION 'posting to ledger account % of tenant % from an entry of tenant %',
        NEW.account_id, acct.tenant_id, entry_tenant
      USING ERRCODE = 'restrict_violation';
  END IF;

  delta := CASE WHEN acct.normal_side = 'debit' THEN NEW.amount ELSE -NEW.amount END;

  IF acct.min_balance IS NOT NULL AND acct.balance + delta < acct.min_balance THEN
    -- Parsed by LedgerService (keep the key=value format).
    RAISE EXCEPTION 'insufficient balance: account=% code=% balance=% change=% min_balance=%',
        NEW.account_id, acct.code, acct.balance, delta, acct.min_balance
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'ledger_accounts_min_balance_check',
            TABLE = 'ledger_accounts';
  END IF;

  UPDATE "ledger_accounts"
     SET balance = balance + delta,
         version = version + 1
   WHERE id = NEW.account_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "ledger_postings_apply_balance"
  AFTER INSERT ON "ledger_postings"
  FOR EACH ROW EXECUTE FUNCTION "ledger_postings_apply"();

-- balance and version change only through the posting trigger above
-- (pg_trigger_depth() > 1 there), so I2 cannot be broken by a direct UPDATE.
-- tenant_id, code and normal_side never change. min_balance may (slice 8:
-- postpaid credit limit).
CREATE FUNCTION "ledger_accounts_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.code IS DISTINCT FROM OLD.code
     OR NEW.normal_side IS DISTINCT FROM OLD.normal_side THEN
    RAISE EXCEPTION 'ledger account % : tenant_id, code and normal_side are immutable', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.balance IS DISTINCT FROM OLD.balance OR NEW.version IS DISTINCT FROM OLD.version)
     AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'ledger account % : balance changes only through ledger_postings', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ledger_accounts_guard"
  BEFORE UPDATE ON "ledger_accounts"
  FOR EACH ROW EXECUTE FUNCTION "ledger_accounts_guard"();

CREATE FUNCTION "ledger_accounts_reject_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_accounts rows cannot be deleted'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "ledger_accounts_no_delete"
  BEFORE DELETE ON "ledger_accounts"
  FOR EACH ROW EXECUTE FUNCTION "ledger_accounts_reject_delete"();

-- ─── 2. Deferred: every entry balances and has at least 2 postings (I1) ────
--
-- Checked at COMMIT (DEFERRABLE INITIALLY DEFERRED), from both tables, so an
-- entry with no postings fails too. Runs once per inserted row; each run is
-- one index scan on ledger_postings(entry_id).

CREATE FUNCTION "journal_entry_check_balanced"(p_entry_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  n bigint;
  total numeric;
BEGIN
  SELECT count(*), COALESCE(sum(amount), 0) INTO n, total
    FROM "ledger_postings" WHERE entry_id = p_entry_id;
  IF n < 2 THEN
    RAISE EXCEPTION 'journal entry % has % posting(s); at least 2 are required', p_entry_id, n
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entries_min_postings';
  END IF;
  IF total <> 0 THEN
    RAISE EXCEPTION 'journal entry % is unbalanced: postings sum to %', p_entry_id, total
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entries_balanced';
  END IF;
END;
$$;

CREATE FUNCTION "journal_entries_check_balanced_trg"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "journal_entry_check_balanced"(NEW.id);
  RETURN NULL;
END;
$$;

CREATE FUNCTION "ledger_postings_check_balanced_trg"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "journal_entry_check_balanced"(NEW.entry_id);
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "journal_entries_balanced"
  AFTER INSERT ON "journal_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "journal_entries_check_balanced_trg"();

CREATE CONSTRAINT TRIGGER "ledger_postings_balanced"
  AFTER INSERT ON "ledger_postings"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ledger_postings_check_balanced_trg"();

-- ─── 3. Append-only: journal_entries and ledger_postings (D14) ──────────────
-- Corrections are new reversing or adjusting entries. Tests clean up with
-- TRUNCATE, which row triggers do not see.

CREATE FUNCTION "ledger_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "journal_entries_append_only"
  BEFORE UPDATE OR DELETE ON "journal_entries"
  FOR EACH ROW EXECUTE FUNCTION "ledger_reject_mutation"();

CREATE TRIGGER "ledger_postings_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_postings"
  FOR EACH ROW EXECUTE FUNCTION "ledger_reject_mutation"();

-- ─── Backfill: every existing tenant gets a prepaid billing account and ─────
-- all 8 ledger accounts. customer_available and customer_reserved never go
-- below 0 (prepaid); the others have no floor. Same SQL as
-- LedgerRepository.ensureTenantLedger.

INSERT INTO "billing_accounts" ("tenant_id")
SELECT "id" FROM "tenants"
ON CONFLICT ("tenant_id") DO NOTHING;

INSERT INTO "ledger_accounts" ("tenant_id", "code", "normal_side", "min_balance")
SELECT t."id", c.code, c.normal_side,
       CASE c.code
         WHEN 'customer_available' THEN
           CASE b."mode" WHEN 'postpaid' THEN -b."credit_limit_ucr" ELSE 0 END
         WHEN 'customer_reserved' THEN 0
         ELSE NULL
       END
FROM "tenants" t
JOIN "billing_accounts" b ON b."tenant_id" = t."id"
CROSS JOIN (VALUES
  ('customer_available', 'credit'),
  ('customer_reserved', 'credit'),
  ('revenue_usage', 'credit'),
  ('grants', 'debit'),
  ('accounts_receivable', 'debit'),
  ('stripe_cash', 'debit'),
  ('write_off', 'debit'),
  ('refunds', 'debit')
) AS c(code, normal_side)
ON CONFLICT ("tenant_id", "code") DO NOTHING;
