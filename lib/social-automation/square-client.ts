import {
  SQUARE_API_BASE_V1,
  SQUARE_API_BASE_V2,
  SQUARE_IMAGE_MAX_BYTES,
  SQUARE_TEXT_MAX_CHARS,
} from './config';

export interface SquarePublishResult {
  postId: string | null;
  publicUrl: string | null;
  unknownSubmissionOutcome: boolean;
}

export class SquareApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Square API request failed (${code}, HTTP ${status}).`);
  }
}

function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(3600, seconds) : null;
  }
  const timestampMs = Date.parse(trimmed);
  if (Number.isFinite(timestampMs)) {
    const deltaSeconds = Math.ceil((timestampMs - Date.now()) / 1000);
    return deltaSeconds > 0 ? Math.min(3600, deltaSeconds) : null;
  }
  return null;
}

export function validateSquareText(text: string): void {
  if (!text.trim()) throw new Error('Square post text is empty.');
  if (text.length > SQUARE_TEXT_MAX_CHARS) throw new Error('Square post text exceeds the configured text limit.');
}

async function squareApi(
  endpoint: string,
  key: string,
  body: unknown,
  baseUrl = SQUARE_API_BASE_V2,
  timeoutMs = 15_000,
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'X-Square-OpenAPI-Key': key,
        'Content-Type': 'application/json',
        clienttype: 'binanceSkill',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (endpoint === '/content/add' && response.status === 504) {
      return { id: null, shareLink: null, publishStatus: 'success_without_post_id' };
    }
    const retryAfterSeconds = response.status === 429
      ? parseRetryAfterSeconds(response.headers.get('retry-after'))
      : null;
    const raw = await response.text();
    let json: { code?: string; message?: string; data?: unknown };
    try { json = JSON.parse(raw); } catch {
      throw new SquareApiError('NON_JSON', response.status, retryAfterSeconds);
    }
    if (json.code !== '000000') {
      const safeCode = typeof json.code === 'string' && /^\d{6}$/.test(json.code) ? json.code : 'API_ERROR';
      throw new SquareApiError(safeCode, response.status, retryAfterSeconds);
    }
    return json.data;
  } catch (error) {
    if (error instanceof SquareApiError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new SquareApiError('NETWORK_TIMEOUT', 504);
    }
    throw new SquareApiError('NETWORK_ERROR', 0);
  } finally {
    clearTimeout(timeout);
  }
}

export async function uploadSquareImage(
  key: string,
  imageName: string,
  png: Buffer,
): Promise<{ uploadedUrl: string }> {
  if (png.length > SQUARE_IMAGE_MAX_BYTES) throw new Error('Generated chart exceeds 10 MB.');
  const presigned = await squareApi('/image/presignedUrl', key, { imageName });
  const presignedRecord = presigned as { presignedUrl?: string; fileTicket?: string };
  if (!presignedRecord.presignedUrl || !presignedRecord.fileTicket) throw new Error('Binance did not return a valid image upload ticket.');
  const upload = await fetch(presignedRecord.presignedUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/png' },
    body: new Uint8Array(png),
  });
  if (!upload.ok) throw new SquareApiError('MEDIA_UPLOAD_FAILED', upload.status);
  for (let attempt = 0; attempt < 10; attempt++) {
    const status = await squareApi('/image/imageStatus', key, { fileTicket: presignedRecord.fileTicket }) as {
      status?: number;
      imageUrl?: string;
      failedReason?: string;
    };
    if (status.status === 1 && status.imageUrl) return { uploadedUrl: status.imageUrl };
    if (status.status === 2) throw new Error('Binance image processing failed; the remote reason was not recorded.');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error('Binance image processing timed out.');
}

export async function publishSquarePost(
  key: string,
  text: string,
  imageUrl?: string,
): Promise<SquarePublishResult> {
  validateSquareText(text);
  const body: Record<string, unknown> = { contentType: 1, bodyTextOnly: text };
  if (imageUrl) body.imageList = [imageUrl];
  const result = await squareApi('/content/add', key, body, SQUARE_API_BASE_V1) as {
    publishStatus?: string;
    id?: string | number;
    shareLink?: string;
  };
  if (result.publishStatus === 'success_without_post_id') {
    return { postId: null, publicUrl: null, unknownSubmissionOutcome: true };
  }
  const postId = result.id ? String(result.id) : null;
  const publicUrl = result.shareLink
    ? String(result.shareLink)
    : postId
      ? `https://www.binance.com/square/post/${postId}`
      : null;
  return {
    postId,
    publicUrl,
    unknownSubmissionOutcome: false,
  };
}
