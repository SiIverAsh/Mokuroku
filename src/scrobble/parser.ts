export type ParsedEpisodeKind = 'main' | 'special' | 'bonus';

export interface ParsedAnimeFilename {
  originalInput: string;
  filename: string;
  releaseGroup: string | null;
  rawTitle: string;
  candidateTitles: string[];
  season: number | null;
  episode: number | null;
  kind: ParsedEpisodeKind;
}

const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|webm|m2ts|mts|ts|mov|flv|wmv|rmvb|m4v)$/i;

const GENERIC_FOLDER_RE =
  /^(?:anime|bangumi|downloads?|videos?|media|movies?|tv|ova|oad|sp|sps|specials?|bd|bdrip|remux|season\s*\d+|s\d{1,2}|第[一二三四五六七八九十\d]+[季期]|cd\d+|disc\s*\d+|vol\.?\s*\d+)$/i;

const BONUS_BRACKET_RE =
  /^(?:NCOP|NCED|OP|ED|PV|CM|MENU|PREVIEW|TRAILER|TEASER|CREDITLESS\s*(?:OP|ED)|无字(?:幕)?(?:OP|ED)|無字(?:幕)?(?:OP|ED)|特典映像|预告)\s*\d*(?:v\d+)?$/i;

const BONUS_INLINE_RE =
  /(?:^|[\s._\-[])(?:NCOP|NCED|Creditless\s*(?:OP|ED)|Menu|PV|CM|Preview|Trailer|Teaser|无字(?:幕)?(?:OP|ED)|無字(?:幕)?(?:OP|ED)|特典映像)\s*\d*(?:v\d+)?(?=$|[\s._\-)\]])/i;

const CRC32_RE = /^[0-9A-Fa-f]{8}$/;

const TECH_BRACKET_TOKEN_RE =
  /^(?:2160p|1440p|1080p|1080i|720p|576p|480p|4k|uhd|fhd|hd|sd|bd|bdrip|blu-?ray|remux|webrip|web-?dl|web|hdtv|dvdrip|dvd|at-x|baha|b-global|bilibili|cr|crunchyroll|amzn|nf|netflix|dsnp|abema|hevc|avc|av1|vp9|x264|x265|h\.?264|h\.?265|10-?bit|8-?bit|hi10p|ma10p|yuv420p10|hdr|dv|dolby|aac(?:\d\.\d)?|flac(?:_\d)?|opus|eac3|ac3|dts(?:-hd)?|truehd|lpcm|mp3|ass(?:x\d+)?|srt|sup|pgs|chs|cht|sc|tc|jpsc|jptc|jpn|jp|gb|big5|eng|sub|dub|multi-?subs?|简繁(?:日)?(?:内封|内嵌|外挂)?(?:字幕)?|简日(?:双语)?|繁日(?:双语)?|简体|繁体|双语|内封(?:字幕)?|内嵌(?:字幕)?|外挂(?:字幕)?|字幕|招募.*|fin|end|完结?|合集|batch|v\d+)$/i;

const UNBRACKETED_TECH_TOKEN_RE =
  /^(?:2160p|1440p|1080p|1080i|720p|576p|480p|4k|uhd|fhd|bdrip|blu-?ray|remux|webrip|web-?dl|hdtv|dvdrip|at-x|baha|b-global|crunchyroll|amzn|hevc|avc|av1|vp9|x264|x265|h\.?264|h\.?265|10-?bit|8-?bit|hi10p|ma10p|yuv420p10|hdr|aac(?:\d\.\d)?|flac(?:_\d)?|opus|eac3|ac3|dts(?:-hd)?|truehd|lpcm|ass(?:x\d+)?|chs|cht|jpsc|jptc|multi-?subs?)$/i;

const CHINESE_NUM_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10
};

function parseChineseInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (trimmed === '十') return 10;
  if (trimmed.length === 2 && trimmed.startsWith('十')) {
    const tail = CHINESE_NUM_MAP[trimmed[1]];
    return tail ? 10 + tail : null;
  }
  return CHINESE_NUM_MAP[trimmed] ?? null;
}

function isTechCompositeBracket(inner: string): boolean {
  const clean = inner.trim();
  if (!clean) return true;
  if (CRC32_RE.test(clean)) return true;
  if (/^(?:19\d\d|20\d\d)$/.test(clean)) return true;

  const parts = clean
    .split(/[\s_+&,/|·]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return true;

  if (parts.every((p) => TECH_BRACKET_TOKEN_RE.test(p) || /^\d+(?:\.\d+)?fps$/i.test(p))) {
    return true;
  }
  if (/(?:1080p|720p|2160p|x264|x265|hevc|avc|webrip|web-dl|bdrip|ma10p|hi10p|内封|字幕)/i.test(clean)) {
    return true;
  }
  return false;
}

function parseBracketEpisode(inner: string): { episode: number; kind: ParsedEpisodeKind } | null {
  const clean = inner.trim();
  if (!clean) return null;

  const spMatch = /^(?:OVA|OAD|SP)\s*(\d{1,3}(?:\.\d)?)?(?:v\d+)?$/i.exec(clean);
  if (spMatch) {
    const ep = spMatch[1] ? Number(spMatch[1]) : 1;
    return { episode: ep, kind: 'special' };
  }

  const cjkEpMatch = /^第?\s*(\d{1,4}(?:\.\d)?)\s*(?:话|話|集)(?:v\d+)?$/i.exec(clean);
  if (cjkEpMatch) {
    const ep = Number(cjkEpMatch[1]);
    return {
      episode: ep,
      kind: Number.isInteger(ep) ? 'main' : 'special'
    };
  }

  const epPrefixMatch = /^(?:EP\.?|E)\s*(\d{1,4}(?:\.\d)?)(?:v\d+)?$/i.exec(clean);
  if (epPrefixMatch) {
    const ep = Number(epPrefixMatch[1]);
    return {
      episode: ep,
      kind: Number.isInteger(ep) ? 'main' : 'special'
    };
  }

  const pureNumMatch = /^(\d{1,4}(?:\.\d)?)(?:v\d+)?(?:\s*(?:END|FIN|完))?$/i.exec(clean);
  if (pureNumMatch) {
    const num = Number(pureNumMatch[1]);
    if (num === 480 || num === 576 || num === 720 || num === 1080 || num === 1440 || num === 2160) {
      return null;
    }
    if (Number.isInteger(num) && num >= 1970 && num <= 2099) {
      return null;
    }
    return {
      episode: num,
      kind: Number.isInteger(num) ? 'main' : 'special'
    };
  }

  return null;
}

function normalizeSpacedDotsOrUnderscores(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes(' ')) {
    const dotCount = (trimmed.match(/\./g) ?? []).length;
    const underCount = (trimmed.match(/_/g) ?? []).length;
    if (dotCount >= 2) {
      return trimmed.replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
    }
    if (underCount >= 2) {
      return trimmed.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }
  return trimmed.replace(/\s+/g, ' ').trim();
}

export function extractSeasonNumber(text: string): number | null {
  if (!text) return null;

  const sMatch = /(?:^|[\s._\-[])S0?(\d{1,2})(?=$|[\s._\-E\]])/i.exec(text);
  if (sMatch) return Number(sMatch[1]);

  const seasonWord = /\bSeason\s*0?(\d{1,2})\b/i.exec(text);
  if (seasonWord) return Number(seasonWord[1]);

  const ordinalSeason = /\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i.exec(text);
  if (ordinalSeason) return Number(ordinalSeason[1]);

  const cjkSeason = /第\s*([一二三四五六七八九十\d]+)\s*(?:季|期)/.exec(text);
  if (cjkSeason) {
    const n = parseChineseInt(cjkSeason[1]);
    if (n) return n;
  }

  const romanTail = /\s(II|III|IV|V)$/.exec(text.trim());
  if (romanTail) {
    const map: Record<string, number> = { II: 2, III: 3, IV: 4, V: 5 };
    return map[romanTail[1]] ?? null;
  }

  return null;
}

function cleanFolderTitle(folderName: string): string {
  let s = folderName.trim();
  // Strip leading release group in folder name e.g. "[LoliHouse] 葬送的芙莉莲"
  s = s.replace(/^\s*(?:\[[^\]]+\]|【[^】]+】)\s*/, '');
  // Strip trailing tech/year brackets
  s = s.replace(/\s*(?:\[[^\]]*\]|\([^)]*\)|【[^】]*】)\s*/g, ' ');
  return normalizeSpacedDotsOrUnderscores(s).trim();
}

function stripTrailingTechTokens(raw: string): string {
  const normalized = normalizeSpacedDotsOrUnderscores(raw);
  const tokens = normalized.split(/\s+/);
  let cutIdx = tokens.length;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i].replace(/^[-–—]+|[-–—]+$/g, '');
    if (!tok) continue;
    if (
      i >= 1 &&
      (UNBRACKETED_TECH_TOKEN_RE.test(tok) ||
        (/^(?:19\d\d|20\d\d)$/.test(tok) && i >= 2) ||
        /^(?:AAC|DDP|FLAC)\d(?:\.\d)?(?:[.-][A-Za-z0-9]+)?$/i.test(tok) ||
        /^[Hx]\.?26[45](?:-[A-Za-z0-9]+)?$/i.test(tok))
    ) {
      cutIdx = i;
      break;
    }
  }

  return tokens
    .slice(0, cutIdx)
    .join(' ')
    .replace(/[\s._\-–—]+$/, '')
    .trim();
}

function buildCandidateTitles(rawTitle: string, season: number | null): string[] {
  const seen = new Set<string>();
  const push = (val: string) => {
    const clean = val.replace(/\s+/g, ' ').trim();
    if (clean.length >= 1 && !seen.has(clean)) {
      seen.add(clean);
    }
  };

  const parts = rawTitle
    .split(/\s*(?:\/|\|)\s*/)
    .map((p) => stripTrailingTechTokens(p))
    .filter(Boolean);

  const primaryParts = parts.length > 0 ? parts : [stripTrailingTechTokens(rawTitle)].filter(Boolean);

  for (const part of primaryParts) {
    const hasExplicitSeason = extractSeasonNumber(part) !== null;
    if (season && season >= 2 && !hasExplicitSeason) {
      const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff]/.test(part);
      if (hasCjk) {
        const cnMap: Record<number, string> = { 2: '二', 3: '三', 4: '四', 5: '五' };
        if (cnMap[season]) push(`${part} 第二季`.replace('二', cnMap[season]));
        push(`${part} 第${season}期`);
      }
      push(`${part} Season ${season}`);
      push(`${part} ${season}`);
    }
    push(part);

    // Also include base title stripped of explicit season suffix as last-resort fallback
    if (hasExplicitSeason) {
      const base = part
        .replace(/\s*(?:第\s*[一二三四五六七八九十\d]+\s*(?:季|期)|Season\s*\d+|\d+(?:st|nd|rd|th)\s+Season|S0?\d+)\s*$/i, '')
        .trim();
      if (base && base !== part) {
        push(base);
      }
    }
  }

  return Array.from(seen);
}

/**
 * 解析字幕组/本地番剧文件名，精准提取番名候选集、季度、集数与正篇/SP/特典类型。
 */
export function parseAnimeFilename(inputPath: string, mediaTitle?: string): ParsedAnimeFilename {
  const originalInput = (inputPath || mediaTitle || '').trim();
  // Split directory segments on "\" or "/" that is NOT spaced bilingual " / "
  const segments = originalInput
    .split(/\\+|(?<!\s)\/(?!\s)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const rawBase = segments[segments.length - 1] ?? originalInput;
  const filename = rawBase;

  // Walk upward to find a meaningful anime folder name if basename is bare episode
  let fallbackFolderTitle = '';
  let folderSeason: number | null = null;
  for (let i = segments.length - 2; i >= 0; i--) {
    const seg = segments[i].trim();
    const sNum = extractSeasonNumber(seg);
    if (sNum && folderSeason === null) folderSeason = sNum;
    if (!GENERIC_FOLDER_RE.test(seg) && !/^[A-Za-z]:$/.test(seg)) {
      fallbackFolderTitle = cleanFolderTitle(seg);
      break;
    }
  }

  let stem = rawBase.replace(VIDEO_EXT_RE, '').trim();
  if (!stem && mediaTitle) {
    stem = mediaTitle.replace(VIDEO_EXT_RE, '').trim();
  }

  let releaseGroup: string | null = null;
  let isBonus = false;
  let bracketEpisode: { episode: number; kind: ParsedEpisodeKind } | null = null;

  // 1. Parse leading bracket block(s) — handles both "[Group] Title - 03" and "[Group][Title][03][1080p]"
  const leadingBracketMatch = /^\s*(?:\[([^\]]+)\]|【([^】]+)】)\s*/.exec(stem);
  if (leadingBracketMatch) {
    const firstTag = (leadingBracketMatch[1] ?? leadingBracketMatch[2] ?? '').trim();
    if (BONUS_BRACKET_RE.test(firstTag)) {
      isBonus = true;
    } else if (
      parseBracketEpisode(firstTag) === null &&
      !isTechCompositeBracket(firstTag)
    ) {
      releaseGroup = firstTag;
      stem = stem.slice(leadingBracketMatch[0].length).trim();
    }
  }

  // Handle pure multi-bracket fansub naming: "[Title][03][1080p][JPSC]"
  if (/^(?:\[[^\]]+\]|【[^】]+】)+$/.test(stem)) {
    const blocks: string[] = [];
    const blockRe = /\[([^\]]+)\]|【([^】]+)】/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(stem)) !== null) {
      blocks.push((m[1] ?? m[2] ?? '').trim());
    }
    const titleBlocks: string[] = [];
    for (const blk of blocks) {
      if (!blk) continue;
      if (BONUS_BRACKET_RE.test(blk)) {
        isBonus = true;
        continue;
      }
      if (bracketEpisode === null) {
        const epCandidate = parseBracketEpisode(blk);
        if (epCandidate && titleBlocks.length > 0) {
          bracketEpisode = epCandidate;
          continue;
        }
      }
      if (isTechCompositeBracket(blk)) continue;
      titleBlocks.push(blk);
    }
    stem = titleBlocks.join(' ').trim();
  } else {
    // Mixed text + brackets: "[Sakurato] Make Heroine ga Oosugiru! [05][HEVC-10bit 1080p]"
    stem = stem.replace(/\s*(?:\[([^\]]*)\]|\(([^)]*)\)|【([^】]*)】)/g, (full, b1, b2, b3) => {
      const inner = String(b1 ?? b2 ?? b3 ?? '').trim();
      if (!inner) return '';
      if (BONUS_BRACKET_RE.test(inner)) {
        isBonus = true;
        return ' ';
      }
      const epCand = parseBracketEpisode(inner);
      if (epCand && bracketEpisode === null) {
        bracketEpisode = epCand;
        return ' ';
      }
      if (isTechCompositeBracket(inner)) {
        return ' ';
      }
      // Keep non-tech subtitle/season qualifiers in parentheses e.g. "(2024)" stripped above, "(Part 2)" kept
      return ` ${inner} `;
    });
  }

  stem = stem.replace(/\s+/g, ' ').trim();

  if (BONUS_INLINE_RE.test(stem)) {
    isBonus = true;
  }

  let episode: number | null = bracketEpisode ? bracketEpisode.episode : null;
  let kind: ParsedEpisodeKind = isBonus ? 'bonus' : bracketEpisode ? bracketEpisode.kind : 'main';
  let season: number | null = null;
  let titlePart = stem;

  if (isBonus) {
    titlePart = stem
      .replace(BONUS_INLINE_RE, ' ')
      .replace(/\s+-\s*$/, '')
      .trim();
    episode = null;
    kind = 'bonus';
  } else if (episode === null) {
    // Pattern A: S01E03 / S2E12.5 (supports dot/underscore scene releases)
    const sxeMatch = /^(.*?)[\s._-]+S0?(\d{1,2})\s*E(\d{1,4}(?:\.\d)?)(?:v\d+)?(?=$|[\s._\-[(\]])/i.exec(
      stem
    );
    if (sxeMatch) {
      titlePart = sxeMatch[1];
      season = Number(sxeMatch[2]);
      episode = Number(sxeMatch[3]);
      kind = Number.isInteger(episode) ? 'main' : 'special';
    }

    // Pattern B: 第05话 / 第12集 / 第8.5話
    if (episode === null) {
      const cjkMatch = /^(.*?)[\s._-]*第\s*(\d{1,4}(?:\.\d)?)\s*(?:话|話|集)(?:v\d+)?(?=$|[\s._\-[(\]]|[^\d])/i.exec(
        stem
      );
      if (cjkMatch) {
        titlePart = cjkMatch[1];
        episode = Number(cjkMatch[2]);
        kind = Number.isInteger(episode) ? 'main' : 'special';
      }
    }

    // Pattern C: EP05 / Ep.05 / #05
    if (episode === null) {
      const epTagMatch = /^(.*?)[\s._-]+(?:EP\.?|Ep\.?|#)\s*(\d{1,4}(?:\.\d)?)(?:v\d+)?(?=$|[\s._\-[(\]])/.exec(
        stem
      );
      if (epTagMatch) {
        titlePart = epTagMatch[1];
        episode = Number(epTagMatch[2]);
        kind = Number.isInteger(episode) ? 'main' : 'special';
      }
    }

    // Pattern D: OVA / OAD / SP
    if (episode === null) {
      const spInline = /^(.*?)[\s._-]+(?:OVA|OAD|SP)\s*(\d{1,3}(?:\.\d)?)?(?:v\d+)?(?=$|[\s._\-[(\]])/i.exec(
        stem
      );
      if (spInline) {
        titlePart = spInline[1];
        episode = spInline[2] ? Number(spInline[2]) : 1;
        kind = 'special';
      }
    }

    // Pattern E: Rightmost " - 03" / " - 28v2" / " - 12.5"
    if (episode === null) {
      const dashRegex = /\s+-\s+(\d{1,4}(?:\.\d)?)(?:v\d+)?(?=$|\s+(?:END|FIN|完|-)|[\s[(])/gi;
      let lastDash: RegExpExecArray | null = null;
      let m: RegExpExecArray | null;
      while ((m = dashRegex.exec(stem)) !== null) {
        const num = Number(m[1]);
        if (num !== 720 && num !== 1080 && num !== 2160) {
          lastDash = m;
        }
      }
      if (lastDash) {
        titlePart = stem.slice(0, lastDash.index);
        episode = Number(lastDash[1]);
        kind = Number.isInteger(episode) ? 'main' : 'special';
      }
    }

    // Pattern F: Bare episode filename ("03", "E03", "03v2") -> inherit title from parent folder
    if (episode === null) {
      const bareMatch = /^(?:E|EP\.?)?\s*(\d{1,4}(?:\.\d)?)(?:v\d+)?$/i.exec(stem);
      if (bareMatch) {
        episode = Number(bareMatch[1]);
        kind = Number.isInteger(episode) ? 'main' : 'special';
        titlePart = '';
      }
    }
  }

  let cleanedTitle = stripTrailingTechTokens(titlePart);
  if (!cleanedTitle && mediaTitle && mediaTitle.trim() !== rawBase) {
    const fromMedia = parseAnimeFilename(mediaTitle.trim());
    if (fromMedia.rawTitle) {
      cleanedTitle = fromMedia.rawTitle;
      if (episode === null && fromMedia.episode !== null) {
        episode = fromMedia.episode;
        kind = fromMedia.kind;
      }
      if (season === null && fromMedia.season !== null) {
        season = fromMedia.season;
      }
    }
  }
  if (!cleanedTitle && fallbackFolderTitle) {
    cleanedTitle = fallbackFolderTitle;
  }

  if (season === null) {
    season = extractSeasonNumber(cleanedTitle) ?? folderSeason;
  }

  const candidateTitles = cleanedTitle ? buildCandidateTitles(cleanedTitle, season) : [];

  return {
    originalInput,
    filename,
    releaseGroup,
    rawTitle: cleanedTitle,
    candidateTitles,
    season,
    episode,
    kind
  };
}
