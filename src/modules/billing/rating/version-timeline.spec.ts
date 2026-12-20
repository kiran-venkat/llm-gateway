import { checkVersionTimeline, LatestVersion } from './version-timeline';

const small = { provider: 'mock', model: 'mock-small' };
const large = { provider: 'mock', model: 'mock-large' };
const other = { provider: 'openai', model: 'gpt-x' };

const T = new Date('2027-01-01T00:00:00.000Z');
const latest: LatestVersion = {
  version: 3,
  effectiveFrom: T,
  models: [small, large],
};
const after = new Date(T.getTime() + 1);

describe('checkVersionTimeline', () => {
  describe('omission rule', () => {
    it('accepts a version that re-lists every model of the latest version (and adds new ones)', () => {
      expect(
        checkVersionTimeline(latest, {
          effectiveFrom: after,
          models: [small, large, other],
          removeModels: [],
        }),
      ).toBeNull();
    });

    it('rejects omitting a model the latest version prices, and names it', () => {
      const rejection = checkVersionTimeline(latest, {
        effectiveFrom: after,
        models: [small],
        removeModels: [],
      });
      expect(rejection).toEqual({
        problems: [
          expect.stringMatching(
            /^missing models priced by the latest version \(v3\): mock\/mock-large; re-list them in items or name them in remove_models/,
          ),
        ],
        missingModels: [large],
      });
    });

    it('lists every missing model once, sorted, even with one item row per tier', () => {
      const rejection = checkVersionTimeline(
        { ...latest, models: [small, small, large, other] },
        { effectiveFrom: after, models: [small, small], removeModels: [] },
      );
      expect(rejection?.missingModels).toEqual([large, other]);
      expect(rejection?.problems[0]).toMatch(
        /: mock\/mock-large, openai\/gpt-x;/,
      );
    });

    it('a card with no versions yet accepts any first version', () => {
      expect(
        checkVersionTimeline(null, {
          effectiveFrom: after,
          models: [small],
          removeModels: [],
        }),
      ).toBeNull();
    });
  });

  describe('remove_models', () => {
    it('accepts an omission when the model is named in remove_models', () => {
      expect(
        checkVersionTimeline(latest, {
          effectiveFrom: after,
          models: [small],
          removeModels: [large],
        }),
      ).toBeNull();
    });

    it('rejects an entry the latest version does not price', () => {
      expect(
        checkVersionTimeline(latest, {
          effectiveFrom: after,
          models: [small, large],
          removeModels: [other],
        }),
      ).toEqual({
        problems: [
          'remove_models: openai/gpt-x is not priced by the latest version (v3)',
        ],
        missingModels: [],
      });
    });

    it('rejects any entry when the card has no versions yet', () => {
      expect(
        checkVersionTimeline(null, {
          effectiveFrom: after,
          models: [small],
          removeModels: [large],
        })?.problems,
      ).toEqual([
        'remove_models: mock/mock-large is not priced by any earlier version (this card has none)',
      ]);
    });

    it('rejects an entry that is also priced in items', () => {
      expect(
        checkVersionTimeline(latest, {
          effectiveFrom: after,
          models: [small, large],
          removeModels: [large],
        })?.problems,
      ).toEqual([
        'remove_models: mock/mock-large is also priced in items; list it in one or the other',
      ]);
    });

    it('only covers the models it names', () => {
      const rejection = checkVersionTimeline(
        { ...latest, models: [small, large, other] },
        { effectiveFrom: after, models: [small], removeModels: [large] },
      );
      expect(rejection?.missingModels).toEqual([other]);
    });
  });

  describe('timeline rule', () => {
    it.each([
      ['equal to', T],
      ['earlier than', new Date(T.getTime() - 1)],
    ])(
      'rejects an effective_from %s the latest version’s',
      (_name, effectiveFrom) => {
        expect(
          checkVersionTimeline(latest, {
            effectiveFrom,
            models: [small, large],
            removeModels: [],
          }),
        ).toEqual({
          problems: [
            "effective_from must be later than the latest version (v3)'s 2027-01-01T00:00:00.000Z; versions form an append-only timeline",
          ],
          missingModels: [],
        });
      },
    );

    it('reports every problem at once', () => {
      expect(
        checkVersionTimeline(latest, {
          effectiveFrom: T,
          models: [small],
          removeModels: [other],
        })?.problems,
      ).toEqual([
        expect.stringMatching(/^effective_from must be later/),
        expect.stringMatching(/^remove_models: openai\/gpt-x is not priced/),
        expect.stringMatching(/^missing models .*: mock\/mock-large;/),
      ]);
    });
  });
});
