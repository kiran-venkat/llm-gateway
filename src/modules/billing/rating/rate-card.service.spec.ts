import {
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppConfigService } from '../../../config/config.service';
import { CreateRateCardVersionDto, RateCardItemDto } from './dto/rate-card.dto';
import {
  CreateVersionResult,
  RateCardRepository,
  VersionGuard,
} from './rate-card.repository';
import { RateCardService, validateItems } from './rate-card.service';
import { LatestVersion } from './version-timeline';

const item = (
  direction: 'input' | 'output',
  start: number,
  price: number,
  model = 'mock-small',
): RateCardItemDto => ({
  provider: 'mock',
  model,
  direction,
  tier_start_tokens: start,
  ucr_per_1k_tokens: price,
});

describe('validateItems', () => {
  it('accepts graduated, non-increasing tiers with both directions', () => {
    expect(
      validateItems([
        item('input', 0, 100),
        item('input', 1000, 80),
        item('output', 0, 300),
        item('input', 0, 5, 'mock-large'),
        item('output', 0, 5, 'mock-large'),
      ]),
    ).toEqual([]);
  });

  it('reports every problem, per model and direction', () => {
    expect(
      validateItems([
        item('input', 10, 100),
        item('output', 0, 100),
        item('output', 500, 200),
        item('input', 0, 5, 'mock-large'),
      ]),
    ).toEqual([
      'mock/mock-small input: the first tier must start at 0 tokens, not 10',
      'mock/mock-small output: tier prices must not increase (tier 1 costs 200 µcr/1k, more than 100)',
      'mock/mock-large: output tiers are missing',
    ]);
  });

  it('rejects duplicate and unsorted tier starts', () => {
    expect(
      validateItems([
        item('input', 0, 100),
        item('input', 0, 90),
        item('output', 0, 100),
        item('output', 200, 90),
        item('output', 100, 80),
      ]),
    ).toEqual([
      expect.stringMatching(
        /mock-small input: tier starts must strictly increase/,
      ),
      expect.stringMatching(
        /mock-small output: tier starts must strictly increase/,
      ),
    ]);
  });
});

describe('RateCardService.createVersion', () => {
  const T = new Date('2027-01-01T00:00:00.000Z');
  const latest: LatestVersion = {
    version: 1,
    effectiveFrom: T,
    models: [
      { provider: 'mock', model: 'mock-small' },
      { provider: 'mock', model: 'mock-large' },
    ],
  };

  function setup() {
    let guardResult: ReturnType<VersionGuard> | undefined;
    const repo = {
      createVersion: jest.fn(
        async (
          _id: string,
          _input: unknown,
          guard: VersionGuard,
        ): Promise<CreateVersionResult> => {
          guardResult = guard(latest);
          return guardResult
            ? { kind: 'rejected', rejection: guardResult }
            : { kind: 'card_not_found' };
        },
      ),
    };
    const service = new RateCardService(
      repo as unknown as RateCardRepository,
      {} as AppConfigService,
    );
    return { service, repo, guard: () => guardResult };
  }

  const dto = (
    extra: Partial<CreateRateCardVersionDto> = {},
  ): CreateRateCardVersionDto => ({
    effective_from: '2027-02-01T00:00:00.000Z',
    markup_bps: 0,
    items: [item('input', 0, 1), item('output', 0, 1)],
    ...extra,
  });

  it('passes the repository a guard that rejects omissions with 422 and missing_models', async () => {
    const { service } = setup();
    const error: unknown = await service
      .createVersion('card', dto())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toEqual({
      error: 'invalid_rate_card',
      message: expect.stringMatching(/missing models .*: mock\/mock-large;/),
      missing_models: [{ provider: 'mock', model: 'mock-large' }],
    });
  });

  it('the guard accepts the omission when remove_models names it', async () => {
    const { service, guard } = setup();
    await expect(
      service.createVersion(
        'card',
        dto({ remove_models: [{ provider: 'mock', model: 'mock-large' }] }),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(guard()).toBeNull();
  });

  it('tier problems are rejected before the repository is called', async () => {
    const { service, repo } = setup();
    await expect(
      service.createVersion('card', dto({ items: [item('input', 0, 1)] })),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(repo.createVersion).not.toHaveBeenCalled();
  });
});
