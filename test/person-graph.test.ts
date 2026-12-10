import { HttpResponse, http } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BangumiClient, EnvPersonalTokenProvider } from '../src/api/client.js';
import { openCollectionDb } from '../src/db/open.js';
import { extractDrawerStaff, getPersonWorksGraph } from '../src/person-graph.js';
import { getSubjectDrawerDetail } from '../src/web/lib/server/dashboard.js';

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe('Cross-anime Staff / CV relation graph & drawer integration (MSW)', () => {
  it('deduplicates multi-role staff and prioritizes key creative roles in SubjectDrawer', () => {
    const staff = extractDrawerStaff([
      { id: 3001, name: '吉成曜', type: 1, relation: '原画', eps: '3' },
      { id: 1001, name: '斎藤圭一郎', type: 1, relation: '分镜', eps: '1, 28' },
      { id: 1001, name: '斎藤圭一郎', type: 1, relation: '导演', eps: '' },
      { id: 2001, name: '鈴木智尋', type: 1, relation: '系列构成', eps: '' },
      { id: 4001, name: 'MADHOUSE', type: 2, relation: '动画制作', eps: '' }
    ]);

    expect(staff).toHaveLength(4);
    expect(staff[0]?.id).toBe(1001);
    expect(staff[0]?.roles).toEqual(['导演', '分镜']);
    expect(staff[0]?.primaryCategory).toBe('监督/导演');
    expect(staff[1]?.primaryCategory).toBe('系列构成/脚本');
    expect(staff[2]?.primaryCategory).toBe('原画');
    expect(staff[3]?.primaryCategory).toBe('动画制作');
  });

  it('aggregates Staff + CV anime works, hydrates high-score rankings, and computes personal collection intersection', async () => {
    const db = openCollectionDb(':memory:');
    try {
      // User has collected Frieren (#400602, rated 10) and Bocchi (#328609, rated 9)
      const ins = db.prepare(
        `INSERT INTO collection (
           subject_id, subject_type, type, rate, ep_status, updated_at,
           subject_name, subject_name_cn, subject_score, subject_rank, subject_date
         ) VALUES (?, 2, ?, ?, ?, '2026-11-14T10:00:00Z', ?, ?, ?, ?, ?)`
      );
      ins.run(400602, 2, 10, 28, '葬送のフリーレン', '葬送的芙莉莲', 8.6, 39, '2023-09-29');
      ins.run(328609, 2, 9, 12, 'ぼっち・ざ・ろっく！', '孤独摇滚！', 8.4, 85, '2022-10-08');

      server.use(
        // Drawer endpoints for #400602
        http.get('https://api.bgm.tv/v0/subjects/400602', () =>
          HttpResponse.json({
            id: 400602,
            type: 2,
            name: '葬送のフリーレン',
            name_cn: '葬送的芙莉莲',
            summary: '',
            nsfw: false,
            rating: { score: 8.6, rank: 39 }
          })
        ),
        http.get('https://api.bgm.tv/v0/episodes', () =>
          HttpResponse.json({ total: 0, limit: 100, offset: 0, data: [] })
        ),
        http.get('https://api.bgm.tv/v0/subjects/400602/persons', () =>
          HttpResponse.json([
            { id: 35886, name: '斎藤圭一郎', type: 1, relation: '导演', eps: '' },
            { id: 35886, name: '斎藤圭一郎', type: 1, relation: '分镜', eps: '1' }
          ])
        ),
        http.get('https://api.bgm.tv/v0/subjects/400602/characters', () =>
          HttpResponse.json([
            {
              id: 11001,
              name: 'フリーレン',
              type: 1,
              relation: '主角',
              actors: [{ id: 17265, name: '種﨑敦美' }]
            }
          ])
        ),
        http.get('https://api.bgm.tv/v0/subjects/400602/subjects', () => HttpResponse.json([])),

        // Person graph endpoints for #35886 (Keiichiro Saito)
        http.get('https://api.bgm.tv/v0/persons/35886', () =>
          HttpResponse.json({
            id: 35886,
            name: '斎藤圭一郎',
            type: 1,
            career: ['producer'],
            summary: '日本动画导演、原画师',
            infobox: [{ key: '简体中文名', value: '斋藤圭一郎' }],
            stat: { comments: 80, collects: 1600 }
          })
        ),
        http.get('https://api.bgm.tv/v0/persons/35886/subjects', () =>
          HttpResponse.json([
            {
              id: 400602,
              type: 2,
              staff: '导演',
              eps: '',
              name: '葬送のフリーレン',
              name_cn: '葬送的芙莉莲'
            },
            {
              id: 328609,
              type: 2,
              staff: '导演',
              eps: '',
              name: 'ぼっち・ざ・ろっく！',
              name_cn: '孤独摇滚！'
            },
            {
              id: 326895,
              type: 2,
              staff: '分镜',
              eps: '8',
              name: 'Sonny Boy',
              name_cn: '漂流少年'
            },
            {
              id: 900001,
              type: 3, // Music -> excluded from anime filmography
              staff: '作词',
              eps: '',
              name: 'OST',
              name_cn: '原声集'
            }
          ])
        ),
        http.get('https://api.bgm.tv/v0/persons/35886/characters', () => HttpResponse.json([])),
        // Online score hydration for uncollected Sonny Boy (#326895)
        http.get('https://api.bgm.tv/v0/subjects/326895', () =>
          HttpResponse.json({
            id: 326895,
            type: 2,
            name: 'Sonny Boy',
            name_cn: '漂流少年',
            summary: '',
            nsfw: false,
            platform: 'TV',
            date: '2021-07-15',
            rating: { score: 8.1, rank: 210 },
            collection: { collect: 25000 }
          })
        )
      );

      const client = new BangumiClient({
        tokenProvider: new EnvPersonalTokenProvider(''),
        cacheDb: db,
        minIntervalMs: 0
      });

      const drawer = await getSubjectDrawerDetail(db, client, 400602);
      expect(drawer?.staff[0]?.id).toBe(35886);
      expect(drawer?.staff[0]?.roles).toEqual(['导演', '分镜']);
      expect(drawer?.characters[0]?.actors[0]).toEqual({ id: 17265, name: '種﨑敦美' });

      const graph = await getPersonWorksGraph(db, client, 35886);
      expect(graph).not.toBeNull();
      expect(graph?.person.nameCn).toBe('斋藤圭一郎');
      expect(graph?.stats.totalAnimeWorks).toBe(3);
      expect(graph?.stats.collectedCount).toBe(2);
      expect(graph?.stats.highScoreCount).toBe(3);
      expect(graph?.stats.myAvgRate).toBe(9.5);

      // Sorted by score descending: 8.6 (#400602) -> 8.4 (#328609) -> 8.1 (#326895)
      expect(graph?.works.map((w) => w.subjectId)).toEqual([400602, 328609, 326895]);
      expect(graph?.works[0]?.myCollectionLabel).toBe('看过');
      expect(graph?.works[0]?.myRate).toBe(10);
      expect(graph?.works[2]?.score).toBe(8.1);
      expect(graph?.works[2]?.myCollectionType).toBeNull();
    } finally {
      db.close();
    }
  });
});
