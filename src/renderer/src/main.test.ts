/**
 * Tripwire for the root provider order. The confirm dialog is rendered by
 * ConfirmProvider and contains Tip tooltips; Radix tooltips throw when they
 * are not inside TooltipProvider, which unmounts the whole app (blank window
 * on every confirm). So TooltipProvider must enclose ConfirmProvider, and an
 * error boundary must enclose both.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

describe('renderer root', () => {
  const source = readFileSync(path.join(__dirname, 'main.tsx'), 'utf8')
  const open = (tag: string): number => source.indexOf(`<${tag}`)
  const close = (tag: string): number => source.indexOf(`</${tag}>`)

  it('nests ConfirmProvider inside TooltipProvider inside ErrorBoundary', () => {
    for (const tag of ['ErrorBoundary', 'TooltipProvider', 'ConfirmProvider']) {
      expect(open(tag)).toBeGreaterThan(-1)
      expect(close(tag)).toBeGreaterThan(open(tag))
    }
    expect(open('ErrorBoundary')).toBeLessThan(open('TooltipProvider'))
    expect(open('TooltipProvider')).toBeLessThan(open('ConfirmProvider'))
    expect(close('ConfirmProvider')).toBeLessThan(close('TooltipProvider'))
    expect(close('TooltipProvider')).toBeLessThan(close('ErrorBoundary'))
  })
})
