/**
 * Delivery deadlines (Terms of Use §10). A Correios order not posted within
 * DELIVERY_DEADLINE_DAYS of payment — or posted but with no delivery registered
 * within as many days of posting, or a hand delivery not confirmed — goes to
 * Arena as a dispute. Reminders go out DELIVERY_REMINDER_DAYS_BEFORE earlier.
 */
export const DELIVERY_DEADLINE_DAYS = 14;
export const DELIVERY_REMINDER_DAYS_BEFORE = 7;

/** "14/12", in Brazil's time — how deadlines are shown to people. */
export function dayMonthBr(date: Date): string {
  return date.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
}
