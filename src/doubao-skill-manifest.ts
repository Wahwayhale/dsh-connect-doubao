/**
 * Public names from Doubao CLI 2.42.1 win-x64, runtime-bundle/manifest.json
 * (20261215T065503Z, skill_meta_list[].name). The packages are NOT an account's
 * skill list: never infer availability, or add native tools, from this inventory.
 */
import type { DoubaoSkillGroupId } from './shared/settings.ts'

const bundled = {
  creative: [
    'doubao-creative-design', 'doubao-creative-video', 'doubao-creative-drama',
    'doubao-visualization', 'seedance-25', 'seed-audio', 'seedream-50',
  ],
  mediakit: [
    'byted-mediakit-shared', 'byted-mediakit-audio', 'byted-mediakit-image',
    'byted-mediakit-video', 'byted-mediakit-editing', 'doubao-video-extract',
  ],
  office: ['ppt', 'word', 'pdf', 'sheet', 'html', 'doubao-data-analysis', 'artifact-preview', 'verifier-hub'],
  lark: [
    'lark-doc', 'lark-base', 'lark-wiki', 'lark-drive', 'lark-whiteboard', 'lark-meeting',
    'lark-task', 'lark-markdown', 'lark-im', 'lark-calendar', 'lark-mail', 'lark-contact',
    'lark-approval', 'lark-attendance', 'lark-okr', 'lark-project', 'lark-workflow-standup-report',
    'lark-openapi-explorer', 'doubao-enterprise-search',
    // Starts a recording in a Feishu conversation, NOT processing an audio file.
    'doubao-record',
  ],
  browser: ['browser-use-automation', 'browser-record-replay'],
  cron: ['doubao-cron-scheduler'],
  giftcard: ['gift-card-redemption'],
  // No matching permission. Desktop control isn't browser access, and
  // subscribing to Feishu events isn't a time-based schedule.
  other: [
    'skill-creator-for-work', 'doubao-daily-stock', 'doubao-earnings-analysis',
    'doubao-market-hotspot', 'doubao-identity', 'doubao-sentiment-tracker',
    'doubao-academic-evaluator', 'doubao-academic-polish', 'doubao-medical-report',
    'doubao-newmedia-writing', 'doubao-industry-analysis', 'doubao-academic-researcher',
    'doubao-medical-literature-search', 'doubao-clinical-decision-support', 'doubao-pc-optimizer',
    'doubao-app-builder', 'doubao-finance-model-builder', 'doubao-announcement-analysis',
    'doubao-wealth-planning', 'doubao-private-company', 'doubao-stock-screening',
    'doubao-public-company-analysis', 'multi-stock-comparison', 'doubao-dpa-drafter',
    'doubao-contract-reviewer', 'doubao-marketing-material-review', 'doubao-patent-drafting',
    'doubao-compliance-assessment-public', 'doubao-personal-info-audit', 'doubao-contract-drafting',
    'doubao-contract-amendment', 'doubao-multiplatform-rewrite', 'doubao-headlines-calendar',
    'doubao-novel-writing', 'doubao-marketing-plan', 'doubao-human-signal', 'doubao-book-writer',
    'doubao-listing-localization', 'doubao-cross-border-growth-content',
    'doubao-ecommerce-compliance-tax-logistics', 'doubao-product-selection',
    'doubao-product-content', 'doubao-ecommerce-proposal', 'doubao-customer-service',
    'doubao-oceanengine-adops-agent', 'doubao-ultimate-guide',
    'doubao-medical-literature-monitoring', 'doubao-medical-literature-translation',
    'doubao-medical-literature-interpretation', 'doubao-product-qa',
    'doubao-questionnaire-designer', 'doubao-product-manager', 'doubao-product-analysis',
    'doubao-game-designer', 'doubao-research-proposal', 'doubao-critical-reading-companion',
    'doubao-paper-close-reading', 'doubao-reference-audit', 'doubao-journal-format',
    'doubao-answer-with-medical-evidence', 'computer-use-automation', 'doubao-event-listener',
  ],
} as const satisfies Record<DoubaoSkillGroupId | 'other', readonly string[]>

/** Offline inventory, not a set of grants. */
export const BUNDLED_SKILL_GROUP_MAP = Object.freeze(Object.fromEntries(
  (Object.keys(bundled) as (keyof typeof bundled)[]).flatMap(group => bundled[group].map(id => [id, group] as const)),
))

/** Keep previously supported upstream IDs absent from this particular Windows bundle. */
export const OFFICIAL_SKILL_GROUP_MAP: Readonly<Record<string, DoubaoSkillGroupId>> = Object.freeze({
  ...Object.fromEntries(Object.entries(BUNDLED_SKILL_GROUP_MAP).filter(([, group]) => group !== 'other')),
  'seed-music-doubao': 'creative',
  'word-document-processing': 'office',
  'lark-meeting-realtime': 'lark',
  'browser-use-automation-mac': 'browser',
})


/** The native boundary is deliberately smaller than the inventory. Only these
 * selectors can reach a prompt. Multiple IDs denote the same operation across
 * CLI versions, never a fallback to a different operation or privilege group. */
export interface NativeSkillRoute {
  group: DoubaoSkillGroupId
  parameter?: string
  defaultVariant?: string
  variants: Readonly<Record<string, readonly string[]>>
}

function single(group: DoubaoSkillGroupId, ...ids: string[]): NativeSkillRoute {
  return { group, variants: { default: ids }, defaultVariant: 'default' }
}

export const NATIVE_SKILL_ROUTES = {
  doubao_generate_image: {
    group: 'creative', parameter: 'mode', defaultVariant: 'seedream',
    variants: { seedream: ['seedream-50'], design: ['doubao-creative-design'] },
  },
  doubao_generate_video: {
    group: 'creative', parameter: 'mode', defaultVariant: 'seedance',
    variants: { seedance: ['seedance-25'], creative: ['doubao-creative-video'] },
  },
  doubao_generate_music: single('creative', 'seed-music-doubao', 'seed-audio'),
  doubao_visualize: single('creative', 'doubao-visualization'),
  doubao_mediakit: {
    group: 'mediakit', parameter: 'mediaType',
    variants: { image: ['byted-mediakit-image'], video: ['byted-mediakit-video'], audio: ['byted-mediakit-audio'] },
  },
  doubao_office_doc: {
    group: 'office', parameter: 'format',
    variants: { ppt: ['ppt'], word: ['word', 'word-document-processing'], pdf: ['pdf'], sheet: ['sheet'], html: ['html'] },
  },
  doubao_lark_action: {
    group: 'lark', parameter: 'domain',
    variants: {
      doc: ['lark-doc'], base: ['lark-base'], wiki: ['lark-wiki'], drive: ['lark-drive'],
      whiteboard: ['lark-whiteboard'], meeting: ['lark-meeting'], 'meeting-realtime': ['lark-meeting-realtime'],
      task: ['lark-task'], markdown: ['lark-markdown'], 'enterprise-search': ['doubao-enterprise-search'],
    },
  },
  doubao_browser_agent: single('browser', 'browser-use-automation', 'browser-use-automation-mac'),
  doubao_cron: single('cron', 'doubao-cron-scheduler'),
  doubao_redeem_gift_card: single('giftcard', 'gift-card-redemption'),
} as const satisfies Record<string, NativeSkillRoute>
