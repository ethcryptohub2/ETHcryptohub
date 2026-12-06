export const TITLE_MAX_LENGTH = 140;
export const BODY_MAX_LENGTH = 2000;
export const CTA_LABEL_MAX_LENGTH = 40;
export const CTA_PATH_MAX_LENGTH = 160;

export const ALLOWED_CTA_DESTINATIONS: ReadonlyArray<{ path: string; label: string }> = [
  { path: '/dashboard#subscription-management', label: 'Subscription & Renewal' },
  { path: '/dashboard', label: 'Trading Dashboard' },
  { path: '/scanner', label: 'Market Scanner' },
  { path: '/scanner/history', label: 'Signal History' },
  { path: '/scanner/performance', label: 'Signal Performance' },
  { path: '/positions', label: 'Active Trades' },
  { path: '/trades', label: 'Trade History' },
  { path: '/binance', label: 'Exchange Connections' },
  { path: '/settings#trading-settings', label: 'Trading Settings' },
  { path: '/settings', label: 'Account Settings' },
  { path: '/notifications', label: 'Notifications Center' },
  { path: '/news', label: 'Crypto News' },
  { path: '/intelligence', label: 'Intelligence Watchlist' },
  { path: '/profile', label: 'Profile' },
];
