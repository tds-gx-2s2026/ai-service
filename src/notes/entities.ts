// Post guarda el texto de usuario escapado como HTML. Se revierten sólo las entidades que emiten
// los backends (más las variantes hexadecimales de la comilla simple y la barra). Mismo conjunto
// y orden que `src/shared/api/html-entities.ts` de mobile.
const ENTITIES: [RegExp, string][] = [
  [/&lt;/g, '<'],
  [/&gt;/g, '>'],
  [/&quot;/g, '"'],
  [/&#39;/g, "'"],
  [/&#x27;/gi, "'"],
  [/&#x2F;/gi, '/'],
  // `&amp;` va al final: si fuera primero, `&amp;lt;` se decodificaría dos veces.
  [/&amp;/g, '&'],
];

export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return ENTITIES.reduce((decoded, [entity, char]) => decoded.replace(entity, char), text);
}
