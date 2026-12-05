// DragBehaviour.test.js — Clic droit et drag & drop dans la WebView.
//
// Deux bugs constatés en vrai dans l'app (2026-12-05) :
//  1. Clic droit hors d'un élément géré → menu natif WKWebView (« Reload » /
//     « Inspect Element ») au lieu du menu de l'app.
//  2. Drag d'une ligne/carte → WKWebView démarre sa sélection de texte native.
//     `user-select: none` sur <body> ne suffit pas (invérifiable sous Chromium,
//     où la sélection ne se produit pas) : il faut preventDefault() au mousedown.

import { describe, test, expect, beforeAll } from '@jest/globals'
import { readFileSync } from 'fs'

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')

describe('renderer.js — menu natif de la WebView', () => {
  let js
  beforeAll(() => { js = read('renderer.js') })

  test('une garde contextmenu globale existe au niveau document', () => {
    expect(js).toMatch(/document\.addEventListener\('contextmenu'/)
  })

  test('la garde appelle preventDefault', () => {
    const guard = js.slice(js.indexOf("document.addEventListener('contextmenu'"))
    expect(guard.slice(0, 300)).toContain('e.preventDefault()')
  })

  test('les champs éditables gardent le menu système (copier / coller)', () => {
    const guard = js.slice(js.indexOf("document.addEventListener('contextmenu'"), js.indexOf("document.addEventListener('contextmenu'") + 300)
    expect(guard).toContain('input')
    expect(guard).toContain('textarea')
    expect(guard).toContain('contenteditable')
  })
})

describe('drag.js — armement du drag', () => {
  let js
  beforeAll(() => { js = read('drag.js') })

  test('bouton gauche uniquement (le clic droit n\'arme pas de drag)', () => {
    expect(js).toMatch(/if \(e\.button !== 0\) return false/)
  })

  test('preventDefault au mousedown (coupe la sélection native WKWebView)', () => {
    const arm = js.slice(js.indexOf('function armDrag'), js.indexOf('function armDrag') + 700)
    expect(arm).toContain('e.preventDefault()')
  })

  test('les contrôles (boutons, champs, liens) n\'arment pas de drag', () => {
    const arm = js.slice(js.indexOf('function armDrag'), js.indexOf('function armDrag') + 700)
    expect(arm).toMatch(/closest\('button, input, textarea, a, \[contenteditable="true"\]'\)/)
  })

  test('les trois prepare*Drag passent par armDrag (une seule garde)', () => {
    for (const fn of ['prepareCustomDrag', 'prepareAlbumDrag', 'prepareArtistDrag']) {
      const body = js.slice(js.indexOf(`export function ${fn}`), js.indexOf(`export function ${fn}`) + 260)
      expect(body).toContain('armDrag(e,')
    }
  })

  test('Escape annule aussi un drag seulement armé (bug connu corrigé)', () => {
    const esc = js.slice(js.indexOf("e.key === 'Escape'"), js.indexOf("e.key === 'Escape'") + 220)
    expect(esc).toContain('isPotentialDrag')
    expect(esc).toContain('endDrag()')
  })
})

describe('drag.js — ghost', () => {
  let js
  beforeAll(() => { js = read('drag.js') })

  test('le titre et le sous-titre passent par textContent, jamais innerHTML', () => {
    const build = js.slice(js.indexOf('function buildGhostContent'), js.indexOf('function buildGhostContent') + 1200)
    expect(build).toContain('title.textContent = info.title')
    expect(build).toContain('sub.textContent = info.subtitle')
    // Le seul innerHTML autorisé est l'icône interne (constante du module)
    const innerHtmlUses = build.match(/innerHTML\s*=/g) || []
    expect(innerHtmlUses).toHaveLength(1)
    expect(build).toMatch(/innerHTML = GHOST_ICONS/)
  })

  test('le suivi du curseur passe par transform + requestAnimationFrame', () => {
    expect(js).toContain('translate3d(')
    expect(js).toContain('requestAnimationFrame')
    // left/top en pixels = reflow à chaque frame
    expect(js).not.toMatch(/ghost\.style\.(left|top)\s*=/)
  })
})

describe('styles.css — drag & drop', () => {
  let css
  beforeAll(() => { css = read('styles.css') })

  test('.drag-ghost est stylé en CSS (plus de cssText inline en JS)', () => {
    expect(css).toMatch(/\.drag-ghost\s*\{/)
    expect(read('drag.js')).not.toContain('cssText')
  })

  test('.drag-ghost ne fixe pas transform (piloté en JS pour le suivi curseur)', () => {
    const rule = css.slice(css.indexOf('.drag-ghost {'), css.indexOf('.drag-ghost.visible'))
    expect(rule).not.toMatch(/^\s{2}transform:/m)
  })

  test('-webkit-user-drag: none sur les items dragués et leurs enfants', () => {
    expect(css).toContain('-webkit-user-drag: none')
    expect(css).toMatch(/\.album-card \*/)
  })

  test('la zone vide de la sidebar affiche une cible de drop', () => {
    expect(css).toMatch(/\.playlists-list\.drag-over-empty::after/)
  })
})
