// drag.js — Système de drag & drop custom (car HTML5 drag ne fonctionne pas dans Tauri WebView)
// Utilise mousedown/mousemove/mouseup avec seuil de déplacement minimum.
//
// Deux règles non négociables, payées par des bugs réels :
//  1. On ne prépare un drag QUE sur le bouton gauche (e.button === 0). Sinon le
//     mousedown du clic droit armait un drag qui démarrait dès qu'on bougeait la
//     souris, menu contextuel ouvert.
//  2. `e.preventDefault()` sur le mousedown : WKWebView démarre sa propre sélection
//     de texte / son drag natif avant que notre seuil de 5 px soit franchi, et
//     `user-select: none` ne suffit pas à l'en empêcher.

import { library, playback } from './state.js'
import { app } from './app.js'

const DRAG_THRESHOLD = 5 // pixels minimum avant de démarrer le drag

const customDragState = {
  isPotentialDrag: false,
  isDragging: false,
  track: null,
  albumKey: null,
  artistKey: null,
  trackElement: null,
  ghostElement: null,
  startX: 0,
  startY: 0,
  pointerX: 0,
  pointerY: 0,
  rafId: null,
  currentHighlightedPlaylist: null,
  currentEmptyZone: null
}

// === GHOST ===

/**
 * Récupère la pochette déjà affichée dans l'élément dragué (img ou background-image).
 * Aucun accès aux caches : ce qui est à l'écran est forcément déjà chargé.
 */
function extractCoverFromElement(el) {
  if (!el) return null
  const img = el.querySelector('img[src]')
  if (img?.src) return img.src
  const bg = el.querySelector('[style*="background-image"]')
  const match = bg?.style?.backgroundImage?.match(/url\(["']?(.+?)["']?\)/)
  return match ? match[1] : null
}

// Décrit l'item dragué : { title, subtitle, iconKind }
function describeDraggedItem() {
  const { albumKey, artistKey, track } = customDragState

  if (albumKey && library.albums[albumKey]) {
    const album = library.albums[albumKey]
    return {
      title: album.album,
      subtitle: `${album.tracks.length} tracks`,
      iconKind: 'album'
    }
  }
  if (artistKey && library.artists[artistKey]) {
    const artist = library.artists[artistKey]
    return {
      title: artist.name || artistKey,
      subtitle: `${artist.tracks.length} tracks`,
      iconKind: 'artist'
    }
  }
  if (track) {
    return {
      title: track.metadata?.title || track.name,
      subtitle: track.metadata?.artist || '',
      iconKind: 'track'
    }
  }
  return null
}

const GHOST_ICONS = {
  album: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>',
  artist: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/></svg>',
  track: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>'
}

// Remplit le ghost (texte échappé par textContent, jamais d'innerHTML sur des données)
function buildGhostContent(ghost, info, coverUrl) {
  ghost.textContent = ''

  const thumb = document.createElement('div')
  thumb.className = 'drag-ghost-thumb'
  if (coverUrl) {
    thumb.style.backgroundImage = `url("${coverUrl}")`
    thumb.classList.add('has-cover')
  } else {
    thumb.innerHTML = GHOST_ICONS[info.iconKind] || GHOST_ICONS.track
  }
  ghost.appendChild(thumb)

  const text = document.createElement('div')
  text.className = 'drag-ghost-text'

  const title = document.createElement('div')
  title.className = 'drag-ghost-title'
  title.textContent = info.title

  text.appendChild(title)

  if (info.subtitle) {
    const sub = document.createElement('div')
    sub.className = 'drag-ghost-subtitle'
    sub.textContent = info.subtitle
    text.appendChild(sub)
  }

  ghost.appendChild(text)
}

// Suit le curseur en transform (GPU) plutôt qu'en left/top (reflow à chaque frame)
function scheduleGhostFollow() {
  if (customDragState.rafId !== null) return
  customDragState.rafId = requestAnimationFrame(() => {
    customDragState.rafId = null
    const ghost = customDragState.ghostElement
    if (!ghost || !customDragState.isDragging) return
    ghost.style.transform =
      `translate3d(${customDragState.pointerX + 14}px, ${customDragState.pointerY + 14}px, 0)`
  })
}

// === CIBLES DE DROP ===

function clearDropTargets() {
  if (customDragState.currentHighlightedPlaylist) {
    customDragState.currentHighlightedPlaylist.classList.remove('drag-over')
    customDragState.currentHighlightedPlaylist = null
  }
  if (customDragState.currentEmptyZone) {
    customDragState.currentEmptyZone.classList.remove('drag-over-empty')
    customDragState.currentEmptyZone = null
  }
}

function updateDropTargets(x, y) {
  const under = document.elementFromPoint(x, y)
  const playlistItem = under?.closest('.playlist-item') || null

  if (playlistItem !== customDragState.currentHighlightedPlaylist) {
    customDragState.currentHighlightedPlaylist?.classList.remove('drag-over')
    playlistItem?.classList.add('drag-over')
    customDragState.currentHighlightedPlaylist = playlistItem
  }

  // Zone vide de la sidebar playlists → « créer une nouvelle playlist »
  const sidebar = document.querySelector('.sidebar-playlists')
  const list = document.getElementById('playlists-list')
  const inSidebar = !playlistItem && sidebar && under && sidebar.contains(under)
  const emptyZone = inSidebar ? list : null

  if (emptyZone !== customDragState.currentEmptyZone) {
    customDragState.currentEmptyZone?.classList.remove('drag-over-empty')
    emptyZone?.classList.add('drag-over-empty')
    customDragState.currentEmptyZone = emptyZone
  }
}

// === CYCLE DE VIE ===

function endDrag() {
  if (customDragState.rafId !== null) {
    cancelAnimationFrame(customDragState.rafId)
    customDragState.rafId = null
  }
  if (customDragState.ghostElement) {
    customDragState.ghostElement.classList.remove('visible')
  }
  document.body.classList.remove('dragging-active')
  clearDropTargets()
  customDragState.trackElement?.classList.remove('dragging-track')

  customDragState.isPotentialDrag = false
  customDragState.isDragging = false
  customDragState.track = null
  customDragState.albumKey = null
  customDragState.artistKey = null
  customDragState.trackElement = null
}

// Initialise le système de drag custom au chargement
export function initCustomDragSystem() {
  const ghost = document.createElement('div')
  ghost.className = 'drag-ghost'
  ghost.setAttribute('aria-hidden', 'true')
  document.body.appendChild(ghost)
  customDragState.ghostElement = ghost

  document.addEventListener('mousemove', (e) => {
    if (!customDragState.isPotentialDrag) return

    customDragState.pointerX = e.clientX
    customDragState.pointerY = e.clientY

    if (!customDragState.isDragging) {
      const dx = Math.abs(e.clientX - customDragState.startX)
      const dy = Math.abs(e.clientY - customDragState.startY)
      if (dx <= DRAG_THRESHOLD && dy <= DRAG_THRESHOLD) return

      const info = describeDraggedItem()
      if (!info) {
        customDragState.isPotentialDrag = false
        return
      }

      customDragState.isDragging = true
      document.body.classList.add('dragging-active')
      customDragState.trackElement?.classList.add('dragging-track')

      buildGhostContent(ghost, info, extractCoverFromElement(customDragState.trackElement))
      // Position posée AVANT l'affichage : pas de flash au coin de l'écran
      ghost.style.transform = `translate3d(${e.clientX + 14}px, ${e.clientY + 14}px, 0)`
      ghost.classList.add('visible')
    }

    scheduleGhostFollow()
    updateDropTargets(e.clientX, e.clientY)
  })

  document.addEventListener('mouseup', async (e) => {
    if (!customDragState.isPotentialDrag) return

    const wasDragging = customDragState.isDragging
    const albumKey = customDragState.albumKey
    const artistKey = customDragState.artistKey
    const track = customDragState.track

    let playlistId = null
    let droppedInSidebar = false

    if (wasDragging) {
      const dropTarget = document.elementFromPoint(e.clientX, e.clientY)
      const playlistItem = dropTarget?.closest('.playlist-item')
      const sidebar = document.querySelector('.sidebar-playlists')

      playlistId = playlistItem?.dataset.playlistId || null
      droppedInSidebar = !playlistItem && !!sidebar && !!dropTarget && sidebar.contains(dropTarget)
    }

    endDrag()

    if (!wasDragging) return

    if (playlistId) {
      // Drop sur une playlist existante → ajouter les tracks (un seul lot)
      if (albumKey && library.albums[albumKey]) {
        await app.addTracksToPlaylist(playlistId, app.getAlbumTracksForPlaylist(albumKey))
      } else if (artistKey && library.artists[artistKey]) {
        await app.addTracksToPlaylist(playlistId, app.getArtistTracksForPlaylist(artistKey))
      } else if (track) {
        await app.addTracksToPlaylist(playlistId, [track])
      }
    } else if (droppedInSidebar) {
      // Drop sur la zone vide de la sidebar playlists → créer une nouvelle playlist
      if (albumKey && library.albums[albumKey]) {
        await app.createPlaylistFromAlbum(albumKey)
      } else if (artistKey && library.artists[artistKey]) {
        await app.createPlaylistFromArtist(artistKey)
      } else if (track) {
        const name = track.metadata?.title || track.name || 'New playlist'
        await app.createPlaylistFromTracks(name, [track])
      }
    }
  })

  // Annulation du drag par Escape (couvre aussi le drag seulement « armé »)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (customDragState.isDragging || customDragState.isPotentialDrag)) {
      endDrag()
    }
  })

  // === DRAG DEPUIS LE PLAYER ===
  const playerLeft = document.querySelector('.player-left')
  if (playerLeft) {
    playerLeft.addEventListener('mousedown', (e) => {
      if (playback.currentTrackIndex < 0) return
      const currentTrack = library.tracks[playback.currentTrackIndex]
      if (!currentTrack) return
      prepareCustomDrag(e, currentTrack, playerLeft)
    })
    playerLeft.style.cursor = 'grab'
  }
}

/**
 * Garde commune aux trois `prepare*Drag` : bouton gauche uniquement, jamais sur un
 * contrôle, et on coupe la sélection native de la WebView.
 */
function armDrag(e, element) {
  if (e.button !== 0) return false
  if (e.target.closest('button, input, textarea, a, [contenteditable="true"]')) return false

  // Bloque la sélection de texte / le drag natif WKWebView dès le mousedown
  e.preventDefault()

  customDragState.isPotentialDrag = true
  customDragState.isDragging = false
  customDragState.track = null
  customDragState.albumKey = null
  customDragState.artistKey = null
  customDragState.trackElement = element
  customDragState.startX = e.clientX
  customDragState.startY = e.clientY
  customDragState.pointerX = e.clientX
  customDragState.pointerY = e.clientY

  return true
}

// Prépare un drag custom pour une track (appelé sur mousedown)
export function prepareCustomDrag(e, track, trackElement) {
  if (!armDrag(e, trackElement)) return false
  customDragState.track = track
  return true
}

// Prépare un drag custom pour un album complet
export function prepareAlbumDrag(e, albumKey, cardElement) {
  if (!armDrag(e, cardElement)) return false
  customDragState.albumKey = albumKey
  return true
}

// Prépare un drag custom pour un artiste complet
export function prepareArtistDrag(e, artistKey, cardElement) {
  if (!armDrag(e, cardElement)) return false
  customDragState.artistKey = artistKey
  return true
}

// Expose l'état pour vérifier si un drag est en cours (utilisé dans views.js)
export function isDragging() {
  return customDragState.isDragging
}
