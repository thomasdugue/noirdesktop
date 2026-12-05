// playlists.js — Gestion des playlists et des favoris pour Noir Desktop
// Inclut: playlists CRUD, favoris, sidebar, modal, tri, drag reorder, menu contextuel

import { library, favorites, ui, contextMenu, dom, caches, queue, playback } from './state.js'
import { invoke } from './state.js'
import { app } from './app.js'
import { formatTime, escapeHtml, showToast, formatPlaylistOrnament } from './utils.js'

// === MODULE STATE ===

let playlists = []                  // Liste des playlists
let selectedPlaylistId = null       // Playlist actuellement affichee
let playlistModalMode = 'create'    // 'create' ou 'rename'
let playlistToRename = null         // ID de la playlist a renommer
let trackToAddToPlaylist = null     // Track a ajouter depuis le sous-menu
let tracksToAddToPlaylist = null    // Tracks multiples a ajouter apres creation
let playlistSortMode = 'manual'    // 'manual', 'recent', 'az', 'za'

// Guard anti-boucle pour le rebuild sidebar après chargement async des covers.
// Quand loadPlaylistThumbs() charge de NOUVELLES covers (pas en cache mémoire),
// il schedule UN rebuild de la sidebar pour que buildPlaylistThumbHtml() trouve
// les covers dans le cache et les injecte en inline. Le guard empêche la boucle
// infinie : rebuild → loadPlaylistThumbs → rebuild → ...
let _thumbsRefreshScheduled = false

// === CONFIRM MODAL STATE ===

let confirmModalResolve = null

// === FAVORIS ===

/**
 * Retourne le nombre RÉEL de favoris = intersection favorites.tracks ∩ library.tracks.
 * Évite d'afficher des compteurs stale quand favorites contient des paths orphelins.
 */
// Retourne une playlist par son ID (utilisé par playback.js pour repeat-all / prev)
export function getPlaylistById(id) {
  return playlists.find(p => p.id === id) || null
}

export function getValidFavoritesCount() {
  if (library.tracks.length === 0) return favorites.tracks.size
  let count = 0
  for (const path of favorites.tracks) {
    if (library.tracksByPath?.has(path)) count++
  }
  return count
}

// Charge les favoris depuis le backend
export async function loadFavorites() {
  try {
    const paths = await invoke('get_favorites')
    favorites.tracks = new Set(paths)
    console.log(`Favoris charges: ${favorites.tracks.size} tracks`)
  } catch (e) {
    console.error('Erreur chargement favoris:', e)
    favorites.tracks = new Set()
  }
}

// Toggle favori avec Optimistic UI
export async function toggleFavorite(trackPath, buttonEl) {
  if (!buttonEl) return

  // Optimistic UI - toggle immediat
  const wasActive = buttonEl.classList.contains('active')
  buttonEl.classList.toggle('active')

  // Mettre a jour le SVG (fill)
  const svg = buttonEl.querySelector('svg')
  if (svg) {
    svg.setAttribute('fill', wasActive ? 'none' : 'currentColor')
  }

  // Mettre a jour le Set local
  if (wasActive) {
    favorites.tracks.delete(trackPath)
  } else {
    favorites.tracks.add(trackPath)
  }

  // Appel async au backend
  try {
    await invoke('toggle_favorite', { trackPath })
    // Recharge les playlists pour mettre a jour le compteur
    await loadPlaylists()
  } catch (err) {
    console.error('Erreur toggle favorite:', err)
    // Rollback en cas d'erreur
    buttonEl.classList.toggle('active')
    if (svg) {
      svg.setAttribute('fill', wasActive ? 'currentColor' : 'none')
    }
    if (wasActive) {
      favorites.tracks.add(trackPath)
    } else {
      favorites.tracks.delete(trackPath)
    }
  }
}


// Genere le HTML du bouton favori pour une track
export function getFavoriteButtonHtml(trackPath) {
  const isFavorite = favorites.tracks.has(trackPath)
  return `
    <button class="track-favorite-btn ${isFavorite ? 'active' : ''}"
            data-track-path="${escapeHtml(trackPath)}"
            title="${isFavorite ? 'Remove from favorites' : 'Add to favorites'}">
      <svg width="14" height="14" viewBox="0 0 24 24"
           fill="${isFavorite ? 'currentColor' : 'none'}"
           stroke="currentColor" stroke-width="2">
        <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
      </svg>
    </button>
  `
}

// === PLAYLISTS ===

// Charge les playlists au demarrage
export async function loadPlaylists() {
  try {
    playlists = await invoke('get_playlists')
    applyPlaylistsOrder()  // Applique l'ordre personnalise
    updatePlaylistsSidebar()
  } catch (e) {
    console.error('Erreur chargement playlists:', e)
    playlists = []
  }
}

// Met a jour l'affichage des playlists dans la sidebar
// === PLAYLIST THUMBNAIL 2×2 ===

/**
 * Retourne jusqu'à `limit` objets { path, artist, album } (1 par album unique si la
 * librairie est chargée) pour construire le thumbnail de playlist.
 * Résilient : si library.tracks est vide (init pas encore terminée), retourne les premiers
 * paths bruts sans déduplication — les covers se chargeront quand même via get_cover.
 * Synchrone — les URLs sont chargées après par loadPlaylistThumbs().
 * artist/album sont nécessaires pour le fallback internet (MusicBrainz/Deezer).
 *
 * IMPORTANT : la déduplication utilise le nom d'album seul (trim + NFC), identique à
 * la clé de `library.albums` (normalizeKey). Ne PAS dédupliquer par artist+album sinon
 * les variations "feat." créent de faux doublons (même album → couverture identique × N).
 */
function getPlaylistAlbumCovers(playlist, limit = 4) {
  const seenAlbums = new Set()
  const covers = []

  for (const path of playlist.trackPaths) {
    if (covers.length >= limit) break
    const track = library.tracks.find(t => t.path === path)

    if (track) {
      // Librairie chargée : déduplique par album seul (même clé que library.albums)
      const album = track.metadata?.album || ''
      const albumKey = album.trim().normalize('NFC') || '__unknown__'
      if (seenAlbums.has(albumKey)) continue
      seenAlbums.add(albumKey)

      const artist = track.metadata?.artist || ''
      covers.push({ path, artist, album })
    } else {
      // Librairie pas encore chargée : prend le path directement sans dédup
      // (acceptable en attendant le rebuild post-init)
      covers.push({ path, artist: '', album: '' })
    }
  }

  return covers
}

/**
 * Construit le HTML du thumbnail playlist avec un layout adaptatif selon le nombre de covers.
 * - 0 covers : icône ♪ centrée sur fond sombre
 * - 1 cover  : image pleine résolution (carré unique, pas de grille)
 * - 2 covers : deux images côte à côte (split vertical)
 * - 3-4 covers : grille 2×2 ; le 4e slot répète le 1er si seulement 3 covers
 * Utilise des <div> (pas <img>) pour éviter le rendu "broken image" du navigateur.
 * Le background-image est injecté async par loadPlaylistThumbs().
 * `covers` = tableau d'objets { path, artist, album } (depuis getPlaylistAlbumCovers).
 * `size`: 'small' (sidebar 28×28) | 'large' (header 96×96)
 */
function buildPlaylistThumbHtml(covers, size = 'small') {
  const sizeClass = size === 'large' ? 'playlist-cover-grid-lg' : 'playlist-cover-grid-sm'
  const count = covers.length

  // Génère le HTML complet d'une cellule cover.
  // Si la cover est déjà en cache mémoire, l'injecte en inline style pour affichage
  // SYNCHRONE — évite le problème de cellules déconnectées quand updatePlaylistsSidebar()
  // est appelé plusieurs fois au démarrage (les appels async de loadPlaylistThumbs
  // s'exécutent sur des cellules qui ont été remplacées entre-temps).
  const cellHtml = (c) => {
    const cachedUrl = caches.thumbnailCache.get(c.path) || caches.coverCache.get(c.path)
    const cls = cachedUrl ? 'playlist-cover-cell has-cover' : 'playlist-cover-cell'
    const style = cachedUrl ? ` style="background-image:url('${cachedUrl}')"` : ''
    let attrs = `data-cover-path="${escapeHtml(c.path)}"`
    if (c.artist) attrs += ` data-cover-artist="${escapeHtml(c.artist)}"`
    if (c.album) attrs += ` data-cover-album="${escapeHtml(c.album)}"`
    return `<div class="${cls}" ${attrs}${style}></div>`
  }

  // 0 covers : placeholder musical
  if (count === 0) {
    return `<div class="${sizeClass} playlist-cover-grid playlist-cover-empty"><span class="playlist-cover-note-icon">♪</span></div>`
  }

  // 1 cover : image pleine (une seule colonne)
  if (count === 1) {
    return `<div class="${sizeClass} playlist-cover-grid playlist-cover-single">${cellHtml(covers[0])}</div>`
  }

  // 2 covers : côte à côte (2 colonnes, 1 rangée pleine hauteur)
  if (count === 2) {
    return `<div class="${sizeClass} playlist-cover-grid playlist-cover-duo">${cellHtml(covers[0])}${cellHtml(covers[1])}</div>`
  }

  // 3-4 covers : grille 2×2 ; répète le 1er pour le 4e slot si nécessaire
  const cells = []
  for (let i = 0; i < 4; i++) {
    const c = covers[i] || covers[0] // le 4e slot répète le 1er si seulement 3 covers
    cells.push(cellHtml(c))
  }
  return `<div class="${sizeClass} playlist-cover-grid">${cells.join('')}</div>`
}

/**
 * Charge de manière asynchrone les thumbnails pour toutes les cellules [data-cover-path]
 * dans `containerEl`. Chaîne de fallback 4 niveaux :
 *   1. thumbnailCache / coverCache (mémoire)
 *   2. get_cover_thumbnail (cache disque, instantané si pré-généré)
 *   3. get_cover (extrait depuis le fichier audio si besoin)
 *   4. fetch_internet_cover (MusicBrainz/Deezer — nécessite artist + album)
 * Fire-and-forget : appelé après le rendu HTML (innerHTML ou appendChild).
 */
async function loadPlaylistThumbs(containerEl) {
  const cells = containerEl.querySelectorAll('[data-cover-path]')
  let newCoversLoaded = 0

  for (const cell of cells) {
    const path = cell.dataset.coverPath
    if (!path || !cell.isConnected) continue

    // Skip si la cellule a déjà une cover (injectée par cellHtml() depuis le cache)
    if (cell.classList.contains('has-cover')) continue

    // 1. Cache mémoire (thumbnailCache ou coverCache)
    let url = caches.thumbnailCache.get(path) || caches.coverCache.get(path)

    if (!url) {
      try {
        // 2. Thumbnail pré-généré sur disque (cache-only, rapide)
        url = await invoke('get_cover_thumbnail', { path })

        // 3. Fallback : get_cover extrait la cover depuis le fichier audio
        //    (génère et cache automatiquement ; toujours fiable si la track a une cover)
        if (!url) {
          url = await invoke('get_cover', { path })
        }

        // 4. Fallback internet : MusicBrainz / Deezer (si pas de cover embarquée)
        if (!url) {
          const artist = cell.dataset.coverArtist
          const album = cell.dataset.coverAlbum
          if (artist && album) {
            url = await invoke('fetch_internet_cover', { artist, album })
          }
        }

        if (url) {
          caches.thumbnailCache.set(path, url)
          caches.coverCache.set(path, url)
          newCoversLoaded++
        }
      } catch (_) { /* cover non disponible, garder placeholder */ }
    }

    if (url && cell.isConnected) {
      // Support img (compat) et div (nouveau comportement)
      if (cell.tagName === 'IMG') {
        cell.src = url
      } else {
        cell.style.backgroundImage = `url('${url}')`
      }
      cell.classList.add('has-cover')
    }
  }

  // Si de nouvelles covers ont été chargées dans le cache, schedule UN rebuild
  // de la sidebar pour que buildPlaylistThumbHtml() les injecte en inline style.
  // Le guard _thumbsRefreshScheduled empêche la boucle infinie :
  // Au 2e passage, cellHtml() trouve les covers dans le cache → les injecte en inline →
  // les cellules ont déjà `has-cover` → loadPlaylistThumbs skip tout → newCoversLoaded = 0 → pas de 3e rebuild.
  if (newCoversLoaded > 0 && !_thumbsRefreshScheduled) {
    _thumbsRefreshScheduled = true
    requestAnimationFrame(() => {
      _thumbsRefreshScheduled = false
      updatePlaylistsSidebar()
    })
  }
}

export function updatePlaylistsSidebar() {
  const container = document.getElementById('playlists-list')
  if (!container) return

  if (playlists.length === 0) {
    container.innerHTML = '<div class="playlists-empty">No playlists</div>'
    return
  }

  // Trie pour avoir "mes favoris" en premier (isSystem = true)
  const sortedPlaylists = [...playlists].sort((a, b) => {
    if (a.isSystem && !b.isSystem) return -1
    if (!a.isSystem && b.isSystem) return 1
    return 0
  })

  // Genere le HTML des playlists avec icone coeur pour favoris, thumbnail 2x2 pour les autres
  container.innerHTML = sortedPlaylists.map((playlist, index) => {
    const isFavorites = playlist.id === 'favorites'
    let icon
    if (isFavorites) {
      icon = `<svg class="playlist-icon-heart" viewBox="0 0 24 24" fill="currentColor">
           <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
         </svg>`
    } else {
      const albumCovers = getPlaylistAlbumCovers(playlist)
      icon = buildPlaylistThumbHtml(albumCovers, 'small')
    }

    return `
      <div class="playlist-item ${selectedPlaylistId === playlist.id ? 'active' : ''} ${isFavorites ? 'playlist-favorites' : ''}"
           data-playlist-id="${playlist.id}"
           data-playlist-index="${index}"
           data-is-system="${playlist.isSystem || false}"
           data-tooltip="${escapeHtml(playlist.name)}">
        ${icon}
        <span class="playlist-item-name">${escapeHtml(playlist.name)}</span>
      </div>
    `
  }).join('')

  // Chargement async des covers (thumbnailCache souvent vide au render initial)
  loadPlaylistThumbs(container).catch(() => {})
}

// Initialise les event listeners de la sidebar des playlists (appele une seule fois)
function initPlaylistSidebarListeners() {
  const container = document.getElementById('playlists-list')
  if (!container) return

  // Clic = afficher la playlist
  container.addEventListener('click', (e) => {
    const item = e.target.closest('.playlist-item')
    if (!item) return

    const playlistId = item.dataset.playlistId
    const playlist = playlists.find(p => p.id === playlistId)
    if (!playlist) return

    selectedPlaylistId = playlistId
    ui.currentView = 'playlist'
    dom.navItems.forEach(i => i.classList.remove('active'))

    // Met a jour la classe active sans recreer les elements
    container.querySelectorAll('.playlist-item').forEach(el => {
      el.classList.toggle('active', el.dataset.playlistId === playlistId)
    })

    displayPlaylistView(playlist)
  })

  // Clic droit = menu contextuel playlist
  container.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.playlist-item')
    if (!item) return

    e.preventDefault()
    const playlistId = item.dataset.playlistId
    const playlist = playlists.find(p => p.id === playlistId)
    if (playlist) {
      showPlaylistContextMenu(e, playlist)
    }
  })

  // === DRAG CUSTOM pour reorganiser les playlists ===
  let playlistDragState = {
    isDragging: false,
    isPotentialDrag: false,
    draggedItem: null,
    draggedIndex: -1,
    startX: 0,
    startY: 0,
    currentDropTarget: null
  }

  const DRAG_THRESHOLD = 5

  // Mousedown sur toute la playlist = prepare le drag
  container.addEventListener('mousedown', (e) => {
    // Bouton gauche uniquement : sinon le mousedown du clic droit armait un drag
    // qui démarrait dès le moindre mouvement, menu contextuel ouvert.
    if (e.button !== 0) return

    const item = e.target.closest('.playlist-item')
    if (!item) return

    // Coupe la sélection de texte / le drag natif WKWebView dès le mousedown
    e.preventDefault()

    playlistDragState.isPotentialDrag = true
    playlistDragState.draggedItem = item
    playlistDragState.draggedIndex = parseInt(item.dataset.playlistIndex, 10)
    playlistDragState.startX = e.clientX
    playlistDragState.startY = e.clientY
  })

  // Mousemove : gere le drag
  document.addEventListener('mousemove', (e) => {
    if (!playlistDragState.isPotentialDrag) return

    // Verifie le seuil de mouvement
    if (!playlistDragState.isDragging) {
      const dx = Math.abs(e.clientX - playlistDragState.startX)
      const dy = Math.abs(e.clientY - playlistDragState.startY)

      if (dx > DRAG_THRESHOLD || dy > DRAG_THRESHOLD) {
        playlistDragState.isDragging = true
        playlistDragState.draggedItem?.classList.add('dragging')
      }
    }

    if (!playlistDragState.isDragging) return

    // Trouve l'element sous le curseur
    const elementUnder = document.elementFromPoint(e.clientX, e.clientY)
    const targetItem = elementUnder?.closest('.playlist-item')

    // Retire l'indicateur de l'ancien target
    if (playlistDragState.currentDropTarget && playlistDragState.currentDropTarget !== targetItem) {
      playlistDragState.currentDropTarget.classList.remove('drag-over-top', 'drag-over-bottom')
    }

    // Ajoute l'indicateur sur le nouveau target
    if (targetItem && targetItem !== playlistDragState.draggedItem) {
      const rect = targetItem.getBoundingClientRect()
      const midY = rect.top + rect.height / 2

      if (e.clientY < midY) {
        targetItem.classList.add('drag-over-top')
        targetItem.classList.remove('drag-over-bottom')
      } else {
        targetItem.classList.add('drag-over-bottom')
        targetItem.classList.remove('drag-over-top')
      }

      playlistDragState.currentDropTarget = targetItem
    }
  })

  // Mouseup : termine le drag
  document.addEventListener('mouseup', async (e) => {
    if (!playlistDragState.isPotentialDrag) return

    const wasDragging = playlistDragState.isDragging
    const draggedIndex = playlistDragState.draggedIndex

    // Nettoie les classes
    if (playlistDragState.draggedItem) {
      playlistDragState.draggedItem.classList.remove('dragging')
    }
    if (playlistDragState.currentDropTarget) {
      playlistDragState.currentDropTarget.classList.remove('drag-over-top', 'drag-over-bottom')
    }

    // Si on a vraiment drague, effectue le rearrangement
    if (wasDragging && playlistDragState.currentDropTarget) {
      const targetIndex = parseInt(playlistDragState.currentDropTarget.dataset.playlistIndex, 10)

      if (targetIndex !== draggedIndex) {
        const rect = playlistDragState.currentDropTarget.getBoundingClientRect()
        const midY = rect.top + rect.height / 2
        let newIndex = e.clientY < midY ? targetIndex : targetIndex + 1

        // Ajuste l'index si on deplace vers le bas
        if (draggedIndex < newIndex) {
          newIndex--
        }

        // Reorganise les playlists
        const [movedPlaylist] = playlists.splice(draggedIndex, 1)
        playlists.splice(newIndex, 0, movedPlaylist)

        // Sauvegarde et met a jour l'affichage
        await savePlaylistsOrder()
        updatePlaylistsSidebar()
      }
    }

    // Reset l'etat
    playlistDragState.isPotentialDrag = false
    playlistDragState.isDragging = false
    playlistDragState.draggedItem = null
    playlistDragState.draggedIndex = -1
    playlistDragState.currentDropTarget = null
  })
}

// Sauvegarde l'ordre des playlists
async function savePlaylistsOrder() {
  try {
    const playlistIds = playlists.map(p => p.id)
    // Essaie d'abord avec Rust
    try {
      await invoke('reorder_playlists', { playlistIds })
    } catch (e) {
      // Fallback: sauvegarde dans localStorage
      localStorage.setItem('playlists_order', JSON.stringify(playlistIds))
    }
  } catch (e) {
    console.error('Erreur sauvegarde ordre playlists:', e)
  }
}

// Applique l'ordre sauvegarde des playlists
function applyPlaylistsOrder() {
  const savedOrder = localStorage.getItem('playlists_order')
  if (!savedOrder) return

  try {
    const order = JSON.parse(savedOrder)
    const orderedPlaylists = []

    // Reconstruit la liste dans l'ordre sauvegarde
    for (const id of order) {
      const playlist = playlists.find(p => p.id === id)
      if (playlist) orderedPlaylists.push(playlist)
    }

    // Ajoute les nouvelles playlists non presentes dans l'ordre
    for (const playlist of playlists) {
      if (!orderedPlaylists.find(p => p.id === playlist.id)) {
        orderedPlaylists.push(playlist)
      }
    }

    playlists = orderedPlaylists
  } catch (e) {
    console.error('Erreur application ordre playlists:', e)
  }
}

// === AFFICHAGE PLAYLIST VIEW ===

// Affiche la vue d'une playlist
export function displayPlaylistView(playlist) {
  const albumsGridDiv = dom.albumsGridDiv
  const albumsViewDiv = dom.albumsViewDiv

  // Vide le contenu + supprime l'index alphabétique (inutile en vue playlist)
  albumsGridDiv.textContent = ''
  albumsViewDiv.classList.remove('hidden')
  const existingNav = document.querySelector('.alphabet-nav')
  if (existingNav) existingNav.remove()
  // closeAlbumDetail is not yet in app.js mediator -- call it via DOM approach
  const albumDetail = document.getElementById('album-detail')
  if (albumDetail) albumDetail.classList.add('hidden')

  // Header de la playlist
  const header = document.createElement('div')
  header.className = 'playlist-view-header'

  // Pour les favoris, utiliser favorites.tracks (source de vérité JS) au lieu de playlist.trackPaths
  const sourcePaths = playlist.id === 'favorites' ? [...favorites.tracks] : playlist.trackPaths
  let playlistTracks = sourcePaths
    .map((path, idx) => {
      const track = library.tracks.find(t => t.path === path)
      if (track) {
        return { ...track, originalIndex: idx }
      }
      return null
    })
    .filter(Boolean)
  const trackCount = playlistTracks.length

  // Applique le tri selon le mode selectionne
  if (playlistSortMode === 'az') {
    playlistTracks.sort((a, b) => {
      const titleA = a.metadata?.title || a.name || ''
      const titleB = b.metadata?.title || b.name || ''
      return titleA.localeCompare(titleB)
    })
  } else if (playlistSortMode === 'za') {
    playlistTracks.sort((a, b) => {
      const titleA = a.metadata?.title || a.name || ''
      const titleB = b.metadata?.title || b.name || ''
      return titleB.localeCompare(titleA)
    })
  } else if (playlistSortMode === 'recent') {
    // Inverse l'ordre (derniers ajoutes en premier)
    playlistTracks.reverse()
  }
  // 'manual' = ordre original, pas de tri

  const totalDuration = playlistTracks.reduce((acc, t) => acc + (t.metadata?.duration || 0), 0)

  // Thumbnail 2×2 pour la vue détail (chargement async des covers)
  const albumCovers = getPlaylistAlbumCovers(playlist)
  const coverHtml = playlist.id === 'favorites'
    ? `<div class="playlist-cover-grid-lg playlist-cover-grid playlist-cover-favorites">
         <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
       </div>`
    : buildPlaylistThumbHtml(albumCovers, 'large')

  header.innerHTML = `
    <div class="playlist-header-left">
      ${coverHtml}
      <div class="playlist-header-info">
        <h2>${escapeHtml(playlist.name)}</h2>
        <p>${playlist.id === 'favorites' ? getValidFavoritesCount() : trackCount} track${(playlist.id === 'favorites' ? getValidFavoritesCount() : trackCount) > 1 ? 's' : ''} • ${formatTime(totalDuration)}</p>
        <p class="playlist-detail-ornament" aria-hidden="true">${formatPlaylistOrnament(playlistTracks) || ''}</p>
      </div>
    </div>
    <div class="playlist-header-buttons">
      <div class="playlist-sort-dropdown">
        <button class="btn-sort-playlist" title="Sort">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 6h18"/><path d="M7 12h10"/><path d="M10 18h4"/>
          </svg>
          <span class="sort-label">Sort</span>
        </button>
        <div class="sort-menu hidden">
          <button class="sort-option ${playlistSortMode === 'manual' ? 'active' : ''}" data-sort="manual">Manual</button>
          <button class="sort-option ${playlistSortMode === 'recent' ? 'active' : ''}" data-sort="recent">Recently Added</button>
          <button class="sort-option ${playlistSortMode === 'az' ? 'active' : ''}" data-sort="az">A-Z</button>
          <button class="sort-option ${playlistSortMode === 'za' ? 'active' : ''}" data-sort="za">Z-A</button>
        </div>
      </div>
      <button class="btn-primary-small play-playlist-btn" ${trackCount === 0 ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
        Play
      </button>
      <button class="btn-export-playlist" title="Export M3U" ${trackCount === 0 ? 'disabled' : ''}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="7 10 12 15 17 10"/>
          <line x1="12" y1="15" x2="12" y2="3"/>
        </svg>
      </button>
    </div>
  `

  albumsGridDiv.appendChild(header)

  // Chargement async des covers dans la vue détail
  loadPlaylistThumbs(header).catch(() => {})

  // Liste des tracks avec drag & drop
  const tracksContainer = document.createElement('div')
  tracksContainer.className = 'playlist-tracks-list'
  tracksContainer.id = 'playlist-tracks-container'

  if (trackCount === 0) {
    tracksContainer.innerHTML = '<div class="playlist-empty-message">This playlist is empty.<br>Add tracks with the + button or right-click.</div>'
  } else {
    // Genere le HTML des tracks (sans event listeners individuels)
    tracksContainer.innerHTML = playlistTracks.map((track, index) => {
      if (!track) return ''
      const title = track.metadata?.title || track.name
      const artist = track.metadata?.artist || 'Unknown Artist'
      const duration = track.metadata?.duration ? formatTime(track.metadata.duration) : '-:--'
      return `
        <div class="playlist-track-item" data-index="${index}" data-track-path="${escapeHtml(track.path)}">
          ${getFavoriteButtonHtml(track.path)}
          <span class="playlist-track-number">${index + 1}</span>
          <div class="playlist-track-info">
            <span class="playlist-track-title">${escapeHtml(title)}</span>
            <span class="playlist-track-artist">${escapeHtml(artist)}</span>
          </div>
          <span class="playlist-track-duration">${duration}</span>
          <button class="track-add-playlist" title="Add to playlist">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>
            </svg>
          </button>
          <button class="track-add-queue${queue.items.some(q => q.path === track.path) ? ' in-queue' : ''}" title="Add to queue">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M16 5H3"/><path d="M16 12H3"/><path d="M9 19H3"/><path d="m16 16-3 3 3 3"/><path d="M21 5v12a2 2 0 0 1-2 2h-6"/>
            </svg>
          </button>
          <button class="playlist-track-remove" title="Remove from playlist">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M18 6L6 18"/><path d="M6 6l12 12"/>
            </svg>
          </button>
        </div>
      `
    }).join('')

    // EVENT DELEGATION : Un seul listener pour tous les clics
    tracksContainer.addEventListener('click', (e) => {
      const trackItem = e.target.closest('.playlist-track-item')
      if (!trackItem) return

      const trackPath = trackItem.dataset.trackPath
      const track = library.tracks.find(t => t.path === trackPath)
      if (!track) return

      // Bouton supprimer
      if (e.target.closest('.playlist-track-remove')) {
        e.stopPropagation()
        removeTrackFromPlaylist(playlist.id, track.path)
        return
      }

      // Bouton ajouter à la queue
      if (e.target.closest('.track-add-queue')) {
        e.stopPropagation()
        app.addToQueue(track)
        app.showQueueNotification(`"${track.metadata?.title || track.name || track.path?.split('/').pop()?.replace(/\.[^.]+$/, '') || 'Unknown'}" added to queue`)
        const queueBtn = trackItem.querySelector('.track-add-queue')
        if (queueBtn) queueBtn.classList.add('in-queue')
        return
      }

      // Bouton ajouter à une playlist
      if (e.target.closest('.track-add-playlist')) {
        e.stopPropagation()
        app.showAddToPlaylistMenu(e, track)
        return
      }

      // Bouton favori
      if (e.target.closest('.track-favorite-btn')) {
        e.stopPropagation()
        const favBtn = trackItem.querySelector('.track-favorite-btn')
        if (favBtn) app.toggleFavorite(track.path, favBtn)
        return
      }

      // Simple clic = selectionner la track
      tracksContainer.querySelectorAll('.playlist-track-item.selected').forEach(el => {
        el.classList.remove('selected')
      })
      trackItem.classList.add('selected')
    })

    // Double-clic = jouer la track dans le contexte de la playlist
    tracksContainer.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return

      const trackItem = e.target.closest('.playlist-track-item')
      if (!trackItem) return

      const clickedIndex = parseInt(trackItem.dataset.index, 10)
      playTrackInPlaylist(playlist, clickedIndex)
    })

    // EVENT DELEGATION : Un seul listener pour les clics droits
    tracksContainer.addEventListener('contextmenu', (e) => {
      const trackItem = e.target.closest('.playlist-track-item')
      if (!trackItem) return

      const trackPath = trackItem.dataset.trackPath
      const track = library.tracks.find(t => t.path === trackPath)
      if (!track) return

      const globalIndex = library.tracks.findIndex(t => t.path === trackPath)
      app.showContextMenu(e, track, globalIndex)
    })

    // Drag custom pour les tracks de playlist
    tracksContainer.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return

      const trackItem = e.target.closest('.playlist-track-item')
      if (!trackItem) return

      const trackPath = trackItem.dataset.trackPath
      const track = library.tracks.find(t => t.path === trackPath)
      if (!track) return

      app.prepareCustomDrag(e, track, trackItem)
    })
  }

  albumsGridDiv.appendChild(tracksContainer)

  // Event listener pour le bouton lecture
  header.querySelector('.play-playlist-btn')?.addEventListener('click', () => {
    playPlaylist(playlist)
  })

  header.querySelector('.btn-export-playlist')?.addEventListener('click', () => {
    exportPlaylistM3u(playlist.id)
  })

  // Event listeners pour le tri
  const sortBtn = header.querySelector('.btn-sort-playlist')
  const sortMenu = header.querySelector('.sort-menu')

  if (sortBtn && sortMenu) {
    sortBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      sortMenu.classList.toggle('hidden')
    })

    sortMenu.querySelectorAll('.sort-option').forEach(option => {
      option.addEventListener('click', (e) => {
        e.stopPropagation()
        const newSort = option.dataset.sort
        playlistSortMode = newSort
        sortMenu.classList.add('hidden')
        displayPlaylistView(playlist)  // Rafraichit la vue avec le nouveau tri
      })
    })

    // Ferme le menu si on clique ailleurs
    document.addEventListener('click', () => {
      sortMenu.classList.add('hidden')
    }, { once: true })
  }
}

// Joue une track spécifique dans le contexte d'une playlist
// Construit la queue avec les tracks restantes et set le contexte 'playlist'
function playTrackInPlaylist(playlist, startIndex) {
  const playlistTracks = playlist.trackPaths
    .map(path => library.tracks.find(t => t.path === path))
    .filter(Boolean)

  if (startIndex < 0 || startIndex >= playlistTracks.length) return

  const track = playlistTracks[startIndex]
  const globalIndex = library.tracks.findIndex(t => t.path === track.path)
  if (globalIndex === -1) return

  const playlistTrackPaths = playlistTracks.map(t => t.path)
  app.playTrack(globalIndex, { type: 'playlist', id: playlist.id, tracks: playlistTrackPaths })
}

// Joue une playlist depuis le début (bouton Play)
function playPlaylist(playlist) {
  playTrackInPlaylist(playlist, 0)
}

// === CREATION / RENOMMAGE PLAYLIST ===

export function showPlaylistModal(mode = 'create', playlist = null, defaultName = null) {
  playlistModalMode = mode
  playlistToRename = playlist

  const modal = document.getElementById('playlist-modal')
  const title = document.getElementById('playlist-modal-title')
  const input = document.getElementById('playlist-name-input')
  const confirmBtn = document.getElementById('playlist-modal-confirm')

  if (mode === 'create') {
    title.textContent = 'New playlist'
    input.value = defaultName || ''
    input.placeholder = 'Playlist name'
    confirmBtn.textContent = 'Create'
  } else {
    title.textContent = 'Rename playlist'
    input.value = playlist?.name || ''
    input.placeholder = 'New name'
    confirmBtn.textContent = 'Rename'
  }

  modal.classList.remove('hidden')
  input.focus()
  input.select()
}

function hidePlaylistModal() {
  const modal = document.getElementById('playlist-modal')
  modal.classList.add('hidden')
  playlistModalMode = 'create'
  playlistToRename = null
  trackToAddToPlaylist = null
  tracksToAddToPlaylist = null
}

async function confirmPlaylistModal() {
  const input = document.getElementById('playlist-name-input')
  const name = input.value.trim()

  if (!name) return

  // IMPORTANT: Sauvegarder les refs IMMEDIATEMENT avant tout await
  // car hidePlaylistModal() pourrait etre appele pendant les awaits
  const pendingTrack = trackToAddToPlaylist
  const pendingTracks = tracksToAddToPlaylist
  const mode = playlistModalMode

  console.log('[PLAYLIST] confirmPlaylistModal called:', { name, mode, hasPendingTrack: !!pendingTrack, hasPendingTracks: !!pendingTracks?.length })

  if (mode === 'create') {
    try {
      const newPlaylist = await invoke('create_playlist', { name })
      console.log('[PLAYLIST] Created playlist:', JSON.stringify(newPlaylist))
      playlists.push(newPlaylist)
      updatePlaylistsSidebar()

      // Ajouter les tracks pendantes (un seul reload, une seule notification)
      const pending = (pendingTracks && pendingTracks.length > 0)
        ? pendingTracks
        : (pendingTrack ? [pendingTrack] : [])

      if (pending.length > 0) {
        const added = await addTracksToPlaylist(newPlaylist.id, pending, { silent: true })
        app.showQueueNotification(
          added === 1
            ? `"${pending[0].metadata?.title || pending[0].name}" added to "${name}"`
            : `Playlist "${name}" created (${added} tracks)`
        )
      } else {
        await loadPlaylists()
        app.showQueueNotification(`Playlist "${name}" created`)
      }
    } catch (e) {
      console.error('[PLAYLIST] Error creating playlist or adding tracks:', e)
      showToast('Error creating playlist')
    }
  } else if (mode === 'rename' && playlistToRename) {
    await invoke('rename_playlist', { id: playlistToRename.id, newName: name })
    await loadPlaylists()
    app.showQueueNotification(`Playlist renamed to "${name}"`)
  }

  // Cleanup des variables de pending track
  trackToAddToPlaylist = null
  tracksToAddToPlaylist = null
  hidePlaylistModal()
}

// === AJOUTER / SUPPRIMER DES TRACKS ===

export async function addTrackToPlaylist(playlistId, track) {
  return addTracksToPlaylist(playlistId, [track])
}

/**
 * Ajoute n tracks à une playlist : UN seul loadPlaylists() et UNE seule notification
 * à la fin, quel que soit le nombre de tracks (un album = 12 appels, pas 12 refreshs).
 * Les doublons sont ignorés côté Rust (add_track_to_playlist renvoie false).
 * Retourne le nombre de tracks réellement ajoutées.
 */
export async function addTracksToPlaylist(playlistId, tracks, { silent = false } = {}) {
  if (!tracks || tracks.length === 0) return 0

  let added = 0
  let failed = false

  for (const track of tracks) {
    if (!track?.path) continue
    try {
      if (await invoke('add_track_to_playlist', { playlistId, trackPath: track.path })) added++
    } catch (e) {
      console.error('[PLAYLISTS] Error adding track to playlist:', e)
      failed = true
      break
    }
  }

  if (failed) {
    showToast('Error adding to playlist')
    if (added > 0) await loadPlaylists()
    return added
  }

  await loadPlaylists()

  const playlist = playlists.find(p => p.id === playlistId)
  // Rafraîchit la vue si la playlist modifiée est celle affichée
  if (selectedPlaylistId === playlistId && playlist && ui.currentView === 'playlist') {
    displayPlaylistView(playlist)
  }

  if (!silent) {
    const name = playlist?.name || 'playlist'
    if (added === 0) {
      app.showQueueNotification(
        tracks.length === 1 ? `Already in "${name}"` : `Already in "${name}" (${tracks.length} tracks)`
      )
    } else if (added === 1 && tracks.length === 1) {
      app.showQueueNotification(`Added to "${name}"`)
    } else {
      app.showQueueNotification(`${added} tracks added to "${name}"`)
    }
  }

  return added
}

export async function removeTrackFromPlaylist(playlistId, trackPath) {
  let result
  try {
    result = await invoke('remove_track_from_playlist', {
      playlistId,
      trackPath
    })
  } catch (e) {
    console.error('[PLAYLISTS] Error removing track from playlist:', e)
    showToast('Error removing track from playlist')
    return
  }

  if (result) {
    await loadPlaylists()
    const playlist = playlists.find(p => p.id === playlistId)

    // Rafraichit la vue
    if (selectedPlaylistId === playlistId && playlist) {
      displayPlaylistView(playlist)
    }
  }
}

// === SUPPRESSION PLAYLIST ===

export async function deletePlaylist(playlistId) {
  const playlist = playlists.find(p => p.id === playlistId)

  // Empecher la suppression des playlists systeme (favoris, etc.)
  if (playlist?.isSystem) {
    app.showQueueNotification("This playlist cannot be deleted")
    return
  }

  // Demander confirmation avant suppression
  const confirmed = await showConfirmModal(
    'Delete playlist?',
    `The playlist "${playlist?.name}" will be permanently deleted.`,
    'Delete'
  )

  if (!confirmed) return

  let result
  try {
    result = await invoke('delete_playlist', { id: playlistId })
  } catch (e) {
    console.error('[PLAYLISTS] Error deleting playlist:', e)
    showToast('Error deleting playlist')
    return
  }

  if (result) {
    await loadPlaylists()
    app.showQueueNotification(`Playlist deleted`)

    // Retourne a la vue albums si on etait sur cette playlist
    if (selectedPlaylistId === playlistId) {
      selectedPlaylistId = null
      ui.currentView = 'albums'
      dom.navItems.forEach(i => i.classList.remove('active'))
      document.querySelector('[data-view="albums"]')?.classList.add('active')
      app.displayCurrentView()
    }
  }
}

// === MODALE DE CONFIRMATION ===

export function showConfirmModal(title, message, confirmText = 'Delete') {
  return new Promise((resolve) => {
    confirmModalResolve = resolve

    const modal = document.getElementById('confirm-modal')
    const titleEl = document.getElementById('confirm-modal-title')
    const messageEl = document.getElementById('confirm-modal-message')
    const confirmBtn = document.getElementById('confirm-modal-confirm')

    titleEl.textContent = title
    messageEl.textContent = message
    confirmBtn.textContent = confirmText

    modal.classList.remove('hidden')
  })
}

export function hideConfirmModal(result = false) {
  const modal = document.getElementById('confirm-modal')
  modal.classList.add('hidden')

  if (confirmModalResolve) {
    confirmModalResolve(result)
    confirmModalResolve = null
  }
}

// === MENU CONTEXTUEL PLAYLIST (clic droit sur une playlist) ===

function showPlaylistContextMenu(e, playlist) {
  // Supprime tous les menus contextuels playlist existants (evite les doublons)
  document.querySelectorAll('.playlist-context-menu').forEach(m => m.remove())

  // Cree un menu contextuel temporaire pour la playlist
  hideContextMenuElement()

  const isSystemPlaylist = playlist.isSystem || playlist.id === 'favorites'

  const menu = document.createElement('div')
  menu.className = 'context-menu playlist-context-menu'
  menu.innerHTML = `
    <button class="context-menu-item" data-action="play-playlist">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      <span>Play</span>
    </button>
    <div class="context-menu-separator"></div>
    <button class="context-menu-item" data-action="rename-playlist">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>
      </svg>
      <span>Rename</span>
    </button>
    <button class="context-menu-item" data-action="export-m3u">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
      </svg>
      <span>Export M3U</span>
    </button>
    ${!isSystemPlaylist ? `
      <button class="context-menu-item context-menu-item-danger" data-action="delete-playlist">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
        </svg>
        <span>Delete</span>
      </button>
    ` : ''}
  `

  // Position
  menu.style.left = `${e.clientX}px`
  menu.style.top = `${e.clientY}px`
  document.body.appendChild(menu)

  // Actions
  menu.querySelector('[data-action="play-playlist"]').addEventListener('click', () => {
    playPlaylist(playlist)
    menu.remove()
  })

  menu.querySelector('[data-action="rename-playlist"]').addEventListener('click', () => {
    showPlaylistModal('rename', playlist)
    menu.remove()
  })

  menu.querySelector('[data-action="export-m3u"]').addEventListener('click', () => {
    exportPlaylistM3u(playlist.id)
    menu.remove()
  })

  // Supprimer uniquement si pas une playlist systeme
  const deleteBtn = menu.querySelector('[data-action="delete-playlist"]')
  if (deleteBtn) {
    deleteBtn.addEventListener('click', () => {
      deletePlaylist(playlist.id)
      menu.remove()
    })
  }

  // Ferme au clic ailleurs
  const closeHandler = (ev) => {
    if (!ev.target.closest('.playlist-context-menu')) {
      menu.remove()
      document.removeEventListener('click', closeHandler)
    }
  }
  setTimeout(() => document.addEventListener('click', closeHandler), 0)
}

// Helper: hide the main context menu element directly via DOM
function hideContextMenuElement() {
  const menu = document.getElementById('context-menu')
  if (menu) menu.classList.add('hidden')
  const submenu = document.getElementById('playlist-submenu')
  if (submenu) submenu.classList.add('hidden')
}

// === SÉLECTEUR DE PLAYLIST (implémentation unique, partagée) ===
//
// Un seul rendu de la liste « choisir une playlist » pour TOUS les points d'entrée :
// bouton + au survol d'une track, menu contextuel track / album / artiste,
// multi-sélection. Les appelants ne choisissent que le conteneur et l'ancrage.

const PLAYLIST_ITEM_ICON = `
  <svg viewBox="0 0 24 24" fill="currentColor" style="width: 14px; height: 14px;">
    <path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/>
  </svg>`

const NEW_PLAYLIST_ICON = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 14px; height: 14px;">
    <circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>
  </svg>`

/**
 * Remplit `container` avec la liste des playlists + « New playlist... ».
 * tracks   : tracks à ajouter au clic (1..n)
 * onDone   : callback appelé après le clic (ferme le menu appelant)
 * newLabel : nom proposé par défaut si l'utilisateur crée une playlist
 */
function renderPlaylistChooser(container, tracks, onDone, newLabel = null) {
  container.innerHTML = ''

  if (playlists.length === 0) {
    const empty = document.createElement('div')
    empty.style.cssText = 'padding: 10px 14px; color: #555; font-size: 12px;'
    empty.textContent = 'No playlists'
    container.appendChild(empty)
  } else {
    for (const playlist of playlists) {
      const item = document.createElement('button')
      item.className = 'context-menu-item'
      item.dataset.playlistId = playlist.id
      item.innerHTML = `${PLAYLIST_ITEM_ICON}<span>${escapeHtml(playlist.name)}</span>`
      item.addEventListener('click', async (ev) => {
        ev.stopPropagation()
        onDone?.()
        await addTracksToPlaylist(playlist.id, tracks)
      })
      container.appendChild(item)
    }
  }

  const sep = document.createElement('div')
  sep.className = 'context-menu-separator'
  container.appendChild(sep)

  const createBtn = document.createElement('button')
  createBtn.className = 'context-menu-item'
  createBtn.dataset.action = 'new-playlist'
  createBtn.innerHTML = `${NEW_PLAYLIST_ICON}<span>New playlist...</span>`
  createBtn.addEventListener('click', (ev) => {
    ev.stopPropagation()
    onDone?.()
    // Les tracks sont ajoutées après la création (cf. confirmPlaylistModal)
    trackToAddToPlaylist = null
    tracksToAddToPlaylist = tracks.length > 0 ? [...tracks] : null
    showPlaylistModal('create', null, newLabel)
  })
  container.appendChild(createBtn)
}

/**
 * Place un menu flottant près d'une ancre, en le gardant dans la fenêtre.
 * Mesure la taille réelle APRÈS insertion (pas d'estimation en dur).
 * anchor : Element | DOMRect | {x,y} | null (null = centré).
 */
function positionFloatingMenu(menu, anchor) {
  let rect = null
  if (anchor instanceof Element) {
    rect = anchor.getBoundingClientRect()
  } else if (anchor && typeof anchor.getBoundingClientRect === 'function') {
    rect = anchor.getBoundingClientRect()
  } else if (anchor && typeof anchor.left === 'number') {
    rect = anchor
  } else if (anchor && typeof anchor.x === 'number') {
    rect = { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y }
  }

  const margin = 8
  const w = menu.offsetWidth
  const h = menu.offsetHeight

  let left, top
  if (rect) {
    left = rect.right + 4
    top = rect.top
    if (left + w > window.innerWidth - margin) left = rect.left - w - 4
  } else {
    left = (window.innerWidth - w) / 2
    top = (window.innerHeight - h) / 2
  }

  if (left + w > window.innerWidth - margin) left = window.innerWidth - w - margin
  if (left < margin) left = margin
  if (top + h > window.innerHeight - margin) top = window.innerHeight - h - margin
  if (top < margin) top = margin

  menu.style.left = `${Math.round(left)}px`
  menu.style.top = `${Math.round(top)}px`
}

/**
 * Menu flottant « Add to playlist », rendu dans <body>.
 * Utilisé par le bouton + des tracks et par les menus contextuels album / artiste.
 */
export function showAddToPlaylistFlyout(tracks, anchor = null, options = {}) {
  const { newLabel = null, onPicked = null } = options
  closeAddToPlaylistFlyout()
  if (!tracks || tracks.length === 0) {
    showToast('No track to add')
    return
  }

  const menu = document.createElement('div')
  menu.className = 'context-menu add-to-playlist-menu'
  menu.style.visibility = 'hidden'
  document.body.appendChild(menu)

  renderPlaylistChooser(menu, tracks, () => { menu.remove(); onPicked?.() }, newLabel)

  positionFloatingMenu(menu, anchor)
  menu.style.visibility = ''

  // Ferme au clic ailleurs (capture pour passer avant les autres handlers)
  const closeHandler = (ev) => {
    if (!ev.target.closest('.add-to-playlist-menu') &&
        !ev.target.closest('.tracks-list-add-playlist') &&
        !ev.target.closest('.track-add-playlist')) {
      menu.remove()
      document.removeEventListener('click', closeHandler, true)
    }
  }
  requestAnimationFrame(() => {
    document.addEventListener('click', closeHandler, true)
  })
}

export function closeAddToPlaylistFlyout() {
  document.querySelectorAll('.add-to-playlist-menu').forEach(m => m.remove())
}

// Bouton + au survol d'une track : menu ancré sur le bouton
export function showAddToPlaylistMenu(e, track) {
  if (e) {
    e.stopPropagation()
    e.preventDefault()
  }
  showAddToPlaylistFlyout([track], e?.target || null)
}

// Multi-sélection : menu centré
export function showAddToPlaylistMenuMulti(tracksToAdd) {
  showAddToPlaylistFlyout(tracksToAdd, null)
}

// === SOUS-MENU PLAYLISTS (dans le menu contextuel principal) ===
//
// #playlist-submenu est un enfant direct de <body> (voir index.html) : il DOIT le rester.
// .context-menu a backdrop-filter + transform (→ containing block pour position:fixed)
// et overflow:hidden ; imbriqué, le sous-menu est décalé puis découpé, donc invisible.

export function showPlaylistSubmenu() {
  const submenu = document.getElementById('playlist-submenu')
  const list = document.getElementById('playlist-submenu-list')
  const menu = document.getElementById('context-menu')
  const parentBtn = document.querySelector('[data-action="add-to-playlist"]')

  if (!submenu || !list || !menu || !parentBtn) return
  if (submenu.parentElement !== document.body) document.body.appendChild(submenu)

  const tracks = contextMenu.tracks.length > 0 ? [...contextMenu.tracks] : []
  renderPlaylistChooser(list, tracks, () => hideContextMenuElement())

  // Ancre : à droite du menu contextuel, aligné sur le bouton survolé
  const menuRect = menu.getBoundingClientRect()
  const btnRect = parentBtn.getBoundingClientRect()

  submenu.classList.remove('hidden')
  positionFloatingMenu(submenu, {
    left: menuRect.left,
    right: menuRect.right - 4,
    top: btnRect.top,
    bottom: btnRect.bottom
  })
}

export function hidePlaylistSubmenu() {
  const submenu = document.getElementById('playlist-submenu')
  if (submenu) submenu.classList.add('hidden')
}

// === EXPORT / IMPORT M3U ===

export async function exportPlaylistM3u(playlistId) {
  try {
    const filePath = await invoke('export_playlist_m3u', { playlistId })
    const fileName = filePath.split('/').pop()
    showToast(`Playlist exported: ${fileName}`)
  } catch (e) {
    if (e === 'Export cancelled') return
    showToast('Export failed')
    console.error('[PLAYLIST] Export M3U error:', e)
  }
}

export async function importPlaylistM3u() {
  try {
    const playlist = await invoke('import_playlist_m3u')
    playlists.push(playlist)
    updatePlaylistsSidebar()
    showToast(`Playlist "${escapeHtml(playlist.name)}" imported (${playlist.trackPaths.length} tracks)`)
  } catch (e) {
    if (e === 'Import cancelled') return
    showToast('Import failed')
    console.error('[PLAYLIST] Import M3U error:', e)
  }
}

// === GETTER pour l'etat interne du module ===

export function getSelectedPlaylistId() {
  return selectedPlaylistId
}

export function setSelectedPlaylistId(id) {
  selectedPlaylistId = id
}

export function getPlaylists() {
  return playlists
}

// === INITIALISATION ===

export function initPlaylists() {
  initPlaylistListeners()
  initConfirmModalListeners()
}

// Initialise les listeners des playlists
function initPlaylistListeners() {
  // Bouton creer playlist dans sidebar
  const createBtn = document.getElementById('create-playlist-btn')
  if (createBtn) {
    createBtn.addEventListener('click', () => showPlaylistModal('create'))
  }

  // Bouton importer M3U dans sidebar
  const importBtn = document.getElementById('import-m3u-btn')
  if (importBtn) {
    importBtn.addEventListener('click', () => importPlaylistM3u())
  }

  // Modale playlist
  const modalCancel = document.getElementById('playlist-modal-cancel')
  const modalConfirm = document.getElementById('playlist-modal-confirm')
  const modalBackdrop = document.querySelector('#playlist-modal .modal-backdrop')
  const modalInput = document.getElementById('playlist-name-input')

  if (modalCancel) modalCancel.addEventListener('click', hidePlaylistModal)
  if (modalConfirm) modalConfirm.addEventListener('click', confirmPlaylistModal)
  if (modalBackdrop) modalBackdrop.addEventListener('click', hidePlaylistModal)
  if (modalInput) {
    modalInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') confirmPlaylistModal()
      if (e.key === 'Escape') hidePlaylistModal()
    })
  }

  // Sous-menu playlists dans menu contextuel
  const addToPlaylistBtn = document.querySelector('[data-action="add-to-playlist"]')
  const submenu = document.getElementById('playlist-submenu')

  if (addToPlaylistBtn) {
    addToPlaylistBtn.addEventListener('mouseenter', showPlaylistSubmenu)
    addToPlaylistBtn.addEventListener('mouseleave', (e) => {
      // Ne cache pas si on va vers le sous-menu
      const relatedTarget = e.relatedTarget
      if (relatedTarget && (relatedTarget.closest('#playlist-submenu') || relatedTarget.closest('[data-action="add-to-playlist"]'))) {
        return
      }
      setTimeout(() => {
        if (!document.querySelector('#playlist-submenu:hover') && !document.querySelector('[data-action="add-to-playlist"]:hover')) {
          hidePlaylistSubmenu()
        }
      }, 100)
    })
  }

  if (submenu) {
    submenu.addEventListener('mouseleave', (e) => {
      const relatedTarget = e.relatedTarget
      if (relatedTarget && relatedTarget.closest('[data-action="add-to-playlist"]')) {
        return
      }
      hidePlaylistSubmenu()
    })
  }

  // Initialise les listeners de la sidebar des playlists
  initPlaylistSidebarListeners()

  // Charge les playlists
  loadPlaylists()
}

// Initialisation des listeners de la modale de confirmation
function initConfirmModalListeners() {
  const cancelBtn = document.getElementById('confirm-modal-cancel')
  const confirmBtn = document.getElementById('confirm-modal-confirm')
  const backdrop = document.querySelector('#confirm-modal .modal-backdrop')

  if (cancelBtn) cancelBtn.addEventListener('click', () => hideConfirmModal(false))
  if (confirmBtn) confirmBtn.addEventListener('click', () => hideConfirmModal(true))
  if (backdrop) backdrop.addEventListener('click', () => hideConfirmModal(false))

  // Echap pour fermer
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.getElementById('confirm-modal').classList.contains('hidden')) {
      hideConfirmModal(false)
    }
  })
}

// === CRÉATION DE PLAYLIST À PARTIR D'UN ITEM (album, artiste, sélection) ===

/**
 * Tri « ordre d'écoute » : album, puis disc, puis numéro de piste.
 * Utilisé dès qu'on aplatit un album ou un artiste en liste de tracks.
 */
export function sortTracksForPlaylist(tracks) {
  return [...tracks].sort((a, b) => {
    const albumA = (a.metadata?.album || '').toLowerCase()
    const albumB = (b.metadata?.album || '').toLowerCase()
    if (albumA !== albumB) return albumA.localeCompare(albumB)
    const discA = a.metadata?.disc || 1
    const discB = b.metadata?.disc || 1
    if (discA !== discB) return discA - discB
    return (a.metadata?.track || 0) - (b.metadata?.track || 0)
  })
}

/**
 * Crée une playlist nommée `name` et y ajoute `tracks` (déjà triées).
 * Point de passage unique pour « créer une playlist depuis un item ».
 */
export async function createPlaylistFromTracks(name, tracks) {
  if (!name || !tracks || tracks.length === 0) return null

  let newPlaylist
  try {
    newPlaylist = await invoke('create_playlist', { name })
  } catch (e) {
    console.error('[PLAYLIST] Error creating playlist:', e)
    showToast('Error creating playlist')
    return null
  }

  const added = await addTracksToPlaylist(newPlaylist.id, tracks, { silent: true })
  showToast(`Playlist "${name}" created (${added} tracks)`)
  return newPlaylist
}

/**
 * Crée une playlist avec le nom de l'album et toutes ses tracks.
 * Appelée par drag.js (album droppé dans la zone vide de la sidebar) et par le menu album.
 */
export async function createPlaylistFromAlbum(albumKey) {
  const album = library.albums[albumKey]
  if (!album || !album.tracks?.length) return
  return createPlaylistFromTracks(getAlbumPlaylistName(album), sortTracksForPlaylist(album.tracks))
}

/** Nom par défaut d'une playlist créée depuis un album : « Artiste - Album ». */
export function getAlbumPlaylistName(album) {
  if (!album) return 'New playlist'
  return album.artist ? `${album.artist} - ${album.album}` : album.album
}

/**
 * Crée une playlist avec le nom de l'artiste et toutes ses tracks.
 */
export async function createPlaylistFromArtist(artistKey) {
  const artist = library.artists[artistKey]
  if (!artist || !artist.tracks?.length) return
  return createPlaylistFromTracks(artist.name || artistKey, sortTracksForPlaylist(artist.tracks))
}

/** Tracks d'un album, prêtes à être ajoutées à une playlist. */
export function getAlbumTracksForPlaylist(albumKey) {
  const album = library.albums[albumKey]
  if (!album || !album.tracks?.length) return []
  return sortTracksForPlaylist(album.tracks)
}

/** Tracks d'un artiste, prêtes à être ajoutées à une playlist. */
export function getArtistTracksForPlaylist(artistKey) {
  const artist = library.artists[artistKey]
  if (!artist || !artist.tracks?.length) return []
  return sortTracksForPlaylist(artist.tracks)
}

// === REGISTER WITH APP MEDIATOR ===

app.loadPlaylists = loadPlaylists
app.loadFavorites = loadFavorites
app.toggleFavorite = toggleFavorite
app.getFavoriteButtonHtml = getFavoriteButtonHtml
app.updatePlaylistsSidebar = updatePlaylistsSidebar
app.createPlaylistFromAlbum = createPlaylistFromAlbum
app.addTrackToPlaylist = addTrackToPlaylist
app.showAddToPlaylistMenu = showAddToPlaylistMenu
app.showAddToPlaylistMenuMulti = showAddToPlaylistMenuMulti
app.displayPlaylistView = displayPlaylistView
app.showPlaylistModal = showPlaylistModal
app.addTracksToPlaylist = addTracksToPlaylist
app.createPlaylistFromArtist = createPlaylistFromArtist
app.createPlaylistFromTracks = createPlaylistFromTracks
app.showAddToPlaylistFlyout = showAddToPlaylistFlyout
app.closeAddToPlaylistFlyout = closeAddToPlaylistFlyout
app.showPlaylistSubmenu = showPlaylistSubmenu
app.getAlbumTracksForPlaylist = getAlbumTracksForPlaylist
app.getAlbumPlaylistName = getAlbumPlaylistName
app.getArtistTracksForPlaylist = getArtistTracksForPlaylist
