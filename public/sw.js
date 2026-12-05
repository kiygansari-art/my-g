self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',()=>{});
self.addEventListener('push',e=>{let d={};try{d=e.data.json()}catch{}
 e.waitUntil(self.registration.showNotification(d.title||'NANO BURGER',{body:d.body||'',icon:'/icon-192.png',badge:'/icon-192.png',tag:'nano-offer',renotify:true,requireInteraction:true,vibrate:[400,200,400,200,400,200,400],data:{url:d.url||'/'}}))});
self.addEventListener('notificationclick',e=>{e.notification.close();const u=(e.notification.data&&e.notification.data.url)||'/';
 e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(l=>{for(const c of l){if('focus'in c){if(c.navigate)c.navigate(u);return c.focus()}}return clients.openWindow(u)}))});
