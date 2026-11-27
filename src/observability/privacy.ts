/** El recorte se aplica después de enmascarar para no filtrar prefijos. */
export function mask(text: string): string {
  return text.replace(/\bBearer\s+[^\s,"'\\}]+/gi, '[credencial]')
    .replace(/\b([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)?/g,
      (token, header: string) => {
        if (header.startsWith('eyJ')) return '[credencial]';
        try { return JSON.parse(Buffer.from(header, 'base64url').toString())?.alg ? '[credencial]' : token; }
        catch { return token; }
      })
    .replace(/[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, '[email]')
    .replace(/@[\p{L}\p{M}\p{N}_.-]+/gu, '@usuario');
}

const sensitiveKey = /^(?:headers|authorization|cookie|jwt|token|access_token|api[_-]?key|password|secret)$/i;

export function observationText(value: unknown): string {
  const clean = (text: string) => mask(text).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
  const visit = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return clean(v);
    if (v === null || typeof v !== 'object') return v;
    if (depth >= 16) return '…';
    if (Array.isArray(v)) return v.map(item => visit(item, depth + 1));
    return Object.fromEntries(Object.entries(v).filter(([key]) => !sensitiveKey.test(key))
      .map(([key, item]) => [clean(key), visit(item, depth + 1)]));
  };
  const safe = visit(value, 0);
  const text = typeof safe === 'string' ? safe : JSON.stringify(safe) ?? '';
  // Dos campos de 7 KiB dejan espacio para nombre, uso y metadatos en los 16 KiB.
  const bytes = Buffer.from(text);
  if (bytes.length <= 7168) return text;
  return bytes.subarray(0, 7162).toString('utf8').replace(/\uFFFD$/, '') + '…';
}
