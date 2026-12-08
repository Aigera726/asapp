import type { DeliveryIssue } from './sync-delivery';

/**
 * Отчёт, который сервер не принял (а не просто не дошёл из-за связи). Такой отчёт остаётся на телефоне,
 * но больше не резервирует объём работы: прораб видит причину и может удалить его или внести заново.
 *  overLimit — объём больше доступного; addendum — по работе идёт ДС на согласовании;
 *  assignment — задание недоступно; write — другой отказ сервера (текст ответа сохраняется).
 */
export type RefusalCode = 'overLimit' | 'addendum' | 'assignment' | 'contractPrice' | 'decided' | 'write';
export type ReportRefusal = { code: RefusalCode; detail?: string; at: number };

export function refusalOf(issue: DeliveryIssue): RefusalCode | null {
  if (issue.table !== 'reports') return null;
  if (issue.code === 'addendum' || issue.code === 'assignment') return issue.code;
  // Без кода ответа сервера — обрыв связи или тайм-аут: отчёт уйдёт сам при следующей синхронизации.
  if (issue.code !== 'write' || !issue.serverCode) return null;
  const detail = issue.detail || '';
  if (/больше доступного/i.test(detail)) return 'overLimit';
  // Цена работы в договоре не определена (тендер не распределён, нет суммы или объёма) — исправляет ПТО в УСП.
  if (/тендерн|договорную цену|сумма работы|положительный объём/i.test(detail)) return 'contractPrice';
  if (/уже принято решение|решение уже принято/i.test(detail)) return 'decided';
  return 'write';
}

/**
 * Отказы, после которых отчёт сам больше не отправляется: повторная отправка без участия прораба могла бы
 * удвоить объём (он мог уже внести отчёт заново). Цена договора и ДС исправляются в УСП — такие отчёты
 * уходят сами, как только УСП их примет.
 */
export const HELD_REFUSALS: ReadonlySet<RefusalCode> = new Set<RefusalCode>(['overLimit', 'decided', 'write']);
export function isHeld(refusal: { code: RefusalCode } | undefined | null): boolean {
  return !!refusal && HELD_REFUSALS.has(refusal.code);
}

/** Отказы этой отправки дополняют прежние; ошибка связи прежний отказ не стирает. */
export function mergeRefusals(prev: Record<string, ReportRefusal>, issues: DeliveryIssue[], now: number): Record<string, ReportRefusal> {
  const next = { ...prev };
  for (const issue of issues) {
    const code = refusalOf(issue);
    if (code) next[issue.id] = { code, detail: issue.detail, at: now };
  }
  return next;
}

/** ДС на согласовании, который меняет объём этого задания (снимок mobile.v_contract_addenda). */
export function blockingAddendum<A extends { status: string; changes: { assignment_id: string | null }[] }>(addenda: A[], assignmentId: string): A | null {
  return addenda.find(a => a.status === 'PENDING_APPROVAL' && a.changes.some(c => c.assignment_id === assignmentId)) || null;
}
