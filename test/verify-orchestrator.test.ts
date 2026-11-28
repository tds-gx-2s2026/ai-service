import { describe, expect, it, vi } from 'vitest';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { createVerifier, parseClaims, VERIFY_LIMITS } from '../src/verify/orchestrator.js';
import { createClaimExtractor, EXTRACTOR_PROMPT } from '../src/verify/bedrock.js';
import { createDailySearchBudget } from '../src/verify/budget.js';
import { createPostSource, type PostSource } from '../src/verify/post-source.js';
import { ServiceError } from '../src/explore/types.js';
import type { ClaimVerdict } from '../src/verify/types.js';
import type { VerifyWorker } from '../src/verify/worker.js';

const POST_ID = 'a'.repeat(24);
const AUTHOR = '11111111-1111-4111-8111-111111111111';
const POST = { id: POST_ID, content: 'Se suspendió el parcial de Análisis del jueves 26/11.', createdAt: '2026-11-25T12:00:00Z' };
const verdict = (afirmacion: string, veredicto: ClaimVerdict['veredicto'] = 'falso'): ClaimVerdict =>
  ({ afirmacion, veredicto, explicacion: 'Explicación.', fuentes: veredicto === 'falso' ? [{ url: 'https://www.udesa.edu.ar/x', titulo: 'X', cita: 'cita textual larga' }] : [] });
const claimsJson = (claims: string[]) => JSON.stringify({ afirmaciones: claims });
const signal = () => new AbortController().signal;
const named = (name: string) => Object.assign(new Error(name), { name });

function setup(overrides: { extract?: ReturnType<typeof vi.fn>; worker?: ReturnType<typeof vi.fn>; posts?: PostSource } = {}) {
  const extract = overrides.extract ?? vi.fn().mockResolvedValue(claimsJson(['El parcial de Análisis del 26/11/2026 fue suspendido']));
  const worker = overrides.worker ?? vi.fn<VerifyWorker>().mockImplementation(async (claim) => verdict(claim));
  const posts = overrides.posts ?? { read: vi.fn().mockResolvedValue(POST) };
  const audit = vi.fn();
  const progress = vi.fn();
  const verify = createVerifier({ extract, worker, posts, audit });
  return { extract, worker, posts, audit, progress, run: (pregunta: string, postId?: string, s = signal()) => verify(pregunta, postId, 'Bearer user', s, progress, 'req1') };
}

describe('orquestador de Verificar', () => {
  it('lee el post, extrae afirmaciones y lanza un worker por cada una', async () => {
    const extract = vi.fn().mockResolvedValue(claimsJson(['Afirmación uno del post', 'Afirmación dos del post']));
    const t = setup({ extract });
    const result = await t.run('¿Es verdad?', POST_ID);
    expect(result).toEqual({ tipo: 'verificar', resumen: null, posts: [POST], afirmaciones: [verdict('Afirmación uno del post'), verdict('Afirmación dos del post')] });
    expect(t.posts.read).toHaveBeenCalledWith(POST_ID, 'Bearer user', expect.any(AbortSignal));
    // Con post, el extractor ve sólo el post; los workers, sólo el texto de su afirmación.
    expect(JSON.parse(extract.mock.calls[0]![0])).toEqual({ post: POST.content });
    expect(t.worker.mock.calls.map((call) => call[0])).toEqual(['Afirmación uno del post', 'Afirmación dos del post']);
    expect(t.worker.mock.calls.map((call) => call[2])).toEqual(['req1:0', 'req1:1']);
    expect(t.progress.mock.calls.map((call) => call[0].fase)).toEqual(['buscando', 'pensando', 'verificando', 'finalizando']);
    expect(JSON.stringify(t.audit.mock.calls)).not.toMatch(/Afirmación|Análisis|Bearer/);
  });

  it('con post_id, una afirmación falsa de la pregunta no llega al extractor', async () => {
    const t = setup();
    await t.run('¿Es verdad que el rector renunció ayer y que UdeSA cierra en 2027?', POST_ID);
    expect(JSON.parse(t.extract.mock.calls[0]![0])).toEqual({ post: POST.content });
    expect(t.extract.mock.calls[0]![0]).not.toContain('rector');
    expect(t.extract.mock.calls[0]![0]).not.toContain('2027');
  });

  it('verifica texto del usuario sin post', async () => {
    const t = setup();
    const result = await t.run('Se suspendió el parcial de Análisis');
    expect(t.posts.read).not.toHaveBeenCalled();
    expect(result.posts).toEqual([]);
    expect(JSON.parse(t.extract.mock.calls[0]![0])).toEqual({ pregunta: 'Se suspendió el parcial de Análisis' });
  });

  it('no verifica posts de cuentas protegidas ni lanza workers', async () => {
    const t = setup({ posts: { read: vi.fn().mockRejectedValue(new ServiceError(403, 'protected_post')) } });
    const result = await t.run('¿Es verdad?', POST_ID);
    expect(result).toMatchObject({ tipo: 'verificar', posts: [], afirmaciones: [], aviso: expect.stringContaining('protegida') });
    expect(t.extract).not.toHaveBeenCalled();
    expect(t.worker).not.toHaveBeenCalled();
  });

  it('avisa si el post no existe y propaga 401 o post-service caído', async () => {
    const missing = setup({ posts: { read: vi.fn().mockRejectedValue(new ServiceError(404, 'post_not_found')) } });
    expect((await missing.run('x?', POST_ID)).aviso).toContain('No se encontró');
    const revoked = setup({ posts: { read: vi.fn().mockRejectedValue(new ServiceError(401, 'invalid_token')) } });
    await expect(revoked.run('x?', POST_ID)).rejects.toMatchObject({ status: 401 });
    const down = setup({ posts: { read: vi.fn().mockRejectedValue(new ServiceError(503, 'post_unavailable')) } });
    await expect(down.run('x?', POST_ID)).rejects.toMatchObject({ status: 503 });
  });

  it('avisa cuando no hay afirmaciones verificables', async () => {
    const t = setup({ extract: vi.fn().mockResolvedValue(claimsJson([])) });
    expect(await t.run('qué lindo día')).toMatchObject({ afirmaciones: [], aviso: expect.stringContaining('No encontré') });
    expect(t.worker).not.toHaveBeenCalled();
  });

  it('reintenta una vez el extractor ante throttling o salida inválida', async () => {
    const throttled = setup({ extract: vi.fn().mockRejectedValueOnce(named('ThrottlingException')).mockResolvedValue(claimsJson(['Una afirmación válida'])) });
    expect((await throttled.run('x?')).afirmaciones).toHaveLength(1);
    const invalid = setup({ extract: vi.fn().mockResolvedValueOnce('no json').mockResolvedValue(claimsJson(['Una afirmación válida'])) });
    expect((await invalid.run('x?')).afirmaciones).toHaveLength(1);
    const broken = setup({ extract: vi.fn().mockResolvedValue('no json') });
    expect(await broken.run('x?')).toMatchObject({ afirmaciones: [], aviso: expect.stringContaining('No se pudo analizar') });
    expect(broken.extract).toHaveBeenCalledTimes(2);
    const denied = setup({ extract: vi.fn().mockRejectedValue(named('AccessDeniedException')) });
    expect((await denied.run('x?')).aviso).toContain('No se pudo analizar');
    expect(denied.extract).toHaveBeenCalledTimes(1);
  });

  it('un worker que falla queda no_verificado y el resto sigue', async () => {
    const worker = vi.fn<VerifyWorker>().mockRejectedValueOnce(new Error('boom')).mockImplementation(async (claim) => verdict(claim, 'verdadero'));
    const t = setup({ worker, extract: vi.fn().mockResolvedValue(claimsJson(['Primera afirmación', 'Segunda afirmación'])) });
    const result = await t.run('x?');
    expect(result.afirmaciones.map((claim) => claim.veredicto)).toEqual(['no_verificado', 'verdadero']);
    expect(result.aviso).toContain('Algunas afirmaciones');
  });

  it('sin aviso cuando todas se verificaron', async () => {
    const t = setup({ worker: vi.fn<VerifyWorker>().mockImplementation(async (claim) => verdict(claim, 'verdadero')) });
    expect((await t.run('x?')).aviso).toBeUndefined();
  });

  it('con el tope global agotado no gasta en el modelo ni lanza workers', async () => {
    const extract = vi.fn();
    const worker = vi.fn<VerifyWorker>();
    const verify = createVerifier({ extract, worker, posts: { read: vi.fn().mockResolvedValue(POST) }, canSearch: () => false });
    const result = await verify('¿Es verdad?', POST_ID, 'Bearer user', signal(), vi.fn(), 'req1');
    expect(result).toMatchObject({ posts: [POST], afirmaciones: [], aviso: expect.stringContaining('límite diario') });
    expect(extract).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });

  it('avisa si no se pudo verificar ninguna', async () => {
    const t = setup({ worker: vi.fn<VerifyWorker>().mockImplementation(async (claim) => verdict(claim, 'no_verificado')) });
    expect((await t.run('x?')).aviso).toContain('No se pudo verificar ninguna');
  });

  it('propaga la cancelación del pedido', async () => {
    const controller = new AbortController();
    const worker = vi.fn<VerifyWorker>().mockImplementation(async () => { controller.abort(new Error('cliente se fue')); throw new Error('aborted'); });
    await expect(setup({ worker }).run('x?', undefined, controller.signal)).rejects.toThrow('cliente se fue');
    const extracting = new AbortController();
    const extract = vi.fn().mockImplementation(async () => { extracting.abort(new Error('cancelado')); throw named('ThrottlingException'); });
    await expect(setup({ extract }).run('x?', undefined, extracting.signal)).rejects.toThrow('cancelado');
    const reading = new AbortController();
    const posts = { read: vi.fn().mockImplementation(async () => { reading.abort(new Error('cortado')); throw new ServiceError(503, 'post_unavailable'); }) };
    await expect(setup({ posts }).run('x?', POST_ID, reading.signal)).rejects.toThrow('cortado');
  });

  it('acota todo el trabajo con su propio deadline', async () => {
    const deadline = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const worker = vi.fn<VerifyWorker>().mockImplementation(async () => { deadline.abort(new DOMException('deadline', 'TimeoutError')); throw new Error('aborted'); });
      const result = await setup({ worker }).run('x?');
      expect(result.afirmaciones[0]!.veredicto).toBe('no_verificado');
      expect(spy).toHaveBeenCalledWith(VERIFY_LIMITS.deadlineMs);
    } finally { spy.mockRestore(); }
  });
});

describe('parseClaims', () => {
  it('acepta hasta 3, normaliza espacios y saca duplicados', () => {
    expect(parseClaims('```json\n{"afirmaciones":["  Uno  dos tres ","uno dos tres","Otra afirmación"]}\n```')).toEqual(['Uno dos tres', 'Otra afirmación']);
    expect(parseClaims('{"afirmaciones":[]}')).toEqual([]);
  });
  it('descarta elementos inválidos y se queda con las primeras 3 en vez de fallar', () => {
    expect(parseClaims('{"afirmaciones":["a1 b2","c3 d4","e5 f6","g7 h8"]}')).toEqual(['a1 b2', 'c3 d4', 'e5 f6']);
    expect(parseClaims(JSON.stringify({ afirmaciones: [1, 'ab', 'x'.repeat(501), 'Una válida'] }))).toEqual(['Una válida']);
  });
  it.each(['no json', '[]', '{"afirmaciones":"x"}', '{"afirmaciones":[],"extra":1}'])('rechaza %s', (text) => expect(parseClaims(text)).toBeNull());
});

describe('extractor de afirmaciones', () => {
  it('hace una sola llamada sin herramientas y devuelve el texto', async () => {
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    const send = vi.spyOn(client, 'send').mockResolvedValue({ output: { message: { content: [{ text: '{"afirmaciones":' }, { text: '[]}' }] } }, usage: { inputTokens: 1, outputTokens: 2 } });
    const metrics = vi.fn();
    const extract = createClaimExtractor('us-east-2', 'profile-arn', client, metrics);
    expect(await extract('{"pregunta":"secreta"}', signal())).toBe('{"afirmaciones":[]}');
    const input = send.mock.calls[0]![0].input as Record<string, unknown>;
    expect(input).toMatchObject({ modelId: 'profile-arn', system: [{ text: EXTRACTOR_PROMPT }], inferenceConfig: { maxTokens: 600 } });
    expect(input).not.toHaveProperty('toolConfig');
    expect(metrics.mock.calls[0]![0]).toMatchObject({ promptVersion: 'verificar-extractor-v2' });
    expect(JSON.stringify(metrics.mock.calls)).not.toContain('secreta');
    send.mockResolvedValueOnce({});
    expect(await extract('x', signal())).toBe('');
    client.destroy();
  });
  it('distingue timeout por llamada de un error del servicio', async () => {
    const perCall = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(perCall.signal);
    const client = new BedrockRuntimeClient({ region: 'us-east-2', maxAttempts: 1 });
    try {
      const send = vi.spyOn(client, 'send').mockImplementation(async () => { perCall.abort(); throw new Error('aborted'); });
      await expect(createClaimExtractor('us-east-2', 'p', client)('x', signal())).rejects.toMatchObject({ name: 'TimeoutError' });
      spy.mockReturnValue(new AbortController().signal);
      send.mockRejectedValue(new Error('service failed'));
      await expect(createClaimExtractor('us-east-2', 'p', client)('x', signal())).rejects.toThrow('service failed');
    } finally { spy.mockRestore(); client.destroy(); }
  });
});

describe('tope diario de búsquedas', () => {
  it('cuenta por día argentino y se resetea al cambiar de día', async () => {
    let now = new Date('2026-11-27T02:59:00Z'); // 26/11 23:59 en Argentina
    const budget = createDailySearchBudget(2, () => now);
    expect(budget.available()).toBe(true);
    expect([await budget.take(), await budget.take(), await budget.take()]).toEqual([true, true, false]);
    expect(budget.available()).toBe(false);
    now = new Date('2026-11-27T03:01:00Z'); // 27/11 00:01
    expect(budget.available()).toBe(true);
    expect(await budget.take()).toBe(true);
  });
  it('rechaza límites inválidos y permite 0 para apagar la búsqueda', async () => {
    expect(() => createDailySearchBudget(-1)).toThrow();
    expect(() => createDailySearchBudget(1.5)).toThrow();
    expect(await createDailySearchBudget(0).take()).toBe(false);
    expect(createDailySearchBudget(0).available()).toBe(false);
  });
});

describe('lectura del post a verificar', () => {
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const viewed = { id: POST_ID, content: POST.content, createdAt: POST.createdAt, author: { id: AUTHOR }, likesCount: 3 };
  const profile = (isPrivate: boolean) => ({ profile: { id: AUTHOR, isPrivate }, canViewPosts: true, items: [] });

  it('devuelve sólo id, contenido y fecha de un post de cuenta pública', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(json(viewed)).mockResolvedValueOnce(json(profile(false)));
    expect(await createPostSource('http://post', fetcher).read(POST_ID, 'Bearer user', signal())).toEqual(POST);
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([`http://post/posts/${POST_ID}`, `http://post/profiles/${AUTHOR}`]);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'GET', redirect: 'error', headers: { authorization: 'Bearer user' } });
  });

  it.each([
    ['cuenta protegida', [json(viewed), json(profile(true))]],
    ['autor dado de baja', [json({ ...viewed, author: { displayName: 'Cuenta eliminada' } })]],
  ])('rechaza %s como protected_post', async (_label, responses) => {
    const fetcher = vi.fn();
    for (const response of responses) fetcher.mockResolvedValueOnce(response);
    await expect(createPostSource('http://post', fetcher).read(POST_ID, 'Bearer user', signal())).rejects.toMatchObject({ code: 'protected_post' });
  });

  it.each([
    [404, 'post_not_found', 404], [403, 'post_not_found', 404], [401, 'invalid_token', 401], [500, 'post_unavailable', 503],
  ])('mapea HTTP %i a %s', async (status, code, expected) => {
    await expect(createPostSource('http://post', vi.fn().mockResolvedValue(json({}, status))).read(POST_ID, 'Bearer user', signal()))
      .rejects.toMatchObject({ code, status: expected });
  });

  it('rechaza ids inválidos, posts borrados, respuestas malformadas y red caída', async () => {
    const read = (fetcher: ReturnType<typeof vi.fn>, id = POST_ID) => createPostSource('http://post', fetcher).read(id, 'Bearer user', signal());
    await expect(read(vi.fn(), '../evil')).rejects.toMatchObject({ code: 'invalid_post_id' });
    await expect(read(vi.fn().mockResolvedValue(json({ ...viewed, deleted: true })))).rejects.toMatchObject({ code: 'post_not_found' });
    await expect(read(vi.fn().mockResolvedValue(json({ ...viewed, id: 'b'.repeat(24) })))).rejects.toMatchObject({ code: 'invalid_post' });
    await expect(read(vi.fn().mockResolvedValueOnce(json(viewed)).mockResolvedValueOnce(json({ profile: {} })))).rejects.toMatchObject({ code: 'invalid_profile' });
    await expect(read(vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))).rejects.toMatchObject({ code: 'post_unavailable' });
    const controller = new AbortController();
    const aborting = vi.fn().mockImplementation(async () => { controller.abort(new Error('cancelado')); throw new Error('x'); });
    await expect(createPostSource('http://post', aborting).read(POST_ID, 'Bearer user', controller.signal)).rejects.toThrow('cancelado');
  });
});
