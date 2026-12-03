import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const origins: Record<string, string> = {
  OPENAI: 'https://api.openai.com',
  GEMINI: 'https://generativelanguage.googleapis.com',
  DEEPSEEK: 'https://api.deepseek.com',
  GROQ: 'https://api.groq.com',
  OPENROUTER: 'https://openrouter.ai',
  NARAROUTER: 'https://router.bynara.id',
  XAI: 'https://api.x.ai',
  ANTHROPIC: 'https://api.anthropic.com',
};

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIP(host) === 4) return host.startsWith('127.');
  return host === '::1';
}

function isPublicAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family === 4) {
    const octets = host.split('.').map(Number);
    const [a, b, c] = octets;
    if (a === undefined || b === undefined || c === undefined) return false;
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 2) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (family === 6) {
    return !(
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/.test(host) ||
      host.startsWith('ff') ||
      !/^[23]/.test(host) ||
      host.startsWith('2001:db8:') ||
      host.startsWith('2001:0:') ||
      host.startsWith('2002:') ||
      host.startsWith('::ffff:')
    );
  }
  return false;
}

export function isAllowedProviderEndpoint(
  type: string,
  raw: string,
  allowedOrigins = '',
): boolean {
  try {
    const url = new URL(raw);

    if (url.username || url.password || url.search || url.hash) return false;

    if (Object.hasOwn(origins, type)) {
      return url.protocol === 'https:' && url.origin === origins[type];
    }

    if (type === 'OLLAMA') {
      return url.protocol === 'http:' &&
        url.port === '11434' &&
        isLoopbackHost(url.hostname);
    }

    if (type !== 'CUSTOM' || url.protocol !== 'https:' ||
        isLoopbackHost(url.hostname)) return false;

    return allowedOrigins.split(',')
      .map(value => value.trim())
      .includes(url.origin);
  } catch {
    return false;
  }
}

export async function resolveCustomEndpointAddresses(
  raw: string,
  resolve: (hostname: string) => Promise<Array<{ address: string }>> = hostname =>
    lookup(hostname, { all: true, verbatim: true }),
): Promise<Array<{ address: string; family: number }>> {
  const url = new URL(raw);
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostname || isIP(hostname) !== 0 ||
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')) {
    throw new Error('Custom provider hostname is not public.');
  }

  const addresses = await resolve(hostname);
  if (addresses.length === 0 ||
      addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error('Custom provider hostname did not resolve exclusively to public addresses.');
  }
  return addresses.map(({ address }) => ({
    address,
    family: isIP(address),
  }));
}

export async function assertCustomEndpointPublic(
  raw: string,
  resolve?: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<void> {
  await resolveCustomEndpointAddresses(raw, resolve);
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