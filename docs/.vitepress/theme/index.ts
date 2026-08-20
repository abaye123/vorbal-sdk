import DefaultTheme from 'vitepress/theme'
import type { Theme } from 'vitepress'
import './rtl.css'

/**
 * The default theme plus right-to-left corrections.
 *
 * VitePress applies `dir="rtl"` from the locale config, which handles text
 * flow. `rtl.css` fixes the parts of the default theme that use physical
 * positioning and would otherwise stay on the left.
 */
export default {
  extends: DefaultTheme,
} satisfies Theme
