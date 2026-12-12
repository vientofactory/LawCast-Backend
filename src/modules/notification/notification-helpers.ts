import { type ChangeNotificationPayload } from './notification.service';

export function findPrimaryFrontendUrl(
  frontendUrls: string[] | undefined,
): string | null {
  return frontendUrls?.find((url) => !!url?.trim()) ?? null;
}

export function buildFrontendUrl(
  frontendUrls: string[] | undefined,
  path: string,
  params?: Record<string, string>,
  fragment?: string,
): string | null {
  const primaryFrontendUrl = findPrimaryFrontendUrl(frontendUrls);
  if (!primaryFrontendUrl) {
    return null;
  }

  const normalizedBaseUrl = primaryFrontendUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const queryString = params
    ? `?${Object.entries(params)
        .map(
          ([key, value]) =>
            `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
        )
        .join('&')}`
    : '';

  const hash = fragment ? `#${encodeURIComponent(fragment)}` : '';
  return `${normalizedBaseUrl}${normalizedPath}${queryString}${hash}`;
}

/** Deletion wins over ending/transition flags on the same change event. */
export function getChangeNotificationCategory(
  payload: ChangeNotificationPayload,
): 'regular' | 'ended' | 'transition' | 'deleted' {
  if (payload.notificationCategory) return payload.notificationCategory;
  if (
    payload.source === 'archive:source-missing' ||
    (payload.changedFields.includes('lifecycleStatus') &&
      payload.changedFields.includes('sourceDeletedAt'))
  ) {
    return 'deleted';
  }
  if (payload.changedFields.includes('isDone')) return 'ended';
  return payload.isNsmToPalTransition === true ? 'transition' : 'regular';
}
