// Décode les arbres hors du fil d'affichage. Chaque niveau de détail découpe les cubes du niveau précédent :
// un octet par cube dit lesquels de ses huit sous-cubes contiennent un point. Écrit par outils/arbres.py.
const FIN = .05, BITS = [6, 5, 4, 3, 2, 0], REGION = 13, QUART = 12, VIDE = 65535, GARDES = 36;
let meta, terrain, arbres;
const memoire = new Map(), attentes = new Map();

// Le téléchargement se fait dans la page, qui en montre l'avancement.
const demander = nom => new Promise((oui, non) => { attentes.set(nom, [oui, non]); postMessage({ besoin: nom }); });
async function octets(nom) {
  const brut = await demander(nom);
  return new Uint8Array(await new Response(new Blob([brut]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
}

// Même calcul que hauteur_sol() dans outils/arbres.py : les classes en dépendent. x, z en mètres depuis le coin nord-ouest.
function sol(x, z) {
  const pas = meta.pas, colonnes = meta.largeur / pas + 1, rangees = meta.hauteur / pas + 1;
  const u = x / pas, v = z / pas, i = Math.floor(u), j = Math.floor(v);
  if (i >= colonnes - 1 || j >= rangees - 1) return NaN;
  const o = j * colonnes + i, a = terrain[o], b = terrain[o + 1], c = terrain[o + colonnes], d = terrain[o + colonnes + 1];
  if (a === VIDE || b === VIDE || c === VIDE || d === VIDE) return NaN;
  const p = u - i, q = v - j;
  return (p + q < 1 ? a + (b - a) * p + (c - a) * q : d + (c - d) * (1 - p) + (b - d) * (1 - q)) / 100;
}
const bitsMis = new Uint8Array(256).map((_, k) => { let n = 0; for (; k; k &= k - 1) n++; return n; });

// Découpe des cubes { p : x, y, z par cube, c : classe } jusqu'au niveau n. lecture = { o : octets, i : position }.
function raffiner(r, parents, de, n, lecture) {
  const { o } = lecture, vers = BITS[n];
  let p = parents.p, origine = null;             // origine : rang du cube parent, pour les niveaux fins
  for (let b = de; b > vers; b--) {
    const m = p.length / 3, debut = lecture.i;
    let t = 0;
    for (let k = 0; k < m; k++) t += bitsMis[o[debut + k]];
    const s = new Uint16Array(t * 3), rang = n >= 4 ? new Uint32Array(t) : null;
    for (let k = 0, j = 0; k < m; k++) {
      const x = p[k * 3] * 2, y = p[k * 3 + 1] * 2, z = p[k * 3 + 2] * 2;
      for (let q = o[debut + k], e = 0; q; q >>= 1, e++) if (q & 1) {
        if (rang) rang[j / 3] = origine ? origine[k] : k;
        s[j++] = x + (e & 1); s[j++] = y + (e >> 1 & 1); s[j++] = z + (e >> 2);
      }
    }
    lecture.i += m; p = s; origine = rang;
  }
  const m = p.length / 3, c = new Uint8Array(m), h = new Uint8Array(m), cote = FIN * 2 ** vers;
  const { x: rx, y: ry } = arbres.regions[r], X = rx << REGION - vers, Y = ry << REGION - vers;
  for (let k = 0; k < m; k++) {
    const e = (p[k * 3 + 2] + .5) * cote - sol((X + p[k * 3] + .5) * cote, (Y + p[k * 3 + 1] + .5) * cote);
    h[k] = Math.max(0, Math.min(255, Math.round(e * 5)));
    c[k] = ((n >= 4 ? parents.c[origine[k]] : e < 2 ? 0 : e < 5 ? 1 : 2) + o[lecture.i + k]) % 3;
  }
  lecture.i += m;
  return { p, c, h };
}
const part = (t, a, b) => ({ p: t.p.subarray(a * 3, b * 3), c: t.c.subarray(a, b), h: t.h.subarray(a, b) });
function quarts(r, n, t) {
  let a = 0;
  return arbres.regions[r].n.map(c => part(t, a, a += c[n]));
}
// Niveaux 0 et 1 : un seul fichier chacun, décodé région par région. Reste en mémoire.
const gros = [[], []], fichiers = [];
function grossier(r, n) {
  return gros[n][r] ??= (async () => {
    const [o, parents] = await Promise.all([fichiers[n] ??= octets(`${n}.bin`), n ? grossier(r, 0) : { p: new Uint16Array(3) }]);
    return raffiner(r, parents, n ? BITS[0] : REGION, n, { o, i: arbres.regions[r].d[n] });
  })();
}
// Les niveaux fins se refont au besoin : seuls les derniers utilisés restent en mémoire.
function garder(cle, faire) {
  const p = memoire.get(cle) ?? faire();
  memoire.delete(cle); memoire.set(cle, p);
  p.catch(() => memoire.delete(cle));
  for (const k of memoire.keys()) { if (memoire.size <= GARDES) break; memoire.delete(k); }
  return p;
}
async function cubes(r, q, n) {
  if (n < 2) return quarts(r, n, await grossier(r, n))[q];
  if (n === 2) return (await garder(`2-${r}`, async () => {
    const o = await octets(`2-${r}.bin`);
    return quarts(r, 2, raffiner(r, await grossier(r, 1), BITS[1], 2, { o, i: 0 }));
  }))[q];
  return garder(`${n}-${r}-${q}`, async () => {
    const [parents, o] = await Promise.all([cubes(r, q, n - 1), octets(`${n}-${r}-${q}.bin`)]);
    return raffiner(r, parents, BITS[n - 1], n, { o, i: 0 });
  });
}

onmessage = async ({ data: d }) => {
  if (d.meta) { ({ meta, terrain, arbres } = d); return; }
  if (d.nom) { const [oui, non] = attentes.get(d.nom); attentes.delete(d.nom); return d.brut ? oui(d.brut) : non(new Error(d.nom)); }
  const { r, q, n } = d;
  try {
    const { p, c, h } = await cubes(r, q, n), m = c.length, s = new Uint16Array(m * 4), b = BITS[n];
    if (m !== arbres.regions[r].n[q][n]) throw new Error(`arbres ${n}-${r}-${q} : nombre inattendu`);
    // centre de chaque cube en pas de 2,5 cm depuis le coin de la région, puis classe et hauteur (pas de 20 cm)
    for (let k = 0; k < m; k++) {
      s[k * 4] = (2 * p[k * 3] + 1) << b; s[k * 4 + 1] = (2 * p[k * 3 + 1] + 1) << b; s[k * 4 + 2] = (2 * p[k * 3 + 2] + 1) << b;
      s[k * 4 + 3] = c[k] + 3 | h[k] << 8;
    }
    postMessage({ r, q, n, s }, [s.buffer]);
  } catch (e) { postMessage({ r, q, n, erreur: String(e) }); }
};
