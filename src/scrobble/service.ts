import type Database from 'better-sqlite3';
import {
  AuthRequiredError,
  BangumiApiError,
  type BangumiClient,
  type BangumiEpisodeItem,
  type BangumiSubjectDetail
} from '../api/client.js';
import { MAX_SCROBBLE_LOG_ROWS, readApiCache } from '../db/open.js';
import { extractWikiV0Metadata, searchSubjectsOnline } from '../search.js';
import {
  type ParsedAnimeFilename,
  extractSeasonNumber,
  parseAnimeFilename
} from './parser.js';

export const DEFAULT_SCROBBLE_THRESHOLD_PCT = 85;

export interface ScrobbleInput {
  filename: string;
  mediaTitle?: string;
  /** 0..1 ratio or 0..100 percentage */
  progress?: number;
  positionSec?: number;
  durationSec?: number;
  /** Default 85 (%) */
  thresholdPct?: number;
  /** Explicit Bangumi subject_id override */
  subjectId?: number;
  /** Explicit episode sort override */
  episode?: number;
  dryRun?: boolean;
  force?: boolean;
}

export type ScrobbleAction =
  | 'watched'
  | 'already_watched'
  | 'below_threshold'
  | 'skipped_bonus'
  | 'dry_run'
  | 'unmatched_subject'
  | 'unmatched_episode';

export interface ScrobbleResult {
  ok: boolean;
  action: ScrobbleAction;
  progressPct: number;
  thresholdPct: number;
  parsed: ParsedAnimeFilename;
  subject?: {
    id: number;
    name: string;
    nameCn: string;
    matchedVia: 'explicit' | 'local_collection' | 'online_search';
  };
  episode?: {
    id: number;
    sort: number;
    type: number;
    name: string;
    nameCn: string;
  };
  epStatus?: number;
  syncedOnline?: boolean;
  warning?: string;
}

export interface ScrobbleLogEntry {
  id: number;
  filename: string;
  parsedTitle: string;
  parsedEpisode: number;
  subjectId: number;
  subjectTitle: string;
  episodeId: number;
  episodeSort: number;
  progressPct: number;
  syncedOnline: boolean;
  scrobbledAt: string;
}

interface LocalCollectionCandidate {
  subject_id: number;
  subject_type: number;
  type: number;
  rate: number;
  ep_status: number;
  subject_name: string;
  subject_name_cn: string;
  subject_eps: number;
}

function normalizeTitleForCompare(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function computeTitleSimilarityScore(rawQuery: string, targetNames: readonly string[]): number {
  const q = normalizeTitleForCompare(rawQuery);
  if (!q) return 0;

  let best = 0;
  for (const rawTarget of targetNames) {
    const t = normalizeTitleForCompare(rawTarget);
    if (!t) continue;

    if (q === t) return 100;
    if (q.length >= 3 && t.length >= 3 && (t.includes(q) || q.includes(t))) {
      best = Math.max(best, 84);
      continue;
    }

    if (q.length >= 2 && t.length >= 2) {
      const qBigrams = new Set<string>();
      for (let i = 0; i < q.length - 1; i++) qBigrams.add(q.slice(i, i + 2));
      let overlap = 0;
      const tCount = t.length - 1;
      for (let i = 0; i < tCount; i++) {
        if (qBigrams.has(t.slice(i, i + 2))) overlap += 1;
      }
      const dice = (2 * overlap) / (qBigrams.size + tCount);
      best = Math.max(best, Math.round(dice * 78));
    }
  }
  return best;
}

export function resolveProgressPct(input: {
  progress?: number;
  positionSec?: number;
  durationSec?: number;
}): number {
  if (typeof input.progress === 'number' && Number.isFinite(input.progress)) {
    const p = input.progress;
    // Treat (0, 1] as ratio unless caller passed > 1 percentage (note: 1.0 = 100%)
    if (p >= 0 && p <= 1) {
      return Number((p * 100).toFixed(2));
    }
    return Number(Math.max(0, Math.min(100, p)).toFixed(2));
  }
  if (
    typeof input.positionSec === 'number' &&
    typeof input.durationSec === 'number' &&
    input.durationSec > 0 &&
    input.positionSec >= 0
  ) {
    return Number(Math.min(100, (input.positionSec / input.durationSec) * 100).toFixed(2));
  }
  return 100;
}

function resolveThresholdPct(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override <= 1 ? override * 100 : Math.min(100, override);
  }
  const envRaw = Number(process.env.MOKUROKU_SCROBBLE_THRESHOLD ?? '');
  if (Number.isFinite(envRaw) && envRaw > 0) {
    return envRaw <= 1 ? envRaw * 100 : Math.min(100, envRaw);
  }
  return DEFAULT_SCROBBLE_THRESHOLD_PCT;
}

function computeSeasonCompatibilityBonus(
  expectedSeason: number | null,
  names: readonly string[]
): number {
  let detected: number | null = null;
  for (const n of names) {
    detected = extractSeasonNumber(n);
    if (detected !== null) break;
  }
  if (expectedSeason !== null && expectedSeason >= 2) {
    if (detected === expectedSeason) return 45;
    if (detected === null) return -40;
    return -60;
  }
  if (expectedSeason === 1) {
    return detected === null || detected === 1 ? 15 : -45;
  }
  // No explicit season in filename -> slightly prefer Season 1 over sequels
  return detected !== null && detected >= 2 ? -18 : 0;
}

function matchLocalCollectionSubject(
  collectionDb: Database.Database,
  parsed: ParsedAnimeFilename
): { id: number; name: string; nameCn: string } | null {
  if (parsed.candidateTitles.length === 0) return null;

  const rows = collectionDb
    .prepare(
      `SELECT subject_id, subject_type, type, rate, ep_status, subject_name, subject_name_cn, subject_eps
       FROM collection
       WHERE subject_type = 2`
    )
    .all() as LocalCollectionCandidate[];

  if (rows.length === 0) return null;

  const normCandidates = parsed.candidateTitles
    .map((c) => normalizeTitleForCompare(c))
    .filter((c) => c.length >= 2);
  if (normCandidates.length === 0) return null;

  let best: { row: LocalCollectionCandidate; score: number } | null = null;

  for (const row of rows) {
    const cachedSubj = readApiCache<BangumiSubjectDetail>(
      collectionDb,
      `subject:${row.subject_id}`,
      true
    )?.value;
    const aliases = cachedSubj
      ? extractWikiV0Metadata(cachedSubj.infobox, [row.subject_name, row.subject_name_cn]).aliases
      : [];

    const allNames = [row.subject_name_cn, row.subject_name, ...aliases].filter(Boolean);
    const normNames = allNames.map(normalizeTitleForCompare).filter(Boolean);

    let titleScore = 0;
    for (const cand of normCandidates) {
      for (const target of normNames) {
        if (cand === target) {
          titleScore = Math.max(titleScore, 100);
        } else if (
          cand.length >= 4 &&
          target.length >= 4 &&
          (target.startsWith(cand) || cand.startsWith(target))
        ) {
          titleScore = Math.max(titleScore, 72);
        }
      }
    }

    if (titleScore <= 0) continue;

    const statusBonus = row.type === 3 ? 25 : row.type === 1 ? 10 : 0;
    const seasonAdjust = computeSeasonCompatibilityBonus(parsed.season, allNames);
    const totalScore = titleScore + statusBonus + seasonAdjust;

    if (totalScore >= 75 && (!best || totalScore > best.score)) {
      best = { row, score: totalScore };
    }
  }

  if (!best) return null;
  return {
    id: best.row.subject_id,
    name: best.row.subject_name,
    nameCn: best.row.subject_name_cn
  };
}

async function resolveSubjectForScrobble(
  collectionDb: Database.Database,
  client: BangumiClient,
  parsed: ParsedAnimeFilename,
  explicitSubjectId?: number
): Promise<{
  id: number;
  name: string;
  nameCn: string;
  matchedVia: 'explicit' | 'local_collection' | 'online_search';
  detail?: BangumiSubjectDetail;
} | null> {
  if (explicitSubjectId && Number.isInteger(explicitSubjectId) && explicitSubjectId > 0) {
    const localRow = collectionDb
      .prepare('SELECT subject_name, subject_name_cn FROM collection WHERE subject_id = ?')
      .get(explicitSubjectId) as { subject_name: string; subject_name_cn: string } | undefined;
    const detail = await client.getSubject(explicitSubjectId).catch(() => undefined);
    return {
      id: explicitSubjectId,
      name: detail?.name ?? localRow?.subject_name ?? `#${explicitSubjectId}`,
      nameCn: detail?.name_cn ?? localRow?.subject_name_cn ?? '',
      matchedVia: 'explicit',
      detail
    };
  }

  const localHit = matchLocalCollectionSubject(collectionDb, parsed);
  if (localHit) {
    return {
      ...localHit,
      matchedVia: 'local_collection'
    };
  }

  let bestVerified: {
    id: number;
    name: string;
    nameCn: string;
    total: number;
    similarity: number;
  } | null = null;

  for (const query of parsed.candidateTitles.slice(0, 4)) {
    if (!normalizeTitleForCompare(query)) continue;

    const hits = await searchSubjectsOnline(client, query, {
      type: 2,
      limit: 10
    }).catch(() => []);

    if (hits.length === 0) continue;

    const ranked = hits
      .map((h) => {
        const allNames = [h.nameCn, h.name, ...h.aliases].filter(Boolean);
        const similarity = computeTitleSimilarityScore(query, allNames);
        const seasonBonus = computeSeasonCompatibilityBonus(parsed.season, allNames);
        return {
          hit: h,
          similarity,
          seasonBonus,
          total: similarity * 1.4 + h.relevance + seasonBonus
        };
      })
      .filter((x) => x.similarity >= 35)
      .sort((a, b) => b.total - a.total);

    const top = ranked[0];
    if (top) {
      if (!bestVerified || top.total > bestVerified.total) {
        bestVerified = {
          id: top.hit.id,
          name: top.hit.name,
          nameCn: top.hit.nameCn,
          total: top.total,
          similarity: top.similarity
        };
      }
      if (top.similarity >= 84 && top.seasonBonus >= 0) {
        break;
      }
    }
  }

  if (bestVerified) {
    return {
      id: bestVerified.id,
      name: bestVerified.name,
      nameCn: bestVerified.nameCn,
      matchedVia: 'online_search'
    };
  }

  return null;
}

async function resolveEpisodeForSubject(
  collectionDb: Database.Database,
  client: BangumiClient,
  subjectId: number,
  targetEp: number | null,
  kind: ParsedAnimeFilename['kind']
): Promise<BangumiEpisodeItem | null> {
  const epTypesToTry = kind === 'special' ? [1, 0] : [0, 1];

  for (const epType of epTypesToTry) {
    const initialOffset =
      targetEp !== null && targetEp > 100 ? Math.max(0, Math.floor((targetEp - 1) / 100) * 100) : 0;
    const offsets = initialOffset > 0 ? [initialOffset, 0] : [0];

    for (const offset of offsets) {
      const page = await client
        .getSubjectEpisodes(subjectId, { type: epType, limit: 100, offset })
        .catch(() => null);
      const list = page?.data ?? [];

      if (list.length > 0) {
        if (targetEp === null) {
          // Single-episode theatrical movie fallback
          if (epType === 0 && list.length === 1) {
            return list[0];
          }
          continue;
        }

        const bySort = list.find((e) => Number(e.sort) === targetEp);
        if (bySort) return bySort;

        const byEp = list.find((e) => e.ep !== undefined && Number(e.ep) === targetEp);
        if (byEp) return byEp;
      }
    }

    // Offline fallback from local episode_progress table
    if (targetEp !== null) {
      const localEp = collectionDb
        .prepare(
          `SELECT episode_id, sort, ep_type, name, name_cn, airdate
           FROM episode_progress
           WHERE subject_id = ? AND ep_type = ? AND sort = ?
           LIMIT 1`
        )
        .get(subjectId, epType, targetEp) as
        | {
            episode_id: number;
            sort: number;
            ep_type: number;
            name: string;
            name_cn: string;
            airdate: string | null;
          }
        | undefined;

      if (localEp) {
        return {
          id: localEp.episode_id,
          type: localEp.ep_type,
          sort: localEp.sort,
          name: localEp.name,
          name_cn: localEp.name_cn,
          airdate: localEp.airdate ?? ''
        };
      }
    }
  }

  return null;
}

function persistLocalEpisodeState(
  collectionDb: Database.Database,
  params: {
    subjectId: number;
    subjectDetail?: BangumiSubjectDetail;
    fallbackName: string;
    fallbackNameCn: string;
    episode: BangumiEpisodeItem;
    watched: boolean;
  }
): { epStatus: number; promotedCollectionToDoing: boolean } {
  const nowIso = new Date().toISOString();
  const epStatusType = params.watched ? 2 : 0;

  collectionDb
    .prepare(
      `INSERT INTO episode_progress (
         subject_id, episode_id, type, sort, ep_type, name, name_cn, airdate, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subject_id, episode_id) DO UPDATE SET
         type = excluded.type,
         sort = excluded.sort,
         ep_type = excluded.ep_type,
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE episode_progress.name END,
         name_cn = CASE WHEN excluded.name_cn != '' THEN excluded.name_cn ELSE episode_progress.name_cn END,
         airdate = CASE WHEN excluded.airdate != '' THEN excluded.airdate ELSE episode_progress.airdate END,
         updated_at = excluded.updated_at`
    )
    .run(
      params.subjectId,
      params.episode.id,
      epStatusType,
      params.episode.sort ?? 0,
      params.episode.type ?? 0,
      params.episode.name ?? '',
      params.episode.name_cn ?? '',
      params.episode.airdate ?? '',
      nowIso
    );

  const watchedCountRow = collectionDb
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(sort), 0) AS max_sort
       FROM episode_progress
       WHERE subject_id = ? AND ep_type = 0 AND type = 2`
    )
    .get(params.subjectId) as { cnt: number; max_sort: number };

  const existingCol = collectionDb
    .prepare('SELECT type, ep_status FROM collection WHERE subject_id = ?')
    .get(params.subjectId) as { type: number; ep_status: number } | undefined;

  const promotedCollectionToDoing = !existingCol || existingCol.type === 1;
  const nextColType = promotedCollectionToDoing ? 3 : existingCol.type;

  let nextEpStatus = existingCol?.ep_status ?? 0;
  if (params.episode.type === 0) {
    if (params.watched) {
      const sortInt = Math.floor(Number(params.episode.sort) || 0);
      nextEpStatus = Math.max(nextEpStatus, watchedCountRow.cnt, sortInt > 0 && watchedCountRow.cnt === 0 ? sortInt : watchedCountRow.cnt);
      if (sortInt === (existingCol?.ep_status ?? 0) + 1) {
        nextEpStatus = Math.max(nextEpStatus, sortInt);
      }
    } else {
      nextEpStatus = watchedCountRow.cnt;
    }
  }

  const s = params.subjectDetail;
  collectionDb
    .prepare(
      `INSERT INTO collection (
         subject_id, subject_type, type, rate, ep_status, vol_status,
         comment, tags, private, updated_at,
         subject_name, subject_name_cn, subject_eps, subject_date,
         subject_score, subject_rank, subject_platform, subject_tags_json
       ) VALUES (
         @subject_id, 2, @type, 0, @ep_status, 0,
         '', '[]', 0, @updated_at,
         @subject_name, @subject_name_cn, @subject_eps, @subject_date,
         @subject_score, @subject_rank, @subject_platform, @subject_tags_json
       )
       ON CONFLICT(subject_id) DO UPDATE SET
         type = @type,
         ep_status = @ep_status,
         updated_at = @updated_at,
         subject_name = CASE WHEN excluded.subject_name != '' THEN excluded.subject_name ELSE collection.subject_name END,
         subject_name_cn = CASE WHEN excluded.subject_name_cn != '' THEN excluded.subject_name_cn ELSE collection.subject_name_cn END,
         subject_eps = CASE WHEN excluded.subject_eps > 0 THEN excluded.subject_eps ELSE collection.subject_eps END,
         subject_date = COALESCE(excluded.subject_date, collection.subject_date),
         subject_score = COALESCE(excluded.subject_score, collection.subject_score),
         subject_rank = COALESCE(excluded.subject_rank, collection.subject_rank),
         subject_platform = CASE WHEN excluded.subject_platform != '' THEN excluded.subject_platform ELSE collection.subject_platform END,
         subject_tags_json = CASE WHEN excluded.subject_tags_json != '[]' THEN excluded.subject_tags_json ELSE collection.subject_tags_json END`
    )
    .run({
      subject_id: params.subjectId,
      type: nextColType,
      ep_status: nextEpStatus,
      updated_at: nowIso,
      subject_name: s?.name ?? params.fallbackName,
      subject_name_cn: s?.name_cn ?? params.fallbackNameCn,
      subject_eps: s?.eps || s?.total_episodes || 0,
      subject_date: s?.date ?? null,
      subject_score: s?.rating?.score ?? null,
      subject_rank: s?.rating?.rank ?? null,
      subject_platform: s?.platform ?? '',
      subject_tags_json: s?.tags?.length ? JSON.stringify(s.tags) : '[]'
    });

  return { epStatus: nextEpStatus, promotedCollectionToDoing };
}

async function syncSingleEpisodeOnline(
  client: BangumiClient,
  subjectId: number,
  episodeId: number,
  watched: boolean,
  ensureSubjectDoing: boolean
): Promise<{ syncedOnline: boolean; warning?: string }> {
  const targetType: 0 | 2 = watched ? 2 : 0;
  try {
    if (ensureSubjectDoing && watched) {
      await client.updateCollection(subjectId, { type: 3 });
    }
    try {
      await client.updateEpisodeProgress(episodeId, targetType);
    } catch (epErr) {
      // Bangumi v0 returns 400 if the parent subject is not yet in user's remote collection
      if (epErr instanceof BangumiApiError && epErr.status === 400 && watched && !ensureSubjectDoing) {
        await client.updateCollection(subjectId, { type: 3 });
        await client.updateEpisodeProgress(episodeId, targetType);
      } else {
        throw epErr;
      }
    }
    return { syncedOnline: true };
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      return {
        syncedOnline: false,
        warning: '已更新本地点格子进度（未配置 BGM_ACCESS_TOKEN，未同步远端）'
      };
    }
    return {
      syncedOnline: false,
      warning: `已更新本地点格子进度，远端同步失败: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function appendScrobbleLog(
  collectionDb: Database.Database,
  entry: {
    fileKey: string;
    filename: string;
    parsedTitle: string;
    parsedEpisode: number;
    subjectId: number;
    subjectTitle: string;
    episodeId: number;
    episodeSort: number;
    progressPct: number;
    syncedOnline: boolean;
  }
): void {
  const nowIso = new Date().toISOString();
  collectionDb
    .prepare(
      `INSERT INTO scrobble_log (
         file_key, filename, parsed_title, parsed_episode,
         subject_id, subject_title, episode_id, episode_sort,
         progress_pct, synced_online, scrobbled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      entry.fileKey,
      entry.filename,
      entry.parsedTitle,
      entry.parsedEpisode,
      entry.subjectId,
      entry.subjectTitle,
      entry.episodeId,
      entry.episodeSort,
      entry.progressPct,
      entry.syncedOnline ? 1 : 0,
      nowIso
    );

  const countRow = collectionDb
    .prepare('SELECT COUNT(*) AS cnt FROM scrobble_log')
    .get() as { cnt: number };
  if (countRow.cnt > MAX_SCROBBLE_LOG_ROWS) {
    const excess = countRow.cnt - MAX_SCROBBLE_LOG_ROWS;
    collectionDb
      .prepare(
        `DELETE FROM scrobble_log WHERE id IN (
           SELECT id FROM scrobble_log ORDER BY scrobbled_at ASC, id ASC LIMIT ?
         )`
      )
      .run(excess);
  }
}

/**
 * 本地追番播放联动核心入口：
 * 解析字幕组文件名 -> 校验 >=85% 阈值 -> 匹配本地在看/在线番剧与章节 -> 幂等同步 Bangumi watched 状态。
 */
export async function scrobblePlayback(
  collectionDb: Database.Database,
  client: BangumiClient,
  input: ScrobbleInput
): Promise<ScrobbleResult> {
  const progressPct = resolveProgressPct(input);
  const thresholdPct = resolveThresholdPct(input.thresholdPct);
  const parsed = parseAnimeFilename(input.filename, input.mediaTitle);

  if (input.episode !== undefined && Number.isFinite(input.episode)) {
    parsed.episode = Number(input.episode);
    if (parsed.kind === 'bonus') parsed.kind = 'main';
  }

  if (parsed.kind === 'bonus') {
    return {
      ok: true,
      action: 'skipped_bonus',
      progressPct,
      thresholdPct,
      parsed
    };
  }

  if (!input.dryRun && progressPct < thresholdPct) {
    return {
      ok: true,
      action: 'below_threshold',
      progressPct,
      thresholdPct,
      parsed
    };
  }

  const matchedSubject = await resolveSubjectForScrobble(
    collectionDb,
    client,
    parsed,
    input.subjectId
  );

  if (!matchedSubject) {
    return {
      ok: false,
      action: 'unmatched_subject',
      progressPct,
      thresholdPct,
      parsed
    };
  }

  const matchedEpisode = await resolveEpisodeForSubject(
    collectionDb,
    client,
    matchedSubject.id,
    parsed.episode,
    parsed.kind
  );

  if (!matchedEpisode) {
    return {
      ok: false,
      action: 'unmatched_episode',
      progressPct,
      thresholdPct,
      parsed,
      subject: {
        id: matchedSubject.id,
        name: matchedSubject.name,
        nameCn: matchedSubject.nameCn,
        matchedVia: matchedSubject.matchedVia
      }
    };
  }

  const episodeSummary = {
    id: matchedEpisode.id,
    sort: matchedEpisode.sort,
    type: matchedEpisode.type,
    name: matchedEpisode.name ?? '',
    nameCn: matchedEpisode.name_cn ?? ''
  };

  const subjectSummary = {
    id: matchedSubject.id,
    name: matchedSubject.name,
    nameCn: matchedSubject.nameCn,
    matchedVia: matchedSubject.matchedVia
  };

  if (input.dryRun) {
    return {
      ok: true,
      action: 'dry_run',
      progressPct,
      thresholdPct,
      parsed,
      subject: subjectSummary,
      episode: episodeSummary
    };
  }

  // Idempotency guard: skip duplicate check-ins when MPV timer ticks repeatedly past 85%
  if (!input.force) {
    const existingEp = collectionDb
      .prepare('SELECT type FROM episode_progress WHERE subject_id = ? AND episode_id = ?')
      .get(matchedSubject.id, matchedEpisode.id) as { type: number } | undefined;

    if (existingEp?.type === 2) {
      const colRow = collectionDb
        .prepare('SELECT ep_status FROM collection WHERE subject_id = ?')
        .get(matchedSubject.id) as { ep_status: number } | undefined;

      return {
        ok: true,
        action: 'already_watched',
        progressPct,
        thresholdPct,
        parsed,
        subject: subjectSummary,
        episode: episodeSummary,
        epStatus: colRow?.ep_status ?? 0
      };
    }
  }

  const cachedDetail =
    matchedSubject.detail ??
    readApiCache<BangumiSubjectDetail>(collectionDb, `subject:${matchedSubject.id}`, true)?.value ??
    (await client.getSubject(matchedSubject.id).catch(() => undefined));

  const { epStatus, promotedCollectionToDoing } = persistLocalEpisodeState(collectionDb, {
    subjectId: matchedSubject.id,
    subjectDetail: cachedDetail,
    fallbackName: matchedSubject.name,
    fallbackNameCn: matchedSubject.nameCn,
    episode: matchedEpisode,
    watched: true
  });

  const onlineSync = await syncSingleEpisodeOnline(
    client,
    matchedSubject.id,
    matchedEpisode.id,
    true,
    promotedCollectionToDoing
  );

  appendScrobbleLog(collectionDb, {
    fileKey: parsed.filename.toLowerCase(),
    filename: parsed.filename,
    parsedTitle: parsed.rawTitle || matchedSubject.nameCn || matchedSubject.name,
    parsedEpisode: matchedEpisode.sort,
    subjectId: matchedSubject.id,
    subjectTitle: matchedSubject.nameCn || matchedSubject.name,
    episodeId: matchedEpisode.id,
    episodeSort: matchedEpisode.sort,
    progressPct,
    syncedOnline: onlineSync.syncedOnline
  });

  return {
    ok: true,
    action: 'watched',
    progressPct,
    thresholdPct,
    parsed,
    subject: subjectSummary,
    episode: episodeSummary,
    epStatus,
    syncedOnline: onlineSync.syncedOnline,
    warning: onlineSync.warning
  };
}

/**
 * 原位抽屉单集手动点格子切换（复用同一套本地落库与远端同步逻辑）
 */
export async function setSingleEpisodeWatched(
  collectionDb: Database.Database,
  client: BangumiClient,
  params: {
    subjectId: number;
    episodeId: number;
    sort?: number;
    epType?: number;
    name?: string;
    nameCn?: string;
    airdate?: string | null;
    watched: boolean;
  }
): Promise<{ ok: boolean; watched: boolean; epStatus: number; syncedOnline: boolean; warning?: string }> {
  const cachedDetail =
    readApiCache<BangumiSubjectDetail>(collectionDb, `subject:${params.subjectId}`, true)?.value ??
    (await client.getSubject(params.subjectId).catch(() => undefined));

  const epObj: BangumiEpisodeItem = {
    id: params.episodeId,
    type: params.epType ?? 0,
    sort: params.sort ?? 1,
    name: params.name ?? '',
    name_cn: params.nameCn ?? '',
    airdate: params.airdate ?? ''
  };

  const { epStatus, promotedCollectionToDoing } = persistLocalEpisodeState(collectionDb, {
    subjectId: params.subjectId,
    subjectDetail: cachedDetail,
    fallbackName: cachedDetail?.name ?? `#${params.subjectId}`,
    fallbackNameCn: cachedDetail?.name_cn ?? '',
    episode: epObj,
    watched: params.watched
  });

  const onlineSync = await syncSingleEpisodeOnline(
    client,
    params.subjectId,
    params.episodeId,
    params.watched,
    promotedCollectionToDoing
  );

  return {
    ok: true,
    watched: params.watched,
    epStatus,
    syncedOnline: onlineSync.syncedOnline,
    warning: onlineSync.warning
  };
}

export function listRecentScrobbles(
  collectionDb: Database.Database,
  limit = 12
): ScrobbleLogEntry[] {
  const safeLimit = Math.max(1, Math.min(limit, 50));
  const rows = collectionDb
    .prepare(
      `SELECT id, filename, parsed_title, parsed_episode, subject_id, subject_title,
              episode_id, episode_sort, progress_pct, synced_online, scrobbled_at
       FROM scrobble_log
       ORDER BY scrobbled_at DESC, id DESC
       LIMIT ?`
    )
    .all(safeLimit) as Array<{
    id: number;
    filename: string;
    parsed_title: string;
    parsed_episode: number;
    subject_id: number;
    subject_title: string;
    episode_id: number;
    episode_sort: number;
    progress_pct: number;
    synced_online: number;
    scrobbled_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    parsedTitle: r.parsed_title,
    parsedEpisode: r.parsed_episode,
    subjectId: r.subject_id,
    subjectTitle: r.subject_title,
    episodeId: r.episode_id,
    episodeSort: r.episode_sort,
    progressPct: r.progress_pct,
    syncedOnline: r.synced_online === 1,
    scrobbledAt: r.scrobbled_at
  }));
}
