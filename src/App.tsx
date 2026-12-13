import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Toaster } from 'react-hot-toast';
import type { User } from 'firebase/auth';
import {
  auth,
  initAuth,
  googleSignIn,
  handleRedirectResultOnLoad,
  logout,
  getAccessToken,
  setCachedAccessToken,
  saveUserSheetConfig,
  loadUserSheetConfig,
  googleFetch as fetch,
  db,
  onSnapshot,
  doc,
  setDoc,
  serverTimestamp,
  collection,
} from './firebase';
import { ShowItem, WatchStatus, PRESET_PLATFORMS, AccessibilitySettings, AlertIntervals } from './types';
import { DEFAULT_PROFILE_USER } from './utils/userProfile';
import { applyAccentTheme, initThemeOnStartup } from './utils/themeManager';

// Run initial theme application immediately upon module evaluation
initThemeOnStartup();
import {
  fetchSpreadsheetDetails,
  fetchMultipleSheetRows,
  fetchAllSheetDataBatch,
  updateSheetRow,
  appendSheetRow,
  deleteSheetRow,
  findRowNumberByTitle,
  updateEpisodeAndSeasonInSheet,
  ensurePosterColumnInSheet,
  ensureSheetTabExists,
  moveShowBetweenTabs,
  normalizeSeasonStr,
  normalizeEpisodeStr,
  normalizePlatform,
  normalizePriority,
  findMatchingWishlistSheet,
  findMatchingMasterSheet,
  findMatchingShowcaseSheet,
  DEFAULT_WISHLIST_HEADERS,
  getSheetTabHeaders,
  extractSpreadsheetId,
  fetchCustomViewers,
  updateCustomViewers,
  parseGoogleSheetsDate,
  formatA1Range,
} from './services/sheetsService';

import toast from 'react-hot-toast';
import Navbar from './components/Navbar';
import HeroBillboard from './components/HeroBillboard';
import ShowRow from './components/ShowRow';
import ShowCard from './components/ShowCard';
import ShowDetailModal from './components/ShowDetailModal';
import AddShowModal from './components/AddShowModal';
import SettingsCenterModal from './components/SettingsCenterModal';
import ConfirmModal from './components/ConfirmModal';
import DashboardStats from './components/DashboardStats';
import MainPageReleaseRadarBanner from './components/MainPageReleaseRadarBanner';
import ShowcaseSection from './components/ShowcaseSection';
import DecisionWheelModal from './components/DecisionWheelModal';
import InstantShowFlixLoadingScreen from './components/InstantShowFlixLoadingScreen';
import NetflixHoverPortal from './components/NetflixHoverPortal';
import CookieConsentBanner from './components/CookieConsentBanner';
import {
  checkAndTrigger24hNotifications,
  parseReleaseDateToTimestamp,
  enableShowNotificationSilent,
  getAlertIntervals,
  saveAlertIntervals,
  isShowOutNow,
  getEffectiveReleaseInfo
} from './services/notificationService';
import { fetchLiveTvMazeInfo, getTvMazeEpisodeTimestamp } from './services/tvMazeService';
import { OfflineIndicator } from './components/OfflineIndicator';
import { getViewerColor } from './utils/profileColors';
import {
  getAppDataCache,
  setAppDataCache,
  queueOfflineAction,
  getOfflineQueue,
  clearOfflineQueue,
} from './services/offlineQueue';
import { calculateShowProgress, compareByAddedRank, compareRecentlyAdded, rebuildSheetAddedRanks, deduplicateShowsByTitle, normalizeTitleForComparison, isWishlistShow } from './utils/showMetrics';
import { getShowAddedTimestamp, recordShowAddedTime } from './utils/addTimestampStore';
import { parseAnyDate, getTodayDDMMYYYY } from './utils/dateUtils';
import { PieChart, Pie, Cell, ResponsiveContainer } from 'recharts';
import { FEATURED_SHOWCASE_SHOWS } from './data/featuredCatalog';

import {
  Sparkles,
  Filter,
  Layers,
  Table,
  CheckCircle2,
  Tv,
  Film,
  SlidersHorizontal,
  Calendar,
  X,
  Plus,
  ExternalLink,
  RotateCcw,
  BarChart3,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
} from 'lucide-react';

function haveShowsChanged(oldShows: ShowItem[], newShows: ShowItem[]): boolean {
  if (oldShows.length !== newShows.length) return true;
  const oldMap = new Map(oldShows.map((s) => [s.id, s]));
  for (const n of newShows) {
    const o = oldMap.get(n.id);
    if (!o) return true;
    if (
      o.title !== n.title ||
      o.status !== n.status ||
      o.seasons !== n.seasons ||
      o.episodes !== n.episodes ||
      o.rating !== n.rating ||
      o.notes !== n.notes ||
      o.who !== n.who ||
      o.platform !== n.platform ||
      o.genre !== n.genre ||
      o.type !== n.type ||
      o.rowNumber !== n.rowNumber ||
      o.isWishlist !== n.isWishlist ||
      o.sheetTabName !== n.sheetTabName ||
      o.posterUrl !== n.posterUrl ||
      o.releaseDate !== n.releaseDate ||
      o.releaseNote !== n.releaseNote ||
      o.year !== n.year ||
      o.priority !== n.priority
    ) {
      return true;
    }
  }
  return false;
}

export default function App() {
  const deviceIdRef = useRef<string>(
    'dev_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now()
  );
  const deletedShowKeysRef = useRef<Set<string>>((() => {
    try {
      const saved = localStorage.getItem('showflix_deleted_tombstones');
      if (saved) {
        const keys = JSON.parse(saved);
        const cleanKeys = Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k.startsWith('show-')) : [];
        return new Set<string>(cleanKeys);
      }
    } catch {}
    return new Set<string>();
  })());
  const movedShowsRef = useRef<Map<string, { show: ShowItem; timestamp: number }>>(new Map());
  const lastSyncSheetShowsRef = useRef<{ master: ShowItem[]; wishlist: ShowItem[] }>({ master: [], wishlist: [] });

  const [user, setUser] = useState<User | null>(() => auth.currentUser || DEFAULT_PROFILE_USER);
  const [shows, setShows] = useState<ShowItem[]>(() => {
    try {
      const cache = getAppDataCache();
      const currentStoredId = localStorage.getItem('showflix_spreadsheet_id') || localStorage.getItem('bingebox_spreadsheet_id') || '';
      // Pre-flight check: Verify cache spreadsheet ID matches the stored active spreadsheet ID
      if (cache?.spreadsheetId && currentStoredId && cache.spreadsheetId !== currentStoredId) {
        console.warn('[Pre-flight Check] Cached shows belong to a different spreadsheet ID. Discarding stale data.');
        return [];
      }
      if (cache?.shows && cache.shows.length > 0) {
        let savedTombstones = new Set<string>();
        try {
          const rawT = localStorage.getItem('showflix_deleted_tombstones');
          if (rawT) savedTombstones = new Set(JSON.parse(rawT));
        } catch {}
        const aliveShows = cache.shows.filter((s: ShowItem) => {
          if (!s) return false;
          if (savedTombstones.has(s.id)) return false;
          const norm = normalizeTitleForComparison(s.title);
          if (norm && savedTombstones.has(norm)) return false;
          return true;
        });
        return deduplicateShowsByTitle(rebuildSheetAddedRanks(aliveShows)).sort(compareByAddedRank);
      }
    } catch {}
    const hasStoredId = typeof window !== 'undefined' && Boolean(localStorage.getItem('showflix_spreadsheet_id') || localStorage.getItem('bingebox_spreadsheet_id'));
    return hasStoredId ? [] : FEATURED_SHOWCASE_SHOWS;
  });

  // Persist shows and active spreadsheet context to local cache whenever they update (do not overwrite with empty array)
  useEffect(() => {
    if (shows.length > 0) {
      hasEverLoadedShowsRef.current = true;
      try {
        localStorage.setItem('showflix_has_ever_loaded_shows', 'true');
      } catch {}
      setAppDataCache({
        shows,
        spreadsheetId: localStorage.getItem('showflix_spreadsheet_id') || localStorage.getItem('bingebox_spreadsheet_id') || undefined,
      });
    }
  }, [shows]);

  const showsRef = useRef<ShowItem[]>(shows);
  showsRef.current = shows;
  useEffect(() => {
    showsRef.current = shows;
  }, [shows]);

  const isResetCheckInProgressRef = useRef(false);
  const lastResetCheckTimeRef = useRef(0);
  const connectingSheetIdRef = useRef<string | null>(null);
  const movingShowIdsRef = useRef<Set<string>>(new Set());

  // Ensure layout is clean on mount and during transitions
  useEffect(() => {
    const root = document.getElementById('root');
    if (root) {
      root.style.width = '100%';
      root.style.maxWidth = '100%';
      root.style.overflowX = 'hidden';
    }
    document.body.style.width = '100%';
    document.body.style.overflowX = 'hidden';
    document.documentElement.style.width = '100%';
    document.documentElement.style.overflowX = 'hidden';
  }, []);

  const [searchQuery, setSearchQuery] = useState('');
  const [showInitialLoadingScreen, setShowInitialLoadingScreen] = useState(() => {
    try {
      return Boolean(
        localStorage.getItem('showflix_spreadsheet_id') ||
        localStorage.getItem('bingebox_spreadsheet_id')
      );
    } catch {
      return false;
    }
  });

  // Persistent loaded shows tracking (across unmounts, tab refocuses, and auth updates)
  const hasEverLoadedShowsRef = useRef<boolean>(
    Boolean(
      shows.length > 0 ||
      (typeof window !== 'undefined' && (
        localStorage.getItem('showflix_has_ever_loaded_shows') === 'true' ||
        Boolean(getAppDataCache()?.shows && getAppDataCache()!.shows!.length > 0)
      ))
    )
  );
  if (shows.length > 0 && !hasEverLoadedShowsRef.current) {
    hasEverLoadedShowsRef.current = true;
    try {
      localStorage.setItem('showflix_has_ever_loaded_shows', 'true');
    } catch {}
  }

  // Safety net: Immediately rehydrate cached shows if shows state ever becomes empty while library was previously loaded
  useEffect(() => {
    if (shows.length === 0 && hasEverLoadedShowsRef.current) {
      try {
        const cached = getAppDataCache();
        if (cached?.shows && cached.shows.length > 0) {
          console.log('[Safe Guard] Restoring shows from cache to prevent empty screen flicker');
          setShows(cached.shows);
        }
      } catch {}
    }
  }, [shows]);
  const [activeFilter, setActiveFilter] = useState('all');
  const [customPlatforms] = useState<string[]>([]);
  const [accessibilitySettings, setAccessibilitySettings] = useState<AccessibilitySettings>(() => {
    try {
      const saved = localStorage.getItem('showflix_accessibility_settings') || localStorage.getItem('bingebox_accessibility_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        return {
          contrastMode: 'default',
          textSize: 'standard',
          dyslexiaFont: false,
          reduceMotion: false,
          accentColor: '#E50914',
          ...parsed,
        };
      }
    } catch {
      // Fallback
    }
    return {
      contrastMode: 'default',
      textSize: 'standard',
      dyslexiaFont: false,
      reduceMotion: false,
      accentColor: '#E50914',
    };
  });

  const [alertIntervals, setAlertIntervals] = useState<AlertIntervals>(() => getAlertIntervals());

  const handleUpdateAlertIntervals = (intervals: AlertIntervals) => {
    setAlertIntervals(intervals);
    saveAlertIntervals(intervals);
    toast.success('🔔 Alert preferences updated!', { duration: 5000 });
  };

  // Persist accessibility settings whenever they change
  useEffect(() => {
    try {
      localStorage.setItem('showflix_accessibility_settings', JSON.stringify(accessibilitySettings));
    } catch {
      // Ignore
    }
  }, [accessibilitySettings]);

  // Synchronously inject and update theme variables & stylesheet globally
  useEffect(() => {
    applyAccentTheme(accessibilitySettings.accentColor);
  }, [accessibilitySettings.accentColor]);
  const [selectedPlatform, setSelectedPlatform] = useState('all');
  const [selectedYear, setSelectedYear] = useState('all');
  const [sortOrder, setSortOrder] = useState('recently-added');
  const [selectedShow, setSelectedShow] = useState<ShowItem | null>(null);

  const [hoveredShowId, setHoveredShowId] = useState<string | null>(null);
  const [hoveredRect, setHoveredRect] = useState<{ top: number; left: number; width: number; height: number } | null>(null);
  const hoverGraceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const filteredSectionRef = useRef<HTMLElement | null>(null);

  const hoveredShow = useMemo(() => {
    return shows.find((s) => s.id === hoveredShowId) || null;
  }, [shows, hoveredShowId]);

  const handleOpenDetails = useCallback((show: ShowItem) => {
    if (hoverGraceTimeoutRef.current) {
      clearTimeout(hoverGraceTimeoutRef.current);
      hoverGraceTimeoutRef.current = null;
    }
    setHoveredShowId(null);
    setHoveredRect(null);
    setSelectedShow(show);
  }, []);

  const handleHoverEnter = useCallback((show: ShowItem, rect: { top: number; left: number; width: number; height: number }) => {
    if (selectedShow) return;
    if (hoverGraceTimeoutRef.current) {
      clearTimeout(hoverGraceTimeoutRef.current);
      hoverGraceTimeoutRef.current = null;
    }
    setHoveredShowId(show.id);
    setHoveredRect(rect);
  }, [selectedShow]);

  const handleHoverPortalEnter = useCallback(() => {
    if (hoverGraceTimeoutRef.current) {
      clearTimeout(hoverGraceTimeoutRef.current);
      hoverGraceTimeoutRef.current = null;
    }
  }, []);

  const handleHoverLeave = useCallback(() => {
    // Completely ignore mouse-leave events on mobile viewports (window.innerWidth < 768)
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      return;
    }
    if (hoverGraceTimeoutRef.current) {
      clearTimeout(hoverGraceTimeoutRef.current);
    }
    hoverGraceTimeoutRef.current = setTimeout(() => {
      setHoveredShowId(null);
      setHoveredRect(null);
    }, 150); // Small grace period so the mouse can easily glide from the static card to the portal
  }, []);

  // Modals state
  const [showAddModal, setShowAddModal] = useState(false);
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [settingsModalTab, setSettingsModalTab] = useState<'all' | 'user' | 'sync' | 'acc' | 'theme' | 'data' | 'help' | 'alerts' | 'stats'>('sync');
  const [settingsModalHelpSubSection, setSettingsModalHelpSubSection] = useState<'guide' | 'bug' | 'feedback' | 'support'>('guide');
  const [showStatsModal, setShowStatsModal] = useState(false);
  const [showDecisionWheelModal, setShowDecisionWheelModal] = useState(false);
  const [showScrollTop, setShowScrollTop] = useState(false);

  const handleOpenSettingsModal = useCallback((
    tab: 'all' | 'user' | 'sync' | 'acc' | 'theme' | 'data' | 'help' | 'alerts' | 'stats' = 'sync',
    subSection: 'guide' | 'bug' | 'feedback' | 'support' = 'guide'
  ) => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('close-mobile-menu'));
    }
    setSelectedShow(null);
    setShowAddModal(false);
    setShowDecisionWheelModal(false);
    setShowStatsModal(false);
    setSettingsModalTab(tab);
    setSettingsModalHelpSubSection(subSection);
    setShowSyncModal(true);
  }, []);

  // Track window scroll position for Back to Top
  useEffect(() => {
    const handleScroll = () => {
      setShowScrollTop(window.scrollY > 300);
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const scrollToTop = () => {
    window.scrollTo({
      top: 0,
      behavior: accessibilitySettings.reduceMotion ? 'auto' : 'smooth',
    });
  };

  // Welcome onboarding state
  const [welcomeSheetUrl, setWelcomeSheetUrl] = useState('');
  const [welcomeError, setWelcomeError] = useState('');

  // Google Sheets state with localStorage persistence
  const [spreadsheetId, setSpreadsheetId] = useState<string>(() => {
    try {
      return getAppDataCache()?.spreadsheetId || localStorage.getItem('showflix_spreadsheet_id') || localStorage.getItem('bingebox_spreadsheet_id') || '';
    } catch {
      return '';
    }
  });
  const [sheetName, setSheetName] = useState<string>(() => {
    try {
      return getAppDataCache()?.sheetName || localStorage.getItem('showflix_sheet_name') || localStorage.getItem('bingebox_sheet_name') || 'MASTER TRACKER';
    } catch {
      return 'MASTER TRACKER';
    }
  });
  const [wishlistSheetName, setWishlistSheetName] = useState<string>(() => {
    try {
      return getAppDataCache()?.wishlistSheetName || localStorage.getItem('showflix_wishlist_sheet_name') || localStorage.getItem('bingebox_wishlist_sheet_name') || '📋  WISHLIST';
    } catch {
      return '📋  WISHLIST';
    }
  });
  const [showcaseSheetName, setShowcaseSheetName] = useState<string>(() => {
    try {
      return getAppDataCache()?.showcaseSheetName || localStorage.getItem('showflix_showcase_sheet_name') || localStorage.getItem('bingebox_showcase_sheet_name') || 'SHOWCASE';
    } catch {
      return 'SHOWCASE';
    }
  });
  const [shuffleSeed, setShuffleSeed] = useState<number>(0);
  const [availableTabs, setAvailableTabs] = useState<string[]>(() => {
    try {
      const v = localStorage.getItem('showflix_available_sheet_tabs') || localStorage.getItem('bingebox_available_sheet_tabs');
      if (v) return JSON.parse(v);
    } catch {}
    return [];
  });
  const [sheetTabId, setSheetTabId] = useState<number | undefined>(() => {
    try {
      const v = localStorage.getItem('showflix_sheet_tab_id') || localStorage.getItem('bingebox_sheet_tab_id');
      return v ? parseInt(v, 10) : undefined;
    } catch {
      return undefined;
    }
  });
  const [sheetTitle, setSheetTitle] = useState<string | undefined>(() => {
    try {
      return localStorage.getItem('showflix_sheet_title') || localStorage.getItem('bingebox_sheet_title') || undefined;
    } catch {
      return undefined;
    }
  });
  const [sheetHeaders, setSheetHeaders] = useState<string[]>(() => {
    try {
      const cache = getAppDataCache();
      if (cache?.headers && cache.headers.length > 0) return cache.headers;
      const v = localStorage.getItem('showflix_sheet_headers') || localStorage.getItem('bingebox_sheet_headers');
      if (v) return JSON.parse(v);
    } catch {}
    return [
      'Title',
      'Type',
      'Platform',
      'Seasons',
      'Episodes',
      '▶ Next Ep',
      '📺 Next Ssn',
      'Genre',
      'Year',
      'Status',
      'Rating',
      'Notes',
      'Who',
      'Rating num',
      'Max Ep',
    ];
  });
  const [customViewers, setCustomViewers] = useState<string[]>(() => {
    try {
      const cache = getAppDataCache();
      if (cache?.customViewers && cache.customViewers.length > 0) return cache.customViewers;
      const cached = localStorage.getItem('showflix_custom_viewers') || localStorage.getItem('bingebox_custom_viewers');
      if (cached) return JSON.parse(cached);
    } catch {}
    return [];
  });
  const [viewerColors, setViewerColors] = useState<Record<string, string>>(() => {
    try {
      const cached = localStorage.getItem('showflix_viewer_colors');
      return cached ? JSON.parse(cached) : {};
    } catch {
      return {};
    }
  });
  const [viewerAvatars, setViewerAvatars] = useState<Record<string, string>>(() => {
    try {
      const cached = localStorage.getItem('showflix_viewer_avatars');
      return cached ? JSON.parse(cached) : {};
    } catch {
      return {};
    }
  });

  const handleUpdateViewerAvatars = (avatars: Record<string, string>) => {
    setViewerAvatars(avatars);
    try {
      localStorage.setItem('showflix_viewer_avatars', JSON.stringify(avatars));
    } catch {}
  };
  const [activeProfile, setActiveProfile] = useState<string>(() => {
    try {
      return localStorage.getItem('showflix_active_profile') || '';
    } catch {
      return '';
    }
  });

  const profileFilteredShows = useMemo(() => {
    let list = shows;
    if (activeProfile) {
      const normActive = activeProfile.trim().toLowerCase();
      list = list.filter((show) => {
        if (!show.who) return false;
        const showWho = String(show.who).trim().toLowerCase();
        if (!showWho) return false;
        if (showWho === normActive || showWho.includes(normActive)) return true;
        const parts = showWho.split(/[&,\/]/).map((p) => p.trim());
        return parts.includes(normActive);
      });
    }
    return list;
  }, [shows, activeProfile]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | undefined>(undefined);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('showflix_auto_sync') !== 'false' && localStorage.getItem('bingebox_auto_sync') !== 'false';
    } catch {
      return true;
    }
  });
  const [syncFrequency, setSyncFrequency] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('showflix_sync_frequency') || localStorage.getItem('bingebox_sync_frequency');
      if (saved) return parseInt(saved, 10) || 45;
    } catch {}
    return 45;
  });
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const lastRemoteSyncRef = useRef<number>(0);
  const syncGoogleSheetRef = useRef<((trigger: 'first_open' | 'return' | 'force' | 'auto_poll') => Promise<void>) | null>(null);
  const inFlightShowsRef = useRef<Map<string, { show: ShowItem; timestamp: number }>>(new Map());
  const lastUserActionTimestampRef = useRef<number>(0);

  // Real-Time Cross-Device Sync Listener: Instantly removes deleted shows & updates state across phone and desktop
  useEffect(() => {
    if (!db) return;
    const syncDoc = doc(db, 'sync-control', 'global');
    return onSnapshot(syncDoc, (snap) => {
      const data = snap.data();
      if (!data) return;

      const isFromOtherDevice = !data.deviceId || data.deviceId !== deviceIdRef.current;

      // Ingest remote tombstones - only keep keys starting with "show-"
      if (Array.isArray(data.deletedKeys)) {
        data.deletedKeys.forEach((k: string) => {
          if (k && k.startsWith('show-')) {
            deletedShowKeysRef.current.add(k);
          }
        });
        try {
          localStorage.setItem('showflix_deleted_tombstones', JSON.stringify(Array.from(deletedShowKeysRef.current).slice(-200)));
        } catch {}
      }

      // Real-time instant deletion broadcast received from other device
      if (data.action === 'DELETE' && data.deletedShowId) {
        deletedShowKeysRef.current.add(data.deletedShowId);

        // Remove from screen immediately on other device!
        setShows((prev) => {
          const next = prev.filter((s) => s.id !== data.deletedShowId);
          setAppDataCache({ shows: next });
          return next;
        });

        // Close detail modal if the deleted show was currently open on this device
        setSelectedShow((prev) => {
          if (!prev) return null;
          if (prev.id === data.deletedShowId) return null;
          return prev;
        });
      }

      // Real-time instant addition broadcast received from other device
      if (data.action === 'ADD' && data.addedShow && isFromOtherDevice) {
        const added = data.addedShow;
        const norm = normalizeTitleForComparison(added.title);
        deletedShowKeysRef.current.delete(added.id);
        if (norm) deletedShowKeysRef.current.delete(norm);
        try {
          localStorage.setItem('showflix_deleted_tombstones', JSON.stringify(Array.from(deletedShowKeysRef.current).slice(-200)));
        } catch {}

        const addedWho = String(added.who || '').trim().toLowerCase();
        setShows((prev) => {
          if (
            prev.some(
              (s) =>
                s.id === added.id ||
                (norm &&
                  normalizeTitleForComparison(s.title) === norm &&
                  String(s.who || '').trim().toLowerCase() === addedWho)
            )
          ) {
            return prev;
          }
          const next = deduplicateShowsByTitle([added, ...prev]).sort(compareByAddedRank);
          setAppDataCache({ shows: next });
          return next;
        });
      }

      // Trigger background sync if a newer timestamp arrived from another device
      if (data.lastUpdated && data.lastUpdated > lastRemoteSyncRef.current) {
        lastRemoteSyncRef.current = data.lastUpdated;
        if (isFromOtherDevice && syncGoogleSheetRef.current) {
          syncGoogleSheetRef.current('force');
        }
      }
    });
  }, []);

  const updateRemoteSync = async (extraPayload: Record<string, any> = {}) => {
    if (!db) return;
    try {
      const payload = JSON.parse(JSON.stringify({
        lastUpdated: Date.now(),
        deviceId: deviceIdRef.current,
        ...extraPayload,
      }));
      await setDoc(doc(db, 'sync-control', 'global'), payload, { merge: true });
    } catch (e) {
      console.error('Failed to trigger remote sync:', e);
    }
  };

  const broadcastDeleteShow = useCallback(async (show: ShowItem) => {
    if (!db) return;
    deletedShowKeysRef.current.add(show.id);
    try {
      localStorage.setItem('showflix_deleted_tombstones', JSON.stringify(Array.from(deletedShowKeysRef.current).slice(-200)));
    } catch {}

    const keyList = Array.from(deletedShowKeysRef.current).slice(-150);
    try {
      const payload = JSON.parse(JSON.stringify({
        lastUpdated: Date.now(),
        action: 'DELETE',
        deletedShowId: show.id,
        deletedTitle: show.title,
        deviceId: deviceIdRef.current,
        deletedKeys: keyList,
      }));
      await setDoc(doc(db, 'sync-control', 'global'), payload, { merge: true });
    } catch (e) {
      console.warn('Failed to broadcast real-time delete:', e);
    }
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      showToast('🌐 Internet restored — syncing with Google Sheet...');
      if (syncGoogleSheetRef.current) {
        syncGoogleSheetRef.current('force');
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      showToast('⚠️ Offline Mode: Changes stored locally and will sync when online');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const handleSwitchProfile = (profile: string) => {
    setActiveProfile(profile);
    setShowInitialLoadingScreen(true);
    try {
      if (profile) {
        localStorage.setItem('showflix_active_profile', profile);
        showToast(`👤 Switched profile to ${profile}`);
      } else {
        localStorage.removeItem('showflix_active_profile');
        showToast('👥 Viewing all profiles');
      }
    } catch {}
  };

  const handleUpdateViewerColors = (colors: Record<string, string>) => {
    setViewerColors(colors);
    try {
      localStorage.setItem('showflix_viewer_colors', JSON.stringify(colors));
    } catch {}
  };

  const handleUpdateSyncFrequency = (freq: number) => {
    setSyncFrequency(freq);
    try {
      localStorage.setItem('showflix_sync_frequency', String(freq));
    } catch {}
    const activeUid = auth.currentUser?.uid || (user && user.uid !== 'user_default' ? user.uid : undefined);
    if (activeUid) {
      saveUserSheetConfig(activeUid, { syncFrequency: freq }).catch(console.warn);
    }
    showToast(`⏱️ Background sync frequency set to ${freq >= 60 ? `${freq / 60} min` : `${freq}s`}`);
  };

  const handleUpdateCustomViewers = async (updatedViewers: string[], updatedColors?: Record<string, string>) => {
    setCustomViewers(updatedViewers);
    try {
      localStorage.setItem('showflix_custom_viewers', JSON.stringify(updatedViewers));
    } catch {}

    const colorsToSave = updatedColors || viewerColors;
    if (updatedColors) {
      setViewerColors(updatedColors);
      try {
        localStorage.setItem('showflix_viewer_colors', JSON.stringify(updatedColors));
      } catch {}
    }

    // Seamless auto-sync to Google Sheet Lists tab Column D (Profile Name) and Column E (Color Tag)
    if (spreadsheetId) {
      try {
        let token = await getAccessToken();
        if (!token) {
          const authRes = await handleSignIn();
          token = authRes?.accessToken || null;
        }
        if (token) {
          const meta = await fetchSpreadsheetDetails(spreadsheetId, token);
          if (meta) {
            const listsTabName = meta.sheetNames.find((t) => t.toLowerCase().includes('lists')) || 'Lists';
            const success = await updateCustomViewers(spreadsheetId, listsTabName, updatedViewers, token, colorsToSave);
            if (success) {
              showToast('👤 Google Sheets profiles & color tags updated!');
            } else {
              showToast('⚠️ Failed to sync profiles to Lists sheet');
            }
          }
        }
      } catch (err: any) {
        console.warn('Failed to sync custom viewers to sheet:', err);
        showToast(`⚠️ Profile sync error: ${err.message || String(err)}`);
      }
    }
  };

  const clearAllUserData = useCallback(() => {
    setUser(null);
    setShows([]);
    setSelectedShow(null);
    setShowAddModal(false);
    setShowSyncModal(false);
    setCustomViewers([]);
    setViewerColors({});
    setActiveProfile('');
    try {
      localStorage.removeItem('showflix_viewer_colors');
      localStorage.removeItem('showflix_active_profile');
    } catch {}
    setSpreadsheetId('');
    setSheetName('MASTER TRACKER');
    setWishlistSheetName('📋  WISHLIST');
    setAvailableTabs([]);
    setSheetTabId(undefined);
    setSheetTitle(undefined);
    setSheetHeaders([]);
    setSearchQuery('');
    setActiveFilter('all');
    setSelectedPlatform('all');
    setSelectedYear('all');
    setWelcomeSheetUrl('');
    setWelcomeError('');

    const keysToClear = [
      'showflix_preview_mode',
      'showflix_spreadsheet_id',
      'showflix_sheet_name',
      'showflix_wishlist_sheet_name',
      'showflix_showcase_sheet_name',
      'showflix_available_sheet_tabs',
      'showflix_sheet_tab_id',
      'showflix_sheet_title',
      'showflix_sheet_headers',
      'showflix_app_data_cache',
      'showflix_cached_shows',
      'showflix_offline_queue',
      'showflix_auto_sync',
      'showflix_custom_viewers',
      'showflix_sync_frequency',
      'showflix_accessibility_settings',
      'bingebox_preview_mode',
      'bingebox_spreadsheet_id',
      'bingebox_sheet_name',
      'bingebox_wishlist_sheet_name',
      'bingebox_showcase_sheet_name',
      'bingebox_available_sheet_tabs',
      'bingebox_sheet_tab_id',
      'bingebox_sheet_title',
      'bingebox_sheet_headers',
      'bingebox_app_data_cache',
      'bingebox_auto_sync',
      'bingebox_custom_viewers',
      'google_access_token',
      'google_access_token_timestamp',
    ];
    keysToClear.forEach(key => {
      try {
        localStorage.removeItem(key);
      } catch {}
    });
  }, []);

  const handleToggleAutoSync = (enabled: boolean) => {
    setAutoSyncEnabled(enabled);
    try {
      localStorage.setItem('showflix_auto_sync', String(enabled));
    } catch {}
    showToast(enabled ? '⚡ Auto-Sync Active: continuous real-time sync' : '⏸ Auto-Sync Paused');
  };

  const [syncOnlyOnWifi, setSyncOnlyOnWifi] = useState<boolean>(() => {
    try {
      return localStorage.getItem('showflix_sync_only_wifi') === 'true';
    } catch {
      return false;
    }
  });

  const handleToggleSyncOnlyOnWifi = (val: boolean) => {
    setSyncOnlyOnWifi(val);
    try {
      localStorage.setItem('showflix_sync_only_wifi', String(val));
    } catch {}
    showToast(val ? '📶 Sync only on Wi-Fi Enabled' : '🌐 Cellular Sync Allowed');
  };

  // Featured billboard show index
  const [featuredIndex, setFeaturedIndex] = useState(0);

  // Confirmation modal state (mandated by Workspace integration skill for data mutations)
  const [confirmState, setConfirmState] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    isDestructive?: boolean;
    onConfirm: () => void;
  }>({
    isOpen: false,
    title: '',
    message: '',
    onConfirm: () => {},
  });

  // Notification toast helper with strict anti-duplicate & single-toast enforcement
  const lastToastRef = useRef<{ text: string; time: number } | null>(null);
  const showToast = useCallback((msg: string) => {
    if (!msg) return;
    const now = Date.now();
    // 1. Anti-duplicate check: ignore exact same message if triggered within 2000ms (except checking and up to date)
    if (
      lastToastRef.current &&
      lastToastRef.current.text === msg &&
      now - lastToastRef.current.time < 2000 &&
      msg !== 'Checking...' &&
      msg !== 'Up to date'
    ) {
      return;
    }
    lastToastRef.current = { text: msg, time: now };

    // 2. Only ONE toast on screen at a time: dismiss active toasts first
    toast.dismiss();

    // 3. Render new toast cleanly with single ID
    toast(msg, { id: 'app-global-toast', duration: 3500 });

    // When "Session expired" toast shows → auto-open Settings Modal instantly and jump to Google Sheets section (mobile & desktop)
    if (msg.toLowerCase().includes('session expired') || msg.toLowerCase().includes('session-expired')) {
      handleOpenSettingsModal('sync');
    }
  }, [handleOpenSettingsModal]);

  // Helper: auto-sync updated show to Google Sheet (reliable non-blocking live update with offline queue)
  const syncShowToSheet = useCallback(async (updatedShow: ShowItem, isExplicitSave = false) => {
    lastUserActionTimestampRef.current = Date.now();
    if (!navigator.onLine) {
      queueOfflineAction('UPDATE_SHOW', updatedShow);
      showToast(`📴 Offline: "${updatedShow.title}" updated locally — will sync when online`);
      return;
    }

    if (!spreadsheetId) {
      setShowSyncModal(true);
      showToast('⚠️ Connect your Google Sheet to enable live sync');
      return;
    }

    const targetTab = updatedShow.sheetTabName || (updatedShow.isWishlist ? wishlistSheetName : sheetName);
    let rowNum = updatedShow.rowNumber;
    let currentHeaders = updatedShow.isWishlist ? DEFAULT_WISHLIST_HEADERS : sheetHeaders;

    try {
      let token = await getAccessToken();
      if (!token && auth.currentUser) {
        token = await getAccessToken();
      }

      if (!token) {
        setCachedAccessToken(null);
        showToast('⚠️ Google Sheets session expired. Please reconnect.');
        handleOpenSettingsModal('sync');
        return;
      }

      const liveHeaders = await getSheetTabHeaders(spreadsheetId, targetTab, token);
      if (liveHeaders && liveHeaders.length > 0) {
        currentHeaders = liveHeaders;
      }

      if (!updatedShow.isWishlist && updatedShow.posterUrl && !currentHeaders.some((h, i) => h.toLowerCase().includes('poster') || h.toLowerCase().includes('image') || i === 15)) {
        try {
          const colRes = await ensurePosterColumnInSheet(spreadsheetId, targetTab, currentHeaders, token);
          if (colRes.wasAdded) {
            currentHeaders = colRes.headers;
            setSheetHeaders(currentHeaders);
            try {
              localStorage.setItem('bingebox_sheet_headers', JSON.stringify(currentHeaders));
            } catch {}
          }
        } catch (e) {
          console.warn('Could not auto-add poster column:', e);
        }
      }

      if (updatedShow.isWishlist) {
        try {
          const tabRes = await ensureSheetTabExists(spreadsheetId, targetTab, DEFAULT_WISHLIST_HEADERS, token);
          if (tabRes.actualTitle && tabRes.actualTitle !== targetTab) {
            updatedShow.sheetTabName = tabRes.actualTitle;
          }
        } catch (tabErr) {
          console.warn('Ensure wishlist tab in syncShowToSheet:', tabErr);
        }
      }

      if (!rowNum) {
        rowNum = (await findRowNumberByTitle(spreadsheetId, targetTab, updatedShow.title, token)) ?? undefined;
      }

      if (!isExplicitSave) {
        const existingShow = shows.find(
          (s) =>
            s.id === updatedShow.id ||
            (s.title && updatedShow.title && s.title.toLowerCase().trim() === updatedShow.title.toLowerCase().trim())
        );

        let verifiedReleaseDate = updatedShow.releaseDate?.trim();
        let verifiedReleaseNote = updatedShow.releaseNote?.trim();

        if (!verifiedReleaseDate && existingShow?.releaseDate?.trim()) {
          verifiedReleaseDate = existingShow.releaseDate.trim();
        }
        if (!verifiedReleaseNote && existingShow?.releaseNote?.trim()) {
          verifiedReleaseNote = existingShow.releaseNote.trim();
        }

        updatedShow.releaseDate = verifiedReleaseDate || undefined;
        updatedShow.releaseNote = verifiedReleaseNote || undefined;
      }

      if (!rowNum) {
        const appendRes = await appendSheetRow(spreadsheetId, targetTab, updatedShow, currentHeaders, token);
        rowNum = appendRes.rowNumber;
        if (rowNum) {
          updatedShow.rowNumber = rowNum;
          setShows((prev) =>
            prev.map((s) =>
              s.id === updatedShow.id
                ? { ...updatedShow, rowNumber: rowNum, sheetTabName: targetTab }
                : s
            )
          );
        }
        showToast(`✅ Synced "${updatedShow.title}" to "${targetTab}"!`);
        return;
      }

      await updateSheetRow(
        spreadsheetId,
        targetTab,
        rowNum,
        updatedShow,
        currentHeaders,
        token
      );

      setShows((prev) =>
        prev.map((s) =>
          s.id === updatedShow.id
            ? {
                ...s,
                ...updatedShow,
                rowNumber: rowNum || s.rowNumber,
                sheetTabName: targetTab,
                addedRank: s.addedRank,
                sortOrderNum: s.sortOrderNum,
                sessionAddedAt: s.sessionAddedAt,
                createdTimestamp: s.createdTimestamp,
                addedTime: s.addedTime,
                dateAdded: s.dateAdded || updatedShow.dateAdded,
              }
            : s
        )
      );

      showToast(`✅ Google Sheet Updated: "${updatedShow.title}" (${targetTab})`);
    } catch (err: any) {
      console.error('Failed to sync show to Google Sheets:', err);
      const msg = err?.message || String(err);
      if (
        msg.includes('invalid authentication credentials') ||
        msg.includes('401') ||
        msg.includes('403') ||
        msg.includes('invalid_grant') ||
        msg.includes('Expected OAuth 2 access token')
      ) {
        setCachedAccessToken(null);
        showToast('⚠️ Google Sheets session expired. Please reconnect.');
        handleOpenSettingsModal('sync');
      } else {
        showToast(`⚠️ Sheet sync: ${msg}`);
      }
    }
  }, [spreadsheetId, wishlistSheetName, sheetName, sheetHeaders, shows, handleOpenSettingsModal, showToast]);

  // Process offline actions queue when connection is available
  const handleSyncOfflineQueue = useCallback(async (queue: any[]) => {
    if (!queue || queue.length === 0) return;
    const currentSheetId =
      spreadsheetId ||
      localStorage.getItem('bingebox_spreadsheet_id') ||
      localStorage.getItem('showflix_spreadsheet_id');
    if (!currentSheetId) return;

    let token = await getAccessToken();
    if (!token && auth.currentUser) {
      token = await getAccessToken();
    }
    if (!token) return;

    for (const action of queue) {
      try {
        if (!action.payload) continue;
        if (action.type === 'DELETE_SHOW') {
          const { title, rowNumber, sheetTabName } = action.payload;
          const targetTab = sheetTabName || sheetName || 'MASTER TRACKER';
          let targetRow = rowNumber;
          if (!targetRow) {
            targetRow = (await findRowNumberByTitle(currentSheetId, targetTab, title, token)) ?? undefined;
          }
          if (targetRow) {
            const meta = await fetchSpreadsheetDetails(currentSheetId, token);
            const tabMeta = meta?.sheets?.find((s: any) => s.title === targetTab);
            const tabId = tabMeta ? tabMeta.id : 0;
            await deleteSheetRow(currentSheetId, targetTab, targetRow, tabId, token);
          }
        } else if (action.type === 'ADD_SHOW') {
          const addedShow = action.payload;
          const targetTab = addedShow.sheetTabName || (addedShow.isWishlist ? wishlistSheetName : sheetName);
          const liveHeaders = await getSheetTabHeaders(currentSheetId, targetTab, token);
          await appendSheetRow(currentSheetId, targetTab, addedShow, liveHeaders || sheetHeaders, token);
        } else if (action.type === 'UPDATE_SHOW') {
          await syncShowToSheet(action.payload, true);
        }
        // Add 500ms delay between sequential batch writes
        await new Promise((resolve) => setTimeout(resolve, 500));
      } catch (e) {
        console.error('Failed to sync offline action:', action, e);
      }
    }
    clearOfflineQueue();
    showToast('✨ Offline changes synced with Google Sheet!');
  }, [spreadsheetId, sheetName, wishlistSheetName, sheetHeaders, syncShowToSheet, showToast]);

  // Fresh, Simple & Reliable Google Sheets Sync: Automatic Real-Time Sync & Responsive Triggers
  const isSyncInProgressRef = useRef(false);
  const lastSyncTimestampRef = useRef<number>(0);
  const syncGoogleSheet = useCallback(
    async (trigger: 'first_open' | 'return' | 'force' | 'auto_poll') => {
      // Prevent overlapping concurrent sync executions
      if (isSyncInProgressRef.current) return;

      // Throttle return triggers if synced within 1 second
      if (trigger === 'return' && Date.now() - lastSyncTimestampRef.current < 1000) {
        return;
      }

      // Offline check: Show honest feedback for user-initiated triggers
      if (!navigator.onLine || !isOnline) {
        if (trigger === 'force' || trigger === 'first_open') {
          showToast("🔌 Offline — will sync when you're back online");
        }
        return;
      }

      const currentSheetId =
        spreadsheetId ||
        localStorage.getItem('bingebox_spreadsheet_id') ||
        localStorage.getItem('showflix_spreadsheet_id');
      const currentSheetName =
        sheetName || localStorage.getItem('bingebox_sheet_name') || 'MASTER TRACKER';
      const currentWishlistName =
        wishlistSheetName || localStorage.getItem('bingebox_wishlist_sheet_name') || 'Wishlist';
      const currentShowcaseName =
        showcaseSheetName || localStorage.getItem('bingebox_showcase_sheet_name') || 'SHOWCASE';

      if (!currentSheetId) return;

      isSyncInProgressRef.current = true;
      if (trigger === 'force') {
        setIsSyncing(true);
        showToast('⏱️ Syncing...');
      }

      try {
        let token = await getAccessToken();
        if (!token && auth.currentUser) {
          token = await getAccessToken();
        }

        if (!token) {
          if (trigger === 'force' || trigger === 'first_open') {
            setCachedAccessToken(null);
            showToast('⚠️ Google Sheets session expired. Please reconnect.');
            handleOpenSettingsModal('sync');
          }
          return;
        }

        // Replay any pending offline mutations first so Sheet receives them
        const pendingQueue = getOfflineQueue();
        if (pendingQueue.length > 0) {
          try {
            await handleSyncOfflineQueue(pendingQueue);
          } catch (qErr) {
            console.warn('Syncing offline queue error:', qErr);
          }
        }

        const tabConfigs = [
          { name: currentSheetName, isWishlist: false },
          { name: currentWishlistName, isWishlist: true },
          { name: currentShowcaseName, isWishlist: false },
        ];

        // Determine lists tab name from cached tabs or default to 'Lists'
        let listsTab = 'Lists';
        try {
          const storedTabs = localStorage.getItem('bingebox_available_sheet_tabs');
          const tabs: string[] = storedTabs ? JSON.parse(storedTabs) : availableTabs;
          const found = tabs.find((t) => t.toLowerCase().includes('lists'));
          if (found) listsTab = found;
        } catch {}

        // LOAD ALL SHEET DATA IN ONE SINGLE REQUEST (Master + Wishlist + Showcase + Lists)
        const batchResult = await fetchAllSheetDataBatch(currentSheetId, tabConfigs, token, listsTab);

        // Compare dataSignature with cached signature before updating state
        const cachedData = getAppDataCache();
        const cachedSignature = cachedData?.dataSignature;
        const newSignature = batchResult.dataSignature;

        if (cachedSignature && newSignature && cachedSignature === newSignature && shows.length > 0) {
          lastSyncTimestampRef.current = Date.now();
          setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }));
          isSyncInProgressRef.current = false;
          setIsSyncing(false);
          if (trigger === 'force' || trigger === 'first_open') {
            showToast('✅ Up to date');
          }
          return;
        }
        const results = batchResult.sheetResults || {};
        const masterParsed = results[currentSheetName] || results[Object.keys(results).find(k => !k.toLowerCase().includes('wish') && !k.toLowerCase().includes('showcase')) || ''] || { shows: [], headers: [], headerRowIndex: 0 };
        const wishlistParsed = results[currentWishlistName] || results[Object.keys(results).find(k => k.toLowerCase().includes('wish')) || ''] || { shows: [], headers: [], headerRowIndex: 0 };
        const showcaseParsed = results[currentShowcaseName] || results[Object.keys(results).find(k => k.toLowerCase().includes('showcase') || k.toLowerCase().includes('featured')) || ''] || { shows: [], headers: [], headerRowIndex: 0 };

        const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
        lastSyncTimestampRef.current = Date.now();

        // Process custom viewers if returned in the single batch
        if (batchResult.viewersResult) {
          if (batchResult.viewersResult.viewers && batchResult.viewersResult.viewers.length > 0) {
            setCustomViewers(batchResult.viewersResult.viewers);
            localStorage.setItem('bingebox_custom_viewers', JSON.stringify(batchResult.viewersResult.viewers));
          }
          if (batchResult.viewersResult.colors && Object.keys(batchResult.viewersResult.colors).length > 0) {
            setViewerColors(batchResult.viewersResult.colors);
            localStorage.setItem('showflix_viewer_colors', JSON.stringify(batchResult.viewersResult.colors));
          }
        }

        // 1. Separate results per category
        const masterShows = masterParsed.shows || [];
        const wishlistShows = wishlistParsed.shows || [];
        const showcaseShows = showcaseParsed.shows || [];

        // Save for live diagnostics
        lastSyncSheetShowsRef.current = {
          master: masterShows,
          wishlist: wishlistShows,
        };

        // 2. Clean and retrieve in-flight optimistic additions/mutations
        const nowMs = Date.now();
        // Clean up expired movedShows entries
        movedShowsRef.current.forEach((val, key) => {
          if (nowMs - val.timestamp > 45000) {
            movedShowsRef.current.delete(key);
          }
        });

        const pendingInFlight: ShowItem[] = [];
        inFlightShowsRef.current.forEach((val, id) => {
          if (nowMs - val.timestamp > 45000) {
            inFlightShowsRef.current.delete(id);
          } else {
            const norm = normalizeTitleForComparison(val.show.title);
            const inMaster = masterShows.some(
              (s) => s.id === val.show.id || (norm && normalizeTitleForComparison(s.title) === norm)
            );
            const inWishlist = wishlistShows.some(
              (s) => s.id === val.show.id || (norm && normalizeTitleForComparison(s.title) === norm)
            );
            if (inMaster || inWishlist) {
              inFlightShowsRef.current.delete(id);
            } else {
              pendingInFlight.push(val.show);
            }
          }
        });

        let isChanged = false;
        setShows((prev) => {
          // Build lookup map of existing displayed shows to preserve established session ranks, timestamps, and order
          const prevMap = new Map(prev.map((s) => [s.id, s]));
          const prevTitleMap = new Map(prev.map((s) => [normalizeTitleForComparison(s.title), s]));

          let sessionMap: Record<string, number> = {};
          try {
            sessionMap = JSON.parse(localStorage.getItem('bingebox_session_added') || '{}');
          } catch {}

          const enrichShow = (s: ShowItem, isWishlist: boolean, tabName?: string) => {
            const norm = normalizeTitleForComparison(s.title);
            const existing = prevMap.get(s.id) || (norm ? prevTitleMap.get(norm) : undefined);
            const savedSessionTime = sessionMap[s.id] || (norm ? sessionMap[norm] : undefined);
            const sessionTime = existing?.sessionAddedAt || s.sessionAddedAt || savedSessionTime;
            const persistentTs = getShowAddedTimestamp(s);
            const createdTs =
              existing?.createdTimestamp ||
              s.createdTimestamp ||
              sessionTime ||
              persistentTs ||
              (s.dateAdded ? parseAnyDate(s.dateAdded)?.getTime() : undefined);
            const sortOrder = existing?.sortOrderNum || s.sortOrderNum;
            const rank = existing?.addedRank || s.addedRank;

            return {
              ...s,
              isWishlist,
              sheetTabName: tabName || s.sheetTabName,
              sessionAddedAt: sessionTime,
              createdTimestamp: createdTs,
              sortOrderNum: sortOrder,
              addedRank: rank,
            };
          };

          // Master tab = EVERY row in Master tab, NO EXCEPTIONS, NO FILTERS
          const finalMaster = masterShows.map((s) => enrichShow(s, false));

          // Wishlist tab = EVERY row in Wishlist tab, NO EXCEPTIONS, NO FILTERS
          const finalWishlist = wishlistShows.map((s) => enrichShow(s, true));

          // Showcase tab = rows in Showcase tab
          const finalShowcase = showcaseShows.map((s) => enrichShow(s, false, currentShowcaseName || 'SHOWCASE'));

          // Direct chronological/row-based representation
          const sortedMaster = rebuildSheetAddedRanks(finalMaster);
          const sortedWishlist = rebuildSheetAddedRanks(finalWishlist);
          const sortedShowcase = rebuildSheetAddedRanks(finalShowcase);
          sortedMaster.sort(compareByAddedRank);
          sortedWishlist.sort(compareByAddedRank);
          sortedShowcase.sort(compareByAddedRank);

          // Deduplicate items that appear in master/wishlist while retaining showcase flags
          const showcaseMap = new Map(sortedShowcase.map((s) => [(s.title || '').toLowerCase().trim(), s]));
          const combinedMaster = sortedMaster.map((s) => {
            const key = (s.title || '').toLowerCase().trim();
            if (showcaseMap.has(key)) {
              return { ...s, isShowcase: true };
            }
            return s;
          });

          // Unique showcase items that are only on the Showcase tab
          const uniqueShowcase = sortedShowcase.filter((s) => {
            const key = (s.title || '').toLowerCase().trim();
            return !sortedMaster.some((m) => (m.title || '').toLowerCase().trim() === key) &&
                   !sortedWishlist.some((w) => (w.title || '').toLowerCase().trim() === key);
          });

          const finalShows = [...combinedMaster, ...sortedWishlist, ...uniqueShowcase];

          // If background sync returned 0 shows while we already have shows displayed, do NOT wipe the screen
          if (finalShows.length === 0 && prev.length > 0) {
            console.warn('[Sync Guard] Background sync returned empty shows list; preserving existing displayed library.');
            return prev;
          }

          isChanged = haveShowsChanged(prev, finalShows);
          if (isChanged || prev.length === 0) {
            setAppDataCache({
              shows: finalShows,
              headers: masterParsed.headers,
              spreadsheetId: currentSheetId,
              sheetName: currentSheetName,
              wishlistSheetName: currentWishlistName,
              showcaseSheetName: currentShowcaseName,
              customViewers: finalShows.length > 0 ? customViewers : undefined,
              dataSignature: batchResult.dataSignature,
            });
            return finalShows;
          }
          if (batchResult.dataSignature) {
            setAppDataCache({ dataSignature: batchResult.dataSignature });
          }
          return prev;
        });

        if (masterParsed.headers && masterParsed.headers.length > 0) {
          setSheetHeaders(masterParsed.headers);
        }

        setLastSyncedAt(nowStr);

        // Feedback messaging according to the triggers:
        if (trigger === 'first_open') {
          if (isChanged || showsRef.current.length === 0) {
            showToast(`✅ Synced — Last updated: ${nowStr}`);
          } else {
            showToast('✅ Up to date');
          }
        } else if (trigger === 'return' || trigger === 'auto_poll') {
          if (isChanged) {
            showToast('🔄 Google Sheet updated');
          }
        } else if (trigger === 'force') {
          if (isChanged) {
            showToast(`✅ Synced — Last updated: ${nowStr}`);
          } else {
            showToast('✅ Up to date');
          }
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (
          msg.includes('invalid authentication credentials') ||
          msg.includes('401') ||
          msg.includes('403') ||
          msg.includes('invalid_grant') ||
          msg.includes('Expected OAuth 2 access token')
        ) {
          if (trigger === 'force' || trigger === 'first_open') {
            setCachedAccessToken(null);
            showToast('⚠️ Google Sheets session expired. Please reconnect.');
            handleOpenSettingsModal('sync');
          }
        } else if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || !isOnline) {
          console.warn('Google Sheets sync network notice:', msg);
          if (trigger === 'force') {
            showToast('📡 Working offline — using cached collection.');
          }
        } else {
          console.error('Google Sheets sync error:', err);
          if (trigger === 'force') {
            showToast(`⚠️ Sync notice: ${msg}`);
          }
        }
      } finally {
        setIsSyncing(false);
        isSyncInProgressRef.current = false;
      }
    },
    [
      spreadsheetId,
      sheetName,
      wishlistSheetName,
      showcaseSheetName,
      availableTabs,
      isOnline,
      customViewers,
      handleOpenSettingsModal,
      showToast,
      handleSyncOfflineQueue,
    ]
  );
  syncGoogleSheetRef.current = syncGoogleSheet;

  // Handle Firebase sign-in redirect results on load
  useEffect(() => {
    handleRedirectResultOnLoad().then((res) => {
      if (res?.user) {
        setUser(res.user);
        showToast(`Signed in as ${res.user.displayName || res.user.email}`);
      }

      // Auto-restore settings modal on returning from redirect
      try {
        const redirectTab = sessionStorage.getItem('showflix_auth_redirect_active');
        if (redirectTab) {
          console.log('[Auth Restore] Restoring settings modal tab after redirect:', redirectTab);
          setShowSyncModal(true);
          sessionStorage.removeItem('showflix_auth_redirect_active');
        }
      } catch (e) {
        console.warn('[Auth Restore] Failed checking session storage:', e);
      }
    }).catch((err) => {
      console.warn('Redirect result check on load failed:', err);
    });
  }, []);

  // Initialize Firebase Auth listener and auto-sync on load
  useEffect(() => {
    const unsubscribe = initAuth(
      async (currentUser, token) => {
        setUser(currentUser || DEFAULT_PROFILE_USER);

        let activeSheetId = localStorage.getItem('bingebox_spreadsheet_id') || '';
        let activeSheetName = localStorage.getItem('bingebox_sheet_name') || 'MASTER TRACKER';
        let activeWishlistName = localStorage.getItem('bingebox_wishlist_sheet_name') || '📋  WISHLIST';
        let activeShowcaseName = localStorage.getItem('bingebox_showcase_sheet_name') || 'SHOWCASE';

        // If user is actively connecting a specific new sheet, do not overwrite it with old Firestore settings
        if (connectingSheetIdRef.current) {
          console.log('[Auth] Active sheet connection in progress, skipping Firestore overwrite:', connectingSheetIdRef.current);
          return;
        }

        // Pre-flight Check during Auth flow: Verify if user's cloud config matches current session
        if (currentUser?.uid) {
          try {
            const cloudConfig = await loadUserSheetConfig(currentUser.uid);
            if (cloudConfig?.spreadsheetId) {
              const currentLocalId = localStorage.getItem('bingebox_spreadsheet_id') || '';
              
              if (!currentLocalId || (!connectingSheetIdRef.current && cloudConfig.spreadsheetId !== currentLocalId)) {
                activeSheetId = cloudConfig.spreadsheetId;
                setSpreadsheetId(cloudConfig.spreadsheetId);
                localStorage.setItem('bingebox_spreadsheet_id', cloudConfig.spreadsheetId);

                // Clear old state immediately or load cached data for this specific cloud sheet
                const cachedForCloud = getAppDataCache();
                if (cachedForCloud?.spreadsheetId === cloudConfig.spreadsheetId && cachedForCloud.shows && cachedForCloud.shows.length > 0) {
                  setShows(cachedForCloud.shows);
                  if (cachedForCloud.headers) setSheetHeaders(cachedForCloud.headers);
                } else if (currentLocalId && cloudConfig.spreadsheetId !== currentLocalId) {
                  setShows([]);
                  setSheetHeaders([]);
                }

                if (cloudConfig.sheetName) {
                  activeSheetName = cloudConfig.sheetName;
                  setSheetName(cloudConfig.sheetName);
                  localStorage.setItem('bingebox_sheet_name', cloudConfig.sheetName);
                }
                if (cloudConfig.wishlistSheetName) {
                  activeWishlistName = cloudConfig.wishlistSheetName;
                  setWishlistSheetName(cloudConfig.wishlistSheetName);
                  localStorage.setItem('bingebox_wishlist_sheet_name', cloudConfig.wishlistSheetName);
                }
                if (cloudConfig.showcaseSheetName) {
                  activeShowcaseName = cloudConfig.showcaseSheetName;
                  setShowcaseSheetName(cloudConfig.showcaseSheetName);
                  localStorage.setItem('bingebox_showcase_sheet_name', cloudConfig.showcaseSheetName);
                }
                if (cloudConfig.sheetTitle) {
                  setSheetTitle(cloudConfig.sheetTitle);
                  localStorage.setItem('bingebox_sheet_title', cloudConfig.sheetTitle);
                }
                if (cloudConfig.sheetTabId !== undefined) {
                  setSheetTabId(cloudConfig.sheetTabId);
                  localStorage.setItem('bingebox_sheet_tab_id', String(cloudConfig.sheetTabId));
                }
                if (cloudConfig.autoSyncEnabled !== undefined) {
                  setAutoSyncEnabled(cloudConfig.autoSyncEnabled);
                  localStorage.setItem('bingebox_auto_sync', String(cloudConfig.autoSyncEnabled));
                }
                if (cloudConfig.syncFrequency !== undefined) {
                  setSyncFrequency(cloudConfig.syncFrequency);
                  localStorage.setItem('bingebox_sync_frequency', String(cloudConfig.syncFrequency));
                }
              }
            }
          } catch (e) {
            console.warn('[Pre-flight Check] Notice while checking cloud sheet configuration:', e);
          }
        }
      },
      () => {
        setUser(DEFAULT_PROFILE_USER);
      }
    );
    return () => unsubscribe();
  }, []);

  // TRIGGER 1: PAGE FIRST OPENS (Runs once on mount)
  const pageFirstOpenRef = useRef(false);
  useEffect(() => {
    if (pageFirstOpenRef.current) return;
    pageFirstOpenRef.current = true;

    if (!navigator.onLine) {
      showToast("🔌 Offline — will sync when you're back online");
      return;
    }

    const activeSheetId =
      spreadsheetId ||
      localStorage.getItem('bingebox_spreadsheet_id') ||
      localStorage.getItem('showflix_spreadsheet_id');

    if (activeSheetId) {
      syncGoogleSheet('first_open');
    }
  }, [spreadsheetId, syncGoogleSheet, showToast]);

  // Listen for Google Sheets 403 API permission notices (Auto-opens Settings on Sheets section)
  useEffect(() => {
    const handleGoogleSheets403 = () => {
      showToast('⚠️ Google Sheets session expired. Please reconnect.');
      handleOpenSettingsModal('sync');
    };

    window.addEventListener('google-sheets-403', handleGoogleSheets403);
    return () => {
      window.removeEventListener('google-sheets-403', handleGoogleSheets403);
    };
  }, [handleOpenSettingsModal, showToast]);

  // TRIGGER 2: YOU RETURN TO TAB / FOCUS PAGE (Clean fresh sync, direct live check)
  const lastTabFocusTimeRef = useRef(0);
  useEffect(() => {
    const handleReturnToTab = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      // Debounce duplicate events within 500ms
      if (now - lastTabFocusTimeRef.current < 500) return;
      lastTabFocusTimeRef.current = now;

      const activeSheetId =
        spreadsheetId ||
        localStorage.getItem('bingebox_spreadsheet_id') ||
        localStorage.getItem('showflix_spreadsheet_id');

      if (activeSheetId) {
        syncGoogleSheet('return');
      }
    };

    window.addEventListener('focus', handleReturnToTab);
    document.addEventListener('visibilitychange', handleReturnToTab);
    window.addEventListener('pageshow', handleReturnToTab);

    return () => {
      window.removeEventListener('focus', handleReturnToTab);
      document.removeEventListener('visibilitychange', handleReturnToTab);
      window.removeEventListener('pageshow', handleReturnToTab);
    };
  }, [spreadsheetId, syncGoogleSheet]);

  // Real-time automatic background polling: Detects any direct Google Sheet changes (edit, delete, add, date, column)
  useEffect(() => {
    const activeSheetId =
      spreadsheetId ||
      localStorage.getItem('bingebox_spreadsheet_id') ||
      localStorage.getItem('showflix_spreadsheet_id');

    if (!activeSheetId) return;

    // Fast, lightweight polling every 6 seconds while active and not in an active write operation
    const pollIntervalMs = 6000;
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden' && navigator.onLine) {
        // Prevent race conditions: do not background poll while user recently saved or added shows
        if (Date.now() - lastUserActionTimestampRef.current < 7000) {
          return;
        }
        if (syncGoogleSheetRef.current) {
          syncGoogleSheetRef.current('auto_poll');
        }
      }
    }, pollIntervalMs);

    return () => clearInterval(interval);
  }, [spreadsheetId]);



  const handleSignIn = async (): Promise<{ user: User; accessToken: string } | null> => {
    try {
      const res = await googleSignIn();
      if (res?.user) {
        setUser(res.user);
        showToast(`Signed in as ${res.user.displayName || res.user.email}`);
        return res;
      }
    } catch (err: any) {
      console.error('Sign in error:', err);
      showToast(`Sign in error: ${err.message || 'Please try again'}`);
    }
    return null;
  };

  const handleSignOut = async () => {
    try {
      await logout();
    } catch (err) {
      console.warn('Logout error:', err);
    }
    clearAllUserData();
    setUser(DEFAULT_PROFILE_USER);
    showToast('Signed out');
  };

  // Google Sheets Connect & Sync
  const handleConnectSheets = async (targetId: string, targetSheetName: string, targetWishlistSheet: string = 'Wishlist') => {
    const cleanId = extractSpreadsheetId(targetId) || targetId.trim();
    if (!cleanId) {
      showToast('⚠️ Please provide a valid Google Sheet URL or ID');
      return;
    }

    connectingSheetIdRef.current = cleanId;
    setIsSyncing(true);

    // Instant Fast-Path: If switching or connecting sheet, check if exact cache exists for cleanId
    const cachedData = getAppDataCache();
    if (cachedData?.spreadsheetId === cleanId && cachedData.shows && cachedData.shows.length > 0) {
      setShows(cachedData.shows);
      if (cachedData.headers) setSheetHeaders(cachedData.headers);
    } else {
      // Clear old state immediately so stale shows never show for a different or new sheet
      setShows([]);
      setSheetHeaders([]);
      setAvailableTabs([]);
    }

    setSpreadsheetId(cleanId);
    try {
      localStorage.setItem('bingebox_spreadsheet_id', cleanId);
      localStorage.setItem('showflix_spreadsheet_id', cleanId);
    } catch {}

    let token = await getAccessToken();
    if (!token) {
      const authRes = await handleSignIn();
      token = authRes?.accessToken || null;
      if (!token) {
        setIsSyncing(false);
        connectingSheetIdRef.current = null;
        showToast('⚠️ Google sign-in is required to link your Google Sheet');
        return;
      }
    }

    try {
      // 1. Fetch metadata and rows in parallel
      // We guess common tab names for the ultra-fast first fetch
      const guessedTabs = [
        { name: targetSheetName || 'MASTER TRACKER', isWishlist: false },
        { name: targetWishlistSheet || 'Wishlist', isWishlist: true },
        { name: 'SHOWCASE', isWishlist: false }
      ];

      const [metaResult, quickSheetResults] = await Promise.allSettled([
        fetchSpreadsheetDetails(cleanId, token),
        fetchMultipleSheetRows(cleanId, guessedTabs, token),
      ]);

      const meta = metaResult.status === 'fulfilled' ? metaResult.value : null;
      const quickResults = quickSheetResults.status === 'fulfilled' ? quickSheetResults.value : {};
      
      let viewerResult: { viewers: string[]; colors: Record<string, string> } = { viewers: [], colors: {} };
      if (meta) {
        const listsTabName = meta.sheetNames.find((t) => t.toLowerCase().includes('lists'));
        if (listsTabName) {
          viewerResult = await fetchCustomViewers(cleanId, listsTabName, token).catch(() => ({ viewers: [], colors: {} }));
        }
      }

      if (meta) {
        setAvailableTabs(meta.sheetNames);
        setSheetTitle(meta.title);
        localStorage.setItem('bingebox_available_sheet_tabs', JSON.stringify(meta.sheetNames));
        localStorage.setItem('bingebox_sheet_title', meta.title);
      }

      // If metadata is back, we can refine our tab names
      let chosenSheet = (targetSheetName || '').trim();
      let chosenWishlist = (targetWishlistSheet || '').trim();
      let chosenShowcase = 'SHOWCASE';

      if (meta) {
        const detectedMaster = findMatchingMasterSheet(meta.sheetNames);
        chosenSheet = detectedMaster || meta.sheetNames[0] || 'Sheet1';
        
        const detectedWishlist = findMatchingWishlistSheet(meta.sheetNames);
        chosenWishlist = detectedWishlist || '📋  WISHLIST';

        const detectedShowcase = findMatchingShowcaseSheet(meta.sheetNames);
        chosenShowcase = detectedShowcase || 'SHOWCASE';
      }

      // Use quick results if they match our refined names, otherwise fetch again (rare fallback)
      let masterParsed = quickResults[chosenSheet] || { shows: [], headers: [], headerRowIndex: 0 };
      let wishlistParsed = quickResults[chosenWishlist] || { shows: [], headers: [], headerRowIndex: 0 };
      let showcaseParsed = quickResults[chosenShowcase] || { shows: [], headers: [], headerRowIndex: 0 };

      // Progressive Live Render: Show Master titles IMMEDIATELY as they arrive
      if (masterParsed.shows && masterParsed.shows.length > 0) {
        setShows(masterParsed.shows);
        if (masterParsed.headers.length > 0) {
          setSheetHeaders(masterParsed.headers);
        }
      }

      // If we missed any due to bad guessing, fetch them specifically
      if (meta && (!quickResults[chosenSheet] || !quickResults[chosenWishlist])) {
        console.log('[Connection Optimization] Guessed tabs missed, fetching refined tabs...');
        const refinedTabs = [];
        if (!quickResults[chosenSheet]) refinedTabs.push({ name: chosenSheet, isWishlist: false });
        if (!quickResults[chosenWishlist]) refinedTabs.push({ name: chosenWishlist, isWishlist: true });
        
        const refinedResults = await fetchMultipleSheetRows(cleanId, refinedTabs, token);
        if (refinedResults[chosenSheet]) {
          masterParsed = refinedResults[chosenSheet];
          if (masterParsed.shows.length > 0) {
            setShows(masterParsed.shows);
            if (masterParsed.headers.length > 0) setSheetHeaders(masterParsed.headers);
          }
        }
        if (refinedResults[chosenWishlist]) wishlistParsed = refinedResults[chosenWishlist];
      }

      // Progressive Live Render: Append Wishlist titles immediately as they arrive
      if (wishlistParsed.shows && wishlistParsed.shows.length > 0) {
        setShows((prev) => deduplicateShowsByTitle([...prev, ...wishlistParsed.shows]));
      }

      // Progressive Live Render: Append Showcase titles immediately as they arrive
      if (showcaseParsed.shows && showcaseParsed.shows.length > 0) {
        setShows((prev) => deduplicateShowsByTitle([...prev, ...showcaseParsed.shows]));
      }

      if (viewerResult.viewers && viewerResult.viewers.length > 0) {
        setCustomViewers(viewerResult.viewers);
        localStorage.setItem('bingebox_custom_viewers', JSON.stringify(viewerResult.viewers));
      }
      if (viewerResult.colors && Object.keys(viewerResult.colors).length > 0) {
        setViewerColors(viewerResult.colors);
        localStorage.setItem('showflix_viewer_colors', JSON.stringify(viewerResult.colors));
      }

      let combinedShows: ShowItem[] = [
        ...(masterParsed.shows || []), 
        ...(wishlistParsed.shows || []),
        ...(showcaseParsed.shows || [])
      ];
      const dedupedCombined = deduplicateShowsByTitle(combinedShows);
      // Deduplicate & preserve sessionAddedAt and createdTimestamp from existing state & localStorage
      let sessionMap: Record<string, number> = {};
      try {
        sessionMap = JSON.parse(localStorage.getItem('bingebox_session_added') || '{}');
      } catch {}

      const existingShowMap = new Map(shows.map((s) => [s.id, s]));
      const finalShows = dedupedCombined.map((newShow) => {
        const existing = existingShowMap.get(newShow.id);
        const normTitle = newShow.title ? newShow.title.trim().toLowerCase() : '';
        const savedSessionTime = sessionMap[newShow.id] || sessionMap[normTitle];
        const sessionTime = existing?.sessionAddedAt || newShow.sessionAddedAt || savedSessionTime;
        const createdTs =
          existing?.createdTimestamp ||
          newShow.createdTimestamp ||
          sessionTime ||
          (newShow.dateAdded ? parseAnyDate(newShow.dateAdded)?.getTime() : undefined);
        return {
          ...newShow,
          sessionAddedAt: sessionTime,
          createdTimestamp: createdTs,
        };
      });

      const matchedSheetObj = meta?.sheets.find(
        (s) => s.title.trim().toLowerCase() === chosenSheet.trim().toLowerCase()
      );

      setSheetName(chosenSheet);
      setWishlistSheetName(chosenWishlist);
      setShowcaseSheetName(chosenShowcase);
      setSheetTabId(matchedSheetObj?.id);
      if (masterParsed.headers.length > 0) {
        setSheetHeaders(masterParsed.headers);
      }

      setShows(finalShows);

      // Persist configuration & app data cache for instant initial render
      setAppDataCache({
        shows: finalShows,
        headers: masterParsed.headers,
        spreadsheetId: cleanId,
        sheetName: chosenSheet,
        wishlistSheetName: chosenWishlist,
        showcaseSheetName: chosenShowcase,
        customViewers: viewerResult.viewers && viewerResult.viewers.length > 0 ? viewerResult.viewers : undefined,
      });

      localStorage.setItem('bingebox_spreadsheet_id', cleanId);
      localStorage.setItem('bingebox_sheet_name', chosenSheet);
      localStorage.setItem('bingebox_wishlist_sheet_name', chosenWishlist);
      localStorage.setItem('bingebox_showcase_sheet_name', chosenShowcase);
      if (meta) localStorage.setItem('bingebox_sheet_title', meta.title);
      if (matchedSheetObj?.id !== undefined) localStorage.setItem('bingebox_sheet_tab_id', String(matchedSheetObj.id));

      const activeUid = auth.currentUser?.uid || (user && user.uid !== 'user_jtyodagreen' ? user.uid : undefined);
      if (activeUid) {
        saveUserSheetConfig(activeUid, {
          spreadsheetId: cleanId,
          sheetName: chosenSheet,
          wishlistSheetName: chosenWishlist,
          sheetTitle: meta?.title || '',
          sheetTabId: matchedSheetObj?.id,
          autoSyncEnabled: autoSyncEnabled,
          syncFrequency: syncFrequency,
          // Add custom field to Firestore for showcase
          ...({ showcaseSheetName: chosenShowcase })
        } as any).catch(console.warn);
      }

      const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      setLastSyncedAt(nowStr);
      showToast(`✨ Instant Sync: ${finalShows.length} titles connected!`);
    } catch (err: any) {
      console.error('Sheets sync error:', err);
      const msg = err?.message || String(err);
      if (msg.includes('invalid authentication credentials') || msg.includes('401') || msg.includes('invalid_grant') || msg.includes('Expected OAuth 2 access token')) {
        setCachedAccessToken(null);
        showToast('⚠️ Google Sheets session expired. Opening Sheets Settings...');
        handleOpenSettingsModal('sync');
      }
      throw err;
    } finally {
      setIsSyncing(false);
      connectingSheetIdRef.current = null;
    }
  };

  const handleDisconnectSheets = () => {
    const activeUid = auth.currentUser?.uid || (user && user.uid !== 'user_jtyodagreen' ? user.uid : undefined);
    if (activeUid) {
      saveUserSheetConfig(activeUid, {
        spreadsheetId: '',
        sheetName: 'MASTER TRACKER',
        sheetTitle: '',
        autoSyncEnabled: false,
      }).catch(console.warn);
    }

    setSpreadsheetId('');
    setSheetTitle(undefined);
    setSheetTabId(undefined);
    setLastSyncedAt(undefined);
    setShows([]);
    setSheetHeaders([]);
    try {
      localStorage.removeItem('bingebox_spreadsheet_id');
      localStorage.removeItem('bingebox_sheet_name');
      localStorage.removeItem('bingebox_wishlist_sheet_name');
      localStorage.removeItem('bingebox_showcase_sheet_name');
      localStorage.removeItem('bingebox_sheet_title');
      localStorage.removeItem('bingebox_sheet_tab_id');
      localStorage.removeItem('bingebox_sheet_headers');
      localStorage.removeItem('bingebox_app_data_cache');
      setAppDataCache({ shows: [], spreadsheetId: '' });
    } catch {}
    showToast('Disconnected Google Sheets');
  };

  // Release date check - preserve all user premiere dates and notes permanently
  const checkAndResetExpiredReleases = useCallback(async (_currentShows: ShowItem[]) => {
    // No-op: Never auto-delete or clear release dates entered by the user
  }, []);

  // Periodic 24-Hour Release Notification Check & Live Rollover Tickers
  const [now, setNow] = useState<number>(Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 10000); // Tick every 10 seconds to update all relative shelves/dates
    return () => clearInterval(timer);
  }, []);

  // Central function to enrich series with live TVMaze schedules
  const enrichSeriesSchedules = useCallback(async (currentShows: ShowItem[]) => {
    if (!currentShows || currentShows.length === 0) return;

    // Series that are Watching, Wishlist, or have release info
    const seriesToFetch = currentShows.filter(
      (s) =>
        s.type === 'Series' &&
        (s.status === '⏳ Watching' ||
          s.isWishlist ||
          Boolean(s.releaseDate || s.releaseNote || s.nextAirDate))
    );

    if (seriesToFetch.length === 0) return;

    const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    let hasUpdates = false;
    const updatedShows = [...showsRef.current];

    for (const show of seriesToFetch) {
      // Find show in our latest state to avoid overwrite of other properties
      const latestIdx = updatedShows.findIndex((s) => s.id === show.id);
      if (latestIdx === -1) continue;
      const latestShow = updatedShows[latestIdx];

      // Refresh if missing future schedule OR if previous schedule has passed more than 24 hours ago
      const isNextEpisodeFuture = Boolean(latestShow.nextAirTimestamp && latestShow.nextAirTimestamp > nowMs);
      const hasValidSchedule = isNextEpisodeFuture;

      if (hasValidSchedule) {
        continue;
      }

      try {
        const info = await fetchLiveTvMazeInfo(latestShow.title);
        if (info) {
          const nextEp = info.nextEpisode;
          const prevEp = info.outNowEpisode || info.previousEpisode;
          const nextTs = getTvMazeEpisodeTimestamp(nextEp);
          const prevTs = getTvMazeEpisodeTimestamp(prevEp);

          // Re-verify index in case state shifted during network call
          const currentIdx = updatedShows.findIndex((s) => s.id === show.id);
          if (currentIdx !== -1) {
            const cur = updatedShows[currentIdx];
            if (
              cur.nextAirDate !== nextEp?.airdate ||
              cur.nextAirTime !== nextEp?.airtime ||
              cur.nextAirTimestamp !== nextTs ||
              cur.nextEpisodeTitle !== nextEp?.name ||
              cur.nextSeasonNum !== nextEp?.season ||
              cur.nextEpisodeNum !== nextEp?.number ||
              cur.lastAirDate !== prevEp?.airdate ||
              cur.lastAirTime !== prevEp?.airtime ||
              cur.lastAirTimestamp !== prevTs ||
              cur.lastEpisodeTitle !== prevEp?.name ||
              cur.lastSeasonNum !== prevEp?.season ||
              cur.lastEpisodeNum !== prevEp?.number
            ) {
              updatedShows[currentIdx] = {
                ...cur,
                nextAirDate: nextEp?.airdate || cur.nextAirDate,
                nextAirTime: nextEp?.airtime || cur.nextAirTime,
                nextAirTimestamp: nextTs || cur.nextAirTimestamp,
                nextEpisodeTitle: nextEp?.name || cur.nextEpisodeTitle,
                nextSeasonNum: nextEp?.season || cur.nextSeasonNum,
                nextEpisodeNum: nextEp?.number || cur.nextEpisodeNum,
                lastAirDate: prevEp?.airdate || cur.lastAirDate,
                lastAirTime: prevEp?.airtime || cur.lastAirTime,
                lastAirTimestamp: prevTs || cur.lastAirTimestamp,
                lastEpisodeTitle: prevEp?.name || cur.lastEpisodeTitle,
                lastSeasonNum: prevEp?.season || cur.lastSeasonNum,
                lastEpisodeNum: prevEp?.number || cur.lastEpisodeNum,
              };
              hasUpdates = true;
            }
          }
        }
        // Avoid hammering TVMaze (200ms stagger)
        await new Promise((resolve) => setTimeout(resolve, 200));
      } catch (e) {
        console.warn('Central schedule fetch failed for:', latestShow.title, e);
      }
    }

    if (hasUpdates) {
      setShows(updatedShows);
    }
  }, []);

  // Background TVMaze schedule lookup on startup or shows count change
  useEffect(() => {
    const timer = setTimeout(() => {
      enrichSeriesSchedules(showsRef.current);
    }, 1500);
    return () => clearTimeout(timer);
  }, [shows.length, enrichSeriesSchedules]);

  // Periodic 24-Hour Release Notification & Rollover check (every 5 mins)
  useEffect(() => {
    if (!shows || shows.length === 0) return;

    checkAndTrigger24hNotifications(shows);

    const interval = setInterval(() => {
      const current = showsRef.current;
      if (current && current.length > 0) {
        checkAndTrigger24hNotifications(current);
        enrichSeriesSchedules(current);
      }
    }, 5 * 60 * 1000);

    return () => clearInterval(interval);
  }, [shows.length, enrichSeriesSchedules]);

  // Quick increment episode with season advancement & auto-click Google Sheets sync
  const handleIncrementEpisode = useCallback(async (show: ShowItem) => {
    const currentEpNum = parseInt(show.episodes.replace(/[^0-9]/g, '')) || 1;
    const maxEpNum = parseInt(show.maxEp.replace(/[^0-9]/g, '')) || 8;
    const currentSsnNum = parseInt(show.seasons.replace(/[^0-9]/g, '')) || 1;

    let nextEpNum = currentEpNum + 1;
    let nextSsnNum = currentSsnNum;
    let nextStatus: WatchStatus = '⏳ Watching';

    // If already at or past max episode, advance to next season at Episode 1
    if (currentEpNum >= maxEpNum) {
      nextSsnNum = currentSsnNum + 1;
      nextEpNum = 1;
      nextStatus = '⏳ Watching';
    } else if (nextEpNum === maxEpNum) {
      nextStatus = '✅ Watched';
    } else {
      nextStatus = '⏳ Watching';
    }

    const nextEpStr = `E${nextEpNum}`;
    const nextSsnStr = `S${nextSsnNum}`;

    const updatedShow: ShowItem = {
      ...show,
      seasons: nextSsnStr,
      episodes: nextEpStr,
      status: nextStatus,
      nextEp: nextEpNum < maxEpNum,
    };

    // Immediate optimistic local update
    setShows((prev) => {
      const next = prev.map((s) => (s.id === show.id ? { ...s, ...updatedShow } : s));
      setAppDataCache({ shows: next });
      return next;
    });
    setSelectedShow((prev) => (prev?.id === show.id ? { ...prev, ...updatedShow } : prev));

    showToast(`Advanced "${show.title}" to ${nextSsnStr} ${nextEpStr}`);

    // Seamless auto-sync to Google Sheet without blocking popup modal ("auto click")
    if (spreadsheetId) {
      syncShowToSheet(updatedShow);
    } else {
      setShowSyncModal(true);
      showToast('⚠️ Connect your Google Sheet to auto-sync episode progress!');
    }
  }, [spreadsheetId, syncShowToSheet, showToast]);

  // Quick increment season
  const handleIncrementSeason = useCallback(async (show: ShowItem) => {
    const currentSsnNum = parseInt(show.seasons.replace(/[^0-9]/g, '')) || 1;
    const nextSsnNum = currentSsnNum + 1;
    const nextSsnStr = `S${nextSsnNum}`;
    const nextEpStr = 'E1';

    const updatedShow: ShowItem = {
      ...show,
      seasons: nextSsnStr,
      episodes: nextEpStr,
      status: '⏳ Watching',
      nextEp: true,
    };

    setShows((prev) => {
      const next = prev.map((s) => (s.id === show.id ? { ...s, ...updatedShow } : s));
      setAppDataCache({ shows: next });
      return next;
    });
    setSelectedShow((prev) => (prev?.id === show.id ? { ...prev, ...updatedShow } : prev));

    showToast(`Advanced "${show.title}" to ${nextSsnStr} ${nextEpStr}`);

    if (spreadsheetId) {
      syncShowToSheet(updatedShow);
    } else {
      setShowSyncModal(true);
      showToast('⚠️ Connect your Google Sheet to auto-sync season progress!');
    }
  }, [spreadsheetId, syncShowToSheet, showToast]);

  // Toggle watch status with auto-sync
  const handleToggleStatus = useCallback(async (show: ShowItem) => {
    const nextStatus: WatchStatus = show.status === '✅ Watched' ? '⏳ Watching' : '✅ Watched';
    const updatedShow: ShowItem = { ...show, status: nextStatus };

    setShows((prev) => {
      const next = prev.map((s) => (s.id === show.id ? { ...s, ...updatedShow } : s));
      setAppDataCache({ shows: next });
      return next;
    });
    setSelectedShow((prev) => (prev?.id === show.id ? { ...prev, ...updatedShow } : prev));

    showToast(`Set "${show.title}" to ${nextStatus}`);

    if (spreadsheetId) {
      syncShowToSheet(updatedShow);
    } else {
      setShowSyncModal(true);
      showToast('⚠️ Connect your Google Sheet to auto-sync status!');
    }
  }, [spreadsheetId, syncShowToSheet, showToast]);

  // Quick update rating with auto-sync
  const handleUpdateRating = async (show: ShowItem, ratingNum: number) => {
    const getRatingText = (num: number): string => {
      if (num === 1) return '⭐ = Poor';
      if (num === 2) return '⭐⭐ = Fair';
      if (num === 3) return '⭐⭐⭐ = Good';
      if (num === 4) return '⭐⭐⭐⭐ = Great';
      if (num === 5) return '⭐⭐⭐⭐⭐ = Excellent';
      return 'Unrated';
    };

    const updatedShow: ShowItem = {
      ...show,
      ratingNum,
      rating: getRatingText(ratingNum),
    };

    setShows((prev) => {
      const next = prev.map((s) => (s.id === show.id ? { ...s, ...updatedShow } : s));
      setAppDataCache({ shows: next });
      return next;
    });
    if (selectedShow?.id === show.id) {
      setSelectedShow((prev) => (prev ? { ...prev, ...updatedShow } : null));
    }

    showToast(`Rated "${show.title}" ${ratingNum} Stars`);

    if (spreadsheetId) {
      syncShowToSheet(updatedShow);
    } else {
      setShowSyncModal(true);
      showToast('⚠️ Connect your Google Sheet to auto-sync ratings!');
    }
  };

  // Save changes from Detail modal or Theater Column
  const handleSaveShow = (updatedShow: ShowItem) => {
    const now = Date.now();
    setShows((prev) => {
      const existing = prev.find((s) => s.id === updatedShow.id);
      let nextShow = updatedShow;
      if (existing) {
        if (existing.isWishlist && !updatedShow.isWishlist) {
          const maxRank = prev.reduce((m, s) => {
            const r = typeof s.addedRank === 'number' ? s.addedRank : (s.sortOrderNum || 0);
            return r > m ? r : m;
          }, 0);
          const newRank = Math.max(maxRank + 1000, now * 10);
          nextShow = {
            ...updatedShow,
            addedTime: now,
            sessionAddedAt: now,
            createdTimestamp: now,
            addedRank: newRank,
            sortOrderNum: newRank,
          };
        } else if (!existing.isWishlist && updatedShow.isWishlist) {
          const maxRank = prev.reduce((m, s) => {
            const r = typeof s.addedRank === 'number' ? s.addedRank : (s.sortOrderNum || 0);
            return r > m ? r : m;
          }, 0);
          const newRank = Math.max(maxRank + 1000, now * 10);
          nextShow = {
            ...updatedShow,
            addedTime: now,
            sessionAddedAt: now,
            createdTimestamp: now,
            addedRank: newRank,
            sortOrderNum: newRank,
          };
        } else {
          // Editing existing show: KEEP EXACT original position, sort order, and timestamps!
          nextShow = {
            ...updatedShow,
            rowNumber: existing.rowNumber,
            addedTime: existing.addedTime,
            createdTimestamp: existing.createdTimestamp,
            sessionAddedAt: existing.sessionAddedAt,
            addedRank: existing.addedRank,
            sortOrderNum: existing.sortOrderNum,
            dateAdded: existing.dateAdded || updatedShow.dateAdded,
          };
        }
      }
      const next = prev.map((s) => (s.id === updatedShow.id ? nextShow : s));
      setAppDataCache({ shows: next });
      return next;
    });
    setSelectedShow(null);
    showToast(`Saved changes for "${updatedShow.title}"`);

    if (spreadsheetId) {
      syncShowToSheet(updatedShow, true);
    }
  };

  // Delete show - 100% INSTANT response
  const handleDeleteShow = (showToDelete: ShowItem) => {
    const targetTab = showToDelete.sheetTabName || (showToDelete.isWishlist ? wishlistSheetName : sheetName);
    
    const executeInstantDelete = () => {
      lastUserActionTimestampRef.current = Date.now();
      inFlightShowsRef.current.delete(showToDelete.id);
      setConfirmState((prev) => ({ ...prev, isOpen: false }));

      // 1. Instantly remove from local React state with 0ms delay!
      deletedShowKeysRef.current.add(showToDelete.id);
      try {
        localStorage.setItem('showflix_deleted_tombstones', JSON.stringify(Array.from(deletedShowKeysRef.current).slice(-200)));
      } catch {}

      setShows((prev) => {
        const next = prev.filter((s) => s.id !== showToDelete.id);
        setAppDataCache({ shows: next });
        return next;
      });
      if (selectedShow?.id === showToDelete.id) {
        setSelectedShow(null);
      }
      showToast(`🗑️ Removed "${showToDelete.title}"`);

      // 2. IMMEDIATELY broadcast to all other devices in real-time so they remove it instantly too!
      broadcastDeleteShow(showToDelete);

      // 3. Asynchronous background deletion from Google Sheet (or queue if offline)
      if (!navigator.onLine) {
        queueOfflineAction('DELETE_SHOW', {
          id: showToDelete.id,
          title: showToDelete.title,
          rowNumber: showToDelete.rowNumber,
          sheetTabName: targetTab,
        });
        return;
      }

      if (spreadsheetId) {
        (async () => {
          let targetRow = showToDelete.rowNumber;
          try {
            let token = await getAccessToken();
            if (!token) {
              const authRes = await handleSignIn();
              token = authRes?.accessToken || null;
            }
            if (token) {
              if (!targetRow) {
                const foundRow = await findRowNumberByTitle(
                  spreadsheetId,
                  targetTab,
                  showToDelete.title,
                  token
                );
                if (foundRow) targetRow = foundRow;
              }

              if (targetRow) {
                await deleteSheetRow(
                  spreadsheetId,
                  targetTab,
                  targetRow,
                  targetTab === sheetName ? sheetTabId : undefined,
                  token
                );
                updateRemoteSync({ action: 'DELETE_CONFIRM' });
              }
            }
          } catch (err: any) {
            console.warn('Sheet delete background notice:', err);
          }
        })();
      }
    };

    if (spreadsheetId) {
      setConfirmState({
        isOpen: true,
        title: 'Delete from Google Sheet & Tracker?',
        message: `Permanently delete "${showToDelete.title}" from your Google Sheet? This will remove the row from "${targetTab}".`,
        confirmLabel: 'Delete from Google Sheet',
        isDestructive: true,
        onConfirm: executeInstantDelete,
      });
    } else {
      setConfirmState({
        isOpen: true,
        title: 'Delete from Tracker?',
        message: `Are you sure you want to remove "${showToDelete.title}" from your watch list?`,
        confirmLabel: 'Delete Title',
        isDestructive: true,
        onConfirm: executeInstantDelete,
      });
    }
  };

  // Add new show with instant optimistic UI update
  const handleAddShow = (newShow: ShowItem) => {
    const isWishlist = Boolean(newShow.isWishlist);
    const isMovie = newShow.type === 'Movie';
    const targetTab = newShow.sheetTabName || (isWishlist ? wishlistSheetName : sheetName);
    const now = Date.now();
    // Pure numeric sort order: guaranteed highest number so new show jumps straight to front on all devices
    const currentMaxSortOrder = shows.reduce((max, s) => {
      const n = typeof s.sortOrderNum === 'number' && !isNaN(s.sortOrderNum) ? s.sortOrderNum : 0;
      return n > max ? n : max;
    }, 0);
    const newSortOrderNum = Math.max(currentMaxSortOrder + 1000, now);

    const sanitizedShow: ShowItem = {
      ...newShow,
      isWishlist,
      sheetTabName: targetTab,
      addedTime: Date.now(),
      sessionAddedAt: now,
      createdTimestamp: now,
      sortOrderNum: newSortOrderNum,
      dateAdded: newShow.dateAdded || getTodayDDMMYYYY(),
      seasons: isMovie || isWishlist ? '' : normalizeSeasonStr(newShow.seasons),
      episodes: isMovie || isWishlist ? '' : normalizeEpisodeStr(newShow.episodes),
      maxEp: isMovie || isWishlist ? '' : (newShow.maxEp ? normalizeEpisodeStr(newShow.maxEp) : ''),
      nextEp: isMovie || isWishlist ? false : Boolean(newShow.nextEp),
      nextSsn: isMovie || isWishlist ? false : Boolean(newShow.nextSsn),
    };

    try {
      recordShowAddedTime(sanitizedShow.id, sanitizedShow.title, now);
      const sessionMap: Record<string, number> = JSON.parse(localStorage.getItem('bingebox_session_added') || '{}');
      sessionMap[sanitizedShow.id] = now;
      if (sanitizedShow.title) {
        sessionMap[sanitizedShow.title.trim().toLowerCase()] = now;
      }
      localStorage.setItem('bingebox_session_added', JSON.stringify(sessionMap));
    } catch (e) {
      console.warn('Could not store session added show in localStorage', e);
    }

    // 1. Instant optimistic UI update: Show appears on the dashboard immediately with 0ms delay!
    const normTitle = normalizeTitleForComparison(sanitizedShow.title);
    deletedShowKeysRef.current.delete(sanitizedShow.id);
    if (normTitle) deletedShowKeysRef.current.delete(normTitle);

    // Register in in-flight ref to prevent race conditions during background sync
    inFlightShowsRef.current.set(sanitizedShow.id, { show: sanitizedShow, timestamp: now });
    lastUserActionTimestampRef.current = now;

    if (sanitizedShow.releaseDate || sanitizedShow.releaseNote) {
      enableShowNotificationSilent(sanitizedShow.id);
    }
    setShows((prev) => [sanitizedShow, ...prev.filter((s) => s.id !== sanitizedShow.id)]);

    // Centrally fetch and enrich with live TVMaze countdown/schedule info immediately in background
    if (sanitizedShow.type === 'Series') {
      fetchLiveTvMazeInfo(sanitizedShow.title).then((info) => {
        if (info) {
          const nextEp = info.nextEpisode;
          const prevEp = info.outNowEpisode || info.previousEpisode;
          const nextTs = getTvMazeEpisodeTimestamp(nextEp);
          const prevTs = getTvMazeEpisodeTimestamp(prevEp);
          setShows((prev) =>
            prev.map((s) =>
              s.id === sanitizedShow.id
                ? {
                    ...s,
                    nextAirDate: nextEp?.airdate || s.nextAirDate,
                    nextAirTime: nextEp?.airtime || s.nextAirTime,
                    nextAirTimestamp: nextTs || s.nextAirTimestamp,
                    nextEpisodeTitle: nextEp?.name || s.nextEpisodeTitle,
                    nextSeasonNum: nextEp?.season || s.nextSeasonNum,
                    nextEpisodeNum: nextEp?.number || s.nextEpisodeNum,
                    lastAirDate: prevEp?.airdate || s.lastAirDate,
                    lastAirTime: prevEp?.airtime || s.lastAirTime,
                    lastAirTimestamp: prevTs || s.lastAirTimestamp,
                    lastEpisodeTitle: prevEp?.name || s.lastEpisodeTitle,
                    lastSeasonNum: prevEp?.season || s.lastSeasonNum,
                    lastEpisodeNum: prevEp?.number || s.lastEpisodeNum,
                  }
                : s
            )
          );
        }
      }).catch(() => {});
    }

    showToast(`✨ Added "${sanitizedShow.title}" to ${isWishlist ? 'Wishlist' : 'Master Tracker'}`);

    // 2. Asynchronous background sync to Google Sheets (or queue if offline)
    if (!navigator.onLine) {
      queueOfflineAction('ADD_SHOW', sanitizedShow);
      showToast(`📴 Offline: Saved "${sanitizedShow.title}" locally — will sync to Sheet when online`);
      return;
    }

    if (spreadsheetId) {
      updateRemoteSync({ action: 'ADD', addedShow: sanitizedShow }); // Trigger real-time cross-device sync
      (async () => {
        let addedShow = { ...sanitizedShow };
        try {
          let token = await getAccessToken();
          if (!token) {
            const authRes = await handleSignIn();
            token = authRes?.accessToken || null;
          }
          if (token) {
            let currentHeaders = isWishlist ? DEFAULT_WISHLIST_HEADERS : sheetHeaders;
            if (isWishlist) {
              const tabRes = await ensureSheetTabExists(
                spreadsheetId,
                targetTab,
                DEFAULT_WISHLIST_HEADERS,
                token
              );
              if (tabRes.actualTitle && tabRes.actualTitle !== targetTab) {
                addedShow.sheetTabName = tabRes.actualTitle;
              }
            }

            const liveHeaders = await getSheetTabHeaders(
              spreadsheetId,
              addedShow.sheetTabName || targetTab,
              token
            );
            if (liveHeaders && liveHeaders.length > 0) {
              currentHeaders = liveHeaders;
            }

            if (!isWishlist && addedShow.posterUrl && !currentHeaders.some((h, i) => h.toLowerCase().includes('poster') || h.toLowerCase().includes('image') || i === 15)) {
              try {
                const colRes = await ensurePosterColumnInSheet(spreadsheetId, targetTab, currentHeaders, token);
                if (colRes.wasAdded) {
                  currentHeaders = colRes.headers;
                  setSheetHeaders(currentHeaders);
                  try {
                    localStorage.setItem('bingebox_sheet_headers', JSON.stringify(currentHeaders));
                  } catch {}
                }
              } catch (e) {
                console.warn('Could not auto-add poster column:', e);
              }
            }

            const res = await appendSheetRow(
              spreadsheetId,
              addedShow.sheetTabName || targetTab,
              addedShow,
              currentHeaders,
              token
            );
            if (res?.rowNumber) {
              addedShow.rowNumber = res.rowNumber;
              // Silently update rowNumber in state for future edits/deletes
              setShows((prev) =>
                prev.map((s) => (s.id === sanitizedShow.id ? { ...s, rowNumber: res.rowNumber, sheetTabName: addedShow.sheetTabName } : s))
              );
              updateRemoteSync();
            }
          } else {
            queueOfflineAction('ADD_SHOW', sanitizedShow);
          }
        } catch (err: any) {
          console.error('Sheet append background error:', err);
          const msg = err?.message || String(err);
          if (msg.includes('invalid authentication credentials') || msg.includes('401') || msg.includes('invalid_grant') || msg.includes('Expected OAuth 2 access token')) {
            setCachedAccessToken(null);
            showToast('⚠️ Google Sheets session expired. Opening Sheets Settings...');
            handleOpenSettingsModal('sync');
          }
        }
      })();
    }
  };

  // Move show from Master Tracker to Wishlist
  const handleMoveToWishlist = async (showToMove: ShowItem) => {
    if (!showToMove || !showToMove.id) return;
    const now = Date.now();
    lastUserActionTimestampRef.current = now;
    if (movingShowIdsRef.current.has(showToMove.id)) {
      console.warn(`Already moving "${showToMove.title}", ignoring duplicate click.`);
      return;
    }
    movingShowIdsRef.current.add(showToMove.id);

    const targetTab = wishlistSheetName || 'Wishlist';
    const normTitle = normalizeTitleForComparison(showToMove.title);

    const maxRank = showsRef.current.reduce((m, s) => {
      const r = typeof s.addedRank === 'number' ? s.addedRank : (s.sortOrderNum || 0);
      return r > m ? r : m;
    }, 0);
    const newRank = Math.max(maxRank + 1000, now * 10);

    const updatedShow: ShowItem = {
      ...showToMove,
      isWishlist: true,
      sheetTabName: targetTab,
      status: ('🎁 Wishlist' as any),
      priority: normalizePriority(showToMove.priority),
      addedTime: now,
      sessionAddedAt: now,
      createdTimestamp: now,
      addedRank: newRank,
      sortOrderNum: newRank,
    };

    if (normTitle) {
      movedShowsRef.current.set(normTitle, { show: updatedShow, timestamp: now });
    }
    inFlightShowsRef.current.set(updatedShow.id, { show: updatedShow, timestamp: now });

    // 1. INSTANT OPTIMISTIC UPDATE: Update React state immediately with zero lag!
    setShows((prev) => {
      const filtered = prev.filter((s) => {
        const sNorm = normalizeTitleForComparison(s.title);
        return s.id !== showToMove.id && (!sNorm || sNorm !== normTitle);
      });
      const next = [updatedShow, ...filtered];
      setAppDataCache({ shows: next });
      return next;
    });

    if (selectedShow?.id === showToMove.id) {
      setSelectedShow(updatedShow);
    }

    showToast(`🎁 Moved "${showToMove.title}" to Wishlist`);

    // 2. Background Google Sheets sync (non-blocking)
    if (spreadsheetId) {
      (async () => {
        try {
          let token = await getAccessToken();
          if (!token) return;
          setIsSyncing(true);
          const res = await moveShowBetweenTabs(
            spreadsheetId,
            sheetName,
            wishlistSheetName,
            showToMove,
            sheetHeaders,
            token
          );
          const newTargetTab = res.targetSheetName || wishlistSheetName;
          if (res.targetSheetName && res.targetSheetName !== wishlistSheetName) {
            setWishlistSheetName(res.targetSheetName);
            localStorage.setItem('bingebox_wishlist_sheet_name', res.targetSheetName);
          }
          // Force a fresh, absolute Google Sheet read immediately to show exactly what is on the sheet!
          await syncGoogleSheet('force');
        } catch (err: any) {
          console.error('Background move to wishlist error:', err);
        } finally {
          setIsSyncing(false);
          movingShowIdsRef.current.delete(showToMove.id);
        }
      })();
    } else {
      movingShowIdsRef.current.delete(showToMove.id);
    }
  };

  // Move show from Wishlist to Master Tracker
  const handleMoveToMaster = async (showToMove: ShowItem) => {
    if (!showToMove || !showToMove.id) return;
    if (movingShowIdsRef.current.has(showToMove.id)) {
      console.warn(`Already moving "${showToMove.title}", ignoring duplicate click.`);
      return;
    }
    movingShowIdsRef.current.add(showToMove.id);
    const now = Date.now();
    lastUserActionTimestampRef.current = now;

    const targetTab = sheetName || 'Master Tracker';
    const normTitle = normalizeTitleForComparison(showToMove.title);

    const maxRank = showsRef.current.reduce((m, s) => {
      const r = typeof s.addedRank === 'number' ? s.addedRank : (s.sortOrderNum || 0);
      return r > m ? r : m;
    }, 0);
    const newRank = Math.max(maxRank + 1000, now * 10);

    const updatedShow: ShowItem = {
      ...showToMove,
      isWishlist: false,
      sheetTabName: targetTab,
      seasons: normalizeSeasonStr(showToMove.seasons || 'S1'),
      episodes: normalizeEpisodeStr(showToMove.episodes || 'E1'),
      maxEp: normalizeEpisodeStr(showToMove.maxEp || 'E8'),
      status: '⏳ Watching' as WatchStatus,
      addedTime: now,
      sessionAddedAt: now,
      createdTimestamp: now,
      addedRank: newRank,
      sortOrderNum: newRank,
    };

    if (normTitle) {
      movedShowsRef.current.set(normTitle, { show: updatedShow, timestamp: now });
    }
    inFlightShowsRef.current.set(updatedShow.id, { show: updatedShow, timestamp: now });

    // 1. INSTANT OPTIMISTIC UPDATE: Update React state immediately with zero lag!
    setShows((prev) => {
      const filtered = prev.filter((s) => {
        const sNorm = normalizeTitleForComparison(s.title);
        return s.id !== showToMove.id && (!sNorm || sNorm !== normTitle);
      });
      const next = [updatedShow, ...filtered];
      setAppDataCache({ shows: next });
      return next;
    });

    if (selectedShow?.id === showToMove.id) {
      setSelectedShow(updatedShow);
    }

    showToast(`📊 Moved "${showToMove.title}" to Master Tracker`);

    // 2. Background Google Sheets sync (non-blocking)
    if (spreadsheetId) {
      (async () => {
        try {
          let token = await getAccessToken();
          if (!token) return;
          setIsSyncing(true);
          const res = await moveShowBetweenTabs(
            spreadsheetId,
            wishlistSheetName,
            sheetName,
            showToMove,
            sheetHeaders,
            token
          );
          const newTargetTab = res.targetSheetName || sheetName;
          if (res.targetSheetName && res.targetSheetName !== sheetName) {
            setSheetName(res.targetSheetName);
            localStorage.setItem('bingebox_sheet_name', res.targetSheetName);
          }
          // Force a fresh, absolute Google Sheet read immediately to show exactly what is on the sheet!
          await syncGoogleSheet('force');
        } catch (err: any) {
          console.error('Background move to master error:', err);
        } finally {
          setIsSyncing(false);
          movingShowIdsRef.current.delete(showToMove.id);
        }
      })();
    } else {
      movingShowIdsRef.current.delete(showToMove.id);
    }
  };

  const handleMarkAsWatchingFromWheel = useCallback((showToUpdate: ShowItem) => {
    if (showToUpdate.isWishlist || showToUpdate.sheetTabName?.toLowerCase().includes('wishlist')) {
      handleMoveToMaster({ ...showToUpdate, status: '⏳ Watching' });
    } else {
      handleToggleStatus({ ...showToUpdate, status: '⏳ Watching' });
    }
    showToast(`⏳ Marked "${showToUpdate.title}" as Watching!`);
  }, [handleMoveToMaster, handleToggleStatus, showToast]);

  // Base list filtered by Search, Category, and Year (used for platform breakdown and final filtered list)
  const baseFilteredList = useMemo(() => {
    const trimmedQuery = searchQuery.trim();

    // Helper to normalize strings (remove accents, punctuation, lower-case)
    const cleanStr = (s?: string | number | null) => {
      if (s === null || s === undefined) return '';
      return String(s)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/['’".,\/#!$%\^&\*;:{}=\-_`~()]/g, ' ');
    };

    let list = profileFilteredShows;

    // 1. Search Query filter (if any)
    if (trimmedQuery) {
      const queryClean = cleanStr(trimmedQuery);
      const queryTokens = queryClean.split(/\s+/).filter(Boolean);

      const strictMatches = list.filter((show) => {
        const corpus = cleanStr(`${show.title} ${show.genre} ${show.platform}`);
        return queryTokens.every((token) => corpus.includes(token));
      });

      if (strictMatches.length > 0) {
        list = strictMatches;
      } else {
        const looseMatches = list.filter((show) => {
          const corpus = cleanStr(`${show.title} ${show.genre} ${show.platform}`);
          return queryTokens.some((token) => corpus.includes(token));
        });
        if (looseMatches.length > 0) {
          list = looseMatches;
        }
      }
    }

    // 2. Category / Status filter (Wishlist items ONLY appear in Wishlist views)
    if (activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist') {
      list = list.filter((show) => isWishlistShow(show));
    } else if (activeFilter === '🎯 High-Priority Wishlist' || activeFilter === '🎯 High Priority' || activeFilter === 'High Priority') {
      list = list.filter((show) => isWishlistShow(show) && ((show.priority || '').toLowerCase().includes('high') || (show.priority || '').includes('🔴') || !show.priority));
    } else {
      // All Master views/filters strictly exclude Wishlist shows
      list = list.filter((show) => !isWishlistShow(show));
      if (activeFilter !== 'all' && activeFilter !== 'All Titles') {
        list = list.filter((show) => {
          if (activeFilter === 'Series') return show.type === 'Series';
          if (activeFilter === 'Movie') return show.type === 'Movie';
          if (activeFilter === '⏳ Watching') return show.status === '⏳ Watching';
          if (activeFilter === '✅ Watched') return show.status === '✅ Watched';
          if (activeFilter === '⭐ Top Rated' || activeFilter === 'Top Rated') {
            const stars = show.ratingNum || (show.rating ? (show.rating.match(/⭐/g) || []).length : 0);
            return stars >= 4 || (show.rating && (show.rating.toLowerCase().includes('excellent') || show.rating.toLowerCase().includes('great')));
          }
          if (activeFilter === '⏰ Coming Soon' || activeFilter === 'Coming Soon') {
            return Boolean(show.releaseDate || show.releaseNote || show.nextAirDate || show.nextAirTimestamp);
          }
          if (activeFilter === '⏸️ Paused') return show.status === '⏸️ Paused';
          if (activeFilter === '❌ Dropped') return show.status === '❌ Dropped';
          if (activeFilter === '⏸️ Paused / ❌ Dropped') return show.status === '⏸️ Paused' || show.status === '❌ Dropped';
          return true;
        });
      }
    }

    // 3. Year filter
    if (selectedYear !== 'all') {
      list = list.filter((show) => {
        if (show.year === undefined || show.year === null) return false;
        return String(show.year).trim() === String(selectedYear).trim();
      });
    }

    return list;
  }, [profileFilteredShows, searchQuery, activeFilter, selectedYear]);

  // Filter shows - broad search across all metadata combined with category, platform, and year
  const filteredShows = useMemo(() => {
    let list = baseFilteredList;

    // 4. Platform filter
    if (selectedPlatform !== 'all') {
      list = list.filter((show) => {
        if (!show.platform) return false;
        const normShow = normalizePlatform(show.platform);
        const normSelected = normalizePlatform(selectedPlatform);
        return (
          normShow === normSelected ||
          show.platform.trim() === selectedPlatform.trim() ||
          show.platform.toLowerCase().includes(selectedPlatform.toLowerCase().replace(/^[^\w\s]+/, '').trim())
        );
      });
    }

    // 5. Sorting: Overridden for Coming Soon to always sort strictly by NEAREST date/time first!
    if (activeFilter === '⏰ Coming Soon' || activeFilter === 'Coming Soon') {
      return [...list].sort((a, b) => {
        const effA = getEffectiveReleaseInfo(a);
        const effB = getEffectiveReleaseInfo(b);
        const outNowA = effA.isOut;
        const outNowB = effB.isOut;

        // 1. Active "OUT NOW" releases first
        if (outNowA && !outNowB) return -1;
        if (!outNowA && outNowB) return 1;

        // If both are OUT NOW, sort by release time (latest release first)
        if (outNowA && outNowB) {
          const tsA = effA.timestamp || 0;
          const tsB = effB.timestamp || 0;
          return tsB - tsA;
        }

        // 2. Upcoming future releases: Sort strictly by NEAREST date/time FIRST (soonest at TOP → furthest at BOTTOM)
        const tsA = effA.timestamp || 0;
        const tsB = effB.timestamp || 0;

        if (tsA && tsB) return tsA - tsB; // Soonest countdown (earliest future date/time) first!
        if (tsA) return -1;
        if (tsB) return 1;
        return (a.releaseNote || a.title).localeCompare(b.releaseNote || b.title);
      });
    }

    // Otherwise use standard sort order
    return [...list].sort((a, b) => {
      if (sortOrder === 'recently-added') {
        return compareRecentlyAdded(a, b);
      }
      if (sortOrder === 'title-asc') {
        return a.title.localeCompare(b.title);
      }
      if (sortOrder === 'title-desc') {
        return b.title.localeCompare(a.title);
      }
      if (sortOrder === 'year-newest') {
        return (Number(b.year) || 0) - (Number(a.year) || 0);
      }
      if (sortOrder === 'year-oldest') {
        return (Number(a.year) || 0) - (Number(b.year) || 0);
      }
      if (sortOrder === 'rating') {
        return (b.ratingNum || 0) - (a.ratingNum || 0);
      }
      if (sortOrder === 'progress' || sortOrder === 'progress-desc') {
        return calculateShowProgress(b) - calculateShowProgress(a);
      }
      if (sortOrder === 'progress-asc') {
        return calculateShowProgress(a) - calculateShowProgress(b);
      }
      return compareRecentlyAdded(a, b);
    });
  }, [baseFilteredList, selectedPlatform, sortOrder, activeFilter]);

  // Pagination State for Filtered Results
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState<number>(50);

  // Reset page to 1 and itemsPerPage back to default 50 when returning Home or changing active filter
  useEffect(() => {
    setCurrentPage(1);
    setItemsPerPage(50);
  }, [searchQuery, activeFilter, selectedPlatform, selectedYear, sortOrder]);

  const scrollToFilteredSection = useCallback(() => {
    if (filteredSectionRef.current) {
      filteredSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  const handlePageChange = useCallback((newPage: number) => {
    setCurrentPage(newPage);
    setTimeout(() => {
      scrollToFilteredSection();
    }, 50);
  }, [scrollToFilteredSection]);

  const totalPages = Math.ceil(filteredShows.length / itemsPerPage) || 1;
  const paginatedShows = useMemo(() => {
    const start = (currentPage - 1) * itemsPerPage;
    return filteredShows.slice(start, start + itemsPerPage);
  }, [filteredShows, currentPage, itemsPerPage]);

  // Unique sorted list of years
  const availableYears = useMemo(() => {
    const yearsSet = new Set<string>();
    shows.forEach((s) => {
      if (s.year !== undefined && s.year !== null) {
        const yr = String(s.year).trim();
        if (yr) yearsSet.add(yr);
      }
    });
    return Array.from(yearsSet).sort((a, b) => b.localeCompare(a));
  }, [shows]);

  // Strictly user preset platforms
  const availablePlatforms = useMemo(() => {
    return PRESET_PLATFORMS.map((preset) => {
      const clean = preset.replace(/^[^\w\s]+/, '').trim() || preset;
      const count = baseFilteredList.filter((s) => {
        if (!s.platform) return false;
        const norm = normalizePlatform(s.platform);
        return norm === preset || s.platform.trim() === preset;
      }).length;
      return { raw: preset, name: clean, count };
    });
  }, [baseFilteredList]);

  const availableViewers = useMemo(() => {
    // If the Google Sheet Lists tab (D3:D900) has provided custom viewers, strictly use only those
    if (customViewers && customViewers.length > 0) {
      const set = new Set<string>();
      customViewers.forEach((v) => {
        if (v && v.trim()) set.add(v.trim());
      });
      return Array.from(set);
    }
    const set = new Set<string>();
    shows.forEach((s) => {
      if (s.who && s.who.trim()) set.add(s.who.trim());
    });
    return Array.from(set);
  }, [shows, customViewers]);

  const availableGenres = useMemo(() => {
    const defaultGenres = [
      'Action',
      'Adventure',
      'Comedy',
      'Drama',
      'Family',
      'Fantasy',
      'Horror',
      'Mystery',
      'Romance',
      'Sci-Fi',
      'Thriller',
      'Animation',
      'Documentary',
      'War',
    ];
    const set = new Set<string>(defaultGenres);
    shows.forEach((s) => {
      if (s.genre) set.add(s.genre.trim());
    });
    return Array.from(set);
  }, [shows]);

  const isAnyFilterActive = Boolean(
    searchQuery.trim() ||
      activeFilter !== 'all' ||
      selectedPlatform !== 'all' ||
      selectedYear !== 'all'
  );

  const masterFilteredShows = useMemo(() => {
    return profileFilteredShows.filter((s) => s.isWishlist === false);
  }, [profileFilteredShows]);

  // Featured billboard show (Master only)
  const featuredShow = useMemo(() => {
    const list = masterFilteredShows.length > 0 ? masterFilteredShows : shows.filter((s) => s.isWishlist === false);
    if (list.length === 0) return null;
    const watchingList = list.filter((s) => {
      if (!s.status) return false;
      const st = String(s.status).toLowerCase();
      return st.includes('watching') || st.includes('in progress') || st.includes('⏳');
    });
    const candidates = watchingList.length > 0 ? watchingList : list;
    return candidates[featuredIndex % candidates.length] || list[0];
  }, [masterFilteredShows, shows, featuredIndex]);

  // Auto-slideshow for Hero Billboard
  useEffect(() => {
    if (isAnyFilterActive) return; // Don't slideshow while user is searching/filtering

    const timer = setInterval(() => {
      setFeaturedIndex((prev) => prev + 1);
    }, 12000); // 12 seconds per slide

    return () => clearInterval(timer);
  }, [isAnyFilterActive, masterFilteredShows.length]);

  // Show category collections (Master only - Wishlist items NEVER appear here)
  const recentlyAddedShows = useMemo(() => {
    if (!masterFilteredShows || masterFilteredShows.length === 0) return [];
    // Exclude completed/watched titles so finished shows automatically disappear from Recently Added
    const unwatchedMasterShows = masterFilteredShows.filter((s) => {
      const st = String(s.status || '').toLowerCase();
      return !st.includes('watched') && !st.includes('completed') && !st.includes('✅');
    });
    const copy = [...unwatchedMasterShows];
    copy.sort(compareRecentlyAdded);
    return copy.slice(0, 20);
  }, [masterFilteredShows]);

  // CONTINUE WATCHING: Watching shows sorted by highest progress % first
  const continueWatching = useMemo(() => {
    const list = masterFilteredShows.filter((s) => {
      if (!s.status) return false;
      const st = String(s.status).toLowerCase();
      return st.includes('watching') || st.includes('in progress') || st.includes('⏳');
    });
    return [...list].sort((a, b) => {
      const progA = calculateShowProgress(a);
      const progB = calculateShowProgress(b);
      if (progB !== progA) return progB - progA;
      return compareByAddedRank(a, b);
    });
  }, [masterFilteredShows]);

  // ALL OTHER PLATFORM SECTIONS: Any show with status "Watching" JUMPS TO FRONT, sorted by highest progress % first
  const sortPlatformShowsWatchingFirst = useCallback((showsList: ShowItem[]): ShowItem[] => {
    const watching: ShowItem[] = [];
    const others: ShowItem[] = [];

    for (const s of showsList) {
      const st = String(s.status || '').toLowerCase();
      if (st.includes('watching') || st.includes('in progress') || st.includes('⏳')) {
        watching.push(s);
      } else {
        others.push(s);
      }
    }

    // Sort watching shows by highest progress % first
    watching.sort((a, b) => {
      const progA = calculateShowProgress(a);
      const progB = calculateShowProgress(b);
      if (progB !== progA) return progB - progA;
      return compareByAddedRank(a, b);
    });

    others.sort(compareByAddedRank);

    return [...watching, ...others];
  }, []);

  const topRated = useMemo(
    () => masterFilteredShows
      .filter((s) => s.ratingNum >= 4 || s.rating.includes('5'))
      .sort((a, b) => (b.ratingNum || 0) - (a.ratingNum || 0) || compareByAddedRank(a, b)),
    [masterFilteredShows]
  );
  const netflixShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('netflix'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const primeShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('prime'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const disneyShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('disney'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const appleShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('apple'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const paramountShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('paramount'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const maxShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('max') || s.platform.toLowerCase().includes('hbo'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const skyShows = useMemo(
    () => sortPlatformShowsWatchingFirst(masterFilteredShows.filter((s) => s.platform.toLowerCase().includes('sky') || s.platform.toLowerCase().includes('now'))),
    [masterFilteredShows, sortPlatformShowsWatchingFirst]
  );
  const watchedShows = useMemo(
    () => masterFilteredShows.filter((s) => s.status === '✅ Watched').sort(compareByAddedRank),
    [masterFilteredShows]
  );
  const pausedShows = useMemo(
    () => masterFilteredShows.filter((s) => s.status === '⏸️ Paused' || s.status === '❌ Dropped').sort(compareByAddedRank),
    [masterFilteredShows]
  );
  const wishlistShows = useMemo(
    () => profileFilteredShows.filter((s) => s.isWishlist === true).sort(compareByAddedRank),
    [profileFilteredShows]
  );
  // High-Priority Wishlist Showcase: Highest priority shows from the Wishlist tab to watch next
  const highPriorityWishlistShows = useMemo(() => {
    if (!profileFilteredShows || profileFilteredShows.length === 0) return [];

    const wishlist = profileFilteredShows.filter((s) => s.isWishlist === true);
    if (wishlist.length === 0) return [];

    // Filter for shows marked with High priority (or default high)
    const highShows = wishlist.filter((s) => {
      const p = (s.priority || '').toLowerCase();
      return p.includes('high') || p.includes('🔴');
    });

    const candidateList = highShows.length > 0 ? highShows : wishlist;
    return [...candidateList].sort(compareByAddedRank);
  }, [profileFilteredShows]);
  const comingSoonShows = useMemo(() => {
    const list = profileFilteredShows
      .filter((s) => Boolean(s.releaseDate || s.releaseNote || s.nextAirDate || s.nextAirTimestamp))
      .map((s) => ({ ...s, effectiveInfo: getEffectiveReleaseInfo(s) }))
      .filter((s) => !s.effectiveInfo.isPastWindow || s.releaseNote);

    return [...list].sort((a, b) => {
      const outNowA = a.effectiveInfo.isOut;
      const outNowB = b.effectiveInfo.isOut;

      // 1. Active "OUT NOW" releases first
      if (outNowA && !outNowB) return -1;
      if (!outNowA && outNowB) return 1;

      // If both are OUT NOW, sort by release time (latest release first)
      if (outNowA && outNowB) {
        const tsA = a.effectiveInfo.timestamp || 0;
        const tsB = b.effectiveInfo.timestamp || 0;
        return tsB - tsA;
      }

      // 2. Upcoming future releases: Sort strictly by NEAREST date/time FIRST (soonest at TOP → furthest at BOTTOM)
      const tsA = a.effectiveInfo.timestamp || 0;
      const tsB = b.effectiveInfo.timestamp || 0;

      if (tsA && tsB) return tsA - tsB; // Soonest countdown (earliest future date/time) first!
      if (tsA) return -1;
      if (tsB) return 1;
      return (a.releaseNote || a.title).localeCompare(b.releaseNote || b.title);
    });
  }, [profileFilteredShows, now]);

  const renderMasterTrackerOverviewBar = (position: 'top' | 'bottom' = 'top') => (
    <div className={`max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 ${position === 'top' ? 'pt-2 sm:pt-3 pb-2' : 'pt-6 pb-4'}`}>
      <div className="bg-[#181818] border border-zinc-800 rounded-2xl p-5 shadow-xl space-y-4">
        <div className="flex items-center justify-between border-b border-zinc-800/80 pb-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-red-600/10 border border-red-500/30 flex items-center justify-center text-red-500 shadow-lg shadow-red-950/20 preserve-theme-color">
              <Table className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-extrabold text-white tracking-tight">
                {position === 'bottom' ? 'Master Tracker Overview Summary' : 'Master Tracker Overview'}
              </h3>
              <p className="text-[11px] text-zinc-400">
                {position === 'bottom'
                  ? 'Quick access stats & category filters at the bottom of your library'
                  : 'Summary of all tracked shows and movies in your library'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (activeFilter === 'All Titles') {
                  setActiveFilter('all');
                } else {
                  setActiveFilter('All Titles');
                  setSelectedPlatform('all');
                  setSelectedYear('all');
                }
              }}
              className={`text-xs px-3 py-1.5 rounded-lg font-mono font-semibold transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] flex items-center gap-1.5 border-solid focus:outline-none preserve-theme-color ${
                activeFilter === 'All Titles'
                  ? 'bg-red-950/80 border-2 border-red-500 text-white shadow-lg shadow-red-950/60 ring-2 ring-red-500/70'
                  : 'bg-zinc-900 border border-zinc-800 text-zinc-300 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-800 hover:text-white hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
              }`}
              title="Click to show all titles in filter view (click again to restore shelves)"
            >
              <span className={`w-1.5 h-1.5 rounded-full transition-colors ${activeFilter === 'All Titles' ? 'bg-red-500 animate-pulse' : 'bg-zinc-500'}`} />
              <span>{profileFilteredShows.length} Total Titles</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-7 gap-3 pt-1">
          <button
            type="button"
            onClick={() => setActiveFilter((prev) => (prev === 'Movie' ? 'all' : 'Movie'))}
            className={`text-left rounded-xl p-3 flex items-center gap-3 transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              activeFilter === 'Movie'
                ? 'bg-red-950/80 border-2 border-red-500 shadow-xl shadow-red-950/60 ring-2 ring-red-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Filter by Movies (click again to clear)"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm transition-transform duration-200 group-hover:scale-110 preserve-theme-color ${
              activeFilter === 'Movie' ? 'bg-red-600 text-white' : 'bg-red-500/10 text-red-400'
            }`}>
              🎬
            </div>
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Movies</span>
              <span className="text-base font-extrabold text-white">{profileFilteredShows.filter((s) => s.type === 'Movie').length}</span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter((prev) => (prev === 'Series' ? 'all' : 'Series'))}
            className={`text-left rounded-xl p-3 flex items-center gap-3 transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              activeFilter === 'Series'
                ? 'bg-red-950/80 border-2 border-red-500 shadow-xl shadow-red-950/60 ring-2 ring-red-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Filter by Series (click again to clear)"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm transition-transform duration-200 group-hover:scale-110 preserve-theme-color ${
              activeFilter === 'Series' ? 'bg-red-600 text-white' : 'bg-red-500/10 text-red-400'
            }`}>
              📺
            </div>
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Series</span>
              <span className="text-base font-extrabold text-white">{profileFilteredShows.filter((s) => s.type === 'Series').length}</span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter((prev) => (prev === '⏳ Watching' ? 'all' : '⏳ Watching'))}
            className={`text-left rounded-xl p-3 flex items-center gap-3 transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              activeFilter === '⏳ Watching'
                ? 'bg-amber-950/80 border-2 border-amber-500 shadow-xl shadow-amber-950/60 ring-2 ring-amber-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Filter by Currently Watching (click again to clear)"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm transition-transform duration-200 group-hover:scale-110 ${
              activeFilter === '⏳ Watching' ? 'bg-amber-500 text-white' : 'bg-amber-500/10 text-amber-400'
            }`}>
              ⏳
            </div>
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Watching</span>
              <span className="text-base font-extrabold text-white">{continueWatching.length}</span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter((prev) => (prev === '✅ Watched' ? 'all' : '✅ Watched'))}
            className={`text-left rounded-xl p-3 flex items-center gap-3 transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              activeFilter === '✅ Watched'
                ? 'bg-emerald-950/80 border-2 border-emerald-500 shadow-xl shadow-emerald-950/60 ring-2 ring-emerald-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Filter by Watched (click again to clear)"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm transition-transform duration-200 group-hover:scale-110 ${
              activeFilter === '✅ Watched' ? 'bg-emerald-500 text-white' : 'bg-emerald-500/10 text-emerald-400'
            }`}>
              ✅
            </div>
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Watched</span>
              <span className="text-base font-extrabold text-white">{watchedShows.length}</span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter((prev) => (prev === '⏰ Coming Soon' ? 'all' : '⏰ Coming Soon'))}
            className={`text-left rounded-xl p-3 flex items-center gap-3 transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              activeFilter === '⏰ Coming Soon'
                ? 'bg-amber-950/80 border-2 border-amber-500 shadow-xl shadow-amber-950/60 ring-2 ring-amber-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Filter by Coming Soon (click again to clear)"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm transition-transform duration-200 group-hover:scale-110 ${
              activeFilter === '⏰ Coming Soon' ? 'bg-amber-500 text-white' : 'bg-amber-500/10 text-amber-400'
            }`}>
              ⏰
            </div>
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Coming Soon</span>
              <span className="text-base font-extrabold text-white">{comingSoonShows.length}</span>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveFilter((prev) => (prev === '🎁 Wishlist' || prev === 'Wishlist' ? 'all' : '🎁 Wishlist'))}
            className={`text-left rounded-xl p-3 flex items-center gap-3 transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist'
                ? 'bg-amber-950/80 border-2 border-amber-500 shadow-xl shadow-amber-950/60 ring-2 ring-amber-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Filter by Wishlist (click again to clear)"
          >
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-sm transition-transform duration-200 group-hover:scale-110 ${
              activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist' ? 'bg-amber-500 text-white' : 'bg-amber-500/10 text-amber-400'
            }`}>
              🎁
            </div>
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Wishlist</span>
              <span className="text-base font-extrabold text-white">{wishlistShows.length}</span>
            </div>
          </button>

          <div
            role="button"
            tabIndex={0}
            id={`tracker-completion-stats-${position}`}
            onClick={() => setShowStatsModal(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setShowStatsModal(true);
              }
            }}
            className={`text-left rounded-xl p-3 flex items-center justify-between transition-all duration-150 cursor-pointer select-none touch-manipulation active:scale-[0.97] border-solid focus:outline-none preserve-theme-color ${
              showStatsModal
                ? 'bg-red-950/80 border-2 border-red-500 shadow-xl shadow-red-950/60 ring-2 ring-red-500/70'
                : 'bg-zinc-900/60 border border-zinc-800/80 hover:border-red-500/80 active:border-2 active:border-red-500 active:ring-2 active:ring-red-500/50 hover:bg-zinc-900 hover:shadow-lg hover:shadow-red-950/30 hover:-translate-y-0.5'
            }`}
            title="Click to view Analytics & Stats Dashboard"
          >
            <div>
              <span className="text-[10px] text-zinc-400 uppercase font-semibold block">Completion</span>
              <span className="text-base font-extrabold text-white">
                {shows.length > 0 ? Math.round((watchedShows.length / shows.length) * 100) : 0}%
              </span>
            </div>
            <div className="w-10 h-10 shrink-0">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={[
                      { name: 'Completed', value: watchedShows.length, fill: '#ef4444' },
                      { name: 'Remaining', value: Math.max(0, shows.length - watchedShows.length), fill: '#27272a' },
                    ]}
                    dataKey="value"
                    cx="50%"
                    cy="50%"
                    innerRadius={12}
                    outerRadius={17}
                    startAngle={90}
                    endAngle={-270}
                    stroke="none"
                  >
                    <Cell key="cell-0" fill="#ef4444" />
                    <Cell key="cell-1" fill="#27272a" />
                  </Pie>
                </PieChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  const renderMainContent = () => {
    // State A: Welcome Page (No Spreadsheet ID configured yet and on default view)
    if (!spreadsheetId && !isAnyFilterActive && !searchQuery.trim()) {
      const handleSaveSheetUrl = async () => {
        setWelcomeError('');
        const trimmed = welcomeSheetUrl.trim();
        if (!trimmed) {
          setWelcomeError('Please paste your Google Sheet URL first');
          return;
        }
        const extractedId = extractSpreadsheetId(trimmed);
        if (!extractedId) {
          setWelcomeError('Invalid Google Sheet URL. Please copy and paste the entire web address from your browser.');
          return;
        }

        setSpreadsheetId(extractedId);
        try {
          localStorage.setItem('bingebox_spreadsheet_id', extractedId);
          localStorage.setItem('showflix_spreadsheet_id', extractedId);
        } catch {}

        try {
          showToast('⚡ Connecting Google Sheet...');
          await handleConnectSheets(extractedId, sheetName, wishlistSheetName);
        } catch (err: any) {
          console.warn('Welcome connect error:', err);
        }
      };

      return (
        <div className="w-full">
          <div className="max-w-2xl mx-auto px-4 py-12 sm:py-16 text-center space-y-6">
            {/* Top of Homepage Header */}
            <div className="space-y-2 pb-2">
              <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">
                ShowFlix — Your Personal Movie &amp; Series Tracker
              </h1>
              <p className="text-sm sm:text-base text-zinc-300 max-w-xl mx-auto leading-relaxed">
                Track what you're watching, manage your watchlist, and discover upcoming movie &amp; TV releases.
              </p>
            </div>

            <div className="w-16 h-16 bg-amber-500/10 border border-amber-500/30 rounded-2xl flex items-center justify-center mx-auto text-amber-500 shadow-xl shadow-amber-950/20 animate-pulse">
              <Table className="w-8 h-8" />
            </div>
            <div className="space-y-2">
              <h2 className="text-3xl font-extrabold text-white tracking-tight">
                Welcome to SHOWFLIX
              </h2>
              <p className="text-sm text-zinc-400 max-w-md mx-auto leading-relaxed">
                First time use: Set up your tracker with our official layout template.
              </p>
            </div>

            {/* Welcome Screen Instructions */}
            <div className="p-5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-left space-y-4 relative overflow-hidden shadow-2xl google-anno-skip">
              <div className="absolute top-0 right-0 p-4 opacity-10">
                <Sparkles className="w-20 h-20 text-amber-500" />
              </div>
              <div className="relative z-10 space-y-3">
                <h4 className="text-sm font-bold text-amber-400 flex items-center gap-2">
                  <Sparkles className="w-4 h-4" />
                  Setup Instructions
                </h4>
                <p className="text-xs text-zinc-300 leading-relaxed">
                  Follow these simple steps to configure your personal show tracker:
                </p>
                
                <div className="space-y-3 text-xs text-zinc-200 bg-zinc-950/60 p-4 rounded-lg border border-zinc-800">
                  <div className="flex items-start gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-amber-500 text-black font-extrabold text-xs flex items-center justify-center shrink-0">1</span>
                    <div className="space-y-1.5 w-full">
                      <strong className="text-amber-400 font-bold">Click to make a copy of the official Sheet template</strong>
                      <p className="text-zinc-400 text-[11px] leading-relaxed">Get your copy of our official Google Sheets template in your Drive.</p>
                      <div className="pt-1">
                        <a
                          href="https://docs.google.com/spreadsheets/d/1XWlhjlmRO3l85Ng_uVVGsAAApNiv469KGTRX0ZtpBBA/copy"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-2 bg-amber-500 hover:bg-amber-400 text-black text-[11px] font-black px-4 py-2 rounded shadow transition-all cursor-pointer no-underline uppercase"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          1. Click to make a copy of the official Sheet template
                        </a>
                      </div>
                    </div>
                  </div>
                  
                  <div className="flex items-start gap-2.5 border-t border-zinc-800/80 pt-3">
                    <span className="w-5 h-5 rounded-full bg-amber-500 text-black font-extrabold text-xs flex items-center justify-center shrink-0">2</span>
                    <div className="space-y-2 w-full">
                      <strong className="text-amber-400 font-bold">Connect your new sheet URL</strong>
                      <p className="text-zinc-400 text-[11px] leading-relaxed font-normal">Copy the spreadsheet URL from your browser address bar and paste it below:</p>
                      
                      <div className="flex flex-col sm:flex-row gap-2 mt-2">
                        <input
                          type="text"
                          value={welcomeSheetUrl}
                          onChange={(e) => setWelcomeSheetUrl(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleSaveSheetUrl();
                            }
                          }}
                          placeholder="Paste Google Sheet URL (https://docs.google.com/spreadsheets/d/...)"
                          className="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-amber-500 font-mono"
                        />
                        <button
                          type="button"
                          onClick={handleSaveSheetUrl}
                          className="bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs px-4 py-2 rounded shrink-0 transition-colors cursor-pointer"
                        >
                          Save Sheet URL
                        </button>
                      </div>
                      {welcomeError && (
                        <p className="text-red-400 text-[11px] font-medium">{welcomeError}</p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5 border-t border-zinc-800/80 pt-3">
                    <span className="w-5 h-5 rounded-full bg-amber-500 text-black font-extrabold text-xs flex items-center justify-center shrink-0">3</span>
                    <div>
                      <strong className="text-amber-400 font-bold">Add profile names in the "Lists" tab</strong>
                      <p className="text-zinc-400 text-[11px] mt-0.5 leading-relaxed">Open your Google Sheet, click the <span className="font-mono text-zinc-300">Lists</span> tab at the bottom, and enter your profile names in <strong>Column D</strong>. This adds your names as profiles you can select inside the app!</p>
                    </div>
                  </div>
                </div>

                <div className="pt-4 border-t border-zinc-800/40 text-center space-y-3">
                  <span className="text-amber-400 font-bold text-xs md:text-sm inline-flex items-center gap-1.5 animate-pulse">
                    ✨ Set up and enjoy your new show tracker! ( Enjoy )
                  </span>
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        setShows(FEATURED_SHOWCASE_SHOWS);
                        setSpreadsheetId('demo-mode-preview');
                        setSheetTitle('ShowFlix Demo Showcase');
                        setSheetName('MASTER TRACKER');
                        setWishlistSheetName('Wishlist');
                        showToast('🎬 Loaded demo showcase! Explore all tracker features.');
                      }}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-amber-400 hover:text-amber-300 border border-amber-500/30 text-xs font-bold transition-all cursor-pointer shadow"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                      <span>Or Explore Live Interactive Demo (Sample Shows)</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Editorial Content: Featured Titles & Release Radar (Provides rich content for AdSense review) */}
          <section className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-16 border-t border-zinc-800/60 mt-4 text-left">
            {/* 1. Featured Titles Showcase */}
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div className="space-y-1">
                  <span className="text-xs font-bold text-red-500 uppercase tracking-wider flex items-center gap-1.5">
                    <Film className="w-3.5 h-3.5" />
                    Featured Catalog &amp; Release Radar
                  </span>
                  <h3 className="text-2xl font-black text-white tracking-tight">
                    Popular Series, Movies &amp; Upcoming Releases
                  </h3>
                  <p className="text-xs sm:text-sm text-zinc-400 max-w-2xl">
                    Discover how ShowFlix organizes your media library with real-time season tracking, countdown timers, and ratings.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShows(FEATURED_SHOWCASE_SHOWS);
                    setSpreadsheetId('demo-mode-preview');
                    setSheetTitle('ShowFlix Demo Showcase');
                    setSheetName('MASTER TRACKER');
                    setWishlistSheetName('Wishlist');
                  }}
                  className="inline-flex items-center gap-1.5 text-xs text-amber-400 hover:text-amber-300 font-bold bg-amber-500/10 hover:bg-amber-500/20 px-3.5 py-2 rounded-lg border border-amber-500/20 transition-all cursor-pointer self-start sm:self-auto"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  Load into Interactive Tracker &rarr;
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                {FEATURED_SHOWCASE_SHOWS.slice(0, 6).map((item) => (
                  <div
                    key={item.id}
                    className="bg-zinc-900/70 border border-zinc-800/80 rounded-xl overflow-hidden hover:border-zinc-700 transition-all flex flex-col group shadow-lg"
                  >
                    <div className="relative aspect-[16/9] w-full overflow-hidden bg-zinc-950">
                      <img
                        src={item.backdropUrl || item.posterUrl}
                        alt={item.title}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                        loading="lazy"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-zinc-950 via-zinc-950/40 to-transparent" />
                      <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded text-[10px] font-extrabold uppercase tracking-wider bg-red-600 text-white shadow">
                          {item.type}
                        </span>
                        <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-black/60 backdrop-blur-md text-zinc-200 border border-white/10">
                          {item.platform}
                        </span>
                      </div>
                      {item.releaseDate && (
                        <div className="absolute bottom-2.5 left-2.5 right-2.5 flex items-center justify-between text-[11px] font-bold text-amber-300 bg-amber-950/80 backdrop-blur-md px-2.5 py-1 rounded border border-amber-500/30">
                          <span className="flex items-center gap-1">
                            <Calendar className="w-3 h-3 text-amber-400" />
                            {item.releaseDate}
                          </span>
                          <span className="text-[10px] text-amber-200 font-normal truncate">
                            {item.releaseNote || 'Upcoming'}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="p-4 flex-1 flex flex-col justify-between space-y-3">
                      <div>
                        <div className="flex items-baseline justify-between gap-2">
                          <h4 className="text-base font-bold text-white group-hover:text-red-400 transition-colors">
                            {item.title}
                          </h4>
                          <span className="text-xs text-zinc-400 font-mono">{item.year}</span>
                        </div>
                        <div className="flex items-center gap-2 mt-1 text-xs text-zinc-400">
                          <span>{item.genre}</span>
                          <span>•</span>
                          <span>{item.seasons} {item.episodes}</span>
                          <span>•</span>
                          <span className="text-amber-400">★ {item.ratingNum || 5}/5</span>
                        </div>
                        <p className="text-xs text-zinc-400 mt-2 line-clamp-2 leading-relaxed">
                          {item.synopsis || item.notes}
                        </p>
                      </div>

                      <div className="pt-2 border-t border-zinc-800/60 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-emerald-400">
                          {item.status}
                        </span>
                        <div className="flex items-center gap-3">
                          {(() => {
                            const reviewMap: Record<string, string> = {
                              'Stranger Things': '/reviews/stranger-things-5-anticipation-review.html',
                              'Severance': '/reviews/severance-season-2-analysis.html',
                              'The Bear': '/reviews/the-bear-season-3-breakdown.html',
                              'Dune: Part Two': '/reviews/dune-part-two-cinematic-review.html',
                              'The Last of Us': '/reviews/the-last-of-us-season-2-expectations.html',
                              'Fallout': '/reviews/fallout-season-1-adaptation-review.html',
                              'Shōgun': '/reviews/shogun-masterpiece-review.html',
                              'Arcane': '/reviews/arcane-act-breakdown.html',
                            };
                            const reviewUrl = reviewMap[item.title];
                            return reviewUrl ? (
                              <a
                                href={reviewUrl}
                                className="text-xs font-semibold text-red-400 hover:text-red-300 hover:underline no-underline"
                              >
                                Review
                              </a>
                            ) : null;
                          })()}
                          <button
                            type="button"
                            onClick={() => handleOpenDetails(item)}
                            className="text-xs font-semibold text-zinc-300 hover:text-white flex items-center gap-1 cursor-pointer hover:underline"
                          >
                            Details &rarr;
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* 1B. ShowFlix Critical Reviews & Film Criticism Hub */}
            <div className="space-y-6 pt-4 border-t border-zinc-800/60">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div className="space-y-1">
                  <span className="text-xs font-bold text-red-500 uppercase tracking-wider flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    ShowFlix Critical Desk • 8 Long-Form Reviews
                  </span>
                  <h3 className="text-xl sm:text-2xl font-black text-white tracking-tight">
                    In-Depth Series &amp; Film Reviews
                  </h3>
                  <p className="text-xs sm:text-sm text-zinc-400 max-w-2xl">
                    Original critical analysis, screenplay breakdowns, and 5-star editorial verdicts across major streaming releases.
                  </p>
                </div>
                <a
                  href="/reviews/"
                  className="inline-flex items-center gap-1.5 text-xs text-white font-bold bg-red-600 hover:bg-red-700 px-4 py-2 rounded-lg transition-all no-underline self-start sm:self-auto shadow"
                >
                  Browse All Critical Reviews &rarr;
                </a>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {[
                  {
                    href: '/reviews/severance-season-2-analysis.html',
                    platform: 'Apple TV+',
                    rating: '5.0 / 5',
                    title: 'Severance Season 2 Review',
                    desc: 'Lumon corporate horror, identity partitioning, and Macrodata mysteries analyzed.',
                  },
                  {
                    href: '/reviews/shogun-masterpiece-review.html',
                    platform: 'FX / Disney+',
                    rating: '5.0 / 5',
                    title: 'Shōgun Masterpiece Analysis',
                    desc: 'How Hiroyuki Sanada and Anna Sawai delivered modern prestige television’s finest epic.',
                  },
                  {
                    href: '/reviews/fallout-season-1-adaptation-review.html',
                    platform: 'Prime Video',
                    rating: '4.8 / 5',
                    title: 'Fallout Season 1 Review',
                    desc: 'Retro-futuristic wasteland worldbuilding, Vault-Tec satire, and Walton Goggins’ Ghoul.',
                  },
                  {
                    href: '/reviews/the-bear-season-3-breakdown.html',
                    platform: 'FX / Disney+',
                    rating: '4.8 / 5',
                    title: 'The Bear Season 3 Breakdown',
                    desc: 'Culminating culinary grief, impressionistic montage pacing, and Michelin ambition.',
                  },
                  {
                    href: '/reviews/arcane-act-breakdown.html',
                    platform: 'Netflix',
                    rating: '5.0 / 5',
                    title: 'Arcane Critical Review',
                    desc: 'Fortiche’s 2.5D painterly revolution and the tragic divergence of Vi and Jinx.',
                  },
                  {
                    href: '/reviews/dune-part-two-cinematic-review.html',
                    platform: 'Max / WB',
                    rating: '5.0 / 5',
                    title: 'Dune: Part Two Cinematic Review',
                    desc: 'Denis Villeneuve’s anti-messianic sci-fi triumph and infrared Giedi Prime spectacle.',
                  },
                  {
                    href: '/reviews/stranger-things-5-anticipation-review.html',
                    platform: 'Netflix',
                    rating: '4.9 / 5',
                    title: 'Stranger Things Finale Analysis',
                    desc: 'Hawkins quarantine stakes, Vecna’s Upside Down origins, and the 80s saga’s culmination.',
                  },
                  {
                    href: '/reviews/the-last-of-us-season-2-expectations.html',
                    platform: 'HBO / Max',
                    rating: '4.9 / 5',
                    title: 'The Last of Us Season 2 Preview',
                    desc: 'Moral ambiguity, Jackson to Seattle, and the brutal cost of unforgiven vengeance.',
                  },
                ].map((rev) => (
                  <a
                    key={rev.href}
                    href={rev.href}
                    className="p-4 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-red-600/50 transition-all group flex flex-col justify-between no-underline"
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-[10px] font-bold">
                        <span className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-300 uppercase tracking-wider">
                          {rev.platform}
                        </span>
                        <span className="text-amber-400">★ {rev.rating}</span>
                      </div>
                      <h4 className="text-sm font-bold text-white group-hover:text-red-400 transition-colors">
                        {rev.title}
                      </h4>
                      <p className="text-xs text-zinc-400 leading-relaxed line-clamp-3">
                        {rev.desc}
                      </p>
                    </div>
                    <span className="text-[11px] text-red-400 font-bold mt-3 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                      Read Review &rarr;
                    </span>
                  </a>
                ))}
              </div>
            </div>

            {/* 2. Platform Capabilities Grid */}
            <div className="space-y-6 pt-4 border-t border-zinc-800/60">
              <div className="text-center max-w-xl mx-auto space-y-2">
                <h3 className="text-xl sm:text-2xl font-black text-white">
                  Why Film &amp; TV Fans Choose ShowFlix
                </h3>
                <p className="text-xs sm:text-sm text-zinc-400">
                  Built for entertainment collectors who want complete ownership and lightning-fast tracking.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="p-4 rounded-xl bg-zinc-900/50 border border-zinc-800 space-y-2">
                  <div className="w-8 h-8 rounded-lg bg-red-600/10 text-red-500 flex items-center justify-center font-bold text-sm">
                    <Tv className="w-4 h-4" />
                  </div>
                  <h4 className="text-sm font-bold text-white">One-Tap Episode Tracking</h4>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Easily increment episodes with one click, auto-roll over into new seasons, and track exact completion percentages.
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-zinc-900/50 border border-zinc-800 space-y-2">
                  <div className="w-8 h-8 rounded-lg bg-amber-600/10 text-amber-500 flex items-center justify-center font-bold text-sm">
                    <Calendar className="w-4 h-4" />
                  </div>
                  <h4 className="text-sm font-bold text-white">Release Radar &amp; Countdowns</h4>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Live ticking countdown timers for upcoming premieres and weekly air schedules so you never miss an episode.
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-zinc-900/50 border border-zinc-800 space-y-2">
                  <div className="w-8 h-8 rounded-lg bg-emerald-600/10 text-emerald-500 flex items-center justify-center font-bold text-sm">
                    <Table className="w-4 h-4" />
                  </div>
                  <h4 className="text-sm font-bold text-white">Two-Way Cloud Sheets Sync</h4>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Direct sync with your personal Google Drive spreadsheet. Your data stays 100% yours, offline-ready and portable.
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-zinc-900/50 border border-zinc-800 space-y-2">
                  <div className="w-8 h-8 rounded-lg bg-cyan-600/10 text-cyan-500 flex items-center justify-center font-bold text-sm">
                    <Layers className="w-4 h-4" />
                  </div>
                  <h4 className="text-sm font-bold text-white">Household Profiles</h4>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Separate viewing queues for everyone in your home with customized color themes, avatars, and priority watchlists.
                  </p>
                </div>
              </div>
            </div>

            {/* 3. Frequently Asked Questions (FAQ) */}
            <div className="space-y-6 pt-4 border-t border-zinc-800/60">
              <div className="text-center max-w-xl mx-auto space-y-2">
                <h3 className="text-xl sm:text-2xl font-black text-white">
                  Frequently Asked Questions
                </h3>
                <p className="text-xs sm:text-sm text-zinc-400">
                  Everything you need to know about setting up and using ShowFlix.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-zinc-900/40 border border-zinc-800/80 space-y-1.5">
                  <h5 className="text-sm font-bold text-white">What is ShowFlix?</h5>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    ShowFlix is a personal movie and television tracking platform designed to help entertainment enthusiasts organize watchlists, log viewed episodes, and stay notified about upcoming releases.
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-zinc-900/40 border border-zinc-800/80 space-y-1.5">
                  <h5 className="text-sm font-bold text-white">Do I need to pay for ShowFlix?</h5>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    No, ShowFlix is 100% free. All tracking tools, cloud synchronization features, and release countdown radars are available at no charge.
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-zinc-900/40 border border-zinc-800/80 space-y-1.5">
                  <h5 className="text-sm font-bold text-white">How does Google Sheets synchronization work?</h5>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    ShowFlix communicates directly with your personal Google Drive via the official Google Sheets API. You maintain complete ownership of your library in your own spreadsheet.
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-zinc-900/40 border border-zinc-800/80 space-y-1.5">
                  <h5 className="text-sm font-bold text-white">Can I track both movies and TV series?</h5>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Yes. ShowFlix has dedicated tracking flows for episodic series (with seasons and episode counts) as well as feature films and movies.
                  </p>
                </div>
              </div>
            </div>

            {/* 4. ShowFlix Editorial Guides & In-Depth Articles */}
            <div className="space-y-6 pt-4 border-t border-zinc-800/60">
              <div className="text-center max-w-xl mx-auto space-y-2">
                <span className="text-xs font-bold text-amber-500 uppercase tracking-wider flex items-center justify-center gap-1.5">
                  <BookOpen className="w-3.5 h-3.5" />
                  ShowFlix Editorial &amp; Publications
                </span>
                <h3 className="text-xl sm:text-2xl font-black text-white">
                  Guides, Platform Comparisons &amp; Release Radars
                </h3>
                <p className="text-xs sm:text-sm text-zinc-400">
                  Read our independent articles on streaming strategy, episode math, and upcoming entertainment premieres.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <a
                  href="/guides/tv-series-tracking-guide.html"
                  className="p-5 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-red-600/40 transition-all group flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded bg-red-600/20 text-red-400 border border-red-600/30">
                      Editorial Guide
                    </span>
                    <h4 className="text-base font-bold text-white group-hover:text-red-400 transition-colors">
                      The Ultimate TV Series &amp; Episode Tracking Guide
                    </h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Master season progression, avoid split-season hiatus confusion, and learn why open spreadsheet sync outperforms closed proprietary apps.
                    </p>
                  </div>
                  <span className="text-xs text-red-500 font-bold mt-4 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                    Read Complete Guide &rarr;
                  </span>
                </a>

                <a
                  href="/guides/streaming-guide-2025.html"
                  className="p-5 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-amber-500/40 transition-all group flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/20 text-amber-400 border border-amber-500/30">
                      Platform Analysis
                    </span>
                    <h4 className="text-base font-bold text-white group-hover:text-amber-400 transition-colors">
                      Streaming Platforms Compared (2025 Breakdown)
                    </h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Compare 4K HDR bitrates, prestige drama catalogues, and monthly subscription tiers across Netflix, Apple TV+, Max, Disney+, and Prime Video.
                    </p>
                  </div>
                  <span className="text-xs text-amber-400 font-bold mt-4 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                    Read Comparison &rarr;
                  </span>
                </a>

                <a
                  href="/guides/upcoming-releases-radar.html"
                  className="p-5 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-emerald-500/40 transition-all group flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                      Release Calendar
                    </span>
                    <h4 className="text-base font-bold text-white group-hover:text-emerald-400 transition-colors">
                      ShowFlix Release Radar: Most Anticipated Premieres
                    </h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Countdown dates and production intel for Stranger Things S5, Severance S2, The Last of Us S2, and major theatrical franchise releases.
                    </p>
                  </div>
                  <span className="text-xs text-emerald-400 font-bold mt-4 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                    View Release Calendar &rarr;
                  </span>
                </a>

                <a
                  href="/guides/watchlist-organization.html"
                  className="p-5 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-cyan-500/40 transition-all group flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-400 border border-cyan-500/30">
                      Curation Strategy
                    </span>
                    <h4 className="text-base font-bold text-white group-hover:text-cyan-400 transition-colors">
                      How to Build the Perfect Watchlist &amp; Beat Fatigue
                    </h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Overcome the Paradox of Choice with our 3-Tier Watchlist methodology, household profiles, and intentional personal movie archives.
                    </p>
                  </div>
                  <span className="text-xs text-cyan-400 font-bold mt-4 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                    Read Curation Guide &rarr;
                  </span>
                </a>

                <a
                  href="/guides/offline-media-tracking-guide.html"
                  className="p-5 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-pink-500/40 transition-all group flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded bg-pink-500/20 text-pink-400 border border-pink-500/30">
                      Architecture &amp; Privacy
                    </span>
                    <h4 className="text-base font-bold text-white group-hover:text-pink-400 transition-colors">
                      Data Ownership vs Cloud Lock-in: Open Spreadsheets Compared
                    </h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Why user-owned Google Sheets outlast closed tracking startups and protect decades of personal entertainment records.
                    </p>
                  </div>
                  <span className="text-xs text-pink-400 font-bold mt-4 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                    Read Architecture Guide &rarr;
                  </span>
                </a>

                <a
                  href="/guides/binge-watching-psychology-guide.html"
                  className="p-5 rounded-xl bg-zinc-900/60 border border-zinc-800/80 hover:border-purple-500/40 transition-all group flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded bg-purple-500/20 text-purple-400 border border-purple-500/30">
                      Psychology
                    </span>
                    <h4 className="text-base font-bold text-white group-hover:text-purple-400 transition-colors">
                      The Psychology of Binge-Watching &amp; Episode Pacing
                    </h4>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      How all-at-once drops impact narrative retention and how mindful episode tracking restores true viewing satisfaction.
                    </p>
                  </div>
                  <span className="text-xs text-purple-400 font-bold mt-4 inline-flex items-center gap-1 group-hover:translate-x-1 transition-transform">
                    Read Psychology Guide &rarr;
                  </span>
                </a>
              </div>
            </div>
          </section>
        </div>
      );
    }

    if (showStatsModal && shows.length > 0) {
      return (
        <div className="w-full animate-in fade-in duration-200">
          <DashboardStats
            shows={shows}
            onClose={() => setShowStatsModal(false)}
            onOpenDetails={handleOpenDetails}
          />
        </div>
      );
    }

    return (
      <div className="w-full">
        {shows.length === 0 ? (
          isSyncing ? (
            /* Loading Skeleton / Structure - Never Blank */
            <div className="w-full space-y-8 animate-in fade-in duration-300">
              {/* Hero Skeleton Billboard */}
              <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
                <div className="relative w-full h-[280px] sm:h-[360px] md:h-[420px] rounded-2xl overflow-hidden bg-gradient-to-t from-zinc-950 via-zinc-900/80 to-zinc-900/40 border border-zinc-800/80 p-6 md:p-10 flex flex-col justify-end shadow-2xl">
                  {/* Glowing ambient background pulse */}
                  <div className="absolute inset-0 bg-gradient-to-r from-red-950/20 via-transparent to-red-950/10 pointer-events-none animate-pulse" />
                  
                  <div className="max-w-2xl space-y-4 relative z-10">
                    <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-red-600/20 border border-red-500/40 text-red-400 text-xs font-semibold tracking-wide uppercase">
                      <div className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                      <span>Connecting Google Sheet &amp; Loading Catalog...</span>
                    </div>

                    <div className="h-8 sm:h-12 w-3/4 sm:w-96 bg-zinc-800/80 rounded-lg animate-pulse" />
                    
                    <div className="space-y-2">
                      <div className="h-3.5 w-full max-w-md bg-zinc-800/60 rounded animate-pulse" />
                      <div className="h-3.5 w-4/5 max-w-sm bg-zinc-800/40 rounded animate-pulse" />
                    </div>

                    <div className="flex items-center gap-3 pt-2">
                      <div className="h-10 w-28 bg-red-600/40 rounded-lg animate-pulse" />
                      <div className="h-10 w-32 bg-zinc-800/60 rounded-lg animate-pulse" />
                    </div>
                  </div>
                </div>
              </div>

              {/* Shimmering Shelf Rows */}
              <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8 pb-16">
                {/* Skeleton Shelf 1: Watching Now */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-zinc-800/60 pb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm sm:text-base font-bold text-white tracking-wide">⭐ Watching Now</span>
                      <span className="text-[11px] text-zinc-500 font-medium animate-pulse">(Loading titles...)</span>
                    </div>
                    <div className="h-4 w-16 bg-zinc-800/60 rounded animate-pulse" />
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3 sm:gap-4">
                    {[1, 2, 3, 4, 5, 6].map((i) => (
                      <div
                        key={i}
                        className="relative aspect-[2/3] rounded-xl border border-zinc-800/80 bg-gradient-to-b from-zinc-800/70 via-zinc-900/60 to-zinc-900/90 p-3 flex flex-col justify-between overflow-hidden shadow-lg animate-pulse"
                        style={{ animationDelay: `${i * 100}ms` }}
                      >
                        <div className="flex justify-between items-start">
                          <div className="h-3 w-10 bg-zinc-700/60 rounded" />
                          <div className="h-3 w-8 bg-zinc-700/40 rounded" />
                        </div>
                        <div className="flex flex-col items-center justify-center my-auto py-4 text-center">
                          <Film className="w-6 h-6 text-zinc-700 animate-pulse mb-2" />
                        </div>
                        <div className="space-y-1.5">
                          <div className="h-3 w-4/5 bg-zinc-700/70 rounded" />
                          <div className="w-full bg-zinc-800 h-1.5 rounded-full overflow-hidden">
                            <div className="bg-red-600/50 h-full w-2/3" />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Skeleton Shelf 2: Watchlist & Queue */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-zinc-800/60 pb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm sm:text-base font-bold text-white tracking-wide">🎬 Watchlist &amp; Queue</span>
                      <span className="text-[11px] text-zinc-500 font-medium animate-pulse">(Loading titles...)</span>
                    </div>
                    <div className="h-4 w-16 bg-zinc-800/60 rounded animate-pulse" />
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3 sm:gap-4">
                    {[1, 2, 3, 4, 5, 6].map((i) => (
                      <div
                        key={i}
                        className="relative aspect-[2/3] rounded-xl border border-zinc-800/80 bg-gradient-to-b from-zinc-800/70 via-zinc-900/60 to-zinc-900/90 p-3 flex flex-col justify-between overflow-hidden shadow-lg animate-pulse"
                        style={{ animationDelay: `${(i + 2) * 100}ms` }}
                      >
                        <div className="flex justify-between items-start">
                          <div className="h-3 w-10 bg-zinc-700/60 rounded" />
                          <div className="h-3 w-8 bg-zinc-700/40 rounded" />
                        </div>
                        <div className="flex flex-col items-center justify-center my-auto py-4 text-center">
                          <Tv className="w-6 h-6 text-zinc-700 animate-pulse mb-2" />
                        </div>
                        <div className="space-y-1.5">
                          <div className="h-3 w-3/4 bg-zinc-700/70 rounded" />
                          <div className="h-2.5 w-1/2 bg-zinc-700/40 rounded" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* TRULY EMPTY STATE (Sync complete, 0 titles found) */
            <div className="w-full space-y-6">
              {/* Top Welcome / Intro Banner */}
              <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
                <div className="rounded-2xl bg-gradient-to-r from-zinc-900/90 via-zinc-900/70 to-red-950/30 border border-zinc-800/80 p-6 md:p-8 relative overflow-hidden shadow-2xl backdrop-blur-sm">
                  <div className="max-w-2xl space-y-3 relative z-10">
                    <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-red-600/15 border border-red-500/30 text-red-400 text-xs font-semibold tracking-wide uppercase">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Your Personal Entertainment Hub</span>
                    </div>
                    <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-white tracking-tight">
                      ShowFlix — Track Movies &amp; Series
                    </h1>
                    <p className="text-xs sm:text-sm text-zinc-300 leading-relaxed max-w-xl">
                      Organise your watchlist, track release dates, monitor episode progress, and discover new shows with seamless Google Sheets synchronization.
                    </p>
                  </div>
                </div>
              </div>

              {/* Empty Library Action Card */}
              <div className="max-w-md mx-auto px-4 py-8 text-center space-y-5">
                <div className="w-16 h-16 bg-[#E50914]/10 border border-[#E50914]/30 rounded-2xl flex items-center justify-center mx-auto text-[#E50914] shadow-xl shadow-red-950/20">
                  <Plus className="w-8 h-8" />
                </div>
                <div className="space-y-2">
                  <h2 className="text-xl font-bold text-white">Your library is empty — add your first show to get started!</h2>
                  <p className="text-xs text-zinc-400 max-w-sm mx-auto leading-relaxed">
                    You have successfully connected your Google Sheet! Now you can start adding movies and series to your personal list.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddModal(true)}
                  className="inline-flex items-center gap-2 bg-[#E50914] hover:bg-[#B80710] text-white text-xs font-bold px-6 py-3.5 rounded-lg shadow-xl shadow-red-900/30 transition-all uppercase tracking-wider cursor-pointer hover:scale-105"
                >
                  <Plus className="w-4 h-4" />
                  Add Your First Show
                </button>
              </div>

              {/* Shelf Placeholders */}
              <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8 pb-16">
                {/* Shelf Placeholder: Watching Now */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-zinc-800/60 pb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm sm:text-base font-bold text-white tracking-wide">⭐ Watching Now</span>
                      <span className="text-[11px] text-zinc-500 font-medium">(Track episode progress)</span>
                    </div>
                    <span className="text-xs text-red-500/80 font-semibold cursor-pointer hover:underline" onClick={() => setShowAddModal(true)}>+ Add Show</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3 sm:gap-4">
                    {[1, 2, 3, 4, 5, 6].map((i) => (
                      <div
                        key={i}
                        onClick={() => setShowAddModal(true)}
                        className="group relative aspect-[2/3] rounded-xl border border-zinc-800/80 bg-zinc-900/50 hover:bg-zinc-900/90 hover:border-red-600/50 transition-all flex flex-col justify-between p-3 cursor-pointer overflow-hidden"
                      >
                        <div className="flex justify-between items-start">
                          <span className="text-[10px] uppercase font-bold text-zinc-500 tracking-wider">Series</span>
                          <span className="text-[10px] text-zinc-600">S1 • E{i}</span>
                        </div>
                        <div className="flex flex-col items-center justify-center my-auto py-4 text-center">
                          <Film className="w-6 h-6 text-zinc-700 group-hover:text-red-500 transition-colors mb-2" />
                          <span className="text-xs text-zinc-400 group-hover:text-white font-medium">+ Add Title</span>
                        </div>
                        <div className="w-full bg-zinc-800 h-1 rounded-full overflow-hidden">
                          <div className="bg-red-600/40 h-full" style={{ width: `${i * 15}%` }}></div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Shelf Placeholder: Watchlist & Queue */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-zinc-800/60 pb-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm sm:text-base font-bold text-white tracking-wide">🎬 Watchlist &amp; Queue</span>
                      <span className="text-[11px] text-zinc-500 font-medium">(Planned to watch)</span>
                    </div>
                    <span className="text-xs text-red-500/80 font-semibold cursor-pointer hover:underline" onClick={() => setShowAddModal(true)}>+ Add Show</span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3 sm:gap-4">
                    {[1, 2, 3, 4, 5, 6].map((i) => (
                      <div
                        key={i}
                        onClick={() => setShowAddModal(true)}
                        className="group relative aspect-[2/3] rounded-xl border border-zinc-800/80 bg-zinc-900/50 hover:bg-zinc-900/90 hover:border-red-600/50 transition-all flex flex-col justify-between p-3 cursor-pointer overflow-hidden"
                      >
                        <div className="flex justify-between items-start">
                          <span className="text-[10px] uppercase font-bold text-zinc-500 tracking-wider">Queue</span>
                          <span className="text-[10px] text-amber-500/70">★ 4.{i}</span>
                        </div>
                        <div className="flex flex-col items-center justify-center my-auto py-4 text-center">
                          <Tv className="w-6 h-6 text-zinc-700 group-hover:text-red-500 transition-colors mb-2" />
                          <span className="text-xs text-zinc-400 group-hover:text-white font-medium">+ Add Show</span>
                        </div>
                        <span className="text-[10px] text-zinc-600 truncate text-center">Plan to Watch</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )
        ) : (
          <>
            {/* If user is not searching or filtering, show Netflix Hero Billboard */}
            {!isAnyFilterActive && (
              <HeroBillboard
                show={featuredShow}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onSelectNextFeatured={() => setFeaturedIndex((prev) => prev + 1)}
                onSelectPrevFeatured={() => setFeaturedIndex((prev) => (prev > 0 ? prev - 1 : Math.max(0, shows.length - 1)))}
                itemCount={shows.filter((s) => s.status === '⏳ Watching').length > 0 ? shows.filter((s) => s.status === '⏳ Watching').length : shows.length}
                currentIndex={featuredIndex}
                onSelectIndex={(idx) => setFeaturedIndex(idx)}
              />
            )}
            {!searchQuery && (
              <MainPageReleaseRadarBanner
                shows={shows}
                onOpenDetails={(s) => setSelectedShow(s)}
              />
            )}

        {/* Master Tracker Summary & Quick Filters Bar (Top) */}
        {renderMasterTrackerOverviewBar('top')}

        {/* Filter / Search results view */}
        {isAnyFilterActive && (
          <section ref={filteredSectionRef} className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-4 space-y-4">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3 flex-wrap gap-2">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Filter className="w-4 h-4 text-red-500 preserve-theme-color" />
                  <h2 className="text-lg font-bold text-white">
                    {searchQuery
                      ? `Search: "${searchQuery}"`
                      : activeFilter !== 'all'
                      ? activeFilter === 'All Titles'
                        ? '🎬 All Titles'
                        : activeFilter === 'Series'
                        ? '📺 TV Series'
                        : activeFilter === 'Movie'
                        ? '🎬 Movies & Films'
                        : activeFilter === '⏳ Watching'
                        ? '⏳ Currently Watching'
                        : activeFilter === '✅ Watched'
                        ? '✅ Completed & Watched'
                        : activeFilter === '⭐ Top Rated' || activeFilter === 'Top Rated'
                        ? '⭐ Top Rated Titles (4–5 Stars)'
                        : activeFilter === '⏰ Coming Soon' || activeFilter === 'Coming Soon'
                        ? '⏰ Upcoming Release Dates & Premieres'
                        : activeFilter === '🎯 High-Priority Wishlist' || activeFilter === '🎯 High Priority' || activeFilter === 'High Priority'
                        ? '🎯 High-Priority Wishlist'
                        : activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist'
                        ? '🎁 Wishlist'
                        : activeFilter
                      : selectedPlatform !== 'all'
                      ? `Platform: ${selectedPlatform}`
                      : selectedYear !== 'all'
                      ? `Year: ${selectedYear}`
                      : 'Filtered Results'}
                  </h2>
                  <span className="text-xs bg-zinc-800 text-zinc-300 px-2.5 py-0.5 rounded-full font-mono font-semibold border border-zinc-700">
                    {filteredShows.length} titles
                  </span>
                  {(activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist' || activeFilter === '🎯 High-Priority Wishlist') && wishlistShows.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowDecisionWheelModal(true)}
                      className="bg-amber-500 hover:bg-amber-400 text-zinc-950 font-black text-xs px-3 py-1 rounded-lg transition-all cursor-pointer flex items-center gap-1.5 shadow-md hover:scale-105 active:scale-95 ml-2"
                      title="Spin Wheel: Randomly pick a show from your Wishlist"
                    >
                      <span className="text-sm">🎡</span>
                      <span>Spin Wishlist Wheel</span>
                    </button>
                  )}
                </div>

                {/* Active Filter Chips Breakdown */}
                <div className="flex flex-col gap-3 pt-2 text-xs">
                  <div className="flex items-center gap-2 flex-wrap">
                    {searchQuery && (
                      <span className="inline-flex items-center gap-1.5 bg-red-950/80 text-red-300 border border-red-800/60 px-2.5 py-1 rounded-full shadow-sm">
                        <span className="opacity-70">Search:</span>
                        <span className="font-bold">"{searchQuery}"</span>
                        <button onClick={() => setSearchQuery('')} className="hover:text-white ml-0.5 p-0.5 rounded-full hover:bg-red-800/50 transition-colors">
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    )}
                    {activeFilter !== 'all' && (
                      <span className="inline-flex items-center gap-1.5 bg-zinc-800 text-zinc-200 border border-zinc-700 px-2.5 py-1 rounded-full shadow-sm">
                        <span className="opacity-70 uppercase text-[9px] font-bold">Category:</span>
                        <span className="font-bold">{activeFilter}</span>
                        <button onClick={() => setActiveFilter('all')} className="hover:text-white ml-0.5 p-0.5 rounded-full hover:bg-zinc-700/50 transition-colors">
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    )}
                    {selectedYear !== 'all' && (
                      <span className="inline-flex items-center gap-1.5 bg-amber-950/70 text-amber-200 border border-amber-700/60 px-2.5 py-1 rounded-full shadow-sm">
                        <Calendar className="w-3 h-3 text-amber-400" />
                        <span className="opacity-70">Year:</span>
                        <span className="font-bold">{selectedYear}</span>
                        <button onClick={() => setSelectedYear('all')} className="hover:text-white ml-0.5 p-0.5 rounded-full hover:bg-amber-800/50 transition-colors">
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    )}

                    {(() => {
                      const hasSubFilters = Boolean(searchQuery || selectedPlatform !== 'all' || selectedYear !== 'all');
                      const isCategoryActive = activeFilter !== 'all' && activeFilter !== 'All Titles';
                      const categoryName =
                        activeFilter === 'Series'
                          ? 'Series'
                          : activeFilter === 'Movie'
                          ? 'Movies'
                          : activeFilter === '⏳ Watching'
                          ? 'Watching'
                          : activeFilter === '✅ Watched'
                          ? 'Watched'
                          : activeFilter === '⭐ Top Rated' || activeFilter === 'Top Rated'
                          ? 'Top Rated'
                          : activeFilter === '⏰ Coming Soon' || activeFilter === 'Coming Soon'
                          ? 'Coming Soon'
                          : activeFilter === '🎯 High-Priority Wishlist' || activeFilter === '🎯 High Priority' || activeFilter === 'High Priority'
                          ? 'High-Priority Wishlist'
                          : activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist'
                          ? 'Wishlist'
                          : activeFilter === '⏸️ Paused'
                          ? 'Paused'
                          : activeFilter === '❌ Dropped'
                          ? 'Dropped'
                          : activeFilter;

                      const resetLabel = isCategoryActive
                        ? hasSubFilters
                          ? `Reset to all ${categoryName}`
                          : 'View all titles'
                        : 'Reset to all';

                      return (
                        <button
                          onClick={() => {
                            const hasSub = Boolean(searchQuery || selectedPlatform !== 'all' || selectedYear !== 'all');
                            setSearchQuery('');
                            setSelectedPlatform('all');
                            setSelectedYear('all');
                            setSortOrder('title-asc');
                            if (!hasSub && isCategoryActive) {
                              // Already viewing all of this category, broaden to all titles
                              setActiveFilter('All Titles');
                            } else if (activeFilter === 'all') {
                              setActiveFilter('All Titles');
                            }
                            // Otherwise keeps activeFilter so Series + Netflix resets to Series (all)!
                          }}
                          className="text-xs text-zinc-200 hover:text-white bg-zinc-800/90 hover:bg-zinc-700 hover:border-zinc-500 px-3 py-1 rounded-full border border-zinc-700 transition-all duration-150 cursor-pointer flex items-center gap-1.5 shadow-sm active:scale-[0.97] font-medium"
                          title={
                            isCategoryActive && hasSubFilters
                              ? `Reset platform, year, and search while staying in all ${categoryName}`
                              : 'Reset filters'
                          }
                        >
                          <RotateCcw className="w-3 h-3 text-zinc-400" />
                          <span>{resetLabel}</span>
                        </button>
                      );
                    })()}

                    {/* Sorting Dropdown relocated next to Reset */}
                    <div className="relative group">
                      <div className="absolute inset-y-0 left-2.5 flex items-center pointer-events-none text-zinc-500 group-focus-within:text-red-500 transition-colors">
                        <ArrowUpDown className="w-3 h-3" />
                      </div>
                      <select
                        value={sortOrder}
                        onChange={(e) => setSortOrder(e.target.value)}
                        className="bg-zinc-800/90 border border-zinc-700 text-zinc-300 text-[11px] font-bold rounded-full pl-7 pr-7 py-1 appearance-none focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500/50 transition-all cursor-pointer hover:bg-zinc-700 hover:text-white shadow-sm"
                      >
                        <option value="recently-added">Recently Added (Newest to Top)</option>
                        <option value="title-asc">Title (A-Z)</option>
                        <option value="title-desc">Title (Z-A)</option>
                        <option value="year-newest">Year (Newest)</option>
                        <option value="year-oldest">Year (Oldest)</option>
                        <option value="rating">Top Rated</option>
                        <option value="progress-desc">Progress % (High to Low)</option>
                        <option value="progress-asc">Progress % (Low to High)</option>
                      </select>
                      <div className="absolute inset-y-0 right-2.5 flex items-center pointer-events-none text-zinc-500">
                        <svg className="w-2.5 h-2.5 fill-current" viewBox="0 0 20 20">
                          <path d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" />
                        </svg>
                      </div>
                    </div>
                  </div>

                  {/* Platform Breakdown Row */}
                  <div className="flex flex-col gap-2 border-t border-zinc-800/50 pt-3">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        onClick={() => setSelectedPlatform('all')}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold transition-all ${
                          selectedPlatform === 'all'
                            ? 'bg-white text-black border-white shadow-lg'
                            : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:border-zinc-600 hover:text-zinc-200'
                        }`}
                      >
                        📺 All Platforms
                        <span className={`text-[10px] px-1.5 rounded-md ${selectedPlatform === 'all' ? 'bg-black/10' : 'bg-zinc-800'}`}>
                          {baseFilteredList.length}
                        </span>
                      </button>
                      {availablePlatforms.filter(p => p.count > 0 || PRESET_PLATFORMS.includes(p.raw)).map((platform) => (
                        <button
                          key={platform.raw}
                          onClick={() => setSelectedPlatform(platform.raw)}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold transition-all ${
                            selectedPlatform === platform.raw
                              ? 'bg-red-600 text-white border-red-500 shadow-lg shadow-red-900/20'
                              : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:border-red-500/50 hover:text-zinc-200'
                          }`}
                        >
                          {platform.raw}
                          <span className={`text-[10px] px-1.5 rounded-md ${selectedPlatform === platform.raw ? 'bg-black/20 text-white' : 'bg-zinc-800 text-zinc-500'}`}>
                            {platform.count}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

            </div>

            {filteredShows.length === 0 ? (
              <div className="py-16 text-center space-y-4 bg-[#181818] rounded-xl border border-zinc-800 p-6">
                <SlidersHorizontal className="w-10 h-10 text-zinc-600 mx-auto" />
                <div className="space-y-1">
                  <p className="text-zinc-200 font-semibold text-base">
                    No shows match your current filters
                  </p>
                  <p className="text-xs text-zinc-400 max-w-md mx-auto">
                    Try adjusting your platform, year, or category selection.
                  </p>
                </div>
                <div className="pt-2 flex items-center justify-center gap-2.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setSelectedPlatform('all');
                      setSelectedYear('all');
                      setSortOrder('title-asc');
                      if (activeFilter === 'all') {
                        setActiveFilter('All Titles');
                      }
                    }}
                    className="text-xs bg-red-600 hover:bg-red-500 text-white font-semibold px-4 py-2 rounded-md transition-colors shadow-md cursor-pointer"
                  >
                    {activeFilter !== 'all' && activeFilter !== 'All Titles'
                      ? `Reset to all ${
                          activeFilter === 'Series'
                            ? 'Series'
                            : activeFilter === 'Movie'
                            ? 'Movies'
                            : activeFilter === '⏳ Watching'
                            ? 'Watching'
                            : activeFilter === '✅ Watched'
                            ? 'Watched'
                            : activeFilter === '⭐ Top Rated' || activeFilter === 'Top Rated'
                            ? 'Top Rated'
                            : activeFilter === '⏰ Coming Soon' || activeFilter === 'Coming Soon'
                            ? 'Coming Soon'
                            : activeFilter === '🎁 Wishlist' || activeFilter === 'Wishlist'
                            ? 'Wishlist'
                            : activeFilter
                        }`
                      : 'Reset to all'}
                  </button>
                  {activeFilter !== 'all' && activeFilter !== 'All Titles' && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        setActiveFilter('All Titles');
                        setSelectedPlatform('all');
                        setSelectedYear('all');
                        setSortOrder('title-asc');
                      }}
                      className="text-xs bg-zinc-800 hover:bg-zinc-700 hover:text-white text-zinc-300 font-semibold px-4 py-2 rounded-md transition-colors border border-zinc-700 cursor-pointer"
                    >
                      View all titles
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-6">
                {/* Top Pagination Bar for Quick Navigation */}
                {(filteredShows.length > itemsPerPage || totalPages > 1) && (
                  <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-[#181818] border border-zinc-800 rounded-xl px-4 py-2.5 text-xs shadow-md">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-zinc-400 font-medium">Shows per page:</span>
                      {[50, 100, 200].map((num) => (
                        <button
                          key={num}
                          onClick={() => {
                            setItemsPerPage(num);
                            handlePageChange(1);
                          }}
                          className={`px-2.5 py-1 rounded font-mono font-bold transition-colors cursor-pointer ${
                            itemsPerPage === num
                              ? 'bg-red-600 text-white shadow-sm'
                              : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                          }`}
                        >
                          {num}
                        </button>
                      ))}
                      <span className="text-zinc-500 ml-2 font-mono">
                        Showing {(currentPage - 1) * itemsPerPage + 1}–{Math.min(currentPage * itemsPerPage, filteredShows.length)} of {filteredShows.length}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        onClick={() => handlePageChange(Math.max(currentPage - 1, 1))}
                        disabled={currentPage === 1}
                        className="px-2.5 py-1 rounded bg-zinc-800 text-zinc-300 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition-colors cursor-pointer"
                      >
                        Previous
                      </button>
                      
                      {Array.from({ length: totalPages }, (_, i) => i + 1)
                        .filter((page) => page === 1 || page === totalPages || Math.abs(page - currentPage) <= 2)
                        .map((page, idx, arr) => {
                          const prevPage = arr[idx - 1];
                          const showEllipsis = prevPage && page - prevPage > 1;
                          return (
                            <div key={page} className="flex items-center gap-1">
                              {showEllipsis && <span className="text-zinc-500 px-1">...</span>}
                              <button
                                onClick={() => handlePageChange(page)}
                                className={`w-7 h-7 rounded font-bold font-mono text-xs transition-colors cursor-pointer flex items-center justify-center ${
                                  currentPage === page
                                    ? 'bg-red-600 text-white shadow-md'
                                    : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                                }`}
                              >
                                {page}
                              </button>
                            </div>
                          );
                        })}

                      <button
                        onClick={() => handlePageChange(Math.min(currentPage + 1, totalPages))}
                        disabled={currentPage === totalPages}
                        className="px-2.5 py-1 rounded bg-zinc-800 text-zinc-300 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition-colors cursor-pointer"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 pt-2">
                  {paginatedShows.map((show) => (
                    <ShowCard
                      key={show.id}
                      show={show}
                      className="w-full"
                      onOpenDetails={handleOpenDetails}
                      onIncrementEpisode={handleIncrementEpisode}
                      onToggleStatus={handleToggleStatus}
                      onHoverEnter={handleHoverEnter}
                      onHoverLeave={handleHoverLeave}
                      viewerColors={viewerColors}
                    />
                  ))}
                </div>

                {/* Bottom Pagination & Items Per Page Controls */}
                {(filteredShows.length > itemsPerPage || totalPages > 1) && (
                  <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-6 border-t border-zinc-800 text-xs">
                    {/* Items per page 50 / 100 / 200 */}
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-zinc-400 font-medium">Shows per page:</span>
                      {[50, 100, 200].map((num) => (
                        <button
                          key={num}
                          onClick={() => {
                            setItemsPerPage(num);
                            handlePageChange(1);
                          }}
                          className={`px-2.5 py-1 rounded font-mono font-bold transition-colors cursor-pointer ${
                            itemsPerPage === num
                              ? 'bg-red-600 text-white shadow-sm'
                              : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                          }`}
                        >
                          {num}
                        </button>
                      ))}
                      <span className="text-zinc-500 ml-2">
                        Showing {(currentPage - 1) * itemsPerPage + 1}–{Math.min(currentPage * itemsPerPage, filteredShows.length)} of {filteredShows.length} titles
                      </span>
                    </div>

                    {/* Page navigation 1, 2, 3, 4, 5, 6... */}
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        onClick={() => handlePageChange(Math.max(currentPage - 1, 1))}
                        disabled={currentPage === 1}
                        className="px-3 py-1 rounded bg-zinc-800 text-zinc-300 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition-colors cursor-pointer"
                      >
                        Previous
                      </button>

                      {Array.from({ length: totalPages }, (_, i) => i + 1)
                        .filter((page) => {
                          return page === 1 || page === totalPages || Math.abs(page - currentPage) <= 2;
                        })
                        .map((page, idx, arr) => {
                          const prevPage = arr[idx - 1];
                          const showEllipsis = prevPage && page - prevPage > 1;
                          return (
                            <div key={page} className="flex items-center gap-1">
                              {showEllipsis && <span className="text-zinc-500 px-1">...</span>}
                              <button
                                onClick={() => handlePageChange(page)}
                                className={`w-8 h-8 rounded font-bold font-mono transition-colors cursor-pointer flex items-center justify-center ${
                                  currentPage === page
                                    ? 'bg-red-600 text-white shadow-md'
                                    : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                                }`}
                              >
                                {page}
                              </button>
                            </div>
                          );
                        })}

                      <button
                        onClick={() => handlePageChange(Math.min(currentPage + 1, totalPages))}
                        disabled={currentPage === totalPages}
                        className="px-3 py-1 rounded bg-zinc-800 text-zinc-300 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition-colors cursor-pointer"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Active Profile Filter Indicator Banner */}
        {activeProfile && (
          <div className="max-w-7xl mx-auto px-2 sm:px-6 lg:px-8 pt-4 pb-1">
            <div
              className="flex items-center justify-between px-3.5 py-2.5 rounded-xl border backdrop-blur-sm shadow-md transition-all"
              style={{
                backgroundColor: `${getViewerColor(activeProfile, viewerColors)}15`,
                borderColor: `${getViewerColor(activeProfile, viewerColors)}40`,
              }}
            >
              <div className="flex items-center gap-2.5">
                <div
                  className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white shadow-sm"
                  style={{ backgroundColor: getViewerColor(activeProfile, viewerColors) }}
                >
                  {activeProfile.charAt(0).toUpperCase()}
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-xs sm:text-sm font-bold text-white">
                    Active Profile: <span style={{ color: getViewerColor(activeProfile, viewerColors) }}>{activeProfile}</span>
                  </span>
                  <span className="text-[11px] text-zinc-400 hidden sm:inline font-medium">
                    (Showing titles for this viewer)
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleSwitchProfile('')}
                className="text-xs font-semibold px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 hover:text-white transition-colors cursor-pointer border border-zinc-700"
              >
                👥 View All Profiles
              </button>
            </div>
          </div>
        )}

        {/* Netflix Category Shelves (Default Home) */}
        {!isAnyFilterActive && (
          <div className="space-y-4 sm:space-y-6 pt-2">
            {/* Recently Added Section */}
            <ShowRow
              id="recently-added"
              title="✨ Recently Added"
              subtitle="Latest additions to your tracker"
              shows={recentlyAddedShows}
              isLoading={isSyncing}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onToggleStatus={handleToggleStatus}
              onTitleClick={() => setActiveFilter('All Titles')}
              onHoverEnter={handleHoverEnter}
              onHoverLeave={handleHoverLeave}
              viewerColors={viewerColors}
              emptyState={{
                type: 'recently-added',
                title: 'No Recently Added Shows',
                description: 'Your recent additions shelf is empty. Add new movies or TV series to start tracking dates, platform availability, and your personal ratings.',
                actionLabel: '+ Add Show',
                onAction: () => setShowAddModal(true),
                tipText: 'New entries are automatically sorted to the front so you always see your latest additions.',
                badge: 'RECENT FEED EMPTY',
              }}
            />

            {/* Continue Watching Row */}
            <ShowRow
              id="continue-watching"
              title="Continue Watching"
              subtitle="Pick up right where you left off"
              shows={continueWatching.slice(0, 20)}
              isLoading={isSyncing}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onToggleStatus={handleToggleStatus}
              onTitleClick={() => setActiveFilter('⏳ Watching')}
              onHoverEnter={handleHoverEnter}
              onHoverLeave={handleHoverLeave}
              viewerColors={viewerColors}
              emptyState={{
                type: 'continue-watching',
                title: 'No Shows In Progress Right Now',
                description: 'You don\'t have any titles currently marked as "Watching". Add a new show or mark an existing title from your library to track episodes, seasons, and progress bars here!',
                actionLabel: '+ Add Show',
                onAction: () => setShowAddModal(true),
                secondaryActionLabel: shows.length > 0 ? 'Explore All Titles' : undefined,
                onSecondaryAction: shows.length > 0 ? () => setActiveFilter('All Titles') : undefined,
                tipText: 'Tap the status button on any title card to switch it to "Watching" and resume right here.',
                badge: 'QUEUE READY',
              }}
            />

            {/* High-Priority Wishlist Shelf */}
            {highPriorityWishlistShows.length > 0 && (
              <ShowRow
                id="high-priority-wishlist-shelf"
                title="🎯 High-Priority Wishlist"
                subtitle="The top highest-priority shows from your Wishlist tab that you plan to start watching next."
                shows={highPriorityWishlistShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setActiveFilter('🎯 High-Priority Wishlist')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}

            {/* Wishlist Sheet Shelf */}
            {wishlistShows.length > 0 ? (
              <ShowRow
                id="wishlist-shelf"
                title="🎁 Your Wishlist"
                titleInlineAction={
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowDecisionWheelModal(true);
                    }}
                    className="group bg-amber-500 hover:bg-amber-400 text-zinc-950 font-black text-xs px-2.5 py-1 rounded-lg transition-all cursor-pointer inline-flex items-center gap-1 shadow-md hover:scale-105 active:scale-95 shadow-amber-950/40 ml-1"
                    title="Spin Wheel: Randomly pick a show from your Wishlist"
                  >
                    <span className="text-sm inline-block animate-[spin_6s_linear_infinite] group-hover:animate-[spin_1s_linear_infinite] group-hover:scale-110 transition-transform">🎡</span>
                    <span>Spin Wheel</span>
                  </button>
                }
                shows={wishlistShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setActiveFilter('🎁 Wishlist')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            ) : (
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-6 text-center my-4 shadow-xl">
                <div className="text-3xl mb-2">🎁</div>
                <h3 className="text-white font-bold text-base mb-1">No items in Wishlist</h3>
                <p className="text-zinc-400 text-xs mb-4">Add shows to your Wishlist tab in Google Sheets starting at Row 4 to track them here!</p>
                <button
                  type="button"
                  onClick={() => setShowAddModal(true)}
                  className="bg-amber-500 hover:bg-amber-400 text-zinc-950 font-black text-xs px-4 py-2 rounded-lg transition-all cursor-pointer shadow-md hover:scale-105 active:scale-95"
                >
                  + Add to Wishlist
                </button>
              </div>
            )}

            {/* Coming Soon & Premieres Showcase Shelf */}
            {comingSoonShows.length > 0 && (
              <ShowRow
                id="coming-soon-shelf"
                title="⏰ Upcoming Release Dates"
                subtitle="Shows with upcoming release dates"
                shows={comingSoonShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setActiveFilter('⏰ Coming Soon')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}

            {/* Top Rated Row */}
            <ShowRow
              id="top-rated"
              title="Top Rated &amp; Great Picks"
              shows={topRated.slice(0, 20)}
              isLoading={isSyncing}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onToggleStatus={handleToggleStatus}
              onTitleClick={() => setActiveFilter('⭐ Top Rated')}
              onHoverEnter={handleHoverEnter}
              onHoverLeave={handleHoverLeave}
              viewerColors={viewerColors}
            />

            {/* Netflix Originals & Shows */}
            <ShowRow
              id="netflix-shelf"
              title="On Netflix"
              shows={netflixShows.slice(0, 20)}
              isLoading={isSyncing}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onToggleStatus={handleToggleStatus}
              onTitleClick={() => setSelectedPlatform('Netflix')}
              onHoverEnter={handleHoverEnter}
              onHoverLeave={handleHoverLeave}
              viewerColors={viewerColors}
            />

            {/* Prime Video Hits */}
            <ShowRow
              id="prime-shelf"
              title="On Prime Video"
              shows={primeShows.slice(0, 20)}
              isLoading={isSyncing}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onToggleStatus={handleToggleStatus}
              onTitleClick={() => setSelectedPlatform('Prime Video')}
              onHoverEnter={handleHoverEnter}
              onHoverLeave={handleHoverLeave}
              viewerColors={viewerColors}
            />

            {/* Additional Platforms */}
            {disneyShows.length > 0 && (
              <ShowRow
                id="disney-shelf"
                title="On Disney+"
                shows={disneyShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setSelectedPlatform('Disney+')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}
            {appleShows.length > 0 && (
              <ShowRow
                id="apple-shelf"
                title="On Apple TV+"
                shows={appleShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setSelectedPlatform('Apple TV+')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}
            {paramountShows.length > 0 && (
              <ShowRow
                id="paramount-shelf"
                title="On Paramount+"
                shows={paramountShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setSelectedPlatform('Paramount+')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}
            {maxShows.length > 0 && (
              <ShowRow
                id="max-shelf"
                title="On Max / HBO"
                shows={maxShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setSelectedPlatform('Max')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}
            {skyShows.length > 0 && (
              <ShowRow
                id="sky-shelf"
                title="On Sky / Now"
                shows={skyShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setSelectedPlatform('Sky')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}

            {/* Watched / Finished Row */}
            <ShowRow
              id="watched-shelf"
              title="Completed &amp; Watched"
              subtitle="Everything you've finished"
              shows={watchedShows.slice(0, 20)}
              isLoading={isSyncing}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onToggleStatus={handleToggleStatus}
              onTitleClick={() => setActiveFilter('✅ Watched')}
              onHoverEnter={handleHoverEnter}
              onHoverLeave={handleHoverLeave}
              viewerColors={viewerColors}
            />

            {/* Paused & Dropped */}
            {pausedShows.length > 0 && (
              <ShowRow
                id="paused-dropped-shelf"
                title="Paused &amp; Dropped"
                subtitle="Titles currently on hold or dropped"
                shows={pausedShows.slice(0, 20)}
                isLoading={isSyncing}
                onOpenDetails={handleOpenDetails}
                onIncrementEpisode={handleIncrementEpisode}
                onToggleStatus={handleToggleStatus}
                onTitleClick={() => setActiveFilter('⏸️ Paused / ❌ Dropped')}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
                viewerColors={viewerColors}
              />
            )}
          </div>
        )}

            {/* Currently In-Progress & Top Rated Showcase at Main Page Bottom */}
            <ShowcaseSection
              shows={profileFilteredShows}
              onOpenDetails={handleOpenDetails}
              onIncrementEpisode={handleIncrementEpisode}
              onNavigateToFilter={(filter = 'All Titles', sort) => {
                setSearchQuery('');
                setSelectedPlatform('all');
                setSelectedYear('all');
                if (sort) {
                  setSortOrder(sort);
                }
                setActiveFilter(filter);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            />
          </>
        )}
      </div>
    );
  };

  return (
    <div
      style={{
        ['--theme-accent' as any]: accessibilitySettings.accentColor || '#E50914',
        ['--app-accent' as any]: accessibilitySettings.accentColor || '#E50914',
      }}
      className={`min-h-screen ${
        accessibilitySettings.contrastMode === 'high' ? 'high-contrast' : 'bg-[#141414]'
      } ${
        accessibilitySettings.textSize === 'large' ? 'accessible-large-text' : ''
      } ${
        accessibilitySettings.dyslexiaFont ? 'accessible-dyslexia-font' : ''
      } ${
        accessibilitySettings.reduceMotion ? 'accessible-reduce-motion' : ''
      } text-white flex flex-col selection:bg-[var(--app-accent)] selection:text-white font-sans antialiased`}
    >
      <Toaster position="bottom-center" toastOptions={{
        duration: 3500,
        style: {
          background: '#181818',
          color: '#fff',
          border: '1px solid #3f3f46',
        }
      }} />
      {/* Offline Indicator & Sync Queue Processor */}
      <OfflineIndicator onSyncOfflineQueue={handleSyncOfflineQueue} />

      {/* Floating Centered Back to Top Button */}
      {showScrollTop && !showStatsModal && (
        <button
          id="floating-back-to-top-btn"
          onClick={scrollToTop}
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 px-6 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold shadow-2xl shadow-black/80 hover:scale-105 active:scale-95 transition-all cursor-pointer text-xs sm:text-sm border border-red-500/40 animate-in fade-in slide-in-from-bottom-4 duration-200"
          title="Back to Top"
        >
          <ArrowUp className="w-4 h-4 animate-bounce-subtle" />
          <span>Back to Top</span>
        </button>
      )}

      {/* Top Navigation */}
      <Navbar
        user={user}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
        onOpenSync={() => setShowSyncModal(true)}
        onOpenAdd={() => setShowAddModal(true)}
        searchQuery={searchQuery}
        onSearchChange={(q) => {
          setSearchQuery(q);
          if (q) setShowStatsModal(false);
        }}
        activeFilter={activeFilter}
        onSelectFilter={(f) => {
          setShowStatsModal(false);
          setActiveFilter(f);
        }}
        selectedPlatform={selectedPlatform}
        onSelectPlatform={(p) => {
          setShowStatsModal(false);
          setSelectedPlatform(p);
        }}
        sheetConnected={Boolean(spreadsheetId)}
        sheetTitle={sheetTitle}
        shows={profileFilteredShows}
        isSyncing={isSyncing}
        lastSyncedAt={lastSyncedAt}
        autoSyncEnabled={autoSyncEnabled}
        onTriggerSync={() => syncGoogleSheet('force')}
        accessibilitySettings={accessibilitySettings}
        setAccessibilitySettings={setAccessibilitySettings}
        onOpenDashboard={() => setShowStatsModal(true)}
        isOnline={isOnline}
        syncFrequency={syncFrequency}
        onUpdateSyncFrequency={handleUpdateSyncFrequency}
        onOpenDetails={handleOpenDetails}
        activeProfile={activeProfile}
        onSwitchProfile={handleSwitchProfile}
        customViewers={customViewers}
        onUpdateCustomViewers={handleUpdateCustomViewers}
        viewerColors={viewerColors}
        onUpdateViewerColors={handleUpdateViewerColors}
        viewerAvatars={viewerAvatars}
        onUpdateViewerAvatars={handleUpdateViewerAvatars}
        alertIntervals={alertIntervals}
        onUpdateAlertIntervals={handleUpdateAlertIntervals}
        spreadsheetId={spreadsheetId}
        sheetName={sheetName}
        wishlistSheetName={wishlistSheetName}
        availableTabs={availableTabs}
        onConnect={handleConnectSheets}
        onDisconnect={handleDisconnectSheets}
        onToggleAutoSync={handleToggleAutoSync}
      />

      {spreadsheetId === 'demo-mode-preview' && (
        <div className="bg-gradient-to-r from-amber-950/90 via-amber-900/70 to-zinc-950 border-b border-amber-500/40 px-4 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-3 sticky top-16 z-30 shadow-lg">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="font-bold text-amber-300">Live Demo Mode Active:</span>
            <span className="text-zinc-300">You are browsing sample titles with full interactive episode counters and release radar.</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setSpreadsheetId('');
              setShows([]);
              setSheetTitle('');
              showToast('Returned to tracker setup screen');
            }}
            className="px-3 py-1 bg-amber-500 hover:bg-amber-400 text-black font-extrabold rounded text-[11px] shrink-0 transition-colors cursor-pointer shadow"
          >
            Connect Your Own Google Sheet &rarr;
          </button>
        </div>
      )}

      <main className={`flex-1 pb-8 w-full max-w-full overflow-x-hidden ${!isAnyFilterActive && !showStatsModal ? 'pt-0' : showStatsModal ? 'pt-24' : 'pt-16'}`}>
        {renderMainContent()}
      </main>

      {/* Bottom Help & Support Banner */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mb-8 mt-6">
        <div className="rounded-2xl bg-gradient-to-r from-zinc-900 via-zinc-900 to-zinc-950 border border-zinc-800/90 p-5 sm:p-7 flex flex-col md:flex-row items-center justify-between gap-5 shadow-2xl relative overflow-hidden">
          {/* Subtle ambient glows */}
          <div className="absolute -top-12 -right-12 w-48 h-48 bg-red-600/10 rounded-full blur-3xl pointer-events-none" />
          <div className="absolute -bottom-12 -left-12 w-48 h-48 bg-cyan-600/10 rounded-full blur-3xl pointer-events-none" />

          <div className="flex items-center gap-4 relative z-10 w-full md:w-auto">
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center text-2xl shrink-0 preserve-theme-color"
              data-preserve-theme="true"
              style={{
                backgroundColor: 'rgba(229, 9, 20, 0.15)',
                borderColor: 'rgba(229, 9, 20, 0.35)',
                borderWidth: '1px',
                borderStyle: 'solid',
                color: '#E50914',
              }}
            >
              🎧
            </div>
            <div>
              <h4 className="text-base sm:text-lg font-black text-white tracking-tight">
                Need Help, Want to Contact Us, or Have an Idea?
              </h4>
              <p className="text-xs text-zinc-400 mt-1 max-w-xl leading-relaxed">
                Explore the Quick Guide, contact our support team directly, report an issue, or share your feedback and feature suggestions.
              </p>
            </div>
          </div>

          <div className="flex items-center flex-wrap gap-2.5 shrink-0 relative z-10 w-full md:w-auto justify-start md:justify-end">
            {/* 1. Quick Guide */}
            <button
              type="button"
              onClick={() => handleOpenSettingsModal('help', 'guide')}
              className="px-3.5 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 hover:text-white font-bold text-xs border border-zinc-700/70 transition-all cursor-pointer flex items-center gap-1.5"
            >
              <span>📖</span>
              <span>Quick Guide</span>
            </button>

            {/* 2. Report Issue */}
            <button
              type="button"
              onClick={() => handleOpenSettingsModal('help', 'bug')}
              style={{ backgroundColor: '#E50914' }}
              className="px-4 py-2.5 rounded-xl text-white font-bold text-xs hover:brightness-110 active:brightness-95 transition-all cursor-pointer flex items-center gap-1.5 shadow-md preserve-theme-color"
              data-preserve-theme="true"
            >
              <span>🐛</span>
              <span>Report Issue</span>
            </button>

            {/* 3. Send Feedback */}
            <button
              type="button"
              onClick={() => handleOpenSettingsModal('help', 'feedback')}
              className="px-3.5 py-2.5 rounded-xl bg-emerald-950/40 hover:bg-emerald-900/50 text-emerald-400 hover:text-emerald-300 font-bold text-xs border border-emerald-600/30 transition-all cursor-pointer flex items-center gap-1.5"
            >
              <span>💬</span>
              <span>Send Feedback</span>
            </button>

            {/* 4. Contact Support */}
            <button
              type="button"
              onClick={() => handleOpenSettingsModal('help', 'support')}
              className="px-3.5 py-2.5 rounded-xl bg-amber-950/40 hover:bg-amber-900/50 text-amber-400 hover:text-amber-300 font-bold text-xs border border-amber-600/30 transition-all cursor-pointer flex items-center gap-1.5"
            >
              <span>🎧</span>
              <span>Contact Support</span>
            </button>
          </div>
        </div>
      </section>


      {/* Footer */}
      <footer className="border-t border-zinc-800/80 bg-[#101010] py-8 pb-28 sm:pb-8 text-zinc-500 text-xs mt-auto">
        <div className="max-w-7xl mx-auto px-2 sm:px-6 lg:px-8 flex flex-col items-center gap-3">
          <div className="w-full flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <div className="w-5 h-5 rounded bg-[#E50914] flex items-center justify-center font-bold text-white text-[10px] preserve-theme-color">
                N
              </div>
              <span className="font-semibold text-zinc-400">SHOWFLIX Tracker</span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-800/90 text-zinc-400 border border-zinc-700/60 font-semibold tracking-wider">
                v1.0.0
              </span>
              <span>•</span>
              <span>Google Sheets Auto-Sync</span>
            </div>

            <div className="flex items-center gap-4">
              <button
                onClick={() => handleOpenSettingsModal('help', 'guide')}
                className="hover:text-zinc-300 transition-colors cursor-pointer text-cyan-400/90 font-medium"
              >
                📖 Help & Support
              </button>
              <button
                onClick={() => handleOpenSettingsModal('help', 'support')}
                className="hover:text-zinc-300 transition-colors cursor-pointer text-amber-400/90 font-medium"
              >
                🎧 Contact Us
              </button>
              <button
                onClick={() => handleOpenSettingsModal('sync')}
                className="hover:text-zinc-300 transition-colors cursor-pointer"
              >
                Google Sheets Settings
              </button>
              {shows.length > 0 && (
                <button
                  onClick={() => setShowAddModal(true)}
                  className="hover:text-zinc-300 transition-colors cursor-pointer"
                >
                  + Add Title
                </button>
              )}
            </div>
          </div>

          <div className="w-full text-center pt-2 flex flex-wrap items-center justify-center gap-3 text-[11px] text-zinc-600">
            <a
              href="/welcome.html"
              className="hover:text-zinc-400 transition-colors"
            >
              Welcome | Contact
            </a>
            <span>•</span>
            <a
              href="/reviews/"
              className="hover:text-zinc-400 transition-colors"
            >
              Reviews &amp; Analysis
            </a>
            <span>•</span>
            <a
              href="/guides/tv-series-tracking-guide.html"
              className="hover:text-zinc-400 transition-colors"
            >
              Guides &amp; Articles
            </a>
            <span>•</span>
            <a
              href="/about.html"
              className="hover:text-zinc-400 transition-colors"
            >
              About
            </a>
            <span>•</span>
            <a
              href="/contact.html"
              className="hover:text-zinc-400 transition-colors"
            >
              Contact
            </a>
            <span>•</span>
            <a
              href="/privacy.html"
              className="hover:text-zinc-400 transition-colors"
            >
              Privacy Policy
            </a>
            <span>•</span>
            <a
              href="/terms.html"
              className="hover:text-zinc-400 transition-colors"
            >
              Terms of Service
            </a>
          </div>
        </div>
      </footer>

      {/* Modals */}
      {selectedShow && (
        <ShowDetailModal
          key={selectedShow.id}
          show={selectedShow}
          isOpen={true}
          onClose={() => setSelectedShow(null)}
          onSave={handleSaveShow}
          onDelete={handleDeleteShow}
          sheetConnected={Boolean(spreadsheetId && sheetTitle)}
          sheetPlatforms={availablePlatforms.map((p) => p.raw)}
          sheetViewers={availableViewers}
          sheetGenres={availableGenres}
          onMoveToWishlist={handleMoveToWishlist}
          onMoveToMaster={handleMoveToMaster}
          masterSheetName={sheetName}
          wishlistSheetName={wishlistSheetName}
          viewerColors={viewerColors}
        />
      )}

      {showAddModal && (
        <AddShowModal
          isOpen={true}
          onClose={() => setShowAddModal(false)}
          onAdd={handleAddShow}
          onSelectExistingShow={(show) => setSelectedShow(show)}
          sheetConnected={Boolean(spreadsheetId)}
          defaultViewer={activeProfile || ""}
          sheetPlatforms={availablePlatforms.map((p) => p.raw)}
          sheetViewers={availableViewers}
          sheetGenres={availableGenres}
          masterSheetName={sheetName}
          wishlistSheetName={wishlistSheetName}
          shows={shows}
          viewerColors={viewerColors}
        />
      )}

      {showSyncModal && (
        <SettingsCenterModal
          isOpen={true}
          onClose={() => setShowSyncModal(false)}
          user={user}
          onSignIn={handleSignIn}
          onSignOut={handleSignOut}
          spreadsheetId={spreadsheetId}
          sheetName={sheetName}
          wishlistSheetName={wishlistSheetName}
          availableTabs={availableTabs}
          onConnect={handleConnectSheets}
          onDisconnect={handleDisconnectSheets}
          isSyncing={isSyncing}
          lastSyncedAt={lastSyncedAt}
          sheetTitle={sheetTitle}
          shows={shows}
          autoSyncEnabled={autoSyncEnabled}
          onToggleAutoSync={handleToggleAutoSync}
          syncFrequency={syncFrequency}
          onUpdateSyncFrequency={handleUpdateSyncFrequency}
          syncOnlyOnWifi={syncOnlyOnWifi}
          onToggleSyncOnlyOnWifi={handleToggleSyncOnlyOnWifi}
          onTriggerSync={() => syncGoogleSheet('force')}
          isOnline={isOnline}
          customViewers={customViewers}
          onUpdateCustomViewers={handleUpdateCustomViewers}
          viewerColors={viewerColors}
          onUpdateViewerColors={handleUpdateViewerColors}
          activeProfile={activeProfile}
          onSwitchProfile={handleSwitchProfile}
          alertIntervals={alertIntervals}
          onUpdateAlertIntervals={handleUpdateAlertIntervals}
          accessibilitySettings={accessibilitySettings}
          setAccessibilitySettings={setAccessibilitySettings}
          defaultTab={settingsModalTab}
          defaultHelpSubSection={settingsModalHelpSubSection}
        />
      )}

      {showDecisionWheelModal && (
        <DecisionWheelModal
          isOpen={true}
          onClose={() => setShowDecisionWheelModal(false)}
          wishlistShows={wishlistShows}
          onOpenDetails={handleOpenDetails}
          onMarkAsWatching={handleMarkAsWatchingFromWheel}
        />
      )}

      {/* Workspace API Confirmation Modal */}
      {confirmState.isOpen && (
        <ConfirmModal
          isOpen={true}
          title={confirmState.title}
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          isDestructive={confirmState.isDestructive}
          onConfirm={confirmState.onConfirm}
          onCancel={() => setConfirmState((prev) => ({ ...prev, isOpen: false }))}
        />
      )}

      {/* Netflix True Hover Expansion Card */}
      {hoveredShow && hoveredRect && !selectedShow && (
        <NetflixHoverPortal
          key={`hover-portal-${hoveredShow.id}`}
          show={hoveredShow}
          rect={hoveredRect}
          onMouseEnter={handleHoverPortalEnter}
          onClose={() => {
            if (hoverGraceTimeoutRef.current) {
              clearTimeout(hoverGraceTimeoutRef.current);
              hoverGraceTimeoutRef.current = null;
            }
            setHoveredShowId(null);
            setHoveredRect(null);
          }}
          onMouseLeave={handleHoverLeave}
          onOpenDetails={handleOpenDetails}
          onIncrementEpisode={(s) => {
            handleIncrementEpisode(s);
          }}
          onToggleStatus={(s) => {
            handleToggleStatus(s);
          }}
          onUpdateRating={(s, num) => {
            handleUpdateRating(s, num);
          }}
          viewerColors={viewerColors}
        />
      )}

      {showInitialLoadingScreen && (
        <InstantShowFlixLoadingScreen
          onFinish={() => setShowInitialLoadingScreen(false)}
          minDurationMs={1200}
        />
      )}

      {/* UK/EU GDPR Cookie & Advertising Consent */}
      <CookieConsentBanner />
    </div>
  );
}
