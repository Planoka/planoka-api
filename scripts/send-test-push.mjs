import webPush from 'web-push';

const publicKey = process.env.VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;
const subject = process.env.VAPID_SUBJECT || 'mailto:notifications@planoka.app';
const endpoint = process.env.TEST_PUSH_ENDPOINT;
const p256dh = process.env.TEST_PUSH_P256DH;
const auth = process.env.TEST_PUSH_AUTH;

if (!publicKey || !privateKey || !endpoint || !p256dh || !auth) {
  console.error(
    'Missing env vars. Required: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, TEST_PUSH_ENDPOINT, TEST_PUSH_P256DH, TEST_PUSH_AUTH',
  );
  process.exit(1);
}

webPush.setVapidDetails(subject, publicKey, privateKey);

await webPush.sendNotification(
  { endpoint, keys: { p256dh, auth } },
  JSON.stringify({
    title: 'Planoka (Test)',
    body: 'Notification push de test envoyée en local.',
    url: '/fr/notifications',
    tag: 'planoka-dev-test',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
  }),
);

console.log('Test push sent successfully.');
