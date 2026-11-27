/**
 * Tope global de búsquedas web por día (§9 de la propuesta: 200/día).
 * Vive en memoria: ai-service corre con una sola réplica (Recreate). Un reinicio
 * del pod lo resetea, igual que las cuotas de Redis del Gateway (acordado el 25/11).
 */
export interface SearchBudget {
  /** Consume una búsqueda (o lectura) web. false si se agotó el tope del día. */
  take(): Promise<boolean>;
  /** true si queda al menos una: el orquestador lo chequea antes de gastar en el modelo. */
  available(): boolean;
}

export function createDailySearchBudget(limit: number, now: () => Date = () => new Date()): SearchBudget {
  if (!Number.isInteger(limit) || limit < 0) throw new Error('Invalid daily search budget');
  let day = '';
  let used = 0;
  const roll = () => {
    const today = now().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    if (today !== day) { day = today; used = 0; }
  };
  return {
    async take() {
      roll();
      if (used >= limit) return false;
      used++;
      return true;
    },
    available() { roll(); return used < limit; },
  };
}
