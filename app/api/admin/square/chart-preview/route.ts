import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const id = request.nextUrl.searchParams.get('id');
    if (!id || !/^\d+$/.test(id)) return NextResponse.json({ error: 'A valid chart asset ID is required.' }, { status: 400 });
    const result = await query<{ image_data: Buffer | null }>(
      `SELECT a.image_data FROM public.square_media_assets a
       JOIN public.square_post_queue q ON q.chart_asset_id=a.id WHERE a.id=$1`,
      [id],
    );
    const image = result.rows[0]?.image_data;
    if (!image) return NextResponse.json({ error: 'Chart preview is unavailable.' }, { status: 404 });
    return new NextResponse(new Uint8Array(image), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Chart preview unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
