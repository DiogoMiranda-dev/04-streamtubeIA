// Aceita somente UM intervalo no formato "bytes=<ini>-<fim>", "bytes=<ini>-" ou "bytes=-<sufixo>".
// Qualquer outra coisa (vazio, multi-range, unidade diferente) retorna undefined e o
// servidor responde o arquivo inteiro (200), comportamento permitido pela RFC 9110.
const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/;

export function sanitizeRangeHeader(
  header: string | undefined,
): string | undefined {
  if (!header) return undefined;
  const match = SINGLE_RANGE.exec(header.trim());
  if (!match) return undefined;
  const [, start, end] = match;
  // "bytes=-" não é um range válido
  if (start === '' && end === '') return undefined;
  return header.trim();
}
