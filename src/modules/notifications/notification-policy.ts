export type NotificationType =
  | 'NEW_FOLLOWER'
  | 'PLAN_BOOSTED'
  | 'NEW_PLAN_IN_CATEGORY'
  | 'PLAN_STATUS'
  | 'COMMENT'
  | 'SYSTEM';

export interface NotificationPreferenceInput {
  pushEnabled: boolean;
  newFollower: boolean;
  boost: boolean;
  categoryPlans: boolean;
  planStatus: boolean;
  commentsInApp: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPreferenceInput = {
  pushEnabled: true,
  newFollower: true,
  boost: true,
  categoryPlans: true,
  planStatus: true,
  commentsInApp: true,
};

export const BOOST_MILESTONE_THRESHOLDS = [
  1, 5, 10, 25, 50, 100, 250, 500, 1000,
] as const;
export const BOOST_PUSH_COOLDOWN_MS = 30 * 60 * 1000;
export const FOLLOWER_AGGREGATION_WINDOW_MS = 60 * 60 * 1000;
export const MAX_DAILY_PUSHES = 3;

/**
 * Africa/Douala is UTC+1 year-round (WAT, no DST).
 */
export function getDoualaHour(now: Date = new Date()): number {
  return (now.getUTCHours() + 1) % 24;
}

export function isQuietHours(now: Date = new Date()): boolean {
  const hour = getDoualaHour(now);
  return hour >= 22 || hour < 7;
}

export function nextMorningSendAfter(now: Date = new Date()): Date {
  const hour = getDoualaHour(now);
  // 07:00 Africa/Douala = 06:00 UTC
  const target = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      6,
      0,
      0,
      0,
    ),
  );
  if (hour >= 22) {
    // If 22:00 or 23:00 WAT (21:00 or 22:00 UTC), next 07:00 WAT is tomorrow
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target;
}

export function isTypeEnabledInPrefs(
  type: NotificationType,
  prefs: NotificationPreferenceInput,
): boolean {
  switch (type) {
    case 'NEW_FOLLOWER':
      return prefs.newFollower;
    case 'PLAN_BOOSTED':
      return prefs.boost;
    case 'NEW_PLAN_IN_CATEGORY':
      return prefs.categoryPlans;
    case 'PLAN_STATUS':
      return prefs.planStatus;
    case 'COMMENT':
      return prefs.commentsInApp;
    case 'SYSTEM':
      return true;
  }
}

export function shouldSendBoostPush(
  boostCount: number,
  lastBoostPushAt: Date | null,
  now: Date = new Date(),
): boolean {
  if ((BOOST_MILESTONE_THRESHOLDS as readonly number[]).includes(boostCount)) {
    return true;
  }
  if (!lastBoostPushAt) {
    return false;
  }
  return now.getTime() - lastBoostPushAt.getTime() >= BOOST_PUSH_COOLDOWN_MS;
}

export interface PushDecisionInput {
  type: NotificationType;
  recipientId: string;
  actorId?: string | null;
  prefs: NotificationPreferenceInput;
  dailyPushCount: number;
  categoryPushSentToday?: boolean;
  boostCount?: number;
  lastBoostPushAt?: Date | null;
  isWindowFocused?: boolean;
  now?: Date;
}

export type PushDecision =
  | { action: 'skip'; reason: string }
  | { action: 'queue'; sendAfter: Date; reason: string }
  | { action: 'send' };

export function evaluatePushDecision(input: PushDecisionInput): PushDecision {
  const now = input.now ?? new Date();

  if (!input.recipientId) {
    return { action: 'skip', reason: 'missing_recipient' };
  }
  if (input.actorId && input.actorId === input.recipientId) {
    return { action: 'skip', reason: 'self_notification' };
  }
  if (input.type === 'COMMENT') {
    return { action: 'skip', reason: 'comment_in_app_only' };
  }
  if (!input.prefs.pushEnabled) {
    return { action: 'skip', reason: 'push_disabled' };
  }
  if (!isTypeEnabledInPrefs(input.type, input.prefs)) {
    return { action: 'skip', reason: 'type_opted_out' };
  }
  if (input.isWindowFocused) {
    return { action: 'skip', reason: 'window_focused' };
  }
  if (input.type === 'NEW_PLAN_IN_CATEGORY' && input.categoryPushSentToday) {
    return { action: 'skip', reason: 'category_daily_cap' };
  }
  if (
    input.type !== 'PLAN_STATUS' &&
    input.dailyPushCount >= MAX_DAILY_PUSHES
  ) {
    return { action: 'skip', reason: 'global_daily_cap' };
  }
  if (
    input.type === 'PLAN_BOOSTED' &&
    !shouldSendBoostPush(
      input.boostCount ?? 1,
      input.lastBoostPushAt ?? null,
      now,
    )
  ) {
    return { action: 'skip', reason: 'boost_throttle' };
  }
  if (input.type !== 'PLAN_STATUS' && isQuietHours(now)) {
    return {
      action: 'queue',
      sendAfter: nextMorningSendAfter(now),
      reason: 'quiet_hours',
    };
  }
  return { action: 'send' };
}

export function formatFollowerAggregateText(
  latestActorName: string,
  totalCount: number,
  lang: 'fr' | 'en',
): { title: string; body: string } {
  const actor = latestActorName || (lang === 'en' ? 'Someone' : 'Quelqu’un');
  if (totalCount <= 1) {
    return lang === 'en'
      ? { title: 'New follower', body: `${actor} started following you` }
      : { title: 'Nouvel abonné', body: `${actor} a commencé à te suivre` };
  }
  const others = totalCount - 1;
  return lang === 'en'
    ? {
        title: 'New followers',
        body: `${actor} and ${others} ${others === 1 ? 'other' : 'others'} started following you`,
      }
    : {
        title: 'Nouveaux abonnés',
        body: `${actor} et ${others} ${others === 1 ? 'autre' : 'autres'} ont commencé à te suivre`,
      };
}

export function formatBoostAggregateText(
  planTitle: string,
  boostCount: number,
  latestActorName: string,
  lang: 'fr' | 'en',
): { title: string; body: string } {
  const safeTitle = planTitle || (lang === 'en' ? 'your deal' : 'ton plan');
  if (boostCount <= 1) {
    return lang === 'en'
      ? {
          title: 'New boost',
          body: `${latestActorName || 'Someone'} boosted "${safeTitle}"`,
        }
      : {
          title: 'Nouveau boost',
          body: `${latestActorName || 'Quelqu’un'} a boosté « ${safeTitle} »`,
        };
  }
  return lang === 'en'
    ? {
        title: 'Deal boosted',
        body: `Your deal "${safeTitle}" received ${boostCount} boosts`,
      }
    : {
        title: 'Plan boosté',
        body: `Ton plan « ${safeTitle} » a reçu ${boostCount} boosts`,
      };
}

export function formatCategoryDigestText(
  count: number,
  categoryName: string,
  city: string,
  lang: 'fr' | 'en',
): { title: string; body: string } {
  if (count <= 1) {
    return lang === 'en'
      ? {
          title: `New ${categoryName} deal`,
          body: `1 new ${categoryName} deal in ${city}`,
        }
      : {
          title: `Nouveau plan ${categoryName}`,
          body: `1 nouveau plan ${categoryName} à ${city}`,
        };
  }
  return lang === 'en'
    ? {
        title: `New ${categoryName} deals`,
        body: `${count} new ${categoryName} deals in ${city}`,
      }
    : {
        title: `Nouveaux plans ${categoryName}`,
        body: `${count} nouveaux plans ${categoryName} à ${city}`,
      };
}

export function formatPlanStatusText(
  planTitle: string,
  status: 'ACTIVE' | 'REJECTED',
  reason: string | undefined,
  lang: 'fr' | 'en',
): { title: string; body: string } {
  if (status === 'ACTIVE') {
    return lang === 'en'
      ? {
          title: 'Deal approved',
          body: `Your deal "${planTitle}" is now live!`,
        }
      : {
          title: 'Plan approuvé',
          body: `Ton plan « ${planTitle} » est maintenant en ligne !`,
        };
  }
  if (reason) {
    return lang === 'en'
      ? {
          title: 'Deal not approved',
          body: `"${planTitle}" was not approved: ${reason}`,
        }
      : {
          title: 'Plan non retenu',
          body: `« ${planTitle} » n’a pas été retenu : ${reason}`,
        };
  }
  return lang === 'en'
    ? {
        title: 'Deal not approved',
        body: `Your deal "${planTitle}" was not approved by moderation.`,
      }
    : {
        title: 'Plan non retenu',
        body: `Ton plan « ${planTitle} » n’a pas été validé par la modération.`,
      };
}
