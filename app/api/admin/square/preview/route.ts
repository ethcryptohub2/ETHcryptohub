import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import { fetchSignalCandles } from '../../../../../lib/social-automation/chart-data';
import { generateSignalChart } from '../../../../../lib/social-automation/charts/chart-generator';
import { renderSquareTemplate } from '../../../../../lib/social-automation/templates';
import type { SquareEventType, SquareSignalPayload } from '../../../../../lib/social-automation/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type PreviewData = {
  status: string;
  content: string | null;
  custom_content_edited: boolean;
  scheduled_for: string | null;
  event_type: SquareEventType;
  payload: SquareSignalPayload;
  custom_hashtags: string[];
  custom_hashtags_enabled: boolean;
  watermark_text: string;
  automatic_cashtags: boolean;
  chart_attachment_enabled: boolean;
  arrows_enabled: boolean;
  chart_timeframe: string;
  candle_count: number;
  image_width: number;
  image_height: number;
  chart_theme: 'dark' | 'light';
  templates: Record<string, unknown>;
};

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const queueId = request.nextUrl.searchParams.get('id') ?? '';
    if (!/^\d{1,18}$/.test(queueId)) {
      return NextResponse.json({ error: 'A valid queued post ID is required.' }, { status: 400 });
    }
    const result = await query<PreviewData>(
      `SELECT q.status,q.content,COALESCE(q.custom_content_edited,FALSE) AS custom_content_edited,q.scheduled_for,
              e.event_type,e.payload,s.custom_hashtags,s.custom_hashtags_enabled,s.watermark_text,s.automatic_cashtags,
              s.chart_attachment_enabled,s.arrows_enabled,s.chart_timeframe,s.candle_count,
              s.image_width,s.image_height,s.chart_theme,s.templates
         FROM public.square_post_queue q
         JOIN public.square_signal_events e ON e.id=q.signal_event_id
         CROSS JOIN public.square_settings s
        WHERE q.id=$1 AND s.id=1`,
      [queueId],
    );
    const item = result.rows[0];
    if (!item) return NextResponse.json({ error: 'Queued post was not found.' }, { status: 404 });

    const rendered = renderSquareTemplate(
      item.payload,
      item.event_type,
      item.custom_hashtags_enabled ? item.custom_hashtags ?? [] : [],
      item.automatic_cashtags,
      item.templates ?? {},
    );
    const content = item.custom_content_edited && item.content?.trim()
      ? item.content.trim()
      : rendered;
    let chartDataUrl: string | null = null;
    let chartError: string | null = null;
    if (item.chart_attachment_enabled) {
      try {
        const eventAt = Date.parse(item.payload.eventTimestamp ?? item.payload.generatedAt);
        if (!Number.isFinite(eventAt)) throw new Error('Queued event timestamp is invalid.');
        const candles = await fetchSignalCandles(
          item.payload.symbol,
          item.chart_timeframe,
          item.candle_count,
          eventAt,
        );
        if (candles.length < 2) throw new Error('Insufficient historical candles for this signal timestamp.');
        const image = await generateSignalChart(item.payload, candles, {
          width: item.image_width,
          height: item.image_height,
          theme: item.chart_theme,
          arrows: item.arrows_enabled,
          watermarkText: item.watermark_text,
          candleTimeframe: item.chart_timeframe,
        });
        chartDataUrl = `data:image/png;base64,${image.toString('base64')}`;
      } catch (chartFailure) {
        console.error('[square/preview chart]', chartFailure);
        chartError = chartFailure instanceof Error
          ? chartFailure.message
          : 'Chart preview could not be rendered.';
      }
    }
    return NextResponse.json({
      ok: true,
      queueId,
      status: item.status,
      customContentEdited: item.custom_content_edited,
      scheduledFor: item.scheduled_for,
      content,
      chartDataUrl,
      chartError,
      chartWidth: item.image_width,
      chartHeight: item.image_height,
      previewOnly: true,
      publicPostCreated: false,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[square/preview]', error);
    return NextResponse.json({
      error: error instanceof AuthError ? error.message : 'Post preview could not be generated.',
    }, {
      status: error instanceof AuthError ? error.status : 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}
