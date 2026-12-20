import { RateCardItemDto } from './dto/rate-card.dto';
import { validateItems } from './rate-card.service';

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
