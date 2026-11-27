import { describe, expect, it } from 'vitest';
import { ALLOWED_DOMAINS, isAllowedUrl } from '../src/verify/allowlist.js';

describe('allowlist de dominios del worker de verificación', () => {
  it('contiene sólo los dominios acordados', () => {
    expect([...ALLOWED_DOMAINS]).toEqual(['udesa.edu.ar', 'chequeado.com', 'infobae.com', 'lanacion.com.ar']);
  });

  it.each([
    ['https://www.udesa.edu.ar/sedes', true],
    ['https://udesa.edu.ar/x', true],
    ['https://exed.udesa.edu.ar/sedes', true],
    ['https://images.udesa.edu.ar/sites/default/files/calendario.pdf', true],
    ['https://chequeado.com/el-explicador/la-inflacion', true],
    ['https://www.infobae.com/economia/2026/11/12/nota', true],
    ['https://WWW.LANACION.COM.AR/economia', true],
    ['https://www.udesa.edu.ar./sedes', false],
    ['http://www.udesa.edu.ar/sedes', false],
    ['https://udesa.edu.ar.evil.com/', false],
    ['https://evilinfobae.com/', false],
    ['https://infobae.com.ar/', false],
    ['https://user:pass@udesa.edu.ar/', false],
    ['https://user@udesa.edu.ar/', false],
    ['https://udesa.edu.ar:8443/', false],
    ['javascript:alert(1)', false],
    ['file:///etc/passwd', false],
    ['no es una url', false],
    ['', false],
  ])('%s → %s', (url, expected) => {
    expect(isAllowedUrl(url)).toBe(expected);
  });
});
