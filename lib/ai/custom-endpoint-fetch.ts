import { request as httpsRequest } from 'node:https';
import { resolveCustomEndpointAddresses } from './provider-security';

const MAX_RESPONSE_BYTES = 131072;

export async function fetchPinnedCustomEndpoint(
  rawUrl: string,
  init: RequestInit,
): Promise<Response> {
  const url = new URL(rawUrl);
  const addresses = await resolveCustomEndpointAddresses(url.origin);
  const requestHeaders = new Headers(init.headers);
  const headers: Record<string, string> = {};
  requestHeaders.forEach((value, key) => {
    headers[key] = value;
  });

  return new Promise<Response>((resolve, reject) => {
    let responseSettled = false;
    const request = httpsRequest({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: init.method ?? 'GET',
      headers,
      signal: init.signal ?? undefined,
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'object' && options.all) {
          callback(null, addresses);
        } else {
          const address = addresses[0];
          if (!address) {
            callback(
              new Error('Custom provider has no validated address.'),
              '',
              4,
            );
            return;
          }
          callback(null, address.address, address.family);
        }
      },
    }, response => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      response.on('data', chunk => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          response.destroy(new Error('Custom provider response exceeds the size limit.'));
          return;
        }
        chunks.push(bytes);
      });
      response.on('error', error => {
        if (responseSettled) return;
        responseSettled = true;
        reject(error);
      });
      response.on('end', () => {
        if (responseSettled) return;
        responseSettled = true;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) {
            for (const entry of value) responseHeaders.append(name, entry);
          } else if (value !== undefined) {
            responseHeaders.set(name, value);
          }
        }
        const status = response.statusCode ?? 502;
        const body = status === 204 || status === 304
          ? null
          : Buffer.concat(chunks);
        resolve(new Response(body, {
          status,
          statusText: response.statusMessage,
          headers: responseHeaders,
        }));
      });
    });

    request.on('error', error => {
      if (responseSettled) return;
      responseSettled = true;
      reject(error);
    });

    if (typeof init.body === 'string') {
      request.write(init.body);
    } else if (init.body !== null && init.body !== undefined) {
      request.destroy(new Error('Unsupported custom provider request body.'));
      return;
    }

    request.end();
  });
}
