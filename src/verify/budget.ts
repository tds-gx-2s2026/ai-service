/**
 * Tope global de búsquedas web por día (§9 de la propuesta: 200/día).
 * Vive en memoria: ai-service corre con una sola réplica (Recreate). Un reinicio
 * del pod lo resetea, igual que las cuotas de Redis del Gateway (acordado el 25/11).
 */
export function createDailySearchBudget(limit: number, now: () => Date = () => new Date()): () => Promise<boolean> {
  if (!Number.isInteger(limit) || limit < 0) throw new Error('Invalid daily search budget');
  let day = '';
  let used = 0;
  return async () => {
    const today = now().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    if (today !== day) { day = today; used = 0; }
    if (used >= limit) return false;
    used++;
    return true;
  };
}
