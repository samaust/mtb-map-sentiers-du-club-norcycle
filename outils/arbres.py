"""Range tous les points de végétation en octree compressé, pour la page 3D.

Appelé par preparer.py. Écrit donnees/arbres/ :
  arbres.json   nombre de cubes par colonne de 204,8 m et par niveau de détail
  0.bin, 1.bin  niveaux 0 et 1 (cubes de 3,2 m et 1,6 m) de tout le secteur
  2-R.bin       niveau 2 (0,8 m) de la région R, une colonne de 409,6 m
  N-R-Q.bin     niveaux 3 à 5 (0,4 m ; 0,2 m ; 0,05 m) du quart Q de la région R, une colonne de 204,8 m
  batiments.bin, non-classes.bin   les autres points, avec leur intensité

Chaque niveau remplace le précédent : seuls les bits « ce sous-cube contient un point » sont écrits,
donc aucun point n'est répété. Après l'occupation viennent les classes (3, 4, 5), notées comme écart
avec une classe prédite, puis tout est compressé (deflate). docs/decodeur.js fait le chemin inverse.
"""
import json
import os
import shutil
import zlib
from concurrent.futures import ThreadPoolExecutor

import numpy as np

FIN = .05                          # côté du plus petit cube, en mètres
BITS = (6, 5, 4, 3, 2, 0)          # niveau de détail → cubes de FIN * 2**bits
REGION, QUART = 13, 12             # colonnes de 409,6 m et de 204,8 m
VIDE = 65535
NON_CLASSE, VEGETATION, BATIMENT = 1, (3, 4, 5), 6
HAUT_MIN = 0.6                     # hauteur minimale des points non classés, en mètres


def etaler(v, n):
    r = np.zeros(len(v), np.int64)
    for b in range(n):
        r |= ((v >> b) & 1) << (3 * b)
    return r


def resserrer(k, n):
    r = np.zeros(len(k), np.int64)
    for b in range(n):
        r |= ((k >> (3 * b)) & 1) << b
    return r


def hauteur_sol(terrain, meta, x, z):
    """Même calcul que sol() dans la page : doit donner exactement le même résultat."""
    pas, col, ran = meta["pas"], meta["largeur"] // meta["pas"] + 1, meta["hauteur"] // meta["pas"] + 1
    u, v = x / pas, z / pas
    i, j = np.floor(u).astype(int), np.floor(v).astype(int)
    hors = (i >= col - 1) | (j >= ran - 1)
    i, j = np.minimum(i, col - 2), np.minimum(j, ran - 2)
    a, b, c, d = (terrain[J * col + I].astype(float) for I, J in ((i, j), (i + 1, j), (i, j + 1), (i + 1, j + 1)))
    p, q = u - i, v - j
    h = np.where(p + q < 1, a + (b - a) * p + (c - a) * q, d + (c - d) * (1 - p) + (b - d) * (1 - q)) / 100
    return np.where(hors | (np.maximum(np.maximum(a, b), np.maximum(c, d)) == VIDE), np.nan, h)


def prevoir(cubes, bits, terrain, meta):
    """Classe attendue (0, 1, 2 pour 3, 4, 5) d'après la hauteur du centre du cube au-dessus du sol."""
    x, y, z = ((resserrer(cubes >> d, 16) + .5) * (FIN * 2**bits) for d in range(3))
    h = z - hauteur_sol(terrain, meta, x, y)
    return np.where(h < 2, 0, np.where(h < 5, 1, 2)).astype(np.uint8)


def premiers(v):
    """Rang du premier élément de chaque suite de valeurs égales."""
    if not len(v):
        return np.zeros(0, int)
    return np.flatnonzero(np.r_[True, v[1:] != v[:-1]])


def tasser(octets):
    c = zlib.compressobj(9, zlib.DEFLATED, -15, 9)
    return c.compress(octets) + c.flush()


def occupation(cles, de, vers):
    """Octets d'occupation, niveau par niveau, pour passer des cubes 2**de aux cubes 2**vers."""
    sortie = []
    for b in range(de - 1, vers - 1, -1):
        u = cles >> 3 * b
        u = u[premiers(u)]
        sortie.append(np.bitwise_or.reduceat(1 << (u & 7), premiers(u >> 3)).astype(np.uint8).tobytes())
    return b"".join(sortie)


def cubes(cles, classes, bits):
    """Cubes occupés et leur classe : celle d'un point pris au hasard dans le cube, pour garder les proportions."""
    u = cles >> 3 * bits
    p = premiers(u)
    n = np.diff(np.r_[p, len(u)])
    v = u[p]
    choix = p + ((v * 2654435761 % 2**32) >> 7) % n
    return v, classes[choix]


def region(cles, classes, terrain, meta):
    """Nombre de cubes par quart et par niveau, et fichiers d'une région : {niveau: octets} jusqu'au niveau 2, puis {(niveau, quart): octets}."""
    niveaux = [cubes(cles, classes, b) for b in BITS]
    comptes, fichiers = [[0] * 6 for _ in range(4)], {}
    haut = REGION
    for n, b in enumerate(BITS):
        v, c = niveaux[n]
        quarts = v >> 3 * (QUART - b) & 7
        for q in range(4):
            comptes[q][n] = int((quarts == q).sum())
        if n < 4:
            pred = prevoir(v, b, terrain, meta)
        else:                      # cubes fins : la classe est presque toujours celle du cube parent
            pv, pc = niveaux[n - 1]
            pred = pc[np.searchsorted(pv, v >> 3 * (BITS[n - 1] - b))]
        ecart = ((c.astype(int) - pred) % 3).astype(np.uint8)
        if n < 3:
            fichiers[n] = occupation(cles, haut, b) + ecart.tobytes()
        else:
            for q in range(4):
                k = (cles >> 3 * QUART & 7) == q
                if k.any():
                    fichiers[n, q] = occupation(cles[k], haut, b) + ecart[quarts == q].tobytes()
        haut = b
    return comptes, fichiers


def autres(points, borne):
    """x, y, z en cm (trois plans d'octets chacun), puis intensité entre 0 et 255."""
    x, y, z, i = points
    o = np.lexsort((x, (y // 5).astype(int)))
    q = [np.round(v[o] * 100).astype("<u4").view("u1").reshape(-1, 4)[:, :3].T.tobytes() for v in (x, y, z)]
    t = np.clip((i[o] - borne[0]) / max(borne[1] - borne[0], 1) * 255, 0, 255).astype("u1")
    return tasser(b"".join(q) + t.tobytes())


def ecrire(lire, terrain, meta, sortie, budget):
    """Écrit tous les arbres, tous les bâtiments et au plus `budget` points non classés. Renvoie arbres.json.

    lire() donne des morceaux (x, y vers le sud, altitude, classe, intensité) ; terrain est le contenu de terrain.bin."""
    terrain = terrain.ravel()
    alea = np.random.default_rng(29)
    morceaux, restes = [], []
    for x, y, z, classe, intensite in lire():
        g = np.isin(classe, (NON_CLASSE, BATIMENT) + VEGETATION)
        x, y, z, classe, intensite = x[g], y[g], z[g] - meta["alt_min"], classe[g], intensite[g]
        x, y = np.clip(x, 0, meta["largeur"] - 1e-3), np.clip(y, 0, meta["hauteur"] - 1e-3)
        v = np.isin(classe, VEGETATION)
        a = [np.floor(t[v] / FIN).astype(np.int64) for t in (x, y, np.clip(z, 0, 204.7))]
        morceaux.append((etaler(a[0], 16) | etaler(a[1], 16) << 1 | etaler(a[2], 12) << 2,
                         (classe[v] - VEGETATION[0]).astype(np.uint8)))
        x, y, z, classe, intensite = (t[~v] for t in (x, y, z, classe, intensite))
        # non classés : plus bas, la surface du sol montre déjà le point
        g = (classe == BATIMENT) | (z - hauteur_sol(terrain, meta, x, y) >= HAUT_MIN)
        restes.append([t[g] for t in (x, y, z, intensite, classe)])
    cles, classes = (np.concatenate([m[k] for m in morceaux]) for k in (0, 1))
    reste = [np.concatenate([m[k] for m in restes]) for k in range(5)]
    del morceaux, restes
    o = np.argsort(cles, kind="stable")
    cles, classes = cles[o], classes[o]
    r = cles >> 3 * REGION
    p = premiers(r)
    ids, bornes = r[p], np.r_[p, len(r)]
    shutil.rmtree(sortie, ignore_errors=True)
    sortie.mkdir(parents=True)
    with ThreadPoolExecutor(os.cpu_count()) as ex:
        faits = ex.map(lambda k: region(cles[bornes[k]:bornes[k + 1]], classes[bornes[k]:bornes[k + 1]], terrain, meta), range(len(ids)))
        regions, base, travaux = [], (bytearray(), bytearray()), []
        for id_, (comptes, f) in zip(ids, faits):
            x, y = (int(resserrer(np.array([id_ >> d]), 3)[0]) for d in (0, 1))
            regions.append({"x": x, "y": y, "n": comptes, "d": [len(b) for b in base]})   # d : début dans 0.bin et 1.bin décompressés
            base[0].extend(f.pop(0))
            base[1].extend(f.pop(1))
            travaux += [(f"2-{len(regions) - 1}" if cle == 2 else f"{cle[0]}-{len(regions) - 1}-{cle[1]}", b) for cle, b in f.items()]
        travaux += [(str(n), bytes(b)) for n, b in enumerate(base)]
        for (nom, _), b in zip(travaux, ex.map(lambda t: tasser(t[1]), travaux)):
            (sortie / f"{nom}.bin").write_bytes(b)
    total = {"points": len(cles), "regions": regions}
    borne = np.percentile(reste[3], (2, 98)) if len(reste[3]) else (0, 1)
    for nom, code in ("batiments", BATIMENT), ("non-classes", NON_CLASSE):
        g = np.flatnonzero(reste[4] == code)
        if code == NON_CLASSE and len(g) > budget:
            g = np.sort(alea.choice(g, budget, replace=False))
        (sortie / f"{nom}.bin").write_bytes(autres([t[g] for t in reste[:4]], borne))
        total[nom] = {"n": len(g)}
    (sortie / "arbres.json").write_text(json.dumps(total, separators=(",", ":")))
    return total
