// Offline cache for Orbital Legion.
// Online: always loads the newest game from the site and saves a copy.
// Offline: plays the last saved copy.
// Only good responses (status 200) are ever saved, so an error page can't replace the game.
const V='orbital-legion-v3';
const FILES=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./icon-maskable-512.png','./apple-touch-icon.png'];
const good=r=>r&&r.ok&&r.status===200&&(r.type==='basic'||r.type==='cors');
self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(FILES)).catch(()=>{}).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(u.host==='fonts.googleapis.com'||u.host==='fonts.gstatic.com'){
    e.respondWith(caches.open(V).then(c=>c.match(e.request).then(r=>r||fetch(e.request).then(n=>{if(good(n))c.put(e.request,n.clone());return n}).catch(()=>new Response('',{status:503})))));return}
  if(e.request.method!=='GET'||u.origin!==location.origin)return;
  if(u.pathname.endsWith('/health'))return;
  const page=e.request.mode==='navigate'||u.pathname.endsWith('/')||u.pathname.endsWith('.html');
  if(page){
    // newest game first; fall back to the saved copy when there is no connection or the site answers with an error
    e.respondWith(fetch(e.request,{cache:'no-store'}).then(n=>{
      if(!good(n))return caches.match('./index.html').then(r=>r||n);
      const cp=n.clone();caches.open(V).then(c=>{c.put('./index.html',cp.clone());c.put('./',cp)});return n
    }).catch(()=>caches.match('./index.html').then(r=>r||caches.match('./'))));return}
  e.respondWith(caches.match(e.request,{ignoreSearch:true}).then(r=>r||fetch(e.request).then(n=>{if(good(n)){const cp=n.clone();caches.open(V).then(c=>c.put(e.request,cp))}return n})));
});
