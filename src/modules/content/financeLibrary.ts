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
  {
    id: 'fin-31',
    num: 31,
    labelBn: 'বেতন ও মাসিক স্যালারি',
    labelEn: 'Salary & Monthly Paycheck',
    category: 'Income',
    defaultEffect: 'money_rise',
    keywords: ['বেতন', 'স্যালারি', 'মাসিক আয়', 'মাসিক আয়', 'চাকরি', 'পেমেন্ট', 'মাইনে', 'salary', 'paycheck', 'payroll', 'wage', 'monthly pay'],
  },
  {
    id: 'fin-32',
    num: 32,
    labelBn: 'কার্ড ও ডিজিটাল এটিএম',
    labelEn: 'ATM Card & Cash Withdraw',
    category: 'Banking',
    defaultEffect: 'none',
    keywords: ['এটিএম', 'ডেবিট কার্ড', 'কার্ড', 'টাকা তোলা', 'বুট', 'ক্যাশ', 'atm', 'debit card', 'withdraw', 'cash', 'card'],
  },
  {
    id: 'fin-33',
    num: 33,
    labelBn: 'অটোমেটিক অটো-সেভ প্ল্যান',
    labelEn: 'Auto-Save Recurring Transfer',
    category: 'Savings',
    defaultEffect: 'money_rise',
    keywords: ['অটো সেভ', 'স্বয়ংক্রিয় সঞ্চয়', 'স্বয়ংক্রিয় সঞ্চয়', 'অটোমেটিক', 'ডিপোজিট', 'auto save', 'recurring', 'automatic', 'habit'],
  },
  {
    id: 'fin-34',
    num: 34,
    labelBn: 'সঞ্চয়পত্র ও সরকারি বন্ড',
    labelEn: 'Government Savings Bond',
    category: 'Investing',
    defaultEffect: 'sparkle',
    keywords: ['সঞ্চয়পত্র', 'সঞ্চয়পত্র', 'বন্ড', 'সরকারি', 'ট্রেজারি', 'মুনাফা', 'sanchayapatra', 'bond', 'treasury', 'government'],
  },
  {
    id: 'fin-35',
    num: 35,
    labelBn: 'বৈদেশিক মুদ্রা ও ডলার',
    labelEn: 'USD & Forex Reserve',
    category: 'Expat',
    defaultEffect: 'money_rise',
    keywords: ['ডলার', 'বৈদেশিক মুদ্রা', 'ফরেক্স', 'ইউরো', 'রিয়াল', 'রিয়াল', 'এক্সচেঞ্জ', 'dollar', 'usd', 'forex', 'currency', 'exchange'],
  },
  {
    id: 'fin-36',
    num: 36,
    labelBn: 'মুদ্রাস্ফীতি ও মূল্যবৃদ্ধি',
    labelEn: 'Inflation & Price Hike',
    category: 'Risk',
    defaultEffect: 'alert_pulse',
    keywords: ['মুদ্রাস্ফীতি', 'মূল্যবৃদ্ধি', 'দাম বাড়া', 'দাম বৃদ্ধি', 'বাজারদর', 'টাকার মান', 'inflation', 'price hike', 'cost of living'],
  },
  {
    id: 'fin-37',
    num: 37,
    labelBn: 'স্ক্যাম ও অনলাইন প্রতারণা',
    labelEn: 'Online Scam & Fraud Alert',
    category: 'Risk',
    defaultEffect: 'alert_pulse',
    keywords: ['স্ক্যাম', 'প্রতারণা', 'ফ্রড', 'হ্যাক', 'লোভ', 'ভুয়া', 'ভুয়া', 'ফাঁদ', 'scam', 'fraud', 'phishing', 'fake'],
  },
  {
    id: 'fin-38',
    num: 38,
    labelBn: 'পিন ও অ্যাকাউন্ট নিরাপত্তা',
    labelEn: '2FA & Account Security',
    category: 'Protection',
    defaultEffect: 'sparkle',
    keywords: ['পিন', 'পাসওয়ার্ড', 'পাসওয়ার্ড', 'ওটিপি', 'সিকিউরিটি', 'নিরাপদ', 'তালা', 'pin', 'otp', '2fa', 'security', 'password', 'lock'],
  },
  {
    id: 'fin-39',
    num: 39,
    labelBn: 'স্মার্ট বিল পেমেন্ট ও রিসিপ্ট',
    labelEn: 'Bill Payment & Receipt',
    category: 'Budgeting',
    defaultEffect: 'none',
    keywords: ['বিল', 'রিসিপ্ট', 'রসিদ', 'পরিশোধ', 'পেমেন্ট', 'পে বিল', 'bill', 'receipt', 'paid', 'invoice'],
  },
  {
    id: 'fin-40',
    num: 40,
    labelBn: 'বিদ্যুৎ ও ইউটিলিটি সাশ্রয়',
    labelEn: 'Electricity & Utility Saving',
    category: 'Smart Choice',
    defaultEffect: 'sparkle',
    keywords: ['বিদ্যুৎ', 'কারেন্ট', 'বিল কমানো', 'গ্যাস', 'পানি', 'সাশ্রয়', 'সাশ্রয়', 'electricity', 'utility', 'energy', 'power bill'],
  },
  {
    id: 'fin-41',
    num: 41,
    labelBn: 'বাসা ভাড়া ও হাউজিং খরচ',
    labelEn: 'Rent & Housing Cost',
    category: 'Budgeting',
    defaultEffect: 'none',
    keywords: ['বাসা ভাড়া', 'বাসা ভাড়া', 'ভাড়া', 'ভাড়া', 'ফ্ল্যাট', 'হাউজিং', 'হোম', 'rent', 'housing', 'apartment', 'lease'],
  },
  {
    id: 'fin-42',
    num: 42,
    labelBn: 'সদাইপাতি ও বাজারের তালিকা',
    labelEn: 'Grocery List & Smart Shopping',
    category: 'Budgeting',
    defaultEffect: 'none',
    keywords: ['বাজার', 'সদাই', 'গ্রোসারি', 'তালিকা', 'লিস্ট', 'চাল ডাল', 'সুপারশপ', 'grocery', 'shopping list', 'cart', 'supermarket'],
  },
  {
    id: 'fin-43',
    num: 43,
    labelBn: 'গাড়ি বনাম পাবলিক ট্রান্সপোর্ট',
    labelEn: 'Commute & Transport Cost',
    category: 'Smart Choice',
    defaultEffect: 'none',
    keywords: ['গাড়ি', 'গাড়ি', 'বাস', 'মেট্রো', 'যাতায়াত', 'যাতায়াত', 'ভাড়া', 'তেল', 'commute', 'transport', 'bus', 'car', 'ride'],
  },
  {
    id: 'fin-44',
    num: 44,
    labelBn: 'স্বাস্থ্য বীমা ও চিকিৎসা ফান্ড',
    labelEn: 'Health Insurance & Medical',
    category: 'Protection',
    defaultEffect: 'sparkle',
    keywords: ['স্বাস্থ্য', 'বীমা', 'ইন্স্যুরেন্স', 'ডাক্তার', 'ওষুধ', 'হাসপাতাল', 'চিকিৎসা', 'health insurance', 'medical', 'clinic', 'doctor'],
  },
  {
    id: 'fin-45',
    num: 45,
    labelBn: 'ঋণমুক্ত জীবন ও শৃঙ্খল মুক্তি',
    labelEn: 'Debt-Free Chain Break',
    category: 'Goals',
    defaultEffect: 'sparkle',
    keywords: ['ঋণমুক্ত', 'ঋণ শোধ', 'মুক্তি', 'দায়মুক্ত', 'দায়মুক্ত', 'কার্জ', 'debt free', 'pay off', 'freedom'],
  },
  {
    id: 'fin-46',
    num: 46,
    labelBn: 'সুদ ও লোনের ইএমআই হিসাব',
    labelEn: 'Loan Calculator & EMI',
    category: 'Risk',
    defaultEffect: 'alert_pulse',
    keywords: ['সুদ', 'লোন', 'কিস্তি', 'ইএমআই', 'হিসাব', 'চক্রবৃদ্ধি সুদ', 'loan', 'emi', 'interest rate', 'calculator', 'installment'],
  },
  {
    id: 'fin-47',
    num: 47,
    labelBn: 'পার্টনারশিপ ও যৌথ ব্যবসা',
    labelEn: 'Business Partnership Handshake',
    category: 'Business',
    defaultEffect: 'sparkle',
    keywords: ['পার্টনার', 'অংশীদার', 'যৌথ ব্যবসা', 'চুক্তি', 'শেয়ার', 'সমন্বয়', 'partner', 'partnership', 'deal', 'co-founder', 'joint'],
  },
  {
    id: 'fin-48',
    num: 48,
    labelBn: 'ই-কমার্স ও অনলাইন শপ',
    labelEn: 'E-Commerce & Online Store',
    category: 'Business',
    defaultEffect: 'money_rise',
    keywords: ['ই-কমার্স', 'ইকমার্স', 'অনলাইন ব্যবসা', 'শপ', 'অর্ডার', 'ডেলিভারি', 'পণ্য', 'ecommerce', 'online store', 'shop', 'sell online'],
  },
  {
    id: 'fin-49',
    num: 49,
    labelBn: 'বৈচিত্র্যময় পোর্টফোলিও ভাগ',
    labelEn: 'Diversified Portfolio Pie',
    category: 'Investing',
    defaultEffect: 'sparkle',
    keywords: ['পোর্টফোলিও', 'বৈচিত্র্য', 'ভাগ করা', 'অ্যাসেট', 'ডাইভার্সিফাই', 'portfolio', 'diversify', 'pie chart', 'asset allocation'],
  },
  {
    id: 'fin-50',
    num: 50,
    labelBn: 'নতুন চাকরি ও পদোন্নতি বোনাস',
    labelEn: 'Job Offer & Promotion',
    category: 'Career',
    defaultEffect: 'sparkle',
    keywords: ['চাকরি', 'প্রমোশন', 'পদোন্নতি', 'বোনাস', 'ইনক্রিমেন্ট', 'ইন্টারভিউ', 'job offer', 'promotion', 'bonus', 'hired', 'career'],
  },
  {
    id: 'fin-51',
    num: 51,
    labelBn: 'সন্তানের উচ্চশিক্ষা ফান্ড',
    labelEn: 'Child Education Fund',
    category: 'Planning',
    defaultEffect: 'sparkle',
    keywords: ['উচ্চশিক্ষা', 'ভার্সিটি', 'স্কুল', 'কলেজ', 'সন্তানের পড়াশোনা', 'স্কলারশিপ', 'education fund', 'university', 'tuition', 'college'],
  },
  {
    id: 'fin-52',
    num: 52,
    labelBn: 'বিবাহ ও অনুষ্ঠানের বাজেট',
    labelEn: 'Wedding & Event Budget',
    category: 'Planning',
    defaultEffect: 'none',
    keywords: ['বিয়ে', 'বিয়ে', 'বিবাহ', 'অনুষ্ঠান', 'দাওয়াত', 'উৎসব', 'ঈদ', 'wedding', 'event', 'celebration', 'ceremony'],
  },
  {
    id: 'fin-53',
    num: 53,
    labelBn: 'দান, যাকাত ও সামাজিক অবদান',
    labelEn: 'Charity & Zakat Giving',
    category: 'Lifestyle',
    defaultEffect: 'sparkle',
    keywords: ['দান', 'যাকাত', 'সদকা', 'সাহায্য', 'অনুদান', 'মানবতা', 'গরীব', 'charity', 'zakat', 'donate', 'giving', 'help'],
  },
  {
    id: 'fin-54',
    num: 54,
    labelBn: 'কৃষি ও অ্যাগ্রো ব্যবসা বিনিয়োগ',
    labelEn: 'Agri-Tech & Farm Investment',
    category: 'Business',
    defaultEffect: 'money_rise',
    keywords: ['কৃষি', 'খামার', 'অ্যাগ্রো', 'চাষ', 'ফসল', 'গ্রাম', 'গাছ', 'agro', 'farm', 'agriculture', 'harvest', 'crop'],
  },
  {
    id: 'fin-55',
    num: 55,
    labelBn: 'ক্লায়েন্ট ইনভয়েস ও পেমেন্ট',
    labelEn: 'Invoice & Freelance Payout',
    category: 'Career',
    defaultEffect: 'money_rise',
    keywords: ['ইনভয়েস', 'ইনভয়েস', 'ক্লায়েন্ট', 'ক্লায়েন্ট', 'বিলিং', 'প্রজেক্ট', 'পেমেন্ট পাওয়া', 'invoice', 'payout', 'client', 'freelancer'],
  },
  {
    id: 'fin-56',
    num: 56,
    labelBn: 'নতুন আইডিয়া ও ক্রিয়েটিভিটি',
    labelEn: 'Bright Idea Lightbulb',
    category: 'General',
    defaultEffect: 'sparkle',
    keywords: ['আইডিয়া', 'আইডিয়া', 'বুদ্ধি', 'চিন্তা', 'সৃজনশীল', 'উদ্ভাবন', 'ধারণা', 'idea', 'lightbulb', 'creative', 'innovation', 'tip'],
  },
  {
    id: 'fin-57',
    num: 57,
    labelBn: 'সময়ের মূল্য ও টাইম ম্যানেজমেন্ট',
    labelEn: 'Clock & Time Management',
    category: 'Productivity',
    defaultEffect: 'none',
    keywords: ['সময়', 'সময়', 'ঘড়ি', 'ঘড়ি', 'রুটিন', 'দেরি', 'তাড়াতাড়ি', 'টাইম', 'clock', 'time', 'schedule', 'deadline', 'hour'],
  },
  {
    id: 'fin-58',
    num: 58,
    labelBn: 'গুরুত্বপূর্ণ ঘোষণা ও মাইক',
    labelEn: 'Megaphone Announcement',
    category: 'General',
    defaultEffect: 'sparkle',
    keywords: ['ঘোষণা', 'খবর', 'মাইক', 'জানুন', 'ব্রেকিং', 'গুরুত্বপূর্ণ', 'বার্তা', 'announcement', 'news', 'megaphone', 'broadcast', 'alert'],
  },
  {
    id: 'fin-59',
    num: 59,
    labelBn: 'ভুল সিদ্ধান্ত বনাম সঠিক পথ',
    labelEn: 'Crossroads Decision Sign',
    category: 'Mindset',
    defaultEffect: 'none',
    keywords: ['সিদ্ধান্ত', 'ভুল', 'সঠিক', 'পছন্দ', 'রাস্তা', 'পথ', 'দোটানা', 'decision', 'choice', 'right', 'wrong', 'direction'],
  },
  {
    id: 'fin-60',
    num: 60,
    labelBn: 'বিজয় ও সাফল্যের ট্রফি',
    labelEn: 'Trophy & Success Milestone',
    category: 'Goals',
    defaultEffect: 'sparkle',
    keywords: ['বিজয়', 'বিজয়', 'জয়', 'জয়', 'সাফল্য', 'ট্রফি', 'পুরস্কার', 'চ্যাম্পিয়ন', 'trophy', 'winner', 'victory', 'award', 'champion'],
  },
  {
    id: 'fin-61',
    num: 61,
    labelBn: 'টিমওয়ার্ক ও দলগত শক্তি',
    labelEn: 'Teamwork & Collaboration',
    category: 'Business',
    defaultEffect: 'sparkle',
    keywords: ['টিম', 'দল', 'টিমওয়ার্ক', 'টিমওয়ার্ক', 'সহযোগিতা', 'একসাথে', 'মিটিং', 'team', 'teamwork', 'group', 'collaboration', 'together'],
  },
  {
    id: 'fin-62',
    num: 62,
    labelBn: 'সকালের রুটিন ও শৃঙ্খলা',
    labelEn: 'Morning Habit & Discipline',
    category: 'Productivity',
    defaultEffect: 'sparkle',
    keywords: ['সকাল', 'অভ্যাস', 'শৃঙ্খলা', 'ডিসিপ্লিন', 'ঘুম থেকে', 'প্রতিদিন', 'রুটিন', 'morning', 'habit', 'routine', 'discipline'],
  },
  {
    id: 'fin-63',
    num: 63,
    labelBn: 'বই পড়া ও জ্ঞান অর্জন',
    labelEn: 'Reading Books & Knowledge',
    category: 'Education',
    defaultEffect: 'sparkle',
    keywords: ['বই', 'পড়া', 'পড়া', 'জ্ঞান', 'শিখুন', 'অধ্যয়ন', 'নোট', 'book', 'read', 'reading', 'knowledge', 'study'],
  },
  {
    id: 'fin-64',
    num: 64,
    labelBn: 'এআই ও আধুনিক প্রযুক্তি',
    labelEn: 'AI & Future Technology',
    category: 'Tech',
    defaultEffect: 'sparkle',
    keywords: ['এআই', 'আর্টিফিশিয়াল', 'প্রযুক্তি', 'রোবট', 'অটোমেশন', 'সফটওয়্যার', 'টেক', 'ai', 'artificial intelligence', 'tech', 'chip', 'future'],
  },
  {
    id: 'fin-65',
    num: 65,
    labelBn: 'ডাটা অ্যানালিটিক্স ও গ্রোথ চার্ট',
    labelEn: 'Analytics & Growth Chart',
    category: 'Tech',
    defaultEffect: 'sparkle',
    keywords: ['ডাটা', 'ডেটা', 'চার্ট', 'রিপোর্ট', 'অ্যানালিটিক্স', 'পরিসংখ্যান', 'গ্রাফ', 'analytics', 'chart', 'data', 'graph', 'metrics'],
  },
  {
    id: 'fin-66',
    num: 66,
    labelBn: 'মোবাইল আসক্তি বনাম ফোকাস',
    labelEn: 'Deep Focus vs Distraction',
    category: 'Productivity',
    defaultEffect: 'alert_pulse',
    keywords: ['ফোকাস', 'মনোযোগ', 'আসক্তি', 'সোশ্যাল মিডিয়া', 'স্ক্রিন', 'বিরতি', 'সময় নষ্ট', 'focus', 'distraction', 'screen time', 'phone habit'],
  },
  {
    id: 'fin-67',
    num: 67,
    labelBn: 'সুস্থ জীবন, ফিটনেস ও হার্ট',
    labelEn: 'Health, Fitness & Wellness',
    category: 'Lifestyle',
    defaultEffect: 'sparkle',
    keywords: ['সুস্থ', 'ব্যায়াম', 'ব্যায়াম', 'হার্ট', 'শরীর', 'ফিটনেস', 'জীবন', 'যত্ন', 'health', 'fitness', 'heart', 'wellness', 'exercise'],
  },
  {
    id: 'fin-68',
    num: 68,
    labelBn: 'সতর্কতা ও লাল সংকেত',
    labelEn: 'Warning Red Triangle',
    category: 'Risk',
    defaultEffect: 'alert_pulse',
    keywords: ['সতর্কতা', 'ভয়', 'ভয়', 'বিপদজনক', 'সাবধান', 'ভুল করবেন না', 'থামুন', 'warning', 'danger', 'caution', 'stop', 'red flag'],
  },
  {
    id: 'fin-69',
    num: 69,
    labelBn: 'সিঁড়ি বেয়ে ধাপে ধাপে উন্নতি',
    labelEn: 'Step-by-Step Progress Stairs',
    category: 'Growth',
    defaultEffect: 'money_rise',
    keywords: ['ধাপ', 'সিঁড়ি', 'সিঁড়ি', 'উন্নতি', 'এগিয়ে যাওয়া', 'এগিয়ে যাওয়া', 'ধীরে ধীরে', 'step', 'steps', 'stairs', 'progress', 'climb'],
  },
  {
    id: 'fin-70',
    num: 70,
    labelBn: 'গোপন চাবিকাঠি ও সমাধান',
    labelEn: 'Golden Key Solution',
    category: 'General',
    defaultEffect: 'sparkle',
    keywords: ['চাবি', 'চাবিকাঠি', 'রহস্য', 'সমাধান', 'উপায়', 'উপায়', 'সূত্র', 'টিপস', 'key', 'secret', 'solution', 'unlock', 'hack'],
  },
  {
    id: 'fin-71',
    num: 71,
    labelBn: 'দূরবীন ও ভবিষ্যৎ দৃষ্টি',
    labelEn: 'Vision Telescope & Forecast',
    category: 'Planning',
    defaultEffect: 'sparkle',
    keywords: ['ভবিষ্যৎ', 'দৃষ্টি', 'দূরবীন', 'ভিশন', 'পরিকল্পনা', 'সামনে', 'দূরদর্শী', 'vision', 'telescope', 'future', 'forecast'],
  },
  {
    id: 'fin-72',
    num: 72,
    labelBn: 'চেকলিস্ট ও কাজের পরিকল্পনা',
    labelEn: 'Action Checklist & Plan',
    category: 'Productivity',
    defaultEffect: 'none',
    keywords: ['চেকলিস্ট', 'তালিকা', 'টাস্ক', 'প্ল্যান', 'কাজ', 'অ্যাকশন', 'checklist', 'todo', 'tasks', 'action plan'],
  },
  {
    id: 'fin-73',
    num: 73,
    labelBn: 'তাড়াহুড়ো বনাম ধৈর্য',
    labelEn: 'Patience Hourglass & Balance',
    category: 'Mindset',
    defaultEffect: 'none',
    keywords: ['ধৈর্য', 'অপেক্ষা', 'তাড়াহুড়ো', 'তাড়াহুড়ো', 'সময় নেওয়া', 'বালুঘড়ি', 'patience', 'hourglass', 'wait', 'calm', 'long run'],
  },
  {
    id: 'fin-74',
    num: 74,
    labelBn: 'রকেট লঞ্চ ও দ্রুত গ্রোথ',
    labelEn: 'Rocket Launch Momentum',
    category: 'Growth',
    defaultEffect: 'sparkle',
    keywords: ['রকেট', 'দ্রুত', 'স্পিড', 'শুরু', 'লঞ্চ', 'বুস্ট', 'এগিয়ে', 'rocket', 'launch', 'boost', 'fast growth', 'scale'],
  },
  {
    id: 'fin-75',
    num: 75,
    labelBn: 'সঠিক উত্তর ও ভেরিফাইড',
    labelEn: 'Verified Checkmark & Proof',
    category: 'General',
    defaultEffect: 'sparkle',
    keywords: ['ভেরিফাইড', 'নিশ্চিত', 'সঠিক', 'সত্য', 'প্রমাণ', 'ঠিক', 'অ্যাপ্রুভ', 'verified', 'check', 'approved', 'correct', 'true'],
  },
  {
    id: 'fin-76',
    num: 76,
    labelBn: 'মনোযোগ দিয়ে চিন্তা করা',
    labelEn: 'Deep Thinking & Problem Solving',
    category: 'Mindset',
    defaultEffect: 'none',
    keywords: ['ভাবুন', 'চিন্তা', 'মনোযোগ', 'প্রশ্ন', 'কেন', 'বিশ্লেষণ', 'বোঝা', 'think', 'thinking', 'wonder', 'reflect', 'problem'],
  },
  {
    id: 'fin-77',
    num: 77,
    labelBn: 'শক্তিশালী নেটওয়ার্কিং ও যোগাযোগ',
    labelEn: 'Global Network Connection',
    category: 'Tech',
    defaultEffect: 'sparkle',
    keywords: ['নেটওয়ার্ক', 'নেটওয়ার্ক', 'যোগাযোগ', 'সম্পর্ক', 'কানেকশন', 'ইন্টারনেট', 'অনলাইন', 'network', 'connect', 'social', 'community'],
  },
  {
    id: 'fin-78',
    num: 78,
    labelBn: 'রিসার্চ ও সত্য যাচাই',
    labelEn: 'Magnifying Glass Research',
    category: 'General',
    defaultEffect: 'none',
    keywords: ['রিসার্চ', 'গবেষণা', 'খোঁজা', 'যাচাই', 'তদন্ত', 'পরীক্ষা', 'মিলিয়ে দেখা', 'research', 'search', 'inspect', 'verify', 'audit'],
  },
  {
    id: 'fin-79',
    num: 79,
    labelBn: 'ইতিবাচক মানসিকতা ও সূর্যোদয়',
    labelEn: 'Positive Sunrise & Hope',
    category: 'Mindset',
    defaultEffect: 'sparkle',
    keywords: ['আশা', 'ইতিবাচক', 'পজিটিভ', 'হাসি', 'সুখ', 'নতুন দিন', 'মনোবল', 'hope', 'positive', 'sunrise', 'happy', 'optimism'],
  },
  {
    id: 'fin-80',
    num: 80,
    labelBn: 'গোপন রহস্য ও প্রশ্নবোধক',
    labelEn: 'Mystery Question & Curiosity',
    category: 'General',
    defaultEffect: 'none',
    keywords: ['কেন', 'কীভাবে', 'কিভাবে', 'রহস্য', 'অজানা', 'প্রশ্ন', 'জানেন কি', 'question', 'why', 'how', 'mystery', 'secret'],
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
  return Boolean(val && /^fin-(0[1-9]|[1-7]\d|80)$/.test(val.trim()));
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

export function matchFinanceSceneStrict(
  text: string,
  sceneIndex = 0,
  alreadyUsed?: Set<string>,
): { matched: boolean; score: number; sceneVisualId: string; visualEffect: ReelSceneVisualEffect } {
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

  if (best && bestScore >= 4) {
    alreadyUsed?.add(best.id);
    return {
      matched: true,
      score: bestScore,
      sceneVisualId: best.id,
      visualEffect: best.defaultEffect,
    };
  }

  const fallback = matchFinanceSceneForText(text, sceneIndex, alreadyUsed);
  return {
    matched: false,
    score: bestScore,
    ...fallback,
  };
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
