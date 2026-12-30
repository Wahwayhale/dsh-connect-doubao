import { describe, expect, it } from 'vitest'
import { DOUBAO_CARD_CSS } from '../src/client/styles.ts'

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function ruleBodyFor(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  if (match === null) throw new Error(`CSS rule not found: ${selector}`)
  return match[1] ?? ''
}

function findBareHexLiterals(css: string): string[] {
  const bare: string[] = []
  const stack: Array<{ isVar: boolean; seenComma: boolean }> = []
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!
    if (ch === '(') {
      const before = css.slice(Math.max(0, i - 4), i)
      const isVar = /(?:^|[^a-zA-Z0-9_-])var$/.test(before)
      stack.push({ isVar, seenComma: false })
      continue
    }
    if (ch === ',') {
      const top = stack.at(-1)
      if (top !== undefined) top.seenComma = true
      continue
    }
    if (ch === ')') {
      stack.pop()
      continue
    }
    if (ch === '#') {
      const hex = /^#[0-9a-fA-F]{3,8}\b/.exec(css.slice(i))
      if (hex !== null) {
        const inVarFallback = stack.some(frame => frame.isVar && frame.seenComma)
        if (!inVarFallback) bare.push(hex[0])
        i += hex[0].length - 1
      }
    }
  }
  return bare
}

function findDswVarCallsWithoutFallback(css: string): string[] {
  const missing: string[] = []
  const varRe = /(?:^|[^a-zA-Z0-9_-])var\(/g
  for (const match of css.matchAll(varRe)) {
    const openIdx = match.index! + match[0].length - 1
    let depth = 1
    let commaIdx = -1
    let closeIdx = -1
    for (let i = openIdx + 1; i < css.length; i++) {
      const ch = css[i]!
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) {
          closeIdx = i
          break
        }
      } else if (ch === ',' && depth === 1 && commaIdx === -1) {
        commaIdx = i
      }
    }
    if (closeIdx === -1) {
      missing.push(css.slice(openIdx, openIdx + 40))
      continue
    }
    const inner = css.slice(openIdx + 1, closeIdx).trim()
    if (!inner.startsWith('--dsw-')) continue
    const fallback = commaIdx === -1 ? '' : css.slice(commaIdx + 1, closeIdx).trim()
    if (fallback === '') missing.push(`var(${inner})`)
  }
  return missing
}

function collectRuleSelectors(css: string): string[] {
  const selectors: string[] = []
  let i = 0
  while (i < css.length) {
    const open = css.indexOf('{', i)
    if (open === -1) break
    const header = css.slice(i, open).trim()
    let depth = 1
    let cursor = open + 1
    while (cursor < css.length && depth > 0) {
      if (css[cursor] === '{') depth++
      else if (css[cursor] === '}') depth--
      cursor++
    }
    const inner = css.slice(open + 1, cursor - 1)
    if (header.startsWith('@keyframes')) {
      const name = header.replace(/^@keyframes\s+/, '').trim()
      if (!name.startsWith('dbq-')) selectors.push(`@keyframes ${name}`)
    } else if (header.startsWith('@')) {
      selectors.push(...collectRuleSelectors(inner))
    } else if (header !== '') {
      selectors.push(...header.split(',').map(part => part.trim()).filter(Boolean))
    }
    i = cursor
  }
  return selectors
}

describe('DOUBAO_CARD_CSS theme token adaptation (issue #38)', () => {
  const css = stripComments(DOUBAO_CARD_CSS)

  it('uses host --dsw-* tokens across core card selectors', () => {
    const selectors = [
      '.dbq-card',
      '.dbq-section + .dbq-section',
      '.dbq-row',
      '.dbq-model',
      '.dbq-btn',
      '.dbq-btn.dbq-dirty',
      '.dbq-badge',
      '.dbq-rate',
      '.dbq-rate-promo',
      '.dbq-saved',
      '.dbq-error',
      '.dbq-bar',
    ]
    for (const selector of selectors) {
      expect(ruleBodyFor(css, selector), `${selector} should reference --dsw-*`).toContain('var(--dsw-')
    }
  })

  it('keeps no bare hardcoded hex colors outside var() fallbacks', () => {
    expect(findBareHexLiterals(css)).toEqual([])
  })

  it('provides a non-empty fallback for every --dsw-* var() reference', () => {
    expect(findDswVarCallsWithoutFallback(css)).toEqual([])
  })

  it('preserves structural balance, dbq- scoping, and reduced-motion rules', () => {
    const openBraces = (css.match(/\{/g) ?? []).length
    const closeBraces = (css.match(/\}/g) ?? []).length
    const openParens = (css.match(/\(/g) ?? []).length
    const closeParens = (css.match(/\)/g) ?? []).length
    expect(openBraces).toBe(closeBraces)
    expect(openParens).toBe(closeParens)

    const selectors = collectRuleSelectors(css)
    expect(selectors.length).toBeGreaterThan(0)
    const unscoped = selectors.filter(selector => !selector.startsWith('.dbq-'))
    expect(unscoped).toEqual([])

    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
  })
})
