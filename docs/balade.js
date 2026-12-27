// Balade à vélo : cycliste, caméra à la troisième personne et profil qui sert de barre de lecture.
import * as THREE from 'three';

const $ = id => document.getElementById(id);
const fr = (v, d = 1) => v.toLocaleString('fr-CA', { minimumFractionDigits: d, maximumFractionDigits: d });
const metres = v => v >= 1000 ? fr(v / 1000, 2) + ' km' : Math.round(v) + ' m';
const borne = (v, a, b) => Math.min(b, Math.max(a, v));
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);

// sol(x, z) : hauteur affichée ; vraie(x, z) : altitude réelle, sans l'amplification du relief
export function creerBalade({ scene, camera, dom, L, H, sol, vraie, parcours, modeles, ombre, devant, demander, surChangement }) {
  const etat = { active: false, lecture: false, cycliste: V(), get recul() { return recul; } };
  let chemin = null, choix = -1, inverse = false, s = 0, vitesse = 5;
  let cap = 0, nord = false, ecartCap = 0, hauteurVue = .32, recul = 5.4, yLisse = null, dernier = null, tour = 0, roue = 0;
  const monde = new THREE.Group();
  monde.visible = false;
  scene.add(monde);

  /* ---------- vélo et cycliste ----------
     Repère du vélo : x à droite, y vers le haut depuis le sol, z vers l'arrière, en mètres. */
  const velo = new THREE.Group(), direction = new THREE.Group(), avant = new THREE.Group(), arriere = new THREE.Group(), pedalier = new THREE.Group();
  monde.add(velo);
  const RAYON = .311, EMPATTEMENT = 1.214, AXE = V(0, .30, .19), MANIVELLE = .155, PIVOT = V(0, .75, -.47), AXE_DIR = V(0, 1, .36).normalize();
  const pedales = [];
  const matObjet = coul => new THREE.ShaderMaterial({
    uniforms: { coul: { value: new THREE.Color().setStyle(coul, THREE.LinearSRGBColorSpace) } }, blending: THREE.NoBlending, side: THREE.DoubleSide,
    vertexShader: `varying vec3 n; void main(){ n=mat3(modelMatrix)*normal; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `uniform vec3 coul; varying vec3 n;
      void main(){ vec3 m=normalize(n);
        gl_FragColor=vec4(coul*(.55+.25*m.y+.45*max(0.,dot(m,normalize(vec3(-.45,.8,.35))))),1.); }` });
  const octets = t => Uint8Array.from(atob(t), c => c.charCodeAt(0)), decoder = t => new Float32Array(octets(t).buffer);
  let corps = null;
  function construireCycliste() {
    const boite = (g, l, h, p, x, y, z, coul) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(l, h, p), matObjet(coul));
      m.position.set(x, y, z); g.add(m); return m;
    };
    direction.position.copy(PIVOT);
    avant.position.set(0, RAYON, -EMPATTEMENT / 2).sub(PIVOT);
    arriere.position.set(0, RAYON, EMPATTEMENT / 2);
    pedalier.position.copy(AXE);
    direction.add(avant);
    velo.add(direction, arriere, pedalier);
    for (const m of modeles.velo) {
      const g = new THREE.BufferGeometry(), p = decoder(m.p);
      g.setAttribute('position', new THREE.BufferAttribute(p, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(decoder(m.n), 3));
      const parent = { cadre: velo, guidon: direction, avant, arriere }[m.piece];
      if (m.piece === 'guidon') g.translate(-PIVOT.x, -PIVOT.y, -PIVOT.z);
      if (m.piece === 'avant') g.translate(0, -RAYON, EMPATTEMENT / 2);
      if (m.piece === 'arriere') g.translate(0, -RAYON, -EMPATTEMENT / 2);
      parent.add(new THREE.Mesh(g, matObjet('#' + (m.piece === 'avant' || m.piece === 'arriere' ? '2c2d30' : m.coul))));
    }
    // Ajouts au modèle d'origine : rayons, manivelles et pédales
    for (const r of [avant, arriere]) for (let k = 0; k < 4; k++) boite(r, .012, RAYON * 1.8, .012, 0, 0, 0, '#c9cdd2').rotation.x = k * Math.PI / 4;
    for (const c of [1, -1]) {
      boite(pedalier, .02, MANIVELLE + .03, .03, c * .098, c * MANIVELLE / 2, 0, '#55585e');
      pedales.push(boite(velo, .09, .022, .075, c * .15, 0, 0, '#222428'));
    }
    const c = modeles.cycliste, v = a => V(...a);
    corps = { dos: v(c.dos), cou: v(c.cou), hanche: v(c.hanche), pente: c.pente, membres: c.membres.map(o => Object.fromEntries(Object.entries(o).map(([k, a]) => [k, v(a)]))) };
    corps.parties = c.parties.map(o => {
      const repos = decoder(o.p), normales = decoder(o.n), g = new THREE.BufferGeometry(), m = new THREE.Mesh(g, matObjet(o.c));
      g.setAttribute('position', new THREE.BufferAttribute(repos.slice(), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(normales.slice(), 3));
      m.frustumCulled = false;
      velo.add(m);
      return { repos, normales, os: octets(o.s), g };
    });
  }
  // Chaque point du personnage suit un ou deux os (os : premier, second, poids du second sur 255).
  // Membres : ep épaule, co coude, paume, ha hanche, ge genou, ch cheville, or orteils ; à droite puis à gauche.
  const BASSIN = 0, TORSE = 1, TETE = 2, BRAS = 3, AVANT_BRAS = 5, CUISSE = 7, TIBIA = 9, PIED = 11;   // + 0 à droite, + 1 à gauche
  const mats = Array.from({ length: 13 }, () => new THREE.Matrix4()), q1 = new THREE.Quaternion(), tmp = new THREE.Matrix4();
  const tourner = (m, q, de, vers) => m.makeRotationFromQuaternion(q).setPosition(vers).multiply(tmp.makeTranslation(-de.x, -de.y, -de.z));
  const X = V(1, 0, 0);
  // Articulation à deux segments : place le coude ou le genou du côté de « vers »
  function plier(a, b, l1, l2, vers) {
    const d = b.clone().sub(a), l = Math.min(d.length(), (l1 + l2) * .999);
    d.normalize();
    const x = (l1 * l1 - l2 * l2 + l * l) / (2 * l), h = Math.sqrt(Math.max(0, l1 * l1 - x * x));
    const n = vers.clone().addScaledVector(d, -vers.dot(d)).normalize();
    return [a.clone().addScaledVector(d, x).addScaledVector(n, h), a.clone().addScaledVector(d, l)];
  }
  function membre(i1, i2, r, a, b, vers) {
    const [r0, r1, r2] = r, [m, bout] = plier(a, b, r0.distanceTo(r1), r1.distanceTo(r2), vers);
    tourner(mats[i1], q1.setFromUnitVectors(r1.clone().sub(r0).normalize(), m.clone().sub(a).normalize()), r0, a);
    tourner(mats[i2], q1.setFromUnitVectors(r2.clone().sub(r1).normalize(), bout.clone().sub(m).normalize()), r1, m);
    return bout;
  }
  function poser(braquage) {
    direction.quaternion.setFromAxisAngle(AXE_DIR, braquage);
    avant.rotation.x = arriere.rotation.x = -roue;
    pedalier.rotation.x = -tour;
    const { dos, cou, hanche, pente, membres, parties } = corps, danse = Math.sin(tour) * .012;
    tourner(mats[BASSIN], q1.setFromAxisAngle(X, -pente * .55), hanche, V(danse, 1.025, .265));
    tourner(mats[TORSE], q1.setFromAxisAngle(X, -pente), dos, dos.clone().applyMatrix4(mats[BASSIN]));
    tourner(mats[TETE], q1.setFromAxisAngle(X, -.19), cou, cou.clone().applyMatrix4(mats[TORSE]));
    for (const c of [0, 1]) {
      const cote = c ? -1 : 1, o = membres[c];
      const poignee = V(cote * .225, 1.05, -.61).sub(PIVOT).applyQuaternion(direction.quaternion).add(PIVOT);
      membre(BRAS + c, AVANT_BRAS + c, [o.ep, o.co, o.paume], o.ep.clone().applyMatrix4(mats[TORSE]), poignee, V(cote * .7, -.85, .1));
      const a = tour + c * Math.PI, pedale = V(cote * .15, AXE.y + Math.cos(a) * MANIVELLE, AXE.z - Math.sin(a) * MANIVELLE);
      pedales[c].position.copy(pedale);
      const pied = new THREE.Quaternion().setFromAxisAngle(X, -.16 + .14 * Math.sin(a));
      const cheville = V(0, o.ch.y + .012, Math.max(.09, o.ch.z - o.or.z)).applyQuaternion(pied).add(pedale);
      const bout = membre(CUISSE + c, TIBIA + c, [o.ha, o.ge, o.ch], o.ha.clone().applyMatrix4(mats[BASSIN]), cheville, V(cote * .12, .3, -1));
      tourner(mats[PIED + c], pied, o.ch, bout);
    }
    for (const { repos, normales, os, g } of parties) {
      const P = g.attributes.position.array, N = g.attributes.normal.array;
      for (let k = 0; k < P.length; k += 3) {
        const w = os[k + 2] / 255, x = repos[k], y = repos[k + 1], z = repos[k + 2], a = normales[k], b = normales[k + 1], c = normales[k + 2];
        const A = mats[os[k]].elements, B = mats[os[k + 1]].elements;
        for (let i = 0; i < 3; i++) {
          P[k + i] = (1 - w) * (A[i] * x + A[4 + i] * y + A[8 + i] * z + A[12 + i]) + w * (B[i] * x + B[4 + i] * y + B[8 + i] * z + B[12 + i]);
          N[k + i] = (1 - w) * (A[i] * a + A[4 + i] * b + A[8 + i] * c) + w * (B[i] * a + B[4 + i] * b + B[8 + i] * c);
        }
      }
      g.attributes.position.needsUpdate = g.attributes.normal.needsUpdate = true;
    }
  }

  /* ---------- tracé ---------- */
  function tracer(t) {                           // un point tous les 25 cm, légèrement lissé
    const q = [], p = t.ligne, cumul = [0];
    for (let k = 0; k < p.length; k += 2) q.push([p[k] / 10 - L / 2, p[k + 1] / 10 - H / 2]);
    for (let k = 1; k < q.length; k++) cumul.push(cumul[k - 1] + Math.hypot(q[k][0] - q[k - 1][0], q[k][1] - q[k - 1][1]));
    const l = cumul.at(-1), n = Math.max(2, Math.round(l * 4)), pas = l / n;
    let x = new Float64Array(n + 1), z = new Float64Array(n + 1);
    for (let k = 0, i = 0; k <= n; k++) {
      while (i < q.length - 2 && cumul[i + 1] < k * pas) i++;
      const f = borne((k * pas - cumul[i]) / (cumul[i + 1] - cumul[i] || 1), 0, 1);
      x[k] = q[i][0] + (q[i + 1][0] - q[i][0]) * f; z[k] = q[i][1] + (q[i + 1][1] - q[i][1]) * f;
    }
    const lisser = (v, r) => v.map((_, k) => { const e = Math.min(r, k, n - k); let t = 0, w = 0; for (let i = -e; i <= e; i++) { const g = e + 1 - Math.abs(i); t += v[k + i] * g; w += g; } return t / w; });
    x = lisser(lisser(x, 4), 4); z = lisser(lisser(z, 4), 4);
    if (inverse) { x.reverse(); z.reverse(); }
    const alt = lisser(x.map((v, k) => vraie(v, z[k])), 8);
    return { x, z, alt, n, pas, l };
  }
  // Flèches peintes au sol tous les 14 m sur les sentiers à sens unique, toujours dans le sens permis
  const fleches = new THREE.Mesh(new THREE.BufferGeometry(), matObjet('#ffffff'));
  fleches.frustumCulled = false;
  monde.add(fleches);
  function flecher(unique) {
    const pos = [], nor = [], T = [[0, -.55], [-.42, 0], [.42, 0], [-.13, 0], [-.13, .55], [.13, 0], [.13, 0], [-.13, .55], [.13, .55]];
    if (unique) for (let d = 6; d < chemin.l - 1; d += 14) {
      const p = lieu(d), a = orientation(d - 1, d + 1) + (inverse ? Math.PI : 0), c = Math.cos(a), s = Math.sin(a);
      for (const [x, z] of T) { const X = p.x + c * x - s * z, Z = p.z + s * x + c * z; pos.push(X, sol(X, Z) + .05, Z); nor.push(0, 1, 0); }
    }
    fleches.geometry.dispose();
    const g = fleches.geometry = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  }
  function lieu(d, r = V()) {                    // position au sol à la distance d ; prolongée tout droit aux deux bouts
    const c = chemin, k = borne(Math.floor(d / c.pas), 0, c.n - 1), f = d / c.pas - k;
    r.x = c.x[k] + (c.x[k + 1] - c.x[k]) * f; r.z = c.z[k] + (c.z[k + 1] - c.z[k]) * f; r.y = sol(r.x, r.z);
    return r;
  }
  const altitude = d => { const c = chemin, k = borne(d / c.pas, 0, c.n - .001), i = Math.floor(k); return c.alt[i] + (c.alt[i + 1] - c.alt[i]) * (k - i); };
  const orientation = (a, b) => { const p = lieu(a), q = lieu(b); return Math.atan2(q.x - p.x, p.z - q.z); };   // 0 = nord, positif vers la droite
  const ecart = a => Math.atan2(Math.sin(a), Math.cos(a));

  /* ---------- une image ---------- */
  const F = V(), D = V(), U = V(), base = new THREE.Matrix4(), rouleau = new THREE.Matrix4(), va = V(), vb = V();
  let penche = 0, braque = 0;
  function avancer(t) {
    const dt = dernier === null ? 0 : Math.min(.1, (t - dernier) / 1000);
    dernier = etat.lecture ? t : null;
    if (etat.lecture && dt) {
      const fait = Math.min(vitesse * dt, chemin.l - s);
      s += fait; roue += fait / RAYON;
      if (altitude(s + 3) - altitude(s - 3) > -.36) tour += fait / .72;    // roue libre dans les descentes de plus de 6 %
      if (s >= chemin.l) { s = chemin.l; jouer(false); }
    }
    lieu(s - EMPATTEMENT / 2, va); lieu(s + EMPATTEMENT / 2, vb);
    F.copy(vb).sub(va).normalize(); D.crossVectors(F, V(0, 1, 0)).normalize(); U.crossVectors(D, F);
    const courbe = ecart(orientation(s, s + 3) - orientation(s - 3, s)) / 3;
    const lisse = dt ? 1 - Math.exp(-dt * 5) : 1;
    penche += (borne(Math.atan(vitesse * vitesse * courbe / 9.8), -.42, .42) * +etat.lecture - penche) * lisse;
    braque += (borne(courbe * 1.4, -.5, .5) - braque) * lisse;
    velo.matrixAutoUpdate = false;
    velo.matrix.copy(base.makeBasis(D, U, F.clone().negate())).multiply(rouleau.makeRotationZ(-penche)).setPosition(va.clone().add(vb).multiplyScalar(.5));
    velo.matrixWorldNeedsUpdate = true;
    etat.cycliste.copy(va).add(vb).multiplyScalar(.5);
    ombre.set(etat.cycliste.x, etat.cycliste.z, Math.sin(Math.atan2(F.x, -F.z)), Math.cos(Math.atan2(F.x, -F.z)));
    poser(-braque);

    // caméra derrière le cycliste, avec un peu de retard dans les virages
    const vise = orientation(s - 2, s + 5);
    if (yLisse === null) { cap = vise; yLisse = etat.cycliste.y; }
    cap += ecart(vise - cap) * (1 - Math.exp(-dt * 2.6)); yLisse += (etat.cycliste.y - yLisse) * (dt ? 1 - Math.exp(-dt * 7) : 1);
    const a = (nord ? 0 : cap) + ecartCap, cible = V(etat.cycliste.x, yLisse + 1.15, etat.cycliste.z), c = Math.cos(hauteurVue);
    camera.position.set(cible.x - Math.sin(a) * c * recul, cible.y + Math.sin(hauteurVue) * recul, cible.z + Math.cos(a) * c * recul);
    const bas = sol(camera.position.x, camera.position.z) + .5;
    if (camera.position.y < bas) camera.position.y = bas;
    camera.lookAt(cible.x + Math.sin(a) * 1.5, cible.y + .15, cible.z - Math.cos(a) * 1.5);
    camera.updateMatrixWorld();
    etat.azimut = -a;
    devant.copy(cible).applyMatrix4(camera.matrixWorldInverse);
    majCurseur();
    return etat.lecture;
  }

  /* ---------- profil de lecture ---------- */
  const svg = $('b-svg');
  let echelleX = d => d, distance = x => x;
  function dessiner() {
    const l = svg.clientWidth, h = svg.clientHeight;
    if (!chemin || !l) return;
    const c = chemin, bas = Math.min(...c.alt), haut = Math.max(...c.alt), milieu = (bas + haut) / 2, demi = Math.max(6, (haut - bas) / 2 * 1.12);
    const g = 48, dr = 12, py = v => 8 + (h - 30) * (1 - (v - milieu + demi) / (2 * demi));
    echelleX = d => g + d / c.l * (l - g - dr); distance = x => borne((x - g) / (l - g - dr) * c.l, 0, c.l);
    const pts = [], N = Math.min(600, c.n);
    for (let k = 0; k <= N; k++) pts.push(`${echelleX(k / N * c.l).toFixed(1)},${py(altitude(k / N * c.l)).toFixed(1)}`);
    const unite = demi > 40 ? 20 : demi > 15 ? 10 : 5;
    let regles = '';
    for (let v = Math.ceil((milieu - demi) / unite) * unite; v <= milieu + demi; v += unite) regles += `<line class="regle" x1="${g}" x2="${l - dr}" y1="${py(v)}" y2="${py(v)}"/><text x="${g - 6}" y="${py(v) + 4}" text-anchor="end">${v} m</text>`;
    const aire = `M${pts.join('L')}L${l - dr},${h - 22}L${g},${h - 22}Z`;
    svg.innerHTML = `<defs><clipPath id="b-fait"><rect id="b-rect" x="0" y="0" height="${h}" width="0"/></clipPath></defs>${regles}<path class="aire" d="${aire}"/><path class="aire fait" clip-path="url(#b-fait)" d="${aire}"/><path class="trait" d="M${pts.join('L')}"/>`
      + `<text x="${g}" y="${h - 5}">0</text><text x="${l - dr}" y="${h - 5}" text-anchor="end">${metres(c.l)}</text><line id="b-ligne" y1="4" y2="${h - 22}"/><circle id="b-point" r="8"/>`;
    svg.py = py;
    majCurseur();
  }
  function majCurseur() {
    const p = $('b-point');
    if (!p) return;
    const x = echelleX(s), z = altitude(s);
    p.setAttribute('cx', x); p.setAttribute('cy', svg.py(z));
    $('b-ligne').setAttribute('x1', x); $('b-ligne').setAttribute('x2', x);
    $('b-rect').setAttribute('width', x);
    const a = Math.max(0, s - 5), b = Math.min(chemin.l, s + 5), pente = Math.round((altitude(b) - altitude(a)) / (b - a) * 100);
    const texte = `${metres(s)}, altitude ${Math.round(z)} m, pente ${pente > 0 ? '+' : ''}${pente} %${inverse && parcours[choix].sens_unique ? ', à contresens' : ''}`;
    if ($('b-lecture').textContent !== texte) {
      $('b-lecture').textContent = texte;
      svg.setAttribute('aria-valuenow', Math.round(s)); svg.setAttribute('aria-valuetext', texte);
    }
  }
  function placer(d) { s = borne(d, 0, chemin.l); yLisse = null; demander(); }
  function jouer(oui) {
    if (oui && s >= chemin.l) placer(0);
    etat.lecture = oui; dernier = null;
    $('b-jouer').textContent = oui ? 'Pause' : 'Lecture';
    $('b-jouer').dataset.icone = oui ? 'pause' : 'lecture';
    demander();
  }
  let tire = false;
  const pointer = e => placer(distance(e.clientX - svg.getBoundingClientRect().left));
  svg.addEventListener('pointerdown', e => { tire = true; svg.setPointerCapture(e.pointerId); pointer(e); });
  svg.addEventListener('pointermove', e => { if (tire) pointer(e); });
  for (const n of ['pointerup', 'pointercancel']) svg.addEventListener(n, () => { tire = false; });
  svg.addEventListener('keydown', e => {
    const d = { ArrowRight: 10, ArrowUp: 10, ArrowLeft: -10, ArrowDown: -10, PageUp: 100, PageDown: -100, Home: -1e9, End: 1e9 }[e.key];
    if (d) { e.preventDefault(); placer(s + d); }
  });
  $('b-jouer').onclick = () => jouer(!etat.lecture);
  $('b-inverser').onclick = () => {
    const d = chemin.l - s;
    inverse = !inverse;
    $('b-inverser').setAttribute('aria-pressed', inverse);
    chemin = tracer(parcours[choix]);
    flecher(parcours[choix].sens_unique); dessiner(); placer(d);
  };
  const majVitesse = () => { vitesse = $('b-vitesse').value / 3.6; $('b-kmh').textContent = $('b-vitesse').value + ' km/h'; };
  $('b-vitesse').oninput = majVitesse; majVitesse();
  // Vues : derrière le vélo, la caméra tourne avec lui ; pour les autres, le nord reste en haut et le vélo au centre.
  function voir(vue) {
    nord = vue !== 'derriere'; ecartCap = 0;
    if (vue === 'derriere') { hauteurVue = .32; recul = 5.4; }
    if (vue === 'ensemble') { hauteurVue = .64; recul = cadrer(parcours); }
    if (vue === 'dessus') { hauteurVue = 1.5; recul = cadrer([parcours[choix]]); }
    demander();
  }
  function cadrer(liste) {                       // recul pour voir des parcours en entier autour du vélo
    let r = 0;
    for (const { ligne: p } of liste) for (let k = 0; k < p.length; k += 2) r = Math.max(r, Math.hypot(p[k] / 10 - L / 2 - etat.cycliste.x, p[k + 1] / 10 - H / 2 - etat.cycliste.z));
    return Math.max(25, 1.15 * r / Math.tan(camera.fov * Math.PI / 360) / Math.min(1, camera.aspect));
  }
  $('b-derriere').onclick = () => voir('derriere');
  addEventListener('keydown', e => {
    if (!etat.active) return;
    if (e.key === ' ' && !/BUTTON|SELECT|INPUT|SUMMARY/.test(e.target.tagName)) { e.preventDefault(); jouer(!etat.lecture); }
    if (e.key === 'Escape') sortir();
  });
  new ResizeObserver(dessiner).observe(svg);

  /* ---------- regarder autour : glisser, molette ou pincement ---------- */
  const doigts = new Map();
  dom.addEventListener('pointerdown', e => { if (etat.active) { doigts.set(e.pointerId, [e.clientX, e.clientY]); dom.setPointerCapture(e.pointerId); } });
  dom.addEventListener('pointermove', e => {
    const p = doigts.get(e.pointerId);
    if (!etat.active || !p) return;
    const autre = [...doigts].find(([k]) => k !== e.pointerId)?.[1];
    if (autre) recul = borne(recul * Math.hypot(p[0] - autre[0], p[1] - autre[1]) / Math.max(1, Math.hypot(e.clientX - autre[0], e.clientY - autre[1])), 2.5, 1e7);
    else { ecartCap += (e.clientX - p[0]) * .006; hauteurVue = borne(hauteurVue + (e.clientY - p[1]) * .005, -.1, 1.5); }
    doigts.set(e.pointerId, [e.clientX, e.clientY]);
    demander();
  });
  for (const n of ['pointerup', 'pointercancel']) dom.addEventListener(n, e => doigts.delete(e.pointerId));
  dom.addEventListener('wheel', e => { if (etat.active) { e.preventDefault(); recul = borne(recul * Math.exp(e.deltaY * .001), 2.5, 1e7); demander(); } }, { passive: false });

  /* ---------- entrer et sortir ---------- */
  function entrer(k, depart) {                   // depart : distance dans le sens du tracé, sinon le début ou la dernière position
    const nouveau = k !== choix;
    choix = k;
    if (nouveau) { inverse = false; $('b-inverser').setAttribute('aria-pressed', false); s = 0; }
    chemin = tracer(parcours[k]);
    if (depart !== undefined) s = inverse ? chemin.l - depart : depart;
    s = borne(s, 0, chemin.l); yLisse = null; ecartCap = 0; nord = false;
    etat.active = monde.visible = true;
    svg.setAttribute('aria-valuemax', Math.round(chemin.l));
    flecher(parcours[k].sens_unique); lieu(s, etat.cycliste);
    surChangement(true);
    dessiner(); jouer(depart === undefined || s < chemin.l);
  }
  function sortir() {
    if (!etat.active) return;
    jouer(false);
    etat.active = monde.visible = false; doigts.clear();
    surChangement(false);
  }
  // Le relief amplifié a changé : le vélo suit tout seul, les flèches sont à reposer.
  function reposer() { if (etat.active) { yLisse = null; flecher(parcours[choix].sens_unique); demander(); } }
  $('b-quitter').onclick = sortir;
  construireCycliste();
  return Object.assign(etat, { avancer, entrer, sortir, reposer, voir });
}
