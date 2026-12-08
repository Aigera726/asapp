/**
 * Дата выполнения работ в отчёте: YYYY-MM-DD по местному времени телефона (не UTC).
 * Сервер пишет её в оперфакт УСП (mobile.reports.work_date, sql/usp/20) и принимает
 * дату не позже завтрашней и не раньше 60 дней до сохранения отчёта.
 */
export const WORK_DATE_DAYS = 7;

export function localIsoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Сегодня и предыдущие дни (новые первыми). */
export function recentWorkDates(now: Date = new Date(), days: number = WORK_DATE_DAYS): { iso: string; date: Date }[] {
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12);
    return { iso: localIsoDate(date), date };
  });
}
