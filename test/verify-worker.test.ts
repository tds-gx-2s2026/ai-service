import { describe, expect, it, vi } from 'vitest';
import { checkVerdict, createVerifyWorker, normalizeText, validateVerdict, WORKER_LIMITS } from '../src/verify/worker.js';
import { WebSearchError, type WebPage, type WebSearch } from '../src/verify/web-search.js';
import type { VerifyModel, WebContent, WebMessage } from '../src/verify/types.js';

const CLAIM = 'El campus Victoria de UdeSA queda en Vito Dumas 284';
const SEDES: WebPage = { url: 'https://www.udesa.edu.ar/sedes', title: 'Sedes', content: '## Campus Victoria\nDirección:\nVito Dumas 284 (B1644BID) Victoria, Pcia. de Bs. As.', complete: true };
const NOTA: WebPage = { url: 'https://www.infobae.com/nota', title: 'Nota', content: 'snippet corto de la nota', complete: false };
const NOTA_FULL: WebPage = { ...NOTA, content: 'La inflación de octubre fue del 2,2% según el INDEC.', complete: true };

const call = (id: string, name: string, input: unknown): { content: WebContent[] } => ({ content: [{ call: { id, name, input } }] });
const answer = (value: unknown): { content: WebContent[] } => ({ content: [{ text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const verdadero = { veredicto: 'verdadero', explicacion: 'La página oficial de sedes indica esa dirección.', fuentes: [{ url: SEDES.url, cita: 'Vito Dumas 284 (B1644BID) Victoria' }] };

function fakeModel(...replies: Array<{ content: WebContent[] } | Error>) {
  const converse = vi.fn<VerifyModel['converse']>();
  for (const reply of replies) {
    if (reply instanceof Error) converse.mockRejectedValueOnce(reply); else converse.mockResolvedValueOnce(reply);
  }
  return { converse };
}
function fakeWeb(pages: WebPage[] = [SEDES], extracted: WebPage | null = NOTA_FULL) {
  return { search: vi.fn<WebSearch['search']>().mockResolvedValue(pages), extract: vi.fn<WebSearch['extract']>().mockResolvedValue(extracted) };
}
const named = (name: string) => Object.assign(new Error(name), { name });
const signal = () => new AbortController().signal;
const NOW = () => new Date('2026-11-27T02:00:00Z'); // 26/11 a las 23 h en Argentina.

describe('worker de verificación', () => {
  it('busca, valida la cita contra lo leído y devuelve sólo estructura', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'dirección campus Victoria UdeSA' }), answer(verdadero));
    const web = fakeWeb();
    const audit = vi.fn();
    const result = await createVerifyWorker(model, web, { audit, now: NOW })(`  ${CLAIM}  `, signal(), 'req1');
    expect(result).toEqual({ afirmacion: CLAIM, veredicto: 'verdadero', explicacion: verdadero.explicacion, fuentes: [{ url: SEDES.url, titulo: 'Sedes', cita: 'Vito Dumas 284 (B1644BID) Victoria' }] });
    expect(web.search).toHaveBeenCalledWith('dirección campus Victoria UdeSA', expect.any(AbortSignal));
    // Regla de dos: el primer mensaje sólo tiene la afirmación y la fecha (en hora argentina).
    const first = model.converse.mock.calls[0]![0][0]!;
    expect(first).toEqual({ role: 'user', content: [{ text: JSON.stringify({ afirmacion: CLAIM, fecha_actual: '2026-11-26' }) }] });
    // La auditoría no lleva la afirmación ni contenido web.
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/Vito|Victoria|campus/i);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'result', status: 'verdadero' }));
  });

  it('acepta sin_evidencia sin fuentes', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'UdeSA suspendió clases' }), answer({ veredicto: 'sin_evidencia', explicacion: 'No hay páginas sobre ese hecho.', fuentes: [] }));
    const result = await createVerifyWorker(model, fakeWeb([]))('UdeSA suspendió las clases del jueves', signal(), 'r');
    expect(result).toMatchObject({ veredicto: 'sin_evidencia', fuentes: [] });
  });

  it('web_fetch sólo acepta URLs de un web_search de este worker', async () => {
    const model = fakeModel(
      call('c1', 'web_fetch', { url: 'https://www.udesa.edu.ar/inyectada' }),
      call('c2', 'web_search', { consulta: 'inflación octubre' }),
      call('c3', 'web_fetch', { url: NOTA.url }),
      answer({ veredicto: 'verdadero', explicacion: 'El INDEC informó 2,2%.', fuentes: [{ url: NOTA.url, cita: 'La inflación de octubre fue del 2,2%' }] }),
    );
    const web = fakeWeb([NOTA]);
    const result = await createVerifyWorker(model, web)('La inflación de octubre fue 2,2%', signal(), 'r');
    expect(result.veredicto).toBe('verdadero');
    expect(web.extract).toHaveBeenCalledTimes(1);
    expect(web.extract).toHaveBeenCalledWith(NOTA.url, expect.any(AbortSignal));
    const firstResult = model.converse.mock.calls[1]![0].at(-1)!.content[0] as { result: { error?: string } };
    expect(firstResult.result.error).toBe('url_no_devuelta_por_web_search');
  });

  it('no gasta un extract si la página ya vino completa', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), call('c2', 'web_fetch', { url: SEDES.url }), answer(verdadero));
    const web = fakeWeb();
    await createVerifyWorker(model, web)(CLAIM, signal(), 'r');
    expect(web.extract).not.toHaveBeenCalled();
    const cached = model.converse.mock.calls[2]![0].at(-1)!.content[0] as { result: { pages: WebPage[] } };
    expect(cached.result.pages).toEqual([SEDES]);
  });

  it('informa cuando extract no pudo leer la página', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'nota' }), call('c2', 'web_fetch', { url: NOTA.url }), answer({ veredicto: 'sin_evidencia', explicacion: 'No se pudo leer.', fuentes: [] }));
    await createVerifyWorker(model, fakeWeb([NOTA], null))(CLAIM, signal(), 'r');
    const last = model.converse.mock.calls[2]![0].at(-1)!.content[0] as { result: { error?: string } };
    expect(last.result.error).toBe('no_se_pudo_leer_la_pagina');
  });

  it('corta búsquedas y lecturas al llegar a su límite', async () => {
    const model = fakeModel(
      call('a', 'web_search', { consulta: 'uno' }), call('b', 'web_search', { consulta: 'dos' }), call('c', 'web_search', { consulta: 'tres' }),
      answer({ veredicto: 'sin_evidencia', explicacion: 'Sin datos.', fuentes: [] }),
    );
    const web = fakeWeb([NOTA]);
    await createVerifyWorker(model, web)(CLAIM, signal(), 'r');
    expect(web.search).toHaveBeenCalledTimes(WORKER_LIMITS.searches);
    const third = model.converse.mock.calls[3]![0].at(-1)!.content[0] as { result: { error?: string } };
    expect(third.result.error).toBe('limite_de_busquedas_alcanzado');

    const fetching = fakeModel(
      call('a', 'web_search', { consulta: 'uno' }),
      { content: [{ call: { id: 'b', name: 'web_fetch', input: { url: NOTA.url } } }, { call: { id: 'c', name: 'web_fetch', input: { url: NOTA.url } } }] },
      call('d', 'web_fetch', { url: NOTA.url }),
      answer({ veredicto: 'sin_evidencia', explicacion: 'Sin datos.', fuentes: [] }),
    );
    const web2 = fakeWeb([NOTA], null);
    await createVerifyWorker(fetching, web2)(CLAIM, signal(), 'r');
    expect(web2.extract).toHaveBeenCalledTimes(WORKER_LIMITS.fetches);
  });

  it('no acepta un veredicto si el modelo nunca buscó', async () => {
    const model = fakeModel(answer({ veredicto: 'sin_evidencia', explicacion: 'No busqué.', fuentes: [] }));
    expect((await createVerifyWorker(model, fakeWeb())(CLAIM, signal(), 'r')).veredicto).toBe('no_verificado');
  });

  it('el tope agotado deja la afirmación no_verificado', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer({ veredicto: 'sin_evidencia', explicacion: 'Sin búsqueda.', fuentes: [] }));
    const result = await createVerifyWorker(model, fakeWeb(), { takeSearch: vi.fn().mockResolvedValue(false) })(CLAIM, signal(), 'r');
    expect(result.veredicto).toBe('no_verificado');
  });

  it('cada extract también consume el tope global', async () => {
    const takeSearch = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const model = fakeModel(call('c1', 'web_search', { consulta: 'nota' }), call('c2', 'web_fetch', { url: NOTA.url }), answer({ veredicto: 'sin_evidencia', explicacion: 'No pude leer.', fuentes: [] }));
    const web = fakeWeb([NOTA]);
    await createVerifyWorker(model, web, { takeSearch })(CLAIM, signal(), 'r');
    expect(takeSearch).toHaveBeenCalledTimes(2);
    expect(web.extract).not.toHaveBeenCalled();
    expect((model.converse.mock.calls[2]![0].at(-1)!.content[0] as { result: { error?: string } }).result.error).toBe('presupuesto_de_busquedas_agotado');
  });

  it('respeta el tope global de búsquedas sin llamar a la web', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer({ veredicto: 'sin_evidencia', explicacion: 'Sin búsqueda.', fuentes: [] }));
    const web = fakeWeb();
    for (const takeSearch of [vi.fn().mockResolvedValue(false), vi.fn().mockRejectedValue(new Error('redis'))]) {
      model.converse.mockClear();
      model.converse.mockResolvedValueOnce(call('c1', 'web_search', { consulta: 'sedes' })).mockResolvedValueOnce(answer({ veredicto: 'sin_evidencia', explicacion: 'Sin búsqueda.', fuentes: [] }));
      await createVerifyWorker(model, web, { takeSearch })(CLAIM, signal(), 'r');
      const result = model.converse.mock.calls[1]![0].at(-1)!.content[0] as { result: { error?: string } };
      expect(result.result.error).toBe('presupuesto_de_busquedas_agotado');
    }
    expect(web.search).not.toHaveBeenCalled();
  });

  it('si la web falló, no acepta un sin_evidencia: queda no_verificado', async () => {
    for (const [error, expected] of [[new WebSearchError('rate_limited'), 'busqueda_limitada'], [new WebSearchError('unavailable'), 'busqueda_no_disponible'], [new Error('raro'), 'busqueda_no_disponible']] as const) {
      const model = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer({ veredicto: 'sin_evidencia', explicacion: 'La búsqueda falló.', fuentes: [] }));
      const web = fakeWeb(); web.search.mockRejectedValue(error);
      const audit = vi.fn();
      const result = await createVerifyWorker(model, web, { audit })(CLAIM, signal(), 'r');
      expect(result.veredicto).toBe('no_verificado');
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'result', status: 'no_search' }));
      expect((model.converse.mock.calls[1]![0].at(-1)!.content[0] as { result: { error?: string } }).result.error).toBe(expected);
    }
  });

  it.each([
    ['herramienta desconocida', { id: 'c1', name: 'publicar_nota', input: {} }, 'herramienta_desconocida'],
    ['search con argumentos de más', { id: 'c1', name: 'web_search', input: { consulta: 'x', user: 'otro' } }, 'argumentos_invalidos'],
    ['search sin consulta', { id: 'c1', name: 'web_search', input: { q: 1 } }, 'argumentos_invalidos'],
    ['fetch sin url', { id: 'c1', name: 'web_fetch', input: { href: 'x' } }, 'argumentos_invalidos'],
  ])('rechaza %s sin llamar a la web', async (_label, toolCall, error) => {
    const model = fakeModel({ content: [{ call: toolCall }] }, answer({ veredicto: 'sin_evidencia', explicacion: 'Nada.', fuentes: [] }));
    const web = fakeWeb();
    await createVerifyWorker(model, web)(CLAIM, signal(), 'r');
    expect(web.search).not.toHaveBeenCalled();
    expect(web.extract).not.toHaveBeenCalled();
    expect((model.converse.mock.calls[1]![0].at(-1)!.content[0] as { result: { error?: string } }).result.error).toBe(error);
  });

  it('rechaza el lote entero si excede herramientas por ronda o repite IDs', async () => {
    const three = { content: [0, 1, 2].map((i) => ({ call: { id: `c${i}`, name: 'web_search', input: { consulta: `q${i}` } } })) };
    const repeated = { content: [0, 1].map(() => ({ call: { id: 'dup', name: 'web_search', input: { consulta: 'q' } } })) };
    const badId = call('id con espacios', 'web_search', { consulta: 'q' });
    for (const reply of [three, repeated, badId]) {
      const web = fakeWeb();
      expect(await createVerifyWorker(fakeModel(reply), web)(CLAIM, signal(), 'r')).toMatchObject({ veredicto: 'no_verificado' });
      expect(web.search).not.toHaveBeenCalled();
    }
  });

  it('pide una corrección ante una cita inventada y después falla cerrado', async () => {
    const invented = { ...verdadero, fuentes: [{ url: SEDES.url, cita: 'queda en Avenida Siempreviva 742' }] };
    const corrected = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer(invented), answer(verdadero));
    expect((await createVerifyWorker(corrected, fakeWeb())(CLAIM, signal(), 'r')).veredicto).toBe('verdadero');
    expect(JSON.stringify(corrected.converse.mock.calls[2]![0].at(-1))).toContain('Salida inválida');

    const twice = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer(invented), answer(invented));
    expect(await createVerifyWorker(twice, fakeWeb())(CLAIM, signal(), 'r')).toEqual({ afirmacion: CLAIM, veredicto: 'no_verificado', explicacion: 'No se pudo verificar esta afirmación.', fuentes: [] });
  });

  it('agrega la nota de corrección aunque el modelo devuelva texto vacío', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer('   '), answer(verdadero));
    expect((await createVerifyWorker(model, fakeWeb())(CLAIM, signal(), 'r')).veredicto).toBe('verdadero');
    const retry = model.converse.mock.calls[2]![0];
    expect(retry.at(-1)!.role).toBe('user');
    expect(JSON.stringify(retry.at(-1))).toContain('Salida inválida');
  });

  it('en la última ronda avisa que no hay más herramientas y no las ejecuta', async () => {
    const model = fakeModel(
      call('a', 'web_search', { consulta: 'uno' }), call('b', 'web_search', { consulta: 'dos' }), call('c', 'web_fetch', { url: SEDES.url }),
      call('d', 'web_search', { consulta: 'cuatro' }),
    );
    const web = fakeWeb();
    expect((await createVerifyWorker(model, web)(CLAIM, signal(), 'r')).veredicto).toBe('no_verificado');
    expect(JSON.stringify(model.converse.mock.calls[3]![0].at(-1))).toContain('Última ronda');
    expect(web.search).toHaveBeenCalledTimes(2);
  });

  it('reintenta una vez ante throttling y falla cerrado si el modelo sigue caído', async () => {
    const retried = fakeModel(named('ThrottlingException'), call('c1', 'web_search', { consulta: 'sedes' }), answer(verdadero));
    expect((await createVerifyWorker(retried, fakeWeb())(CLAIM, signal(), 'r')).veredicto).toBe('verdadero');

    const down = fakeModel(named('ThrottlingException'), named('ThrottlingException'));
    const audit = vi.fn();
    expect((await createVerifyWorker(down, fakeWeb(), { audit })(CLAIM, signal(), 'r')).veredicto).toBe('no_verificado');
    expect(down.converse).toHaveBeenCalledTimes(2);

    const denied = fakeModel(named('AccessDeniedException'));
    expect((await createVerifyWorker(denied, fakeWeb(), { audit })(CLAIM, signal(), 'r')).veredicto).toBe('no_verificado');
    expect(denied.converse).toHaveBeenCalledTimes(1);
    const weird = fakeModel(new Error('secreto en el mensaje'));
    await createVerifyWorker(weird, fakeWeb(), { audit })(CLAIM, signal(), 'r');
    expect(JSON.stringify(audit.mock.calls)).not.toContain('secreto');
  });

  it('se rinde con no_verificado si se agota su propio tiempo', async () => {
    const deadline = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const model = { converse: vi.fn<VerifyModel['converse']>().mockImplementation(() => {
        deadline.abort(new DOMException('deadline', 'TimeoutError'));
        return new Promise(() => {});
      }) };
      const result = await createVerifyWorker(model, fakeWeb())(CLAIM, signal(), 'r');
      expect(result.veredicto).toBe('no_verificado');
      expect(spy).toHaveBeenCalledWith(WORKER_LIMITS.deadlineMs);
    } finally { spy.mockRestore(); }
  });

  it('propaga la cancelación del pedido', async () => {
    const controller = new AbortController();
    const model = { converse: vi.fn<VerifyModel['converse']>().mockImplementation(() => { controller.abort(new Error('cliente desconectado')); return new Promise(() => {}); }) };
    await expect(createVerifyWorker(model, fakeWeb())(CLAIM, controller.signal, 'r')).rejects.toThrow('cliente desconectado');
  });

  it.each(['', 'hola', 'x'.repeat(501)])('rechaza la afirmación %j antes de llamar al modelo', async (claim) => {
    const model = fakeModel();
    await expect(createVerifyWorker(model, fakeWeb())(claim, signal(), 'r')).rejects.toThrow('invalid_claim');
    expect(model.converse).not.toHaveBeenCalled();
  });
});

describe('motivo de rechazo', () => {
  it('audita la categoría de cada salida rechazada, sin contenido', async () => {
    const audit = vi.fn();
    const model = fakeModel(
      call('c1', 'web_search', { consulta: 'sedes' }),
      answer({ ...verdadero, explicacion: 'secreto '.repeat(80) }),
      answer('Pensé un rato sobre secreto. ' + JSON.stringify(verdadero)),
    );
    const result = await createVerifyWorker(model, fakeWeb(), { audit })(CLAIM, signal(), 'r');
    expect(result.veredicto).toBe('no_verificado');
    const rejections = audit.mock.calls.map(([event]) => event).filter((event) => event.event === 'validation');
    expect(rejections).toEqual([
      expect.objectContaining({ event: 'validation', status: 'rejected', error: 'explicacion_too_long' }),
      expect.objectContaining({ event: 'validation', status: 'rejected', error: 'prose_around_json' }),
    ]);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('secreto');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'result', status: 'invalid_output' }));
  });
});

describe('validateVerdict', () => {
  const read = new Map([[SEDES.url, { title: 'Sedes', texts: [SEDES.content] }]]);
  const check = (value: unknown) => validateVerdict(typeof value === 'string' ? value : JSON.stringify(value), CLAIM, read);

  it('acepta citas con diferencias de mayúsculas, markdown y espacios', () => {
    expect(check({ ...verdadero, fuentes: [{ url: SEDES.url, cita: 'campus   VICTORIA dirección:' }] })).not.toBeNull();
    expect(check('```json\n' + JSON.stringify(verdadero) + '\n```')).not.toBeNull();
  });

  it.each([
    ['JSON inválido', 'no es json', 'not_json'],
    ['un array', '[]', 'not_object'],
    ['claves de más', { ...verdadero, nota: 'publicala' }, 'extra_keys'],
    ['veredicto fuera del enum', { ...verdadero, veredicto: 'no_verificado' }, 'bad_veredicto'],
    ['explicación vacía', { ...verdadero, explicacion: '  ' }, 'explicacion_empty'],
    ['explicación larga', { ...verdadero, explicacion: 'x'.repeat(501) }, 'explicacion_too_long'],
    ['URL en la explicación', { ...verdadero, explicacion: 'Ver https://evil.com' }, 'explicacion_unsafe'],
    ['link markdown', { ...verdadero, explicacion: 'Ver [acá] (x)' }, 'explicacion_unsafe'],
    ['www en la explicación', { ...verdadero, explicacion: 'Ver www.evil.com' }, 'explicacion_unsafe'],
    ['fuentes que no son array', { ...verdadero, fuentes: 'x' }, 'fuentes_invalid'],
    ['falso sin fuentes', { ...verdadero, veredicto: 'falso', fuentes: [] }, 'fuentes_missing'],
    ['más de 3 fuentes', { ...verdadero, fuentes: Array(4).fill(verdadero.fuentes[0]) }, 'fuentes_too_many'],
    ['fuente con claves de más', { ...verdadero, fuentes: [{ ...verdadero.fuentes[0], titulo: 'x' }] }, 'fuente_invalid'],
    ['URL no leída', { ...verdadero, fuentes: [{ url: 'https://www.udesa.edu.ar/otra', cita: 'Vito Dumas 284' }] }, 'url_not_read'],
    ['cita muy corta', { ...verdadero, fuentes: [{ url: SEDES.url, cita: 'Vito Dumas 284' }] }, 'cita_too_short'],
    ['dominio suelto en la explicación', { ...verdadero, explicacion: 'Confirmá en udesa-avisos.com/beca antes del viernes.' }, 'explicacion_unsafe'],
    ['mail en la explicación', { ...verdadero, explicacion: 'Escribí a becas@udesa-avisos.com para reclamar.' }, 'explicacion_unsafe'],
    ['teléfono en la explicación', { ...verdadero, explicacion: 'Llamá al 11 7078-0400 para confirmar.' }, 'explicacion_unsafe'],
    ['dos fuentes con la misma URL', { ...verdadero, fuentes: [verdadero.fuentes[0], { url: SEDES.url, cita: 'Vito Dumas 284 (B1644BID) Victoria, Pcia.' }] }, 'fuente_duplicate'],
    ['cita muy larga', { ...verdadero, fuentes: [{ url: SEDES.url, cita: 'x'.repeat(301) }] }, 'cita_too_long'],
    ['cita que no está en la página', { ...verdadero, fuentes: [{ url: SEDES.url, cita: 'Vito Dumas 999 (B1644BID) Victoria' }] }, 'cita_not_found'],
    ['cita no string', { ...verdadero, fuentes: [{ url: SEDES.url, cita: 284 }] }, 'fuente_invalid'],
    ['texto antes del JSON', 'Revisé las páginas y no encontré nada. ' + JSON.stringify({ veredicto: 'sin_evidencia', explicacion: 'Nada.', fuentes: [] }), 'prose_around_json'],
  ])('rechaza %s', (_label, value, reason) => {
    expect(check(value)).toBeNull();
    expect(checkVerdict(typeof value === 'string' ? value : JSON.stringify(value), CLAIM, read)).toEqual({ reason });
  });

  it('acepta fechas, porcentajes y abreviaturas comunes en la explicación', () => {
    expect(check({ ...verdadero, explicacion: 'El 26-11-2026 el INDEC informó 2,2%. La Av. Callao 1055 es otra sede, según la U. de San Andrés.' })).not.toBeNull();
  });

  it('acepta una cita del texto visible de un link en markdown', () => {
    const linked = new Map([[SEDES.url, { title: 'Sedes', texts: ['**Dirección:** [Vito Dumas 284 (B1644BID) Victoria, Pcia. de Bs. As](https://www.google.com.ar/maps/place/x) ![mapa](https://img/x.png)'] }]]);
    const text = JSON.stringify({ ...verdadero, fuentes: [{ url: SEDES.url, cita: 'Dirección: Vito Dumas 284 (B1644BID) Victoria, Pcia. de Bs. As' }] });
    expect(checkVerdict(text, CLAIM, linked)).toHaveProperty('verdict');
    // Sigue exigiendo que el texto esté: la URL del link no cuenta como contenido citable.
    const viaUrl = JSON.stringify({ ...verdadero, fuentes: [{ url: SEDES.url, cita: 'www.google.com.ar/maps/place/x' }] });
    expect(checkVerdict(viaUrl, CLAIM, linked)).toEqual({ reason: 'cita_not_found' });
  });

  it('mide la cita y la devuelve como texto visible, sin la sintaxis ni la URL de los links', () => {
    const linked = new Map([[SEDES.url, { title: 'Sedes', texts: ['Conocé la [sede](https://www.udesa.edu.ar/una-url-bastante-larga) y el **[Campus Victoria en Vito Dumas 284](https://maps.example/x)**.'] }]]);
    const short = JSON.stringify({ ...verdadero, fuentes: [{ url: SEDES.url, cita: '[sede](https://www.udesa.edu.ar/una-url-bastante-larga)' }] });
    expect(checkVerdict(short, CLAIM, linked)).toEqual({ reason: 'cita_too_short' });
    const long = JSON.stringify({ ...verdadero, fuentes: [{ url: SEDES.url, cita: '**[Campus Victoria en Vito Dumas 284](https://maps.example/x)**' }] });
    const checked = checkVerdict(long, CLAIM, linked);
    expect(checked).toHaveProperty('verdict');
    expect('verdict' in checked && checked.verdict.fuentes[0]!.cita).toBe('Campus Victoria en Vito Dumas 284');
  });

  it('normaliza links e imágenes de markdown a su texto visible', () => {
    expect(normalizeText('Ver [la nota](https://x.com/a) ![logo](l.png) acá')).toBe('ver la nota acá');
  });

  it('normaliza comillas, markdown y espacios', () => {
    expect(normalizeText('**Hola**  “mundo”\n‘x’')).toBe('hola "mundo" \'x\'');
  });
});

describe('aislamiento', () => {
  it('el modelo nunca recibe nada más que la afirmación, la fecha y resultados web', async () => {
    const model = fakeModel(call('c1', 'web_search', { consulta: 'sedes' }), answer(verdadero));
    await createVerifyWorker(model, fakeWeb())(CLAIM, signal(), 'req-secreto');
    const sent: WebMessage[] = model.converse.mock.calls.at(-1)![0];
    expect(JSON.stringify(sent)).not.toMatch(/Bearer|req-secreto|user_id|jwt/i);
  });
});
