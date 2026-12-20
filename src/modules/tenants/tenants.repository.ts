import { Injectable } from '@nestjs/common';
import { Tenant } from '@prisma/client';
import { PrismaDelegate } from '../../common/repositories/base.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { DbClient } from '../billing/db-client';

/** Runs inside the tenant-creation transaction (billing provisioning). */
export type AfterTenantCreated = (
  tx: DbClient,
  tenant: Tenant,
) => Promise<void>;

/**
 * Repository for the `tenants` table.
 *
 * Why this does NOT extend BaseRepository<Tenant>:
 * The `Tenant` model is the root of the multi-tenant hierarchy — it IS the tenant
 * scope. It has no `tenantId` FK column pointing to another table. BaseRepository
 * injects `{ tenantId }` into every Prisma `where` clause, which would cause a
 * Prisma runtime error on the `tenants` table because `tenantId` is not a valid
 * field on that model.
 *
 * We still use the same PrismaDelegate pattern (same interface, same safe cast)
 * to keep the approach consistent across all repositories.
 */
@Injectable()
export class TenantsRepository {
  private readonly delegate: PrismaDelegate<Tenant>;

  constructor(private readonly prisma: PrismaService) {
    this.delegate = prisma.tenant as unknown as PrismaDelegate<Tenant>;
  }

  async findById(id: string): Promise<Tenant | null> {
    return this.delegate.findFirst({ where: { id } });
  }

  async findBySlug(slug: string): Promise<Tenant | null> {
    return this.delegate.findFirst({ where: { slug } });
  }

  /**
   * Insert a tenant. With `afterCreate`, the insert and the callback run in
   * one transaction (billing slice 5: the tenant's ledger is provisioned
   * together with the tenant, or neither exists).
   */
  async create(
    data: Record<string, unknown>,
    afterCreate?: AfterTenantCreated,
  ): Promise<Tenant> {
    if (!afterCreate) return this.delegate.create({ data });
    return this.prisma.$transaction(async (tx) => {
      const delegate = tx.tenant as unknown as PrismaDelegate<Tenant>;
      const tenant = await delegate.create({ data });
      await afterCreate(tx, tenant);
      return tenant;
    });
  }

  async update(id: string, data: Record<string, unknown>): Promise<Tenant> {
    return this.delegate.update({ where: { id }, data });
  }
}
