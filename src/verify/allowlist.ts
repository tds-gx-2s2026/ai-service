/**
 * Dominios que el worker de verificación puede buscar y leer (#285).
 * Tavily ya filtra con `include_domains`, pero cada URL se vuelve a validar acá:
 * qué sale a la web y qué se acepta como fuente lo decide el código, no el LLM.
 */
export const ALLOWED_DOMAINS = ['udesa.edu.ar', 'chequeado.com', 'infobae.com', 'lanacion.com.ar'] as const;

/** Acepta sólo https, sin credenciales ni puerto, en un dominio permitido o en un subdominio suyo. */
export function isAllowedUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname; // WHATWG URL ya lo normaliza a minúsculas.
  return ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}
