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
/* Au chargement, puis à chaque changement d'écran (route, app.js) : un QR scanné alors que l'appli est déjà ouverte
   change l'adresse sans recharger la page. Rend vrai si un jeton vient d'arriver. */
function lireJetonAdresse() {
  const m = location.hash.match(/^#boite=([A-Za-z0-9_-]{20,})$/);
  if (!m) return false;
  try {
    localStorage.setItem("carnet.boite", m[1]); jetonToutJusteRecu = true;
    // boîte (re)liée : ce téléphone lui envoie tout de suite sa sauvegarde (fin du fichier)
    localStorage.removeItem("carnet.sauvegarde.envoyee_le"); localStorage.removeItem("carnet.sauvegarde.refus");
  } catch (e) { /* stockage indisponible */ }
  // le jeton ne reste pas dans l'adresse ; on ouvre l'écran des identifications, qui dit « Boîte reliée »
  history.replaceState(null, "", location.pathname + location.search + "#/identifications");
  return true;
}
lireJetonAdresse();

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
const DELAI_SAUVEGARDE = 30 * 1000;
async function appelBoite(methode, chemin, corps, type) {
  const entetes = { Authorization: "Bearer " + jetonBoite() };
  if (type) entetes["Content-Type"] = type;
  // Sauvegardes : sur un réseau capté mais mort (Wi-Fi d'hôtel), on abandonne au bout de 30 s, sinon les envois suivants
  // attendraient derrière. Pas de limite pour les photos, bien plus lentes à partir.
  const arret = chemin.startsWith("/sauvegardes") ? new AbortController() : null;
  const minuteur = arret && setTimeout(() => arret.abort(), DELAI_SAUVEGARDE);
  try {
    const r = await fetch(BOITE_URL + chemin, { method: methode, headers: entetes, body: corps, cache: "no-store", signal: arret ? arret.signal : undefined });
    let d = null;
    try { d = await r.json(); } catch (e) { /* pas de JSON */ }
    if (!r.ok) { const err = new Error((d && d.erreur) || "erreur " + r.status); err.statut = r.status; throw err; }
    return d;
  } finally { clearTimeout(minuteur); }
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

const idAleatoire = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12)).toLowerCase();

/* ---------- nouvelle demande ---------- */
async function nouvelleDemande(fichiers, carnet) {
  const liste = Array.from(fichiers).slice(0, ID_MAX_PHOTOS);
  const photos = [];
  for (const f of liste) photos.push(await preparerPhoto(f));
  const prise = liste.reduce((m, f) => Math.min(m, f.lastModified || Date.now()), Date.now());
  const d = { id: idAleatoire(), cree_le: new Date().toISOString(), prise_le: new Date(prise).toISOString(), carnet, photos, etat: "a_envoyer", reponse: null, erreur: "" };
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
/* Une photo abîmée, ou qui ne tient plus sur le téléphone, n'empêche pas de reprendre les suivantes : elle est comptée. */
async function restaurerPhotos(liste) {
  const deja = new Set(MES_PHOTOS.map((p) => p.id));
  let reprises = 0, ratees = 0;
  for (const p of Array.isArray(liste) ? liste : []) {
    if (!p || !p.id || deja.has(p.id) || typeof p.data !== "string" || !p.data.startsWith("data:image/")) continue;
    try {
      const blob = await (await fetch(p.data)).blob();
      await idbMettre("photos", { id: p.id, blob, especes: [...new Set((p.especes || []).map(idActuel))].filter((id) => PAR_ID[id]), date: p.date || aujourdhui() });
      reprises++;
    } catch (e) { ratees++; }
  }
  if (reprises) await identRecharger();
  return { reprises, ratees };
}

/* ---------- sauvegarde automatique des coches et des notes dans la boîte ----------
   UNE PAR TÉLÉPHONE : plusieurs téléphones ont le même QR, leurs coches ne doivent jamais se mélanger. Chacun a un
   identifiant tiré au hasard, gardé ici ; il n'écrit que la sienne et ne lit rien de lui-même. Reprendre celle d'un
   autre téléphone (perdu, changé) se fait à la demande : Réglages > « Restaurer une sauvegarde ».
   Envoi dès que la boîte est reliée, après un changement (au plus tôt 15 min après le précédent) ou dès qu'elle quitte
   l'appli, s'il y a du réseau. La boîte garde aussi la dernière sauvegarde de chaque jour pendant 90 jours.
   Contrat : boite/README.md, « Sauvegarde des coches ». */
const SV_TEL = "carnet.sauvegarde.tel", SV_A_ENVOYER = "carnet.sauvegarde.a_envoyer", SV_ENVOYEE = "carnet.sauvegarde.envoyee_le", SV_REFUS = "carnet.sauvegarde.refus";
const SV_ECART = 15 * 60 * 1000;
const svLire = (k) => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
const svEcrire = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) { /* stockage indisponible */ } };
const svDepuis = () => Date.now() - (Date.parse(svLire(SV_ENVOYEE)) || 0);
const pluriel = (n, mot) => n + " " + mot + (n > 1 ? "s" : "");
const animaux = (n) => n + " anima" + (n > 1 ? "ux" : "l");
/* Identifiant de ce téléphone. Vide si le stockage refuse de le garder : on n'envoie rien, plutôt qu'une sauvegarde de plus à chaque ouverture. */
function svTelephone() { if (!svLire(SV_TEL)) svEcrire(SV_TEL, idAleatoire()); return svLire(SV_TEL); }

/* La boîte a répondu non : la raison en clair, jamais « réessaie avec du réseau » (le réseau, lui, marche). */
const BOITE_SANS_COCHES = "La boîte ne garde pas encore les coches : elles restent sur ce téléphone.";
function raisonRefus(e, suite) {
  if (e.statut === 401) return "La boîte ne reconnaît pas ce téléphone : rescanne le QR.";
  if (e.statut === 404 && e.message === "route inconnue") return BOITE_SANS_COCHES;   // boîte pas encore à jour
  return "La boîte a répondu « " + e.message + " » : " + suite;
}

let svMinuteur = null, svEnvoi = null, svChangements = 0, svFin = -Infinity;
function sauvegardeAEnvoyer() { svEcrire(SV_A_ENVOYER, Date.now() + "-" + ++svChangements); sauvegardePrevoir(); }
function sauvegardePrevoir() {
  if (svMinuteur || !jetonBoite()) return;
  svMinuteur = setTimeout(() => { svMinuteur = null; sauvegarderDansBoite(); }, Math.max(30000, SV_ECART - svDepuis()));
}
/* force : envoie tout de suite (ligne des Réglages) ; enPartant : elle quitte l'appli. Rend vrai si la boîte est à jour. */
async function sauvegarderDansBoite(force, enPartant) {
  while (svEnvoi) await svEnvoi;   // un envoi à la fois ; une coche mise pendant celui-là part avec le suivant
  if (!jetonBoite() || navigator.onLine === false || !Object.keys(PAR_ID).length) return false;
  // rien de neuf ; un appui juste après un envoi ne renvoie rien non plus (la boîte refuse deux écritures en une seconde)
  if (!svLire(SV_A_ENVOYER) && svLire(SV_ENVOYEE) && (!force || svDepuis() < 5000)) return true;
  if (!force && !enPartant && svDepuis() < SV_ECART) { sauvegardePrevoir(); return false; }
  const tel = svTelephone();
  if (!tel) return false;
  svEnvoi = svEnvoyer(tel).finally(() => { svEnvoi = null; });
  return svEnvoi;
}
async function svEnvoyer(tel) {
  const attente = 1100 - (performance.now() - svFin);   // la boîte refuse deux écritures en une seconde
  if (attente > 0) await new Promise((suite) => setTimeout(suite, attente));
  const marque = svLire(SV_A_ENVOYER);
  const corps = JSON.stringify({ appli: "carnet", date: aujourdhui(), version: self.VERSION || "", vus: vus(), encours: enCours });
  let ok = false;
  try {
    await appelBoite("PUT", "/sauvegardes/" + tel, corps, "application/json");
    // la marque ne s'efface qu'une fois la sauvegarde reçue, et si rien n'a changé entre-temps : un envoi coupé (appli fermée) repart à la prochaine ouverture
    if (svLire(SV_A_ENVOYER) === marque) svEcrire(SV_A_ENVOYER, "");
    svEcrire(SV_ENVOYEE, new Date().toISOString());
    svEcrire(SV_REFUS, "");
    ok = true;
  } catch (e) {
    if (!marque) svEcrire(SV_A_ENVOYER, String(Date.now()));
    if (e.statut) svEcrire(SV_REFUS, raisonRefus(e, "l'appli réessaiera toute seule."));
  }
  svFin = performance.now();
  direSauvegardeAuto(etatSauvegardeAuto());   // Réglages ouverts pendant l'envoi : la ligne suit
  return ok;
}

/* Réglages : ligne « Sauvegarde automatique » (état dans la ligne, un toucher envoie tout de suite). */
const momentFr = (iso) => {
  const t = new Date(iso);
  return isNaN(t) ? "" : t.toLocaleString("fr-FR", { day: "numeric", month: "long", ...(t.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }), hour: "2-digit", minute: "2-digit" });
};
const direSauvegardeAuto = (texte) => { const m = document.getElementById("sv-msg"); if (m) m.textContent = texte; };
function etatSauvegardeAuto() {
  if (!jetonBoite()) return "Se fera toute seule dès que la boîte sera reliée (QR à scanner)";
  const refus = svLire(SV_REFUS), quand = svLire(SV_ENVOYEE);
  return (refus ? refus + " · " : "") + (quand ? "Dernière : " + momentFr(quand) : "Pas encore envoyée") + " · toucher pour envoyer";
}
function ligneSauvegardeAuto() {
  if (svLire(SV_REFUS) === BOITE_SANS_COCHES) return "";   // boîte pas encore à jour : pas de ligne qui aurait l'air en panne
  return `<button class="lig" id="sv-auto" type="button"><span class="lig-ico">${ico("quand")}</span>
    <span class="lig-txt"><b>Sauvegarde automatique</b><span class="lig-sous" id="sv-msg">${esc(etatSauvegardeAuto())}</span></span><span class="lig-fleche"></span></button>`;
}
function brancherSauvegardeAuto() {
  const b = document.getElementById("sv-auto");
  if (!b) return;
  b.onclick = async () => {
    if (!jetonBoite()) return direSauvegardeAuto("Ouvre l'appareil photo du téléphone et scanne le QR de la boîte.");
    if (navigator.onLine === false) return direSauvegardeAuto("Pas de réseau : elle partira toute seule plus tard.");
    direSauvegardeAuto("Envoi…");
    svEcrire(SV_REFUS, "");
    const ok = await sauvegarderDansBoite(true);
    direSauvegardeAuto(ok ? "Envoyée à l'instant : " + animaux(Object.keys(vus()).length) + ", avec les notes."
      : svLire(SV_REFUS) || "Boîte injoignable pour l'instant : elle partira toute seule plus tard.");
  };
}

/* ---------- Réglages : « Restaurer une sauvegarde » ----------
   Un volet : les sauvegardes des autres téléphones gardées dans la boîte (date, nombre d'animaux), ou un fichier.
   Toujours choisi et confirmé : une reprise ajoute des coches et ne s'annule pas. */
function ligneRestaurer() {
  return `<button class="lig" id="restaure" type="button" aria-expanded="false"><span class="lig-ico">${ico("retour")}</span>
      <span class="lig-txt"><b>Restaurer une sauvegarde</b><span class="lig-sous" id="msg1r">Nouveau téléphone, ou coches perdues</span></span><span class="lig-fleche"></span></button>
    <div class="lig-detail" id="reprises" hidden><p>Les coches reprises s'ajoutent à celles de ce téléphone, sans rien effacer.</p>
      <div id="rep-boite"></div><button class="btn petit" id="rep-fichier" type="button">Choisir un fichier</button></div>
    <input type="file" id="fichier" accept="application/json,.json" hidden>`;
}
const direReprise = (texte) => { const m = document.getElementById("msg1r"); if (m) m.textContent = texte; };
function brancherRestaurer() {
  const ligne = document.getElementById("restaure"), volet = document.getElementById("reprises"), fic = document.getElementById("fichier");
  ligne.onclick = () => {
    volet.hidden = !volet.hidden; ligne.setAttribute("aria-expanded", String(!volet.hidden));
    if (!volet.hidden) listerReprises(document.getElementById("rep-boite"));
  };
  document.getElementById("rep-fichier").onclick = () => fic.click();
  fic.onchange = async () => {
    const f = fic.files[0];
    if (!f) return;
    let d = null;
    try { d = JSON.parse(await f.text()); } catch (e) { /* pas une sauvegarde : dit plus bas */ }
    fic.value = "";   // le même fichier peut être rechoisi
    await reprendre(d, d && d.date ? "du " + dateFr(d.date) : "");
  };
}
async function listerReprises(zone) {
  if (!jetonBoite()) { zone.innerHTML = `<p>Pour voir celles de la boîte, scanne d'abord son QR avec ce téléphone.</p>`; return; }
  zone.innerHTML = `<p>Recherche dans la boîte…</p>`;
  let liste;
  try { liste = (await appelBoite("GET", "/sauvegardes")).sauvegardes || []; }
  catch (e) { zone.innerHTML = `<p>${esc(e.statut ? raisonRefus(e, "réessaie plus tard.") : "Boîte injoignable : il faut du réseau pour voir ce qu'elle garde.")}</p>`; return; }
  // pas la sienne (ses coches sont déjà ici), ni les essais faits depuis le PC
  const autres = liste.filter((s) => s.recue_le && s.tel !== svLire(SV_TEL) && !s.tel.startsWith("essai-"));
  zone.innerHTML = autres.length ? `<p>Choisis la sauvegarde à reprendre :</p>` + autres.map((s, i) =>
    `<button class="reprise" type="button" data-i="${i}"><b>${esc(animaux(s.coches))}</b><span>envoyée le ${esc(momentFr(s.recue_le))}</span>${s.encours ? `<span>voyage en cours : ${esc(nomCarnet(s.encours))}</span>` : ""}</button>`).join("")
    : `<p>${liste.length ? "Dans la boîte, il n'y a que celle de ce téléphone." : "La boîte n'a pas encore de sauvegarde."}</p>`;
  zone.querySelectorAll(".reprise").forEach((b) => b.onclick = () => reprendreDeLaBoite(autres[b.dataset.i]));
}
async function reprendreDeLaBoite(s) {
  if (!accordReprise(s.coches, "envoyée le " + momentFr(s.recue_le))) return;
  direReprise("Reprise en cours…");
  let d = null, souci = "Boîte injoignable : il faut du réseau.";
  try { d = await appelBoite("GET", "/sauvegardes/" + s.tel); } catch (e) { if (e.statut) souci = raisonRefus(e, "réessaie plus tard."); }
  if (d) await reprendre(d, "", true); else direReprise(souci);   // pas de réponse, ou réponse coupée en route
}
const accordReprise = (n, quand) => confirm(`Reprendre cette sauvegarde (${animaux(n)}${quand ? ", " + quand : ""}) ?\n\nSes coches s'ajoutent à celles de ce téléphone. Ça ne s'annule pas.`);
async function reprendre(d, quand, dejaConfirme) {
  if (!d || d.appli !== "carnet" || !d.vus || typeof d.vus !== "object" || Array.isArray(d.vus)) return direReprise("Ce fichier n'est pas une sauvegarde valide.");
  if (!dejaConfirme && !accordReprise(Object.keys(d.vus).length, quand)) return;
  const { ajoutes, notes, autresNotes, inconnus } = reprendreObservations(d.vus);
  if (d.encours && !enCours && CARNETS.some((c) => c.id === d.encours)) definirEnCours(d.encours);
  const { reprises, ratees } = await restaurerPhotos(d.photos);
  const bilan = [ajoutes && pluriel(ajoutes, "observation"), notes && pluriel(notes, "note"), reprises && pluriel(reprises, "photo")].filter(Boolean).join(", ");
  const deCote = [
    autresNotes && (autresNotes > 1 ? autresNotes + " notes différentes (celles d'ici sont gardées)" : "1 note différente (celle d'ici est gardée)"),
    inconnus && animaux(inconnus) + (inconnus > 1 ? " inconnus" : " inconnu") + " de cette version",
    ratees && pluriel(ratees, "photo") + (ratees > 1 ? " (abîmées" : " (abîmée") + ", ou plus de place)",
  ].filter(Boolean).join(", ");
  if (document.getElementById("restaure")) reglages();   // volet refermé, nombre d'animaux à jour
  direReprise((bilan ? "Récupéré : " + bilan + "." : deCote ? "Rien à ajouter." : "Rien à ajouter : ce téléphone avait déjà tout.") + (deCote ? " Laissé de côté : " + deCote + "." : ""));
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
