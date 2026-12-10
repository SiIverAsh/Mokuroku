import type Database from 'better-sqlite3';
import type {
  BangumiClient,
  BangumiRelatedPerson,
  BangumiSubjectDetail
} from './api/client.js';
import {
  COLLECTION_TYPE_NAMES,
  getSubjectTypeLabel,
  normalizePlatformLabel
} from './db/constants.js';
import { readApiCache } from './db/open.js';
import { extractWikiV0Metadata } from './search.js';

export type StaffRoleCategory =
  | '监督/导演'
  | '系列构成/脚本'
  | '分镜/演出'
  | '人设/作监'
  | '原画'
  | '音乐/音响'
  | '原作'
  | '动画制作'
  | '声优'
  | '其他制作';

export interface DrawerStaffItem {
  id: number;
  name: string;
  type: number;
  roles: string[];
  primaryCategory: StaffRoleCategory;
  eps: string;
  priority: number;
}

export interface PersonWorkItem {
  subjectId: number;
  subjectType: number;
  typeLabel: string;
  platformLabel: string;
  name: string;
  nameCn: string;
  date: string | null;
  score: number | null;
  rank: number | null;
  favTotal: number;
  roles: string[];
  categories: StaffRoleCategory[];
  characters: Array<{
    id: number;
    name: string;
    relation: string;
  }>;
  eps: string;
  myCollectionType: number | null;
  myCollectionLabel: string | null;
  myRate: number;
  myEpStatus: number;
  rolePriority: number;
}

export interface PersonWorksGraph {
  person: {
    id: number;
    name: string;
    nameCn: string;
    aliases: string[];
    career: string[];
    summary: string;
    collects: number;
  };
  stats: {
    totalAnimeWorks: number;
    collectedCount: number;
    highScoreCount: number;
    myAvgRate: number | null;
    categoryCounts: Array<{ category: StaffRoleCategory; count: number }>;
  };
  works: PersonWorkItem[];
}

const ROLE_RULES: Array<{
  pattern: RegExp;
  category: StaffRoleCategory;
  priority: number;
}> = [
  { pattern: /^(?:总?导演|总?监督|副导演|副监督|系列导演|首席导演)$/, category: '监督/导演', priority: 1 },
  { pattern: /^(?:系列构成|脚本|编剧|剧本)$/, category: '系列构成/脚本', priority: 2 },
  { pattern: /^(?:原作|人物原案|角色原案|故事原案)$/, category: '原作', priority: 3 },
  {
    pattern: /^(?:人物设定|角色设计|总作画监督|作画监督|动作作画监督|主动画师|机械设定|道具设计)$/,
    category: '人设/作监',
    priority: 4
  },
  { pattern: /^(?:分镜|演出|OP\s*分镜.*|ED\s*分镜.*)$/i, category: '分镜/演出', priority: 5 },
  { pattern: /^(?:原画|第二原画|第一原画|关键帧|补间动画)$/, category: '原画', priority: 6 },
  {
    pattern: /^(?:音乐|音响监督|主题歌.*|插入歌.*|配乐)$/i,
    category: '音乐/音响',
    priority: 7
  },
  { pattern: /^(?:动画制作|制作|製作)$/, category: '动画制作', priority: 8 },
  { pattern: /^(?:声优|CV|主角|配角|客串)$/i, category: '声优', priority: 4 }
];

export function classifyStaffRole(rawRole: string): {
  category: StaffRoleCategory;
  priority: number;
} {
  const role = rawRole.trim();
  for (const rule of ROLE_RULES) {
    if (rule.pattern.test(role)) {
      return { category: rule.category, priority: rule.priority };
    }
  }
  if (role.includes('音乐') || role.includes('音响') || role.includes('歌')) {
    return { category: '音乐/音响', priority: 7 };
  }
  if (
    role.includes('动作导演') ||
    role.includes('作画监督') ||
    role.includes('人物设定') ||
    role.includes('角色设计')
  ) {
    return { category: '人设/作监', priority: 4 };
  }
  if (
    (role.includes('导演') || role.includes('监督')) &&
    !/(?:3D|CG|摄影|美术|色彩|音响|音乐|作画|动作)/i.test(role)
  ) {
    return { category: '监督/导演', priority: 1 };
  }
  if (role.includes('脚本') || role.includes('构成')) {
    return { category: '系列构成/脚本', priority: 2 };
  }
  if (role.includes('原案') || role.includes('原作')) {
    return { category: '原作', priority: 3 };
  }
  if (role.includes('分镜') || role.includes('演出')) {
    return { category: '分镜/演出', priority: 5 };
  }
  if (role.includes('原画')) {
    return { category: '原画', priority: 6 };
  }
  return { category: '其他制作', priority: 12 };
}

/**
 * 聚合与去重单部番剧的演职员列表，按核心创作职能优先级排序供 SubjectDrawer 紧凑展示。
 */
export function extractDrawerStaff(
  persons: BangumiRelatedPerson[] | undefined,
  maxItems = 32
): DrawerStaffItem[] {
  if (!Array.isArray(persons) || persons.length === 0) return [];

  const byPerson = new Map<
    number,
    {
      id: number;
      name: string;
      type: number;
      roleEntries: Array<{ role: string; priority: number; category: StaffRoleCategory }>;
      epsList: string[];
    }
  >();

  for (const p of persons) {
    if (!p?.id || !p.name) continue;
    const role = (p.relation ?? '').trim() || '制作';
    const { category, priority } = classifyStaffRole(role);

    let entry = byPerson.get(p.id);
    if (!entry) {
      entry = {
        id: p.id,
        name: p.name.trim(),
        type: p.type ?? 1,
        roleEntries: [],
        epsList: []
      };
      byPerson.set(p.id, entry);
    }

    if (!entry.roleEntries.some((r) => r.role === role)) {
      entry.roleEntries.push({ role, priority, category });
    }
    if (p.eps && p.eps.trim() && !entry.epsList.includes(p.eps.trim())) {
      entry.epsList.push(p.eps.trim());
    }
  }

  const items: DrawerStaffItem[] = [];
  for (const v of byPerson.values()) {
    v.roleEntries.sort((a, b) => a.priority - b.priority);
    const top = v.roleEntries[0];
    items.push({
      id: v.id,
      name: v.name,
      type: v.type,
      roles: v.roleEntries.map((r) => r.role),
      primaryCategory: top?.category ?? '其他制作',
      eps: v.epsList.join('; '),
      priority: top?.priority ?? 12
    });
  }

  items.sort((a, b) => a.priority - b.priority || a.id - b.id);
  return items.slice(0, maxItems);
}

interface CachedSubjectSnapshot {
  score: number | null;
  rank: number | null;
  date: string | null;
  platform: string;
  favTotal: number;
}

function buildLocalSubjectSnapshotIndex(
  collectionDb: Database.Database
): Map<number, CachedSubjectSnapshot> {
  const index = new Map<number, CachedSubjectSnapshot>();

  const ingestDetail = (s: BangumiSubjectDetail | undefined) => {
    if (!s || typeof s.id !== 'number') return;
    const score =
      typeof s.rating?.score === 'number' && s.rating.score > 0 ? s.rating.score : null;
    const rank = typeof s.rating?.rank === 'number' && s.rating.rank > 0 ? s.rating.rank : null;
    const fav = s.collection
      ? (s.collection.wish ?? 0) +
        (s.collection.collect ?? 0) +
        (s.collection.doing ?? 0) +
        (s.collection.on_hold ?? 0) +
        (s.collection.dropped ?? 0)
      : 0;

    const prev = index.get(s.id);
    index.set(s.id, {
      score: score ?? prev?.score ?? null,
      rank: rank ?? prev?.rank ?? null,
      date: s.date ?? prev?.date ?? null,
      platform: s.platform ?? prev?.platform ?? '',
      favTotal: Math.max(fav, prev?.favTotal ?? 0)
    });
  };

  const cacheRows = collectionDb
    .prepare(
      `SELECT cache_key, payload_json
       FROM api_cache
       WHERE cache_key LIKE 'subject:%'
          OR cache_key LIKE 'browse:%'
          OR cache_key LIKE 'search:%'`
    )
    .all() as Array<{ cache_key: string; payload_json: string }>;

  for (const row of cacheRows) {
    try {
      const parsed = JSON.parse(row.payload_json) as
        | BangumiSubjectDetail
        | { data?: BangumiSubjectDetail[] };
      if (row.cache_key.startsWith('subject:')) {
        ingestDetail(parsed as BangumiSubjectDetail);
      } else if (Array.isArray((parsed as { data?: BangumiSubjectDetail[] }).data)) {
        for (const item of (parsed as { data: BangumiSubjectDetail[] }).data) {
          ingestDetail(item);
        }
      }
    } catch {
      // ignore malformed cache rows
    }
  }

  const calRows = collectionDb
    .prepare('SELECT subject_id, air_date, score, rank FROM calendar_cache')
    .all() as Array<{
    subject_id: number;
    air_date: string | null;
    score: number | null;
    rank: number | null;
  }>;

  for (const c of calRows) {
    if (!index.has(c.subject_id)) {
      index.set(c.subject_id, {
        score: c.score && c.score > 0 ? c.score : null,
        rank: c.rank && c.rank > 0 ? c.rank : null,
        date: c.air_date,
        platform: 'TV',
        favTotal: 0
      });
    }
  }

  return index;
}

/**
 * 构建跨番剧 Staff / CV 作品关联图谱，合并制作职位与配音角色，计算与个人收藏的交集并补齐高分信息。
 */
export async function getPersonWorksGraph(
  collectionDb: Database.Database,
  client: BangumiClient,
  personId: number,
  options?: {
    hydrateLimit?: number;
    forceRefresh?: boolean;
  }
): Promise<PersonWorksGraph | null> {
  const forceRefresh = options?.forceRefresh ?? false;
  const hydrateLimit = options?.hydrateLimit ?? 16;

  let personDetail;
  try {
    personDetail = await client.getPerson(personId, { forceRefresh });
  } catch {
    return null;
  }

  const [staffSubjects, voicedChars] = await Promise.all([
    client.getPersonSubjects(personId, { forceRefresh }).catch(() => []),
    client.getPersonCharacters(personId, { forceRefresh }).catch(() => [])
  ]);

  const { aliases: personAliases, grouped: personInfobox } = extractWikiV0Metadata(
    personDetail.infobox ?? undefined,
    [personDetail.name]
  );
  const cnEntry = personInfobox.find(
    (row) => row.key === '简体中文名' || row.key === '中文名'
  );
  const personNameCn = cnEntry?.values[0] ?? '';

  const collectionRows = collectionDb
    .prepare(
      `SELECT subject_id, type, rate, ep_status, subject_date, subject_score,
              subject_rank, subject_total, subject_platform
       FROM collection`
    )
    .all() as Array<{
    subject_id: number;
    type: number;
    rate: number;
    ep_status: number;
    subject_date: string | null;
    subject_score: number | null;
    subject_rank: number | null;
    subject_total: number;
    subject_platform: string;
  }>;

  const colMap = new Map(collectionRows.map((r) => [r.subject_id, r]));
  const snapshotMap = buildLocalSubjectSnapshotIndex(collectionDb);

  interface WorkAcc {
    subjectId: number;
    subjectType: number;
    name: string;
    nameCn: string;
    roles: string[];
    categories: Set<StaffRoleCategory>;
    characters: Array<{ id: number; name: string; relation: string }>;
    eps: string[];
    bestPriority: number;
  }

  const workMap = new Map<number, WorkAcc>();

  for (const s of staffSubjects) {
    if (s.type !== 2) continue;
    let acc = workMap.get(s.id);
    if (!acc) {
      acc = {
        subjectId: s.id,
        subjectType: s.type,
        name: s.name ?? '',
        nameCn: s.name_cn ?? '',
        roles: [],
        categories: new Set(),
        characters: [],
        eps: [],
        bestPriority: 99
      };
      workMap.set(s.id, acc);
    }

    const role = (s.staff ?? '').trim() || '制作';
    if (!acc.roles.includes(role)) acc.roles.push(role);
    const { category, priority } = classifyStaffRole(role);
    acc.categories.add(category);
    acc.bestPriority = Math.min(acc.bestPriority, priority);
    if (s.eps && s.eps.trim() && !acc.eps.includes(s.eps.trim())) {
      acc.eps.push(s.eps.trim());
    }
  }

  for (const ch of voicedChars) {
    if (ch.subject_type !== 2) continue;
    let acc = workMap.get(ch.subject_id);
    if (!acc) {
      acc = {
        subjectId: ch.subject_id,
        subjectType: ch.subject_type,
        name: ch.subject_name ?? '',
        nameCn: ch.subject_name_cn ?? '',
        roles: [],
        categories: new Set(),
        characters: [],
        eps: [],
        bestPriority: 99
      };
      workMap.set(ch.subject_id, acc);
    }

    const rel = (ch.staff ?? '').trim() || '声优';
    const cvPriority = rel === '主角' ? 2 : rel === '配角' ? 4 : 6;
    acc.categories.add('声优');
    acc.bestPriority = Math.min(acc.bestPriority, cvPriority);
    if (!acc.characters.some((c) => c.id === ch.id)) {
      acc.characters.push({
        id: ch.id,
        name: ch.name ?? '',
        relation: rel
      });
    }
  }

  // Select top uncached works (collected missing score first, then core creative/lead roles) to hydrate online score/date
  if (hydrateLimit > 0) {
    const needHydrate = Array.from(workMap.values())
      .filter((w) => {
        const col = colMap.get(w.subjectId);
        const snap = snapshotMap.get(w.subjectId);
        const hasScore = (col?.subject_score && col.subject_score > 0) || (snap?.score && snap.score > 0);
        return !hasScore;
      })
      .sort((a, b) => {
        const aCol = colMap.has(a.subjectId) ? 0 : 1;
        const bCol = colMap.has(b.subjectId) ? 0 : 1;
        const aBreadth = a.roles.length + a.characters.length;
        const bBreadth = b.roles.length + b.characters.length;
        return (
          aCol - bCol ||
          a.bestPriority - b.bestPriority ||
          bBreadth - aBreadth ||
          b.subjectId - a.subjectId
        );
      })
      .slice(0, hydrateLimit);

    for (const target of needHydrate) {
      const detail = await client.getSubject(target.subjectId).catch(() => null);
      if (!detail) break; // stop hydrating immediately if offline to keep UI snappy
      const fav = detail.collection
        ? (detail.collection.wish ?? 0) +
          (detail.collection.collect ?? 0) +
          (detail.collection.doing ?? 0) +
          (detail.collection.on_hold ?? 0) +
          (detail.collection.dropped ?? 0)
        : 0;
      snapshotMap.set(detail.id, {
        score:
          typeof detail.rating?.score === 'number' && detail.rating.score > 0
            ? detail.rating.score
            : null,
        rank:
          typeof detail.rating?.rank === 'number' && detail.rating.rank > 0
            ? detail.rating.rank
            : null,
        date: detail.date ?? null,
        platform: detail.platform ?? '',
        favTotal: fav
      });
    }
  }

  const works: PersonWorkItem[] = [];
  const categoryCountMap = new Map<StaffRoleCategory, number>();
  let collectedCount = 0;
  let highScoreCount = 0;
  let myRateSum = 0;
  let myRateCnt = 0;

  for (const acc of workMap.values()) {
    const col = colMap.get(acc.subjectId);
    const snap = snapshotMap.get(acc.subjectId);

    const score =
      (snap?.score && snap.score > 0 ? snap.score : null) ??
      (col?.subject_score && col.subject_score > 0 ? col.subject_score : null);
    const rank =
      (snap?.rank && snap.rank > 0 ? snap.rank : null) ??
      (col?.subject_rank && col.subject_rank > 0 ? col.subject_rank : null);
    const date = snap?.date ?? col?.subject_date ?? null;
    const platformLabel =
      normalizePlatformLabel(snap?.platform || col?.subject_platform || '', acc.subjectType) ||
      'TV';
    const favTotal = Math.max(snap?.favTotal ?? 0, col?.subject_total ?? 0);

    const displayRoles = [...acc.roles];
    if (acc.characters.length > 0) {
      const charSummary = acc.characters
        .slice(0, 3)
        .map((c) => `CV: ${c.name}${c.relation && c.relation !== '声优' ? ` (${c.relation})` : ''}`)
        .join(' / ');
      displayRoles.push(charSummary);
    }

    const categories = Array.from(acc.categories);
    for (const cat of categories) {
      categoryCountMap.set(cat, (categoryCountMap.get(cat) ?? 0) + 1);
    }

    if (col) {
      collectedCount += 1;
      if (col.rate >= 1 && col.rate <= 10) {
        myRateSum += col.rate;
        myRateCnt += 1;
      }
    }
    if (score !== null && score >= 7.5) {
      highScoreCount += 1;
    }

    works.push({
      subjectId: acc.subjectId,
      subjectType: acc.subjectType,
      typeLabel: getSubjectTypeLabel(acc.subjectType),
      platformLabel,
      name: acc.name,
      nameCn: acc.nameCn,
      date,
      score,
      rank,
      favTotal,
      roles: displayRoles,
      categories,
      characters: acc.characters,
      eps: acc.eps.join('; '),
      myCollectionType: col?.type ?? null,
      myCollectionLabel: col ? (COLLECTION_TYPE_NAMES[col.type] ?? '已收藏') : null,
      myRate: col?.rate ?? 0,
      myEpStatus: col?.ep_status ?? 0,
      rolePriority: acc.bestPriority
    });
  }

  // Sort: high score first -> rank asc -> collected items -> core creative role -> newer subjectId
  works.sort((a, b) => {
    const scoreDiff = (b.score ?? -1) - (a.score ?? -1);
    if (scoreDiff !== 0) return scoreDiff;
    if (a.rank !== null && b.rank !== null && a.rank !== b.rank) return a.rank - b.rank;
    const aCol = a.myCollectionType !== null ? 1 : 0;
    const bCol = b.myCollectionType !== null ? 1 : 0;
    if (aCol !== bCol) return bCol - aCol;
    if (a.rolePriority !== b.rolePriority) return a.rolePriority - b.rolePriority;
    return b.subjectId - a.subjectId;
  });

  const categoryCounts = Array.from(categoryCountMap.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);

  return {
    person: {
      id: personDetail.id,
      name: personDetail.name,
      nameCn: personNameCn,
      aliases: personAliases,
      career: personDetail.career ?? [],
      summary: personDetail.summary ?? '',
      collects: personDetail.stat?.collects ?? 0
    },
    stats: {
      totalAnimeWorks: works.length,
      collectedCount,
      highScoreCount,
      myAvgRate: myRateCnt > 0 ? Number((myRateSum / myRateCnt).toFixed(2)) : null,
      categoryCounts
    },
    works
  };
}
