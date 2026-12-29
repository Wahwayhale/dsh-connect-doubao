/**
 * Card styling, delivered as one scoped stylesheet string.
 *
 * A string (not a CSS import) because the browser bundle is injected into the
 * host page at runtime: a `import './x.css'` would need a bundler plugin the
 * client build deliberately does not use, and a `<style>` element inserted on
 * mount keeps the card self-contained.
 *
 * Every selector is namespaced under `dbq-` so nothing here can reach a host
 * element, and every colour reads a DSH `--dsw-*` theme token with an explicit
 * dark fallback inside `var(--dsw-..., <fallback>)` — so light and dark themes
 * follow the host while remaining readable if a host omits or renames a token.
 *
 * Colours are checked for contrast against their own background (all text
 * pairs are >= 4.5:1, the WCAG AA threshold for body text).
 *
 * Visual hierarchy: one soft surface for the card, one raised panel per quota
 * window, a hairline between sections, and exactly one loud element per row
 * (the "what is left" figure). Numbers use tabular figures so a countdown
 * ticking every second does not make the line jitter.
 *
 * @module dsh-connect-doubao/client-styles
 */
export const DOUBAO_CARD_CSS = `
.dbq-card { display: flex; flex-direction: column; gap: 16px; padding: 16px 18px;
  border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, #262b33));
  border-radius: 14px; color: var(--dsw-alias-label-primary, #e8eaed);
  background:
    radial-gradient(120% 150% at 0% 0%, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 10%, transparent), transparent 58%),
    var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-3, #191c22)));
  box-shadow: 0 1px 2px rgba(0, 0, 0, .06), 0 8px 24px -16px rgba(0, 0, 0, .28);
  font-size: 13px; line-height: 1.55; font-variant-numeric: tabular-nums; }

.dbq-head { display: flex; align-items: baseline; justify-content: space-between;
  gap: 12px; padding-bottom: 2px; }
.dbq-title { font-weight: 600; font-size: 15px; letter-spacing: .01em; }
.dbq-sub { color: var(--dsw-alias-label-secondary, #9aa0a6); font-size: 12px; }

.dbq-section { display: flex; flex-direction: column; gap: 10px; }
/* Hairline instead of a box per section: five bordered boxes read as a form,
   one card with dividers reads as a panel. */
.dbq-section + .dbq-section { padding-top: 16px; border-top: 1px solid var(--dsw-alias-border-l2, #21252c); }
.dbq-section-title { font-weight: 600; font-size: 12px; letter-spacing: .05em;
  color: var(--dsw-alias-label-secondary, #b6bdc7); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
/* Counts and the plan name double as a pill, so they stop competing with the
   section label for the same visual weight. */
.dbq-count { color: var(--dsw-alias-label-secondary, #a8bdd4); font-size: 11px; font-weight: 500; letter-spacing: 0;
  background: var(--dsw-alias-bg-module-platform, #1e242c);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2b323c));
  border-radius: 999px; padding: 1px 8px; }
.dbq-note { color: var(--dsw-alias-label-secondary, #9aa0a6); font-size: 12px; }

/* One raised panel per window: the row is the unit of the quota area, so it
   carries the surface instead of sitting bare on the card. */
.dbq-row { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b); border-radius: 10px;
  transition: border-color .15s ease, background .15s ease; }
.dbq-row:hover { border-color: var(--dsw-alias-border-l4, #2c333d);
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform, #151920) 94%, var(--dsw-alias-label-primary, #e8eaed)); }
.dbq-row-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.dbq-label { font-weight: 500; font-size: 12.5px; color: var(--dsw-alias-label-primary, #dfe3e8); }
/* The loud element of the row: what is left, at a size the eye lands on first. */
.dbq-figure { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, #eef2f7); white-space: nowrap; }
.dbq-figure-sub { color: var(--dsw-alias-label-secondary, #9aa0a6); font-size: 12px; font-weight: 400; }
.dbq-row-foot { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dbq-meta { color: var(--dsw-alias-label-secondary, #9aa0a6); font-size: 11.5px; white-space: nowrap; }
.dbq-bar { height: 8px; border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #e8eaed) 10%, transparent); overflow: hidden;
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1, rgba(255, 255, 255, .04)); }
.dbq-fill { height: 100%; border-radius: 999px;
  background: linear-gradient(90deg, var(--dsw-alias-state-business-primary, #3b82f6), color-mix(in srgb, var(--dsw-alias-state-business-primary, #60a5fa) 78%, white));
  box-shadow: 0 0 10px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 35%, transparent);
  transition: width .5s cubic-bezier(.22, .61, .36, 1), background .2s ease; }
.dbq-fill.dbq-warn { background: linear-gradient(90deg, var(--dsw-alias-state-warn-label, #d97706), var(--dsw-alias-state-warn-primary, #fbbf24));
  box-shadow: 0 0 10px color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 35%, transparent); }
.dbq-fill.dbq-full { background: linear-gradient(90deg, var(--dsw-alias-state-error-primary, #dc2626), color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 80%, white));
  box-shadow: 0 0 10px color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 35%, transparent); }

.dbq-state { display: flex; align-items: center; gap: 8px; }
.dbq-dot { width: 8px; height: 8px; border-radius: 999px; flex: none;
  background: var(--dsw-alias-state-business-primary, #4a9eff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 18%, transparent); }
.dbq-dot.dbq-warn { background: var(--dsw-alias-state-warn-primary, #f5a623);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 18%, transparent); }
.dbq-dot.dbq-bad { background: var(--dsw-alias-state-error-primary, #e5534b);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 20%, transparent); }
.dbq-state-text { color: var(--dsw-alias-label-primary, #e8eaed); }
.dbq-profile { color: var(--dsw-alias-label-tertiary, #8b929b); font-size: 11.5px; word-break: break-all; }

.dbq-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dbq-btn { appearance: none;
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #333a44));
  background: var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-3, #20242b));
  color: var(--dsw-alias-label-primary, #e8eaed);
  border-radius: 8px; padding: 6px 11px; font-size: 12px; font-weight: 500; cursor: pointer;
  transition: background .15s ease, border-color .15s ease, transform .06s ease; }
.dbq-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-3, #272d36)) 92%, var(--dsw-alias-label-primary, #e8eaed));
  border-color: var(--dsw-alias-border-l4, #3f4956); }
.dbq-btn:active:not(:disabled) { transform: translateY(1px); }
.dbq-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #60a5fa)); outline-offset: 2px; }
.dbq-btn:disabled { opacity: .45; cursor: not-allowed; }
.dbq-btn.dbq-primary { border-color: var(--dsw-static-blue-500, #3b82f6);
  background: var(--dsw-static-blue-600, #2563eb); color: var(--dsw-alias-label-on-color, #fff); }
.dbq-btn.dbq-primary:hover:not(:disabled) { background: var(--dsw-static-blue-500, #2f6ff0);
  border-color: var(--dsw-static-blue-400, #60a5fa); }
.dbq-btn.dbq-dirty { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 60%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 16%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #ffd79a) 72%, var(--dsw-alias-label-primary, #ffd79a)); }
.dbq-btn.dbq-dirty:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 24%, transparent);
  border-color: var(--dsw-alias-state-warn-primary, #f5a623); }
.dbq-dirty-flag { color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #f5a623) 72%, var(--dsw-alias-label-primary, #f5a623)); font-size: 12px; }

.dbq-models { display: flex; flex-direction: column; gap: 6px; }
.dbq-model { display: flex; align-items: flex-start; gap: 9px; padding: 7px 10px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2, #20242b); border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  transition: background .15s ease, border-color .15s ease; }
.dbq-model:hover {
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform, #161a20) 94%, var(--dsw-alias-label-primary, #e8eaed));
  border-color: var(--dsw-alias-border-l4, #2b323c); }
.dbq-model input[type=checkbox] { margin: 2px 0 0; flex: none; accent-color: var(--dsw-alias-state-business-primary, #4a9eff); }
.dbq-model-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dbq-model-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dbq-badge { font-size: 11px; color: var(--dsw-alias-label-secondary, #9fb2c8);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #9fb2c8) 7%, transparent);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2f3641));
  border-radius: 999px; padding: 0 7px; }
/* The multiplier the client menu prints next to a model. Monospace-ish and
   narrow so a column of them lines up; a campaign tag is outlined instead of
   filled so a temporary promo cannot read as the standing price. */
.dbq-rate { font-size: 11px;
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #ffcf7a) 72%, var(--dsw-alias-label-primary, #ffcf7a));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 34%, transparent);
  border-radius: 999px; padding: 0 7px; font-variant-numeric: tabular-nums; }
.dbq-rate-promo { color: var(--dsw-alias-state-error-primary, #ffb4a8);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 10%, transparent);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent); }
/* The thinking ladder a model offers. A level the client declares but no real
   request has exercised yet is dimmed and dotted, never silently dropped. */
.dbq-levels { display: inline-flex; gap: 4px; flex-wrap: wrap; }
.dbq-level { font-size: 11px; color: var(--dsw-alias-label-secondary, #8fa6bd);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2f3641)); border-radius: 6px;
  padding: 0 5px; }
.dbq-level-unverified { color: var(--dsw-alias-label-tertiary, #7b8a99); border-style: dotted; }
.dbq-model-desc { color: var(--dsw-alias-label-secondary, #9aa0a6); font-size: 11px; }
.dbq-saved { color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #7fd18a) 62%, var(--dsw-alias-label-primary, #7fd18a)); font-size: 12px; }
.dbq-error { color: var(--dsw-alias-state-error-primary, #ff9d99); font-size: 12px; }

@media (prefers-reduced-motion: reduce) {
  .dbq-fill, .dbq-btn, .dbq-row, .dbq-model, .dbq-rate-trigger { transition: none; }
}

/* ---- dialog composer model-selector & toolbar multiplier control ---- */
.dbq-host-badged {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  vertical-align: baseline;
  white-space: nowrap;
}
.dbq-host-badged-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-host-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 17px;
  font-weight: 500;
  white-space: nowrap;
}
.dbq-host-badge[data-tone="outline"] {
  border: 0.5px solid var(--dsw-alias-border-l4, #3a404a);
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-host-badge[data-tone="solid"] {
  background: var(--dsw-alias-label-primary, #e6e8eb);
  color: var(--dsw-alias-bg-layer-3, #181a1f);
}
.dbq-host-badge[data-tone="neutral"] {
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-secondary, #9aa0a6);
}
.dbq-host-badge[data-tone="quiet"] {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-host-badge[data-tone="success"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.dbq-host-badge[data-tone="info"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 10%, transparent);
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-host-badge[data-tone="warning"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary, #d29922);
}
.dbq-host-badge[data-tone="danger"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #f85149) 10%, transparent);
  color: var(--dsw-alias-state-error-primary, #f85149);
}

.dbq-picker-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
}
.dbq-picker-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-picker-rate {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0 6px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--dsw-alias-state-warn-primary, #e0a838);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 12%, transparent);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 32%, transparent);
}
.dbq-picker-rate-promo {
  color: var(--dsw-alias-state-error-primary, #ff7b72);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 10%, transparent);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}

.dbq-rate-control {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
}
.dbq-rate-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .dbq-rate-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
    color: var(--dsw-alias-label-primary, #e6e8eb);
  }
}
.dbq-rate-trigger-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-rate-trigger-promo {
  color: var(--dsw-alias-state-error-primary, #ff7b72);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}
.dbq-rate-trigger-caret {
  font-size: 10px;
  opacity: 0.75;
}

.dbq-rate-popover {
  position: fixed;
  z-index: 9999;
  width: min(340px, calc(100vw - 24px));
  max-height: min(380px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-alias-bg-layer-3, #1e2127);
  color: var(--dsw-alias-label-primary, #e6e8eb);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
  font-size: 12px;
}
.dbq-rate-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-rate-popover-title {
  font-weight: 600;
  font-size: 13px;
}
.dbq-rate-popover-refresh {
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11px;
  cursor: pointer;
}
.dbq-rate-popover-refresh:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-rate-popover-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  max-height: 250px;
}
.dbq-rate-popover-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dbq-rate-popover-row-active {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
}
.dbq-rate-popover-model {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dbq-rate-popover-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-rate-current-tag {
  flex: none;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 14%, transparent);
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-rate-popover-missing,
.dbq-rate-popover-empty {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-rate-popover-note {
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  border-top: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2));
  padding-top: 6px;
}

/* ---- composer points-balance control ---- */
.dbq-points-trigger-low {
  color: var(--dsw-alias-state-warn-primary, #e0a838);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 10%, transparent);
}
.dbq-points-popover {
  width: min(370px, calc(100vw - 24px));
  max-height: min(620px, calc(100vh - 80px));
}
.dbq-points-hero {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.1));
}
.dbq-points-hero-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.dbq-points-hero-label {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
}
.dbq-points-hero-figure {
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-points-low-text {
  color: var(--dsw-alias-state-warn-primary, #e0a838);
}
.dbq-points-hero-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  min-height: 14px;
}
.dbq-points-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
  max-height: 165px;
}
.dbq-points-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2));
}
.dbq-points-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-points-row-label {
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-points-row-figure {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-points-row-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-points-row-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}

/* ---- composer points consumption (collapsible, scrollable) ---- */
.dbq-points-usage-section {
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22));
  border-radius: var(--dsw-radius-sm, 6px);
  overflow: hidden;
}
.dbq-points-usage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.1));
  color: var(--dsw-alias-label-primary, #e6e8eb);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}
.dbq-points-usage-head:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
}
.dbq-points-usage-head-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.dbq-points-usage-caret {
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-points-usage-summary {
  flex: none;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-points-usage-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 8px 8px;
}
.dbq-points-usage-models {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.dbq-points-usage-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 12%, transparent);
}
.dbq-points-usage-scroll {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 180px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.dbq-points-usage-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 7px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-3, #1e2127);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.16));
}
.dbq-points-usage-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-points-usage-model {
  font-size: 12px;
  color: var(--dsw-alias-label-primary, #e6e8eb);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-points-cost-num {
  flex: none;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-state-warn-primary, #e0a838);
}
.dbq-points-cost-zero {
  flex: none;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-points-usage-item-meta {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-points-usage-empty {
  padding: 10px 6px;
  text-align: center;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-points-usage-actions {
  display: flex;
  justify-content: flex-end;
}
.dbq-points-usage-clear {
  padding: 1px 7px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  font-size: 10.5px;
  cursor: pointer;
}
.dbq-points-usage-clear:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, #e6e8eb);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
}
`