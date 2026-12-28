self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let data = { title: "Media Manager", body: "Media Manager has an update", tag: "media-manager", url: "/" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // keep generic text
  }
  event.waitUntil(
    self.registration.showNotification(String(data.title || "Media Manager"), {
      body: String(data.body || "Media Manager has an update"),
      tag: String(data.tag || "media-manager"),
      data: { url: "/" },
      icon: "/icon-192.png",
      badge: "/icon-192.png",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) return client.focus();
      }
      return self.clients.openWindow("/");
    }),
  );
});
