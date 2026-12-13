const CACHE = 'ledger-web-prod-v65';
const SHELL = ['./index.html', './manifest.webmanifest', './app-icon-192.png', './app-icon-512.png', './app-icon-180.png', './bg-home.webp', './assets/sep-line.png', './assets/rio-bunny.webp', './bg-report.webp', './bg-history.webp', './bg-settings.webp', './bg-extra.webp',
  './icons/nav-home.png','./icons/nav-home-on.png','./icons/nav-report.png','./icons/nav-report-on.png','./icons/nav-settings.png','./icons/nav-settings-on.png','./icons/nav-history.png','./icons/nav-history-on.png','./icons/nav-add.png','./icons/op-edit.png','./icons/op-del.png','./icons/cat-food.png','./icons/cat-tobacco.png','./icons/cat-daily.png','./icons/cat-shopping.png','./icons/cat-transport.png','./icons/cat-gacha.png','./icons/cat-subs.png','./icons/cat-housing.png','./icons/cat-utilities.png','./icons/cat-telecom.png','./icons/cat-fashion.png','./icons/cat-hobby.png','./icons/cat-other.png','./icons/cat-salary.png','./icons/cat-points.png','./icons/cat-reserve.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  // Supabase API calls always go to the network; only the app shell is cached.
  if (e.request.url.includes('supabase.co')) return;
  // HTML はネットワーク優先（更新がすぐ反映されるように）。失敗時のみキャッシュ。
  if (e.request.mode === 'navigate' || e.request.url.includes('index.html')) {
    e.respondWith(fetch(e.request.url, { cache: 'no-store' }).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put('./index.html', copy));
      return res;
    }).catch(() => caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
