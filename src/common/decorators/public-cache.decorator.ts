import { SetMetadata } from '@nestjs/common';

export const PUBLIC_CACHE_META_KEY = 'public_cache_policy';

export interface PublicCachePolicy {
  sMaxAge: number;
  staleWhileRevalidate: number;
}

export const PublicCache = (sMaxAge = 60, staleWhileRevalidate = 300) =>
  SetMetadata(PUBLIC_CACHE_META_KEY, {
    sMaxAge,
    staleWhileRevalidate,
  } satisfies PublicCachePolicy);
