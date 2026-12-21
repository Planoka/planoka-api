jest.mock('web-push', () => ({
  setVapidDetails: jest.fn(),
  sendNotification: jest.fn(),
}));

import {
  NotificationsController,
  PushController,
} from './notifications.controller';
import type { NotificationsService } from './notifications.service';

describe('NotificationsController & PushController authorization (N1)', () => {
  const mockService = {
    getUserNotifications: jest.fn().mockResolvedValue({
      items: [],
      nextCursor: null,
      unreadCount: 0,
      total: 0,
    }),
    getUnreadCount: jest.fn().mockResolvedValue({ unreadCount: 2 }),
    markRead: jest.fn().mockResolvedValue({ success: true, unreadCount: 0 }),
    getPreferences: jest.fn().mockResolvedValue({ pushEnabled: true }),
    updatePreferences: jest.fn().mockResolvedValue({ pushEnabled: false }),
    subscribeWebPush: jest.fn().mockResolvedValue({ success: true }),
    unsubscribeWebPush: jest.fn().mockResolvedValue({ success: true }),
  } as unknown as NotificationsService;

  const controller = new NotificationsController(mockService);
  const pushController = new PushController(mockService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('always scopes notification queries and mutations to token clerkId only', async () => {
    const tokenUser = { clerkId: 'clerk_authenticated_user' };

    await controller.findAll(tokenUser, 'cursor-1', '1', '20');
    expect(mockService.getUserNotifications).toHaveBeenCalledWith(
      'clerk_authenticated_user',
      {
        cursor: 'cursor-1',
        page: 1,
        limit: 20,
      },
    );

    await controller.getUnreadCount(tokenUser);
    expect(mockService.getUnreadCount).toHaveBeenCalledWith(
      'clerk_authenticated_user',
    );

    await controller.markRead(tokenUser, { all: true });
    expect(mockService.markRead).toHaveBeenCalledWith(
      'clerk_authenticated_user',
      { all: true },
    );

    await controller.updatePreferences(tokenUser, { pushEnabled: false });
    expect(mockService.updatePreferences).toHaveBeenCalledWith(
      'clerk_authenticated_user',
      {
        pushEnabled: false,
      },
    );
  });

  it('scopes push subscription lifecycle to token clerkId', async () => {
    const tokenUser = { clerkId: 'clerk_authenticated_user' };
    const subDto = {
      endpoint: 'https://push.example.com/sub/123',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
      locale: 'fr' as const,
    };

    await pushController.subscribe(tokenUser, subDto);
    expect(mockService.subscribeWebPush).toHaveBeenCalledWith(
      'clerk_authenticated_user',
      subDto,
    );

    await pushController.unsubscribe(tokenUser, { endpoint: subDto.endpoint });
    expect(mockService.unsubscribeWebPush).toHaveBeenCalledWith(
      'clerk_authenticated_user',
      subDto.endpoint,
    );
  });
});
