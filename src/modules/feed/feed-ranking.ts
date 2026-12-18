import { FeedSource } from '@prisma/client';

export interface RankedFeedCandidate {
  id: string;
  userId: string;
  categories: Array<{ id: string }>;
  createdAt: Date;
  ville: string;
  boostsCount: number;
  sharesCount: number;
  _count: { favorites: number; comments: number; boosts: number };
  isFeatured?: boolean;
  score: number;
  source: FeedSource;
}

export interface FeedRatios {
  interestRatio: number;
  followingRatio: number;
  discoveryRatio: number;
}

export function stableHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function scoreFeedCandidate(
  candidate: Omit<RankedFeedCandidate, 'score' | 'source'>,
  options: {
    now: number;
    seed: string;
    halfLifeHours: number;
    freshnessWeight: number;
    popularityWeight: number;
    affinityWeight: number;
    affinity: number;
    sameCity: boolean;
  },
): number {
  const ageHours = Math.max(
    0,
    (options.now - candidate.createdAt.getTime()) / 3_600_000,
  );
  const freshness = Math.exp((-Math.LN2 * ageHours) / options.halfLifeHours);
  const popularity = Math.log(
    1 +
      3 * candidate._count.boosts +
      2 * candidate._count.favorites +
      4 * candidate.sharesCount +
      candidate._count.comments,
  );
  const jitter =
    (stableHash(`${options.seed}:${candidate.id}`) / 0xffffffff) * 0.2 - 0.1;
  const base =
    freshness * options.freshnessWeight +
    popularity * options.popularityWeight +
    options.affinity * options.affinityWeight;
  return base * (options.sameCity ? 1.2 : 1) * (1 + jitter);
}

function quotas(limit: number, ratios: FeedRatios): Record<FeedSource, number> {
  const entries = [
    [FeedSource.INTEREST, ratios.interestRatio],
    [FeedSource.FOLLOWING, ratios.followingRatio],
    [FeedSource.DISCOVERY, ratios.discoveryRatio],
  ] as const;
  const result = {
    [FeedSource.INTEREST]: 0,
    [FeedSource.FOLLOWING]: 0,
    [FeedSource.DISCOVERY]: 0,
  };
  const remainders: Array<{ source: FeedSource; value: number }> = [];
  let allocated = 0;

  for (const [source, ratio] of entries) {
    const raw = (limit * ratio) / 100;
    result[source] = Math.floor(raw);
    allocated += result[source];
    remainders.push({ source, value: raw - Math.floor(raw) });
  }
  remainders.sort((a, b) => b.value - a.value);
  for (let index = 0; allocated < limit; index += 1, allocated += 1) {
    result[remainders[index % remainders.length].source] += 1;
  }
  return result;
}

export function composeFeedPage(
  pools: Record<FeedSource, RankedFeedCandidate[]>,
  limit: number,
  ratios: FeedRatios,
  seed: string,
): RankedFeedCandidate[] {
  const requested = quotas(limit, ratios);
  const selected: RankedFeedCandidate[] = [];
  const remaining = new Map<FeedSource, RankedFeedCandidate[]>(
    Object.entries(pools).map(([source, candidates]) => [
      source as FeedSource,
      [...candidates].sort(
        (a, b) => b.score - a.score || a.id.localeCompare(b.id),
      ),
    ]),
  );

  for (const source of [
    FeedSource.INTEREST,
    FeedSource.FOLLOWING,
    FeedSource.DISCOVERY,
  ]) {
    const pool = remaining.get(source)!;
    selected.push(...pool.splice(0, requested[source]));
  }

  let unfilled = limit - selected.length;
  for (const source of [
    FeedSource.INTEREST,
    FeedSource.DISCOVERY,
    FeedSource.FOLLOWING,
  ]) {
    if (unfilled <= 0) break;
    const pool = remaining.get(source)!;
    const extra = pool.splice(0, unfilled);
    selected.push(...extra);
    unfilled -= extra.length;
  }

  const initial = selected.sort((a, b) => {
    const jitterA = stableHash(`${seed}:${a.id}`);
    const jitterB = stableHash(`${seed}:${b.id}`);
    return b.score - a.score || jitterA - jitterB;
  });
  if (initial.length === 0) return [];

  const remainingSelected = [...initial];
  const ordered: RankedFeedCandidate[] = [];
  const authorCounts = new Map<string, number>();
  while (remainingSelected.length > 0) {
    const position = ordered.length;
    const last = ordered[position - 1];
    const beforeLast = ordered[position - 2];
    const discoveryPreferred =
      position >= 2 &&
      position <= 4 &&
      remainingSelected.some((item) => item.source === FeedSource.DISCOVERY);
    const candidates = remainingSelected.filter((item) => {
      if ((authorCounts.get(item.userId) ?? 0) >= 2) return false;
      if (position === 0 && item.source === FeedSource.DISCOVERY) return false;
      if (
        last?.userId === item.userId ||
        last?.categories.some((c) =>
          item.categories.some((next) => next.id === c.id),
        )
      ) {
        return false;
      }
      if (beforeLast?.source === item.source && last?.source === item.source) {
        return false;
      }
      if (
        discoveryPreferred &&
        item.source !== FeedSource.DISCOVERY &&
        position < 4
      ) {
        const remainingNonDiscoverySlots = remainingSelected.filter(
          (candidate) => candidate.source !== FeedSource.DISCOVERY,
        ).length;
        if (remainingNonDiscoverySlots <= limit - position - 1) return false;
      }
      return true;
    });

    const firstPositionPreferred =
      position === 0
        ? candidates.filter((item) => item.source !== FeedSource.DISCOVERY)
        : candidates;
    const relaxed = remainingSelected.filter(
      (item) =>
        (authorCounts.get(item.userId) ?? 0) < 2 &&
        (position !== 0 ||
          item.source !== FeedSource.DISCOVERY ||
          !remainingSelected.some(
            (candidate) => candidate.source !== FeedSource.DISCOVERY,
          )),
    );
    const choice =
      firstPositionPreferred[0] ??
      candidates[0] ??
      relaxed.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0];
    if (!choice) break;
    const index = remainingSelected.findIndex((item) => item.id === choice.id);
    remainingSelected.splice(index, 1);
    ordered.push(choice);
    authorCounts.set(choice.userId, (authorCounts.get(choice.userId) ?? 0) + 1);
  }

  return ordered.slice(0, limit);
}
