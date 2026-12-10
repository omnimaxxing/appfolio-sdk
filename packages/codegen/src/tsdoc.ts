/** Turns AppFolio description HTML/markdown into clean TSDoc text. */

const FILTER_EXAMPLE = /Example:\s*`filters\[(\w+)\]=([^`]*)`\s*(<br\s*\/?>)?\s*/i;
const PROSE_DEFAULT = /^\s*Default:\s*`([^`]*)`\s*(<br\s*\/?>)?\s*/i;

export function cleanDescription(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(PROSE_DEFAULT, '')
    .replace(FILTER_EXAMPLE, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|span|b|i|strong|em|code)>/gi, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** `Example: \`filters[Id]=a,b\` <br> …` → 'a,b'. */
export function filterExample(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  return FILTER_EXAMPLE.exec(text)?.[2];
}

/** `Default: \`Cash\` <br> …` → 'Cash'. */
export function proseDefault(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  return PROSE_DEFAULT.exec(text)?.[1];
}

export function isDeprecatedText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  return /^\s*\**\s*deprecated\b/i.test(text) || /\b(is|are|has been|have been|now) deprecated\b/i.test(text);
}

/** Renders lines as a JSDoc block at the given indent. Returns '' for no lines. */
export function docBlock(lines: string[], indent = ''): string {
  const body = lines
    .join('\n')
    .replace(/\*\//g, '*\\/')
    .trim()
    .split('\n')
    .map((line) => line.trimEnd());
  if (body.length === 0 || (body.length === 1 && body[0] === '')) return '';
  if (body.length === 1) return `${indent}/** ${body[0]} */\n`;
  return `${indent}/**\n${body.map((line) => (line ? `${indent} * ${line}` : `${indent} *`)).join('\n')}\n${indent} */\n`;
}
