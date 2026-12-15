import * as db from './db';
import { registerDiagnosticSink, type DiagnosticEvent } from './system-diagnostics';

const KEY = 'system_diagnostic_events';
let installed = false;

export function installSystemDiagnosticPersistence() {
  if (installed) return;
  installed = true;
  registerDiagnosticSink((event) => {
    void persistDiagnosticEvent(event);
  });
}

export async function persistDiagnosticEvent(event: DiagnosticEvent) {
  try {
    await db.authQuery(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($2, jsonb_build_object('events', jsonb_build_array($1::jsonb)), NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = jsonb_build_object(
           'events',
           (
             SELECT COALESCE(jsonb_agg(item ORDER BY ord DESC), '[]'::jsonb)
               FROM (
                 SELECT item, ord
                   FROM jsonb_array_elements(
                     COALESCE(public.app_settings.value_json->'events', '[]'::jsonb) || jsonb_build_array($1::jsonb)
                   ) WITH ORDINALITY AS entries(item, ord)
                  ORDER BY ord DESC
                  LIMIT 200
               ) recent
           )
         ),
         updated_at = NOW()`,
      [JSON.stringify(event), KEY],
    );
  } catch (error) {
    console.warn('[system-diagnostics] event was not stored', {
      code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unavailable',
    });
  }
}

export async function readStoredDiagnosticEvents(): Promise<DiagnosticEvent[]> {
  try {
    const result = await db.authQuery<{ value_json: { events?: DiagnosticEvent[] } }>(
      `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
      [KEY],
    );
    const events = result.rows[0]?.value_json?.events;
    return Array.isArray(events) ? events.slice(0, 200) : [];
  } catch {
    return [];
  }
}
