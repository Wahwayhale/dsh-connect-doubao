/**
 * Model-option labels for Doubao models (`conversation.input.model.label`).
 *
 * Adds each model's billing multiplier / promo tag inside the model picker rows
 * (`option` and `menu` placements) while preserving host badge/name rendering
 * for all non-Doubao providers. The toolbar seat beside the composer
 * (`conversation.input.right`) now shows points balance via
 * `DoubaoComposerPointsControl` instead of a multiplier pill.
 */
import { createElement, useEffect } from 'react'
import type { ComponentType } from 'react'
import { formatContextWindow, type DoubaoRateTag } from './contract.ts'
import type { Translate } from './locales.ts'
import { DOUBAO_CARD_CSS } from './styles.ts'
import { EyeVisionIcon } from './icons.tsx'
import {
  findCatalogModelEntry,
  isDoubaoProviderId,
  recordObservedTriggerModel,
  resolveClientText,
  useDoubaoCatalog,
} from './DoubaoCatalogStore.ts'

export const STYLE_ELEMENT_ID = 'dsh-connect-doubao-styles'

/** Ensure plugin CSS is present in `<head>` even before Settings is opened. */
export function ensureDoubaoStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  let existing = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null
  if (existing === null) {
    existing = document.createElement('style')
    existing.id = STYLE_ELEMENT_ID
    document.head.appendChild(existing)
  }
  if (existing.textContent !== DOUBAO_CARD_CSS) {
    existing.textContent = DOUBAO_CARD_CSS
  }
}

export interface HostModelBadge {
  text: unknown
  tone?: string
}

export interface HostModelDescriptor {
  id: string
  name: string
  badge?: HostModelBadge
}

export interface ModelLabelSlotProps {
  provider: { id: string; name: string }
  model: HostModelDescriptor
  placement: 'trigger' | 'menu' | 'option'
  selected: boolean
  sessionId?: string | undefined
  t: Translate
  resolveText?: ((text: unknown) => string) | undefined
  /** Previous winning label component for non-Doubao providers (non-destructive composition). */
  PrevLabel?: ComponentType<Record<string, unknown>> | undefined
  PrevInject?: Record<string, unknown> | undefined
}

export interface ModelSelectionProjection {
  next?: { provider: string; model: string; reasoningEffort?: string } | undefined
  lastUsed?: { provider: string; model: string; reasoningEffort?: string } | undefined
}

export interface ComposerRightSlotProps {
  sessionId?: string | undefined
  useProjection?: ((key: 'modelSelection') => ModelSelectionProjection | undefined) | undefined
  t: Translate
}

/** Compact numeric multiplier for the narrow model-selector trigger button. */
export function triggerRateText(rate: DoubaoRateTag): string {
  if (rate.kind === 'ratio') return rate.text
  const m = /\d+(?:\.\d+)?\s*[xX]/.exec(rate.text)
  return m ? m[0].replace(/\s+/g, '').replace(/X$/, 'x') : rate.text
}

function RatePill({ rate, tooltip }: { rate: DoubaoRateTag; tooltip?: string | undefined }) {
  return (
    <span
      className={rate.kind === 'promo' ? 'dbq-picker-rate dbq-picker-rate-promo' : 'dbq-picker-rate'}
      {...(tooltip !== undefined ? { title: tooltip } : {})}
    >
      {rate.text}
    </span>
  )
}

function HostBadge({
  badge,
  resolveText,
}: {
  badge: HostModelBadge
  resolveText?: ((text: unknown) => string) | undefined
}) {
  const label = resolveClientText(badge.text, resolveText)
  if (label === '') return null
  return (
    <span className="dbq-host-badge" data-tone={badge.tone ?? 'neutral'}>
      {label}
    </span>
  )
}

/**
 * Custom model label rendered inside DSH's `conversation.input.model.label`.
 *
 * Non-Doubao providers keep the exact host badge+name presentation so
 * replacing the single slot never alters other providers' appearance.
 */
export function DoubaoModelOptionLabel(props: ModelLabelSlotProps) {
  const {
    provider,
    model,
    placement,
    sessionId,
    t,
    resolveText,
    PrevLabel,
    PrevInject,
  } = props
  const isDoubao = isDoubaoProviderId(provider.id)
  const catalog = useDoubaoCatalog()

  useEffect(() => {
    ensureDoubaoStyles()
  }, [])

  useEffect(() => {
    if (placement === 'trigger') {
      recordObservedTriggerModel(sessionId, { provider: provider.id, model: model.id })
    }
  }, [placement, sessionId, provider.id, model.id])

  if (!isDoubao) {
    // Forward non-Doubao models to the label component we won the single slot from
    // (preserves e.g. WorkBuddy's credit multiplier labels verbatim).
    if (PrevLabel !== undefined && PrevLabel !== (DoubaoModelOptionLabel as unknown as ComponentType<Record<string, unknown>>)) {
      return createElement(PrevLabel, {
        provider,
        model,
        placement,
        selected: props.selected,
        ...(PrevInject ?? {}),
      })
    }
    if (model.badge === undefined) return <>{model.name}</>
    return (
      <span className="dbq-host-badged">
        {placement === 'trigger' ? (
          <>
            <HostBadge badge={model.badge} resolveText={resolveText} />{' '}
          </>
        ) : null}
        <span className="dbq-host-badged-text">{model.name}</span>
        {placement === 'trigger' ? null : (
          <>
            {' '}
            <HostBadge badge={model.badge} resolveText={resolveText} />
          </>
        )}
      </span>
    )
  }

  const triggerEntry = findCatalogModelEntry(catalog, model.id)
  const triggerRate = triggerEntry?.rate ?? null

  if (placement === 'trigger') {
    // Show compact numeric multiplier on the trigger button so long promo
    // labels never stretch the button width; full verbatim tag lives in tooltip.
    return (
      <span className="dbq-picker-label" data-placement="trigger">
        <span className="dbq-picker-name">{model.name}</span>
        {triggerRate !== null && (
          <RatePill
            rate={{ kind: triggerRate.kind, text: triggerRateText(triggerRate) }}
            tooltip={`${triggerRate.text} · ${t('picker.rateTooltip')}`}
          />
        )}
      </span>
    )
  }

  const entry = findCatalogModelEntry(catalog, model.id)
  const rate = entry?.rate ?? null
  const ctxLabel = formatContextWindow(entry?.contextWindow)
  const showVision = entry?.supportsImage === true

  return (
    <span className="dbq-picker-label" data-placement={placement}>
      <span className="dbq-picker-name">{model.name}</span>
      {model.badge !== undefined && <HostBadge badge={model.badge} resolveText={resolveText} />}
      {ctxLabel !== null && <span className="dbq-picker-cap">{ctxLabel}</span>}
      {showVision && (
        <span className="dbq-vision-icon" title={t('models.visionTag')}>
          <EyeVisionIcon size={12} />
        </span>
      )}
      {rate !== null && <RatePill rate={rate} tooltip={t('picker.rateTooltip')} />}
    </span>
  )
}

// The `conversation.input.right` composer toolbar seat now hosts
// `DoubaoComposerPointsControl` (`./DoubaoPointsControl.tsx`) — remaining points
// balance instead of the model billing multiplier. Model option rows above keep
// their menu multiplier tags for model selection reference.
