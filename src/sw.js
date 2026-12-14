"use strict";

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const watchId = event.notification.data?.watchId;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows[0];
    if (client) {
      client.postMessage({ type: "open-watch", watchId });
      await client.focus().catch(() => {});
      return;
    }
    const url = new URL(watchId ? "./#alerts" : "./", self.registration.scope).href;
    await self.clients.openWindow(url);
  })());
});
