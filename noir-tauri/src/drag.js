// drag.js — Système de drag & drop custom (car HTML5 drag ne fonctionne pas dans Tauri WebView)
// Utilise mousedown/mousemove/mouseup avec seuil de déplacement minimum

import { library, playback } from './state.js'
import { app } from './app.js'
// showToast retiré : les notifications du drop sont gérées par playlists.js (un seul toast par lot)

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
  currentHighlightedPlaylist: null
}

// Initialise le système de drag custom au chargement
export function initCustomDragSystem() {
  // Crée l'élément ghost pour le drag visuel
  const ghost = document.createElement('div')
  ghost.className = 'drag-ghost'
  ghost.style.cssText = `
    position: fixed;
    pointer-events: none;
    z-index: 9999;
    background: #2a2a2a;
    border: 1px solid #fff;
    border-radius: 6px;
    padding: 8px 12px;
    font-size: 13px;
    color: #fff;
    box-shadow: 0 4px 12px rgba(0,0,0,0.5);
    display: none;
    max-width: 250px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  `
  document.body.appendChild(ghost)
  customDragState.ghostElement = ghost

  // Gère le déplacement de la souris
  document.addEventListener('mousemove', (e) => {
    if (customDragState.isPotentialDrag && !customDragState.isDragging) {
      const dx = Math.abs(e.clientX - customDragState.startX)
      const dy = Math.abs(e.clientY - customDragState.startY)

      if (dx > DRAG_THRESHOLD || dy > DRAG_THRESHOLD) {
        customDragState.isDragging = true
        document.body.classList.add('dragging-active')

        if (customDragState.albumKey && library.albums[customDragState.albumKey]) {
          const album = library.albums[customDragState.albumKey]
          customDragState.ghostElement.textContent = '\uD83D\uDCBF ' + album.album + ' (' + album.tracks.length + ' tracks)'
        } else if (customDragState.artistKey && library.artists[customDragState.artistKey]) {
          const artist = library.artists[customDragState.artistKey]
          const name = artist.name || customDragState.artistKey
          customDragState.ghostElement.textContent = '\uD83C\uDFA4 ' + name + ' (' + artist.tracks.length + ' tracks)'
        } else if (customDragState.track) {
          const title = customDragState.track.metadata?.title || customDragState.track.name
          customDragState.ghostElement.textContent = '\u266A ' + title
        }
        customDragState.ghostElement.style.display = 'block'

        if (customDragState.trackElement) {
          customDragState.trackElement.classList.add('dragging-track')
        }
      }
    }

    if (customDragState.isDragging) {
      customDragState.ghostElement.style.left = (e.clientX + 15) + 'px'
      customDragState.ghostElement.style.top = (e.clientY + 15) + 'px'

      const playlistItem = document.elementFromPoint(e.clientX, e.clientY)?.closest('.playlist-item')

      if (playlistItem !== customDragState.currentHighlightedPlaylist) {
        if (customDragState.currentHighlightedPlaylist) {
          customDragState.currentHighlightedPlaylist.classList.remove('drag-over')
        }
        if (playlistItem) {
          playlistItem.classList.add('drag-over')
        }
        customDragState.currentHighlightedPlaylist = playlistItem
      }
    }
  })

  // Gère le relâchement de la souris
  document.addEventListener('mouseup', async (e) => {
    const wasDragging = customDragState.isDragging

    if (customDragState.ghostElement) {
      customDragState.ghostElement.style.display = 'none'
    }

    document.body.classList.remove('dragging-active')

    if (customDragState.currentHighlightedPlaylist) {
      customDragState.currentHighlightedPlaylist.classList.remove('drag-over')
    }
    if (customDragState.trackElement) {
      customDragState.trackElement.classList.remove('dragging-track')
    }

    if (wasDragging) {
      const dropTarget = document.elementFromPoint(e.clientX, e.clientY)
      const playlistItem = dropTarget?.closest('.playlist-item')
      const playlistsSidebar = document.querySelector('.sidebar-playlists')
      const isInSidebar = playlistsSidebar && (playlistsSidebar === dropTarget || playlistsSidebar.contains(dropTarget))

      const albumKey = customDragState.albumKey
      const artistKey = customDragState.artistKey
      const track = customDragState.track

      if (playlistItem) {
        // Drop sur une playlist existante → ajouter les tracks (un seul lot)
        const playlistId = playlistItem.dataset.playlistId
        if (playlistId) {
          if (albumKey && library.albums[albumKey]) {
            await app.addTracksToPlaylist(playlistId, app.getAlbumTracksForPlaylist(albumKey))
          } else if (artistKey && library.artists[artistKey]) {
            await app.addTracksToPlaylist(playlistId, app.getArtistTracksForPlaylist(artistKey))
          } else if (track) {
            await app.addTracksToPlaylist(playlistId, [track])
          }
        }
      } else if (isInSidebar) {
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
    }

    // Reset l'état
    customDragState.isPotentialDrag = false
    customDragState.isDragging = false
    customDragState.track = null
    customDragState.albumKey = null
    customDragState.artistKey = null
    customDragState.trackElement = null
    customDragState.currentHighlightedPlaylist = null
  })

  // Annulation du drag par Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (customDragState.isDragging || customDragState.isPotentialDrag)) {
      if (customDragState.ghostElement) customDragState.ghostElement.style.display = 'none'
      document.body.classList.remove('dragging-active')
      if (customDragState.currentHighlightedPlaylist) {
        customDragState.currentHighlightedPlaylist.classList.remove('drag-over')
      }
      if (customDragState.trackElement) {
        customDragState.trackElement.classList.remove('dragging-track')
      }
      customDragState.isPotentialDrag = false
      customDragState.isDragging = false
      customDragState.track = null
      customDragState.albumKey = null
      customDragState.artistKey = null
      customDragState.trackElement = null
      customDragState.currentHighlightedPlaylist = null
    }
  })

  // === DRAG DEPUIS LE PLAYER ===
  const playerLeft = document.querySelector('.player-left')
  if (playerLeft) {
    playerLeft.addEventListener('mousedown', (e) => {
      if (e.target.closest('button') || playback.currentTrackIndex < 0) return
      const currentTrack = library.tracks[playback.currentTrackIndex]
      if (!currentTrack) return
      prepareCustomDrag(e, currentTrack, playerLeft)
    })
    playerLeft.style.cursor = 'grab'
  }
}

// Prépare un drag custom pour une track (appelé sur mousedown)
export function prepareCustomDrag(e, track, trackElement) {
  if (e.target.closest('button')) return false

  customDragState.isPotentialDrag = true
  customDragState.isDragging = false
  customDragState.track = track
  customDragState.albumKey = null
  customDragState.artistKey = null
  customDragState.trackElement = trackElement
  customDragState.startX = e.clientX
  customDragState.startY = e.clientY

  return true
}

// Prépare un drag custom pour un album complet
export function prepareAlbumDrag(e, albumKey, cardElement) {
  if (e.target.closest('button')) return false

  customDragState.isPotentialDrag = true
  customDragState.isDragging = false
  customDragState.track = null
  customDragState.albumKey = albumKey
  customDragState.artistKey = null
  customDragState.trackElement = cardElement
  customDragState.startX = e.clientX
  customDragState.startY = e.clientY

  return true
}

// Prépare un drag custom pour un artiste complet
export function prepareArtistDrag(e, artistKey, cardElement) {
  if (e.target.closest('button')) return false

  customDragState.isPotentialDrag = true
  customDragState.isDragging = false
  customDragState.track = null
  customDragState.albumKey = null
  customDragState.artistKey = artistKey
  customDragState.trackElement = cardElement
  customDragState.startX = e.clientX
  customDragState.startY = e.clientY

  return true
}

// Expose l'état pour vérifier si un drag est en cours (utilisé dans views.js)
export function isDragging() {
  return customDragState.isDragging
}

