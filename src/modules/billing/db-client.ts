import { Prisma } from '@prisma/client';

/**
 * What billing repositories run their SQL on: the PrismaService itself or
 * the client of an interactive transaction. Repositories take it as a
 * parameter so several of them can share one transaction (UsageRecorder:
 * event insert + period totals + charge).
 */
export type DbClient = Prisma.TransactionClient;
