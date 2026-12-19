"use strict";
/* Fonction « Identifier » : une photo d'animal part (réduite, sans position) dans la boîte privée, le PC l'identifie,
   la réponse revient ; « Ranger » met la photo dans la fiche et coche l'animal.
   Chargé AVANT app.js : ne fait rien tout seul, sauf lire le jeton de la boîte dans l'adresse (#boite=...).
   Contrat d'échange avec la boîte : boite/README.md (dépôt du projet). Décision : docs/DECISIONS.md, « Identification par photo ».
   Stockage sur le téléphone : IndexedDB « carnet-identif » : demandes (photos en attente, réponses) et photos (rangées dans les fiches).
   Fait aussi la sauvegarde automatique des coches et des notes dans la même boîte (fin du fichier). */

const BOITE_URL = "https://boite.theorible1.workers.dev";
const ID_MAX_PHOTOS = 5;

/* ---------- jeton de la boîte : le QR ouvre l'appli avec #boite=<jeton> ---------- */
const jetonBoite = () => { try { return localStorage.getItem("carnet.boite") || ""; } catch (e) { return ""; } };
let jetonToutJusteRecu = false;
(function lireJetonAdresse() {
  const m = location.hash.match(/^#boite=([A-Za-z0-9_-]{20,})$/);
  if (!m) return;
  try {
    localStorage.setItem("carnet.boite", m[1]); jetonToutJusteRecu = true;
    // boîte (re)liée : sa sauvegarde sera relue et fusionnée avant tout envoi, puis tout est renvoyé
    localStorage.removeItem("carnet.sauvegarde.lue"); localStorage.removeItem("carnet.sauvegarde.envoyee_le");
  } catch (e) { /* stockage indisponible */ }
  // le jeton ne reste pas dans l'adresse ; on ouvre l'écran des identifications, qui dit « Boîte reliée »
  history.replaceState(null, "", location.pathname + location.search + "#/identifications");
})();

/* ---------- IndexedDB ---------- */
let idbBase = null;
function idbOuvrir() {
  if (idbBase) return Promise.resolve(idbBase);
  return new Promise((ok, ko) => {
    const r = indexedDB.open("carnet-identif", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("demandes", { keyPath: "id" });
      r.result.createObjectStore("photos", { keyPath: "id" });
    };
    r.onsuccess = () => { idbBase = r.result; ok(idbBase); };
    r.onerror = () => ko(r.error);
  });
}
async function idb(magasin, mode, action) {
  const base = await idbOuvrir();
  return new Promise((ok, ko) => {
    const t = base.transaction(magasin, mode);
    const req = action(t.objectStore(magasin));
    t.oncomplete = () => ok(req ? req.result : undefined);
    t.onerror = t.onabort = () => ko(t.error);
  });
}
const idbTous = (m) => idb(m, "readonly", (s) => s.getAll());
const idbMettre = (m, o) => idb(m, "readwrite", (s) => s.put(o));
const idbOter = (m, id) => idb(m, "readwrite", (s) => s.delete(id));

/* ---------- état en mémoire ---------- */
let DEMANDES = [];        // { id, cree_le, prise_le, carnet, photos: [Blob], etat, reponse, erreur }
let MES_PHOTOS = [];      // { id, blob, especes: [id], date }
let PHOTOS_PAR_ESP = {};  // id d'espèce -> [{ f: adresse blob:, c, e: 1 }]
const URLS = new Map();   // Blob -> adresse blob: (créée une seule fois)
const urlDe = (b) => { if (!URLS.has(b)) URLS.set(b, URL.createObjectURL(b)); return URLS.get(b); };

async function identRecharger() {
  try {
    DEMANDES = await idbTous("demandes");
    MES_PHOTOS = await idbTous("photos");
  } catch (e) { DEMANDES = []; MES_PHOTOS = []; }
  DEMANDES.sort((a, b) => (a.cree_le < b.cree_le ? 1 : -1));
  MES_PHOTOS.sort((a, b) => (a.date < b.date ? 1 : -1));
  PHOTOS_PAR_ESP = {};
  for (const p of MES_PHOTOS) for (const id of new Set((p.especes || []).map(idActuel))) (PHOTOS_PAR_ESP[id] = PHOTOS_PAR_ESP[id] || []).push({ f: urlDe(p.blob), c: "ma photo, " + dateFr(p.date), e: 1 });
}
/* Photos rangées par la fonction Identifier : en tête de la galerie de la fiche. */
const mesPhotos = (id) => PHOTOS_PAR_ESP[id] || [];
/* Photo de la base qui est une de ses photos Identifier (champ « i », ajouter_photos_identifiees.py) déjà sur ce
   téléphone : pas montrée une deuxième fois. Après une réinstallation, c'est la copie de la base qui la lui rend. */
const dejaSurLeTelephone = (p) => !!p.i && MES_PHOTOS.some((m) => m.id === p.i);

/* ---------- photo : réduite et réencodée (le canvas ne garde ni EXIF ni position GPS) ---------- */
async function preparerPhoto(fichier) {
  let src;
  try { src = await createImageBitmap(fichier, { imageOrientation: "from-image" }); }
  catch (e) {
    src = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ko(new Error("image illisible")); i.src = URL.createObjectURL(fichier); });
  }
  const w0 = src.width, h0 = src.height;
  for (const [cote, q] of [[1600, 0.85], [1280, 0.8], [1024, 0.75]]) {
    const k = Math.min(1, cote / Math.max(w0, h0));
    const c = document.createElement("canvas");
    c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    const b = await new Promise((ok) => c.toBlob(ok, "image/jpeg", q));
    if (b && b.size <= 2.8 * 1024 * 1024) return b;   // la boîte refuse au-delà de 3 Mo
  }
  throw new Error("photo trop lourde");
}

/* ---------- échanges avec la boîte ---------- */
async function appelBoite(methode, chemin, corps, type) {
  const entetes = { Authorization: "Bearer " + jetonBoite() };
  if (type) entetes["Content-Type"] = type;
  const r = await fetch(BOITE_URL + chemin, { method: methode, headers: entetes, body: corps, cache: "no-store" });
  let d = null;
  try { d = await r.json(); } catch (e) { /* pas de JSON */ }
  if (!r.ok) { const err = new Error((d && d.erreur) || "erreur " + r.status); err.statut = r.status; throw err; }
  return d;
}

let synchroEnCours = false;
/* Envoie ce qui attend, relit les réponses, refait les effacements ratés. Chaque appel se rejoue sans doublon. */
async function identSynchroniser() {
  if (synchroEnCours || !jetonBoite() || navigator.onLine === false) return;
  synchroEnCours = true;
  let change = false;
  try {
    const ds = await idbTous("demandes");
    for (const d of ds) {
      try {
        if (d.etat === "a_envoyer") {
          for (let n = 1; n <= d.photos.length; n++) await appelBoite("PUT", `/photos/${d.id}/${n}`, d.photos[n - 1], "image/jpeg");
          await appelBoite("PUT", `/demandes/${d.id}`, JSON.stringify({ carnet: d.carnet, nb_photos: d.photos.length, prise_le: d.prise_le }), "application/json");
          d.etat = "envoyee"; d.erreur = ""; await idbMettre("demandes", d); change = true;
        } else if (d.etat === "a_annuler") {
          await appelBoite("DELETE", `/demandes/${d.id}`); await idbOter("demandes", d.id); change = true;
        } else if (d.etat === "a_effacer") {
          await appelBoite("DELETE", `/reponses/${d.id}`); await idbOter("demandes", d.id); change = true;
        }
      } catch (e) {
        if (!e.statut) break;   // pas de réseau : on réessaiera plus tard
        if (d.etat === "a_envoyer") { d.erreur = e.statut === 401 ? "La boîte ne reconnaît pas ce téléphone : rescanne le QR." : "Refusée par la boîte : " + e.message; await idbMettre("demandes", d); change = true; }
        else if (e.statut === 404) { await idbOter("demandes", d.id); change = true; }   // déjà effacée dans la boîte
      }
    }
    if (ds.some((d) => d.etat === "envoyee")) {
      const r = await appelBoite("GET", "/reponses");
      for (const rep of (r && r.reponses) || []) {
        const d = ds.find((x) => x.id === rep.id && x.etat === "envoyee");
        if (d) { d.etat = "repondue"; d.reponse = rep; await idbMettre("demandes", d); change = true; }
      }
    }
  } catch (e) { /* réseau coupé en route */ } finally { synchroEnCours = false; }
  if (change) { await identRecharger(); rafraichirSiVisible(); }
}
function rafraichirSiVisible() {
  const h = location.hash.replace(/^#\/?/, "");
  if (h === "identifications") { const m = document.getElementById("id-msg"); identifications(m ? m.textContent : ""); }   // garde le message affiché
  else if (h === "" && typeof accueil === "function") accueil();
}

/* ---------- nouvelle demande ---------- */
async function nouvelleDemande(fichiers, carnet) {
  const liste = Array.from(fichiers).slice(0, ID_MAX_PHOTOS);
  const photos = [];
  for (const f of liste) photos.push(await preparerPhoto(f));
  const prise = liste.reduce((m, f) => Math.min(m, f.lastModified || Date.now()), Date.now());
  const id = (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12)).toLowerCase();
  const d = { id, cree_le: new Date().toISOString(), prise_le: new Date(prise).toISOString(), carnet, photos, etat: "a_envoyer", reponse: null, erreur: "" };
  await idbMettre("demandes", d);
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* tant pis */ }
  await identRecharger();
  return { d, ignorees: fichiers.length - liste.length };
}

/* ---------- réponse : ranger ou effacer ---------- */
const dateLocale = (iso) => { const t = new Date(iso); return isNaN(t) ? aujourdhui() : t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0"); };
function especesDeLaReponse(d) {
  const res = (d.reponse && d.reponse.resultats) || [];
  return res.map((r) => ({ photo: r.photo, especes: (r.especes || []).filter((x) => x).map((x) => ({ ...x, id: idActuel(x.id) })).filter((x) => PAR_ID[x.id]) }));
}
async function ranger(d) {
  const jour = dateLocale(d.prise_le);
  const coches = [];
  const m = { ...vus() };
  for (const r of especesDeLaReponse(d)) {
    const blob = d.photos[r.photo - 1];
    if (!blob || !r.especes.length) continue;
    const ids = r.especes.map((x) => x.id);
    await idbMettre("photos", { id: d.id + "-" + r.photo, blob, especes: ids, date: jour });   // une photo, rangée dans chaque fiche
    for (const id of ids) { if (!m[id]) m[id] = { date: jour, note: "" }; if (!coches.includes(id)) coches.push(id); }
  }
  ecrireVus(m);
  d.etat = "a_effacer"; d.photos = []; await idbMettre("demandes", d);
  await identRecharger();
  identSynchroniser();
  return coches;
}
async function effacerDemande(d) {
  if (d.etat === "a_envoyer") await idbOter("demandes", d.id);
  else { d.etat = d.etat === "repondue" ? "a_effacer" : "a_annuler"; d.photos = []; await idbMettre("demandes", d); identSynchroniser(); }
  await identRecharger();
}

/* ---------- écran « Identifications » ---------- */
const ETATS = {
  a_envoyer: () => jetonBoite() ? "Attend du réseau pour partir." : "Attend que la boîte soit reliée (QR à scanner).",
  envoyee: () => "Partie. Réponse en général le lendemain.",
  repondue: () => "Réponse arrivée !",
};
const CERTITUDES = { probable: "probable", a_verifier: "pas sûr" };   // « sur » : rien d'affiché
function carteDemande(d) {
  const imgs = d.photos.map((b) => `<img src="${urlDe(b)}" alt="">`).join("");
  let rep = "";
  if (d.etat === "repondue") {
    const res = especesDeLaReponse(d);
    const lignes = res.filter((r) => r.especes.length).map((r) => `<li>${res.length > 1 ? "Photo " + r.photo + " : " : ""}${r.especes.map((x) => `<a href="#/espece/${esc(x.id)}/${esc(d.carnet)}">${esc(PAR_ID[x.id].nom_fr)}</a>${x.certitude && x.certitude !== "sur" ? " (" + esc(CERTITUDES[x.certitude] || x.certitude) + ")" : ""}`).join(", ")}</li>`).join("");
    const note = d.reponse && d.reponse.note ? `<p class="ident-note">${esc(d.reponse.note)}</p>` : "";
    rep = (lignes ? `<ul class="ident-rep">${lignes}</ul>` : `<p class="ident-note">Pas reconnu.</p>`) + note;
    rep += lignes ? `<button class="btn petit" data-ranger="${d.id}">Ranger dans le carnet</button>` : `<button class="btn petit" data-effacer="${d.id}">Effacer</button>`;
  } else {
    rep = `<button class="lien-petit" data-effacer="${d.id}">Annuler</button>`;
  }
  return `<div class="cadre ident"><div class="ident-photos">${imgs}</div>
    <div class="ident-txt"><b>${esc(dateFr(dateLocale(d.prise_le)))} · ${esc(nomCarnet(d.carnet))}</b>
    <span>${esc((ETATS[d.etat] || (() => ""))())}</span>${d.erreur ? `<span class="ident-err">${esc(d.erreur)}</span>` : ""}${rep}</div></div>`;
}
function identifications(message) {
  fond("accueil");
  const visibles = DEMANDES.filter((d) => ETATS[d.etat]);
  const choix = enCours || (visibles[0] && visibles[0].carnet) || CARNETS[0].id;
  app.innerHTML = `<div class="barre"><a class="retour" href="#/" aria-label="Retour">${RETOUR}</a><div class="gros"><h1>Identifier</h1>
      <div class="sous">un animal en photo</div></div></div>
    <div class="bloc"><p>Prends une photo ou choisis-en jusqu'à ${ID_MAX_PHOTOS} du même animal. Elles partent sans leur position dès qu'il y a du réseau ; la réponse arrive en général le lendemain.</p>
      <label class="petite" for="id-carnet">Carnet du voyage</label>
      <select class="choix" id="id-carnet">${CARNETS.map((c) => `<option value="${c.id}"${c.id === choix ? " selected" : ""}>${esc(c.nom)}</option>`).join("")}</select>
      <button class="btn" id="id-photo">📷 Identifier un animal</button>
      <input type="file" id="id-fichier" accept="image/*" multiple hidden>
      <div class="msg" id="id-msg">${esc(message || (jetonToutJusteRecu ? "Boîte reliée : ce téléphone peut envoyer ses photos." : ""))}</div></div>
    ${visibles.length ? visibles.map(carteDemande).join("") : `<div class="vide">Aucune photo en cours.</div>`}`;
  jetonToutJusteRecu = false;
  const fic = document.getElementById("id-fichier");
  document.getElementById("id-photo").onclick = () => fic.click();
  fic.onchange = async () => {
    if (!fic.files.length) return;
    const msg = document.getElementById("id-msg");
    msg.textContent = "Préparation des photos…";
    try {
      const { ignorees } = await nouvelleDemande(fic.files, document.getElementById("id-carnet").value);
      identifications(ignorees ? `${ID_MAX_PHOTOS} photos gardées au plus : ${ignorees} laissée${ignorees > 1 ? "s" : ""} de côté.` : "Photo prête, elle part dès qu'il y a du réseau.");
      identSynchroniser();
    } catch (e) { msg.textContent = "Cette photo n'a pas pu être lue."; }
  };
  app.querySelectorAll("[data-ranger]").forEach((b) => b.onclick = async () => {
    const d = DEMANDES.find((x) => x.id === b.dataset.ranger);
    if (!d) return;
    const coches = await ranger(d);
    identifications(coches.length ? "Rangé et coché : " + coches.map((id) => PAR_ID[id].nom_fr).join(", ") + "." : "Rien à ranger.");
  });
  app.querySelectorAll("[data-effacer]").forEach((b) => b.onclick = async () => {
    const d = DEMANDES.find((x) => x.id === b.dataset.effacer);
    if (!d || !confirm(d.etat === "repondue" ? "Effacer cette réponse ?" : "Annuler cette demande ?")) return;
    await effacerDemande(d);
    identifications();
  });
  identSynchroniser();
}

/* Barre de l'accueil (choix de Quentin, Q-016) : icône appareil photo à gauche de la roue, pastille rouge = réponses à ranger. */
function boutonIdentif() {
  const reponses = DEMANDES.filter((d) => d.etat === "repondue").length;
  const attente = DEMANDES.filter((d) => d.etat === "a_envoyer" || d.etat === "envoyee").length;
  const etat = reponses ? `${reponses} réponse${reponses > 1 ? "s" : ""} à ranger` : attente ? `${attente} photo${attente > 1 ? "s" : ""} en cours` : "";
  return `<a class="rouage identif" href="#/identifications" aria-label="Identifier un animal${etat ? " (" + etat + ")" : ""}">${ico("appareil_photo")}${reponses ? `<span class="pastille">${reponses}</span>` : ""}</a>`;
}

/* Réglages : ligne « Boîte d'identification » (état dans la ligne, un toucher teste la boîte). */
function ligneBoite() {
  return `<button class="lig" id="id-tester" type="button"><span class="lig-ico">${ico("appareil_photo")}</span>
    <span class="lig-txt"><b>Boîte d'identification</b><span class="lig-sous" id="id-msg-test">${jetonBoite() ? "Reliée à ce téléphone · toucher pour tester" : "Pas reliée : scanne son QR avec ce téléphone"}</span></span><span class="lig-fleche"></span></button>`;
}
function brancherBlocIdentif() {
  const b = document.getElementById("id-tester");
  if (!b) return;
  b.onclick = async () => {
    const m = document.getElementById("id-msg-test");
    if (!jetonBoite()) { m.textContent = "Ouvre l'appareil photo du téléphone et scanne le QR de la boîte."; return; }
    m.textContent = "Test…";
    try { const e = await appelBoite("GET", "/etat"); m.textContent = "La boîte répond" + (e && e.role === "tel" ? " et reconnaît ce téléphone." : "."); }
    catch (e) { m.textContent = e.statut === 401 ? "La boîte ne reconnaît pas ce téléphone : rescanne le QR." : e.statut ? "La boîte répond mal : " + e.message : "Pas de réseau, ou boîte injoignable."; }
  };
}

/* ---------- sauvegarde en fichier : les photos rangées y vont aussi ---------- */
const blobEnTexte = (b) => new Promise((ok, ko) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => ko(r.error); r.readAsDataURL(b); });
async function photosPourSauvegarde() {
  const out = [];
  for (const p of MES_PHOTOS) out.push({ id: p.id, especes: p.especes, date: p.date, data: await blobEnTexte(p.blob) });
  return out;
}
async function restaurerPhotos(liste) {
  if (!Array.isArray(liste)) return 0;
  const deja = new Set(MES_PHOTOS.map((p) => p.id));
  let n = 0;
  for (const p of liste) {
    if (!p || !p.id || deja.has(p.id) || typeof p.data !== "string" || !p.data.startsWith("data:image/")) continue;
    const blob = await (await fetch(p.data)).blob();
    await idbMettre("photos", { id: p.id, blob, especes: [...new Set((p.especes || []).map(idActuel))].filter((id) => PAR_ID[id]), date: p.date || aujourdhui() });
    n++;
  }
  if (n) await identRecharger();
  return n;
}

/* ---------- sauvegarde automatique des coches et des notes dans la boîte ----------
   Envoi après un changement (au plus tôt 15 min après le précédent) ou dès qu'elle quitte l'appli, s'il y a du réseau.
   Sur un téléphone neuf, ou après un nouveau QR, la sauvegarde de la boîte est d'abord relue et fusionnée sans rien
   effacer (reprendreObservations, app.js) : un téléphone vide n'écrase jamais la bonne copie. La boîte garde aussi
   la dernière sauvegarde de chaque jour pendant 90 jours. Contrat : boite/README.md, « Sauvegarde des coches ». */
const SV_A_ENVOYER = "carnet.sauvegarde.a_envoyer", SV_LUE = "carnet.sauvegarde.lue", SV_ENVOYEE = "carnet.sauvegarde.envoyee_le", SV_INFO = "carnet.sauvegarde.info";
const SV_ECART = 15 * 60 * 1000;
const svLire = (k) => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
const svEcrire = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) { /* stockage indisponible */ } };
const svDepuis = () => Date.now() - (Date.parse(svLire(SV_ENVOYEE)) || 0);
let svMinuteur = null, svEnCours = false;
function sauvegardeAEnvoyer() { svEcrire(SV_A_ENVOYER, "1"); sauvegardePrevoir(); }
function sauvegardePrevoir() {
  if (svMinuteur || !jetonBoite()) return;
  svMinuteur = setTimeout(() => { svMinuteur = null; sauvegarderDansBoite(); }, Math.max(30000, SV_ECART - svDepuis()));
}
const pluriel = (n, mot) => n + " " + mot + (n > 1 ? "s" : "");
/* Relit la sauvegarde de la boîte et la fusionne. Vrai si la lecture a abouti (y compris : pas encore de sauvegarde). */
async function sauvegardeReprendre() {
  let d;
  try { d = await appelBoite("GET", "/sauvegarde"); }
  catch (e) {
    // boîte vide : on y met tout (une ancienne boîte sans sauvegarde répond « route inconnue » : on attend)
    if (e.statut === 404 && e.message === "pas de sauvegarde") { svEcrire(SV_LUE, "1"); svEcrire(SV_A_ENVOYER, "1"); return true; }
    if (e.statut === 401) svEcrire(SV_INFO, "La boîte ne reconnaît pas ce téléphone : rescanne le QR.");
    return false;
  }
  const { ajoutes, notes } = reprendreObservations(d && d.vus);
  if (d && d.encours && !enCours && CARNETS.some((c) => c.id === d.encours)) definirEnCours(d.encours);
  svEcrire(SV_LUE, "1");
  svEcrire(SV_A_ENVOYER, "1");   // la boîte reçoit l'état fusionné
  if (ajoutes || notes) {
    const msg = "Sauvegarde reprise : " + [ajoutes ? pluriel(ajoutes, "observation") : "", notes ? pluriel(notes, "note") : ""].filter(Boolean).join(" et ") + ".";
    svEcrire(SV_INFO, msg);
    rafraichirSiVisible();
    const m = document.getElementById("id-msg");
    if (m) m.textContent = (m.textContent ? m.textContent + " " : "") + msg;
  }
  return true;
}
/* force : envoie tout de suite (bouton des Réglages) ; enPartant : elle quitte l'appli. Rend vrai si la boîte a reçu. */
async function sauvegarderDansBoite(force, enPartant) {
  if (svEnCours || !jetonBoite() || navigator.onLine === false || !Object.keys(PAR_ID).length) return false;
  svEnCours = true;
  try {
    if (!svLire(SV_LUE) && !(await sauvegardeReprendre())) return false;
    if (!force && !svLire(SV_A_ENVOYER) && svLire(SV_ENVOYEE)) return true;   // rien de neuf depuis le dernier envoi
    if (!force && !enPartant && svDepuis() < SV_ECART) { sauvegardePrevoir(); return false; }
    const corps = JSON.stringify({ appli: "carnet", date: aujourdhui(), version: self.VERSION || "", vus: vus(), encours: enCours });
    svEcrire(SV_A_ENVOYER, "");   // effacé avant l'envoi : une coche mise pendant l'envoi le remet
    try {
      await appelBoite("PUT", "/sauvegarde", corps, "application/json");   // en arrière-plan, la page vit encore le temps de l'envoi
      svEcrire(SV_ENVOYEE, new Date().toISOString());
      if (svLire(SV_INFO).startsWith("La boîte ne reconnaît")) svEcrire(SV_INFO, "");
      return true;
    } catch (e) {
      svEcrire(SV_A_ENVOYER, "1");
      if (e.statut === 401) svEcrire(SV_INFO, "La boîte ne reconnaît pas ce téléphone : rescanne le QR.");
      return false;
    }
  } finally { svEnCours = false; }
}
/* Réglages : ligne « Sauvegarde automatique » (état dans la ligne, un toucher envoie tout de suite). */
const momentFr = (iso) => { const t = new Date(iso); return isNaN(t) ? "" : t.toLocaleString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); };
function etatSauvegardeAuto() {
  if (!jetonBoite()) return "Se fera toute seule dès que la boîte sera reliée (QR à scanner)";
  const info = svLire(SV_INFO), quand = svLire(SV_ENVOYEE);
  return (info ? info + " · " : "") + (quand ? "Dernière : " + momentFr(quand) + " · toucher pour envoyer" : "Pas encore envoyée · toucher pour envoyer");
}
function ligneSauvegardeAuto() {
  return `<button class="lig" id="sv-auto" type="button"><span class="lig-ico">${ico("quand")}</span>
    <span class="lig-txt"><b>Sauvegarde automatique</b><span class="lig-sous" id="sv-msg">${esc(etatSauvegardeAuto())}</span></span><span class="lig-fleche"></span></button>`;
}
function brancherSauvegardeAuto() {
  const b = document.getElementById("sv-auto");
  if (!b) return;
  b.onclick = async () => {
    const m = document.getElementById("sv-msg");
    if (!jetonBoite()) { m.textContent = "Ouvre l'appareil photo du téléphone et scanne le QR de la boîte."; return; }
    if (navigator.onLine === false) { m.textContent = "Pas de réseau : elle partira toute seule plus tard."; return; }
    m.textContent = "Envoi…";
    svEcrire(SV_INFO, "");
    const ok = await sauvegarderDansBoite(true);
    const n = Object.keys(vus()).length;
    m.textContent = ok ? "Envoyée à l'instant : " + n + " anima" + (n > 1 ? "ux" : "l") + " et leurs notes." : (svLire(SV_INFO) || "Pas envoyée : réessaie avec du réseau.");
  };
}

/* ---------- au démarrage et au retour dans l'appli ---------- */
function identDemarrer() {
  identSynchroniser();
  sauvegarderDansBoite();
  window.addEventListener("online", () => { identSynchroniser(); sauvegarderDansBoite(); });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { identSynchroniser(); sauvegarderDansBoite(); }
    else sauvegarderDansBoite(false, true);   // elle quitte l'appli : la dernière coche part tout de suite
  });
}
