"use strict";
/* Service worker : l'appli marche sans réseau.
   Coque (pages, styles, scripts, données) mise en cache à l'installation, dans le cache de la version ;
   photos rangées à la première vue dans une réserve gardée d'une version à l'autre (PHOTOS, plus bas). */
importScripts("version.js");
const CACHE = "carnet-" + self.VERSION;
const COQUE = ["./", "index.html", "style.css", "app.js", "identifier.js", "version.js", "themes.css", "themes.js", "manifest.webmanifest", "data/especes.json", "icons/icon-192.png", "icons/icon-512.png",
  "icons/icon-maskable-512.png", "fonts/fredoka.woff2", "fonts/caveat.woff2", "fonts/nunito.woff2", "fonts/nunito-italique.woff2"]
  .concat(["tous", "mammiferes", "oiseaux", "reptiles_amphibiens", "insectes_araignees", "vie_marine", "domestiques", "voyage", "rose_des_vents", "taille", "reglages", "appareil_photo", "telecharger", "retour", "reconnaitre",
    "confondre", "ou_chercher", "milieu", "lieu", "quand", "vu", "saviez_vous", "afrique_du_sud", "japon", "france", "thailande", "costa_rica", "royaume_uni", "irlande", "etats_unis"].map((n) => "icones/" + n + ".svg"))
  .concat(["accueil", "afrique_du_sud", "japon", "france", "thailande", "costa_rica", "royaume_uni", "irlande", "etats_unis"].map((n) => "fonds/" + n + ".webp"));

self.addEventListener("install", (e) => {
  // Pas de skipWaiting ici : la nouvelle version s'installe en fond puis attend. L'appli affiche « Nouvelle version
  // disponible » et c'est l'utilisatrice qui redémarre (message MAJ).
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(COQUE.map((f) => new Request(f, { cache: "reload" })))));
});
/* Photos : réserve à part, PHOTOS, gardée d'une version à l'autre (19/12/2026). Leur adresse porte l'empreinte du
   contenu (« photos/x.jpg?v=1a2b3c4d », voir construire_appli.py) : une photo remplacée a une nouvelle adresse.
   Nom sans « carnet- » : les anciens service workers effacent tout ce qui commence par « carnet- ». */
const PHOTOS = "photos-carnet";
const estPhoto = (url) => new URL(url).pathname.includes("/photos/");
async function hex8(rep) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", await rep.clone().arrayBuffer()));
  return [...h.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
/* À l'activation : retire de la réserve les photos qui ne sont plus dans les fiches (ou remplacées), puis y range
   celles des anciennes versions (avant le 19/12/2026, les photos étaient dans le cache de la version), si leur contenu
   correspond bien à l'empreinte d'aujourd'hui. Une erreur ici ne bloque pas l'appli : au pire, on retélécharge. */
async function rangerPhotos(anciens) {
  try {
    const fiches = await (await caches.open(CACHE)).match("data/especes.json");
    if (!fiches) return;
    const parNom = new Map();
    for (const esp of await fiches.json()) for (const p of esp.photos || []) {
      const u = new URL(p.f, self.registration.scope);
      parNom.set(u.pathname.split("/").pop(), u.href);
    }
    const voulues = new Set(parNom.values());
    const res = await caches.open(PHOTOS);
    for (const k of await res.keys()) if (!voulues.has(k.url)) await res.delete(k);
    if (!self.crypto || !crypto.subtle) return;
    for (const nom of anciens) {
      const vieux = await caches.open(nom);
      for (const k of await vieux.keys()) {
        if (!estPhoto(k.url)) continue;
        const cible = parNom.get(new URL(k.url).pathname.split("/").pop());
        if (!cible || (await res.match(cible))) continue;
        const rep = await vieux.match(k);
        if (rep && rep.ok && (await hex8(rep)) === new URL(cible).searchParams.get("v")) await res.put(cible, rep);
      }
    }
  } catch (err) { /* rien de grave : les photos manquantes se retéléchargeront */ }
}
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const anciens = (await caches.keys()).filter((k) => k.startsWith("carnet-") && k !== CACHE);
    await rangerPhotos(anciens);
    await Promise.all(anciens.map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener("message", (e) => {
  if (!e.data) return;
  if (e.data.type === "MAJ") self.skipWaiting();
  if (e.data.type === "VERSION" && e.ports[0]) e.ports[0].postMessage(self.VERSION);
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  if (new URL(e.request.url).origin !== location.origin) return;   // boîte d'identification : jamais de cache
  if (estPhoto(e.request.url)) {   // photo : adresse exacte (empreinte comprise), dans la réserve gardée
    e.respondWith(caches.open(PHOTOS).then((res) => res.match(e.request).then((hit) => hit || fetch(e.request).then((rep) => {
      if (rep && rep.ok) res.put(e.request, rep.clone());
      return rep;
    }))));
    return;
  }
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((rep) => {
      if (rep && rep.ok && new URL(e.request.url).origin === location.origin) {
        const copie = rep.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copie));
      }
      return rep;
    }).catch(() => (e.request.mode === "navigate" ? caches.match("index.html") : undefined)))
  );
});
