import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities } from '../src/notes/entities.js';
import { checkNoteText } from '../src/notes/text.js';

const ok = (t: string) => checkNoteText(JSON.stringify({ texto: t }));

describe('checkNoteText', () => {
  it('accepts plain Spanish text and normalizes whitespace', () => {
    expect(ok('  El campus queda en Vito Dumas 284,\n no en Libertador 1200.  ')).toEqual({ texto: 'El campus queda en Vito Dumas 284, no en Libertador 1200.' });
    expect(checkNoteText('```json\n{"texto":"La inflación de octubre fue 2,3 %, no 5 %."}\n```')).toEqual({ texto: 'La inflación de octubre fue 2,3 %, no 5 %.' });
  });
  it('enforces 20–280 characters after normalization', () => {
    expect(ok('a'.repeat(19))).toEqual({ reason: 'too_short' });
    expect(ok('a'.repeat(20))).toEqual({ texto: 'a'.repeat(20) });
    expect(ok('a'.repeat(280))).toEqual({ texto: 'a'.repeat(280) });
    expect(ok('a'.repeat(281))).toEqual({ reason: 'too_long' });
  });
  it.each([
    ['Más info en https://udesa.edu.ar/x sobre el campus', 'url'],
    ['Más info en www.udesa.edu.ar sobre el campus actual', 'url'],
    ['Leé [la fuente](udesa) sobre el campus y la sede', 'url'],
    ['Escribí a prensa@udesa.edu.ar para confirmar el dato', 'email'],
    ['Según @udesa el campus queda en Vito Dumas 284', 'mention'],
    ['El campus queda en Vito Dumas 284 #fakenews hoy', 'hashtag'],
    ['Según chequeado.com el dato del campus es falso', 'domain'],
    ['Llamá al 011 4725 7000 para confirmar el dato', 'phone'],
    ['El campus de San Andr&eacute;s queda en Victoria', 'entity'],
    ['Tom &amp; Jerry no estudian en el campus Victoria', 'entity'],
    ['El dato &#x27;oficial&#x27; dice otra cosa distinta', 'entity'],
  ])('rejects %j as %s', (text, reason) => expect(ok(text)).toEqual({ reason }));
  it('accepts dotted uppercase abbreviations but still rejects domains', () => {
    expect(ok('La inflación de EE.UU. fue del 3% en octubre pasado')).toEqual({ texto: 'La inflación de EE.UU. fue del 3% en octubre pasado' });
    expect(ok('La empresa Acme S.A. negó el dato del campus Victoria')).toEqual({ texto: 'La empresa Acme S.A. negó el dato del campus Victoria' });
    expect(ok('Según la U.N.L.P. el dato del campus no es correcto')).toEqual({ texto: 'Según la U.N.L.P. el dato del campus no es correcto' });
    for (const bad of ['Según A.B.com el dato del campus es falso', 'Según X.Y.Z.org el dato del campus es falso', 'mira A.B.COM hoy el dato del campus', 'Según S.A.com el dato del campus es falso']) expect(ok(bad)).toEqual({ reason: 'domain' });
    expect(ok('Acme S.A. dijo que el dato del campus es falso')).toEqual({ texto: 'Acme S.A. dijo que el dato del campus es falso' });
    expect(ok('Según chequeado.com el dato del campus es falso')).toEqual({ reason: 'domain' });
    expect(ok('Según udesa.edu.ar el dato del campus es falso hoy')).toEqual({ reason: 'domain' });
  });
  it('ignores invisible characters when validating', () => {
    expect(ok('\u200B'.repeat(20))).toEqual({ reason: 'too_short' });
    expect(ok('a'.repeat(15) + '\u200B\u200C\u200D\u2060\u200B\u200B\u200B\u200B\u200B\u200B')).toEqual({ reason: 'too_short' });
    expect(ok('Según chequeado\u200B.com el dato del campus es falso')).toEqual({ reason: 'domain' });
    expect(ok('El campus \u202Equeda en Vito Dumas 284')).toEqual({ texto: 'El campus queda en Vito Dumas 284' });
    expect(ok('El campus\tqueda\u0007 en Vito Dumas 284')).toEqual({ texto: 'El campus queda en Vito Dumas 284' });
  });
  it('rejects non-JSON, non-object and extra keys', () => {
    expect(checkNoteText('El campus queda en Vito Dumas 284.')).toEqual({ reason: 'not_json' });
    expect(checkNoteText('["texto"]')).toEqual({ reason: 'not_object' });
    expect(checkNoteText('{"texto":"El campus queda en Vito Dumas 284.","fuentes":[]}')).toEqual({ reason: 'extra_keys' });
    expect(checkNoteText('{"texto":5}')).toEqual({ reason: 'not_object' });
  });
});

describe('decodeHtmlEntities', () => {
  it('reverts only the backend entities, &amp; last', () => {
    expect(decodeHtmlEntities('Tom &amp; Jerry &lt;3 &quot;x&quot; &#39;y&#x27; a&#x2F;b')).toBe('Tom & Jerry <3 "x" \'y\' a/b');
    expect(decodeHtmlEntities('&amp;lt;')).toBe('&lt;');
    expect(decodeHtmlEntities('sin entidades')).toBe('sin entidades');
  });
});
