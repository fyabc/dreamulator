import type { NamingRegion, SettlementDocument } from './settlements'

export type NameMode = 'original' | 'zh' | 'en'
type Tradition = NamingRegion['tradition']
export interface PlaceName {
  name?: string | null
  name_zh?: string | null
  tradition?: Tradition
  originalName?: string
  transcription?: string
}

// Spelling conventions for Dreamulator's invented word shapes, not a
// pronunciation dictionary for real languages. Keep recurring endings stable.
const endings: Partial<Record<Tradition, Record<string, string>>> = {
  fjord: { heim: '海姆', by: '比', sted: '斯泰德', gard: '加德', torp: '托普', hus: '胡斯', stad: '斯塔德', bo: '博', lund: '伦德', feld: '费尔德', vik: '维克' },
  valley: { aria: '阿里亚', ia: '亚', ella: '埃拉', ona: '奥纳', ena: '埃纳', ora: '奥拉', ero: '埃罗', ano: '阿诺', ino: '伊诺', esa: '埃萨' },
  reef: { loa: '洛阿', nui: '努伊', kai: '凯', moa: '莫阿', vai: '瓦伊', tua: '图阿', rua: '鲁阿', noa: '诺阿', rai: '赖', lea: '莱阿' },
  steppe: { ash: '阿什', ar: '阿尔', an: '安', ak: '阿克', un: '温', ir: '伊尔', es: '埃斯', or: '奥尔', uk: '乌克', ai: '艾' },
  grove: { wyn: '温', eth: '埃斯', en: '恩', el: '埃尔', ith: '伊斯', ais: '艾斯', iel: '伊尔', aer: '艾尔', os: '奥斯', in: '因' },
}

// Columns are a, e, i, o, u. Other letters before the onset or at
// the end of a word are pronounced separately.
const syllables: Record<string, string> = {
  '': '阿埃伊奥乌', b: '巴贝比博布', d: '达德迪多杜', f: '法费菲福富',
  g: '加格吉戈古', h: '哈赫希霍胡', j: '贾杰吉乔朱', k: '卡克基科库',
  l: '拉莱利洛卢', m: '马梅米莫穆', n: '纳内尼诺努', p: '帕佩皮波普',
  r: '拉雷里罗鲁', s: '萨塞西索苏', t: '塔特蒂托图', v: '瓦韦维沃武',
  w: '瓦韦威沃乌', y: '亚耶伊约尤', z: '扎泽齐佐祖', sh: '沙舍希绍舒',
  th: '萨瑟西索图', kh: '哈赫希霍胡', c: '卡塞西科库',
}
const finalSound: Record<string, string> = {
  b: '布', c: '克', d: '德', f: '夫', g: '格', h: '赫', j: '伊', k: '克',
  l: '尔', m: '姆', n: '恩', p: '普', r: '尔', s: '斯', t: '特', v: '夫',
  w: '乌', y: '伊', z: '兹', sh: '什', th: '斯', kh: '赫',
}

// Keep nasal finals together unless the n introduces the next syllable.
// A missing entry falls back to spelling the two sounds separately.
const finals: Record<string, Record<string, string>> = {
  an: { '': '安', b: '班', d: '丹', f: '凡', g: '甘', h: '汉', k: '坎', l: '兰', m: '曼', n: '南', p: '潘', r: '兰', s: '桑', t: '坦', v: '万', w: '万', sh: '山' },
  en: { '': '恩', b: '本', d: '登', f: '芬', g: '根', h: '亨', k: '肯', l: '伦', m: '门', n: '嫩', p: '彭', r: '伦', s: '森', t: '滕', v: '文', w: '温' },
  in: { '': '因', b: '宾', d: '丁', f: '芬', g: '金', h: '欣', k: '金', l: '林', m: '明', n: '宁', p: '平', r: '林', s: '辛', t: '廷', v: '温', w: '温' },
  on: { '': '翁', b: '邦', d: '东', f: '丰', g: '贡', h: '洪', k: '孔', l: '隆', m: '蒙', n: '农', p: '蓬', r: '龙', s: '松', t: '通', v: '冯' },
  un: { '': '温', b: '本', d: '敦', f: '丰', g: '贡', h: '洪', k: '昆', l: '伦', m: '蒙', n: '农', p: '蓬', r: '伦', s: '孙', t: '屯' },
  ai: { '': '艾', b: '拜', d: '戴', g: '盖', h: '海', k: '凯', l: '莱', m: '迈', n: '奈', p: '派', r: '赖', s: '赛', t: '泰', v: '瓦伊', w: '怀' },
  ei: { '': '埃', b: '贝', d: '代', f: '费', h: '海', k: '凯', l: '雷', m: '梅', n: '内', p: '佩', r: '雷', s: '塞', t: '泰', v: '韦', w: '魏' },
  ae: { '': '艾', c: '凯', f: '费', l: '莱', v: '韦' },
}

function soundOut(stem: string, style?: Tradition) {
  let text = ''
  const spelling = style === 'valley' ? stem.replace(/ll/g, 'l').replace(/ia$/g, 'iya') : stem
  const sounds = spelling.replace(/y(?![aeiou])/g, 'i').match(/sh|th|kh|./g) ?? []
  for (let i = 0; i < sounds.length; i++) {
    const part = sounds[i]
    const vowel = 'aeiou'.includes(part)
    const onset = vowel ? '' : part === 'j' && style === 'fjord' ? 'y' : part
    const col = 'aeiou'.indexOf(vowel ? part : sounds[i + 1])
    if (col < 0) {
      text += finalSound[part]
      continue
    }
    if (!vowel) i++
    const pair = sounds[i] + sounds[i + 1]
    const joined = finals[pair]?.[onset]
    if (joined && !(pair.endsWith('n') && /^[aeiou]$/.test(sounds[i + 2]))) {
      text += joined
      i++
      continue
    }
    text += syllables[onset][col]
  }
  return text
}

function word(text: string, style?: Tradition): string {
  const lower = text.toLowerCase()
  if (lower === 'villa' && style === 'valley') return '维拉'
  if (lower.startsWith('wai') && style === 'reef') return '怀' + soundOut(lower.slice(3), style)
  const suffixes = style && Object.prototype.hasOwnProperty.call(endings, style) && endings[style]
  if (suffixes) {
    for (const [ending, zh] of Object.entries(suffixes)) {
      if (lower.endsWith(ending)) {
        const stem = lower.slice(0, -ending.length)
        if (/^[aeiou]/.test(ending) && /[^aeiou]$/.test(stem)) break
        return soundOut(stem, style) + zh
      }
    }
  }
  return soundOut(lower, style)
}

export function transcribePlace(name: string, style?: Tradition): string {
  const [base, ...suffix] = name.split('·')
  if (!/^[a-z]+(?:[ -][a-z]+)*$/i.test(base) || /[qx]/i.test(base)) return name
  return [base.split(/[ -]/).map(w => word(w, style)).join(''), ...suffix].join('·')
}

// Readings for the Chinese settlement vocabulary. A name with an unknown
// character stays intact, so an authored name never acquires mixed scripts.
const pinyin: Record<string, string> = {
  长: 'chang', 新: 'xin', 安: 'an', 宁: 'ning', 松: 'song', 柏: 'bai', 青: 'qing', 白: 'bai',
  赤: 'chi', 金: 'jin', 玉: 'yu', 东: 'dong', 南: 'nan', 西: 'xi', 北: 'bei', 云: 'yun',
  清: 'qing', 平: 'ping', 明: 'ming', 翠: 'cui', 石: 'shi', 远: 'yuan', 望: 'wang', 永: 'yong',
  崇: 'chong', 双: 'shuang', 三: 'san', 九: 'jiu', 上: 'shang', 中: 'zhong', 广: 'guang', 锦: 'jin',
  嘉: 'jia', 荣: 'rong', 景: 'jing', 丰: 'feng', 元: 'yuan', 紫: 'zi', 丹: 'dan', 临: 'lin',
  怀: 'huai', 朝: 'chao', 春: 'chun', 秋: 'qiu', 瑞: 'rui', 天: 'tian', 昭: 'zhao', 文: 'wen',
  星: 'xing', 洛: 'luo', 延: 'yan', 和: 'he', 碧: 'bi', 苍: 'cang', 柳: 'liu', 枫: 'feng',
  荆: 'jing', 桐: 'tong', 竹: 'zhu', 桃: 'tao', 梅: 'mei', 银: 'yin', 高: 'gao', 兴: 'xing',
  建: 'jian', 隆: 'long', 福: 'fu', 庆: 'qing', 华: 'hua', 光: 'guang', 阳: 'yang', 祥: 'xiang',
  吉: 'ji', 泰: 'tai', 林: 'lin', 野: 'ye', 原: 'yuan', 月: 'yue', 风: 'feng', 霞: 'xia',
  岚: 'lan', 兰: 'lan', 沙: 'sha', 宜: 'yi', 田: 'tian', 榆: 'yu', 柘: 'zhe', 关: 'guan',
  乐: 'le', 成: 'cheng', 晖: 'hui', 鸿: 'hong', 德: 'de', 顺: 'shun', 康: 'kang', 昌: 'chang',
  榕: 'rong', 贤: 'xian', 苑: 'yuan', 遥: 'yao', 秀: 'xiu', 武: 'wu', 村: 'cun', 庄: 'zhuang',
  里: 'li', 浦: 'pu', 滨: 'bin', 津: 'jin', 湖: 'hu', 汀: 'ting', 川: 'chuan', 港: 'gang',
}

function romanize(name: string): string {
  const [base, ...suffix] = name.split('·')
  const parts = Array.from(base, char => pinyin[char])
  if (!parts.length || parts.some(part => !part)) return name
  const word = parts.map((part, i) => i && /^[aoe]/.test(part) ? "'" + part : part).join('')
  return [word[0].toUpperCase() + word.slice(1), ...suffix].join('·')
}

// Project a display copy. Never change the React Query cache, the user's
// authored spelling or the identifiers used by links and city plans.
export function displayPlace<T extends PlaceName>(site: T, mode: NameMode, style = site.tradition): T {
  const originalName = site.originalName ?? site.name?.trim()
  if (!originalName) return site
  const han = /^\p{Script=Han}/u.test(originalName)
  const transcription = han ? romanize(originalName) : transcribePlace(originalName, style)
  const zh = (typeof site.name_zh === 'string' && site.name_zh.trim()) || (han ? originalName : transcription)
  if (zh === originalName && transcription === originalName) return site
  const name = mode === 'zh' ? zh : mode === 'en' && han ? transcription : originalName
  return { ...site, name, originalName, transcription }
}

export function displaySettlements(doc: SettlementDocument, mode: NameMode): SettlementDocument {
  const regions = new Map(doc.naming?.regions?.map(r => [r.center_id, r.tradition]))
  return { ...doc, settlements: doc.settlements.map(site =>
    displayPlace(site, mode, regions.get(site.naming_center_id ?? ''))) }
}
