/**
 * Web dashboard root — mockup-accurate shell (Images 1-3).
 *
 * Layout:
 *   - Top bar: brand + global search (placeholder per page) + online dot + bell + user block
 *   - Sidebar: 4 items with accent left-edge active state, collapsible to icon rail
 *   - Bottom nav below 768px replaces sidebar
 *   - Main content: single dynamic dashboard (store tabs handle single vs multi) + products etc.
 */

import React, { useState, useEffect, useCallback, useMemo, Suspense, lazy } from 'react';
import {
  History,
  Search,
  ChevronLeft,
  ChevronRight,
  LogOut,
  Wifi,
  WifiOff,
  RefreshCw,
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
import { GlobalSearchModal } from './components/GlobalSearchModal';
import { listStores, fetchMe, type StoreListItem } from './services/dashboardService';
import { useLiveEvents } from './hooks/useLiveEvents';
import './index.css';
import './styles/dashboard-phase4.css';
import './styles/dashboard-mockup.css';
import './styles/artifact-theme.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000, // 10 s — data is considered fresh for 10 s
      gcTime: 5 * 60_000, // 5 min — keep inactive data in memory
      retry: (failureCount, error) => {
        // Don't retry on 4xx client errors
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

// Legacy alias for tests that still use recent-activity id
const NAV_LEGACY: NavItem[] = [{ id: 'recent-activity', label: 'Recent Activity', icon: History }];

const BOTTOM_NAV_BREAKPOINT = 768;
const SIDEBAR_WIDTH = 236;
const SIDEBAR_COLLAPSED_WIDTH = 68;

function TopBar({
  placeholder,
  isOnline,
  me,
  onLogout,
  onSearchChange,
  onSearchSubmit,
  liveStatus,
  lastUpdatedAt,
}: {
  placeholder: string;
  isOnline: boolean;
  me: MeData | null;
  onLogout: () => void;
  onSearchChange?: (v: string) => void;
  onSearchSubmit?: (v: string) => void;
  liveStatus?: 'live' | 'reconnecting' | 'offline';
  lastUpdatedAt?: Date | null;
}): React.ReactElement {
  const [q, setQ] = useState('');
  const displayName = me?.full_name || me?.username || 'Isaac Kisuule';
  const roleLabel = me?.role ? me.role.replace('_', ' ') : 'Store Manager';
  const initials = displayName
    .split(' ')
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  return (
    <header className="app-header app-header--mockup" data-testid="web-header">
      {/* Brand — mobile only (desktop shows it in the rail); no version chip. */}
      <div className="topbar-brand" aria-hidden="true">
        <div className="topbar-brand__mark">
          <img src="/favicon.svg" alt="" aria-hidden="true" />
        </div>
        <strong>invenTory</strong>
      </div>

      <form
        className="header-search-wrap"
        onSubmit={(e): void => {
          e.preventDefault();
          onSearchSubmit?.(q);
        }}
        role="search"
        aria-label="Global search"
      >
        <Search size={14} className="header-search-icon" aria-hidden="true" />
        <input
          className="header-search-input"
          placeholder={placeholder}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            onSearchChange?.(e.target.value);
          }}
          data-testid="topbar-search"
          aria-label="Global search"
        />
      </form>

      <div className="topbar-spacer" />

      <div className="header-controls">
        {/* Live data status chip */}
        {liveStatus && (
          <span
            className={`header-live-chip header-live-chip--${liveStatus}`}
            data-testid="live-status-chip"
            title={
              liveStatus === 'live'
                ? lastUpdatedAt
                  ? `Updated ${Math.round((Date.now() - lastUpdatedAt.getTime()) / 1000)}s ago`
                  : 'Live'
                : liveStatus === 'reconnecting'
                  ? 'Reconnecting to live data stream…'
                  : 'Offline'
            }
          >
            {liveStatus === 'live' ? (
              <>
                <Wifi size={11} aria-hidden="true" /> Live
              </>
            ) : liveStatus === 'reconnecting' ? (
              <>
                <RefreshCw size={11} className="spin" aria-hidden="true" /> Reconnecting…
              </>
            ) : (
              <>
                <WifiOff size={11} aria-hidden="true" /> Offline
              </>
            )}
          </span>
        )}

        <span className="header-online" data-testid="online-indicator">
          <span
            className={`header-online__dot ${isOnline ? 'header-online__dot--online' : 'header-online__dot--offline'}`}
          />
          {isOnline ? 'Online' : 'Offline'}
        </span>

        <div className="header-user" data-testid="user-block">
          <div className="header-avatar" aria-hidden="true">
            {initials}
          </div>
          <div className="header-user__meta">
            <span className="header-user__name">{displayName}</span>
            <span className="header-user__role">{roleLabel}</span>
          </div>
        </div>

        <ThemeToggle />

        <button
          className="web-logout-btn"
          onClick={onLogout}
          data-testid="logout-btn"
          title="Sign out"
          aria-label="Sign out"
        >
          <LogOut size={13} aria-hidden="true" />
          Sign out
        </button>
      </div>
    </header>
  );
}

interface MeData {
  id: number;
  username: string;
  email: string;
  full_name: string | null;
  role: string;
  assigned_store_id: string | null;
}

function AppShell(): React.ReactElement {
  const [isAuthenticated, setIsAuthenticated] = useState(() => Boolean(getToken()));
  const [currentView, setCurrentView] = useState<NavView>('dashboard');
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [collapsed, setCollapsed] = useState(false);
  const [hoveredItem, setHoveredItem] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(
    typeof window !== 'undefined' ? window.innerWidth < BOTTOM_NAV_BREAKPOINT : false,
  );
  const [topSearch, setTopSearch] = useState('');
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);

  const qc = useQueryClient();

  // Register 401 handler: clear token + query cache, show login (no reload)
  useEffect(() => {
    set401Handler(() => {
      clearToken();
      qc.clear();
      setIsAuthenticated(false);
    });
  }, [qc]);

  const placeholder = useMemo(() => {
    if (currentView === 'products') return 'Search products, SKU, brand, model or category...';
    return 'Search products, stock, receipts, or anything...';
  }, [currentView]);

  // --- me (current user) via React Query ---
  const meQuery = useQuery({
    queryKey: ['me'],
    queryFn: fetchMe,
    enabled: isAuthenticated,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const me = meQuery.data ?? null;

  // --- stores via React Query (no more useState + useEffect) ---
  const storesQuery = useQuery({
    queryKey: ['listStores'],
    queryFn: () => listStores(),
    enabled: isAuthenticated,
    staleTime: 60_000,
  });
  const storeIds = useMemo<string[]>(
    () => (storesQuery.data ?? []).map((s: StoreListItem) => s.id),
    [storesQuery.data],
  );
  const storeMeta = useMemo<Array<{ id: string; code: string; name: string }>>(
    () =>
      (storesQuery.data ?? []).map((s: StoreListItem) => ({
        id: s.id,
        code: s.code,
        name: s.name,
      })),
    [storesQuery.data],
  );
  const storeListLoading = storesQuery.isPending;
  const storeListError = storesQuery.error?.message ?? null;

  // Compat shim for components that still expect handleRefresh
  const handleRefresh = useCallback((): void => {
    void storesQuery.refetch();
  }, [storesQuery]);

  useEffect(() => {
    const handleOnline = (): void => setIsOnline(true);
    const handleOffline = (): void => setIsOnline(false);
    const handleResize = (): void => setIsNarrow(window.innerWidth < BOTTOM_NAV_BREAKPOINT);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('resize', handleResize);
    return (): void => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  // Global search keyboard shortcuts: "/" (when not in a field) or Ctrl+K
  useEffect(() => {
    if (!isAuthenticated) return;
    const handleKeyDown = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement).tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
      if (e.isComposing) return;
      if (e.key === '/' || (e.ctrlKey && e.key === 'k')) {
        e.preventDefault();
        setGlobalSearchOpen(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAuthenticated]);

  // Live data stream — must be called unconditionally before any early return
  const { status: liveStatus, lastUpdatedAt } = useLiveEvents();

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

  const effectiveView = currentView === 'recent-activity' ? 'stock-movements' : currentView;

  const handleHeaderSearch = (q: string): void => {
    setTopSearch(q);
    setGlobalSearchOpen(true);
  };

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
            <RecentActivityView globalSearch={topSearch} />
          </Suspense>
        );
      case 'products':
        return (
          <Suspense fallback={skeleton}>
            <ProductsCatalogView topSearch={topSearch} />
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
            <AnalyticsDashboardView me={me} storeMeta={storeMeta} topSearch={topSearch} />
          </Suspense>
        );
    }
  };

  // Bottom nav items for mobile
  const bottomItems: NavItem[] = [
    { id: 'dashboard', label: 'Dashboard', icon: DashboardIcon },
    { id: 'stock-movements', label: 'Movements', icon: MovementsIcon },
    { id: 'products', label: 'Products', icon: ProductsIcon },
    { id: 'stores', label: 'Stores', icon: StoresIcon },
  ];

  return (
    <div className="app-container app-container--artifact" data-testid="web-app-container">
      {/* Rail — full-height dark ink sidebar (artifact .rail), hidden on narrow */}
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
            {/* hidden legacy for test compat — Recent Activity */}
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

      {/* Right column — topbar over content only (artifact .col) */}
      <div className="app-main-col">
        <TopBar
          placeholder={placeholder}
          isOnline={isOnline}
          me={me}
          onLogout={() => {
            clearToken();
            qc.clear();
            setIsAuthenticated(false);
          }}
          onSearchChange={setTopSearch}
          onSearchSubmit={handleHeaderSearch}
          liveStatus={liveStatus}
          lastUpdatedAt={lastUpdatedAt}
        />

        {/* Main Content */}
        <main className="app-content app-content--mockup" data-testid="web-main-content">
          {storeListError && (
            <div
              style={{
                padding: '12px 16px',
                marginBottom: '16px',
                backgroundColor: 'var(--it-red-surface)',
                color: 'var(--it-red-text)',
                border: '1px solid var(--it-red-border)',
                borderRadius: 'var(--it-r-md)',
                fontSize: '14px',
              }}
              data-testid="store-list-error"
            >
              {storeListError}
            </div>
          )}
          {renderView()}
        </main>
      </div>

      <GlobalSearchModal
        isOpen={globalSearchOpen}
        onClose={() => setGlobalSearchOpen(false)}
        stores={storeMeta}
        initialQuery={topSearch}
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
