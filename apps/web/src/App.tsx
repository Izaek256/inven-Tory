/**
 * Web dashboard root.
 *
 * Layout:
 *   - Top bar: sidebar toggle + brand + ONE shared search field + combined
 *     live/online status chip + theme button + avatar menu.
 *   - Sidebar: 4 read-only sections, collapsible to an icon rail.
 *   - Bottom nav below 768px.
 *   - Main content: dashboard, products, movements, stores.
 *
 * Search:
 *   - One query state is shared by the header field and the Products toolbar.
 *   - Typing in the header from any page switches to Products immediately
 *     and keeps focus/caret in the header field.
 *   - Ctrl+K opens Global Product Search; "/" focuses the header field.
 */

import React, { useState, useEffect, useCallback, useMemo, Suspense, lazy, useRef } from 'react';
import {
  History,
  Search,
  ChevronLeft,
  ChevronRight,
  LogOut,
  Wifi,
  WifiOff,
  RefreshCw,
  Menu,
} from 'lucide-react';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DashboardIcon,
  MovementsIcon,
  ProductsIcon,
  StoresIcon,
  type NavIcon,
} from './components/NavIcons';
import { ThemeToggle, Skeleton } from '@invenTory/ui';
import { clearToken, getToken, set401Handler } from './services/apiClient';
import { LoginView } from './views/LoginView';
import { PlatformLoginView } from './views/PlatformLoginView';
import { PlatformAdminView } from './views/PlatformAdminView';
import { GlobalSearchModal } from './components/GlobalSearchModal';
import { listStores, fetchMe, type StoreListItem } from './services/dashboardService';
import { useLiveEvents } from './hooks/useLiveEvents';
import { parseProductsHash, updateProductsHash } from './utils/urlHashState';
import './index.css';
import './styles/dashboard-phase4.css';
import './styles/dashboard-mockup.css';
import './styles/dashboard-overhaul.css';
import './styles/artifact-theme.css';
import './styles/platform-admin.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      gcTime: 5 * 60_000,
      retry: (failureCount, error) => {
        if (error instanceof Error && /^4\d\d/.test(error.message)) return false;
        return failureCount < 2;
      },
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000),
      refetchOnWindowFocus: true,
    },
  },
});

const AnalyticsDashboardView = lazy(() =>
  import('./views/AnalyticsDashboardView').then((m) => ({ default: m.AnalyticsDashboardView })),
);
const RecentActivityView = lazy(() =>
  import('./views/RecentActivityView').then((m) => ({ default: m.RecentActivityView })),
);
const ProductsCatalogView = lazy(() =>
  import('./views/ProductsCatalogView').then((m) => ({ default: m.ProductsCatalogView })),
);
const StoreView = lazy(() => import('./views/StoreView').then((m) => ({ default: m.StoreView })));

type NavView = 'dashboard' | 'stock-movements' | 'products' | 'stores' | 'recent-activity';

interface NavItem {
  id: NavView;
  label: string;
  icon: NavIcon;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: DashboardIcon },
  { id: 'stock-movements', label: 'Stock Movements', icon: MovementsIcon },
  { id: 'products', label: 'Products', icon: ProductsIcon },
  { id: 'stores', label: 'Stores', icon: StoresIcon },
];

const NAV_LEGACY: NavItem[] = [{ id: 'recent-activity', label: 'Recent Activity', icon: History }];

const BOTTOM_NAV_BREAKPOINT = 768;
const SIDEBAR_WIDTH = 236;
const SIDEBAR_COLLAPSED_WIDTH = 68;

interface MeData {
  id: number;
  username: string;
  email: string;
  full_name: string | null;
  role: string;
  assigned_store_id: string | null;
}

function TopBar({
  isOnline,
  me,
  onLogout,
  onToggleSidebar,
  showSidebarToggle,
  searchQuery,
  onSearchChange,
  liveStatus,
  lastUpdatedAt,
  searchRef,
}: {
  isOnline: boolean;
  me: MeData | null;
  onLogout: () => void;
  onToggleSidebar: () => void;
  showSidebarToggle: boolean;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  liveStatus: 'live' | 'reconnecting' | 'offline';
  lastUpdatedAt: Date | null;
  searchRef: React.RefObject<HTMLInputElement>;
}): React.ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const displayName = me?.full_name || me?.username || 'Isaac Kisuule';
  const roleLabel = me?.role ? me.role.replace(/_/g, ' ') : 'Store Manager';
  const initials = displayName
    .split(' ')
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  useEffect(() => {
    if (!menuOpen) return;
    const handleClick = (e: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return (): void => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [menuOpen]);

  const statusLabel =
    liveStatus === 'live' ? 'Live' : liveStatus === 'reconnecting' ? 'Reconnecting…' : 'Offline';
  const onlineLabel = isOnline ? 'Online' : 'Offline';
  const detail =
    liveStatus === 'live' && lastUpdatedAt
      ? `Live · updated ${Math.max(0, Math.round((Date.now() - lastUpdatedAt.getTime()) / 1000))}s ago · ${onlineLabel} · Synced`
      : liveStatus === 'reconnecting'
        ? `Reconnecting to live data · ${onlineLabel} · polling every 15s`
        : `Offline · ${onlineLabel}`;

  return (
    <header className="app-header app-header--mockup" data-testid="web-header">
      {showSidebarToggle && (
        <button
          className="header-icon-btn header-sidebar-toggle"
          onClick={onToggleSidebar}
          aria-label="Toggle navigation"
          data-testid="sidebar-toggle"
          title="Toggle navigation"
        >
          <Menu size={17} aria-hidden="true" />
        </button>
      )}

      <div className="topbar-brand" aria-hidden="true">
        <div className="topbar-brand__mark">
          <img src="/favicon.svg" alt="" />
        </div>
        <strong>invenTory</strong>
      </div>

      <form
        className="header-search-wrap"
        onSubmit={(e): void => e.preventDefault()}
        role="search"
        aria-label="Global search"
      >
        <Search size={14} className="header-search-icon" aria-hidden="true" />
        <input
          ref={searchRef}
          className="header-search-input"
          placeholder="Search products, SKU, brand, model or category…"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onSearchChange('');
          }}
          data-testid="topbar-search"
          aria-label="Global search"
          autoComplete="off"
          spellCheck={false}
        />
      </form>

      <div className="topbar-spacer" />

      <div className="header-controls">
        <span
          className={`header-live-chip header-live-chip--${liveStatus}`}
          data-testid="live-status-chip"
          title={detail}
          aria-label={detail}
        >
          {liveStatus === 'live' ? (
            <Wifi size={11} aria-hidden="true" />
          ) : liveStatus === 'reconnecting' ? (
            <RefreshCw size={11} className="spin" aria-hidden="true" />
          ) : (
            <WifiOff size={11} aria-hidden="true" />
          )}
          <span className="header-live-chip__text">
            {statusLabel}
            <span className="header-live-chip__sep"> · </span>
            {onlineLabel}
          </span>
        </span>

        <span className="sr-only" data-testid="online-indicator">
          {onlineLabel}
        </span>

        <ThemeToggle />

        <div className="header-user-menu" ref={menuRef}>
          <button
            className="header-avatar-btn"
            onClick={() => setMenuOpen((o) => !o)}
            aria-label={`Account menu for ${displayName}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid="user-block"
          >
            <span className="header-avatar" aria-hidden="true">
              {initials}
            </span>
          </button>
          {menuOpen && (
            <div className="header-menu" role="menu" data-testid="account-menu">
              <div className="header-menu__user">
                <span className="header-menu__name">{displayName}</span>
                <span className="header-menu__role">{roleLabel}</span>
              </div>
              <div className="header-menu__theme">
                <span>Theme</span>
                <ThemeToggle />
              </div>
              <button
                className="header-menu__item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onLogout();
                }}
                data-testid="menu-logout"
              >
                <LogOut size={14} aria-hidden="true" /> Sign out
              </button>
            </div>
          )}
        </div>

        {/* Kept for compatibility/accessibility; the visible sign-out lives in the avatar menu. */}
        <button className="sr-only" onClick={onLogout} data-testid="logout-btn">
          Sign out
        </button>
      </div>
    </header>
  );
}

function AppShell(): React.ReactElement {
  const [isAuthenticated, setIsAuthenticated] = useState(() => Boolean(getToken()));
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(() => {
    // Check URL hash for platform admin mode
    if (typeof window !== 'undefined') {
      return window.location.hash === '#platform';
    }
    return false;
  });
  const [currentView, setCurrentView] = useState<NavView>('dashboard');
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof window !== 'undefined' ? navigator.onLine : true,
  );
  const [collapsed, setCollapsed] = useState(false);
  const [hoveredItem, setHoveredItem] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(
    typeof window !== 'undefined' ? window.innerWidth < BOTTOM_NAV_BREAKPOINT : false,
  );
  const [searchQuery, setSearchQuery] = useState(() => parseProductsHash().q);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const qc = useQueryClient();

  useEffect(() => {
    set401Handler(() => {
      clearToken();
      qc.clear();
      setIsAuthenticated(false);
    });
  }, [qc]);

  const { status: liveStatus, lastUpdatedAt } = useLiveEvents(!isPlatformAdmin);

  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: fetchMe,
    enabled: isAuthenticated && !isPlatformAdmin,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const me = meQuery.data ?? null;

  const storesQuery = useQuery({
    queryKey: ['listStores'],
    queryFn: () => listStores(),
    enabled: isAuthenticated && !isPlatformAdmin,
    staleTime: 60_000,
  });
  const storeIds = useMemo<string[]>(
    () => (storesQuery.data ?? []).map((s: StoreListItem) => s.id),
    [storesQuery.data],
  );
  const storeMeta = useMemo<
    Array<{ id: string; code: string; name: string; last_sync_at?: string | null }>
  >(
    () =>
      (storesQuery.data ?? []).map((s: StoreListItem) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        last_sync_at: s.last_sync_at ?? null,
      })),
    [storesQuery.data],
  );
  const storeListLoading = storesQuery.isPending;
  const storeListError = storesQuery.error?.message ?? null;

  const handleRefresh = useCallback((): void => {
    void storesQuery.refetch();
  }, [storesQuery]);

  // Keep the header field in sync with the URL hash (back/forward, deep links).
  useEffect(() => {
    const handleHashChange = (): void => setSearchQuery(parseProductsHash().q);
    window.addEventListener('hashchange', handleHashChange);
    return (): void => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    const handleOnline = (): void => setIsOnline(true);
    const handleOffline = (): void => setIsOnline(false);
    const handleResize = (): void => {
      const narrow = window.innerWidth < BOTTOM_NAV_BREAKPOINT;
      setIsNarrow(narrow);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('resize', handleResize);
    return (): void => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  // "/" focuses the shared search; Ctrl+K opens Global Product Search.
  useEffect(() => {
    if (!isAuthenticated) return;
    const handleKeyDown = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement).tagName;
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag);
      if (e.isComposing) return;
      if (e.ctrlKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setGlobalSearchOpen(true);
      } else if (e.key === '/' && !typing) {
        e.preventDefault();
        setCurrentView('products');
        requestAnimationFrame(() => searchRef.current?.focus());
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return (): void => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated]);

  // Platform admin mode: separate login and dashboard
  if (isPlatformAdmin) {
    if (!isAuthenticated) {
      return <PlatformLoginView onLoginSuccess={() => setIsAuthenticated(true)} />;
    }
    return (
      <PlatformAdminView
        onLogout={() => {
          clearToken();
          qc.clear();
          setIsAuthenticated(false);
          setIsPlatformAdmin(false);
          window.location.hash = '';
        }}
      />
    );
  }

  // Tenant mode
  if (!isAuthenticated) {
    return <LoginView onLoginSuccess={() => setIsAuthenticated(true)} />;
  }

  const handleSelectView = (v: NavView): void => {
    if (v === 'stock-movements' || v === 'recent-activity') {
      setCurrentView('stock-movements');
      return;
    }
    setCurrentView(v);
  };

  // Shared search: typing anywhere switches to Products immediately while
  // keeping focus in the header field.
  const handleSearchChange = (value: string): void => {
    setSearchQuery(value);
    if (currentView !== 'products') setCurrentView('products');
  };

  const effectiveView = currentView === 'recent-activity' ? 'stock-movements' : currentView;

  const renderView = (): React.ReactElement => {
    const skeleton = (
      <div className="web-skeleton-list" style={{ padding: '24px' }}>
        <Skeleton height={200} />
        <Skeleton height={200} />
      </div>
    );

    switch (effectiveView) {
      case 'stock-movements':
        return (
          <Suspense fallback={skeleton}>
            <RecentActivityView globalSearch={searchQuery} />
          </Suspense>
        );
      case 'products':
        return (
          <Suspense fallback={skeleton}>
            <ProductsCatalogView topSearch={searchQuery} onSearchChange={setSearchQuery} />
          </Suspense>
        );
      case 'stores':
        return (
          <Suspense fallback={skeleton}>
            <StoreView storeIds={storeIds} loading={storeListLoading} onRefresh={handleRefresh} />
          </Suspense>
        );
      case 'dashboard':
      default:
        return (
          <Suspense fallback={skeleton}>
            <AnalyticsDashboardView
              me={me}
              storeMeta={storeMeta}
              topSearch={searchQuery}
              onOpenProducts={(status, storeId) => {
                const next = { ...parseProductsHash() };
                next.status = status ?? 'all';
                next.store = storeId ?? 'all';
                next.page = 1;
                updateProductsHash(next);
                setCurrentView('products');
              }}
            />
          </Suspense>
        );
    }
  };

  const bottomItems: NavItem[] = [
    { id: 'dashboard', label: 'Dashboard', icon: DashboardIcon },
    { id: 'stock-movements', label: 'Movements', icon: MovementsIcon },
    { id: 'products', label: 'Products', icon: ProductsIcon },
    { id: 'stores', label: 'Stores', icon: StoresIcon },
  ];

  const navList = (
    <>
      <div className="app-sidebar__nav">
        <div className="nav-caption">Overview</div>
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            className={`nav-item nav-item--mockup ${effectiveView === item.id ? 'active' : ''}`}
            data-testid={`nav-${item.id}`}
            onClick={() => handleSelectView(item.id)}
            title={collapsed ? item.label : undefined}
            aria-label={item.label}
            aria-current={effectiveView === item.id ? 'page' : undefined}
            onMouseEnter={() => collapsed && setHoveredItem(item.id)}
            onMouseLeave={() => setHoveredItem(null)}
            onFocus={() => collapsed && setHoveredItem(item.id)}
            onBlur={() => setHoveredItem(null)}
          >
            <span className="nav-bar" aria-hidden="true" />
            <item.icon size={16} aria-hidden="true" />
            {!collapsed && <span style={{ flex: 1, textAlign: 'left' }}>{item.label}</span>}
            {collapsed && hoveredItem === item.id && (
              <span className="nav-tooltip">{item.label}</span>
            )}
          </button>
        ))}
        {NAV_LEGACY.map((item) => (
          <button
            key={item.id}
            className={`nav-item ${effectiveView === 'stock-movements' ? 'active' : ''}`}
            data-testid={`nav-${item.id}`}
            onClick={() => handleSelectView(item.id)}
            style={{ display: 'none' }}
            aria-hidden="true"
          >
            <item.icon size={18} aria-hidden="true" />
            <span>{item.label}</span>
          </button>
        ))}
      </div>
      <div className="rail-foot" data-testid="rail-sync-status">
        <span className="dot" aria-hidden="true" />
        <span>{isOnline ? 'SYNCED · ONLINE' : 'OFFLINE'}</span>
      </div>
    </>
  );

  return (
    <div className="app-container app-container--artifact" data-testid="web-app-container">
      {!isNarrow && (
        <aside
          className={`app-sidebar app-sidebar--mockup ${collapsed ? 'app-sidebar--collapsed' : ''}`}
          data-testid="web-sidebar"
          style={{ width: collapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_WIDTH }}
        >
          <div className="rail-brand">
            <div className="rail-brand__mark">
              <img src="/favicon.svg" alt="" aria-hidden="true" />
            </div>
            <div className="rail-brand__text">
              <strong>invenTory</strong>
            </div>
          </div>
          {navList}
          <button
            className="sidebar-collapse-btn"
            onClick={() => setCollapsed((c) => !c)}
            data-testid="sidebar-collapse"
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? (
              <ChevronRight size={14} />
            ) : (
              <>
                <ChevronLeft size={14} /> <span className="rail-collapse-label">Collapse</span>
              </>
            )}
          </button>
        </aside>
      )}

      <div className="app-main-col">
        <TopBar
          isOnline={isOnline}
          me={me}
          onLogout={() => {
            clearToken();
            qc.clear();
            setIsAuthenticated(false);
          }}
          onToggleSidebar={() => setCollapsed((c) => !c)}
          showSidebarToggle={!isNarrow}
          searchQuery={searchQuery}
          onSearchChange={handleSearchChange}
          liveStatus={liveStatus}
          lastUpdatedAt={lastUpdatedAt}
          searchRef={searchRef}
        />

        <main className="app-content app-content--mockup" data-testid="web-main-content">
          {storeListError && (
            <div className="store-list-error" data-testid="store-list-error">
              {storeListError}
              <button onClick={handleRefresh}>Retry</button>
            </div>
          )}
          {renderView()}
        </main>
      </div>

      <GlobalSearchModal
        isOpen={globalSearchOpen}
        onClose={() => setGlobalSearchOpen(false)}
        stores={storeMeta}
        initialQuery={searchQuery}
      />

      {isNarrow && (
        <nav className="web-bottom-nav web-bottom-nav--mockup" data-testid="web-bottom-nav">
          {bottomItems.map((item) => (
            <button
              key={item.id}
              className={`web-bottom-nav__item ${effectiveView === item.id ? 'active' : ''}`}
              data-testid={`nav-${item.id}`}
              onClick={() => handleSelectView(item.id)}
              aria-label={item.label}
              aria-current={effectiveView === item.id ? 'page' : undefined}
            >
              <item.icon size={20} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

function App(): React.ReactElement {
  return (
    <QueryClientProvider client={queryClient}>
      <AppShell />
    </QueryClientProvider>
  );
}

export default App;
