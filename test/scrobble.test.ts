import { HttpResponse, http } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BangumiClient, EnvPersonalTokenProvider } from '../src/api/client.js';
import { openCollectionDb } from '../src/db/open.js';
import { parseAnimeFilename } from '../src/scrobble/parser.js';
import {
  listRecentScrobbles,
  scrobblePlayback,
  setSingleEpisodeWatched
} from '../src/scrobble/service.js';

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('Fansub filename parser (parseAnimeFilename)', () => {
  it('parses bilingual hyphenated fansub releases and strips v2/tech suffixes', () => {
    const res = parseAnimeFilename(
      '[喵萌奶茶屋&LoliHouse] 葬送的芙莉莲 / Sousou no Frieren - 28v2 [WebRip 1080p HEVC-10bit AAC][简繁日内封字幕].mkv'
    );
    expect(res.releaseGroup).toBe('喵萌奶茶屋&LoliHouse');
    expect(res.episode).toBe(28);
    expect(res.kind).toBe('main');
    expect(res.candidateTitles).toContain('葬送的芙莉莲');
    expect(res.candidateTitles).toContain('Sousou no Frieren');
  });

  it('preserves numbers inside anime titles such as 86, 16bit, and Mob Psycho 100 III', () => {
    const eightySix = parseAnimeFilename(
      '[LoliHouse] 86 - Eighty Six - 03 [WebRip 1080p HEVC-10bit AAC ASSx2].mkv'
    );
    expect(eightySix.rawTitle).toBe('86 - Eighty Six');
    expect(eightySix.episode).toBe(3);

    const sixteenBit = parseAnimeFilename(
      '[Nekomoe kissaten][16bit Sensation - Another Layer][04][1080p][JPSC][A1B2C3D4].mp4'
    );
    expect(sixteenBit.releaseGroup).toBe('Nekomoe kissaten');
    expect(sixteenBit.rawTitle).toBe('16bit Sensation - Another Layer');
    expect(sixteenBit.episode).toBe(4);

    const mob = parseAnimeFilename(
      '[Sakurato] Mob Psycho 100 III [08][HEVC-10bit 1080p AAC].mkv'
    );
    expect(mob.rawTitle).toBe('Mob Psycho 100 III');
    expect(mob.season).toBe(3);
    expect(mob.episode).toBe(8);
  });

  it('parses dot-separated SxxExx releases and bare episode files inside Windows folders', () => {
    const scene = parseAnimeFilename(
      'Frieren.Beyond.Journeys.End.S02E04.1080p.CR.WEB-DL.AAC2.0.H.264.mkv'
    );
    expect(scene.season).toBe(2);
    expect(scene.episode).toBe(4);
    expect(scene.candidateTitles[0]).toBe('Frieren Beyond Journeys End Season 2');

    const bare = parseAnimeFilename('D:\\Anime\\[LoliHouse] 败犬女主太多了！\\07.mkv');
    expect(bare.rawTitle).toBe('败犬女主太多了！');
    expect(bare.episode).toBe(7);
    expect(bare.kind).toBe('main');
  });

  it('distinguishes fractional SP episodes from NCOP/PV bonus clips', () => {
    const recap = parseAnimeFilename('[LoliHouse] Sousou no Frieren - 12.5 [WebRip 1080p].mkv');
    expect(recap.episode).toBe(12.5);
    expect(recap.kind).toBe('special');

    const ncop = parseAnimeFilename(
      '[VCB-Studio] Sousou no Frieren [NCOP1][Ma10p_1080p][x265_flac].mkv'
    );
    expect(ncop.episode).toBeNull();
    expect(ncop.kind).toBe('bonus');
  });
});

describe('Local playback auto-scrobble & single episode check-in (MSW)', () => {
  it('ignores playback below 85% or bonus clips, checks in at >=85%, and deduplicates repeat ticks', async () => {
    const db = openCollectionDb(':memory:');
    try {
      db.prepare(
        `INSERT INTO collection (
           subject_id, subject_type, type, rate, ep_status, updated_at,
           subject_name, subject_name_cn, subject_eps
         ) VALUES (
           400602, 2, 3, 9, 2, '2026-11-14T10:00:00Z',
           '葬送のフリーレン', '葬送的芙莉莲', 28
         )`
      ).run();

      let putEpCalls = 0;

      server.use(
        http.get('https://api.bgm.tv/v0/episodes', ({ request }) => {
          const url = new URL(request.url);
          expect(url.searchParams.get('subject_id')).toBe('400602');
          return HttpResponse.json({
            total: 3,
            limit: 100,
            offset: 0,
            data: [
              { id: 12001, type: 0, sort: 1, name: '冒険の終わり', name_cn: '冒险的结束', airdate: '2023-09-29' },
              { id: 12002, type: 0, sort: 2, name: '別に魔法じゃなくたって…', name_cn: '未必非得是魔法…', airdate: '2023-09-29' },
              { id: 12003, type: 0, sort: 3, name: '人を殺す魔法', name_cn: '杀人魔法', airdate: '2023-09-29' }
            ]
          });
        }),
        http.get('https://api.bgm.tv/v0/subjects/400602', () =>
          HttpResponse.json({
            id: 400602,
            type: 2,
            name: '葬送のフリーレン',
            name_cn: '葬送的芙莉莲',
            summary: '',
            nsfw: false,
            eps: 28,
            rating: { score: 8.6, rank: 39 }
          })
        ),
        http.put('https://api.bgm.tv/v0/users/-/collections/-/episodes/12003', async ({ request }) => {
          putEpCalls += 1;
          const body = (await request.json()) as { type: number };
          expect(body.type).toBe(2);
          return new HttpResponse(null, { status: 204 });
        })
      );

      const client = new BangumiClient({
        tokenProvider: new EnvPersonalTokenProvider('valid-bgm-pat'),
        cacheDb: db,
        minIntervalMs: 0
      });

      const file = '[LoliHouse] 葬送的芙莉莲 / Sousou no Frieren - 03 [WebRip 1080p].mkv';

      // 1. 70% progress -> below 85% threshold
      const early = await scrobblePlayback(db, client, {
        filename: file,
        positionSec: 980,
        durationSec: 1400
      });
      expect(early.action).toBe('below_threshold');
      expect(putEpCalls).toBe(0);

      // 2. NCOP bonus at 95% -> skipped
      const bonus = await scrobblePlayback(db, client, {
        filename: '[VCB-Studio] Sousou no Frieren [NCOP1][Ma10p_1080p].mkv',
        progress: 95
      });
      expect(bonus.action).toBe('skipped_bonus');
      expect(putEpCalls).toBe(0);

      // 3. 86% progress -> marks EP.3 watched via local_collection match without online search
      const watched = await scrobblePlayback(db, client, {
        filename: file,
        progress: 86
      });
      expect(watched.ok).toBe(true);
      expect(watched.action).toBe('watched');
      expect(watched.subject?.id).toBe(400602);
      expect(watched.subject?.matchedVia).toBe('local_collection');
      expect(watched.episode?.id).toBe(12003);
      expect(watched.epStatus).toBe(3);
      expect(watched.syncedOnline).toBe(true);
      expect(putEpCalls).toBe(1);

      // 4. Repeat MPV tick at 93% -> idempotent already_watched, zero extra PUT calls
      const repeat = await scrobblePlayback(db, client, {
        filename: file,
        progress: 93
      });
      expect(repeat.action).toBe('already_watched');
      expect(putEpCalls).toBe(1);

      const logs = listRecentScrobbles(db, 5);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.episodeSort).toBe(3);

      // 5. Manual toggle in drawer (unwatch EP.3)
      server.use(
        http.put('https://api.bgm.tv/v0/users/-/collections/-/episodes/12003', async ({ request }) => {
          putEpCalls += 1;
          const body = (await request.json()) as { type: number };
          expect(body.type).toBe(0);
          return new HttpResponse(null, { status: 204 });
        })
      );
      const toggled = await setSingleEpisodeWatched(db, client, {
        subjectId: 400602,
        episodeId: 12003,
        sort: 3,
        watched: false
      });
      expect(toggled.watched).toBe(false);
      expect(putEpCalls).toBe(2);
    } finally {
      db.close();
    }
  });

  it('disambiguates Season 2 from local Season 1 collection and auto-collects as doing', async () => {
    const db = openCollectionDb(':memory:');
    try {
      // Season 1 is in local collection, NOT Season 2
      db.prepare(
        `INSERT INTO collection (
           subject_id, subject_type, type, rate, ep_status, updated_at,
           subject_name, subject_name_cn, subject_eps
         ) VALUES (
           400602, 2, 2, 9, 28, '2026-11-14T10:00:00Z',
           '葬送のフリーレン', '葬送的芙莉莲', 28
         )`
      ).run();

      let postSubjectDoingCalls = 0;
      let putEpCalls = 0;

      server.use(
        http.post('https://api.bgm.tv/v0/search/subjects', () =>
          HttpResponse.json({
            total: 2,
            limit: 10,
            offset: 0,
            data: [
              {
                id: 400602,
                type: 2,
                name: '葬送のフリーレン',
                name_cn: '葬送的芙莉莲',
                summary: '',
                nsfw: false,
                rating: { score: 8.6, rank: 39 }
              },
              {
                id: 515759,
                type: 2,
                name: '葬送のフリーレン 第2期',
                name_cn: '葬送的芙莉莲 第二季',
                summary: '',
                nsfw: false,
                eps: 24,
                rating: { score: 8.4, rank: 88 }
              }
            ]
          })
        ),
        http.get('https://api.bgm.tv/v0/episodes', ({ request }) => {
          const sid = new URL(request.url).searchParams.get('subject_id');
          expect(sid).toBe('515759');
          return HttpResponse.json({
            total: 1,
            limit: 100,
            offset: 0,
            data: [{ id: 99001, type: 0, sort: 1, name: '旅立ち', name_cn: '启程', airdate: '2026-01-16' }]
          });
        }),
        http.get('https://api.bgm.tv/v0/subjects/515759', () =>
          HttpResponse.json({
            id: 515759,
            type: 2,
            name: '葬送のフリーレン 第2期',
            name_cn: '葬送的芙莉莲 第二季',
            summary: '',
            nsfw: false,
            eps: 24,
            rating: { score: 8.4, rank: 88 }
          })
        ),
        http.post('https://api.bgm.tv/v0/users/-/collections/515759', async ({ request }) => {
          postSubjectDoingCalls += 1;
          const body = (await request.json()) as { type: number };
          expect(body.type).toBe(3);
          return new HttpResponse(null, { status: 202 });
        }),
        http.put('https://api.bgm.tv/v0/users/-/collections/-/episodes/99001', () => {
          putEpCalls += 1;
          return new HttpResponse(null, { status: 204 });
        })
      );

      const client = new BangumiClient({
        tokenProvider: new EnvPersonalTokenProvider('valid-bgm-pat'),
        cacheDb: db,
        minIntervalMs: 0
      });

      const res = await scrobblePlayback(db, client, {
        filename: '[LoliHouse] 葬送的芙莉莲 S02E01 [WebRip 1080p].mkv',
        progress: 0.9
      });

      expect(res.ok).toBe(true);
      expect(res.action).toBe('watched');
      expect(res.subject?.id).toBe(515759);
      expect(res.subject?.matchedVia).toBe('online_search');
      expect(postSubjectDoingCalls).toBe(1);
      expect(putEpCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rejects unrelated popular fallback hits and continues to second bilingual title candidate', async () => {
    const db = openCollectionDb(':memory:');
    try {
      server.use(
        http.post('https://api.bgm.tv/v0/search/subjects', async ({ request }) => {
          const body = (await request.json()) as { keyword: string };
          if (body.keyword === 'UnindexedCustomTitle') {
            // Simulate Bangumi returning unrelated popular anime instead of empty array
            return HttpResponse.json({
              total: 1,
              limit: 10,
              offset: 0,
              data: [
                {
                  id: 8,
                  type: 2,
                  name: 'コードギアス 反逆のルルーシュR2',
                  name_cn: 'Code Geass 反叛的鲁路修R2',
                  summary: '',
                  nsfw: false,
                  rating: { score: 8.9, rank: 12 }
                }
              ]
            });
          }
          return HttpResponse.json({
            total: 1,
            limit: 10,
            offset: 0,
            data: [
              {
                id: 400602,
                type: 2,
                name: '葬送のフリーレン',
                name_cn: '葬送的芙莉莲',
                summary: '',
                nsfw: false,
                infobox: [{ key: '别名', value: [{ v: 'Sousou no Frieren' }] }],
                rating: { score: 8.6, rank: 39 }
              }
            ]
          });
        }),
        http.get('https://api.bgm.tv/v0/episodes', () =>
          HttpResponse.json({
            total: 1,
            limit: 100,
            offset: 0,
            data: [{ id: 12003, type: 0, sort: 3, name: '人を殺す魔法', name_cn: '杀人魔法', airdate: '2023-09-29' }]
          })
        )
      );

      const client = new BangumiClient({
        tokenProvider: new EnvPersonalTokenProvider(''),
        cacheDb: db,
        minIntervalMs: 0
      });

      const res = await scrobblePlayback(db, client, {
        filename: '[LoliHouse] UnindexedCustomTitle / Sousou no Frieren - 03 [WebRip 1080p].mkv',
        progress: 90,
        dryRun: true
      });

      expect(res.ok).toBe(true);
      expect(res.action).toBe('dry_run');
      expect(res.subject?.id).toBe(400602);
      expect(res.episode?.id).toBe(12003);
    } finally {
      db.close();
    }
  });
});
