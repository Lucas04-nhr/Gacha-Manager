import catalog from './catalog.json';

type Game = 'hk4e' | 'hkrpg' | 'nap';
type Job = { game: Game | 'hk4e_ugc'; lang: string; load: () => Promise<unknown> };
type UpstreamEntry = { game: 'nap' | 'hk4e_ugc'; lang: string; kind: 'item'; item_id: string; name: string; rank_type: string; item_type: string; type: string; icon?: string };
type ItemPayload = { source: string; entries: UpstreamEntry[] };
type ObjectData = Record<string, unknown>;
type Candidate = { id: string; name?: string; rank?: number; type: string; icon?: string; nameKey?: string };
const stores = { hk4e: 'gi', hkrpg: 'hsr', nap: 'zzz' } as const;
const languages: Record<string, string> = { 'en-us': 'en', 'zh-cn': 'zh-cn', 'zh-tw': 'zh-tw', 'de-de': 'de', 'es-es': 'es', 'fr-fr': 'fr', 'id-id': 'id', 'ja-jp': 'ja', 'ko-kr': 'ko', 'pt-pt': 'pt', 'ru-ru': 'ru', 'th-th': 'th', 'vi-vn': 'vi', 'tr-tr': 'tr', 'it-it': 'it' };
const textCodes: Record<string, string> = { en: 'EN', 'zh-cn': 'CHS', 'zh-tw': 'CHT', de: 'DE', es: 'ES', fr: 'FR', id: 'ID', ja: 'JP', ko: 'KR', pt: 'PT', ru: 'RU', th: 'TH', vi: 'VI', tr: 'TR', it: 'IT' };
const enka = 'https://raw.githubusercontent.com/EnkaNetwork/API-docs/master/store';
const dimbreath = { hk4e: 'https://gitlab.com/Dimbreath/animegamedata2/-/raw/main', hkrpg: 'https://gitlab.com/Dimbreath/turnbasedgamedata/-/raw/main', nap: 'https://git.mero.moe/Dimbreath/ZenlessData/raw/branch/master' };

// Messages are fixed text plus built-in public file names and HTTP statuses, so
// operator tooling may print them. Never put payloads or feed URLs in one.
class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstreamError';
  }
}

function fileName(url: string): string {
  return url.slice(url.lastIndexOf('/') + 1);
}
function object(value: unknown): ObjectData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UpstreamError('Invalid upstream object');
  return value as ObjectData;
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
function key(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}
function name(loc: ObjectData, hash: string | undefined): string | undefined {
  const result = hash ? text(loc[hash]) : undefined;
  return result && result !== hash ? result.replace(/\{RUBY#[^}]*\}/g, '').replace(/<\/?unbreak>/g, '') : undefined;
}
function icon(value: unknown): string | undefined {
  const path = text(value);
  if (!path) return undefined;
  if (path.startsWith('/ui/')) return `https://enka.network${path}`;
  if (/^https:\/\//.test(path)) return path;
  return undefined;
}
function napTextMap(lang: string): string {
  const code = textCodes[languages[lang] ?? ''];
  if (!code) throw new UpstreamError('No verified fallback locale');
  const suffix = code === 'CHS' ? '' : `_${code === 'JP' ? 'JA' : code === 'KR' ? 'KO' : code}`;
  return `${dimbreath.nap}/TextMap/TextMap${suffix}TemplateTb.json`;
}
function quality(value: unknown): number | undefined {
  return value === 'QUALITY_PURPLE' ? 4 : value === 'QUALITY_ORANGE' || value === 'QUALITY_ORANGE_SP' ? 5 : undefined;
}

// Preserve integer tokens beyond IEEE-754 precision, including HSR localization hashes.
export function parseUpstreamJson(input: string): unknown {
  return JSON.parse(input.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token => {
    if (/^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))) return JSON.stringify(token);
    return token;
  }));
}

async function download(url: string, limit = 1024 * 1024): Promise<unknown> {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { Accept: 'application/json' } });
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new UpstreamError(`Upstream unavailable: HTTP ${response.status} for ${fileName(url)}`); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let input = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new UpstreamError('Upstream exceeds size limit');
      input += decoder.decode(chunk.value, { stream: true });
    }
    input += decoder.decode();
    return parseUpstreamJson(input);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// Dimbreath text maps can exceed 45 MiB. Stream a flat string dictionary and
// retain only requested hashes instead of materializing the whole map in RAM.
async function downloadNames(url: string, wanted: Set<string>): Promise<ObjectData> {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new UpstreamError(`Fallback unavailable: HTTP ${response.status} for ${fileName(url)}`); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  const result: ObjectData = {};
  const remaining = new Set(wanted);
  let bytes = 0;
  let buffer = '';
  let started = false;
  let lastCharacter = '';
  function consume(input: string): void {
    if (!started && input.trim()) {
      if (!input.trimStart().startsWith('{')) throw new UpstreamError('Invalid localization map');
      started = true;
    }
    if (input.trim()) lastCharacter = input.trimEnd().slice(-1);
    buffer += input;
    // Visit each complete entry once: searching for every remaining hash per
    // chunk costs seconds of CPU on real maps and can exhaust the fetch timeout.
    let consumed = 0;
    for (const match of buffer.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*:\s*("[^"\\]*(?:\\.[^"\\]*)*")/g)) {
      consumed = match.index + match[0].length;
      const hash = match[1] ?? '';
      if (!remaining.delete(hash)) continue;
      const value: unknown = JSON.parse(match[2] ?? 'null');
      if (typeof value !== 'string') throw new UpstreamError('Invalid localization value');
      result[hash] = value;
    }
    // Keep only the incomplete entry; it may span network chunks.
    buffer = buffer.slice(consumed);
    if (buffer.length > 1024 * 1024) throw new UpstreamError('Localization entry too large');
  }
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 64 * 1024 * 1024) throw new UpstreamError('Fallback map too large');
      consume(decoder.decode(chunk.value, { stream: true }));
      if (!remaining.size) return result;
    }
    consume(decoder.decode());
    if (!started || lastCharacter !== '}') throw new UpstreamError('Truncated localization map');
    return result;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function enkaItems(game: Game, avatars: unknown, weapons: unknown, localization: unknown, lang: string): Candidate[] {
  const locale = languages[lang];
  if (!locale) throw new UpstreamError('Unsupported upstream language');
  const loc = object(object(localization)[locale]);
  const rows: Candidate[] = [];
  for (const [character, entries] of [[true, object(avatars)], [false, object(weapons)]] as const) {
    if (!Object.keys(entries).length) throw new UpstreamError('Empty processed store');
    for (const [id, value] of Object.entries(entries)) {
      if (!/^\d{1,20}$/.test(id)) continue; // GI element variants are not separate public item IDs.
      const data = object(value);
      let hash: string | undefined;
      let rank: number | undefined;
      let image: unknown;
      if (game === 'hk4e') {
        hash = key(data.NameTextMapHash);
        rank = character ? quality(data.QualityType) : typeof data.Rarity === 'number' ? data.Rarity : undefined;
        image = character ? data.SideIconName : data.Icon;
        if (!character && rank !== undefined && rank < 3) continue;
      } else if (game === 'hkrpg') {
        const reference = character ? data.AvatarName : data.EquipmentName;
        hash = reference ? key(object(reference).Hash) : undefined;
        rank = typeof data.Rarity === 'number' ? data.Rarity : undefined;
        image = character ? data.AvatarSideIconPath : data.ImagePath;
      } else {
        hash = key(character ? data.Name : data.ItemName);
        rank = typeof data.Rarity === 'number' ? data.Rarity + 1 : undefined;
        image = character ? data.Image : data.ImagePath;
      }
      if (rank !== undefined && ![3, 4, 5].includes(rank)) throw new UpstreamError('Invalid upstream rank');
      rows.push({ id, nameKey: hash, name: name(loc, hash), rank, icon: icon(image), type: character ? 'character' : game === 'hk4e' ? 'weapon' : game === 'hkrpg' ? 'light_cone' : 'w_engine' });
    }
  }
  return rows;
}

async function supplement(game: Game, lang: string, rows: Candidate[]): Promise<{ rows: Candidate[]; count: number }> {
  const missing = rows.filter(row => !row.name || row.rank === undefined || !row.icon);
  if (!missing.length) return { rows, count: 0 };
  const locale = languages[lang];
  const code = locale ? textCodes[locale] : undefined;
  if (!code) throw new UpstreamError('No verified fallback locale');
  let loc: ObjectData;
  const configs = new Map<string, ObjectData>();
  if (game === 'nap') {
    loc = await downloadNames(napTextMap(lang), new Set(missing.flatMap(row => row.nameKey ? [row.nameKey] : [])));
  } else {
    const files: Record<string, string | undefined> = game === 'hk4e' ? { character: 'ExcelBinOutput/AvatarExcelConfigData.json', weapon: 'ExcelBinOutput/WeaponExcelConfigData.json' }
      : { character: 'ExcelOutput/AvatarConfig.json', light_cone: 'ExcelOutput/EquipmentConfig.json' };
    for (const type of new Set(missing.filter(row => row.rank === undefined || !row.icon || !row.nameKey).map(row => row.type))) {
      const path = files[type];
      if (!path) throw new UpstreamError('Unknown fallback type');
      const values = await download(`${dimbreath[game]}/${path}`, 8 * 1024 * 1024);
      if (!Array.isArray(values)) throw new UpstreamError('Invalid fallback configuration');
      for (const value of values) {
        const data = object(value);
        const id = key(game === 'hk4e' ? data.id : type === 'character' ? data.AvatarID : data.EquipmentID);
        if (id) configs.set(`${type}:${id}`, data);
      }
    }
    const hashes = missing.flatMap(row => {
      const data = configs.get(`${row.type}:${row.id}`);
      const reference = data && game === 'hkrpg' ? (row.type === 'character' ? data.AvatarName : data.EquipmentName) : undefined;
      const hash = data && game === 'hk4e' ? key(data.nameTextMapHash) : reference ? key(object(reference).Hash) : row.nameKey;
      return hash ? [hash] : [];
    });
    loc = await downloadNames(`${dimbreath[game]}/TextMap/TextMap${code}.json`, new Set(hashes));
  }
  let count = 0;
  let unresolved = 0;
  const completed = rows.flatMap(row => {
    if (!missing.includes(row)) return [row];
    const data = configs.get(`${row.type}:${row.id}`);
    let hash = row.nameKey;
    let fallbackRank: number | undefined;
    let fallbackIcon: string | undefined;
    if (data && game === 'hk4e') {
      hash = key(data.nameTextMapHash) ?? hash;
      fallbackRank = row.type === 'character' ? quality(data.qualityType) : typeof data.rankLevel === 'number' ? data.rankLevel : undefined;
      const path = text(data.iconName);
      fallbackIcon = path ? `https://enka.network/ui/${path}.png` : undefined;
    } else if (data && game === 'hkrpg') {
      const ref = row.type === 'character' ? data.AvatarName : data.EquipmentName;
      hash = ref ? key(object(ref).Hash) ?? hash : hash;
      const match = text(data.Rarity)?.match(/([345])$/);
      fallbackRank = match ? Number(match[1]) : undefined;
      const path = text(row.type === 'character' ? data.AvatarSideIconPath : data.ImagePath);
      fallbackIcon = path ? `https://enka.network/ui/hsr/${path.replace(/^\/?ui\/hsr\//, '').replace(/^\//, '')}` : undefined;
    }
    const result = { ...row, name: row.name ?? name(loc, hash), rank: row.rank ?? fallbackRank, icon: row.icon ?? fallbackIcon };
    if (!result.name || result.rank === undefined || !result.icon) { unresolved += 1; return []; }
    count += 1;
    return [result];
  });
  if (unresolved) console.log(JSON.stringify({ event: 'metadata_unresolved', game, lang, items: unresolved }));
  return { rows: completed, count };
}

export function starwardItems(input: unknown, game: 'nap' | 'hk4e_ugc', lang: string): ItemPayload {
  let values: unknown;
  let source: string;
  if (game === 'nap') {
    const root = object(input);
    const data = object(root.data);
    if (root.retcode !== 0 || data.game !== 'nap' || data.lang !== lang) throw new UpstreamError('Unexpected Starward locale');
    values = data.list;
    source = `https://starward-static.scighost.com/metadata/v1/zzz/ZZZGachaInfo.nap_global.${lang}.json`;
  } else {
    if (lang !== 'zh-cn') throw new UpstreamError('Outfit source is Chinese only');
    values = input;
    source = 'https://starward-static.scighost.com/game-assets/genshin/GenshinBeyondGachaInfo.json';
  }
  if (!Array.isArray(values) || !values.length) throw new UpstreamError('Empty Starward metadata');
  const entries: UpstreamEntry[] = values.flatMap((value): UpstreamEntry[] => {
    const row = object(value);
    const id = key(game === 'nap' ? row.id : row.Id);
    if (!id || !/^\d+$/.test(id)) throw new UpstreamError('Invalid Starward ID');
    if (game === 'nap' && !/^5\d{4}$/.test(id)) return [];
    const rank = game === 'nap' ? row.rarity : row.Rank;
    if (typeof rank !== 'number' || !Number.isInteger(rank) || !(game === 'nap' ? [2, 3, 4] : [0, 1, 2, 3, 4, 5]).includes(rank)) throw new UpstreamError('Invalid Starward rank');
    const title = text(game === 'nap' ? row.name : row.Name);
    const image = icon(game === 'nap' ? row.icon : row.Icon);
    if (!title) return []; // Upstream contains unnamed/unreleased entries; never invent names.
    if (!image) throw new UpstreamError('Incomplete Starward icon');
    const type = game === 'nap' ? 'bangboo' : 'ugc_item';
    return [{ game, lang, kind: 'item', item_id: id, name: title, rank_type: String(rank), item_type: type, type, icon: image }];
  });
  if (!entries.length) throw new UpstreamError('No Starward items');
  return { source, entries };
}

// Dimbreath's obfuscated drawing field names change between game versions, so
// identify the item ID by shape. Ambiguity fails rather than risking wrong names.
// With no primary drawings any candidate maps nothing, so costumes still proceed.
function drawingIdField(rows: ObjectData[], wanted: Set<string>): string {
  const candidates = Object.keys(rows[0] ?? {}).filter(field => {
    if (/hash$/i.test(field)) return false;
    const values = rows.map(row => row[field]);
    return values.every(value => Number.isSafeInteger(value)) && new Set(values).size === rows.length;
  });
  const [field] = candidates;
  // A second candidate may be a reference column, so a match alone proves nothing.
  const ambiguous = candidates.length > 1 && candidates.some(candidate => rows.some(row => wanted.has(String(row[candidate]))));
  if (field === undefined || ambiguous) throw new UpstreamError('Unrecognized outfit ID field');
  return field;
}

// Dimbreath's ZZZ item fields are obfuscated and may be renamed, so identify them
// by agreement with every Starward Bangboo. Ambiguous IDs fail; several rank
// candidates are allowed only while they agree on each added row.
function buddyFields(rows: ObjectData[], primary: UpstreamEntry[]): { id: string; nameKey: string; ranks: string[] } {
  const fields = Object.keys(rows[0] ?? {});
  const nameKeys = fields.filter(field => rows.some(row => {
    const value = row[field];
    return typeof value === 'string' && /^Bangboo_Name_\d+$/.test(value);
  }));
  const [nameKey] = nameKeys;
  if (nameKey === undefined || nameKeys.length > 1 || !primary.length) throw new UpstreamError('Unrecognized Bangboo fields');
  const ids = fields.filter(field => primary.every(entry => rows.some(row => key(row[field]) === entry.item_id && row[nameKey] === `Bangboo_Name_${entry.item_id}`)));
  const [id] = ids;
  if (id === undefined || ids.length > 1) throw new UpstreamError('Unrecognized Bangboo fields');
  const byId = new Map(rows.flatMap(row => {
    const value = key(row[id]);
    return value && row[nameKey] === `Bangboo_Name_${value}` ? [[value, row] as const] : [];
  }));
  const ranks = fields.filter(field => primary.every(entry => byId.get(entry.item_id)?.[field] === Number(entry.rank_type)));
  if (!ranks.length) throw new UpstreamError('Unrecognized Bangboo fields');
  return { id, nameKey, ranks };
}

export function upstreamJobs(env: { UPSTREAM_SYNC_ENABLED: string; UPSTREAM_LANGUAGES: string }): Job[] {
  if (env.UPSTREAM_SYNC_ENABLED === 'false') return [];
  if (env.UPSTREAM_SYNC_ENABLED !== 'true') throw new UpstreamError('Invalid upstream switch');
  const selected: unknown = JSON.parse(env.UPSTREAM_LANGUAGES);
  if (!Array.isArray(selected) || !selected.length || selected.length > catalog.languages.length
    || selected.some(lang => typeof lang !== 'string' || !catalog.languages.includes(lang)) || new Set(selected).size !== selected.length) throw new UpstreamError('Invalid upstream languages');
  const jobs: Job[] = (Object.keys(stores) as Game[]).flatMap(game => {
    // Cache downloads only within this synchronization, never across requests.
    let store: Promise<[unknown, unknown, unknown]> | undefined;
    return selected.map((lang: string) => ({ game, lang, load: async () => {
      const base = `${enka}/${stores[game]}`;
      store ??= (async () => [await download(`${base}/avatars.json`), await download(`${base}/weapons.json`), await download(`${base}/${game === 'hkrpg' ? 'hsr' : 'locs'}.json`)] as [unknown, unknown, unknown])();
      const [avatars, weapons, loc] = await store;
      const result = await supplement(game, lang, enkaItems(game, avatars, weapons, loc, lang));
      console.log(JSON.stringify({ event: 'metadata_fallback', game, lang, items: result.count }));
      return { source: `https://github.com/EnkaNetwork/API-docs/tree/master/store/${stores[game]}`, entries: result.rows.map(row => ({ game, lang, kind: 'item', item_id: row.id,
        name: row.name, rank_type: String(game === 'nap' ? (row.rank ?? 0) - 1 : row.rank), item_type: row.type, type: row.type, icon: row.icon })) };
    } }));
  });
  const buddies = new Map<string, Promise<ItemPayload>>();
  const loadBuddies = (lang: string): Promise<ItemPayload> => {
    let pending = buddies.get(lang);
    if (!pending) {
      pending = download(`https://starward-static.scighost.com/metadata/v1/zzz/ZZZGachaInfo.nap_global.${lang}.json`).then(input => starwardItems(input, 'nap', lang));
      buddies.set(lang, pending);
    }
    return pending;
  };
  for (const lang of selected as string[]) jobs.push({ game: 'nap', lang, load: () => loadBuddies(lang) });
  // Starward lags behind new releases. Add only recruitable Bangboo it lacks, after
  // it succeeds; Dimbreath has no public icon URL, so these rows have no icon.
  let buddyTable: Promise<ObjectData[]> | undefined;
  for (const lang of selected as string[]) {
    jobs.push({ game: 'nap', lang, load: async () => {
      const primary = await loadBuddies(lang);
      buddyTable ??= download(`${dimbreath.nap}/FileCfg/ItemTemplateTb.json`, 16 * 1024 * 1024).then(input => {
        const values = Object.values(object(input));
        const [rows] = values;
        if (values.length !== 1 || !Array.isArray(rows) || !rows.length) throw new UpstreamError('Invalid Bangboo configuration');
        return rows.map(value => object(value));
      });
      const rows = await buddyTable;
      const fields = buddyFields(rows, primary.entries);
      const known = new Set(primary.entries.map(entry => entry.item_id));
      const candidates = rows.flatMap(row => {
        const id = key(row[fields.id]);
        // Recruitable Bangboo use 53xxx/54xxx; 50001 and 55xxx/56xxx are not gacha items.
        if (!id || !/^5[34]\d{3}$/.test(id) || known.has(id) || row[fields.nameKey] !== `Bangboo_Name_${id}`) return [];
        const ranks = new Set(fields.ranks.map(field => row[field]));
        const [rank] = ranks;
        if (ranks.size !== 1 || typeof rank !== 'number' || ![2, 3, 4].includes(rank)) throw new UpstreamError('Invalid Bangboo rank');
        return [{ id, rank, nameKey: `Bangboo_Name_${id}` }];
      });
      const loc = candidates.length ? await downloadNames(napTextMap(lang), new Set(candidates.map(row => row.nameKey))) : {};
      const entries: UpstreamEntry[] = candidates.flatMap(row => {
        const title = name(loc, row.nameKey);
        return title ? [{ game: 'nap', lang, kind: 'item', item_id: row.id, name: title, rank_type: String(row.rank), item_type: 'bangboo', type: 'bangboo' } as const] : [];
      });
      console.log(JSON.stringify({ event: 'metadata_fallback', game: 'nap', lang, items: entries.length }));
      if (entries.length < candidates.length) console.log(JSON.stringify({ event: 'metadata_unresolved', game: 'nap', lang, items: candidates.length - entries.length }));
      return entries.length ? { source: `${dimbreath.nap}/FileCfg/ItemTemplateTb.json`, entries } : null;
    } });
  }
  // Share only within this synchronization. A failed primary never becomes a fallback-only import.
  let outfits: Promise<ItemPayload> | undefined;
  let costumeHashes: Promise<Map<string, string>> | undefined;
  const loadOutfits = () => outfits ??= download('https://starward-static.scighost.com/game-assets/genshin/GenshinBeyondGachaInfo.json')
    .then(input => starwardItems(input, 'hk4e_ugc', 'zh-cn'));
  jobs.push({ game: 'hk4e_ugc', lang: 'zh-cn', load: loadOutfits });
  for (const lang of selected as string[]) {
    if (lang === 'zh-cn') continue;
    jobs.push({ game: 'hk4e_ugc', lang, load: async () => {
      const primary = await loadOutfits();
      costumeHashes ??= (async () => {
        const wanted = new Set(primary.entries.map(row => row.item_id));
        const hashes = new Map<string, string>();
        const configurations: { file: string; idField?: string }[] = [
          { file: 'BeyondCostumeExcelConfigData.json', idField: 'costumeId' },
          { file: 'BeyondCostumeDrawingExcelConfigData.json' },
        ];
        for (const configuration of configurations) {
          const values = await download(`${dimbreath.hk4e}/ExcelBinOutput/${configuration.file}`, 8 * 1024 * 1024);
          if (!Array.isArray(values) || !values.length) throw new UpstreamError('Invalid outfit configuration');
          const rows = values.map(value => object(value));
          const idField = configuration.idField ?? drawingIdField(rows, wanted);
          for (const row of rows) {
            const id = key(row[idField]);
            const hash = key(row.nameTextMapHash);
            if (!id) throw new UpstreamError('Unrecognized outfit ID field');
            if (!wanted.has(id) || !hash || !/^\d{1,20}$/.test(hash)) continue;
            if (hashes.has(id) && hashes.get(id) !== hash) throw new UpstreamError('Conflicting outfit name hashes');
            hashes.set(id, hash);
          }
        }
        return hashes;
      })();
      const hashes = await costumeHashes;
      const code = textCodes[languages[lang] ?? ''];
      if (!code) throw new UpstreamError('No verified fallback locale');
      const loc = hashes.size ? await downloadNames(`${dimbreath.hk4e}/TextMap/TextMap${code}.json`, new Set(hashes.values())) : {};
      const entries = primary.entries.flatMap(row => {
        const title = name(loc, hashes.get(row.item_id));
        return title ? [{ ...row, lang, name: title }] : [];
      });
      console.log(JSON.stringify({ event: 'metadata_unresolved', game: 'hk4e_ugc', lang, items: primary.entries.length - entries.length }));
      return entries.length ? { source: `${dimbreath.hk4e}/ExcelBinOutput`, entries } : null;
    } });
  }
  return jobs;
}
