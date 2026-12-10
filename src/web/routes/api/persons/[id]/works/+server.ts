import { error, json } from '@sveltejs/kit';
import { getPersonWorksGraph } from '../../../../../../person-graph.js';
import {
  getServerBangumiClient,
  getServerCollectionDb
} from '../../../../../lib/server/db.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url }) => {
  const personId = Number(params.id);
  if (!Number.isInteger(personId) || personId <= 0) {
    throw error(400, '无效的人物 ID');
  }

  const forceRefresh = url.searchParams.get('refresh') === '1';
  const hydrateRaw = url.searchParams.get('hydrate');
  const hydrateLimit =
    hydrateRaw !== null && hydrateRaw !== '' ? Math.max(0, Math.min(30, Number(hydrateRaw))) : 14;

  const graph = await getPersonWorksGraph(
    getServerCollectionDb(),
    getServerBangumiClient(),
    personId,
    { forceRefresh, hydrateLimit }
  );

  if (!graph) {
    throw error(502, '无法从 Bangumi 获取该人物作品数据');
  }

  return json(graph);
};
