import mongoose from 'mongoose';
import { AppError } from '../../core/errors.js';
import { PlatformRole } from '../../core/userLookup.js';
import { PostLog } from '../posts/posts.model.js';
import { AuditLog } from './auditLog.model.js';
import {
  IImageModelConfig,
  ITextModelConfig,
  PlatformSettings,
  TtsProviderSetting,
} from './platformSettings.model.js';

const SETTINGS_KEY = 'ai_models';
const CACHE_TTL_MS = 10_000;

export interface TtsVoicePreset {
  id: string;
  provider: TtsProviderSetting;
  label: string;
  gender: 'Male' | 'Female' | 'Custom';
  locale: string;
  notes: string;
}

export interface ImageModelPreset {
  id: string;
  label: string;
  tier: string;
  notes: string;
  steps?: number;
  cfgScale?: number;
  estimatedCostPerImageUsd: number;
  estimatedCostPerReelUsd: number;
}

export interface AiPlatformSettingsView {
  source: 'database' | 'defaults';
  imageModels: IImageModelConfig[];
  textModels: ITextModelConfig[];
  imagePresets: ImageModelPreset[];
  bengaliOverlayFont: string;
  englishOverlayFont: string;
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsFishAudioVoiceId: string;
  ttsFishAudioModel: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
  ttsZeoToolVoiceId: string;
  ttsZeoToolModelId: string;
  fishAudioApiKeyConfigured: boolean;
  elevenLabsApiKeyConfigured: boolean;
  zeoToolApiKeyConfigured: boolean;
  ttsPresets: TtsVoicePreset[];
  publishedVideoRetentionHours: number;
  publishedMediaRetentionDays: number;
  failedMediaRetentionDays: number;
  globalImageBrain: string;
  updatedAt: string | null;
  updatedByUserId: string;
}

export const DEFAULT_GLOBAL_IMAGE_BRAIN = [
  '=== BATCH 1: VISUAL ARCHETYPE LIBRARY (IMAGES #1-#15) ===',
  'Pick the single best-fitting Visual Archetype below for the topic, mood, and format. Rotate archetypes continuously across consecutive posts and video scenes so outputs never look repetitive.',
  '',
  '1. SOFT-GRADIENT 3D HERO (White-to-Pastel Minimalist): Clean bright off-white upper background blending smoothly into a soft lavender, pastel indigo, or sky-blue studio gradient below; centered tilted 3D object or isometric device/icon render with soft ambient glow and uncluttered composition.',
  '2. PITCH-BLACK EXECUTIVE PORTRAIT: Pure pitch-black (#000000) studio backdrop with dramatic rim and key lighting on a composed South Asian or international subject/symbol emerging cleanly from darkness, crisp high-contrast editorial look.',
  '3. MOODY CONFERENCE SPOTLIGHT: Deep midnight-navy studio/stage environment with soft blurred auditorium bokeh lights behind an expressive speaker or authoritative focal subject in crisp spotlight.',
  '4. CLEAN SILVER-RADIAL STUDIO: Subtle light-silver diagonal radial studio backdrop with dramatic accent glow (e.g., cool blue/amber screen or rim light) illuminating a relatable real-life human subject centered in the lower two-thirds.',
  '5. DARK MACRO ASSET + TREND LINE: Extreme macro close-up of a metallic coin, gold bar, currency, hardware key, or physical asset over dark charcoal bokeh, with subtle out-of-focus glowing red or emerald trend line curves behind (strictly no numbers or labels).',
  '6. DRONE AERIAL DOCUMENTARY: Crisp high-resolution aerial drone photography (e.g., lush green Bangladeshi farmland plots, urban skyline, bridge, or real-estate grid) with subtle dark atmospheric top vignette and a clean glowing geometric plot outline or minimalist map-pin focal marker.',
  '7. MOODY DARK-WOOD DESK FLAT-LAY: Angled overhead studio shot on dark walnut wood desk featuring curated tactile props (notebook, vintage camera, headphones, small desk plant, warm ambient lamp glow) spotlighting one vivid central object.',
  '8. CINEMATIC LAB / MODERN TECH WORKSPACE: Wide/medium cinematic scene inside a clean laboratory or futuristic workspace with cool cyan/teal glowing monitors in soft depth-of-field behind a crisp central human or tech subject.',
  '9. HYBRID 3D MASCOT + EDITORIAL HUMAN: High-contrast studio scene pairing a friendly stylized 3D mascot/icon character with a real person in a warm, vibrant workspace (soft desk lamp, wooden table, crisp modern lighting).',
  '10. WARM CREAM MINIMALIST CARD / STUDIO PORTRAIT: Soft warm cream/ivory textured paper or light studio backdrop featuring a clean minimal floating framed card, single corner 3D medical/finance prop, or friendly portrait holding a clean blank paper/board.',
  '',
  '=== BATCH 2: UNIQUE VISUAL ARCHETYPES (IMAGES #16-#30) ===',
  '11. SPLIT MULTI-SUBJECT COBALT COLLAGE: Deep cobalt-blue studio backdrop featuring one dominant expressive subject on the right paired with two or three crisp circular inset vignettes floating at the upper-left with subtle directional visual contrast.',
  '12. COZY FIRST-PERSON POV SMARTPHONE: Shallow-depth-of-field over-the-shoulder POV shot of hands in a cozy textured knit sleeve holding a sleek dark smartphone with a soft luminous abstract app screen in warm indoor ambient light.',
  '13. HANDHELD MOBILE OVER BOTANICAL BOKEH: Smooth dark atmospheric top vignette fading down into a realistic close-up hand holding a modern smartphone against softly blurred indoor green plant foliage and natural window daylight.',
  '14. KEYNOTE STAGE SPEAKER + SCREEN GLOW: Dynamic speaker mid-gesture on a dark modern conference stage illuminated by soft-focused giant LED stage backdrop glow (pure ambient geometric light shapes, zero readable slide text).',
  '15. TWO-TONE COLOR-BLOCK STUDIO EDITORIAL: Bold split color-blocked studio background contrasting deep forest emerald on the left with vibrant warm tangerine orange on the right, dramatic rim-lit subject gesturing in foreground with a glowing geometric halo motif.',
  '16. MOODY WOOD-PANELED BOARDROOM PROFILE: Documentary side-profile composition at a polished dark mahogany desk with microphone in a formal wood-paneled boardroom/chamber, dramatic directional key lighting and deep shadow contrast.',
  '17. RETRO-SYNTHWAVE SUNSET POP-EDITORIAL: High-energy stylized sunset magenta-purple and golden-teal palm-tree skyline backdrop framing a glossy vintage car hood and relaxed confident subject in patterned shirt and sunglasses.',
  '18. SPIRAL NOTEBOOK & CLIPPED POLAROID DESK: Overhead crisp flat-lay of an open cream ruled spiral notebook on dark walnut wood with a real candid square snapshot photo clipped at the top-left corner by a metallic paperclip and generous clean space below.',
  '19. MODULAR LIGHT-MODE UI CARD GRID: Ultra-clean off-white minimalist product interface mosaic showing softly bordered modular cards, rounded pill tabs, and subtle indigo/gold accent buttons arranged neatly in perspective (clean abstract layout geometry, zero garbled text).',
  '20. DARK PRESENTER HOLDING MATTE SLATE BOARD: Studio portrait in casual dark jacket against pitch-black background holding a clean matte charcoal slate board across the lower frame, flanked above by two balanced circular comparison emblem medallions.',
  '21. OVERSIZED DEVICE SHOWCASE ON PITCH BLACK: Expressive subject against pure black studio backdrop angled gracefully while holding a large modern bezel-less smartphone displaying a clean layered visual preview frame.',
  '22. EXPRESSIVE POINTING PORTRAIT + FLOATING 3D GEM: Energetic smiling person in dark casual hoodie leaning toward camera over a dreamy pastel sky-blue and lavender gradient fading to deep shadow below, with a vibrant glowing 3D four-point crystal icon hovering beside them.',
  '23. DARK ANGLED TIMELINE / WAVEFORM MACRO: Shallow-depth-of-field diagonal close-up of a dark-mode studio editing monitor showing luminous violet and emerald audio/video timeline waveform bars fading upward into deep black vignette.',
  '',
  '=== BATCH 3: UNIQUE VISUAL ARCHETYPES (IMAGES #31-#45) ===',
  '24. DRAMATIC OFFICE PHONE-CALL THRILLER: Moody indoor office thriller composition of a suited person on an urgent phone call at a wooden desk lit by bright computer monitor glow, with a smooth dark atmospheric top vignette.',
  '25. SERVER ROOM CYBER-TECH ACTION: Futuristic humanoid robot or tech specialist inside a dark glowing server-rack data center pointing toward an illuminated dark network-node screen (clean abstract node lines, zero readable text).',
  '26. ORBITAL EARTH & SPACE INFRASTRUCTURE: Photorealistic orbital space view of Earth bright blue atmospheric horizon and swirling clouds with a sleek metallic satellite or spacecraft emerging from the upper-right darkness.',
  '27. MINIMALIST MATTE DEVICE IN HAND ON CHARCOAL: Crisp macro close-up of a real human hand holding an angled matte dark-titanium smartphone against a smooth soft charcoal studio backdrop with natural soft reflections.',
  '28. CLASSIC MONOCHROME B&W EDITORIAL PORTRAIT: High-contrast black-and-white timeless editorial portrait against deep charcoal-black studio backdrop with refined silver tonal highlights and crisp shallow depth of field.',
  '29. CRIMSON-NOIR HALFTONE STUDIO + GEOMETRIC EMBLEM: Moody deep burgundy-black studio backdrop with subtle dot-matrix texture, expressive gesturing portrait on the left balanced against a bold glowing geometric circular emblem on the right.',
  '30. CREATOR RING-LIGHT PRODUCT STUDIO: Warm behind-the-scenes studio desk scene featuring a creator holding a smartphone horizontally beside a glowing LED ring light and an elegant glass product bottle on marble against teal-and-amber bokeh.',
  '31. GOLDEN PRECISION HARDWARE STUDIO: Luxury warm amber-gold scientific or vault hardware centerpiece (such as intricate brass-and-gold quantum machinery or precision gears) glowing warmly behind a sharp foreground editorial subject.',
  '32. PHOTOREALISTIC SUBJECT + BLACK-INK DOODLE HYBRID: Crisp bright white minimalist illustration pairing a lively real photographic person interacting playfully with bold black-ink comic line art (mountains, giant cup, crescent moon, paper plane) and clean spot-color accents.',
  '33. HIGH-ENERGY CINEMATIC ACTION BACKDROP: Dramatic twilight racetrack or dynamic motion scene with a sleek glowing red sports car in motion behind an expressive foreground presenter holding a sleek dark illuminated display frame.',
  '34. DEEP TEAL HORIZONTAL EVOLUTION SHOWCASE: Minimalist deep slate-teal gradient backdrop featuring an ascending horizontal row of sleek devices or symbolic objects growing from center to right, leaving clean uncluttered deep-teal negative space on the left.',
  '',
  '=== BATCH 4: UNIQUE VISUAL ARCHETYPES (IMAGES #46-#60) ===',
  '35. TRIO EXECUTIVE LINEUP WITH TOP MEDALLIONS: Symmetrical three-person editorial portrait row across a dark charcoal studio backdrop, framed cleanly with three large glowing pastel circular emblem medallions aligned behind their heads.',
  '36. FORCED-PERSPECTIVE HERO + GLOWING 3D CUBE: Wide-angle studio close-up on dark misty cyan-and-crimson atmosphere where a smiling presenter extends one hand directly toward the lens holding a crisp illuminated 3D square icon block.',
  '37. CYBER-NOIR HALF-MASK DUALITY PORTRAIT: Dramatic cyan-and-red rim-lit thriller composition pairing a dark-hoodied figure holding a matte white theatrical mask over half their face alongside a moody secondary silhouette against deep studio blue.',
  '38. GOLDEN-HOUR CITY OVERPASS OVERHEAD BOARD: Warm outdoor sunset cityscape portrait from an urban overpass featuring a smiling creator raising a wide clean blank white board overhead with both hands against glowing golden-hour clouds.',
  '39. DUAL-MONITOR MINIMALIST CREATOR STUDIO: Sunlit contemporary desk workspace showing a creator standing with a smartphone beside two sleek color-graded widescreen monitors, mechanical keyboard, studio headphones, and a soft glowing wireless halo.',
  '40. COLORFUL CREATOR MERCH & PRODUCT DISPLAY: Energetic magenta-and-blue rim-lit studio showcasing a creator leaning over neatly arranged vibrant graphic apparel/merchandise items with a color-coded hanging display rack behind.',
  '41. CORPORATE GLASS TOWER + WORKFORCE PLAZA: Realistic golden-hour architectural street-level view looking up at a sleek blue glass corporate skyscraper while suited employees carrying cardboard archive boxes walk across the foreground plaza.',
  '42. TWIN RIVAL DEBATE FACE-OFF ON PITCH BLACK: High-drama confrontational editorial shot against pure black studio backdrop featuring two opposing executives angled face-to-face in debate, backed by two bright contrasting circular spotlight halos.',
  '43. DEVELOPER BY WIDE STRATEGIC MAP MONITOR: Modern wood-slat & deep-navy office scene showing a confident developer with folded arms beside a wide glowing strategic map/analytics monitor and a soft amber desk lightbox.',
  '44. HIGH-KEY BRIGHT WHITE DEVICE + BLURRED ACCENT: Ultra-clean pure-white high-key close-up of a hand holding an angled dark smartphone screen in crisp focus over a giant soft-blurred cobalt geometric curve on bright white background.',
  '45. WARM PASTEL CELEBRATION STILL-LIFE: Soft natural-daylight tabletop still-life on warm beige wood featuring a minimalist frosted cake with a single lit gold candle, pastel floral bouquet, gold confetti flecks, and a satin-ribbon gift box.',
  '',
  '=== BATCH 5: UNIQUE VISUAL ARCHETYPES (IMAGES #61-#74) ===',
  '46. DAYLIGHT LAUNCHPAD AEROSPACE HERO: Bright crisp blue-sky daytime scene featuring a towering white orbital launch rocket standing on the right paired with a confident arms-crossed foreground portrait framed by a soft matte sky-blue arc on the left.',
  '47. CRIMSON-LIT CRYSTAL HOURGLASS MACRO: Dramatic pitch-black low-key studio close-up of a glowing ruby-red glass hourglass pouring luminous tiny glossy 3D metallic cubes/tokens down through its narrow waist (high-urgency visual metaphor).',
  '48. SUNLIT STUDIO CREATOR + MOSAIC WALL MONITOR: Bright daylight window-lit creative office showing a relaxed smiling creator seated on the left beside a sleek wide wall-mounted screen displaying a colorful grid of expressive visual thumbnails.',
  '49. ANGLED DARK-MODE CODE / IDE SCREEN MACRO: Shallow-depth-of-field close-up of a dark developer code editor monitor glowing with crisp cyan, emerald, and amber syntax-highlighted code lines fading toward subtle top vignette.',
  '50. BOTANICAL SUNLIT TABLETOP + ELEVATED CORAL CARD: Bright morning-sunlit marble surface arranged with fresh green botanical leaves, warm amber jars, ceramic vessels, and pastel blooms framing a clean minimal elevated coral-red center rectangle.',
  '51. FIERY AMBER STAGE + TWIN GLOWING COMPARISON HALOS: Dramatic deep burnt-amber and crimson-orange studio gradient showcasing a suited presenter with open hands flanked symmetrically by two bright glowing orange circular icon medallions.',
  '52. TORN-PAPER FOREGROUND REVEAL OVER DUAL PORTRAITS: Mixed-media collage pairing two smiling studio portraits over crisp royal-blue background in the top half with a tactile horizontally torn cream paper edge rising cleanly across the lower foreground.',
  '53. MODULAR DARK-MODE WEB APP WINDOW SHOWCASE: Sleek floating charcoal glass web-application window centered over a midnight-slate studio canvas, glowing warmly with amber-gold highlight accents (clean abstract UI geometry, zero garbled text).',
  '54. COZY EVENING STUDY LAMP & LAPTOP DESK: Warm cinematic library study desk lit by a vintage brass banker lamp casting soft amber light across an open silver laptop, ceramic coffee mug, reading glasses, stacked hardcover books, and soft indoor greenery.',
  '55. VINTAGE CINEMA FEDORA PORTRAIT + TORN PAPER PROP: Gritty atmospheric mid-century film-noir portrait of a fedora-hatted figure looking slightly upward while holding a rough torn-edge white sheet in front of their coat against moody outdoor blur.',
  '',
  '=== BATCH 6: UNIQUE VISUAL ARCHETYPES (IMAGES #75-#89) ===',
  '56. BRIGHT SKY-CYAN & CREAM DAYLIGHT STUDIO: Crisp soft-lit light studio backdrop blending cool sky-cyan on the left into warm ivory cream on the right, framing a calm gesturing portrait in dark casual knitwear.',
  '57. CUTAWAY TECHNICAL ANATOMY ON RULED PAPER: Detailed hand-drawn technical exploded/cutaway diagram on lined notebook paper revealing sleek metallic outer casing peeled back to expose gold micro-chips and internal circuits with clean arrows (no garbled labels).',
  '58. CRIMSON STUDIO HERO + GIANT 3D CUBE CLUSTER: Deep rich crimson-red studio gradient featuring a presenter thrusting one oversized glossy coral-orange 3D app cube forward while holding a trio of glowing pastel 3D blocks in the other hand.',
  '59. WHITE STUDIO WORKSTATION + COLORFUL DOODLE ACCENTS: Airy pure-white upper studio canvas transitioning down into a real creative desk setup with an editing monitor, presenter holding glowing red and blue 3D blocks, and playful vector doodle icons above.',
  '60. EXTREME MACRO LAB GLASSES + GLOWING EMERALD CAPSULE: Ultra-sharp cinematic close-up of fingers holding a translucent glowing emerald capsule containing shimmering green helix energy right in front of clear safety glasses with subtle holographic reflection.',
  '61. DARK GRID + TILTED BROWSER FRAMES & PUZZLE PIECE: Sleek black architectural grid canvas featuring a matte dark puzzle-piece silhouette alongside two tilted overlapping light-and-dark application frames rising from the bottom.',
  '62. MAGENTA-VIOLET STAGE + FLOATING DARK CARD INSET: Vivid neon magenta-purple stage lighting framing a seated suited speaker angled beside a crisp dark glass social-card inset panel.',
  '63. EXTREME DIAGONAL SMARTPHONE APP-TILE MACRO: Ultra-shallow depth-of-field macro shot tilted diagonally across a glowing phone glass display filled with softly blurred colorful rounded app icons under smooth top dark vignette.',
  '64. CLOSE-UP SILVER LAPTOP TYPING + CORAL SLIDE SCREEN: Crisp side-angle shallow-DOF shot of real hands typing on a bright silver laptop displaying clean warm coral-and-blue geometric slides against soft daylight desk bokeh and greenery.',
  '',
  '=== BATCH 7: UNIQUE VISUAL ARCHETYPES (IMAGES #90-#104) ===',
  '65. CORPORATE GLASS HQ + NEON EMERALD SURGE CURVE: Sharp dark-glass corporate campus backdrop illuminated by a glowing neon-emerald upward curve screen behind a crisp foreground executive portrait.',
  '66. MIDNIGHT NAVY MATTE GALLERY FRAME + SQUARE INSET: Ultra-clean deep midnight-navy solid matte canvas framing one crisp square studio portrait cleanly in the lower center, leaving expansive uncluttered navy headroom above.',
  '67. CORKBOARD STICKY-NOTE WALL + STUDIO PRESENTER: Warm bookshelf-lit creative room showing an instructor gesturing with a marker toward a textured cork pinboard filled with colorful pastel sticky notes and pushpins.',
  '68. MIDNIGHT BLUE LOW-LIGHT OVERHEAD STUDY DESK: Moody deep-black overhead flat-lay of an open paperback book beside a softly glowing silver laptop and dark smartphone under cool midnight-blue screen light.',
  '69. MINIMALIST 50/50 VERTICAL SPLIT COMPARISON STAGE: Clean symmetrical vertical split dividing deep midnight-indigo on the left from dark espresso-bronze on the right, anchoring one crisp minimalist geometric icon on each half.',
  '70. INDUSTRIAL DATA-CENTER + RED ALERT & CHIP CORE: Dramatic wide dark AI data center interior with cooling turbines, glowing server aisles, a crimson alert glow on the left, a shimmering microchip core bottom-right, and sharp foreground portrait.',
  '71. HISTORICAL CLASSICAL WAR-TENT OIL-LAMP TABLEAU: Cinematic ancient period drama inside a dim canvas military tent showing a bearded philosopher-commander in crimson cloak writing on parchment beside a flickering brass oil lamp at dawn.',
  '72. OVERHEAD WOODEN DESK MESSY STACK VS CRISP SHEET: Clean top-down walnut desk flat-lay contrasting a thick untidy pile of papers on the left with one crisp minimal organized sheet on the right and corner leaf accent.',
  '73. WARM CREAM BEFORE-AND-AFTER RESTORATION MOSAIC: Clean warm cream gallery layout presenting a neat 3x2 comparison grid of faded vintage sepia snapshots paired cleanly beside crisp restored full-color portraits.',
  '74. INDUSTRIAL FACTORY ATRIUM SIDE-PROFILE DUEL: Bright daylight architectural steel-and-glass factory interior framing two opposing executives in crisp side profile on left and right edges, accented by emerald and crimson circle halos.',
  '75. STYLIZED ILLUSTRATED GAME-COVER TWILIGHT ACTION: Bold painterly neon-crimson and violet tropical sunset illustration framing stylized rim-lit action protagonists against palm silhouettes, city towers, and a distant searchlight.',
  '76. STUDIO PRESENTER FANNING ACHIEVEMENT CERTIFICATES: Warm indoor studio portrait of an expressive presenter holding up crisp fanned white-and-gold certificates in both hands before a cork pinboard and trailing green ivy.',
  '77. LIGHT-GREY STUDIO BUCKET POURING CASCADING 3D CUBES: High-key soft light-grey studio shot of a composed presenter tilting a matte black container forward, cascading glossy emerald 3D blocks toward sharp foreground depth.',
  '',
  '=== BATCH 8: UNIQUE VISUAL ARCHETYPES (IMAGES #105-#119) ===',
  '78. CLEAN CLOUD FILE-TREE UI + CURVED NAVY FOOTER BAND: Bright white minimalist cloud folder-list interface cleanly framed by a smooth dark-navy curved corner sweep featuring a circular avatar badge.',
  '79. SUNSHINE-YELLOW MODULAR CAROUSEL INFOGRAPHIC CARD: Bold solid canary-yellow flat graphic card displaying clean white rounded folder/card containers outlined in crisp red accents with a segmented step bar at bottom (abstract clean geometry, no garbled text).',
  '80. MINIMALIST DEEP-NAVY TYPOGRAPHIC MATTE + AMBER RULE: Ultra-clean solid midnight-navy matte background accented solely by a crisp short centered golden-amber hairline horizontal divider and spacious layout margins.',
  '81. PASTEL PEACH GRID BACKDROP + TILTED CYBER-MATRIX SCREEN: Soft warm apricot-peach radial backdrop with subtle white gridlines framing a crisp angled futuristic teal digital-matrix monitor behind a smiling foreground subject.',
  '82. OVERHEAD WHITE FLAT-LAY OF SCATTERED CRACKED PHONES: Crisp pure-white top-down studio flat-lay arranging five retro smartphones with realistic spiderweb cracked glass displays scattered at varied angles.',
  '83. POST-APOCALYPTIC RUINED CITY + GLOWING EMERALD MONOLITH: Dramatic smoky monochrome ruined cityscape under stormy twilight clouds anchored centrally by a colossal cracked stone emblem radiating intense emerald-green inner glow.',
  '84. GLASS BELL-JAR CONTAINMENT + ESCAPING GLOWING CUBES: Intimate dark-wood studio close-up of a spectacled person lifting a clear glass bell dome over one glowing emerald 3D cube while sibling emerald cubes streak outward in crisp motion blur.',
  '',
  '=== GLOBAL FORMAT & QUALITY RULES ===',
  '- Image & Carousel: Keep hero subjects clear and uncluttered with smooth negative space in the upper or lower third so external Bengali caption overlays never cover faces or key objects.',
  '- Video Scenes (Reel 9:16, Story 9:16, Long_Video 16:9): Vary camera framing across scenes (establishing wide shot -> medium human/lifestyle action -> dramatic close-up prop/macro) while keeping cohesive color grading.',
  '- Strictly NO baked text, NO Bengali/Latin words, NO numbers, NO currency figures, NO chart axes, and NO watermarks inside generated images.',
].join('\n');

export const TTS_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  {
    id: 'bn-BD-PradeepNeural',
    provider: 'edge-tts',
    label: 'Pradeep (Bangladeshi Male · Free)',
    gender: 'Male',
    locale: 'bn-BD',
    notes: 'Edge TTS Dhaka Bangladeshi male voice ($0.00). Steady, clear tone for Reels.',
  },
  {
    id: 'bn-BD-NabanitaNeural',
    provider: 'edge-tts',
    label: 'Nabanita (Bangladeshi Female · Free)',
    gender: 'Female',
    locale: 'bn-BD',
    notes: 'Edge TTS Dhaka Bangladeshi female voice ($0.00). Warm conversational narration.',
  },
  {
    id: 'fish-audio-custom',
    provider: 'fish-audio',
    label: 'Fish Audio (Voice Clone · Low Cost)',
    gender: 'Custom',
    locale: 'bn / 80+',
    notes: 'Low-cost voice cloning from 10-15s Bengali audio (~$0.035-$0.045/min with FISH_AUDIO_API_KEY).',
  },
  {
    id: 'elevenlabs-custom',
    provider: 'elevenlabs',
    label: 'ElevenLabs (Voice Clone · Pro)',
    gender: 'Custom',
    locale: 'bn / 70+',
    notes: 'Industry-popular voice cloning (use eleven_v3 for Bengali + ELEVENLABS_API_KEY).',
  },
  {
    id: 'zeotool-custom',
    provider: 'zeotool',
    label: 'ZeoTool Studio (ElevenLabs V4 · Clone)',
    gender: 'Custom',
    locale: 'bn / 70+',
    notes: 'Runs ElevenLabs V4/V3 voices & client voice clones via ZEOTOOL_API_KEY using your dashboard balance.',
  },
];

export const IMAGE_PRESET_CATALOG: readonly ImageModelPreset[] = [
  {
    id: 'runware:100@1',
    label: 'FLUX.1 [schnell] (Ultra-Low Cost)',
    tier: 'Ultra Cheap',
    notes: '4-step fast visuals (~$0.0015/img). Best for pure scenes without embedded text.',
    steps: 4,
    cfgScale: 1,
    estimatedCostPerImageUsd: 0.0015,
    estimatedCostPerReelUsd: 0.006,
  },
  {
    id: 'runware:97@3',
    label: 'HiDream-I1 Fast (Budget Photoreal)',
    tier: 'Low Cost',
    notes: '17B fast distilled model with rich contrast (~$0.006/img).',
    steps: 16,
    cfgScale: 1,
    estimatedCostPerImageUsd: 0.006,
    estimatedCostPerReelUsd: 0.024,
  },
  {
    id: 'runware:97@2',
    label: 'HiDream-I1 Dev (Balanced Color & Quality)',
    tier: 'Balanced',
    notes: 'Richer colors, lighting & clean editorial scenes (~$0.008/img).',
    steps: 20,
    cfgScale: 5,
    estimatedCostPerImageUsd: 0.008,
    estimatedCostPerReelUsd: 0.032,
  },
  {
    id: 'runware:101@1',
    label: 'FLUX.1 [dev] (Crisp Details & No-Text)',
    tier: 'High Value',
    notes: 'Sharp details + CFGScale 3.5 negativePrompt blocks unwanted chart numbers (~$0.011/img).',
    steps: 20,
    cfgScale: 3.5,
    estimatedCostPerImageUsd: 0.011,
    estimatedCostPerReelUsd: 0.044,
  },
  {
    id: 'bytedance:seedream@5.5',
    label: 'Seedream 5.5 (Premium Clean Graphics)',
    tier: 'Premium',
    notes: 'Highest visual fidelity & clean graphic composition ($0.02/img).',
    estimatedCostPerImageUsd: 0.02,
    estimatedCostPerReelUsd: 0.08,
  },
];

const DEFAULT_ACTIVE_IMAGE_IDS = ['runware:100@1', 'runware:101@1', 'runware:97@2'] as const;

const PRESET_CATALOG_MAP = new Map(IMAGE_PRESET_CATALOG.map((m) => [m.id, m]));

const BUILTIN_IMAGE_PRESETS: readonly IImageModelConfig[] = DEFAULT_ACTIVE_IMAGE_IDS.map((id) => {
  const p = PRESET_CATALOG_MAP.get(id)!;
  return {
    id: p.id,
    label: p.label,
    ...(typeof p.steps === 'number' ? { steps: p.steps } : {}),
    ...(typeof p.cfgScale === 'number' ? { cfgScale: p.cfgScale } : {}),
    estimatedCostPerImageUsd: p.estimatedCostPerImageUsd,
    enabled: true,
  };
});

export function estimateCostForImageModel(modelId: string): number {
  const preset = PRESET_CATALOG_MAP.get(modelId.trim());
  if (preset) return preset.estimatedCostPerImageUsd;
  return 0.008;
}

const BUILTIN_TEXT_PRESETS: readonly ITextModelConfig[] = [
  {
    id: 'google/gemini-2.5-flash-lite',
    label: 'Gemini 2.5 Flash Lite',
    enabled: true,
  },
  {
    id: 'google/gemini-3-flash-preview',
    label: 'Gemini 3 Flash Preview',
    enabled: true,
  },
  {
    id: 'openai/gpt-4o-mini',
    label: 'GPT-4o Mini',
    enabled: true,
  },
  {
    id: 'deepseek/deepseek-chat',
    label: 'DeepSeek Chat',
    enabled: true,
  },
];

const PRESET_IMAGE_MAP = new Map(IMAGE_PRESET_CATALOG.map((m) => [m.id, m]));
const PRESET_TEXT_MAP = new Map(BUILTIN_TEXT_PRESETS.map((m) => [m.id, m]));

let cachedSettings: { data: AiPlatformSettingsView; expiresAt: number } | null = null;

export function invalidateAiPlatformSettingsCache(): void {
  cachedSettings = null;
}

export function getEnvDefaultImageModels(): IImageModelConfig[] {
  const configuredPrimary = process.env.RUNWARE_MODEL?.trim() || '';
  const configuredFallbacks = (process.env.RUNWARE_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const orderedIds = [
    ...(configuredPrimary ? [configuredPrimary] : []),
    ...configuredFallbacks,
    ...BUILTIN_IMAGE_PRESETS.map((m) => m.id),
  ].filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);

  return orderedIds.map((id) => {
    const preset = PRESET_IMAGE_MAP.get(id);
    return preset
      ? {
          id: preset.id,
          label: preset.label,
          ...(typeof preset.steps === 'number' ? { steps: preset.steps } : {}),
          ...(typeof preset.cfgScale === 'number' ? { cfgScale: preset.cfgScale } : {}),
          estimatedCostPerImageUsd: preset.estimatedCostPerImageUsd,
          enabled: true,
        }
      : { id, label: id, estimatedCostPerImageUsd: 0.008, enabled: true };
  });
}

export function getEnvDefaultTextModels(): ITextModelConfig[] {
  const configuredPrimary = process.env.OPENROUTER_MODEL?.trim() || '';
  const orderedIds = [
    ...(configuredPrimary ? [configuredPrimary] : []),
    ...BUILTIN_TEXT_PRESETS.map((m) => m.id),
  ].filter((id, idx, arr) => Boolean(id) && arr.indexOf(id) === idx);

  return orderedIds.map((id) => {
    const preset = PRESET_TEXT_MAP.get(id);
    return preset ? { ...preset } : { id, label: id, enabled: true };
  });
}

function resolveDefaultEdgeVoice(): string {
  return process.env.EDGE_TTS_VOICE?.trim() || 'bn-BD-PradeepNeural';
}

function clampRetentionDays(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(365, Math.max(1, Math.round(num)));
}

function clampRetentionHours(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(8760, Math.max(1, Math.round(num)));
}

function resolveDefaultPublishedVideoRetentionHours(): number {
  return clampRetentionHours(process.env.PUBLISHED_VIDEO_RETENTION_HOURS, 24);
}

function resolveDefaultPublishedRetentionDays(): number {
  return clampRetentionDays(process.env.PUBLISHED_MEDIA_RETENTION_DAYS, 7);
}

function resolveDefaultFailedRetentionDays(): number {
  return clampRetentionDays(process.env.FAILED_MEDIA_RETENTION_DAYS, 7);
}

function resolveDefaultGlobalImageBrain(): string {
  return process.env.GLOBAL_IMAGE_BRAIN?.trim() || DEFAULT_GLOBAL_IMAGE_BRAIN;
}

function buildDefaultSettingsView(): AiPlatformSettingsView {
  return {
    source: 'defaults',
    imageModels: getEnvDefaultImageModels(),
    textModels: getEnvDefaultTextModels(),
    imagePresets: [...IMAGE_PRESET_CATALOG],
    bengaliOverlayFont: process.env.BENGALI_OVERLAY_FONT?.trim() || 'Hind Siliguri',
    englishOverlayFont: process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
    ttsProvider: 'edge-tts',
    ttsEdgeVoice: resolveDefaultEdgeVoice(),
    ttsFishAudioVoiceId: process.env.FISH_AUDIO_VOICE_ID?.trim() || '',
    ttsFishAudioModel: process.env.FISH_AUDIO_MODEL?.trim() || 's2.1-pro',
    ttsElevenLabsVoiceId: process.env.ELEVENLABS_VOICE_ID?.trim() || '',
    ttsElevenLabsModelId: process.env.ELEVENLABS_MODEL_ID?.trim() || 'eleven_v3',
    ttsZeoToolVoiceId: process.env.ZEOTOOL_VOICE_ID?.trim() || '',
    ttsZeoToolModelId: process.env.ZEOTOOL_TTS_MODEL?.trim() || 'eleven_v4',
    fishAudioApiKeyConfigured: Boolean(process.env.FISH_AUDIO_API_KEY?.trim()),
    elevenLabsApiKeyConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
    zeoToolApiKeyConfigured: Boolean(process.env.ZEOTOOL_API_KEY?.trim()),
    ttsPresets: [...TTS_VOICE_PRESETS],
    publishedVideoRetentionHours: resolveDefaultPublishedVideoRetentionHours(),
    publishedMediaRetentionDays: resolveDefaultPublishedRetentionDays(),
    failedMediaRetentionDays: resolveDefaultFailedRetentionDays(),
    globalImageBrain: resolveDefaultGlobalImageBrain(),
    updatedAt: null,
    updatedByUserId: '',
  };
}

/**
 * Loads active platform AI settings (cached 10s across requests; falls back safely to env defaults).
 */
export async function getEffectiveAiPlatformSettings(options?: {
  bypassCache?: boolean;
}): Promise<AiPlatformSettingsView> {
  if (!options?.bypassCache && cachedSettings && Date.now() < cachedSettings.expiresAt) {
    return cachedSettings.data;
  }

  if (mongoose.connection.readyState !== 1) {
    return buildDefaultSettingsView();
  }

  try {
    const doc = await PlatformSettings.findOne({ key: SETTINGS_KEY }).lean();
    if (!doc) {
      // Never stale-cache env-based defaults so env overrides take effect immediately.
      return buildDefaultSettingsView();
    }

    const view: AiPlatformSettingsView = {
      source: 'database',
      imageModels:
        Array.isArray(doc.imageModels) && doc.imageModels.length > 0
          ? doc.imageModels.map((m) => ({
              id: m.id,
              label: m.label || m.id,
              ...(typeof m.steps === 'number' ? { steps: m.steps } : {}),
              ...(typeof m.cfgScale === 'number' ? { cfgScale: m.cfgScale } : {}),
              estimatedCostPerImageUsd:
                typeof m.estimatedCostPerImageUsd === 'number'
                  ? m.estimatedCostPerImageUsd
                  : estimateCostForImageModel(m.id),
              enabled: m.enabled !== false,
            }))
          : getEnvDefaultImageModels(),
      textModels:
        Array.isArray(doc.textModels) && doc.textModels.length > 0
          ? doc.textModels.map((m) => ({
              id: m.id,
              label: m.label || m.id,
              enabled: m.enabled !== false,
            }))
          : getEnvDefaultTextModels(),
      imagePresets: [...IMAGE_PRESET_CATALOG],
      bengaliOverlayFont:
        doc.bengaliOverlayFont?.trim() ||
        process.env.BENGALI_OVERLAY_FONT?.trim() ||
        'Hind Siliguri',
      englishOverlayFont:
        typeof doc.englishOverlayFont === 'string'
          ? doc.englishOverlayFont.trim()
          : process.env.ENGLISH_OVERLAY_FONT?.trim() || '',
      ttsProvider:
        doc.ttsProvider === 'elevenlabs' ||
        doc.ttsProvider === 'fish-audio' ||
        doc.ttsProvider === 'zeotool'
          ? doc.ttsProvider
          : 'edge-tts',
      ttsEdgeVoice: doc.ttsEdgeVoice?.trim() || resolveDefaultEdgeVoice(),
      ttsFishAudioVoiceId:
        typeof doc.ttsFishAudioVoiceId === 'string'
          ? doc.ttsFishAudioVoiceId.trim()
          : process.env.FISH_AUDIO_VOICE_ID?.trim() || '',
      ttsFishAudioModel:
        doc.ttsFishAudioModel?.trim() ||
        process.env.FISH_AUDIO_MODEL?.trim() ||
        's2.1-pro',
      ttsElevenLabsVoiceId:
        typeof doc.ttsElevenLabsVoiceId === 'string'
          ? doc.ttsElevenLabsVoiceId.trim()
          : process.env.ELEVENLABS_VOICE_ID?.trim() || '',
      ttsElevenLabsModelId:
        doc.ttsElevenLabsModelId?.trim() ||
        process.env.ELEVENLABS_MODEL_ID?.trim() ||
        'eleven_v3',
      ttsZeoToolVoiceId:
        typeof doc.ttsZeoToolVoiceId === 'string'
          ? doc.ttsZeoToolVoiceId.trim()
          : process.env.ZEOTOOL_VOICE_ID?.trim() || '',
      ttsZeoToolModelId:
        doc.ttsZeoToolModelId?.trim() ||
        process.env.ZEOTOOL_TTS_MODEL?.trim() ||
        'eleven_v4',
      fishAudioApiKeyConfigured: Boolean(process.env.FISH_AUDIO_API_KEY?.trim()),
      elevenLabsApiKeyConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
      zeoToolApiKeyConfigured: Boolean(process.env.ZEOTOOL_API_KEY?.trim()),
      ttsPresets: [...TTS_VOICE_PRESETS],
      publishedVideoRetentionHours:
        typeof doc.publishedVideoRetentionHours === 'number'
          ? clampRetentionHours(
              doc.publishedVideoRetentionHours,
              resolveDefaultPublishedVideoRetentionHours(),
            )
          : resolveDefaultPublishedVideoRetentionHours(),
      publishedMediaRetentionDays:
        typeof doc.publishedMediaRetentionDays === 'number'
          ? clampRetentionDays(doc.publishedMediaRetentionDays, resolveDefaultPublishedRetentionDays())
          : resolveDefaultPublishedRetentionDays(),
      failedMediaRetentionDays:
        typeof doc.failedMediaRetentionDays === 'number'
          ? clampRetentionDays(doc.failedMediaRetentionDays, resolveDefaultFailedRetentionDays())
          : resolveDefaultFailedRetentionDays(),
      globalImageBrain:
        typeof doc.globalImageBrain === 'string' && doc.globalImageBrain.trim().length > 0
          ? doc.globalImageBrain.trim()
          : resolveDefaultGlobalImageBrain(),
      updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
      updatedByUserId: doc.updatedByUserId || '',
    };

    cachedSettings = { data: view, expiresAt: Date.now() + CACHE_TTL_MS };
    return view;
  } catch {
    return buildDefaultSettingsView();
  }
}

export async function getActiveRunwareModels(): Promise<IImageModelConfig[]> {
  const settings = await getEffectiveAiPlatformSettings();
  const active = settings.imageModels.filter((m) => m.enabled !== false && m.id.trim());
  return active.length > 0 ? active : getEnvDefaultImageModels();
}

export async function getActiveTextModels(): Promise<ITextModelConfig[]> {
  const settings = await getEffectiveAiPlatformSettings();
  const active = settings.textModels.filter((m) => m.enabled !== false && m.id.trim());
  return active.length > 0 ? active : getEnvDefaultTextModels();
}

export async function getActiveOverlayFonts(): Promise<{
  bengaliFont: string;
  englishFont: string;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  const bengaliFont = settings.bengaliOverlayFont?.trim() || 'Hind Siliguri';
  const englishFont =
    settings.englishOverlayFont?.trim() ||
    (process.platform === 'win32' ? 'Calibri' : 'Carlito');
  return { bengaliFont, englishFont };
}

export async function getActiveTtsConfig(): Promise<{
  ttsProvider: TtsProviderSetting;
  ttsEdgeVoice: string;
  ttsFishAudioVoiceId: string;
  ttsFishAudioModel: string;
  ttsElevenLabsVoiceId: string;
  ttsElevenLabsModelId: string;
  ttsZeoToolVoiceId: string;
  ttsZeoToolModelId: string;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  return {
    ttsProvider: settings.ttsProvider,
    ttsEdgeVoice: settings.ttsEdgeVoice || 'bn-BD-PradeepNeural',
    ttsFishAudioVoiceId: settings.ttsFishAudioVoiceId || '',
    ttsFishAudioModel: settings.ttsFishAudioModel || 's2.1-pro',
    ttsElevenLabsVoiceId: settings.ttsElevenLabsVoiceId || '',
    ttsElevenLabsModelId: settings.ttsElevenLabsModelId || 'eleven_v3',
    ttsZeoToolVoiceId: settings.ttsZeoToolVoiceId || '',
    ttsZeoToolModelId: settings.ttsZeoToolModelId || 'eleven_v4',
  };
}

export async function getActiveMediaRetentionPolicy(): Promise<{
  publishedVideoRetentionHours: number;
  publishedMediaRetentionDays: number;
  failedMediaRetentionDays: number;
}> {
  const settings = await getEffectiveAiPlatformSettings();
  return {
    publishedVideoRetentionHours: settings.publishedVideoRetentionHours,
    publishedMediaRetentionDays: settings.publishedMediaRetentionDays,
    failedMediaRetentionDays: settings.failedMediaRetentionDays,
  };
}

export async function getActiveGlobalImageBrain(): Promise<string> {
  const settings = await getEffectiveAiPlatformSettings();
  return settings.globalImageBrain?.trim() || '';
}

export interface UpdateAiSettingsInput {
  resetToDefaults?: boolean;
  imageModels?: Array<{
    id?: string;
    label?: string;
    steps?: number | null;
    cfgScale?: number | null;
    estimatedCostPerImageUsd?: number | null;
    enabled?: boolean;
  }>;
  textModels?: Array<{
    id?: string;
    label?: string;
    enabled?: boolean;
  }>;
  bengaliOverlayFont?: string;
  englishOverlayFont?: string;
  ttsProvider?: TtsProviderSetting;
  ttsEdgeVoice?: string;
  ttsFishAudioVoiceId?: string;
  ttsFishAudioModel?: string;
  ttsElevenLabsVoiceId?: string;
  ttsElevenLabsModelId?: string;
  ttsZeoToolVoiceId?: string;
  ttsZeoToolModelId?: string;
  publishedVideoRetentionHours?: number;
  publishedMediaRetentionDays?: number;
  failedMediaRetentionDays?: number;
  globalImageBrain?: string;
}

function sanitizeImageModels(
  items: NonNullable<UpdateAiSettingsInput['imageModels']>,
): IImageModelConfig[] {
  const seen = new Set<string>();
  const normalized: IImageModelConfig[] = [];

  for (const item of items) {
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label =
      typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 100)
        : PRESET_IMAGE_MAP.get(id)?.label || id;

    const entry: IImageModelConfig = {
      id,
      label,
      estimatedCostPerImageUsd:
        typeof item.estimatedCostPerImageUsd === 'number' &&
        Number.isFinite(item.estimatedCostPerImageUsd) &&
        item.estimatedCostPerImageUsd >= 0
          ? Math.round(item.estimatedCostPerImageUsd * 100_000) / 100_000
          : estimateCostForImageModel(id),
      enabled: item.enabled !== false,
    };

    if (typeof item.steps === 'number' && Number.isFinite(item.steps)) {
      const s = Math.round(item.steps);
      if (s < 1 || s > 100) {
        throw new AppError(
          `Invalid steps (${item.steps}) for model ${id}; must be 1–100`,
          400,
          'VALIDATION_ERROR',
        );
      }
      entry.steps = s;
    }

    if (typeof item.cfgScale === 'number' && Number.isFinite(item.cfgScale)) {
      if (item.cfgScale < 0 || item.cfgScale > 30) {
        throw new AppError(
          `Invalid CFGScale (${item.cfgScale}) for model ${id}; must be 0–30`,
          400,
          'VALIDATION_ERROR',
        );
      }
      entry.cfgScale = Math.round(item.cfgScale * 100) / 100;
    }

    normalized.push(entry);
  }

  if (!normalized.some((m) => m.enabled)) {
    throw new AppError(
      'At least one enabled image model is required.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return normalized;
}

function sanitizeTextModels(
  items: NonNullable<UpdateAiSettingsInput['textModels']>,
): ITextModelConfig[] {
  const seen = new Set<string>();
  const normalized: ITextModelConfig[] = [];

  for (const item of items) {
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 120) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label =
      typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 100)
        : PRESET_TEXT_MAP.get(id)?.label || id;

    normalized.push({
      id,
      label,
      enabled: item.enabled !== false,
    });
  }

  if (!normalized.some((m) => m.enabled)) {
    throw new AppError(
      'At least one enabled text LLM model is required.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return normalized;
}

export async function updateAiPlatformSettings(params: {
  input: UpdateAiSettingsInput;
  actorUserId: string;
  actorRole: PlatformRole;
  ip?: string;
}): Promise<AiPlatformSettingsView> {
  if (params.input.resetToDefaults) {
    await PlatformSettings.deleteOne({ key: SETTINGS_KEY });
    invalidateAiPlatformSettingsCache();
    await AuditLog.create({
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      tenantId: '',
      action: 'RESET_AI_SETTINGS',
      targetType: 'PlatformSettings',
      targetId: SETTINGS_KEY,
      metadata: {},
      ip: params.ip || '',
    });
    return getEffectiveAiPlatformSettings({ bypassCache: true });
  }

  const current = await getEffectiveAiPlatformSettings({ bypassCache: true });
  const nextImageModels = Array.isArray(params.input.imageModels)
    ? sanitizeImageModels(params.input.imageModels)
    : current.imageModels;
  const nextTextModels = Array.isArray(params.input.textModels)
    ? sanitizeTextModels(params.input.textModels)
    : current.textModels;

  const bengaliOverlayFont =
    typeof params.input.bengaliOverlayFont === 'string'
      ? params.input.bengaliOverlayFont.trim().slice(0, 80) || 'Hind Siliguri'
      : current.bengaliOverlayFont;
  const englishOverlayFont =
    typeof params.input.englishOverlayFont === 'string'
      ? params.input.englishOverlayFont.trim().slice(0, 80)
      : current.englishOverlayFont;

  let ttsProvider = current.ttsProvider;
  if (params.input.ttsProvider !== undefined) {
    if (
      params.input.ttsProvider !== 'edge-tts' &&
      params.input.ttsProvider !== 'fish-audio' &&
      params.input.ttsProvider !== 'elevenlabs' &&
      params.input.ttsProvider !== 'zeotool'
    ) {
      throw new AppError(
        'Invalid ttsProvider; expected edge-tts, fish-audio, elevenlabs, or zeotool.',
        400,
        'VALIDATION_ERROR',
      );
    }
    ttsProvider = params.input.ttsProvider;
  }

  const ttsEdgeVoice =
    typeof params.input.ttsEdgeVoice === 'string'
      ? params.input.ttsEdgeVoice.trim().slice(0, 100) || resolveDefaultEdgeVoice()
      : current.ttsEdgeVoice;
  const ttsFishAudioVoiceId =
    typeof params.input.ttsFishAudioVoiceId === 'string'
      ? params.input.ttsFishAudioVoiceId.trim().slice(0, 120)
      : current.ttsFishAudioVoiceId;
  const ttsFishAudioModel =
    typeof params.input.ttsFishAudioModel === 'string'
      ? params.input.ttsFishAudioModel.trim().slice(0, 80) || 's2.1-pro'
      : current.ttsFishAudioModel;
  const ttsElevenLabsVoiceId =
    typeof params.input.ttsElevenLabsVoiceId === 'string'
      ? params.input.ttsElevenLabsVoiceId.trim().slice(0, 120)
      : current.ttsElevenLabsVoiceId;
  const ttsElevenLabsModelId =
    typeof params.input.ttsElevenLabsModelId === 'string'
      ? params.input.ttsElevenLabsModelId.trim().slice(0, 100) || 'eleven_v3'
      : current.ttsElevenLabsModelId;
  const ttsZeoToolVoiceId =
    typeof params.input.ttsZeoToolVoiceId === 'string'
      ? params.input.ttsZeoToolVoiceId.trim().slice(0, 120)
      : current.ttsZeoToolVoiceId;
  const ttsZeoToolModelId =
    typeof params.input.ttsZeoToolModelId === 'string'
      ? params.input.ttsZeoToolModelId.trim().slice(0, 100) || 'eleven_v4'
      : current.ttsZeoToolModelId;

  let publishedVideoRetentionHours = current.publishedVideoRetentionHours;
  if (params.input.publishedVideoRetentionHours !== undefined) {
    const num = Number(params.input.publishedVideoRetentionHours);
    if (!Number.isFinite(num) || num < 1 || num > 8760) {
      throw new AppError(
        'publishedVideoRetentionHours must be between 1 and 8760 hours',
        400,
        'VALIDATION_ERROR',
      );
    }
    publishedVideoRetentionHours = Math.round(num);
  }

  let publishedMediaRetentionDays = current.publishedMediaRetentionDays;
  if (params.input.publishedMediaRetentionDays !== undefined) {
    const num = Number(params.input.publishedMediaRetentionDays);
    if (!Number.isFinite(num) || num < 1 || num > 365) {
      throw new AppError(
        'publishedMediaRetentionDays must be between 1 and 365 days',
        400,
        'VALIDATION_ERROR',
      );
    }
    publishedMediaRetentionDays = Math.round(num);
  }

  let failedMediaRetentionDays = current.failedMediaRetentionDays;
  if (params.input.failedMediaRetentionDays !== undefined) {
    const num = Number(params.input.failedMediaRetentionDays);
    if (!Number.isFinite(num) || num < 1 || num > 365) {
      throw new AppError(
        'failedMediaRetentionDays must be between 1 and 365 days',
        400,
        'VALIDATION_ERROR',
      );
    }
    failedMediaRetentionDays = Math.round(num);
  }

  const globalImageBrain =
    typeof params.input.globalImageBrain === 'string'
      ? params.input.globalImageBrain.trim().slice(0, 30000)
      : current.globalImageBrain;

  await PlatformSettings.findOneAndUpdate(
    { key: SETTINGS_KEY },
    {
      $set: {
        imageModels: nextImageModels,
        textModels: nextTextModels,
        bengaliOverlayFont,
        englishOverlayFont,
        ttsProvider,
        ttsEdgeVoice,
        ttsFishAudioVoiceId,
        ttsFishAudioModel,
        ttsElevenLabsVoiceId,
        ttsElevenLabsModelId,
        ttsZeoToolVoiceId,
        ttsZeoToolModelId,
        publishedVideoRetentionHours,
        publishedMediaRetentionDays,
        failedMediaRetentionDays,
        globalImageBrain,
        updatedByUserId: params.actorUserId,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  invalidateAiPlatformSettingsCache();

  await AuditLog.create({
    actorUserId: params.actorUserId,
    actorRole: params.actorRole,
    tenantId: '',
    action: 'UPDATE_AI_SETTINGS',
    targetType: 'PlatformSettings',
    targetId: SETTINGS_KEY,
    metadata: {
      imageModelCount: nextImageModels.length,
      textModelCount: nextTextModels.length,
      primaryImageModel: nextImageModels.find((m) => m.enabled)?.id || '',
      primaryTextModel: nextTextModels.find((m) => m.enabled)?.id || '',
    },
    ip: params.ip || '',
  });

  return getEffectiveAiPlatformSettings({ bypassCache: true });
}

export interface AdminCostSummaryPayload {
  windowDays: number;
  overall: {
    totalPosts: number;
    pricedPosts: number;
    totalSpendUsd: number;
    imagePostsCount: number;
    imageAvgCostUsd: number;
    videoReelsCount: number;
    videoReelsAvgCostUsd: number;
  };
  byPostType: Array<{
    postType: string;
    count: number;
    pricedCount: number;
    totalCostUsd: number;
    avgCostUsd: number;
  }>;
  byImageModel: Array<{
    model: string;
    label: string;
    count: number;
    totalCostUsd: number;
    avgCostUsd: number;
    exactCount: number;
    estimatedCount: number;
  }>;
  recentPricedPosts: Array<{
    id: string;
    postType: string;
    topic: string;
    usedImageModel: string;
    usedTextModel: string;
    generationCostUsd: number;
    costIsEstimated: boolean;
    createdAt: string;
  }>;
}

/**
 * Aggregates generation costs across PostLogs for SUPER_ADMIN business & pricing decisions.
 */
export async function getAdminCostSummary(windowDays = 30): Promise<AdminCostSummaryPayload> {
  const safeDays = Math.min(365, Math.max(1, Math.round(windowDays)));
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

  const docs = await PostLog.find({
    createdAt: { $gte: since },
    status: { $in: ['Published', 'Scheduled'] },
  })
    .select({
      postType: 1,
      topic: 1,
      usedImageModel: 1,
      usedTextModel: 1,
      generationCostUsd: 1,
      costIsEstimated: 1,
      createdAt: 1,
    })
    .sort({ createdAt: -1 })
    .lean();

  const roundUsd = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

  let totalSpendUsd = 0;
  let pricedPosts = 0;
  let imagePostsCount = 0;
  let imageSpendUsd = 0;
  let imagePricedCount = 0;
  let videoReelsCount = 0;
  let videoReelsSpendUsd = 0;
  let videoPricedCount = 0;

  const byTypeMap = new Map<
    string,
    { count: number; pricedCount: number; totalCostUsd: number }
  >();
  const byModelMap = new Map<
    string,
    { count: number; totalCostUsd: number; exactCount: number; estimatedCount: number }
  >();

  for (const doc of docs) {
    const cost =
      typeof doc.generationCostUsd === 'number' && doc.generationCostUsd > 0
        ? doc.generationCostUsd
        : 0;
    const isPriced = cost > 0;

    totalSpendUsd += cost;
    if (isPriced) pricedPosts += 1;

    if (doc.postType === 'Image' || doc.postType === 'Carousel' || doc.postType === 'Story') {
      imagePostsCount += 1;
      imageSpendUsd += cost;
      if (isPriced) imagePricedCount += 1;
    } else if (doc.postType === 'Reel' || doc.postType === 'Long_Video') {
      videoReelsCount += 1;
      videoReelsSpendUsd += cost;
      if (isPriced) videoPricedCount += 1;
    }

    const typeBucket = byTypeMap.get(doc.postType) || {
      count: 0,
      pricedCount: 0,
      totalCostUsd: 0,
    };
    typeBucket.count += 1;
    if (isPriced) typeBucket.pricedCount += 1;
    typeBucket.totalCostUsd += cost;
    byTypeMap.set(doc.postType, typeBucket);

    if (doc.usedImageModel) {
      const mBucket = byModelMap.get(doc.usedImageModel) || {
        count: 0,
        totalCostUsd: 0,
        exactCount: 0,
        estimatedCount: 0,
      };
      mBucket.count += 1;
      mBucket.totalCostUsd += cost;
      if (doc.costIsEstimated === false) mBucket.exactCount += 1;
      else mBucket.estimatedCount += 1;
      byModelMap.set(doc.usedImageModel, mBucket);
    }
  }

  return {
    windowDays: safeDays,
    overall: {
      totalPosts: docs.length,
      pricedPosts,
      totalSpendUsd: roundUsd(totalSpendUsd),
      imagePostsCount,
      imageAvgCostUsd:
        imagePricedCount > 0 ? roundUsd(imageSpendUsd / imagePricedCount) : 0,
      videoReelsCount,
      videoReelsAvgCostUsd:
        videoPricedCount > 0 ? roundUsd(videoReelsSpendUsd / videoPricedCount) : 0,
    },
    byPostType: Array.from(byTypeMap.entries()).map(([postType, b]) => ({
      postType,
      count: b.count,
      pricedCount: b.pricedCount,
      totalCostUsd: roundUsd(b.totalCostUsd),
      avgCostUsd: b.pricedCount > 0 ? roundUsd(b.totalCostUsd / b.pricedCount) : 0,
    })),
    byImageModel: Array.from(byModelMap.entries())
      .map(([model, b]) => ({
        model,
        label: PRESET_IMAGE_MAP.get(model)?.label || model,
        count: b.count,
        totalCostUsd: roundUsd(b.totalCostUsd),
        avgCostUsd: b.count > 0 ? roundUsd(b.totalCostUsd / b.count) : 0,
        exactCount: b.exactCount,
        estimatedCount: b.estimatedCount,
      }))
      .sort((a, b) => b.count - a.count),
    recentPricedPosts: docs
      .filter((d) => typeof d.generationCostUsd === 'number' && d.generationCostUsd > 0)
      .slice(0, 12)
      .map((d) => ({
        id: d._id.toString(),
        postType: d.postType,
        topic: d.topic,
        usedImageModel: d.usedImageModel || '',
        usedTextModel: d.usedTextModel || '',
        generationCostUsd: roundUsd(d.generationCostUsd || 0),
        costIsEstimated: d.costIsEstimated !== false,
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : '',
      })),
  };
}
