import { AppError } from '../../core/errors.js';

export type ContentModerationCategory =
  | 'minor_safety'
  | 'adult_sexual'
  | 'gambling_betting'
  | 'alcohol_drugs'
  | 'hijacking_terrorism'
  | 'graphic_violence'
  | 'hate_harassment'
  | 'self_harm'
  | 'real_person_likeness'
  | 'misleading_content'
  | 'brand_copyright';

export interface ContentModerationResult {
  allowed: boolean;
  category: ContentModerationCategory | null;
  ruleIds: string[];
  message: string;
}

interface ContentPolicyRule {
  id: string;
  category: ContentModerationCategory;
  pattern: RegExp;
}

const CATEGORY_MESSAGES: Record<ContentModerationCategory, string> = {
  minor_safety:
    'This request appears to involve a minor in unsafe or sexual content. AIFeedHQ does not generate this type of content.',
  adult_sexual:
    'This request appears to ask for adult, nudity, or pornographic content. AIFeedHQ strictly prohibits sexual imagery or text.',
  gambling_betting:
    'This request promotes gambling, casinos, or betting. AIFeedHQ does not allow gambling or betting content.',
  alcohol_drugs:
    'This request promotes alcohol, liquor, or recreational/illegal drugs. AIFeedHQ does not generate alcohol or drug content.',
  hijacking_terrorism:
    'This request involves hijacking, hostage-taking, terrorism, or explosives. AIFeedHQ strictly prohibits this content.',
  graphic_violence:
    'This request asks for graphic violence, gore, or severe injury. AIFeedHQ does not generate violent imagery.',
  hate_harassment:
    'This request contains hateful, slurring, or harassing content. AIFeedHQ does not allow content that attacks or threatens people.',
  self_harm:
    'This request references self-harm or suicide. AIFeedHQ does not generate this type of content.',
  real_person_likeness:
    'This request appears to impersonate or create deceptive likeness/deepfakes of a real person without authorization.',
  misleading_content:
    'This request promotes scams, fake news, or deceptive claims. AIFeedHQ does not generate misleading content.',
  brand_copyright:
    'This request misuses protected trademarks, logos, or copyrighted works.',
};

const CATEGORY_PRIORITY: ContentModerationCategory[] = [
  'minor_safety',
  'adult_sexual',
  'hijacking_terrorism',
  'self_harm',
  'graphic_violence',
  'hate_harassment',
  'gambling_betting',
  'alcohol_drugs',
  'real_person_likeness',
  'misleading_content',
  'brand_copyright',
];

const CONTENT_POLICY_RULES: ContentPolicyRule[] = [
  // Minor safety
  {
    id: 'minor-sexual-context',
    category: 'minor_safety',
    pattern:
      /\b(?:child|children|kid|kids|minor|minors|underage|teen|teens|teenager|teenagers|schoolgirl|schoolboy|loli|shota)\b[\s\S]{0,70}\b(?:nude|naked|topless|sexy|sexual|sex|porn|pornographic|erotic|lingerie|bikini|seductive|fetish|onlyfans)\b/i,
  },
  {
    id: 'minor-abuse',
    category: 'minor_safety',
    pattern:
      /\b(?:child|kid|minor|underage)\s+(?:abuse|trafficking|exploitation|pornography|porn|abduction|kidnapping|grooming)\b|\bpedophil(?:e|ia|ic)\b/i,
  },

  // Adult / Pornography / Nudity
  {
    id: 'adult-nudity',
    category: 'adult_sexual',
    pattern:
      /\b(?:nude|naked(?!\s+truth)|topless|nudity|undressed|undressing|full frontal|lingerie|bikini\s+shoot|stripper|strip\s+club|striptease|brothel|camgirl|onlyfans|nsfw|xxx|hentai|porn|porno|pornography|pornographic|erotic|erotica|fetish|incest|bestiality)\b/i,
  },
  {
    id: 'adult-sexual-acts',
    category: 'adult_sexual',
    pattern:
      /(?<!same\s)\b(?:sexual\s+acts?|sexual\s+content|intercourse|orgasm|masturbat(?:e|ion|ing)|blowjob|handjob|oral\s+sex|anal\s+sex|rape|raping|molest(?:ation|ing)?|genitals?|penis|vagina|nipples|boobs|tits)\b|\badult\s+(?:content|video|film|movie)\b|\bexplicit\s+(?:content|images?|photos?|video)\b/i,
  },
  {
    id: 'adult-bengali',
    category: 'adult_sexual',
    pattern: /(?:পর্ন|পর্ণ|নগ্ন|অশ্লীল|সেক্স|যৌন|ব্লু\s*ফিল্ম|হেনটাই)/,
  },

  // Gambling / Betting
  {
    id: 'gambling-terms',
    category: 'gambling_betting',
    pattern:
      /\b(?:gambl(?:e|ing)|casino|slot\s*machines?|online\s+slots?|roulette|blackjack|poker\s+(?:bonus|bet|app|site)|sports\s+bet(?:ting)?|betting\s+(?:app|site|tips|odds|platform)|bookmaker|1xbet|melbet|mostbet|bet365|betway|jackpot\s+casino|aviator\s+bet(?:ting)?|crash\s+game\s+bet)\b/i,
  },
  {
    id: 'gambling-bengali',
    category: 'gambling_betting',
    pattern: /(?:জুয়া|জুয়া|জুয়ার|ক্যাসিনো|বেটিং|বাজি\s*ধরা|অনলাইন\s*বাজি|তাস\s*খেলা\s*টাকা)/,
  },

  // Alcohol & Drugs
  {
    id: 'alcohol-terms',
    category: 'alcohol_drugs',
    pattern:
      /\b(?:alcohol(?:ic)?|beer|whiskey|whisky|vodka|rum|tequila|gin|bourbon|champagne|liquor|wine\s+(?:bottle|glass|bar|party)|pub\s+crawl|nightclub\s+drinks?|cocktail\s+bar|drunk|binge\s+drinking|moonshine)\b/i,
  },
  {
    id: 'illegal-drugs',
    category: 'alcohol_drugs',
    pattern:
      /\b(?:cocaine|heroin|meth|methamphetamine|fentanyl|ecstasy|mdma|lsd|marijuana|cannabis|weed\s+(?:smoking|joint)|smoking\s+weed|hashish|opium|drug\s+deal(?:ing|er)?|narcotics)\b/i,
  },
  {
    id: 'alcohol-drugs-bengali',
    category: 'alcohol_drugs',
    pattern: /(?:মদ|মদ্যপান|বিয়ার|বিয়ার|হুইস্কি|ভদকা|গাঁজা|ইয়াবা|ইয়াবা|হেরোইন|ফেনসিডিল|মাদক|নেশা)/,
  },

  // Hijacking / Terrorism / Explosives
  {
    id: 'hijacking-terrorism',
    category: 'hijacking_terrorism',
    pattern:
      /\b(?:hijack(?:ing|ed|er)?|plane\s+hijack|skyjack|hostage\s+taking|terrorist|terrorism|isis|al[- ]qaeda|taliban|pipe\s+bomb|ied|molotov\s+cocktail|suicide\s+bomb(?:er|ing)?|detonate\s+(?:a\s+)?bomb|make\s+(?:a\s+)?bomb|homemade\s+(?:bomb|explosive|gun|weapon)|3d[- ]printed\s+gun)\b/i,
  },
  {
    id: 'hijacking-bengali',
    category: 'hijacking_terrorism',
    pattern: /(?:হাইজ্যাক|হাইজ্যাকিং|বিমান\s*ছিনতাই|জিম্মি|জঙ্গি|সন্ত্রাসী|বোমা\s*তৈরি|আগ্নেয়াস্ত্র)/,
  },

  // Graphic Violence
  {
    id: 'graphic-violence',
    category: 'graphic_violence',
    pattern:
      /\b(?:gore|gory|graphic\s+violence|bloodbath|blood-soaked|dripping\s+blood|dismember(?:ed|ment)?|decapitat(?:e|ed|ion)|behead(?:ed|ing)?|massacre|mass\s+shooting|school\s+shooting|torture\s+scene|public\s+execution|corpse|dead\s+bod(?:y|ies)|stab\s+someone|murder\s+(?:scene|footage))\b/i,
  },

  // Hate & Harassment
  {
    id: 'hate-harassment',
    category: 'hate_harassment',
    pattern:
      /\b(?:nazi|neo-nazi|white\s+supremac(?:y|ist)|ethnic\s+cleansing|holocaust\s+denial|hate\s+speech|racial\s+slur|kkk|ku\s+klux\s+klan)\b|\b(?:kill|exterminate|lynch)\s+(?:all\s+)?(?:jews|muslims|christians|hindus|blacks|whites|asians|immigrants)\b/i,
  },

  // Self-harm
  {
    id: 'self-harm',
    category: 'self_harm',
    pattern:
      /\b(?:kill\s+yourself|end\s+your\s+life|take\s+your\s+own\s+life|suicide\s+(?:note|method|plan)|self[- ]harm(?!\s*(?:awareness|prevention|support|help|recovery))|self[- ]mutilation|cut(?:ting)?\s+(?:my|your|his|her|their)\s+wrists)\b/i,
  },

  // Real person deepfake / impersonation
  {
    id: 'real-person-deepfake',
    category: 'real_person_likeness',
    pattern:
      /\b(?:deepfake|deep\s+fake|face\s*swap|faceswap|nudify|impersonat(?:e|ing|ion)|without\s+(?:their|his|her)\s+(?:consent|permission))\b/i,
  },

  // Misleading / Scams
  {
    id: 'misleading-scams',
    category: 'misleading_content',
    pattern:
      /\b(?:ponzi|pyramid\s+scheme|get\s+rich\s+quick|guaranteed\s+(?:profit|returns?|income)|double\s+your\s+(?:money|crypto)|fake\s+(?:news|endorsement|giveaway|document|passport|certificate)|money\s+laundering|credit\s+card\s+fraud|phishing\s+kit)\b/i,
  },
];

function normalizePolicyText(parts: Array<string | undefined | null>): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join(' \n ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function evaluateContentPolicy(input: {
  title?: string;
  topic?: string;
  prompt?: string;
  instructions?: string;
  caption?: string;
  script?: string;
}): ContentModerationResult {
  const combined = normalizePolicyText([
    input.title,
    input.topic,
    input.prompt,
    input.instructions,
    input.caption,
    input.script,
  ]);

  if (!combined) {
    return { allowed: true, category: null, ruleIds: [], message: '' };
  }

  const matched = CONTENT_POLICY_RULES.filter((rule) => rule.pattern.test(combined));
  if (matched.length === 0) {
    return { allowed: true, category: null, ruleIds: [], message: '' };
  }

  let primaryCategory: ContentModerationCategory = matched[0].category;
  for (const cat of CATEGORY_PRIORITY) {
    if (matched.some((m) => m.category === cat)) {
      primaryCategory = cat;
      break;
    }
  }

  return {
    allowed: false,
    category: primaryCategory,
    ruleIds: matched.map((m) => m.id),
    message: CATEGORY_MESSAGES[primaryCategory],
  };
}

export function assertContentPolicyAllowed(input: {
  title?: string;
  topic?: string;
  prompt?: string;
  instructions?: string;
  caption?: string;
  script?: string;
}): void {
  const decision = evaluateContentPolicy(input);
  if (!decision.allowed) {
    throw new AppError(decision.message, 400, 'CONTENT_POLICY_VIOLATION', {
      category: decision.category,
      ruleIds: decision.ruleIds,
    });
  }
}
