import type { NextRequest } from 'next/server';
import { authRoute } from '../../../../lib/auth-routes';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  return authRoute('login', request);
}
