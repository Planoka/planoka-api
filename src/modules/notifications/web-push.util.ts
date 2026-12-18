import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';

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

function createVapidPrivateKeyObject(publicKeyB64: string, privateKeyB64: string): KeyObject {
  const pubBuf = Buffer.from(publicKeyB64, 'base64url');
  const privBuf = Buffer.from(privateKeyB64, 'base64url');
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04 || privBuf.length !== 32) {
    throw new Error('Clés VAPID invalides (format P-256 brut attendu).');
  }
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pubBuf.subarray(1, 33).toString('base64url'),
      y: pubBuf.subarray(33, 65).toString('base64url'),
      d: privBuf.toString('base64url'),
    },
    format: 'jwk',
  });
}

function buildVapidAuthorizationHeader(endpoint: string, vapid: VapidConfig): string {
  const audience = new URL(endpoint).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: vapid.subject,
    }),
  ).toString('base64url');

  const unsigned = `${header}.${payload}`;
  const keyObj = createVapidPrivateKeyObject(vapid.publicKey, vapid.privateKey);
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: keyObj,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');

  return `vapid t=${unsigned}.${signature}, k=${vapid.publicKey}`;
}

function encryptWebPushPayload(
  payloadJson: string,
  subscription: WebPushSubscriptionRecord,
): Buffer {
  const userPublicKey = Buffer.from(subscription.keys.p256dh, 'base64url');
  const userAuth = Buffer.from(subscription.keys.auth, 'base64url');
  if (userPublicKey.length !== 65 || userAuth.length !== 16) {
    throw new Error('Clés de souscription Web Push invalides.');
  }

  const localEcdh = createECDH('prime256v1');
  localEcdh.generateKeys();
  const localPublicKey = localEcdh.getPublicKey();
  const sharedSecret = localEcdh.computeSecret(userPublicKey);

  const salt = randomBytes(16);
  const ikmInfo = Buffer.concat([Buffer.from('WebPush: info\0'), userPublicKey, localPublicKey]);
  const prk = Buffer.from(hkdfSync('sha256', sharedSecret, userAuth, ikmInfo, 32));
  const cek = Buffer.from(
    hkdfSync('sha256', prk, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', prk, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
  );

  const plaintext = Buffer.concat([Buffer.from(payloadJson, 'utf8'), Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + localPublicKey.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(localPublicKey.length, 20);
  localPublicKey.copy(header, 21);

  return Buffer.concat([header, encrypted, authTag]);
}

export async function sendWebPushMessage(
  subscription: WebPushSubscriptionRecord,
  payload: Record<string, unknown>,
  vapid: VapidConfig,
): Promise<{ status: number; expired: boolean }> {
  const body = encryptWebPushPayload(JSON.stringify(payload), subscription);
  const authorization = buildVapidAuthorizationHeader(subscription.endpoint, vapid);

  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      TTL: '86400',
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      Authorization: authorization,
    },
    body: new Uint8Array(body),
  });

  return {
    status: response.status,
    expired: response.status === 404 || response.status === 410,
  };
}
