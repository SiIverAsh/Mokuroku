import { error, json } from '@sveltejs/kit';
import { setSingleEpisodeWatched } from '../../../../../scrobble/service.js';
import {
  getServerBangumiClient,
  getServerCollectionDb
} from '../../../../lib/server/db.js';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request }) => {
  const episodeId = Number(params.id);
  if (!Number.isInteger(episodeId) || episodeId <= 0) {
    throw error(400, '无效的章节 ID');
  }

  const body = (await request.json()) as {
    subjectId?: number;
    watched?: boolean;
    sort?: number;
    epType?: number;
    name?: string;
    nameCn?: string;
    airdate?: string | null;
  };

  const subjectId = Number(body.subjectId);
  if (!Number.isInteger(subjectId) || subjectId <= 0) {
    throw error(400, '缺少有效的 subjectId');
  }

  const result = await setSingleEpisodeWatched(
    getServerCollectionDb(),
    getServerBangumiClient(),
    {
      subjectId,
      episodeId,
      watched: body.watched ?? true,
      sort: body.sort,
      epType: body.epType,
      name: body.name,
      nameCn: body.nameCn,
      airdate: body.airdate
    }
  );

  return json(result);
};
