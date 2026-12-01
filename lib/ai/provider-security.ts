const origins: Record<string, string> = {
  OPENAI: 'https://api.openai.com',
  GEMINI: 'https://generativelanguage.googleapis.com',
  DEEPSEEK: 'https://api.deepseek.com',
  GROQ: 'https://api.groq.com',
  OPENROUTER: 'https://openrouter.ai',
};

export function isAllowedProviderEndpoint(
  type: string,
  raw: string,
  allowedOrigins = '',
): boolean {
  try {
    const url = new URL(raw);

    if (url.protocol !== 'https:' ||
        url.username || url.password ||
        url.search || url.hash) return false;

    if (Object.hasOwn(origins, type)) {
      return url.origin === origins[type];
    }

    if (type !== 'CUSTOM' && type !== 'OLLAMA') return false;

    return allowedOrigins.split(',')
      .map(value => value.trim())
      .includes(url.origin);
  } catch {
    return false;
  }
}

export function requiresNewProviderKey(
  previousType: string,
  previousUrl: string,
  nextType: string,
  nextUrl: string,
): boolean {
  try {
    return previousType !== nextType ||
      new URL(previousUrl).origin !== new URL(nextUrl).origin;
  } catch {
    return true;
  }
}