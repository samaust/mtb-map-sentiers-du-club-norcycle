import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

const $ = id => document.getElementById(id);
const VIDE = 65535;
const COULEURS = { 1: '#2fa84f', 2: '#2f78e0', 3: '#15171a' };
const NIVEAUX = { 1: 'Facile', 2: 'Intermédiaire', 3: 'Difficile' };
const GENRES = { vtt: 'Vélo de montagne', oui: 'Fatbike, suit un sentier d\'été', 'en partie': 'Fatbike, suit en partie des sentiers d\'été', non: 'Fatbike, hiver seulement' };
// classes : codes LAS, couleur. Le sol, l'eau, les sentiers, les routes et les pistes de ski forment la surface ; le reste est en points.
const VOIES = [64, 11, 65], VEGETATION = [5, 4, 3], SOL = ['#b98d5c', '#8d6540'], EAU = ['#3d92dc', '#123f78'];   // au repos, en balade
const CLASSES = [[64, 'Sentier de vélo', '#ffe14a'], [11, 'Route ou chemin', '#f1efe9'], [65, 'Piste de ski de fond', '#f07cc8'], [6, 'Bâtiment', '#ff4a3d'],
  [5, 'Végétation, plus de 5 m', '#1f8a4c'], [4, 'Végétation, 2 à 5 m', '#58b84e'], [3, 'Végétation, 0,3 à 2 m', '#a9d67a'],
  [1, 'Non classé', '#8f929c']].map(([code, nom, couleur]) => ({ code, nom, couleur }));
// couleurs plus naturelles pendant la balade à vélo
const NATUREL = { 64: '#cda468', 11: '#8b8f96', 6: '#c8372d', 5: '#2f7038', 4: '#5a9c40', 3: '#a3c35c' };
const etroit = matchMedia('(max-width:820px)');
const calme = matchMedia('(prefers-reduced-motion:reduce)');
const metres = v => v >= 1000 ? (v / 1000).toLocaleString('fr-CA', { maximumFractionDigits: 1 }) + ' km' : Math.round(v) + ' m';
const compte = n => n >= 1e6 ? (n / 1e6).toLocaleString('fr-CA', { maximumFractionDigits: 1 }) + ' M' : n.toLocaleString('fr-CA');
const dire = t => { $('etat').textContent = t; };

// empreintes inscrites par outils/versions.py : un fichier modifié change d'adresse et n'est jamais pris dans le cache
const VERSIONS = JSON.parse($('versions').textContent);
const adresse = nom => `donnees/${nom}?v=${VERSIONS[nom.split('/')[0]]}`;

async function lire(nom, suivi) {
  const r = await fetch(adresse(nom));
  if (!r.ok) throw new Error(`${nom} : ${r.status}`);
  if (!suivi) return r;
  const lecteur = r.body.getReader(), bouts = [];
  let n = 0;
  for (let e; !(e = await lecteur.read()).done;) { bouts.push(e.value); suivi(n += e.value.length); }
  return new Blob(bouts).arrayBuffer();
}

async function demarrer() {
  let meta, hauteurs, sentiers, barrieres, parcours, foret, ombrage, nature, intensite;
  try {
    meta = await (await lire('meta.json')).json();
    const total = (meta.largeur / meta.pas + 1) * (meta.hauteur / meta.pas + 1) * 2;
    [hauteurs, sentiers, barrieres, parcours, foret, ombrage, nature, intensite] = await Promise.all([
      lire('terrain.bin', n => dire(`Chargement du relief… ${Math.round(100 * n / total)} %`)).then(b => new Uint16Array(b)),
      lire('sentiers.json').then(r => r.json()),
      lire('barrieres.json').then(r => r.json()),
      lire('parcours.json').then(r => r.json()),
      lire('arbres/arbres.json').then(r => r.json()),
      ...['ombrage.png', 'nature.png', 'intensite.png'].map(n => new THREE.TextureLoader().loadAsync(adresse(n)))]);
  } catch (e) {
    console.error(e);
    return dire("Les données Lidar n'ont pas pu être chargées. Le README explique comment les préparer.");
  }

  const L = meta.largeur, H = meta.hauteur, pas = meta.pas, colonnes = L / pas + 1, rangees = H / pas + 1;
  const amplitude = [meta.alt[0] - meta.alt_min, meta.alt[1] - meta.alt_min];

  let rendu;
  try { rendu = new THREE.WebGLRenderer({ antialias: true, stencil: true }); }
  catch { return dire("Ce navigateur n'arrive pas à afficher la 3D (WebGL 2 requis)."); }
  $('scene').prepend(rendu.domElement);
  const scene = new THREE.Scene(), monde = new THREE.Group();
  scene.add(monde);
  // Repère : x vers l'est, z vers le sud, y = altitude au-dessus de alt_min. Origine au centre du secteur.
  const camera = new THREE.PerspectiveCamera(45, 1, 2, 15000);
  const controles = new MapControls(camera, rendu.domElement);
  Object.assign(controles, { maxPolarAngle: 1.48, minDistance: 25, maxDistance: 7000, enableDamping: !calme.matches, dampingFactor: .12, zoomToCursor: true });

  /* ---------- sol ---------- */
  const haut = (i, j) => hauteurs[Math.min(rangees - 1, Math.max(0, j)) * colonnes + Math.min(colonnes - 1, Math.max(0, i))];
  // hauteur du sol (m au-dessus de alt_min) en x, z du repère ; NaN hors mesure
  function sol(x, z) {
    const u = (x + L / 2) / pas, v = (z + H / 2) / pas, i = Math.floor(u), j = Math.floor(v);
    if (i < 0 || j < 0 || i >= colonnes - 1 || j >= rangees - 1) return NaN;
    const a = haut(i, j), b = haut(i + 1, j), c = haut(i, j + 1), d = haut(i + 1, j + 1);
    if (Math.max(a, b, c, d) === VIDE) return NaN;
    const p = u - i, q = v - j;
    // mêmes triangles que le maillage affiché : les roues touchent le sol
    return (p + q < 1 ? a + (b - a) * p + (c - a) * q : d + (c - d) * (1 - p) + (b - d) * (1 - q)) / 100;
  }

  // Images réduites pour la vue de loin. Les distances au bord (eau, sentiers, routes, ski) y gardent leur maximum, pas leur
  // moyenne : une voie étroite fait toujours au moins un pixel et sa couleur reste visible à toute distance.
  function reduire(t, maxi) {
    const { width: l, height: h } = t.image, c = Object.assign(document.createElement('canvas'), { width: l, height: h }), x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(t.image, 0, 0);
    let a = { data: new Uint8Array(x.getImageData(0, 0, l, h).data.buffer), width: l, height: h };
    c.width = c.height = 0;
    const tous = [a];
    while (a.width > 1 || a.height > 1) {
      const L = Math.max(1, a.width >> 1), H = Math.max(1, a.height >> 1), d = new Uint8Array(L * H * 4), rx = a.width / L, ry = a.height / H, e = a.data;
      for (let j = 0, o = 0; j < H; j++) {
        const j0 = Math.floor(j * ry), j1 = Math.min(a.height, Math.ceil((j + 1) * ry));
        for (let i = 0; i < L; i++, o += 4) {
          const i0 = Math.floor(i * rx), i1 = Math.min(a.width, Math.ceil((i + 1) * rx)), n = (i1 - i0) * (j1 - j0);
          let s0 = 0, s1 = 0, s2 = 0, m0 = 0, m1 = 0, m2 = 0;
          for (let v = j0; v < j1; v++) for (let u = i0; u < i1; u++) {
            const p = (v * a.width + u) * 4, A = e[p], B = e[p + 1], C = e[p + 2];
            s0 += A; s1 += B; s2 += C; if (A > m0) m0 = A; if (B > m1) m1 = B; if (C > m2) m2 = C;
          }
          d[o] = maxi[0] ? m0 : s0 / n; d[o + 1] = maxi[1] ? m1 : s1 / n; d[o + 2] = maxi[2] ? m2 : s2 / n; d[o + 3] = 255;
        }
      }
      tous.push(a = { data: d, width: L, height: H });
    }
    const r = new THREE.DataTexture(tous[0].data, l, h);
    Object.assign(r, { mipmaps: tous, generateMipmaps: false, flipY: true, magFilter: THREE.LinearFilter, minFilter: THREE.LinearMipmapLinearFilter, needsUpdate: true });
    r.onUpdate = () => { r.mipmaps = []; r.image = { data: null, width: l, height: h }; r.onUpdate = null; };   // copie libérée une fois dans la carte graphique
    t.dispose();
    return r;
  }
  ombrage = reduire(ombrage, [0, 1, 0]); nature = reduire(nature, [1, 1, 1]);
  for (const t of [ombrage, nature, intensite]) { t.colorSpace = THREE.NoColorSpace; t.anisotropy = Math.min(4, rendu.capabilities.getMaxAnisotropy()); }
  // couleur par code LAS, pour la surface et les points ; w = 0 : classe cachée
  const teintes = Array.from({ length: 66 }, () => new THREE.Vector4(.56, .57, .61, 1));
  const rampe = `
    vec3 rampe(float t){
      t=clamp(t,0.,1.);
      vec3 a=vec3(.16,.35,.42),b=vec3(.36,.60,.52),c=vec3(.87,.82,.56),d=vec3(.80,.47,.29),e=vec3(.97,.95,.92);
      return t<.25?mix(a,b,t*4.):t<.5?mix(b,c,t*4.-1.):t<.75?mix(c,d,t*4.-2.):mix(d,e,t*4.-3.);
    }`;
  // la photo est un peu voilée et terne : couleurs ravivées, les mêmes au sol et sur les arbres
  const raviver = `
    vec3 raviver(vec3 c){ return clamp(mix(vec3(dot(c,vec3(.3,.59,.11))),c,1.45)*1.12-.05,0.,1.); }`;
  const uSol = { ombre: { value: ombrage }, nature: { value: nature }, intensite: { value: intensite }, classes: { value: teintes }, mode: { value: 0 }, courbes: { value: 0 }, ratio: { value: 1 }, echelle: { value: 1 }, taille: { value: new THREE.Vector2(L, H) },
    alt: { value: new THREE.Vector2(...amplitude) }, base: { value: meta.alt_min }, balade: { value: 0 }, velo: { value: new THREE.Vector4(0, 0, 0, 1) }, photo: { value: null } };
  // un matériau par bloc : seuls changent les carrés de photo détaillée posés dessus (deux sur deux, de l'ouest à l'est puis du nord au sud)
  const matSol = (x, z) => new THREE.ShaderMaterial({
    uniforms: { ...uSol, coin: { value: new THREE.Vector2(x, z) }, fins: { value: new THREE.Vector4(0, 0, 0, 0) }, ...Object.fromEntries([0, 1, 2, 3].map(k => ['fin' + k, { value: null }])) }, side: THREE.DoubleSide,
    vertexShader: `attribute float pente; varying vec3 p; varying float s;
      varying float loin;
      void main(){ p=position; s=pente; vec4 m=modelViewMatrix*vec4(position,1.); loin=-m.z; gl_Position=projectionMatrix*m; }`,
    fragmentShader: `uniform sampler2D ombre,nature,intensite,photo,fin0,fin1,fin2,fin3; uniform vec4 fins; uniform vec2 coin; uniform vec4 classes[66]; varying float loin; uniform int mode; uniform float courbes,ratio,echelle,base,balade; uniform vec4 velo; uniform vec2 taille,alt; varying vec3 p; varying float s; ${rampe} ${raviver}
      float h(vec2 q){ q=fract(q*vec2(.1031,.1030)); float k=dot(q,q.yx+33.33); q+=k; return fract((q.x+q.y)*q.x*7.13); }
      float bruit(vec2 q){ vec2 i=floor(q),f=fract(q); f=f*f*(3.-2.*f); return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y); }
      // d : distance au bord d'une zone, plus de .502 dedans ; bord net à toutes les échelles
      float dans(float d){ float w=clamp(fwidth(d)*.7,.004,.06); return smoothstep(.502-w,.502+w,d); }
      // photo : le carré détaillé s'il est là, sinon l'image d'ensemble ; r = place dans le carré, première ligne au nord
      void poser(inout vec3 c,sampler2D fin,vec2 r,float la){ vec3 f=texture2D(fin,r).rgb; if(la>.5&&r.x>=0.&&r.y>=0.&&r.x<=1.&&r.y<=1.) c=f; }
      void main(){
        vec2 uv=vec2(p.x/taille.x+.5,.5-p.z/taille.y);
        vec3 o=texture2D(ombre,uv).rgb;
        o.g=dans(o.g);
        vec3 c=mix(vec3(.60,.62,.58),vec3(.95,.94,.90),clamp((p.y-alt.x)/(alt.y-alt.x)*1.4+.45,0.,1.));
        if(mode==1) c=rampe((p.y-alt.x)/(alt.y-alt.x));
        if(mode==2) c=rampe(s/100.);
        if(mode==3) c=mix(vec3(.93),vec3(.93,.45,.24),o.b);
        c*=.30+.85*o.r;
        if(mode==0||mode==1) c=mix(c,vec3(.27,.50,.58)*(.55+.55*o.r),o.g);
        // voies toujours calculées : fwidth n'est pas défini dans une branche
        vec2 q=p.xz+taille*.5;
        vec3 n=texture2D(nature,uv).rgb;
        if(loin<400.) n+=(bruit(q*2.3)-.5)*.045*(1.-smoothstep(250.,400.,loin));   // bords un peu irréguliers, de près seulement
        vec3 voies=vec3(dans(n.r)*classes[64].a,dans(n.g)*classes[11].a,dans(n.b)*classes[65].a);
        if(mode==4){
          float grain=0.;
          if(loin<60.) grain=(bruit(q*9.)-.5)*.30*(1.-smoothstep(15.,60.,loin));
          if(loin<300.) grain+=(bruit(q*1.7)-.5)*.22*(1.-smoothstep(80.,300.,loin));
          c=mix(vec3(.725,.553,.361),vec3(.553,.396,.251),balade)*(.80+.35*texture2D(intensite,uv).r);
          c=mix(c,classes[65].rgb,voies.b); c=mix(c,classes[11].rgb,voies.g);
          c=mix(c,mix(vec3(.239,.573,.863),vec3(.071,.247,.471),balade),o.g*(1.-voies.r)); c=mix(c,classes[64].rgb,voies.r);
          c*=(1.+grain*(1.-o.g*.8))*(.45+.70*o.r);
        }
        if(mode==5){
          c=texture2D(photo,q/taille).rgb;
          vec2 r=(q-coin)/250.;
          poser(c,fin0,r,fins.x); poser(c,fin1,r-vec2(1,0),fins.y); poser(c,fin2,r-vec2(0,1),fins.z); poser(c,fin3,r-vec2(1,1),fins.w);
          c=raviver(c);
          c=mix(c,classes[64].rgb*(.45+.70*o.r),voies.r*balade);   // la cime des arbres cache le sentier : on le peint pour rouler dessus
        }
        if(courbes>.5){
          // largeurs en pixels de la page, pour que le trait reste aussi large sur un écran très dense
          float a=(p.y+base)/5., g=max(length(vec2(dFdx(a),dFdy(a)))*ratio,1e-5), d=abs(fract(a-.5)-.5)/g;
          bool maitre=mod(floor(a+.5),5.)<.5;
          float demi=maitre?1.7:1., flou=.5/ratio;
          // de loin, seuls restent les traits des 25 m ; dans une falaise, ceux qui se touchent s'effacent
          float entre=(maitre?5.:1.)/g, vu=smoothstep(2.,4.,entre)*(1.-o.g);
          if(!maitre) vu*=smoothstep(1.5,3.,5.*echelle/(ratio*loin));
          c=mix(c,vec3(1.,.97,.88),(1.-smoothstep(demi+1.-flou,demi+1.+flou,d))*.6*vu*smoothstep(4.,8.,entre));   // liseré pâle : le trait ressort aussi sur un sol foncé
          c=mix(c,vec3(.17,.09,.04),(1.-smoothstep(demi-flou,demi+flou,d))*.92*vu);
        }
        vec2 r=p.xz-velo.xy; r=vec2(r.x*velo.w-r.y*velo.z,r.x*velo.z+r.y*velo.w)/vec2(.26,.80);   // ombre du vélo
        c*=1.-.55*balade*exp(-dot(r,r)*1.4);
        gl_FragColor=vec4(c,1.);
      }` });
  const parBloc = meta.bloc / pas;
  const maille = (l, h, plein) => {
    const t = [];
    for (let j = 0; j < h; j++) for (let i = 0; i < l; i++) {
      const a = j * (l + 1) + i, b = a + 1, c = a + l + 1, d = c + 1;
      if (plein(a, c, b)) t.push(a, c, b);
      if (plein(b, c, d)) t.push(b, c, d);
    }
    return new THREE.BufferAttribute(new Uint16Array(t), 1);
  };
  // Relief vu de loin : des carrés de 8 m en éventail autour de leur centre, soit huit fois moins de triangles.
  // Un côté qui touche un bord ou un carré resté entier garde tous ses sommets : aucune fente.
  const GROS = 4;
  const mailleLegere = (l, h, ok) => {
    const t = [], w = l + 1, nl = l / GROS | 0, nh = h / GROS | 0, large = new Uint8Array(nl * nh);
    for (let j = 0; j < nh; j++) for (let i = 0; i < nl; i++) {
      let bon = 1;
      for (let b = 0; b <= GROS; b++) for (let a = 0; a <= GROS; a++) if (!ok((j * GROS + b) * w + i * GROS + a)) bon = 0;
      large[j * nl + i] = bon;
    }
    const gros = (i, j) => i >= 0 && j >= 0 && i < nl && j < nh && large[j * nl + i];
    for (let j = 0; j < h; j++) for (let i = 0; i < l; i++) {
      if (gros(i / GROS | 0, j / GROS | 0)) continue;
      const a = j * w + i, b = a + 1, c = a + w, d = c + 1;
      if (ok(a) && ok(c) && ok(b)) t.push(a, c, b);
      if (ok(b) && ok(c) && ok(d)) t.push(b, c, d);
    }
    for (let j = 0; j < nh; j++) for (let i = 0; i < nl; i++) if (gros(i, j)) {
      const o = j * GROS * w + i * GROS, m = o + (GROS / 2) * (w + 1);
      for (const [debut, pas, voisin] of [[o, w, gros(i - 1, j)], [o + GROS * w, 1, gros(i, j + 1)], [o + GROS * w + GROS, -w, gros(i + 1, j)], [o + GROS, -1, gros(i, j - 1)]])
        for (let k = 0, q = voisin ? GROS : 1; k < GROS; k += q) t.push(m, debut + k * pas, debut + (k + q) * pas);
    }
    return new THREE.BufferAttribute(new Uint16Array(t), 1);
  };
  const commun = new Map(), blocs = [];
  for (let j0 = 0; j0 < rangees - 1; j0 += parBloc) for (let i0 = 0; i0 < colonnes - 1; i0 += parBloc) {
    const l = Math.min(parBloc, colonnes - 1 - i0), h = Math.min(parBloc, rangees - 1 - j0);
    const pos = new Float32Array((l + 1) * (h + 1) * 3), pente = new Uint8Array((l + 1) * (h + 1));
    let troue = false, leger;
    for (let j = 0, k = 0; j <= h; j++) for (let i = 0; i <= l; i++, k++) {
      const I = i0 + i, J = j0 + j, v = haut(I, J);
      const e = haut(I + 1, J), o = haut(I - 1, J), s = haut(I, J + 1), n = haut(I, J - 1);
      const vide = v === VIDE;
      troue ||= vide;
      pos[k * 3] = I * pas - L / 2; pos[k * 3 + 1] = vide ? NaN : v / 100; pos[k * 3 + 2] = J * pas - H / 2;
      pente[k] = Math.max(e, o, s, n) === VIDE ? 0 : Math.min(255, Math.hypot(e - o, s - n) / (2 * pas)); // en %
    }
    const g = new THREE.BufferGeometry();
    if (troue) {
      const ok = k => !Number.isNaN(pos[k * 3 + 1]);
      g.setIndex(maille(l, h, (a, b, c) => ok(a) && ok(b) && ok(c)));
      leger = mailleLegere(l, h, ok);
      for (let k = 1; k < pos.length; k += 3) if (Number.isNaN(pos[k])) pos[k] = 0;
    } else {
      const cle = l + 'x' + h;
      if (!commun.has(cle)) commun.set(cle, [maille(l, h, () => true), mailleLegere(l, h, () => true)]);
      g.setIndex(commun.get(cle)[0]); leger = commun.get(cle)[1];
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('pente', new THREE.BufferAttribute(pente, 1));
    const b = new THREE.Mesh(g, matSol(i0 * pas, j0 * pas));
    g.computeBoundingBox();
    blocs.push({ g, boite: g.boundingBox, entier: g.index, leger, mat: b.material, x: i0 * pas, z: j0 * pas });
    monde.add(b);
  }

  /* ---------- photo aérienne ----------
     Une image d'ensemble à 1 m par pixel, puis des carrés de 250 m à 20 cm par pixel là où la vue s'approche.
     Rien n'est téléchargé avant que la couleur « Photo aérienne » soit choisie. */
  const COTE = 250, FINS = navigator.maxTouchPoints > 0 ? 8 : 24;      // carrés gardés : environ 8 Mo chacun dans la carte graphique
  const carres = blocs.flatMap(b => [0, 1, 2, 3].map(k => {
    const x = b.x + (k & 1) * COTE, z = b.z + (k >> 1) * COTE;
    return { b, k, nom: `photo/${x / COTE}-${z / COTE}.webp`, vu: 0, texture: null, enRoute: false, echec: false,
      boite: new THREE.Box3(new THREE.Vector3(x - L / 2, 0, z - H / 2), new THREE.Vector3(x + COTE - L / 2, amplitude[1], z + COTE - H / 2)) };
  }));
  let photosEnRoute = 0, photo = null;
  async function lirePhoto(nom) {
    const t = new THREE.Texture(await createImageBitmap(await (await lire(nom)).blob()));
    Object.assign(t, { flipY: false, colorSpace: THREE.NoColorSpace, minFilter: THREE.LinearMipmapLinearFilter, generateMipmaps: true, anisotropy: Math.min(8, rendu.capabilities.getMaxAnisotropy()), needsUpdate: true });
    t.onUpdate = () => { t.image.close?.(); t.onUpdate = null; };        // copie libérée une fois dans la carte graphique
    return t;
  }
  function poserCarre(c, t) {
    if (!t) c.texture?.dispose();
    c.texture = t; c.b.mat.uniforms['fin' + c.k].value = t; c.b.mat.uniforms.fins.value.setComponent(c.k, +!!t);
  }
  function choisirPhotos(tour) {
    if (uSol.mode.value !== 5) return;
    const vues = [], b = new THREE.Box3();
    for (const c of carres) {
      b.copy(c.boite); b.max.y *= monde.scale.y;
      if (!tronc.intersectsBox(b)) continue;
      c.pixel = uPoints.echelle.value / Math.max(1, b.distanceToPoint(camera.position));     // pixels à l'écran par mètre
      if (c.pixel > 1.3) vues.push(c);
    }
    vues.sort((a, b) => b.pixel - a.pixel).length = Math.min(vues.length, FINS);
    for (const c of vues) c.vu = tour;
    for (const c of vues) {
      if (photosEnRoute >= 4) break;
      if (c.texture || c.enRoute || c.echec) continue;
      const pleins = carres.filter(c => c.texture || c.enRoute);
      if (pleins.length >= FINS) {
        const vieux = pleins.filter(c => c.texture && c.vu !== tour).sort((a, b) => a.vu - b.vu)[0];
        if (!vieux) break;
        poserCarre(vieux, null);
      }
      c.enRoute = true; photosEnRoute++;
      lirePhoto(c.nom).then(t => poserCarre(c, t), e => { console.error(e); c.echec = true; }).finally(() => { c.enRoute = false; photosEnRoute--; changer(); });
    }
  }

  /* ---------- sentiers ----------
     Dessinés après le sol et avant les points : ils marquent le stencil, et les points
     ne se dessinent pas par-dessus. Un sentier reste donc visible sous les arbres,
     mais une colline le cache. */
  const reperes = [], traits = { vtt: new THREE.Group(), fatbike: new THREE.Group(), route: new THREE.Group(), secondaire: new THREE.Group(), autre: new THREE.Group() };
  monde.add(...Object.values(traits));
  const marque = { stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp };
  // Flèches des sentiers à sens unique : taille fixe à l'écran, une tous les 8 m au plus près, moins quand on s'éloigne.
  const ECART = 8, uFleches = { echelle: { value: 1 }, ecran: { value: new THREE.Vector2(1, 1) }, ratio: { value: 1 } };
  const matFleches = new THREE.ShaderMaterial({
    uniforms: uFleches, depthWrite: false, side: THREE.DoubleSide, ...marque,
    vertexShader: `attribute vec3 lieu,sens; attribute vec2 rang; uniform float echelle,ratio; uniform vec2 ecran; varying vec2 q;
      void main(){
        vec4 m=modelViewMatrix*vec4(lieu,1.), a=projectionMatrix*m, b=projectionMatrix*modelViewMatrix*vec4(lieu+sens,1.);
        float pas=min(rang.y,exp2(max(0.,ceil(log2(55.*ratio*-m.z/(${ECART}.*echelle))))));
        q=position.xy; gl_Position=vec4(2.,2.,2.,1.);
        if(m.z>-2.||b.w<=0.||mod(rang.x,pas)>.5) return;
        vec2 d=(b.xy/b.w-a.xy/a.w)*ecran; d=length(d)>1e-6?normalize(d):vec2(0.,1.);
        a.xy+=(d*position.y+vec2(d.y,-d.x)*position.x)*11.*ratio*2./ecran*a.w;
        gl_Position=a;
      }`,
    // pointe blanche cernée de noir, lisible sur toutes les couleurs de sentier
    fragmentShader: `varying vec2 q; void main(){
        float t=max(abs(q.x)*1.25+q.y*.625-.625,-q.y-.75+.45*(1.-min(1.,abs(q.x)*1.2)));
        if(t>0.) discard; gl_FragColor=vec4(t>-.2?vec3(.07):vec3(1.),1.); }` });
  const fleches = [];
  function flecher(s) {
    const lieux = [], sens = [], rangs = [];
    for (const l of s.lignes) {
      const d = [0];
      for (let i = 1; i < l.length; i++) d.push(d[i - 1] + Math.hypot(l[i][0] - l[i - 1][0], l[i][1] - l[i - 1][1]));
      const au = q => { let i = 1; while (i < l.length - 1 && d[i] < q) i++; const t = (q - d[i - 1]) / (d[i] - d[i - 1] || 1); return versMonde(l[i].map((v, k) => l[i - 1][k] + t * (v - l[i - 1][k])), 1.6); };
      const n = Math.ceil(d.at(-1) / ECART) - 1;
      for (let i = 1; i <= n; i++) {
        const a = au(i * ECART - 2), b = au(i * ECART + 2);
        lieux.push(...au(i * ECART)); sens.push(...b.map((v, k) => (v - a[k]) / 4)); rangs.push(i, 2 ** Math.floor(Math.log2(n)));
      }
    }
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.setAttribute('lieu', new THREE.InstancedBufferAttribute(new Float32Array(lieux), 3));
    g.setAttribute('sens', new THREE.InstancedBufferAttribute(new Float32Array(sens), 3));
    g.setAttribute('rang', new THREE.InstancedBufferAttribute(new Float32Array(rangs), 2));
    g.instanceCount = rangs.length / 2;
    const f = new THREE.Mesh(g, matFleches);
    f.frustumCulled = false; f.renderOrder = 5.5;
    fleches.push(f); traits[s.usage].add(f);
  }
  const versMonde = ([x, y, z], monte = 1.2) => [x - L / 2, z - meta.alt_min + monte, y - H / 2];
  for (const s of sentiers) {
    const pos = s.lignes.flatMap(l => l.slice(1).flatMap((p, i) => [...versMonde(l[i]), ...versMonde(p)]));
    const g = new LineSegmentsGeometry().setPositions(pos);
    const trait = (couleur, largeur, ordre) => {
      const t = new LineSegments2(g, new LineMaterial({ color: couleur, linewidth: largeur, depthWrite: false, ...marque }));
      t.renderOrder = ordre;
      return t;
    };
    if (s.genre !== 'sentier') {
      // mêmes couleurs que la carte des droits fonciers ; les bordures passent sous tous les tracés, pour des croisements nets
      const [couleur, largeur, ordre] = { route: ['#ffdf80', 4.5, 1.6], secondaire: ['#fffbe6', 2.5, 1.4], autre: ['#a08a6c', 1.5, 1] }[s.genre];
      if (s.genre !== 'autre') traits[s.genre].add(trait('#3a3a34', largeur + 2, 1.2));
      traits[s.genre].add(trait(couleur, largeur, ordre));
      continue;
    }
    // le fatbike a une bordure bleu glace plus large, dessinée sous les sentiers d'été
    const hiver = s.usage === 'fatbike';
    s.style = hiver ? ['#7fdcff', 9] : ['#ffffff', 6];
    s.bord = trait(...s.style, hiver ? 2 : 4);
    s.trait = trait(COULEURS[s.niveau] ?? '#8a5a2b', 3.5, hiver ? 3 : 5);
    s.trait.userData = s;
    traits[s.usage].add(s.bord, s.trait);
    if (s.sens_unique) flecher(s);
    const l = s.lignes[0];
    s.ancre = new THREE.Vector3(...versMonde(l[l.length >> 1], 3));
    s.nomEl = document.createElement('span');
    s.nomEl.textContent = s.nom;
    $('noms').append(s.nomEl);
    s.bouton = document.createElement('button');
    s.bouton.setAttribute('aria-pressed', false);
    const icone = document.createElement('i'), nom = document.createElement('span'), dist = document.createElement('small');
    icone.className = 'n' + (s.niveau ?? 'x');
    icone.title = NIVEAUX[s.niveau] ?? '';
    nom.textContent = s.nom; dist.textContent = metres(s.longueur);
    s.bouton.append(icone, nom, dist);
    s.bouton.onclick = () => choisir(choix === s ? null : s, true);
    $('liste-' + s.usage).append(s.bouton);
    reperes.push(s);
  }
  for (const b of barrieres) {
    b.ancre = new THREE.Vector3(...versMonde(b.position));
    b.el = document.createElement('i');
    b.el.className = 'marque barriere';
    $('noms').append(b.el);
  }
  const visible = s => $('voir-' + s.usage).checked;
  reperes.sort((a, b) => b.longueur - a.longueur);

  /* ---------- points ----------
     Arbres : tous les points du levé, rangés en cubes emboîtés (octree). Chaque quart de région (204,8 m de côté)
     montre le niveau dont les cubes couvrent à peine un pixel : l'image est à très peu près celle de tous les points,
     mais seul ce qui se voit est téléchargé et dessiné. */
  const NIVEAU = [3.2, 1.6, .8, .4, .2, .05];    // côté des cubes, en mètres
  const FEUILLE = .48;                           // diamètre d'un point de végétation, en mètres
  const TOLERANCE = [1.5, 1.5, 1.5, 1.5, 2];     // taille permise d'un cube à l'écran, en pixels, avant de passer au niveau suivant
  const BUDGET = { 1: 2e6, 2: 5e6, 3: 12e6 };    // points dessinés au plus
  const uPoints = { classes: { value: teintes }, mode: { value: 0 }, echelle: { value: 1 }, alt: { value: new THREE.Vector2(...amplitude) },
    balade: { value: 0 }, devant: { value: new THREE.Vector3(0, 0, -5) }, photo: uSol.photo, taille: uSol.taille };
  // lecture : ce qui distingue les arbres (cubes) des autres points ; donne lieu, k (classe), h (hauteur), lum (intensité) et taille (m)
  const matiere = (entete, lecture, plus = {}) => new THREE.ShaderMaterial({
    uniforms: { ...uPoints, ...plus }, stencilWrite: true, stencilRef: 1, stencilFunc: THREE.NotEqualStencilFunc,
    vertexShader: `${entete} uniform vec4 classes[66]; uniform int mode; uniform float echelle,balade; uniform vec3 devant; uniform vec2 alt,taille; uniform sampler2D photo; varying vec3 c; ${rampe} ${raviver}
      void main(){
        vec3 lieu; int k; float h,lum,diametre,altitude,flou=0.; ${lecture}
        if(classes[k].a<.5){ gl_Position=vec4(2.,2.,2.,1.); gl_PointSize=1.; return; }
        vec4 m=modelViewMatrix*vec4(lieu,1.);
        gl_Position=projectionMatrix*m;
        gl_PointSize=clamp(echelle*diametre/-m.z,1.5,balade>.5?26.:16.);
        if(balade>.5&&-m.z<-devant.z+.4&&(-m.z<1.2||length(m.xy-devant.xy*(m.z/devant.z))<1.1)){   // rien ne se place entre la caméra et le cycliste
          gl_Position=vec4(2.,2.,2.,1.); gl_PointSize=1.; return;
        }
        float t=clamp(h/16.,0.,1.);
        c=t<.5?mix(vec3(.13,.24,.18),vec3(.24,.44,.27),t*2.):mix(vec3(.24,.44,.27),vec3(.66,.77,.42),t*2.-1.);
        if(mode==1) c=rampe((altitude-alt.x)/(alt.y-alt.x));
        if(mode==2&&lum>=0.) c=vec3(.12+.85*lum);
        float grain=.84+.24*fract(sin(dot(lieu.xz,vec2(12.9898,78.233)))*43758.5453);   // clarté propre à chaque point
        if(mode==3||mode==2&&lum<0.) c=classes[k].rgb*grain;
        // photo vue d'en haut : chaque point prend la couleur du pixel au-dessus de lui ; plus sombre vers le pied des arbres, que la photo ne voit pas ; à vélo, le grain détache les points voisins, qui tombent dans le même pixel
        if(mode==4) c=raviver(textureLod(photo,(modelMatrix*vec4(lieu,1.)).xz/taille+.5,flou).rgb)*(k==5?mix(.62,1.08,clamp(h/9.,0.,1.)):1.)*(balade>.5?grain:1.);
      }`,
    fragmentShader: `varying vec3 c; void main(){ vec2 q=gl_PointCoord-.5; if(dot(q,q)>.25) discard; gl_FragColor=vec4(c*(1.1-.5*gl_PointCoord.y),1.); }` });
  const matArbres = NIVEAU.map(cote => matiere('attribute vec4 cube; uniform float cote;', `
        lieu=cube.xzy; altitude=lieu.y*.025; h=floor(cube.w/256.); k=int(cube.w-h*256.+.5); h*=.2; lum=-1.; flou=log2(max(cote,1.));
        diametre=max(balade>.5?.30:${FEUILLE},cote*1.15);`, { cote: { value: cote } }));
  const matAutres = matiere('attribute vec2 infos; attribute float classe;', `
        lieu=position; altitude=lieu.y; k=int(classe+.5); h=infos.x*.2; lum=infos.y/255.; diametre=balade>.5?.5:.7;`);
  const nuage = new THREE.Group();
  monde.add(nuage);

  const decodeur = new Worker(URL.createObjectURL(await (await fetch($('decodeur').href)).blob())), coins = foret.regions.map(r => [r.x * 409.6 - L / 2, r.y * 409.6 - H / 2]);
  decodeur.postMessage({ meta: { pas, largeur: L, hauteur: H }, terrain: hauteurs, arbres: foret });
  const parties = foret.regions.flatMap((e, r) => e.n.map((n, q) => {
    const x = coins[r][0] + (q & 1) * 204.8, z = coins[r][1] + (q >> 1) * 204.8;
    return { r, q, n, niveaux: [], demandes: 0, montre: -1, voulu: -1, vu: 0,
      boite: new THREE.Box3(new THREE.Vector3(x, 0, z), new THREE.Vector3(x + 204.8, amplitude[1] + 30, z + 204.8)) };
  })).filter(p => p.n[0]);
  let enCours = 0, affiches = 0, echecs = 0, telecharge = 0, tour = 0, repos = true, pleins = 0;
  // Points dessinés au plus pendant un mouvement : appris selon le rythme des images de l'appareil.
  let souffle = navigator.maxTouchPoints > 0 ? 2.5e6 : Infinity, tropLourd = Infinity, finesse = 1;
  const demander1 = (p, n) => { p.demandes |= 1 << n; enCours++; decodeur.postMessage({ r: p.r, q: p.q, n }); };
  decodeur.onerror = e => { console.error(e.message); echecs++; compter(); };
  decodeur.onmessage = ({ data: d }) => {
    if (d.besoin) return void lire('arbres/' + d.besoin).then(r => r.arrayBuffer())
      .then(brut => { telecharge += brut.byteLength; decodeur.postMessage({ nom: d.besoin, brut }, [brut]); })
      .catch(e => { console.error(e); decodeur.postMessage({ nom: d.besoin }); });
    const p = parties.find(p => p.r === d.r && p.q === d.q);
    enCours--;
    if (d.erreur) { console.error(d.erreur); echecs++; p.bloque = Math.min(p.bloque ?? 9, d.n); }   // on garde le niveau précédent
    else {
      p.demandes &= ~(1 << d.n);
      const g = new THREE.BufferGeometry(), a = new THREE.BufferAttribute(d.s, 4), o = new THREE.Points(g, matArbres[d.n]);
      a.onUpload(function () { this.array = null; });   // une seule copie, dans la carte graphique
      g.setAttribute('cube', a); g.setDrawRange(0, p.n[d.n]);
      o.position.set(coins[d.r][0], 0, coins[d.r][1]); o.scale.setScalar(.025);
      o.renderOrder = 6; o.frustumCulled = false; o.visible = false;
      nuage.add(p.niveaux[d.n] = o);
    }
    changer();
  };
  for (const p of parties) demander1(p, 0);

  const tronc = new THREE.Frustum(), mat = new THREE.Matrix4(), boite = new THREE.Box3();
  // Choisit le niveau de chaque partie visible, dans la limite de points, puis demande ce qui manque.
  function choisirNiveaux() {
    tour++;
    camera.updateMatrixWorld();
    tronc.setFromProjectionMatrix(mat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const vues = [], voir = $('voir-points').checked, limite = Math.min(BUDGET[$('densite').value], repos ? Infinity : souffle);
    const utile = voir && VEGETATION.some(c => teintes[c].w > .5);
    for (const p of parties) {
      boite.copy(p.boite); boite.max.y *= monde.scale.y;
      p.voulu = -1;
      if (!utile || !tronc.intersectsBox(boite)) continue;
      p.pixel = uPoints.echelle.value / Math.max(1, boite.distanceToPoint(camera.position));   // pixels par mètre
      p.vu = tour; vues.push(p);
    }
    for (let k = 1, total = Infinity; total > limite && k < 60; k *= 1.12) {
      total = 0;
      for (const p of vues) {
        p.voulu = NIVEAU.findIndex((c, n) => n === 5 || c * p.pixel <= TOLERANCE[n] * k);
        total += p.n[p.voulu];
      }
    }
    affiches = 0;
    for (const p of parties) {
      // le niveau voulu, sinon le meilleur plus grossier, sinon un plus fin déjà là
      let m = p.voulu;
      while (m >= 0 && !p.niveaux[m]) m--;
      if (m < 0 && p.voulu >= 0) m = p.niveaux.findIndex(Boolean);
      p.niveaux.forEach((o, n) => { o.visible = n === m; });
      p.montre = m;
      if (m >= 0) affiches += p.n[m];
    }
    nuage.visible = voir;
    if (repos) pleins = affiches;
    // du plus proche au plus loin : les points cachés sont écartés plus tôt
    vues.sort((a, b) => b.pixel - a.pixel).forEach((p, i) => { const o = p.niveaux[p.montre]; if (o) o.renderOrder = 6 + i * 1e-3; });
    for (const b of blocs) {
      boite.copy(b.boite); boite.min.y *= monde.scale.y; boite.max.y *= monde.scale.y;
      b.g.setIndex(monde.scale.y * uPoints.echelle.value / Math.max(1, boite.distanceToPoint(camera.position)) < 2.6 ? b.leger : b.entier);
    }
    choisirPhotos(tour);
    // d'abord les parties les plus grossières à l'écran
    const manque = vues.filter(p => p.montre < p.voulu && !p.demandes && !(p.bloque <= p.montre + 1))
      .sort((a, b) => NIVEAU[Math.max(0, b.montre)] * b.pixel - NIVEAU[Math.max(0, a.montre)] * a.pixel);
    for (const p of manque) { if (enCours >= 6) break; demander1(p, p.montre + 1); }
    // libère les parties vues il y a le plus longtemps
    const tous = parties.flatMap(p => p.niveaux.map((o, n) => ({ p, n, o }))).filter(t => t.n && t.o);
    let charge = tous.reduce((s, t) => s + t.p.n[t.n], 0);
    const plafond = Math.max(8e6, BUDGET[$('densite').value] * 2);
    if (charge > plafond) for (const { p, n, o } of tous.filter(t => !t.o.visible).sort((a, b) => a.p.vu - b.p.vu || b.n - a.n)) {
      if (charge <= plafond) break;
      nuage.remove(o); o.geometry.dispose(); delete p.niveaux[n]; charge -= p.n[n];
    }
    compter();
  }
  let aChoisir = true, dernierChoix = -1e9;
  const changer = () => { aChoisir = true; demander(); };

  // Bâtiments, puis points non classés seulement si on les affiche.
  const autres = {};
  async function chargerAutres(nom, code) {
    if (autres[nom]) return;
    autres[nom] = true;
    try {
      const brut = await (await lire(`arbres/${nom}.bin`)).arrayBuffer(), { n } = foret[nom];
      const o = new Uint8Array(await new Response(new Blob([brut]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
      const pos = new Float32Array(n * 3), infos = new Uint8Array(n * 2), v = (c, i) => (o[c * n + i] | o[(c + 1) * n + i] << 8 | o[(c + 2) * n + i] << 16) / 100;
      for (let i = 0; i < n; i++) {
        const x = v(0, i) - L / 2, z = v(3, i) - H / 2, y = v(6, i);
        pos.set([x, y, z], i * 3);
        infos[i * 2] = Math.max(0, Math.min(255, Math.round((y - sol(x, z)) * 5))); infos[i * 2 + 1] = o[9 * n + i];
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('infos', new THREE.BufferAttribute(infos, 2));
      g.setAttribute('classe', new THREE.BufferAttribute(new Uint8Array(n).fill(code), 1));
      const p = new THREE.Points(g, matAutres);
      p.renderOrder = 6; p.frustumCulled = false;
      nuage.add(p); demander();
    } catch (e) { console.error(e); autres[nom] = false; echecs++; compter(); }
  }
  function compter() {
    const fr = (v, d = 1) => v.toLocaleString('fr-CA', { maximumFractionDigits: d }), voir = $('voir-points').checked;
    dire(!voir ? 'Relief seul.' : `${fr(affiches / 1e6)} million${affiches >= 1.95e6 ? 's' : ''} de points d'arbres à l'écran, choisis parmi ${fr(foret.points / 1e6)} millions. Arbres téléchargés : ${fr(telecharge / 1e6)} Mo`
      + (enCours ? ', chargement…' : '.') + (echecs ? ` ${echecs} morceaux n'ont pas pu être chargés.` : ''));
  }

  /* ---------- rendu à la demande ---------- */
  let demande = 0, vol = null, balade = null;
  const demander = () => { demande ||= requestAnimationFrame(image); };
  const v = new THREE.Vector3();
  // Pendant un mouvement, juste assez de points pour rester fluide ; à l'arrêt, la qualité complète revient.
  let avantT = 0, rythme = 0, arret = 0;
  function doser(t, bouge) {
    const dt = t - avantT;
    avantT = t;
    if (bouge) {
      clearTimeout(arret); arret = 0;
      if (repos) { repos = false; rythme = 0; aChoisir ||= pleins > souffle; if (finesse < 1) dimensionner(); }
      else if (dt < 1000 && !enCours) {          // les images lentes d'un chargement ne comptent pas
        rythme = rythme ? rythme * .8 + Math.min(dt, 80) * .2 : 18;
        // sous environ 45 images par seconde : d'abord moins de points, puis une image un peu moins fine
        if (rythme > 23 && affiches < 1.7e6) {
          if (finesse > .6) { finesse = Math.max(.6, finesse - .2); rythme = 18; dimensionner(); }
        } else if (rythme > 23) {
          tropLourd = Math.min(tropLourd, affiches); souffle = Math.max(1.4e6, affiches * Math.max(.5, 19 / rythme)); rythme = 18; aChoisir = true;
        } else if (rythme < 17.5 && affiches > souffle * .6) souffle = Math.max(souffle, Math.min(tropLourd * .85, souffle * 1.01));
      }
    } else if (!repos && !arret) arret = setTimeout(() => { arret = 0; repos = true; if (finesse < 1) dimensionner(); changer(); }, 220);
    // en mouvement, le choix se refait au plus huit fois par seconde
    if (!bouge || aChoisir && t - dernierChoix > 60 || t - dernierChoix > 120) { aChoisir = false; dernierChoix = t; choisirNiveaux(); }
  }
  function image(t) {
    demande = 0;
    if (balade?.active) {
      const bouge = balade.avancer(t);
      plans();
      doser(t, bouge);
      const loin = balade.recul > 40;            // de loin, le cycliste et le sentier peint sont trop petits pour être vus
      for (const [nom, g] of Object.entries(traits)) g.visible = loin && $('voir-' + nom).checked;
      rendu.render(scene, camera);
      $('aiguille').style.transform = `rotate(${balade.azimut}rad)`;
      $('ici').hidden = !loin;
      if (loin) {
        v.copy(balade.cycliste); v.y += 2; v.project(camera);
        $('ici').style.transform = `translate(${(v.x + 1) / 2 * rendu.domElement.clientWidth}px,${(1 - v.y) / 2 * rendu.domElement.clientHeight}px) translate(-50%,-100%)`;
      }
      if (bouge) demander();
      return;
    }
    if (vol) {
      vol.debut ??= t;
      const a = Math.min(1, (t - vol.debut) / vol.duree), e = a * a * (3 - 2 * a);
      camera.position.lerpVectors(vol.c0, vol.c1, e);
      controles.target.lerpVectors(vol.t0, vol.t1, e);
      if (a === 1) vol = null;
    }
    const bouge = controles.update();
    const s = sol(camera.position.x, camera.position.z) * monde.scale.y + 4;
    if (camera.position.y < s) camera.position.y = s;
    if (curseur.visible) {                       // même taille à l'écran et posé sur le relief, même amplifié
      curseur.position.y = hauteur * monde.scale.y;
      curseur.scale.setScalar(camera.position.distanceTo(curseur.position) * .009);
    }
    doser(t, bouge || !!vol);
    rendu.render(scene, camera);
    placerNoms();
    $('aiguille').style.transform = `rotate(${controles.getAzimuthalAngle()}rad)`;
    if (bouge || vol) demander();
  }
  // En balade, la caméra est près du sol et son recul n'a pas de limite : les plans de coupe suivent la distance.
  function plans() {
    const p = camera.position, d = Math.hypot(Math.max(0, Math.abs(p.x) - L / 2), Math.max(0, p.y - amplitude[1] * monde.scale.y - 30), Math.max(0, Math.abs(p.z) - H / 2));
    camera.near = Math.max(.3, d * .5); camera.far = Math.max(15000, d + 5000);
    camera.updateProjectionMatrix();
  }
  // Avance le long d'un rayon jusqu'au sol ; renvoie le point touché ou null.
  function toucher(origine, dir, max = 12000) {
    const ex = monde.scale.y;
    let dist = 0;
    for (let k = 0; k < 900 && dist < max; k++) {
      const x = origine.x + dir.x * dist, y = origine.y + dir.y * dist, z = origine.z + dir.z * dist;
      const g = sol(x, z) * ex;
      if (y < g) return new THREE.Vector3(x, g, z);
      if (dir.y > 0 && y > amplitude[1] * ex) return null;
      dist += Math.max(1, Number.isNaN(g) ? Math.max(5, (y - amplitude[1] * ex) * .5) : (y - g) * .4);
    }
    return null;
  }
  // Une colline cache-t-elle ce repère ? Calcul long : en mouvement, la réponse sert 160 ms.
  function masque(s, dir, loin) {
    const t = performance.now();
    if (repos || !(t - s.vuA < 160)) { s.vuA = t - (repos ? 0 : Math.random() * 60); s.masque = !!toucher(camera.position, dir, loin - 12); }
    return s.masque;
  }
  function placerNoms() {
    const l = rendu.domElement.clientWidth, h = rendu.domElement.clientHeight, pris = [];
    let point = null;                            // le point choisi sur le profil : ni une barrière ni un nom ne le cache
    if (curseur.visible) { const p = v.copy(curseur.position).project(camera); point = [(p.x + 1) / 2 * l, (1 - p.y) / 2 * h]; }
    // les barrières d'abord : les noms leur laissent la place
    for (const b of barrieres) {
      v.copy(b.ancre); v.y *= monde.scale.y;
      const loin = v.distanceTo(camera.position), dir = v.clone().sub(camera.position).normalize();
      const p = v.clone().project(camera), x = (p.x + 1) / 2 * l, y = (1 - p.y) / 2 * h;
      const vue = $('voir-barrieres').checked && p.z < 1 && x > 0 && y > 0 && x < l && y < h
        && !(point && Math.abs(point[0] - x) < 22 && Math.abs(point[1] - y) < 22) && !masque(b, dir, loin);
      b.el.style.visibility = vue ? 'visible' : 'hidden';
      if (vue) { pris.push([x - 12, y - 12, x + 12, y + 12]); b.el.style.transform = `translate(${x - 12}px,${y - 12}px)`; }
    }
    if (point) pris.push([point[0] - 14, point[1] - 14, point[0] + 14, point[1] + 14]);
    const montrer = $('voir-noms').checked;
    for (const s of choix ? [choix, ...reperes.filter(r => r !== choix)] : reperes) {
      v.copy(s.ancre); v.y *= monde.scale.y;
      const loin = v.distanceTo(camera.position), dir = v.clone().sub(camera.position).normalize();
      const p = v.clone().project(camera);
      const w = s.largeurNom ||= s.nomEl.offsetWidth,  x = (p.x + 1) / 2 * l - w / 2, y = (1 - p.y) / 2 * h - 34;
      const boite = [x - 4, y - 4, x + w + 4, y + 26];
      const libre = montrer && visible(s) && p.z < 1 && x > 0 && y > 60 && x + w < l && y + 24 < h
        && !pris.some(b => boite[0] < b[2] && boite[2] > b[0] && boite[1] < b[3] && boite[3] > b[1])
        && !masque(s, dir, loin);
      s.nomEl.style.visibility = libre ? 'visible' : 'hidden';
      if (libre) { pris.push(boite); s.nomEl.style.transform = `translate(${x}px,${y}px)`; }
    }
  }
  function dimensionner() {
    const l = $('scene').clientWidth, h = $('scene').clientHeight;
    if (!l || !h) return;
    rendu.setPixelRatio(Math.min(devicePixelRatio, etroit.matches ? 1.5 : 2) * (repos ? 1 : finesse));
    rendu.setSize(l, h);
    camera.aspect = l / h;
    camera.updateProjectionMatrix();
    uFleches.ratio.value = uSol.ratio.value = rendu.getPixelRatio();
    uFleches.ecran.value.set(l, h).multiplyScalar(rendu.getPixelRatio());
    uFleches.echelle.value = uPoints.echelle.value = uSol.echelle.value = h * rendu.getPixelRatio() / (2 * Math.tan(camera.fov * Math.PI / 360));
    demander();
  }
  const fond = () => { rendu.setClearColor(getComputedStyle($('scene')).backgroundColor); demander(); };
  new ResizeObserver(dimensionner).observe($('scene'));
  new MutationObserver(fond).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  matchMedia('(prefers-color-scheme:dark)').addEventListener('change', fond);
  controles.addEventListener('change', demander);
  controles.addEventListener('start', () => { vol = null; });
  controles.listenToKeyEvents(rendu.domElement);
  rendu.domElement.tabIndex = 0;

  /* ---------- vues ---------- */
  function aller(cible, position) {
    if (calme.matches) { controles.target.copy(cible); camera.position.copy(position); }
    else vol = { t0: controles.target.clone(), c0: camera.position.clone(), t1: cible, c1: position, duree: 900 };
    demander();
  }
  // Cadre une boîte de points (repère du monde) selon une direction de vue.
  function cadrer(boite, direction, marge = 1.1) {
    const centre = boite.getCenter(new THREE.Vector3()), d = direction.clone().normalize();
    const f = Math.tan(camera.fov * Math.PI / 360);
    const droite = new THREE.Vector3(0, 1, 0).cross(d).normalize(), dessus = d.clone().cross(droite);
    let recul = 90;
    for (let k = 0; k < 8; k++) {
      v.set(boite[k & 1 ? 'max' : 'min'].x, boite[k & 2 ? 'max' : 'min'].y, boite[k & 4 ? 'max' : 'min'].z).sub(centre);
      recul = Math.max(recul, v.dot(d) + marge * Math.max(Math.abs(v.dot(droite)) / f / camera.aspect, Math.abs(v.dot(dessus)) / f));
    }
    return [centre, centre.clone().addScaledVector(d, recul)];
  }
  const boiteDe = liste => {
    const b = new THREE.Box3();
    for (const s of liste) for (const l of s.lignes) for (const p of l) b.expandByPoint(v.set(...versMonde(p)));
    b.min.y *= monde.scale.y; b.max.y *= monde.scale.y;
    return b;
  };
  const OBLIQUE = new THREE.Vector3(0, .75, 1), DESSUS = new THREE.Vector3(0, 1, .001);
  const ensemble = () => reperes.some(visible) ? boiteDe(reperes.filter(visible))
    : new THREE.Box3(new THREE.Vector3(-L / 2, 0, -H / 2), new THREE.Vector3(L / 2, amplitude[1], H / 2));
  $('vue-ensemble').onclick = () => balade?.active ? balade.voir('ensemble') : aller(...cadrer(ensemble(), OBLIQUE));
  $('vue-dessus').onclick = () => balade?.active ? balade.voir('dessus') : aller(...cadrer(choix ? boiteDe([choix]) : ensemble(), DESSUS));
  $('nord').onclick = () => {
    if (balade?.active) return balade.voir('nord');
    const d = camera.position.clone().sub(controles.target);
    aller(controles.target.clone(), controles.target.clone().add(new THREE.Vector3(0, d.y, Math.max(.01, Math.hypot(d.x, d.z)))));
  };

  /* ---------- sentier choisi et profil ---------- */
  let choix = null, pointe = null;               // point du profil choisi, gardé après le relâchement
  const curseur = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), new THREE.MeshBasicMaterial({ color: '#ff7a3c', depthTest: false }));
  curseur.renderOrder = 7; curseur.visible = false;
  let hauteur = 0;                               // du curseur, sans l'amplification du relief
  const contour = new THREE.Mesh(curseur.geometry, new THREE.MeshBasicMaterial({ color: '#fff', depthTest: false }));
  contour.scale.setScalar(1.4); contour.renderOrder = 6.9;   // après tous les points d'arbres (6 à 6,2), juste avant le centre orange
  curseur.add(contour);
  scene.add(curseur);
  function placerScene() {
    const bas = balade?.active ? $('barre') : choix && $('profil');
    // la vue 3D et, sur un petit écran, les réglages s'arrêtent au-dessus du profil
    document.body.style.setProperty('--bas', bas ? bas.offsetHeight + 'px' : '0px');
  }
  function choisir(s, voler) {
    if (choix) { choix.bord.material.color.set(choix.style[0]); choix.bord.material.linewidth = choix.style[1]; choix.bouton.setAttribute('aria-pressed', false); choix.nomEl.className = ''; }
    if (s !== choix) pointe = null;
    choix = s;
    $('profil').hidden = !s;
    if (s) {
      s.bord.material.color.set('#ff7a3c'); s.bord.material.linewidth = 10;
      s.bouton.setAttribute('aria-pressed', true); s.nomEl.className = 'choisi';
      if (etroit.matches) plier(true);
      const z = s.lignes.flat().map(p => p[2]);
      $('p-nom').textContent = s.nom;
      $('p-rouler').hidden = !parcours.some(p => p.nom === s.nom && p.usage === s.usage);
      $('p-chiffres').textContent = `${GENRES[s.usage === 'vtt' ? 'vtt' : s.ete]}${s.niveau == null ? '' : `, ${NIVEAUX[s.niveau].toLowerCase()}`}${s.sens_unique ? ', sens unique' : ''} : ${metres(s.longueur)}, montée ${s.montee} m et descente ${s.descente} m dans le sens ${s.sens_unique ? 'permis' : 'du tracé'}, de ${Math.round(Math.min(...z))} à ${Math.round(Math.max(...z))} m d'altitude`;
      dessinerProfil();
    }
    placerScene();
    dimensionner();
    if (s) {
      if (voler) aller(...cadrer(boiteDe([s]), OBLIQUE, 1.5));
    }
    demander();
  }
  let trace = [];
  const decrire = t => `${metres(t.d)} : ${t.p[2].toFixed(1).replace('.', ',')} m d'altitude`;
  function dessinerProfil() {
    const svg = $('p-svg'), l = svg.clientWidth, h = svg.clientHeight;
    if (!choix || !l) return;
    trace = []; let d = 0;
    choix.lignes.forEach((ligne, n) => ligne.forEach((p, i) => {
      if (i) d += Math.hypot(p[0] - ligne[i - 1][0], p[1] - ligne[i - 1][1]);
      trace.push({ d, p, n });
    }));
    const z = trace.map(t => t.p[2]), milieu = (Math.min(...z) + Math.max(...z)) / 2;
    const demi = Math.max(8, (Math.max(...z) - Math.min(...z)) / 2 * 1.1), bas = milieu - demi, sommet = milieu + demi;
    const X = q => 46 + q / d * (l - 60), Y = a => h - 24 - (a - bas) / (sommet - bas) * (h - 34);
    const unite = [5, 10, 20, 50].find(u => u / (sommet - bas) * (h - 34) >= 15) ?? 100;   // étiquettes jamais superposées
    let sv = '';
    for (let a = Math.ceil(bas / unite) * unite; a <= sommet; a += unite)
      sv += `<line class="regle" x1="46" x2="${l - 14}" y1="${Y(a)}" y2="${Y(a)}"/><text x="40" y="${Y(a) + 4}" text-anchor="end">${a} m</text>`;
    choix.lignes.forEach((_, n) => {
      const t = trace.filter(q => q.n === n), c = t.map(q => `${X(q.d).toFixed(1)},${Y(q.p[2]).toFixed(1)}`).join('L');
      sv += `<path class="aire" d="M${c}L${X(t.at(-1).d)},${h - 24}L${X(t[0].d)},${h - 24}Z"/><path class="trait" d="M${c}"/>`;
    });
    sv += `<text x="46" y="${h - 6}">0</text><text x="${l - 14}" y="${h - 6}" text-anchor="end">${metres(d)}</text><line class="curseur" y1="6" y2="${h - 24}" visibility="hidden"/>`;
    svg.innerHTML = sv;
    const montrer = t => {
      const c = svg.querySelector('.curseur');
      c.setAttribute('visibility', t ? 'visible' : 'hidden');
      if (t) { c.setAttribute('x1', X(t.d)); c.setAttribute('x2', X(t.d)); curseur.position.set(...versMonde(t.p, 2)); hauteur = curseur.position.y; }
      curseur.visible = !!t;
      $('altitude').textContent = t ? decrire(t) : '';
      demander();
    };
    const lire = e => {
      const q = (e.clientX - svg.getBoundingClientRect().left - 46) / (l - 60) * d;
      return trace.reduce((a, b) => Math.abs(b.d - q) < Math.abs(a.d - q) ? b : a);
    };
    svg.onpointerdown = e => { svg.setPointerCapture(e.pointerId); montrer(pointe = lire(e)); };
    // une souris qui survole montre un point de passage tant qu'aucun n'est choisi
    svg.onpointermove = e => { if (e.buttons) montrer(pointe = lire(e)); else if (!pointe) montrer(lire(e)); };
    svg.onpointerleave = () => montrer(pointe);
    montrer(pointe);
  }
  new ResizeObserver(() => {
    dessinerProfil();
    if (choix) placerScene();
  }).observe($('profil'));
  $('p-fermer').onclick = () => choisir(null);

  /* ---------- pointeur ---------- */
  const rayon = new THREE.Raycaster();
  rayon.params.Line2 = { threshold: 12 };
  const viser = e => {
    const r = rendu.domElement.getBoundingClientRect();
    rayon.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera);
    return toucher(rayon.ray.origin, rayon.ray.direction);
  };
  let depart = null;
  rendu.domElement.addEventListener('pointerdown', e => { depart = [e.clientX, e.clientY]; });
  rendu.domElement.addEventListener('pointermove', e => {
    if (e.buttons || e.pointerType === 'touch' || balade?.active) return;
    const p = viser(e);
    $('altitude').textContent = p ? `Sol à ${(p.y / monde.scale.y + meta.alt_min).toFixed(1).replace('.', ',')} m d'altitude` : pointe ? decrire(pointe) : '';
  });
  rendu.domElement.addEventListener('click', e => {
    if (balade?.active || !depart || Math.hypot(e.clientX - depart[0], e.clientY - depart[1]) > 5) return;
    const p = viser(e);
    const [t] = rayon.intersectObjects(reperes.filter(visible).map(s => s.trait), false);
    // un sentier caché derrière une colline ne se choisit pas
    if (t && !(p && t.distance > p.distanceTo(camera.position) + 25)) choisir(t.object.userData, false);
    else if (pointe) { pointe = null; dessinerProfil(); }   // ailleurs : le sentier reste choisi, sans position
  });

  /* ---------- réglages ---------- */
  const relier = (id, f) => { $(id).addEventListener('input', () => { f(); demander(); }); f(); };
  for (const u of ['vtt', 'fatbike']) relier('voir-' + u, () => {
    traits[u].visible = $('voir-' + u).checked;
    $('liste-' + u).hidden = !$('voir-' + u).checked;
    if (choix && !visible(choix)) choisir(null);
  });
  for (const g of ['route', 'secondaire', 'autre']) relier('voir-' + g, () => { traits[g].visible = $('voir-' + g).checked; });
  relier('voir-noms', () => {});
  relier('voir-barrieres', () => {});
  relier('voir-sens', () => { for (const f of fleches) f.visible = $('voir-sens').checked; });
  relier('voir-courbes', () => { uSol.courbes.value = +$('voir-courbes').checked; });
  const arbres = () => CLASSES.filter(c => c.case && VEGETATION.includes(c.code));
  function nommerArbres() { $('arbres').textContent = arbres().some(c => c.case.checked) ? 'Retirer les arbres' : 'Remettre les arbres'; }
  // « Non classé » est caché au départ : surtout de la végétation basse. Dans des tuiles jamais reclassées, il contient tous les arbres et reste affiché.
  const reclasse = VEGETATION.some(c => meta.classes[c]);
  for (const c of CLASSES.filter(c => meta.classes[c.code])) {
    const l = document.createElement('label'), i = document.createElement('i');
    c.case = Object.assign(document.createElement('input'), { type: 'checkbox', checked: c.code !== 1 || !reclasse, id: 'classe-' + c.code });
    l.append(c.case, i, ...[['span', c.nom], ['small', compte(meta.classes[c.code])]].map(([b, t]) => Object.assign(document.createElement(b), { textContent: t })));
    $(VOIES.includes(c.code) ? 'surfaces' : 'classes').append(l);
    relier(c.case.id, () => {
      const teinte = balade?.active && NATUREL[c.code] || c.couleur, v = parseInt(teinte.slice(1), 16);
      i.style.background = teinte;
      teintes[c.code].set((v >> 16) / 255, (v >> 8 & 255) / 255, (v & 255) / 255, +c.case.checked);
      nommerArbres();
      if (c.case.checked && c.code === 6) chargerAutres('batiments', 6);
      if (c.case.checked && c.code === 1) chargerAutres('non-classes', 1);
      changer();
    });
  }
  $('arbres').hidden = !arbres().length;
  $('arbres').onclick = () => {
    const oui = !arbres().some(c => c.case.checked);
    for (const c of arbres()) { c.case.checked = oui; c.case.dispatchEvent(new Event('input')); }
  };
  // La photo sert au sol et aux points : chargée une fois, au premier choix. En attendant, l'ancienne couleur reste.
  function appliquerPhoto() {
    const ms = +$('mode-sol').value, mp = +$('mode-points').value, prete = !!uSol.photo.value;
    uSol.mode.value = ms === 5 && !prete ? 0 : ms;
    uPoints.mode.value = mp === 4 && !prete ? 3 : mp;
    if ((ms === 5 || mp === 4) && !photo) {
      $('etat-photo').textContent = 'Chargement de la photo…';
      photo = lirePhoto('photo/ensemble.webp').then(t => { uSol.photo.value = t; $('etat-photo').textContent = ''; appliquerPhoto(); })
        .catch(e => { console.error(e); photo = null; $('etat-photo').textContent = "La photo n'a pas pu être chargée."; });
    }
    changer();
  }
  relier('mode-points', () => { appliquerPhoto(); $('sans-intensite').hidden = uPoints.mode.value !== 2; });
  relier('mode-sol', () => {
    const m = +$('mode-sol').value, e = $('echelle');
    appliquerPhoto();
    $('aide-photo').hidden = m !== 5;
    const degrade = 'linear-gradient(90deg,#29596b,#5c9985,#ded18f 50%,#cc784a,#f7f2eb)';
    const bornes = [null, [`${Math.round(meta.alt[0])} m`, `${Math.round(meta.alt[1])} m`], ['0 %', '50 %', '100 % et plus'], ['Mesuré', 'Interpolé'], ['Sol', 'Eau']][m];
    e.hidden = !bornes;
    $('surfaces').hidden = m !== 4;
    e.replaceChildren();
    if (!bornes) return;
    const barre = document.createElement('b'), texte = document.createElement('span');
    barre.style.background = { 3: 'linear-gradient(90deg,#ededed 50%,#ed733d 50%)', 4: `linear-gradient(90deg,${SOL[+!!balade?.active]} 50%,${EAU[+!!balade?.active]} 50%)` }[m] ?? degrade;
    texte.append(...bornes.map(b => Object.assign(document.createElement('span'), { textContent: b })));
    e.append(barre, texte);
  });
  $('densite').value = etroit.matches || navigator.maxTouchPoints > 0 && innerWidth < 1100 ? '1' : '3';
  const majPoints = () => { $('bloc-classes').hidden = !$('voir-points').checked; changer(); };
  $('voir-points').addEventListener('input', majPoints);
  $('densite').addEventListener('input', majPoints);
  relier('ex', () => {
    const avant = monde.scale.y, apres = +$('ex').value, d = controles.target.y * (apres / avant - 1);
    monde.scale.y = apres; controles.target.y += d; camera.position.y += d;
    $('ex-valeur').textContent = apres.toLocaleString('fr-CA') + '×';
    balade?.reposer();
  });
  function plier(oui) {
    $('panneau').classList.toggle('plie', oui);
    $('b-reglages').setAttribute('aria-expanded', !oui);
  }
  $('plier').onclick = () => { plier(true); $('b-reglages').focus(); };
  $('b-reglages').onclick = () => plier(!$('panneau').classList.contains('plie'));
  plier(etroit.matches);
  etroit.addEventListener('change', () => plier(etroit.matches));

  /* ---------- balade à vélo ---------- */
  for (const [usage, titre] of [['vtt', 'Vélo de montagne'], ['fatbike', 'Fatbike (hiver)']]) {
    const g = Object.assign(document.createElement('optgroup'), { label: titre });
    parcours.map((p, i) => ({ ...p, i })).filter(p => p.usage === usage).sort((a, b) => a.nom.localeCompare(b.nom, 'fr') || a.i - b.i)
      .forEach(p => g.append(new Option(`${p.nom}${p.partie ? `, partie ${p.partie[0]} de ${p.partie[1]}` : ''} (${metres(p.longueur)}${p.sens_unique ? ', sens unique' : ''})`, p.i)));
    if (g.children.length) $('b-sentier').append(g);
  }
  $('depart').hidden = !parcours.length;
  if (parcours.some(p => p.nom === 'La Promenade')) $('b-sentier').value = parcours.findIndex(p => p.nom === 'La Promenade');
  let avant = null;
  // Les modèles du vélo et du cycliste ne sont chargés qu'à la première balade.
  async function preparerBalade() {
    if (balade) return;
    const [{ creerBalade }, modeles] = await Promise.all([import($('module-balade').href), lire('velo.json').then(r => r.json())]);
    balade ??= creerBalade({ scene, camera, dom: rendu.domElement, L, H, parcours, modeles, demander,
      sol: (x, z) => sol(x, z) * monde.scale.y, vraie: (x, z) => sol(x, z) + meta.alt_min,
      ombre: uSol.velo.value, devant: uPoints.devant.value, surChangement });
  }
  function surChangement(oui) {
    if (oui && !avant) { avant = { position: camera.position.clone(), cible: controles.target.clone(), choix, pointe }; choisir(null); }
    document.body.classList.toggle('en-balade', oui);
    if (oui) { plier(false); $('contenu').scrollTop = 0; plier(etroit.matches); }   // un panneau caché ne défile pas
    vol = null; controles.enabled = !oui; curseur.visible = false; $('altitude').textContent = ''; $('ici').hidden = true;
    for (const [nom, g] of Object.entries(traits)) g.visible = !oui && $('voir-' + nom).checked;
    uSol.balade.value = uPoints.balade.value = +oui;
    for (const e of [...CLASSES.map(c => c.case), $('mode-sol')]) e?.dispatchEvent(new Event('input'));
    camera.fov = oui ? 62 : 45;
    if (!oui) {
      Object.assign(camera, { near: 2, far: 15000 });
      camera.position.copy(avant.position); controles.target.copy(avant.cible);
      const { choix: c, pointe: m } = avant; avant = null;
      if (c) { choisir(c, false); pointe = m; dessinerProfil(); }
    }
    placerScene(); fond(); dimensionner();
  }
  new ResizeObserver(placerScene).observe($('barre'));
  // Parcours et distance les plus proches d'un point du profil. La distance déjà parcourue départage les boucles et les croisements.
  function trouverDepart({ d, p: [x, y] }) {
    let mieux = { cout: Infinity }, avant = 0;
    parcours.forEach(({ nom, usage, ligne: q }, k) => {
      if (nom !== choix.nom || usage !== choix.usage) return;
      let a = 0;
      for (let i = 0; i + 3 < q.length; i += 2) {
        const x0 = q[i] / 10, y0 = q[i + 1] / 10, dx = q[i + 2] / 10 - x0, dy = q[i + 3] / 10 - y0, l = Math.hypot(dx, dy);
        const f = l ? Math.min(1, Math.max(0, ((x - x0) * dx + (y - y0) * dy) / (l * l))) : 0, ici = a + f * l;
        const cout = Math.hypot(x - x0 - f * dx, y - y0 - f * dy) + .03 * Math.abs(avant + ici - d);
        if (cout < mieux.cout) mieux = { cout, k, d: ici };
        a += l;
      }
      avant += a;
    });
    return mieux;
  }
  async function rouler(d) {
    const b = $('b-rouler');
    b.disabled = $('p-rouler').disabled = true; $('b-erreur').hidden = true;
    try { await preparerBalade(); balade.entrer(+$('b-sentier').value, d); }
    catch (e) { console.error(e); $('b-erreur').hidden = false; plier(false); }
    b.disabled = $('p-rouler').disabled = false;
  }
  $('b-rouler').onclick = () => rouler();
  $('p-rouler').onclick = () => {
    const { k, d } = pointe ? trouverDepart(pointe) : { k: parcours.findIndex(p => p.nom === choix.nom && p.usage === choix.usage) };
    $('b-sentier').value = k; rouler(d);
  };
  $('b-sentier').onchange = () => { if (balade?.active) rouler(); };

  $('provenance').textContent = `Secteur de ${metres(L)} sur ${metres(H)}. Les ${foret.points.toLocaleString('fr-CA')} points de végétation du levé sont tous là, arrondis à 5 cm ; la page télécharge et dessine ceux qui se voient. Le relief vient de tous les points au sol des ${meta.points_source.toLocaleString('fr-CA')} points du levé. ${meta.crs}${meta.crs_declare ? '' : ' (supposé)'}.`;

  dimensionner();
  const [cible, position] = cadrer(ensemble(), OBLIQUE);
  controles.target.copy(cible); camera.position.copy(position);
  fond();
  majPoints();
}
demarrer();
