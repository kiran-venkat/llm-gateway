# Command: deploy

The public demo runs on free tiers (API on Render, Redis on Render Key Value,
Postgres on Neon, dashboard on Vercel). The full guide, with every
environment variable, is [`docs/deploy.md`](../../docs/deploy.md). The old AWS
deployment (Elastic Beanstalk, RDS, ElastiCache, S3) is retired and its
account deleted.

## Pre-flight checklist

- [ ] `npx tsc --noEmit && npm run lint:ci && npm test -- --ci`
- [ ] `npm run test:int` against local Postgres/Redis
- [ ] `cd dashboard && npm run build`
- [ ] Migrations are additive (the container applies them before the new code starts)

## Deploy

- **API:** merge to `main`. Render builds the Dockerfile and deploys
  (`render.yaml`, `autoDeployTrigger: commit`). The container runs
  `prisma migrate deploy`, then the server (`scripts/start-prod.sh`).
- **Dashboard:** Vercel builds `dashboard/` on push to `main`.

## Migrations by hand (rarely needed)

```bash
DATABASE_URL='<neon connection string>' npx prisma migrate deploy
```

Never paste connection strings or secrets into the repo or a commit.

## Post-deploy verification

```bash
curl https://<render-url>/health        # may take ~1 min if the service was asleep
curl https://<render-url>/health/ready
```

Then open the dashboard and run one demo session.

## Rollback

Render dashboard → the service → Events → pick the previous deploy →
"Rollback". Migrations are not rolled back, which is why they must be additive.
