import { translate, type Language } from './messages';
import { DeliveryError } from '../lib/sync-delivery';

export function deliveryMessage(error: unknown, language: Language): string | null {
  if (error instanceof DeliveryError) {
    // Причины без внутренних номеров записей: каждая причина один раз.
    const reasons = [...new Set(error.issues.map(issue => translate(language, `delivery.${issue.code}`)))];
    return [translate(language, 'delivery.remaining', { count: error.issues.length }), ...reasons.slice(0, 5)].join('\n');
  }
  if (error instanceof Error && error.message === 'mobile_photo_too_large') return translate(language, 'delivery.photoTooLarge');
  if (error instanceof Error && /^mobile_storage_/.test(error.message)) return translate(language, 'delivery.storage');
  if (error instanceof Error && /^mobile_photo_/.test(error.message)) return translate(language, 'delivery.photo');
  if (error instanceof Error && error.message === 'mobile_sync_unauthorized') return translate(language, 'errors.notAuthorized');
  if (error instanceof Error && error.message === 'mobile_sync_network') return translate(language, 'errors.network');
  if (error instanceof Error && /^mobile_sync_/.test(error.message)) return translate(language, 'home.syncError');
  return null;
}

/** Текст ошибки синхронизации для пользователя: всегда на языке интерфейса, без технических подробностей. */
export function syncErrorMessage(error: unknown, language: Language): string {
  const known = deliveryMessage(error, language);
  if (known) return known;
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (/failed to fetch|network request failed|fetch failed|timeout|connection refused/i.test(text)) return translate(language, 'errors.network');
  if (/jwt|not authenticated|не авторизован/i.test(text)) return translate(language, 'errors.notAuthorized');
  return translate(language, 'home.syncError');
}
