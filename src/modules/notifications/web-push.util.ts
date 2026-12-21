import type * as WebPushType from 'web-push';

export interface WebPushSubscriptionRecord {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  icon: string;
  badge: string;
  unreadCount?: number;
}

const nativeImport = new Function('specifier', 'return import(specifier)') as <
  T,
>(
  specifier: string,
) => Promise<T>;

let cachedWebPush: typeof WebPushType | null = null;

async function getWebPush(): Promise<typeof WebPushType> {
  if (!cachedWebPush) {
    const mod = await nativeImport<
      { default?: typeof WebPushType } & typeof WebPushType
    >('web-push');
    cachedWebPush = mod.default ?? mod;
  }
  return cachedWebPush;
}

export async function sendWebPushMessage(
  subscription: WebPushSubscriptionRecord,
  payload: WebPushPayload,
  vapid: VapidConfig,
): Promise<{ status: number; expired: boolean }> {
  const webPush = await getWebPush();
  webPush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

  try {
    const response = await webPush.sendNotification(
      {
        endpoint: subscription.endpoint,
        keys: {
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
        },
      },
      JSON.stringify(payload),
      { TTL: 86400 },
    );

    return {
      status: response.statusCode,
      expired: response.statusCode === 404 || response.statusCode === 410,
    };
  } catch (err: unknown) {
    const statusCode =
      typeof err === 'object' && err !== null && 'statusCode' in err
        ? Number((err as { statusCode?: number }).statusCode)
        : 500;
    if (statusCode === 404 || statusCode === 410) {
      return { status: statusCode, expired: true };
    }
    throw err;
  }
}
