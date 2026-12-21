import { FeedSource } from '@prisma/client';
import {
  composeFeedPage,
  RankedFeedCandidate,
  scoreFeedCandidate,
} from './feed-ranking';

function candidate(
  id: string,
  source: FeedSource,
  userId = `user-${id}`,
  categoryId = `category-${id}`,
): RankedFeedCandidate {
  return {
    id,
    source,
    userId,
    categories: [{ id: categoryId }],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ville: 'Douala',
    boostsCount: 0,
    sharesCount: 0,
    _count: { favorites: 0, comments: 0, boosts: 0 },
    score: 100 - Number(id.replace(/\D/g, '') || 0),
  };
}

describe('feed ranking', () => {
  it('uses deterministic scoring jitter for the same seed', () => {
    const plan = candidate('plan-1', FeedSource.INTEREST);
    const options = {
      now: Date.parse('2026-01-02T00:00:00Z'),
      seed: 'user:session',
      halfLifeHours: 60,
      freshnessWeight: 1,
      popularityWeight: 1,
      affinityWeight: 1,
      affinity: 0.4,
      sameCity: true,
    };
    expect(scoreFeedCandidate(plan, options)).toBe(
      scoreFeedCandidate(plan, options),
    );
  });

  it('keeps the first slot out of discovery when strong pools are available', () => {
    const page = composeFeedPage(
      {
        [FeedSource.INTEREST]: [candidate('plan-1', FeedSource.INTEREST)],
        [FeedSource.FOLLOWING]: [candidate('plan-2', FeedSource.FOLLOWING)],
        [FeedSource.DISCOVERY]: [candidate('plan-3', FeedSource.DISCOVERY)],
      },
      3,
      { interestRatio: 50, followingRatio: 25, discoveryRatio: 25 },
      'session-1',
    );
    expect(page[0].source).not.toBe(FeedSource.DISCOVERY);
    expect(new Set(page.map((item) => item.id)).size).toBe(page.length);
  });

  it('does not return more than two plans per author in a page', () => {
    const sharedAuthor = [
      candidate('plan-1', FeedSource.INTEREST, 'same-author', 'cat-1'),
      candidate('plan-2', FeedSource.INTEREST, 'same-author', 'cat-2'),
      candidate('plan-3', FeedSource.INTEREST, 'same-author', 'cat-3'),
    ];
    const page = composeFeedPage(
      {
        [FeedSource.INTEREST]: sharedAuthor,
        [FeedSource.FOLLOWING]: [],
        [FeedSource.DISCOVERY]: [],
      },
      3,
      { interestRatio: 100, followingRatio: 0, discoveryRatio: 0 },
      'session-2',
    );
    expect(page.filter((item) => item.userId === 'same-author')).toHaveLength(
      2,
    );
  });

  it('diversifies across categories when user has only discovery candidates', () => {
    const discovery = [
      {
        ...candidate('plan-1', FeedSource.DISCOVERY, 'u1', 'cat-food'),
        score: 100,
      },
      {
        ...candidate('plan-2', FeedSource.DISCOVERY, 'u2', 'cat-food'),
        score: 99,
      },
      {
        ...candidate('plan-3', FeedSource.DISCOVERY, 'u3', 'cat-food'),
        score: 98,
      },
      {
        ...candidate('plan-4', FeedSource.DISCOVERY, 'u4', 'cat-sport'),
        score: 70,
      },
      {
        ...candidate('plan-5', FeedSource.DISCOVERY, 'u5', 'cat-culture'),
        score: 65,
      },
    ];
    const page = composeFeedPage(
      {
        [FeedSource.INTEREST]: [],
        [FeedSource.FOLLOWING]: [],
        [FeedSource.DISCOVERY]: discovery,
      },
      3,
      { interestRatio: 50, followingRatio: 25, discoveryRatio: 25 },
      'session-cold-start',
    );
    const categories = new Set(page.map((item) => item.categories[0]?.id));
    expect(categories.size).toBe(3);
  });
});
