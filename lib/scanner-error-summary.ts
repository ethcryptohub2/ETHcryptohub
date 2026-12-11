export function summarizeScannerError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s@]+@/gi, '$1://[REDACTED]@')
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/\b(api[_-]?key|password|secret|token)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[REDACTED]')
    .slice(0, 200);
}
