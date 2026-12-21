import {
  DEFAULT_NOTIFICATION_PREFS,
  evaluatePushDecision,
  formatBoostAggregateText,
  formatCategoryDigestText,
  formatFollowerAggregateText,
  formatPlanStatusText,
  isQuietHours,
  nextMorningSendAfter,
  shouldSendBoostPush,
} from './notification-policy';

describe('notification-policy (N2)', () => {
  it('blocks self-notifications', () => {
    const res = evaluatePushDecision({
      type: 'NEW_FOLLOWER',
      recipientId: 'user-1',
      actorId: 'user-1',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 0,
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(res).toEqual({ action: 'skip', reason: 'self_notification' });
  });

  it('keeps COMMENT in-app only (never push)', () => {
    const res = evaluatePushDecision({
      type: 'COMMENT',
      recipientId: 'user-1',
      actorId: 'user-2',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 0,
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(res).toEqual({ action: 'skip', reason: 'comment_in_app_only' });
  });

  it('respects per-type opt-outs and master pushEnabled switch', () => {
    expect(
      evaluatePushDecision({
        type: 'NEW_FOLLOWER',
        recipientId: 'user-1',
        actorId: 'user-2',
        prefs: { ...DEFAULT_NOTIFICATION_PREFS, pushEnabled: false },
        dailyPushCount: 0,
        now: new Date('2026-12-20T12:00:00Z'),
      }),
    ).toEqual({ action: 'skip', reason: 'push_disabled' });

    expect(
      evaluatePushDecision({
        type: 'NEW_FOLLOWER',
        recipientId: 'user-1',
        actorId: 'user-2',
        prefs: { ...DEFAULT_NOTIFICATION_PREFS, newFollower: false },
        dailyPushCount: 0,
        now: new Date('2026-12-20T12:00:00Z'),
      }),
    ).toEqual({ action: 'skip', reason: 'type_opted_out' });
  });

  it('suppresses push when app window is focused', () => {
    const res = evaluatePushDecision({
      type: 'NEW_FOLLOWER',
      recipientId: 'user-1',
      actorId: 'user-2',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 0,
      isWindowFocused: true,
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(res).toEqual({ action: 'skip', reason: 'window_focused' });
  });

  it('enforces global daily cap of 3 pushes except for PLAN_STATUS', () => {
    const capped = evaluatePushDecision({
      type: 'NEW_FOLLOWER',
      recipientId: 'user-1',
      actorId: 'user-2',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 3,
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(capped).toEqual({ action: 'skip', reason: 'global_daily_cap' });

    const critical = evaluatePushDecision({
      type: 'PLAN_STATUS',
      recipientId: 'user-1',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 3,
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(critical).toEqual({ action: 'send' });
  });

  it('enforces 1 push/day cap for NEW_PLAN_IN_CATEGORY', () => {
    const res = evaluatePushDecision({
      type: 'NEW_PLAN_IN_CATEGORY',
      recipientId: 'user-1',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 0,
      categoryPushSentToday: true,
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(res).toEqual({ action: 'skip', reason: 'category_daily_cap' });
  });

  it('queues pushes during quiet hours (22:00-07:00 Africa/Douala) until 07:00 WAT', () => {
    // 21:30 UTC = 22:30 Africa/Douala (quiet)
    const lateNight = new Date('2026-12-20T21:30:00Z');
    expect(isQuietHours(lateNight)).toBe(true);
    const sendAfter = nextMorningSendAfter(lateNight);
    expect(sendAfter.toISOString()).toBe('2026-12-21T06:00:00.000Z');

    const res = evaluatePushDecision({
      type: 'NEW_FOLLOWER',
      recipientId: 'user-1',
      actorId: 'user-2',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 0,
      now: lateNight,
    });
    expect(res).toEqual({
      action: 'queue',
      sendAfter,
      reason: 'quiet_hours',
    });

    // PLAN_STATUS bypasses quiet hours
    const statusRes = evaluatePushDecision({
      type: 'PLAN_STATUS',
      recipientId: 'user-1',
      prefs: DEFAULT_NOTIFICATION_PREFS,
      dailyPushCount: 0,
      now: lateNight,
    });
    expect(statusRes).toEqual({ action: 'send' });
  });

  it('throttles PLAN_BOOSTED except at milestone thresholds or after 30min cooldown', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const tenMinAgo = new Date('2026-12-20T11:50:00Z');
    const fortyMinAgo = new Date('2026-12-20T11:20:00Z');

    expect(shouldSendBoostPush(1, tenMinAgo, now)).toBe(true);
    expect(shouldSendBoostPush(5, tenMinAgo, now)).toBe(true);
    expect(shouldSendBoostPush(3, tenMinAgo, now)).toBe(false);
    expect(shouldSendBoostPush(3, fortyMinAgo, now)).toBe(true);
  });

  it('formats localized aggregate notifications in fr and en', () => {
    expect(formatFollowerAggregateText('Marie', 3, 'fr').body).toBe(
      'Marie et 2 autres ont commencé à te suivre',
    );
    expect(formatFollowerAggregateText('Marie', 3, 'en').body).toBe(
      'Marie and 2 others started following you',
    );
    expect(formatBoostAggregateText('Brunch', 5, 'Paul', 'fr').body).toContain(
      '5 boosts',
    );
    expect(
      formatCategoryDigestText(3, 'Restauration', 'Douala', 'fr').body,
    ).toBe('3 nouveaux plans Restauration à Douala');
    expect(
      formatPlanStatusText('Brunch', 'REJECTED', 'Photo floue', 'fr').body,
    ).toContain('Photo floue');
  });
});
