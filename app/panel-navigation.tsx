'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { LogoutButton } from './logout-button';
import { PanelNotifications } from './panel-notifications';
import { ThemeToggle } from './theme-toggle';
import { Breadcrumbs } from './breadcrumbs';
import { SignalPopupOverlay } from './signal-popup';
import { FlashAnnouncementModal } from './flash-announcement-modal';

type PanelUser = { id: number; role: 'user' | 'admin'; email: string } | null;
type Subscription = {
  status: 'FREE_TRIAL' | 'PREMIUM_ACTIVE' | 'TRIAL_EXPIRED' | 'PREMIUM_EXPIRED';
  hasPremiumAccess: boolean;
  trialExpiresAt: string;
  premiumExpiresAt: string | null;
};

function membershipLabel(subscription: Subscription) {
  const expiry = subscription.status === 'PREMIUM_ACTIVE'
    ? subscription.premiumExpiresAt
    : subscription.status === 'FREE_TRIAL'
      ? subscription.trialExpiresAt
      : null;
  if (!expiry) {
    return {
      label: subscription.status === 'PREMIUM_EXPIRED' ? 'Premium expired' : 'Trial ended',
      className: 'is-expired',
      title: 'Membership access has expired.',
    };
  }
  const remainingMs = Date.parse(expiry) - Date.now();
  const days = Math.max(0, Math.ceil(remainingMs / 86_400_000));
  const remaining = days > 0 ? `${days}d left` : 'Less than 1d left';
  const isPremium = subscription.status === 'PREMIUM_ACTIVE';
  return {
    label: `${isPremium ? 'Premium' : 'Free trial'} · ${remaining}`,
    className: isPremium ? days <= 7 ? 'is-expiring' : 'is-premium' : 'is-free',
    title: `${isPremium ? 'Premium access' : 'Free trial'} until ${new Date(expiry).toLocaleString()}.`,
  };
}

function defaultEnvironmentLabel(): { text: string; title: string; isError?: boolean } {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  if (supabaseUrl.includes('kafsdnzzjawikoavkhvm')) {
    return {
      text: 'Production · Mumbai',
      title: 'Production Cluster: Mumbai (bom1) · Connected to Supabase ap-south-1',
    };
  }
  return {
    text: 'Staging · Preview',
    title: 'Staging Preview · Region is reported by the authenticated environment endpoint',
  };
}

export type NavigationItem = { href: string; label: string; icon: string; badge?: number | string };
export type NavigationSection = {
  id: string;
  title: string;
  icon: string;
  items: NavigationItem[];
};

type HeaderPanel = 'navigation' | 'account' | 'notifications';

const SIDEBAR_CHANGE_EVENT = 'ethcryptohub-sidebar-change';
let sidebarPreference = false;

function subscribeToSidebar(listener: () => void) {
  window.addEventListener(SIDEBAR_CHANGE_EVENT, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(SIDEBAR_CHANGE_EVENT, listener);
    window.removeEventListener('storage', listener);
  };
}

function getSidebarSnapshot() {
  try {
    sidebarPreference = window.localStorage.getItem('ethcryptohub-sidebar') === 'collapsed';
  } catch (error) {
    console.error('Unable to read the saved sidebar preference:', error);
  }
  return sidebarPreference;
}

function subscribeToHash(listener: () => void) {
  window.addEventListener('hashchange', listener);
  window.addEventListener('popstate', listener);
  return () => {
    window.removeEventListener('hashchange', listener);
    window.removeEventListener('popstate', listener);
  };
}

function getHashSnapshot() {
  return window.location.hash;
}

function getSearchSnapshot() {
  return window.location.search;
}

function NavigationIcon({ name }: { name: string }) {
  const paths: Record<string, ReactNode> = {
    overview: <><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="5" rx="1.5" /><rect x="13" y="10" width="8" height="11" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /></>,
    scanner: <><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5M10.8 7v4l2.5 1.5" /></>,
    scalping: <><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" /></>,
    history: <><path d="M3 11a9 9 0 1 1 2.4 6.1L3 15.5" /><path d="M3 20v-4.5h4.5M12 7v5l3 2" /></>,
    performance: <><path d="M3 3v18h18M7 14l4-4 3 3 6-7" /><path d="M16 6h4v4" /></>,
    positions: <><rect x="3" y="7" width="18" height="14" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18m-11 0v2h4v-2" /></>,
    news: <><path d="M4 4h13a2 2 0 0 1 2 2v14H5a2 2 0 0 1-2-2V5a1 1 0 0 1 1-1Z" /><path d="M7 8h8M7 12h8M7 16h5M19 18h2V8" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.7 1l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.7-1l-1.7.7-1.4-2.4 1.4-1.1a7 7 0 0 1 0-2l-1.4-1.1 1.4-2.4 1.7.7a8 8 0 0 1 1.7-1l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.7 1l1.7-.7 1.4 2.4-1.4 1.1a7 7 0 0 1 0 2Z" /></>,
    exchange: <><path d="M7 7h13l-3-3m3 3-3 3M17 17H4l3 3m-3-3 3-3" /></>,
    activity: <><path d="M3 12h4l3-8 4 16 3-8h4" /></>,
    subscriptions: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M7 15h4" /></>,
    users: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m6-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm7-7.5a4 4 0 0 1 0 7.8M20 21v-2a4 4 0 0 0-3-3.9" /></>,
    system: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4M7 9h4m-4 4h8m3-4h.01" /></>,
    chevron: <><path d="m6 9 6 6 6-6" /></>,
    chevronRight: <><path d="m9 18 6-6-6-6" /></>,
  };
  return (
    <svg
      className="panel-navigation-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] ?? paths.overview}
    </svg>
  );
}

export function PanelNavigation() {
  const pathname = usePathname();
  const search = useSyncExternalStore(subscribeToHash, getSearchSnapshot, () => '');
  const currentTab = new URLSearchParams(search).get('tab');
  const [user, setUser] = useState<PanelUser>(null);
  const [newsUnread, setNewsUnread] = useState(0);
  const [signalUnread, setSignalUnread] = useState(0);
  const [newSignalCount, setNewSignalCount] = useState(0);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [subscriptionUnavailable, setSubscriptionUnavailable] = useState(false);
  const [openPanel, setOpenPanel] = useState<HeaderPanel | null>(null);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({
    'intelligence': true,
    'trading': true,
    'admin': true,
    'account': true,
  });

  const navigationTrigger = useRef<HTMLButtonElement>(null);
  const navigationDrawer = useRef<HTMLElement>(null);
  const navigationDismiss = useRef<HTMLButtonElement>(null);
  const accountTrigger = useRef<HTMLButtonElement>(null);
  const notificationTrigger = useRef<HTMLButtonElement>(null);
  const menuOpen = openPanel === 'navigation';
  const unread = newsUnread + signalUnread;
  const [envLabel, setEnvLabel] = useState<{ text: string; title: string; isError?: boolean }>(defaultEnvironmentLabel);

  useEffect(() => {
    let active = true;
    const probe = async () => {
      try {
        const environmentResponse = await fetch('/api/environment', { cache: 'no-store' });
        const environmentBody = await environmentResponse.json().catch(() => ({})) as {
          ok?: boolean; label?: string; status?: string; region?: string;
          projectRef?: string; error?: string;
        };
        if (!active) return;
        if (environmentResponse.status >= 500 && environmentBody.status === 'FAILED_CLOSED') {
          setEnvLabel({
            text: 'Config Inconsistent (Fail-Closed)',
            title: environmentBody.error || 'Environment mismatch detected by server-side safety checks',
            isError: true,
          });
          return;
        }
        if (!environmentResponse.ok || !environmentBody.ok) {
          setEnvLabel({
            text: 'Environment Verification Unavailable',
            title: 'The verified Staging identity could not be loaded. Access remains fail-closed.',
            isError: true,
          });
          return;
        }

        let health: {
          database?: boolean; authDatabase?: boolean; customerDatabase?: boolean;
          mongo?: boolean; supabaseAuth?: boolean | number | string; aiHub?: boolean | number | string;
        } = {};
        try {
          health = await fetch('/api/health', { cache: 'no-store' }).then(async (response) =>
            await response.json().catch(() => ({})) as typeof health,
          );
        } catch {
          health = {};
        }
        if (!active) return;
        const degraded = health.database !== true ||
          health.authDatabase !== true ||
          health.customerDatabase !== true ||
          health.mongo !== true ||
          health.supabaseAuth !== 200 ||
          health.aiHub !== 200;
        setEnvLabel({
          text: degraded ? 'Cloudflare Staging — Degraded' : 'Cloudflare Staging — Healthy',
          title: `${environmentBody.status || 'STAGING'} · Region: ${environmentBody.region || 'default'} · Project: ${environmentBody.projectRef || 'connected'} · Runtime dependencies: ${degraded ? 'degraded' : 'healthy'}`,
          isError: degraded,
        });
      } catch (err: unknown) {
        if (!active) return;
        setEnvLabel({
          text: 'Environment Verification Unavailable',
          title: err instanceof Error ? err.message : 'Environment probe rejected',
          isError: true,
        });
      }
    };
    void probe();
    return () => {
      active = false;
    };
  }, []);
  const sidebarCollapsed = useSyncExternalStore(
    subscribeToSidebar,
    getSidebarSnapshot,
    () => false,
  );
  const hash = useSyncExternalStore(subscribeToHash, getHashSnapshot, () => '');

  const isPanelPage = pathname.startsWith('/dashboard') ||
    pathname.startsWith('/intelligence') ||
    pathname.startsWith('/scanner') ||
    pathname.startsWith('/signals') ||
    pathname.startsWith('/positions') ||
    pathname.startsWith('/trades') ||
    pathname.startsWith('/notifications') ||
    pathname.startsWith('/profile') ||
    pathname.startsWith('/news') ||
    pathname.startsWith('/settings') ||
    pathname.startsWith('/binance') ||
    pathname.startsWith('/admin');

  useEffect(() => {
    if (!isPanelPage) return;
    let active = true;
    void fetch('/api/auth/me', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Account details are unavailable.');
        return response.json() as Promise<{ data?: PanelUser }>;
      })
      .then(async (body) => {
        if (!active) return;
        setUser(body.data ?? null);
        if (body.data) {
          try {
            const response = await fetch('/api/subscription?mode=read-only', { cache: 'no-store' });
            const result = await response.json() as { data?: { subscription: Subscription }; error?: string };
            if (!response.ok || !result.data) throw new Error(result.error ?? 'Membership details are unavailable.');
            if (active) {
              setSubscription(result.data.subscription);
              setSubscriptionUnavailable(false);
            }
          } catch (error) {
            if (active) setSubscriptionUnavailable(true);
            console.error('Panel navigation membership lookup failed:', error);
          }
        } else {
          setSubscriptionUnavailable(true);
        }
      })
      .catch((error: unknown) => {
        if (active) setSubscriptionUnavailable(true);
        console.error('Panel navigation account lookup failed:', error);
      });
    return () => { active = false; };
  }, [isPanelPage]);

  useEffect(() => {
    if (!isPanelPage || !user) return;
    let active = true;
    const refreshCounts = async () => {
      try {
        const unreadResponse = await fetch('/api/news/unread', { cache: 'no-store' });
        if (unreadResponse.ok) {
          const unreadData = await unreadResponse.json() as { data?: { unreadCount: number } };
          if (active && unreadData.data) setNewsUnread(unreadData.data.unreadCount);
        }
        if (subscription?.hasPremiumAccess) {
          const notificationResponse = await fetch('/api/notifications', { cache: 'no-store' });
          if (notificationResponse.ok) {
            const result = await notificationResponse.json() as { data?: { unreadCount: number } };
            if (active && result.data) setSignalUnread(result.data.unreadCount);
          }
        } else if (active) {
          setSignalUnread(0);
        }
      } catch (error) {
        console.error('Panel navigation notification count lookup failed:', error);
      }
    };
    void refreshCounts();
    const timer = window.setInterval(() => void refreshCounts(), 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isPanelPage, subscription, user]);

  useEffect(() => {
    const updateUnread = (event: Event) => {
      const count = (event as CustomEvent<number>).detail;
      if (Number.isInteger(count) && count >= 0) setNewsUnread(count);
    };
    window.addEventListener('news-unread-count', updateUnread);
    return () => window.removeEventListener('news-unread-count', updateUnread);
  }, []);

  // Track NEW signal count for the scanner badge (driven by SignalPopupOverlay callbacks)
  const handlePopupSignalCountChange = useCallback((count: number) => {
    setNewSignalCount(count);
  }, []);

  // Dismiss any open popovers on route or query/tab change
  const currentRouteKey = `${pathname}?tab=${currentTab ?? ''}#${hash}`;
  const [prevRouteKey, setPrevRouteKey] = useState(currentRouteKey);
  if (prevRouteKey !== currentRouteKey) {
    setPrevRouteKey(currentRouteKey);
    setOpenPanel(null);
  }

  useEffect(() => {
    if (!isPanelPage || !openPanel) return;
    const trigger = {
      navigation: navigationTrigger,
      account: accountTrigger,
      notifications: notificationTrigger,
    }[openPanel];
    if (openPanel === 'navigation') navigationDismiss.current?.focus();
    const handlePanelKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpenPanel(null);
        trigger.current?.focus();
      }
      if (event.key === 'Tab' && openPanel === 'navigation') {
        const stops = Array.from(navigationDrawer.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') ?? [])
          .filter((element) => element.getClientRects().length > 0);
        const first = stops[0];
        const last = stops.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    const closeOnOutsideClick = (event: Event) => {
      if (openPanel === 'navigation' || !(event.target instanceof Node)) return;
      const targetNode = event.target as Node;
      const triggerEl = trigger.current;
      const popoverEl = document.getElementById(openPanel === 'account' ? 'panel-account' : 'panel-notifications');
      if (triggerEl?.contains(targetNode) || popoverEl?.contains(targetNode)) return;
      setOpenPanel(null);
    };
    const desktop = window.matchMedia('(min-width: 761px)');
    const closeDrawerOnDesktop = () => {
      if (desktop.matches && openPanel === 'navigation') setOpenPanel(null);
    };
    document.addEventListener('keydown', handlePanelKey);
    document.addEventListener('pointerdown', closeOnOutsideClick, true);
    document.addEventListener('touchstart', closeOnOutsideClick, { capture: true, passive: true });
    desktop.addEventListener('change', closeDrawerOnDesktop);
    return () => {
      document.removeEventListener('keydown', handlePanelKey);
      document.removeEventListener('pointerdown', closeOnOutsideClick, true);
      document.removeEventListener('touchstart', closeOnOutsideClick, true);
      desktop.removeEventListener('change', closeDrawerOnDesktop);
    };
  }, [isPanelPage, openPanel]);

  if (!isPanelPage) return null;

  function togglePanel(panel: HeaderPanel) {
    setOpenPanel((current) => current === panel ? null : panel);
  }

  function closeNavigation() {
    setOpenPanel(null);
    navigationTrigger.current?.focus();
  }

  function toggleSidebar() {
    const collapsed = !sidebarCollapsed;
    sidebarPreference = collapsed;
    document.documentElement.style.setProperty('--sidebar-width', collapsed ? '76px' : '260px');
    try {
      window.localStorage.setItem('ethcryptohub-sidebar', collapsed ? 'collapsed' : 'expanded');
    } catch (error) {
      console.error('Unable to save the sidebar preference:', error);
    }
    window.dispatchEvent(new Event(SIDEBAR_CHANGE_EVENT));
  }

  function toggleSection(sectionId: string) {
    setExpandedSections((prev) => ({
      ...prev,
      [sectionId]: !prev[sectionId],
    }));
  }

  const userSections: NavigationSection[] = [
    {
      id: 'intelligence',
      title: 'Trading',
      icon: 'scanner',
      items: [
        { href: '/dashboard', label: 'Dashboard', icon: 'overview' },
        { href: '/scanner', label: 'Market Scanner', icon: 'scanner', badge: newSignalCount > 0 ? (newSignalCount > 99 ? '99+' : newSignalCount) : undefined },
        { href: '/positions', label: 'Active Trades', icon: 'positions' },
        { href: '/trades', label: 'Trade History', icon: 'history' },
        { href: '/binance', label: 'Exchange Connections', icon: 'exchange' },
        { href: '/settings#trading-settings', label: 'Trading Settings', icon: 'settings' },
        { href: '/notifications', label: 'Notifications', icon: 'news', badge: signalUnread > 0 ? (signalUnread > 99 ? '99+' : signalUnread) : undefined },
      ],
    },
    {
      id: 'account',
      title: 'Account',
      icon: 'settings',
      items: [
        { href: '/profile', label: 'Profile', icon: 'settings' },
      ],
    },
  ];

  const adminSections: NavigationSection[] = [
    {
      id: 'admin',
      title: 'Administration',
      icon: 'system',
      items: [
        { href: '/admin', label: 'Command Center', icon: 'overview' },
        { href: '/admin/trade-performance', label: 'Trade Performance Report', icon: 'performance' },
        { href: '/admin/exchanges', label: 'Exchange Control', icon: 'exchange' },
        { href: '/admin/exchanges/testing', label: 'Demo Testing Lab', icon: 'exchange' },
        { href: '/admin/intelligence', label: 'Feed & Exchange Readiness', icon: 'activity' },
        { href: '/admin/social-automation', label: 'Binance Square Automation', icon: 'news' },
        { href: '/admin#scanner-management', label: 'Scanner Management', icon: 'scanner' },
        { href: '/admin#admin-signal-management', label: 'Signal Management', icon: 'activity' },
        { href: '/admin#admin-news', label: 'News Management', icon: 'news' },
        { href: '/admin#admin-subscriptions', label: 'Subscriptions', icon: 'subscriptions' },
        { href: '/admin#admin-users', label: 'User Management', icon: 'users' },
        { href: '/admin#system-diagnostics', label: 'System Health', icon: 'system' },
      ],
    },
  ];

  const checkIsActive = (href: string) => {
    const url = new URL(href, 'https://cryptohub.local');
    const path = url.pathname;
    const targetHash = url.hash;
    const tabParam = url.searchParams.get('tab');

    if (targetHash) {
      return pathname === path && hash === targetHash;
    }
    if (tabParam) {
      return pathname === path && currentTab === tabParam;
    }
    if (path === '/scanner') {
      return pathname === '/scanner' && !currentTab;
    }
    return pathname === path;
  };

  const renderSection = (section: NavigationSection) => {
    const isExpanded = expandedSections[section.id] ?? true;
    const hasActiveChild = section.items.some((item) => checkIsActive(item.href));

    return (
      <div key={section.id} className={`panel-nav-group ${hasActiveChild ? 'is-active-group' : ''}`}>
        {!sidebarCollapsed && (
          <button
            type="button"
            className="panel-nav-group-header"
            onClick={() => toggleSection(section.id)}
            aria-expanded={isExpanded}
          >
            <span className="panel-nav-group-title">
              <NavigationIcon name={section.icon} />
              <span>{section.title}</span>
            </span>
            <span className={`panel-nav-group-chevron ${isExpanded ? 'is-open' : ''}`}>
              <NavigationIcon name="chevron" />
            </span>
          </button>
        )}
        <div className={`panel-nav-group-items ${!isExpanded && !sidebarCollapsed ? 'is-collapsed-group' : ''}`}>
          {section.items.map(({ href, label, icon, badge }) => {
            const active = checkIsActive(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? 'page' : undefined}
                className={`panel-nav-link ${active ? 'is-active' : ''}`}
                onClick={() => setOpenPanel(null)}
                title={sidebarCollapsed ? label : undefined}
              >
                <NavigationIcon name={icon} />
                <span className="panel-navigation-label">{label}</span>
                {badge && <span className="panel-navigation-badge">{badge}</span>}
              </Link>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <>
      {/* Instant Signal Popup Overlay — appears on any panel page for new signals */}
      {user && (
        <>
          <SignalPopupOverlay key={user.id} userId={user.id} onNewSignalCount={handlePopupSignalCountChange} />
          <FlashAnnouncementModal key={`flash-${user.id}`} userId={user.id} />
        </>
      )}
      {menuOpen && (
        <button
          className="panel-navigation-backdrop"
          type="button"
          aria-label="Dismiss navigation"
          tabIndex={-1}
          onClick={closeNavigation}
        />
      )}
      <aside
        ref={navigationDrawer}
        className={`panel-navigation${sidebarCollapsed ? ' is-collapsed' : ''}${menuOpen ? ' is-mobile-open' : ''}`}
        aria-label="Application navigation"
      >
        <div className="panel-navigation-brand">
          <Link href="/dashboard" onClick={() => setOpenPanel(null)} aria-label="SmartExit overview" className="panel-brand-link">
            <span className="panel-brand-logo">SE</span>
            <span className="panel-brand-text">
              SMART<strong>EXIT</strong>
              <small>TRADING INTELLIGENCE</small>
            </span>
          </Link>
          <button
            ref={navigationDismiss}
            className="panel-menu-toggle"
            type="button"
            aria-label="Close navigation"
            onClick={closeNavigation}
          >
            ✕
          </button>
        </div>

        <div className={`panel-navigation-content${menuOpen ? ' is-open' : ''}`}>
          <nav id="panel-navigation-links" aria-label="Main menu" className="panel-nav-scroll">
            {userSections.map(renderSection)}
            {user?.role === 'admin' && (
              <>
                <div className="panel-nav-divider" />
                {adminSections.map(renderSection)}
              </>
            )}
          </nav>

          {user && (
            <div className="panel-navigation-profile">
              <span className="panel-avatar" aria-hidden="true">
                {user.email.slice(0, 1).toUpperCase()}
              </span>
              <div className="panel-profile-text">
                <strong>{user.role === 'admin' ? 'Administrator' : 'Trader'}</strong>
                <small title={user.email}>{user.email}</small>
              </div>
            </div>
          )}

          <button
            className="panel-sidebar-collapse"
            type="button"
            onClick={toggleSidebar}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <span aria-hidden="true" className="collapse-icon">
              <NavigationIcon name={sidebarCollapsed ? 'chevronRight' : 'chevron'} />
            </span>
            <span className="panel-navigation-label">
              {sidebarCollapsed ? 'Expand' : 'Collapse'}
            </span>
          </button>
        </div>
      </aside>

      <header className="panel-topbar" aria-label="Workspace header">
        <div className="panel-topbar-left">
          <button
            ref={navigationTrigger}
            className="panel-mobile-toggle"
            type="button"
            aria-expanded={menuOpen}
            aria-controls="panel-navigation-links"
            onClick={() => togglePanel('navigation')}
            aria-label="Navigation menu"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <Breadcrumbs />
        </div>

        <div className="panel-topbar-actions">
          <div className={`system-status-pill ${envLabel.isError ? 'is-error' : ''}`} title={envLabel.title} suppressHydrationWarning>
            <span className={`system-status-dot ${envLabel.isError ? 'is-offline' : 'is-online'}`} />
            <span className="system-status-text" suppressHydrationWarning>{envLabel.text}</span>
          </div>

          <ThemeToggle />

          <button
            ref={notificationTrigger}
            type="button"
            className="panel-topbar-icon"
            aria-label="Notifications"
            aria-expanded={openPanel === 'notifications'}
            aria-controls="panel-notifications"
            aria-describedby={unread > 0 ? 'panel-notification-unread' : undefined}
            onClick={() => togglePanel('notifications')}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M18 8a6 6 0 0 0-12 0c0 7-2 8-2 8h16s-2-1-2-8m-8 12a2 2 0 0 0 4 0" />
            </svg>
            {unread > 0 && (
              <>
                <span className="panel-topbar-count" aria-hidden="true">
                  {unread > 99 ? '99+' : unread}
                </span>
                <span id="panel-notification-unread" hidden>
                  {unread} unread {unread === 1 ? 'item' : 'items'}
                </span>
              </>
            )}
          </button>
          <div id="panel-notifications" className="panel-topbar-popover" hidden={openPanel !== 'notifications'}>
            {openPanel === 'notifications' && (
              <PanelNotifications
                access={subscription ? subscription.hasPremiumAccess ? 'available' : 'restricted' : subscriptionUnavailable ? 'unavailable' : 'pending'}
                newsUnread={newsUnread}
                onUnreadCount={setSignalUnread}
                onNavigate={() => setOpenPanel(null)}
              />
            )}
          </div>

          <button
            ref={accountTrigger}
            type="button"
            className="panel-topbar-icon"
            aria-label="Account"
            aria-expanded={openPanel === 'account'}
            aria-controls="panel-account"
            onClick={() => togglePanel('account')}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="8" r="3.5" />
              <path d="M5 21v-2a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v2" />
            </svg>
          </button>
          <section
            id="panel-account"
            className="panel-topbar-popover panel-topbar-account"
            aria-labelledby="panel-account-title"
            role="dialog"
            aria-modal="false"
            hidden={openPanel !== 'account'}
          >
            {openPanel === 'account' && (
              <>
                <h2 id="panel-account-title">Account</h2>
                {user && <p className="muted panel-account-identity">{user.email}</p>}
                {user && subscription && (() => {
                  const badge = membershipLabel(subscription);
                  return (
                    <Link
                      className={`membership-badge ${badge.className}`}
                      href="/dashboard#subscription"
                      title={badge.title}
                      onClick={() => setOpenPanel(null)}
                    >
                      {badge.label}
                    </Link>
                  );
                })()}
                {user && subscriptionUnavailable && (
                  <span className="membership-badge is-unavailable">Membership unavailable</span>
                )}
                {user ? (
                  <>
                    <Link href="/settings" onClick={() => setOpenPanel(null)} className="panel-account-link">
                      Account settings
                    </Link>
                    <LogoutButton />
                  </>
                ) : subscriptionUnavailable ? (
                  <Link href="/login" onClick={() => setOpenPanel(null)} className="panel-account-link">
                    Sign in
                  </Link>
                ) : (
                  <p className="muted">Loading account…</p>
                )}
              </>
            )}
          </section>
        </div>
      </header>
    </>
  );
}
