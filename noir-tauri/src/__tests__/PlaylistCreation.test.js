// PlaylistCreation.test.js — Création de playlist depuis la sidebar, le clic droit
// (track / album / artiste) et le drag & drop.
//
// Bug corrigé (racine) : #playlist-submenu était un ENFANT de #context-menu.
// .context-menu a backdrop-filter + une animation transform → il devient le
// containing block des descendants position:fixed, et son overflow:hidden les
// découpe. Le sous-menu « Add to playlist » était donc décalé puis invisible :
// aucun moyen d'ajouter une track à une playlist par clic droit.

import { describe, test, expect, beforeAll, beforeEach } from '@jest/globals'
import { readFileSync } from 'fs'

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')

let playlistsModule, app

beforeAll(async () => {
  playlistsModule = await import('../playlists.js')
  app = (await import('../app.js')).app
})

// ------------------------------------------------------------------
// 1. Structure DOM : le sous-menu doit vivre hors du menu contextuel
// ------------------------------------------------------------------
describe('index.html — sous-menu playlists hors de #context-menu', () => {
  let html
  beforeAll(() => { html = read('index.html') })

  test('#playlist-submenu existe', () => {
    expect(html).toContain('id="playlist-submenu"')
  })

  test('#playlist-submenu n\'est PAS imbriqué dans #context-menu', () => {
    const ctxStart = html.indexOf('<div id="context-menu"')
    expect(ctxStart).toBeGreaterThan(-1)

    // Fin du bloc #context-menu : son dernier item est "Remove from library"
    const ctxEnd = html.indexOf('</div>', html.indexOf('Remove from library', ctxStart))
    const submenuPos = html.indexOf('id="playlist-submenu"')

    expect(submenuPos).toBeGreaterThan(ctxEnd)
  })

  test('le bouton « New playlist... » du sous-menu est généré en JS, pas en dur', () => {
    // Sinon il apparaît deux fois (markup statique + renderPlaylistChooser)
    expect(html).not.toContain('data-action="create-new-playlist"')
  })
})

describe('styles.css — pourquoi le sous-menu ne peut pas être imbriqué', () => {
  test('.context-menu a overflow:hidden ET backdrop-filter (containing block)', () => {
    const css = read('styles.css')
    expect(css).toMatch(/\.context-menu\s*\{[^}]*overflow:\s*hidden/)
    expect(css).toMatch(/\.context-menu\s*\{[^}]*backdrop-filter/)
  })
})

// ------------------------------------------------------------------
// 2. Menus contextuels : album et artiste exposent les actions playlist
// ------------------------------------------------------------------
describe('panels.js — clic droit sur un album ou un artiste', () => {
  let js
  beforeAll(() => { js = read('panels.js') })

  test('le menu album propose « Add to playlist »', () => {
    expect(js).toContain('data-action="add-album-to-playlist"')
  })

  test('le menu album propose toujours « Create playlist from this album »', () => {
    expect(js).toContain('data-action="create-playlist-from-album"')
  })

  test('le menu artiste propose « Add to playlist »', () => {
    expect(js).toContain('data-action="add-artist-to-playlist"')
  })

  test('le menu artiste propose « Create playlist from this artist »', () => {
    expect(js).toContain('data-action="create-playlist-from-artist"')
  })

  test('closeContextMenu() ferme aussi le sous-menu (il n\'est plus un enfant)', () => {
    const fn = js.slice(js.indexOf('export function closeContextMenu'))
      .slice(0, js.slice(js.indexOf('export function closeContextMenu')).indexOf('\n}') + 2)
    expect(fn).toContain('playlist-submenu')
  })
})

// ------------------------------------------------------------------
// 3. Drag & drop : track, album ET artiste
// ------------------------------------------------------------------
describe('drag.js — drop sur une playlist', () => {
  let js
  beforeAll(() => { js = read('drag.js') })

  test('un artiste peut être dragué', () => {
    expect(js).toContain('export function prepareArtistDrag')
    expect(js).toContain('artistKey: null')
  })

  test('le drop ajoute les tracks en UN seul lot (pas une boucle de reloads)', () => {
    expect(js).toContain('app.addTracksToPlaylist')
    expect(js).not.toMatch(/for \(const track of album\.tracks\) \{\s*await app\.addTrackToPlaylist/)
  })

  test('le drop dans la zone vide crée une playlist pour album, artiste ou track', () => {
    expect(js).toContain('app.createPlaylistFromAlbum')
    expect(js).toContain('app.createPlaylistFromArtist')
    expect(js).toContain('app.createPlaylistFromTracks')
  })
})

// ------------------------------------------------------------------
// 4. Logique pure : tri des tracks
// ------------------------------------------------------------------
describe('sortTracksForPlaylist', () => {
  const t = (album, disc, track) => ({ path: `${album}-${disc}-${track}`, metadata: { album, disc, track } })

  test('trie par album, puis disc, puis numéro de piste', () => {
    const input = [t('B', 1, 2), t('A', 2, 1), t('A', 1, 3), t('A', 1, 1), t('B', 1, 1)]
    expect(playlistsModule.sortTracksForPlaylist(input).map(x => x.path))
      .toEqual(['A-1-1', 'A-1-3', 'A-2-1', 'B-1-1', 'B-1-2'])
  })

  test('ne mute pas le tableau source', () => {
    const input = [t('B', 1, 1), t('A', 1, 1)]
    const copy = [...input]
    playlistsModule.sortTracksForPlaylist(input)
    expect(input).toEqual(copy)
  })

  test('métadonnées manquantes : disc et track par défaut, pas de crash', () => {
    const input = [{ path: 'x', metadata: {} }, { path: 'y', metadata: { album: 'A', track: 1 } }]
    expect(() => playlistsModule.sortTracksForPlaylist(input)).not.toThrow()
  })
})

// ------------------------------------------------------------------
// 5. Ajout par lot : un seul rechargement, une seule notification
// ------------------------------------------------------------------
describe('addTracksToPlaylist', () => {
  let calls

  beforeEach(() => {
    calls = []
    globalThis.__clearInvokeResponses()
    globalThis.__setInvokeResponse('get_playlists', () => {
      calls.push('get_playlists')
      return [{ id: 'p1', name: 'Mix', trackPaths: [], createdAt: 1, isSystem: false }]
    })
    globalThis.__setInvokeResponse('add_track_to_playlist', (args) => {
      calls.push(`add:${args.trackPath}`)
      return true
    })
    app.showQueueNotification = () => {}
  })

  test('n tracks = n ajouts mais UN seul get_playlists', async () => {
    const tracks = ['a', 'b', 'c'].map(p => ({ path: p, metadata: {} }))
    const added = await playlistsModule.addTracksToPlaylist('p1', tracks)

    expect(added).toBe(3)
    expect(calls.filter(c => c.startsWith('add:'))).toEqual(['add:a', 'add:b', 'add:c'])
    expect(calls.filter(c => c === 'get_playlists')).toHaveLength(1)
  })

  test('liste vide : aucun appel backend', async () => {
    expect(await playlistsModule.addTracksToPlaylist('p1', [])).toBe(0)
    expect(calls).toHaveLength(0)
  })

  test('doublon (le backend renvoie false) : compté comme non ajouté', async () => {
    globalThis.__setInvokeResponse('add_track_to_playlist', () => false)
    expect(await playlistsModule.addTracksToPlaylist('p1', [{ path: 'a', metadata: {} }])).toBe(0)
  })
})
