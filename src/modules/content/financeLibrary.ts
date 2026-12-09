import { existsSync } from 'node:fs';
import path from 'node:path';

export type ReelSceneVisualEffect = 'none' | 'rain' | 'money_rise' | 'sparkle' | 'alert_pulse';

export interface FinanceSceneCatalogItem {
  id: string;
  num: number;
  labelBn: string;
  labelEn: string;
  category: string;
  defaultEffect: ReelSceneVisualEffect;
  keywords: string[];
}

export const BUILT_IN_FINANCE_SCENES: readonly FinanceSceneCatalogItem[] = [
  {
    id: 'fin-01',
    num: 1,
    labelBn: 'ব্যাংক কাউন্টার ও লাইন',
    labelEn: 'Bank Counter & Queue',
    category: 'Banking',
    defaultEffect: 'none',
    keywords: ['ব্যাংক', 'লাইন', 'কাউন্টার', 'একাউন্ট', 'অ্যাকাউন্ট', 'শাখা', 'bank', 'queue', 'teller', 'branch', 'deposit'],
  },
  {
    id: 'fin-02',
    num: 2,
    labelBn: 'টাকা জমানো / সেভিংস জার',
    labelEn: 'Savings Jar & Coins',
    category: 'Savings',
    defaultEffect: 'money_rise',
    keywords: ['টাকা জমানো', 'জমা', 'জমানো', 'সঞ্চয়', 'সঞ্চয়', 'সেভিংস', 'জার', 'খুচরা', 'save', 'saving', 'savings', 'jar', 'coins'],
  },
  {
    id: 'fin-03',
    num: 3,
    labelBn: 'FDR ও নিরাপদ ভল্ট',
    labelEn: 'FDR & Bank Vault',
    category: 'Banking',
    defaultEffect: 'sparkle',
    keywords: ['এফডিআর', 'ডিপিএস', 'ভল্ট', 'ফিক্সড', 'ডিপোজিট', 'ব্যাংকে রাখ', 'fdr', 'dps', 'vault', 'fixed deposit', 'safe'],
  },
  {
    id: 'fin-04',
    num: 4,
    labelBn: 'আর্থিক ক্ষতি ও লোকসান',
    labelEn: 'Financial Loss & Crash',
    category: 'Risk',
    defaultEffect: 'alert_pulse',
    keywords: ['ক্ষতি', 'লস', 'লোকসান', 'হ্রাস', 'কমে', 'ডুবে', 'বিপদ', 'ঝুঁকি', 'loss', 'lose', 'crash', 'down', 'risk', 'deficit'],
  },
  {
    id: 'fin-05',
    num: 5,
    labelBn: 'বড় আর্থিক লাভ ও প্রফিট',
    labelEn: 'Profit & Wealth Growth',
    category: 'Growth',
    defaultEffect: 'money_rise',
    keywords: ['লাভ', 'প্রফিট', 'বেশি', 'তিনগুণ', 'দ্বিগুণ', 'রিটার্ন', 'roi', 'সাফল্য', 'profit', 'gain', 'growth', 'win', 'return'],
  },
  {
    id: 'fin-06',
    num: 6,
    labelBn: 'গ্যাজেট বনাম সঞ্চয়',
    labelEn: 'Gadget vs Savings Balance',
    category: 'Smart Choice',
    defaultEffect: 'sparkle',
    keywords: ['গ্যাজেট', 'ফোন', 'মোবাইল', 'আইফোন', 'ল্যাপটপ', 'শখ', 'লাক্সারি', 'দামি', 'gadget', 'phone', 'laptop', 'luxury', 'vs'],
  },
  {
    id: 'fin-07',
    num: 7,
    labelBn: '৫০-৩০-২০ স্মার্ট বাজেট',
    labelEn: '50-30-20 Smart Budget',
    category: 'Budgeting',
    defaultEffect: 'sparkle',
    keywords: ['বাজেট', '৫০', '৩০', '২০', 'হিসাব', 'ভাগ', 'আয়', 'আয়', 'স্মার্ট ফাইন্যান্স', 'budget', '50/30/20', 'calculator', 'allocate'],
  },
  {
    id: 'fin-08',
    num: 8,
    labelBn: 'প্রবাসী রেমিট্যান্স ও পরিবার',
    labelEn: 'Expat Remittance Transfer',
    category: 'Expat',
    defaultEffect: 'money_rise',
    keywords: ['প্রবাসী', 'রেমিট্যান্স', 'বিদেশ', 'দেশে পাঠানো', 'পরিবারে পাঠানো', 'ডলার', 'expat', 'remittance', 'abroad', 'foreign', 'send money'],
  },
  {
    id: 'fin-09',
    num: 9,
    labelBn: 'স্টুডেন্ট ইনকাম ও ফ্রিল্যান্সিং',
    labelEn: 'Student Freelance Income',
    category: 'Career',
    defaultEffect: 'money_rise',
    keywords: ['স্টুডেন্ট', 'ছাত্র', 'পড়াশোনা', 'পড়াশোনা', 'ফ্রিল্যান্সিং', 'আউটসোর্সিং', 'পার্টটাইম', 'student', 'freelance', 'campus', 'earn'],
  },
  {
    id: 'fin-10',
    num: 10,
    labelBn: 'গ্রীন ফাইন্যান্স ও দীর্ঘমেয়াদী সম্পদ',
    labelEn: 'Green Finance Wealth Tree',
    category: 'Investing',
    defaultEffect: 'sparkle',
    keywords: ['গ্রীন', 'গ্রিন', 'দীর্ঘমেয়াদী', 'দীর্ঘমেয়াদী', 'পরিবেশ', 'টেকসই', 'গাছ', 'green', 'sustainable', 'long term', 'tree'],
  },
  {
    id: 'fin-11',
    num: 11,
    labelBn: 'খাম ও লকড সেভিংস প্ল্যান',
    labelEn: 'Locked Envelope Savings',
    category: 'Savings',
    defaultEffect: 'none',
    keywords: ['লক', 'প্ল্যান', 'খাম', 'প্রতি মাসে', 'মাসিক', 'নিয়ম', 'নিয়ম', 'lock', 'envelope', 'monthly', 'plan'],
  },
  {
    id: 'fin-12',
    num: 12,
    labelBn: 'প্রফেশনাল বিজনেসম্যান স্ট্র্যাটেজি',
    labelEn: 'Businessman Strategy Board',
    category: 'Business',
    defaultEffect: 'sparkle',
    keywords: ['বিজনেসম্যান', 'প্রফেশনাল', 'উদ্যোক্তা', 'কর্পোরেট', 'সিদ্ধান্ত', 'স্ট্র্যাটেজি', 'businessman', 'strategy', 'executive', 'entrepreneur'],
  },
  {
    id: 'fin-13',
    num: 13,
    labelBn: 'ক্রেডিট কার্ড ও ঋণের ফাঁদ',
    labelEn: 'Debt & Credit Card Warning',
    category: 'Risk',
    defaultEffect: 'alert_pulse',
    keywords: ['ঋণ', 'ধার', 'ক্রেডিট কার্ড', 'সুদ', 'ইএমআই', 'emi', 'ফাঁদ', 'সতর্ক', 'debt', 'loan', 'credit card', 'interest', 'trap'],
  },
  {
    id: 'fin-14',
    num: 14,
    labelBn: 'জরুরি ফান্ড ও সুরক্ষা শিল্ড',
    labelEn: 'Emergency Fund Shield',
    category: 'Protection',
    defaultEffect: 'sparkle',
    keywords: ['জরুরি', 'ইমার্জেন্সি', 'বিপদ', 'সুরক্ষা', 'হাসপাতাল', 'চিকিৎসা', 'ফান্ড', 'emergency', 'fund', 'shield', 'medical', 'safety'],
  },
  {
    id: 'fin-15',
    num: 15,
    labelBn: 'স্বর্ণ / গোল্ড বিনিয়োগ',
    labelEn: 'Gold Bullion Reserve',
    category: 'Investing',
    defaultEffect: 'sparkle',
    keywords: ['সোনা', 'স্বর্ণ', 'গোল্ড', 'মুদ্রাস্ফীতি', 'gold', 'bullion', 'inflation', 'reserve'],
  },
  {
    id: 'fin-16',
    num: 16,
    labelBn: 'জমি, বাড়ি ও রিয়েল এস্টেট',
    labelEn: 'Real Estate & Home Equity',
    category: 'Assets',
    defaultEffect: 'money_rise',
    keywords: ['জমি', 'বাড়ি', 'বাড়ি', 'ফ্ল্যাট', 'রিয়েল এস্টেট', 'প্রপার্টি', 'ভাড়া', 'real estate', 'house', 'property', 'land'],
  },
  {
    id: 'fin-17',
    num: 17,
    labelBn: 'মাসিক খরচ ট্র্যাকিং অ্যাপ',
    labelEn: 'Expense Tracking App',
    category: 'Budgeting',
    defaultEffect: 'none',
    keywords: ['খরচ', 'ট্র্যাক', 'হিসাব রাখ', 'ব্যয়', 'ব্যয়', 'অ্যাপ', 'তালিকা', 'expense', 'track', 'spending', 'audit'],
  },
  {
    id: 'fin-18',
    num: 18,
    labelBn: 'শেয়ার বাজার ও স্টক মার্কেট',
    labelEn: 'Stock Market Investing',
    category: 'Investing',
    defaultEffect: 'sparkle',
    keywords: ['শেয়ার', 'শেয়ার', 'স্টক', 'মিউচুয়াল', 'বিনিয়োগ', 'বিনিয়োগ', 'মার্কেট', 'stock', 'share', 'market', 'invest', 'mutual fund'],
  },
  {
    id: 'fin-19',
    num: 19,
    labelBn: 'ক্ষুদ্র ব্যবসা ও দোকান শুরু',
    labelEn: 'Small Business Shopfront',
    category: 'Business',
    defaultEffect: 'money_rise',
    keywords: ['ক্ষুদ্র ব্যবসা', 'দোকান', 'বিক্রি', 'পুঁজি', 'মূলধন', 'ব্যবসা শুরু', 'shop', 'small business', 'store', 'capital'],
  },
  {
    id: 'fin-20',
    num: 20,
    labelBn: 'অবসর ও পেনশন পরিকল্পনা',
    labelEn: 'Retirement Pension Plan',
    category: 'Planning',
    defaultEffect: 'none',
    keywords: ['অবসর', 'পেনশন', 'বয়স', 'ভবিষ্যৎ', 'বৃদ্ধ', 'retire', 'retirement', 'pension', 'senior'],
  },
  {
    id: 'fin-21',
    num: 21,
    labelBn: 'পরিবারের আর্থিক নিরাপত্তা',
    labelEn: 'Family Protection Umbrella',
    category: 'Protection',
    defaultEffect: 'none',
    keywords: ['পরিবার', 'সন্তান', 'নিরাপত্তা', 'বীমা', 'ইন্স্যুরেন্স', 'family', 'insurance', 'protect', 'home'],
  },
  {
    id: 'fin-22',
    num: 22,
    labelBn: 'অপ্রয়োজনীয় শপিং বনাম সঞ্চয়',
    labelEn: 'Skip Impulse Buying',
    category: 'Smart Choice',
    defaultEffect: 'alert_pulse',
    keywords: ['শপিং', 'অপচয়', 'অপচয়', 'অপ্রয়োজনীয়', 'অপ্রয়োজনীয়', 'কেনাকাটা', 'ডিসকাউন্ট', 'অফার', 'shopping', 'impulse', 'waste'],
  },
  {
    id: 'fin-23',
    num: 23,
    labelBn: 'স্কিল ও শিক্ষা বিনিয়োগ',
    labelEn: 'Skill & Education ROI',
    category: 'Career',
    defaultEffect: 'sparkle',
    keywords: ['স্কিল', 'দক্ষতা', 'কোর্স', 'শেখা', 'শিক্ষা', 'বই', 'যোগ্যতা', 'skill', 'course', 'learn', 'education', 'upskill'],
  },
  {
    id: 'fin-24',
    num: 24,
    labelBn: 'ডিজিটাল ও মোবাইল ব্যাংকিং',
    labelEn: 'Mobile Wallet & MFS',
    category: 'Banking',
    defaultEffect: 'sparkle',
    keywords: ['বিকাশ', 'নগদ', 'রকেট', 'মোবাইল ব্যাংকিং', 'অনলাইন পেমেন্ট', 'বিল', 'ট্রান্সফার', 'mfs', 'wallet', 'transfer', 'digital'],
  },
  {
    id: 'fin-25',
    num: 25,
    labelBn: 'ট্যাক্স ও রিটার্ন সেভিংস',
    labelEn: 'Tax Planning & Compliance',
    category: 'Planning',
    defaultEffect: 'none',
    keywords: ['ট্যাক্স', 'আয়কর', 'আয়কর', 'কর', 'রিটার্ন', 'ছাড়', 'tax', 'vat', 'return', 'compliance'],
  },
  {
    id: 'fin-26',
    num: 26,
    labelBn: 'বিদেশ যাত্রা ও ট্রাভেল বাজেট',
    labelEn: 'Travel & Migration Fund',
    category: 'Planning',
    defaultEffect: 'none',
    keywords: ['ভ্রমণ', 'ট্যুর', 'পাসপোর্ট', 'ভিসা', 'টিকেট', 'ট্রাভেল', 'travel', 'visa', 'flight', 'passport'],
  },
  {
    id: 'fin-27',
    num: 27,
    labelBn: 'লক্ষ্য ও বড় টার্গেট পূরণ',
    labelEn: 'Target Goal Bullseye',
    category: 'Goals',
    defaultEffect: 'sparkle',
    keywords: ['লক্ষ্য', 'টার্গেট', 'গোল', 'স্বপ্ন', 'পূরণ', 'সফল', 'goal', 'target', 'milestone', 'bullseye'],
  },
  {
    id: 'fin-28',
    num: 28,
    labelBn: 'প্যাসিভ ইনকাম ও নিয়মিত আয়',
    labelEn: 'Passive Cashflow Clock',
    category: 'Growth',
    defaultEffect: 'money_rise',
    keywords: ['প্যাসিভ', 'ঘুমিয়ে', 'ঘুমিয়ে', 'নিয়মিত আয়', 'নিয়মিত আয়', 'ডিভিডেন্ড', 'রয়্যালটি', 'passive', 'cashflow', 'dividend', 'recurring'],
  },
  {
    id: 'fin-29',
    num: 29,
    labelBn: 'বৃষ্টি ও দুর্দিনের ছাতা ফান্ড',
    labelEn: 'Rainy Day Umbrella Fund',
    category: 'Protection',
    defaultEffect: 'rain',
    keywords: ['বৃষ্টি', 'মেঘ', 'দুর্দিন', 'ঝড়', 'ছাতা', 'কঠিন সময়', 'কঠিন সময়', 'rain', 'rainy', 'storm', 'umbrella', 'cloud'],
  },
  {
    id: 'fin-30',
    num: 30,
    labelBn: 'সময় ও কম্পাউন্ডিং জাদু',
    labelEn: 'Compound Interest Time Curve',
    category: 'Investing',
    defaultEffect: 'money_rise',
    keywords: ['কম্পাউন্ড', 'চক্রবৃদ্ধি', 'সময়', 'সময়', 'বছর', 'ধৈর্য', 'compound', 'compounding', 'time', 'years', 'snowball'],
  },
] as const;

export const VALID_SCENE_EFFECTS = new Set<ReelSceneVisualEffect>([
  'none',
  'rain',
  'money_rise',
  'sparkle',
  'alert_pulse',
]);

export function isBuiltInFinanceSceneId(val?: string | null): boolean {
  return Boolean(val && /^fin-(0[1-9]|[12]\d|30)$/.test(val.trim()));
}

export function getFinanceSceneCatalogItem(id?: string | null): FinanceSceneCatalogItem | undefined {
  if (!id) return undefined;
  return BUILT_IN_FINANCE_SCENES.find((s) => s.id === id.trim());
}

export function resolveFinanceSceneAssetPath(id?: string | null): string | undefined {
  if (!isBuiltInFinanceSceneId(id)) return undefined;
  const p = path.resolve(process.cwd(), 'assets', 'finance-scenes', `${id!.trim()}.png`);
  return existsSync(p) ? p : undefined;
}

export function buildFinanceScenePromptCatalog(): string {
  return BUILT_IN_FINANCE_SCENES.map(
    (s) => `${s.id} (${s.labelEn} / ${s.labelBn}, defaultEffect:${s.defaultEffect})`,
  ).join('\n');
}

/**
 * Matches a voiceover sentence to the most fitting built-in Finance Scene Visual & Effect,
 * rotating unused entries when multiple scenes compete so adjacent scenes stay visually varied.
 */
export function matchFinanceSceneForText(
  text: string,
  sceneIndex = 0,
  alreadyUsed?: Set<string>,
): { sceneVisualId: string; visualEffect: ReelSceneVisualEffect } {
  const lower = (text || '').toLowerCase();
  let best: FinanceSceneCatalogItem | undefined;
  let bestScore = 0;

  for (const item of BUILT_IN_FINANCE_SCENES) {
    let score = 0;
    for (const kw of item.keywords) {
      if (lower.includes(kw.toLowerCase())) {
        score += kw.length >= 4 ? 3 : 2;
      }
    }
    if (score > 0 && alreadyUsed?.has(item.id)) {
      score -= 1.5;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  if (!best) {
    const fallbackPool = BUILT_IN_FINANCE_SCENES;
    const candidate =
      fallbackPool.find((c, idx) => idx >= sceneIndex % fallbackPool.length && !alreadyUsed?.has(c.id)) ||
      fallbackPool[sceneIndex % fallbackPool.length];
    best = candidate;
  }

  alreadyUsed?.add(best.id);
  return {
    sceneVisualId: best.id,
    visualEffect: best.defaultEffect,
  };
}
