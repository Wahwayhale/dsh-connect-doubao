/**
 * Card & composer mini-card styling, delivered as one scoped stylesheet string.
 *
 * Design language: "Native Precision Instrument" — deeply integrated into DSH's
 * light and dark themes via `--dsw-*` design tokens (every var() carries an
 * explicit dark fallback; zero bare hex literals). Every selector is scoped
 * under `.dbq-` and every animation honors `prefers-reduced-motion: reduce`.
 *
 * @module dsh-connect-doubao/client-styles
 */
export const DOUBAO_CARD_CSS = `
@keyframes dbq-pop-in {
  from { opacity: 0; transform: translateY(6px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes dbq-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes dbq-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

.dbq-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 20px;
  border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, #262b33));
  border-radius: 14px;
  color: var(--dsw-alias-label-primary, #e8eaed);
  background:
    radial-gradient(110% 130% at 0% 0%, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 9%, transparent), transparent 56%),
    radial-gradient(80% 100% at 100% 0%, color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 6%, transparent), transparent 52%),
    var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-3, #191c22)));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06), 0 10px 28px -18px rgba(0, 0, 0, 0.3);
  font-size: 13px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

/* ---- Bento top header ---- */
.dbq-bento {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, #21252c);
}
.dbq-bento-left {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1 1 260px;
}
.dbq-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dbq-brand-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 24%, transparent);
  flex: none;
}
.dbq-title {
  font-weight: 650;
  font-size: 15px;
  letter-spacing: -0.01em;
  color: var(--dsw-alias-label-primary, #eef2f7);
}
.dbq-sub {
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 12px;
  line-height: 1.45;
}
.dbq-bento-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}
.dbq-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #aeb6c2);
  background: var(--dsw-alias-bg-module-platform, #14181f);
  border: 1px solid var(--dsw-alias-border-l2, #232830);
}
.dbq-status-chip-ok {
  color: var(--dsw-alias-state-success-primary, #4ade80);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #4ade80) 10%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #4ade80) 26%, transparent);
}
.dbq-status-chip-warn {
  color: var(--dsw-alias-state-warn-primary, #f5a623);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 10%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 28%, transparent);
}
.dbq-bento-right {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  flex: none;
}
.dbq-hero-points-box {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}
.dbq-hero-points-label {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
}
.dbq-hero-points-val {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.15;
  color: var(--dsw-alias-label-primary, #f1f5f9);
}
.dbq-hero-points-val-low {
  color: var(--dsw-alias-state-warn-primary, #f5a623);
}
.dbq-spark-gold {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
  flex: none;
}

/* ---- Segmented tab bar (shared by settings & mini-card) ---- */
.dbq-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform, #13161c);
  border: 1px solid var(--dsw-alias-border-l2, #20252d);
}
.dbq-tab {
  flex: 1 1 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
}
.dbq-tab:hover:not(.dbq-tab-active) {
  color: var(--dsw-alias-label-primary, #e8eaed);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
}
.dbq-tab:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #60a5fa));
  outline-offset: 1px;
}
.dbq-tab-active {
  color: var(--dsw-alias-label-primary, #f1f5f9);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-3, #232833));
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #323946));
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.14);
  font-weight: 600;
}
.dbq-tab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 14%, transparent);
}

/* ---- Sections & panels ---- */
.dbq-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dbq-section + .dbq-section {
  padding-top: 14px;
  border-top: 1px solid var(--dsw-alias-border-l2, #21252c);
}
.dbq-section-title {
  font-weight: 600;
  font-size: 12px;
  letter-spacing: 0.03em;
  color: var(--dsw-alias-label-secondary, #b6bdc7);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-section-title-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dbq-count {
  color: var(--dsw-alias-label-secondary, #a8bdd4);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0;
  background: var(--dsw-alias-bg-module-platform, #1e242c);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2b323c));
  border-radius: 999px;
  padding: 1px 8px;
}
.dbq-note {
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 12px;
  line-height: 1.48;
}

/* ---- Quota & stat rows ---- */
.dbq-row {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
  border-radius: 10px;
  transition: border-color 150ms ease, background-color 150ms ease;
}
.dbq-row:hover {
  border-color: var(--dsw-alias-border-l4, #2c333d);
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform, #151920) 94%, var(--dsw-alias-label-primary, #e8eaed));
}
.dbq-row-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.dbq-label {
  font-weight: 500;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary, #dfe3e8);
}
.dbq-figure {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #eef2f7);
  white-space: nowrap;
}
.dbq-figure-sub {
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11.5px;
  font-weight: 400;
}
.dbq-row-foot {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dbq-meta {
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11.5px;
  white-space: nowrap;
}

.dbq-bar {
  height: 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #e8eaed) 10%, transparent);
  overflow: hidden;
  display: flex;
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.04));
}
.dbq-bar-thin {
  height: 5px;
}
.dbq-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--dsw-alias-state-business-primary, #3b82f6), color-mix(in srgb, var(--dsw-alias-state-business-primary, #60a5fa) 78%, white));
  transition: width 420ms cubic-bezier(0.22, 1, 0.36, 1), background 200ms ease;
}
.dbq-fill-bonus {
  height: 100%;
  background: linear-gradient(90deg, var(--dsw-alias-state-warn-label, #d97706), var(--dsw-alias-state-warn-primary, #fbbf24));
  transition: width 420ms cubic-bezier(0.22, 1, 0.36, 1);
}
.dbq-fill.dbq-warn {
  background: linear-gradient(90deg, var(--dsw-alias-state-warn-label, #d97706), var(--dsw-alias-state-warn-primary, #fbbf24));
}
.dbq-fill.dbq-full {
  background: linear-gradient(90deg, var(--dsw-alias-state-error-primary, #dc2626), color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 80%, white));
}

.dbq-balance-split {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dbq-balance-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #aeb6c2);
  background: var(--dsw-alias-bg-module-platform, #14181f);
  border: 1px solid var(--dsw-alias-border-l2, #232830);
}

/* ---- KPI bento grid ---- */
.dbq-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
}
.dbq-kpi {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
}
.dbq-kpi-label {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
}
.dbq-kpi-val {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #eef2f7);
}
.dbq-kpi-sub {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
}

/* ---- Status dots & indicators ---- */
.dbq-state {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dbq-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-state-business-primary, #4a9eff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 18%, transparent);
}
.dbq-dot.dbq-ok {
  background: var(--dsw-alias-state-success-primary, #3fb950);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 18%, transparent);
}
.dbq-dot.dbq-warn {
  background: var(--dsw-alias-state-warn-primary, #f5a623);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 18%, transparent);
}
.dbq-dot.dbq-bad {
  background: var(--dsw-alias-state-error-primary, #e5534b);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 20%, transparent);
}
.dbq-dot-pulse {
  animation: dbq-pulse 2.2s ease-in-out infinite;
}
.dbq-state-text {
  color: var(--dsw-alias-label-primary, #e8eaed);
  font-size: 12.5px;
}
.dbq-profile {
  color: var(--dsw-alias-label-tertiary, #8b929b);
  font-size: 11.5px;
  word-break: break-all;
}

/* ---- Buttons & actions ---- */
.dbq-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.dbq-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #333a44));
  background: var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-3, #20242b));
  color: var(--dsw-alias-label-primary, #e8eaed);
  border-radius: 8px;
  padding: 6px 11px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, transform 70ms ease, color 140ms ease;
}
.dbq-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-3, #272d36)) 92%, var(--dsw-alias-label-primary, #e8eaed));
  border-color: var(--dsw-alias-border-l4, #3f4956);
}
.dbq-btn:active:not(:disabled) {
  transform: scale(0.98);
}
.dbq-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #60a5fa));
  outline-offset: 2px;
}
.dbq-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.dbq-btn.dbq-primary {
  border-color: var(--dsw-static-blue-500, #3b82f6);
  background: var(--dsw-static-blue-600, #2563eb);
  color: var(--dsw-alias-label-on-color, #ffffff);
}
.dbq-btn.dbq-primary:hover:not(:disabled) {
  background: var(--dsw-static-blue-500, #2f6ff0);
  border-color: var(--dsw-static-blue-400, #60a5fa);
}
.dbq-btn.dbq-btn-gold {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 16%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #f59e0b) 78%, var(--dsw-alias-label-primary, #fde68a));
}
.dbq-btn.dbq-btn-gold:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 24%, transparent);
  border-color: var(--dsw-alias-state-warn-primary, #f59e0b);
}
.dbq-btn.dbq-dirty {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 60%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 16%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #ffd79a) 72%, var(--dsw-alias-label-primary, #ffd79a));
}
.dbq-btn.dbq-dirty:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 24%, transparent);
  border-color: var(--dsw-alias-state-warn-primary, #f5a623);
}
.dbq-btn-sm {
  padding: 4px 9px;
  font-size: 11.5px;
  border-radius: 7px;
}
.dbq-dirty-flag {
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #f5a623) 72%, var(--dsw-alias-label-primary, #f5a623));
  font-size: 12px;
}

/* ---- Models search, filters & 2-col grid ---- */
.dbq-image-text-model {
  min-width: 0;
  overflow-wrap: anywhere;
}
.dbq-image-text-model select {
  appearance: auto;
  max-width: 100%;
  min-width: 0;
  padding: 5px 8px;
  text-overflow: ellipsis;
}
.dbq-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.dbq-search-icon {
  position: absolute;
  left: 10px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
  pointer-events: none;
  display: inline-flex;
}
.dbq-search-input {
  width: 100%;
  padding: 7px 10px 7px 30px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2c333d));
  background: var(--dsw-alias-bg-module-platform, #13161b);
  color: var(--dsw-alias-label-primary, #e8eaed);
  font-size: 12.5px;
  outline: none;
  transition: border-color 140ms ease;
}
.dbq-search-input:focus {
  border-color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-filter-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.dbq-filter-chip {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, #242a33);
  background: var(--dsw-alias-bg-module-platform, #13161b);
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dbq-filter-chip:hover {
  color: var(--dsw-alias-label-primary, #e8eaed);
  border-color: var(--dsw-alias-border-l4, #38414e);
}
.dbq-filter-chip-active {
  color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 13%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 36%, transparent);
}

.dbq-models {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 7px;
}
.dbq-model {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 8px 10px;
  cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
  border-radius: 9px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dbq-model:hover {
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform, #161a20) 94%, var(--dsw-alias-label-primary, #e8eaed));
  border-color: var(--dsw-alias-border-l4, #2b323c);
}
.dbq-model-checked {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 30%, var(--dsw-alias-border-l2, #20242b));
}
.dbq-model input[type=checkbox] {
  margin: 2px 0 0;
  flex: none;
  accent-color: var(--dsw-alias-state-business-primary, #4a9eff);
  cursor: pointer;
}
.dbq-model-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}
.dbq-model-name {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  font-weight: 500;
  font-size: 12.5px;
}
.dbq-model-meta-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.dbq-badge {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #9fb2c8);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #9fb2c8) 7%, transparent);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2f3641));
  border-radius: 999px;
  padding: 0 6px;
  line-height: 17px;
}
.dbq-badge-default {
  color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 30%, transparent);
}
.dbq-badge-safe {
  color: var(--dsw-alias-state-success-primary, #3fb950);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 10%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 28%, transparent);
}
.dbq-badge-optin {
  color: var(--dsw-alias-state-warn-primary, #e0a838);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 10%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 28%, transparent);
}
.dbq-ctx-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 5px;
  border-radius: 5px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #e8eaed) 5%, transparent);
  border: 0.5px solid var(--dsw-alias-border-l2, #252b34);
}
.dbq-vision-icon {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary, #8b929b);
}
.dbq-rate {
  font-size: 10.5px;
  line-height: 17px;
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #ffcf7a) 72%, var(--dsw-alias-label-primary, #ffcf7a));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 34%, transparent);
  border-radius: 999px;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
}
.dbq-rate-promo {
  color: var(--dsw-alias-state-error-primary, #ffb4a8);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 10%, transparent);
  border-style: dashed;
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff7b72) 45%, transparent);
}
.dbq-levels {
  display: inline-flex;
  gap: 3px;
  flex-wrap: wrap;
}
.dbq-level {
  font-size: 10.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #8fa6bd);
  border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #2f3641));
  border-radius: 5px;
  padding: 0 5px;
}
.dbq-level-unverified {
  color: var(--dsw-alias-label-tertiary, #7b8a99);
  border-style: dotted;
}
.dbq-model-desc {
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11.5px;
  line-height: 1.45;
}
.dbq-saved {
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #7fd18a) 68%, var(--dsw-alias-label-primary, #7fd18a));
  font-size: 12px;
}
.dbq-error {
  color: var(--dsw-alias-state-error-primary, #ff9d99);
  font-size: 12px;
}
.dbq-save-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
}
.dbq-save-bar-dirty {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 6%, var(--dsw-alias-bg-module-platform, #13161b));
}

/* ---- Segmented preference controls & QR frame ---- */
.dbq-seg-group {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #222730);
}
.dbq-seg-btn {
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dbq-seg-btn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary, #e8eaed);
}
.dbq-seg-btn-active {
  color: var(--dsw-alias-label-primary, #f1f5f9);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-3, #242a35));
  border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l4, #333b48));
}
.dbq-pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
}
.dbq-pref-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.dbq-qr-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 14px;
  border-radius: 12px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #222730);
}
.dbq-qr-img {
  width: 196px;
  height: 196px;
  display: block;
  padding: 8px;
  border-radius: 12px;
  background: var(--dsw-static-white, #ffffff);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.16);
}
.dbq-spin {
  animation: dbq-spin 0.9s linear infinite;
}

/* ---- dialog composer model-selector & toolbar controls ---- */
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
  gap: 5px;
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
.dbq-picker-cap {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 4px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
  background: color-mix(in srgb, var(--dsw-alias-label-primary, #e8eaed) 6%, transparent);
  font-variant-numeric: tabular-nums;
}
.dbq-picker-rate {
  flex: none;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0 6px;
  font-size: 10.5px;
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

/* ---- L1 Composer trigger pill ---- */
.dbq-rate-control {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
}
.dbq-rate-trigger-text {
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-rate-trigger {
  position: relative;
  box-sizing: border-box;
  min-width: 0;
  max-width: min(100%, 152px);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: var(--dsw-radius-sm, 7px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.28));
  background: color-mix(in srgb, var(--dsw-alias-bg-module-platform, #1b1f27) 65%, transparent);
  color: var(--dsw-alias-label-secondary, #a8b0bc);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  outline: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, transform 70ms ease;
}
@media (hover: hover) {
  .dbq-rate-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
    border-color: var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.42));
    color: var(--dsw-alias-label-primary, #eef2f7);
  }
}
.dbq-rate-trigger:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #60a5fa));
  outline-offset: 1px;
}
.dbq-rate-trigger-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 45%, var(--dsw-alias-border-l4, #3a4250));
  color: var(--dsw-alias-label-primary, #eef2f7);
}
.dbq-mini-skill-trigger {
  width: 28px;
  padding: 0;
  justify-content: center;
  color: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-trigger-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-state-business-primary, #4a9eff);
}
.dbq-trigger-dot-warm {
  background: var(--dsw-alias-state-success-primary, #3fb950);
}
.dbq-trigger-dot-low {
  background: var(--dsw-alias-state-warn-primary, #e0a838);
}
.dbq-unsigned-pip {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-state-warn-primary, #f59e0b);
  box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-layer-3, #1e2127);
}
.dbq-rate-trigger-caret {
  display: inline-flex;
  align-items: center;
  opacity: 0.72;
  transition: transform 140ms ease;
}
.dbq-rate-trigger-open .dbq-rate-trigger-caret {
  transform: rotate(180deg);
}
.dbq-points-trigger-low {
  color: var(--dsw-alias-state-warn-primary, #e0a838);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a838) 10%, transparent);
}

/* ---- L2 Floating Mini-Card Popover ---- */
.dbq-rate-popover {
  position: fixed;
  z-index: 9999;
  box-sizing: border-box;
  container-type: inline-size;
  overflow-y: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  scrollbar-width: thin;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--dsw-radius-md, 12px);
  background:
    radial-gradient(120% 90% at 0% 0%, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 7%, transparent), transparent 55%),
    var(--dsw-alias-bg-layer-3, #1e2127);
  color: var(--dsw-alias-label-primary, #e6e8eb);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.32));
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.32), 0 2px 8px rgba(0, 0, 0, 0.14);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  animation: dbq-pop-in 140ms cubic-bezier(0.16, 1, 0.3, 1);
}
.dbq-rate-popover * {
  box-sizing: border-box;
}
.dbq-rate-popover > * {
  flex-shrink: 0;
}
.dbq-rate-popover .dbq-tabs {
  align-items: stretch;
}
.dbq-rate-popover .dbq-tab {
  padding: 5px 3px;
  white-space: normal;
  line-height: 1.35;
}
.dbq-rate-popover > [role="status"] {
  max-height: 4.5em;
  overflow-y: auto;
}
.dbq-rate-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-mini-head-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dbq-rate-popover-title {
  flex: none;
  font-weight: 650;
  font-size: 13px;
  letter-spacing: -0.01em;
}
.dbq-mini-plan-tag {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.14));
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22));
  white-space: nowrap;
}
.dbq-mini-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.dbq-rate-popover-refresh {
  padding: 2px 8px;
  height: 24px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dbq-rate-popover-refresh:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dbq-icon-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, #e6e8eb);
}
.dbq-icon-btn:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #60a5fa));
  outline-offset: 1px;
}
.dbq-pin-active {
  color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 14%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 32%, transparent);
}

/* ---- Mini-card Hero banner ---- */
.dbq-points-hero {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 11px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.1));
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
}
.dbq-points-hero-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dbq-points-hero-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dbq-points-hero-label {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
}
.dbq-points-hero-figure {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #eef2f7);
}
.dbq-points-low-text {
  color: var(--dsw-alias-state-warn-primary, #e0a838);
}
.dbq-points-hero-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 2px 8px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  min-height: 14px;
}
.dbq-points-hero-meta > span:first-child {
  display: flex;
  gap: 4px;
  min-width: 0;
  white-space: nowrap;
}
.dbq-points-hero-meta > span:first-child > span,
.dbq-rate-popover .dbq-balance-pill > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-rate-popover .dbq-balance-pill {
  max-width: 100%;
}
.dbq-mini-cta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 16%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #f59e0b) 78%, var(--dsw-alias-label-primary, #fde68a));
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, transform 70ms ease;
}
.dbq-mini-cta:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 25%, transparent);
}
.dbq-mini-cta:active:not(:disabled) {
  transform: scale(0.97);
}
.dbq-mini-cta:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.dbq-mini-signed-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--dsw-alias-state-success-primary, #3fb950);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 11%, transparent);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 26%, transparent);
  white-space: nowrap;
}

/* ---- Mini-card body & tabs ---- */
.dbq-mini-body {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  min-height: 0;
}
/* Scroll the content rather than compressing lists and clipping their actions. */
.dbq-mini-body > * {
  flex-shrink: 0;
}
/* When even the header and tabs need the space, scroll the whole card. */
.dbq-rate-popover[data-compact] .dbq-mini-body {
  flex: none;
  overflow: visible;
}
.dbq-points-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dbq-points-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.06));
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
.dbq-points-row[data-window] .dbq-points-row-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
.dbq-rate-popover-empty {
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  padding: 8px 4px;
  text-align: center;
}

/* ---- Mini-card consumption ledger ---- */
.dbq-points-usage-section {
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.22));
  border-radius: 8px;
  overflow: hidden;
}
.dbq-points-usage-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 3px 8px;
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
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-points-usage-summary {
  max-width: 100%;
  overflow-wrap: anywhere;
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
  max-width: 100%;
  box-sizing: border-box;
  overflow-wrap: anywhere;
  padding: 1px 6px;
  border-radius: 9px;
  font-size: 10.5px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, #9aa0a6);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 12%, transparent);
}
.dbq-points-usage-scroll {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 164px;
  overflow-y: auto;
  scrollbar-width: thin;
}
.dbq-points-usage-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 8px;
  border-radius: 7px;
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
  font-weight: 500;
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
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dbq-points-usage-clear {
  flex: none;
  padding: 2px 8px;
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

/* ---- Mini-card Tab 2: Upstream quick capability grid ---- */
.dbq-mini-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr));
  gap: 6px;
}
.dbq-mini-skill-card {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 9px;
  border-radius: 9px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, #e6e8eb);
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, transform 70ms ease;
}
.dbq-mini-skill-card:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 42%, var(--dsw-alias-border-l4, #3a4250));
}
.dbq-mini-skill-card:active {
  transform: scale(0.98);
}
.dbq-mini-skill-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  flex: none;
  color: var(--dsw-alias-state-business-primary, #4a9eff);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 12%, transparent);
}
.dbq-mini-skill-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.dbq-mini-skill-name {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #eef2f7);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-mini-skill-desc {
  font-size: 10.5px;
  line-height: 1.3;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}
.dbq-mini-cmd-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.dbq-mini-cmd-btn {
  flex: none;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 4px 8px;
  border-radius: 7px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-secondary, #aeb6c2);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.dbq-mini-cmd-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  color: var(--dsw-alias-label-primary, #eef2f7);
}
.dbq-mini-toast {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 8px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-state-success-primary, #3fb950);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 11%, transparent);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 30%, transparent);
}

/* ---- Mini-card footer ---- */
.dbq-mini-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
  border-top: 0.5px solid var(--dsw-alias-border-l4, rgba(128, 128, 128, 0.2));
  padding-top: 7px;
}
.dbq-mini-footer-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  white-space: nowrap;
}
.dbq-mini-footer-left > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
}
.dbq-mini-footer > .dbq-mini-head-left {
  flex: none;
}
@container (max-width: 250px) {
  .dbq-mini-plan-tag, .dbq-mini-footer-left > span:not(:first-child) {
    display: none;
  }
  .dbq-rate-popover-head {
    flex-wrap: wrap;
  }
}
.dbq-rate-popover-note {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, #9aa0a6);
}

/* ---- L3 Conditional Context Banner (conversation.input.above) ---- */
.dbq-banner {
  box-sizing: border-box;
  display: flex;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  max-height: 44vh;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  flex-direction: column;
  gap: 6px;
  padding: 6px 10px;
  margin-bottom: 6px;
  border-radius: 10px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, #e8eaed);
  font-size: 12px;
  line-height: 1.35;
  animation: dbq-pop-in 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
.dbq-banner.dbq-banner-info {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 36%, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28)));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4a9eff) 8%, var(--dsw-alias-bg-layer-2, #181c22));
}
.dbq-banner.dbq-banner-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 42%, var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28)));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 9%, var(--dsw-alias-bg-layer-2, #181c22));
}
.dbq-banner-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.dbq-banner-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}
.dbq-banner-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
.dbq-banner-actions {
  display: inline-flex;
  flex-wrap: wrap;
  max-width: 100%;
  align-items: center;
  gap: 5px;
  flex: none;
}
.dbq-banner-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-3, #20242b));
  color: var(--dsw-alias-label-primary, #e8eaed);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.dbq-banner-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.18));
}
.dbq-banner-btn.dbq-banner-btn-primary {
  background: var(--dsw-alias-state-business-primary, #3b82f6);
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
  color: var(--dsw-alias-label-on-primary, #ffffff);
}
.dbq-banner-btn.dbq-banner-btn-danger {
  color: var(--dsw-alias-state-error-primary, #f87171);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 38%, transparent);
}
.dbq-banner-btn:disabled {
  cursor: not-allowed;
  opacity: .55;
}
.dbq-banner-revise {
  background: none;
  padding: 0;
  border: none;
  box-shadow: none;
  font: inherit;
}
.dbq-workflows, .dbq-workflow-field, .dbq-banner-revise {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dbq-workflows {
  flex: none;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l3, #333a44);
  font-size: 12px;
}
.dbq-workflow-note {
  flex: 1 1 auto;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #a6adb8);
}
.dbq-banner-input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  resize: vertical;
  min-height: 3.8em;
  max-height: 22vh;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l3, #333a44);
  background: var(--dsw-alias-bg-layer-1, #12151a);
  color: var(--dsw-alias-label-primary, #eef2f7);
  font: inherit;
  line-height: 1.45;
}
.dbq-banner-input:focus-visible, .dbq-workflow-output:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #4a9eff);
  outline-offset: -2px;
}
.dbq-banner > * { flex-shrink: 0; }
.dbq-workflow-output {
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-y: auto;
  max-height: 22vh;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1, #12151a);
  line-height: 1.55;
  user-select: text;
}
.dbq-banner-row > .dbq-workflow-output { flex: 1 1 180px; }
.dbq-workflow-output[role="alert"], .dbq-banner-revise [role="alert"] {
  color: var(--dsw-alias-state-error-primary, #f87171);
}

/* ---- Cloud sessions list & local skill dirs & diagnostics ---- */
.dbq-session-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
}
.dbq-session-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
  flex-wrap: wrap;
}
.dbq-session-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 180px;
}
.dbq-session-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #eef2f7);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-session-meta {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.dbq-session-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.dbq-mini-cloud-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dbq-mini-cloud-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 7px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-module-platform, rgba(128, 128, 128, 0.08));
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
}
.dbq-mini-cloud-title {
  font-size: 11px;
  color: var(--dsw-alias-label-primary, #e8eaed);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
  min-width: 0;
}
.dbq-dir-input-row {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.dbq-dir-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.dbq-dir-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #aeb6c2);
  word-break: break-all;
}
.dbq-live-skill-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 6px;
  max-height: 240px;
  overflow-y: auto;
}
.dbq-live-skill-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #20242b);
}
.dbq-live-skill-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dbq-live-skill-name {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #eef2f7);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-live-skill-desc {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, #8b929b);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dbq-diag-box {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 11px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-module-platform, #13161b);
  border: 1px solid var(--dsw-alias-border-l2, #22262e);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #aeb6c2);
}
.dbq-diag-note {
  line-height: 1.45;
  color: var(--dsw-alias-label-primary, #e8eaed);
}

@media (prefers-reduced-motion: reduce) {
  .dbq-fill, .dbq-fill-bonus, .dbq-btn, .dbq-row, .dbq-model, .dbq-rate-trigger,
  .dbq-tab, .dbq-rate-trigger-caret, .dbq-mini-skill-card, .dbq-mini-cta, .dbq-banner-btn {
    transition: none;
  }
  .dbq-rate-popover, .dbq-spin, .dbq-dot-pulse, .dbq-banner {
    animation: none;
  }
}
`
