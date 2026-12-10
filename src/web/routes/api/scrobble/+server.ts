import { error, json } from '@sveltejs/kit';
import {
  DEFAULT_SCROBBLE_THRESHOLD_PCT,
  type ScrobbleInput,
  listRecentScrobbles,
  scrobblePlayback
} from '../../../../scrobble/service.js';
import {
  getServerBangumiClient,
  getServerCollectionDb
} from '../../../lib/server/db.js';
import type { RequestHandler } from './$types';

function checkWebhookAuth(request: Request): void {
  const secret = (process.env.MOKUROKU_WEBHOOK_SECRET ?? '').trim();
  if (!secret) return;

  const headerToken = (request.headers.get('x-mokuroku-token') ?? '').trim();
  const authHeader = (request.headers.get('authorization') ?? '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  if (headerToken !== secret && bearerToken !== secret) {
    throw error(401, 'Webhook 鉴权令牌不匹配');
  }
}

export const GET: RequestHandler = async () => {
  const db = getServerCollectionDb();
  return json({
    ok: true,
    thresholdPct:
      Number(process.env.MOKUROKU_SCROBBLE_THRESHOLD ?? '') || DEFAULT_SCROBBLE_THRESHOLD_PCT,
    recentScrobbles: listRecentScrobbles(db, 15)
  });
};

export const POST: RequestHandler = async ({ request }) => {
  checkWebhookAuth(request);

  let body: Partial<ScrobbleInput>;
  try {
    body = (await request.json()) as Partial<ScrobbleInput>;
  } catch {
    throw error(400, '无效的 JSON 请求体');
  }

  const filename = (body.filename ?? body.mediaTitle ?? '').trim();
  if (!filename) {
    throw error(400, '缺少 filename 或 mediaTitle 参数');
  }

  const result = await scrobblePlayback(
    getServerCollectionDb(),
    getServerBangumiClient(),
    {
      filename,
      mediaTitle: body.mediaTitle,
      progress: body.progress,
      positionSec: body.positionSec,
      durationSec: body.durationSec,
      thresholdPct: body.thresholdPct,
      subjectId: body.subjectId,
      episode: body.episode,
      dryRun: body.dryRun,
      force: body.force
    }
  );

  return json(result, { status: result.ok ? 200 : 422 });
};
