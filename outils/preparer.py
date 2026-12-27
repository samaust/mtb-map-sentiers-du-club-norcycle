#!/usr/bin/env python3
"""Prépare les tuiles Lidar LAZ pour la page 3D.

Usage : python outils/preparer.py TUILE.laz [TUILE.laz ...] --sortie docs/donnees

Produit, à partir des vrais points seulement :
  meta.json       emprise, quantification, liste des blocs, provenance
  terrain.bin     altitudes du sol (uint16, cm au-dessus de alt_min), 65535 = pas de mesure
  ombrage.png     R = relief ombré à 1 m, V = distance au bord de l'eau, B = sol interpolé
  intensite.png   intensité du retour au sol, lissée, à 2 m
  nature.png      distance au bord des sentiers (R), des routes (V) et des pistes de ski (B), à 1 m
  points/*.bin    points au-dessus du sol, avec leur classe, par bloc et niveau de détail
  sentiers.json   chemins OpenStreetMap et sentiers de fatbike posés sur le sol Lidar
  barrieres.json  barrières posées sur le sol Lidar
  parcours.json   axes des sentiers à parcourir pendant la balade à vélo
"""
import argparse
import json
import shutil
from pathlib import Path

import laspy
import numpy as np
from PIL import Image
from pyproj import CRS, Transformer
from scipy import ndimage
from scipy.spatial import cKDTree

BRUIT = (7, 18)
SOL, BATIMENT, EAU, ROUTE, SENTIER, SKI = 2, 6, 9, 11, 64, 65
VEGETATION = (3, 4, 5)
SURFACE = (SOL, EAU, ROUTE, SENTIER, SKI)     # classes qui forment le terrain
ENTIERES = (BATIMENT,)       # classes gardées sans échantillonnage, dès le premier niveau de détail
VIDE = 65535
# Sentiers de marche : Sentier à Jo, puis Sentier du belvédère abandonné et son pont
EXCLUS = {793635172, 919968120, 919968121, 919968122}
BLOC = 500          # côté d'un bloc, en mètres (au plus 510, pour les index à 16 bits de la page)
PAS = 2             # pas du maillage du terrain, en mètres
HAUT_MIN = 0.6      # points non classés : plus bas, la surface du sol montre déjà le point
NIVEAUX = (0.15, 0.35, 0.50)  # part des points dans chaque niveau de détail
TROU_MAX = 25       # au-delà de cette distance d'un point au sol, le terrain est laissé vide


def lire_crs(entete, defaut):
    crs = entete.parse_crs()
    if crs is None:
        return CRS.from_epsg(defaut), False
    return (crs.sub_crs_list[0] if crs.is_compound else crs), True


def points_utiles(points):
    """Écarte le bruit et les points marqués à ignorer."""
    garde = ~np.isin(np.asarray(points.classification), BRUIT)
    return garde & ~np.asarray(points.withheld).astype(bool)


def combler(grille):
    """Comble les trous d'une grille par moyennes de plus en plus larges."""
    if not np.isnan(grille).any():
        return grille
    h, l = grille.shape
    if min(h, l) <= 2:
        return np.where(np.isnan(grille), np.nanmean(grille), grille)
    g = np.pad(grille, ((0, h % 2), (0, l % 2)), constant_values=np.nan)
    blocs = np.stack([g[0::2, 0::2], g[1::2, 0::2], g[0::2, 1::2], g[1::2, 1::2]])
    n = (~np.isnan(blocs)).sum(0)
    moyenne = np.where(n > 0, np.nansum(blocs, 0) / np.maximum(n, 1), np.nan)
    large = combler(moyenne)
    y, x = np.mgrid[0:h, 0:l]
    lisse = ndimage.map_coordinates(large, [(y - .5) / 2, (x - .5) / 2], order=1, mode="nearest")
    return np.where(np.isnan(grille), lisse, grille)


def ombrer(mnt):
    """Relief ombré multidirectionnel, pour que les sentiers ressortent de tous côtés."""
    dy, dx = np.gradient(mnt)
    norme = np.sqrt(dx**2 + dy**2 + 1)
    total = 0
    for azimut, poids in ((315, .5), (270, .2), (0, .2), (225, .1)):
        a, haut = np.radians(azimut), np.radians(40)
        # la ligne 0 est au nord : dy positif descend vers le sud
        lum = (-dx * np.sin(a) * np.cos(haut) + dy * np.cos(a) * np.cos(haut) + np.sin(haut)) / norme
        total = total + poids * np.clip(lum, 0, 1)
    # détail local : creux et bosses par rapport au voisinage de 10 m
    detail = np.clip((mnt - ndimage.gaussian_filter(mnt, 5)) / 1.2, -1, 1)
    return np.clip(total * 1.25 + detail * .22, 0, 1)


def echantillon(mnt, x, y):
    """Altitude du sol aux positions x, y (mètres depuis le coin nord-ouest)."""
    return ndimage.map_coordinates(mnt, [y - .5, x - .5], order=1, mode="nearest")


def lire_tuiles(fichiers, epsg_defaut, morceau):
    """Renvoie l'emprise, le système de coordonnées et un générateur de points utiles."""
    entetes, crs_ref, declare = [], None, True
    for f in fichiers:
        with laspy.open(f) as las:
            crs, ok = lire_crs(las.header, epsg_defaut)
            declare &= ok
            if crs_ref is not None and crs.to_epsg() != crs_ref.to_epsg():
                raise SystemExit(f"{f} : système de coordonnées différent ({crs.name})")
            crs_ref = crs
            entetes.append((las.header.mins, las.header.maxs, las.header.point_count))
    ouest, sud = np.floor(np.min([e[0][:2] for e in entetes], 0) + 1e-3)
    est, nord = np.ceil(np.max([e[1][:2] for e in entetes], 0) - 1e-3)
    # emprise arrondie au pas du maillage
    largeur = int(np.ceil((est - ouest) / PAS) * PAS)
    hauteur = int(np.ceil((nord - sud) / PAS) * PAS)
    nord = sud + hauteur

    def lire():
        for f in fichiers:
            with laspy.open(f) as las:
                for p in las.chunk_iterator(morceau):
                    p = p[points_utiles(p)]
                    yield (np.asarray(p.x) - ouest, nord - np.asarray(p.y), np.asarray(p.z),
                           np.asarray(p.classification), np.asarray(p.intensity))

    return (float(ouest), float(nord), largeur, hauteur), crs_ref, declare, sum(e[2] for e in entetes), lire


def faire_terrain(lire, largeur, hauteur):
    somme, nombre, eau, intensites = (np.zeros(largeur * hauteur) for _ in range(4))
    vues = {c: np.zeros(largeur * hauteur, bool) for c in (SENTIER, ROUTE, SKI)}
    classes = np.zeros(256, dtype=np.int64)
    for x, y, z, classe, intensite in lire():
        classes += np.bincount(classe, minlength=256)
        sol = np.isin(classe, SURFACE)
        i = np.clip(x[sol].astype(int), 0, largeur - 1) + largeur * np.clip(y[sol].astype(int), 0, hauteur - 1)
        somme += np.bincount(i, z[sol], largeur * hauteur)
        nombre += np.bincount(i, minlength=largeur * hauteur)
        eau += np.bincount(i, classe[sol] == EAU, largeur * hauteur)
        intensites += np.bincount(i, intensite[sol], largeur * hauteur)
        for c, vue in vues.items():
            vue[i[classe[sol] == c]] = True
    if not nombre.any():
        raise SystemExit("Aucun point au sol (classes 2, 9, 11, 64 ou 65) : terrain impossible à construire.")
    forme = (hauteur, largeur)
    mesure = (nombre > 0).reshape(forme)
    mnt = np.where(mesure, (somme / np.maximum(nombre, 1)).reshape(forme), np.nan)
    eau = (eau > nombre / 2).reshape(forme)
    distance, (py, px) = ndimage.distance_transform_edt(~mesure, return_indices=True)
    # l'eau calme renvoie peu de points : une cellule sans mesure prend la nature de la plus
    # proche mesurée, et un grand trou n'est comblé que sur l'eau, qui est plate
    eau = ndimage.median_filter(eau[py, px], 5)
    intensites = np.where(mesure, (intensites / np.maximum(nombre, 1)).reshape(forme), 0)
    return (combler(mnt), mesure, (distance > TROU_MAX) & ~eau, eau, classes, eclairer(intensites, mesure & ~eau),
            {c: v.reshape(forme) for c, v in vues.items()})


def eclairer(intensite, mesure):
    """Intensité du sol entre 0 et 1, lissée ; 0,5 loin de toute mesure."""
    if not mesure.any():
        return np.full(mesure.shape, .5)
    bas, haut = np.percentile(intensite[mesure], (2, 98))
    v = np.where(mesure, np.clip((intensite - bas) / max(haut - bas, 1), 0, 1), 0)
    poids = ndimage.gaussian_filter(mesure.astype(float), 1.2)
    return np.where(poids > .02, ndimage.gaussian_filter(v, 1.2) / np.maximum(poids, .02), .5)


def coder(distance):
    """Distance signée au bord (m, négative dedans) sur un octet : 24 niveaux par mètre, plus de 128 dedans."""
    return np.clip(128 - distance * 24, 0, 255).astype("u1")


def bord(masque):
    """Distance signée au bord d'un masque à 1 m."""
    if not masque.any():
        return np.full(masque.shape, 99.)
    if masque.all():
        return np.full(masque.shape, -99.)
    d = ndimage.distance_transform_edt(~masque) - ndimage.distance_transform_edt(masque)
    return ndimage.gaussian_filter(d, .8)


def bande(vue):
    """Zone continue faite des cellules où une classe a au moins un point."""
    plein = ndimage.binary_closing(np.pad(vue, 6), np.ones((3, 3)), iterations=3)[6:-6, 6:-6]
    return ndimage.binary_opening(plein)


def bord_axes(source, emprise, forme):
    """Distance signée au bord des sentiers, d'après leurs axes et leurs largeurs : plus net que les points à 1 m."""
    points, demi = [], []
    for a in json.loads(source.read_text())["axes"]:
        p = np.array(a["ligne"], float)
        s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(p, axis=0).T))])
        t = np.arange(0, s[-1] + .2, .2)
        points.append(np.stack([np.interp(t, s, p[:, 0]) - emprise[0], emprise[1] - np.interp(t, s, p[:, 1])], 1))
        demi.append(np.full(len(t), max(a["largeur"], 1.2) / 2))
    points, demi = np.concatenate(points), np.concatenate(demi)
    h, l = forme
    pres = np.zeros(forme, bool)
    dedans = (points[:, 0] >= 0) & (points[:, 0] < l) & (points[:, 1] >= 0) & (points[:, 1] < h)
    pres[points[dedans, 1].astype(int), points[dedans, 0].astype(int)] = True
    y, x = np.nonzero(ndimage.binary_dilation(pres, np.ones((3, 3)), iterations=7))
    d, i = cKDTree(points).query(np.stack([x + .5, y + .5], 1), k=12)
    sortie = np.full(forme, 99.)
    sortie[y, x] = (d - demi[i]).min(1)
    return sortie


def ecrire_points(lire, mnt, meta, dossier, budget):
    """Garde environ `budget` points hors de la surface, choisis au hasard, en blocs et en niveaux.

    Les bâtiments sont gardés en entier."""
    hauteur, largeur = mnt.shape
    alea = np.random.default_rng(29)
    colonnes = int(np.ceil(largeur / BLOC))
    alt = meta["alt_min"]
    morceaux = []
    for x, y, z, classe, intensite in lire():
        g = ~np.isin(classe, SURFACE)
        x, y, z, intensite, classe = x[g], y[g], z[g], intensite[g], classe[g]
        h = z - echantillon(mnt, x, y)
        g = (h >= HAUT_MIN) | np.isin(classe, VEGETATION + ENTIERES)
        x, y, z, intensite, classe, h = x[g], y[g], z[g], intensite[g], classe[g], h[g]
        x = np.clip(x, 0, largeur - 1e-3)
        y = np.clip(y, 0, hauteur - 1e-3)
        bx, by = (x // BLOC).astype(int), (y // BLOC).astype(int)
        t = np.empty(len(x), [("b", "u4"), ("x", "<u2"), ("y", "<u2"), ("z", "<u2"),
                              ("h", "u1"), ("i", "<u2"), ("c", "u1")])
        t["b"] = bx + colonnes * by
        t["x"] = (x - bx * BLOC) * 100          # centimètres dans le bloc
        t["y"] = (y - by * BLOC) * 100
        t["z"] = np.clip((z - alt) * 100, 0, 65535)
        t["h"] = np.clip(np.round(h * 5), 0, 255)   # pas de 20 cm
        t["i"] = intensite
        t["c"] = np.where(classe <= BATIMENT, classe, 1)
        morceaux.append(t)
    t = np.concatenate(morceaux)
    hors_sol = len(t)
    entiere = np.isin(t["c"], ENTIERES)
    if hors_sol > budget:
        part = max(0, budget - entiere.sum()) / max(1, (~entiere).sum())
        garde = entiere | (alea.random(hors_sol) < part)
        t, entiere = t[garde], entiere[garde]
    bas, haut = np.percentile(t["i"], (2, 98)) if len(t) else (0, 1)
    intensite = np.clip((t["i"] - bas) / max(haut - bas, 1) * 255, 0, 255).astype("u1")
    ordre = np.lexsort((np.where(entiere, -1, alea.random(len(t))), t["b"]))
    t, intensite = t[ordre], intensite[ordre]
    dossier.mkdir(parents=True)
    blocs = []
    ids, debuts, comptes = np.unique(t["b"], return_index=True, return_counts=True)
    for b, d, n in zip(ids, debuts, comptes):
        e = int(np.isin(t["c"][d:d + n], ENTIERES).sum())
        bornes = np.round(np.cumsum((0,) + NIVEAUX) * (n - e)).astype(int) + e
        bornes[0] = 0
        niveaux = []
        for k in range(len(NIVEAUX)):
            s = slice(d + bornes[k], d + bornes[k + 1])
            p = t[s]
            (dossier / f"{b}-{k}.bin").write_bytes(b"".join((
                np.stack([p["x"], p["y"], p["z"]], 1).tobytes(),
                np.stack([p["h"], intensite[s]], 1).tobytes(), p["c"].tobytes())))
            niveaux.append(len(p))
        z = t["z"][d:d + n]
        blocs.append({"id": int(b), "x": int(b % colonnes) * BLOC, "y": int(b // colonnes) * BLOC,
                      "z": [int(z.min()), int(z.max())], "n": niveaux})
    return blocs, hors_sol


def denivele(z, seuil=2.0):
    """Montée cumulée, sans compter les bosses plus petites que le seuil."""
    montee, bas, haut, monte = 0.0, z[0], z[0], False
    for v in z[1:]:
        if monte:
            if v > haut:
                haut = v
            elif haut - v >= seuil:
                montee, bas, monte = montee + haut - bas, v, False
        elif v < bas:
            bas = v
        elif v - bas >= seuil:
            haut, monte = v, True
    return montee + (haut - bas if monte else 0)


def rabouter(lignes, tolerance=1.0):
    """Joint bout à bout les tronçons qui se touchent."""
    lignes = [list(l) for l in lignes]
    k = 0
    while k < len(lignes):
        a = lignes[k]
        for j in range(k + 1, len(lignes)):
            b = lignes[j]
            pres = lambda p, q: np.hypot(p[0] - q[0], p[1] - q[1]) < tolerance
            if pres(a[-1], b[0]):
                a = a + b[1:]
            elif pres(a[-1], b[-1]):
                a = a + b[-2::-1]
            elif pres(a[0], b[-1]):
                a = b + a[1:]
            elif pres(a[0], b[0]):
                a = b[:0:-1] + a
            else:
                continue
            lignes[k] = a
            del lignes[j]
            break
        else:
            k += 1
    return sorted(lignes, key=len, reverse=True)


def orienter(ligne, sens):
    """Retourne la ligne au besoin pour qu'elle suive le sens permis (y va vers le sud)."""
    x, y = np.array(ligne)[:, :2].T
    if sens == "horaire":
        ok = np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y) > 0
    else:
        est, sud = {"nord-ouest": (-1, -1), "nord-est": (1, -1), "sud-ouest": (-1, 1), "sud-est": (1, 1),
                    "nord": (0, -1), "sud": (0, 1), "ouest": (-1, 0), "est": (1, 0)}[sens]
        ok = (x[-1] - x[0]) * est + (y[-1] - y[0]) * sud > 0
    return ligne if ok else ligne[::-1]


def poser_sentiers(source_osm, source_fatbike, source_gps, source_sens, crs, emprise, mnt, vide):
    """Projette les chemins, les découpe à l'emprise et les pose sur le sol.

    Les tracés GPS remplacent ceux du même nom et du même usage, et ajoutent les sentiers absents."""
    ouest, nord, largeur, hauteur = emprise
    vers = Transformer.from_crs(4326, crs, always_xy=True)

    def poser(lonlat):
        """Renvoie les morceaux [x, y, altitude] d'une ligne qui sont dans l'emprise."""
        x, y = vers.transform(*zip(*lonlat))
        x, y = np.array(x) - ouest, nord - np.array(y)
        cumul = np.concatenate([[0], np.cumsum(np.hypot(np.diff(x), np.diff(y)))])
        s = np.unique(np.concatenate([cumul, np.arange(0, cumul[-1], 4)]))
        x, y = np.interp(s, cumul, x), np.interp(s, cumul, y)
        dedans = (x >= 0) & (x < largeur) & (y >= 0) & (y < hauteur)
        dedans[dedans] = ~vide[y[dedans].astype(int), x[dedans].astype(int)]
        suites = np.split(np.arange(len(s)), np.flatnonzero(np.diff(dedans.astype(int))) + 1)
        return [np.round(np.stack([x[i], y[i], echantillon(mnt, x[i], y[i])], 1), 2).tolist()
                for i in suites if len(i) > 1 and dedans[i[0]]]

    groupes = {}
    for e in json.loads(source_osm.read_text())["elements"]:
        if e["id"] in EXCLUS:
            continue
        t = e["tags"]
        route = t["highway"] in ("unclassified", "service")
        genre = ("route" if route else "sentier" if "name" in t
                 else "secondaire" if t["highway"] == "track" else "autre")
        niveau = t.get("mtb:scale:imba")
        cle = (genre, t["name"], niveau) if genre == "sentier" else (genre, None, None)
        g = groupes.setdefault(cle, {"genre": genre, "nom": cle[1], "niveau": niveau and int(niveau), "lignes": []})
        if genre == "sentier":
            g["usage"] = "vtt"
        g["lignes"] += poser([(p["lon"], p["lat"]) for p in e["geometry"]])
    sortie = list(groupes.values())
    for g in sortie:
        if g["genre"] == "sentier":
            g["lignes"] = rabouter(g["lignes"])

    if source_fatbike:
        for e in json.loads(source_fatbike.read_text())["sentiers"]:
            g = {"genre": "sentier", "nom": e["nom"], "niveau": e["niveau"], "usage": "fatbike", "ete": e["ete"],
                 "lignes": [m for l in e["lignes"] for m in poser(l)]}
            sortie.append(g)
            if "nom_ete" in e:      # sentier d'été absent d'OpenStreetMap
                sortie.append({**g, "nom": e["nom_ete"], "usage": "vtt"})

    if source_gps:
        gps = json.loads(source_gps.read_text())
        sortie = [g for g in sortie if not (g.get("usage") == "vtt" and g["nom"] in gps["retires"])]
        connus = {(g["nom"], g["usage"]): g for g in sortie if g["genre"] == "sentier"}
        for e in gps["sentiers"]:
            g = connus.get((e["nom"], e["usage"]))
            if g is None:
                g = {"genre": "sentier", "nom": e["nom"], "niveau": None, "usage": e["usage"]}
                sortie.append(g)
            g["niveau"] = e.get("niveau", g["niveau"])
            g["lignes"] = [m for l in e["lignes"] for m in poser(l)]
        chemins = [m for l in gps.get("chemins", []) for m in poser(l)]
        g = next((g for g in sortie if g["genre"] == "secondaire"), None)
        if g is None:
            g = {"genre": "secondaire", "nom": None, "niveau": None, "lignes": []}
            sortie.append(g)
        g["lignes"] += chemins

    if source_sens:
        sens = {(e["nom"], e["usage"]): e["sens"] for e in json.loads(source_sens.read_text())["sentiers"]}
        for g in sortie:
            s = sens.pop((g["nom"], g.get("usage")), None)
            if s:
                g["sens_unique"] = True
                g["lignes"] = [orienter(l, s) for l in g["lignes"]]
        if sens:
            print("Sens unique sans sentier correspondant :", ", ".join(n for n, _ in sens))

    sortie = [g for g in sortie if g["lignes"]]
    for g in sortie:
        longueurs = [np.hypot(*np.diff(np.array(l)[:, :2], axis=0).T).sum() for l in g["lignes"]]
        g["longueur"] = round(float(sum(longueurs)))
        g["montee"] = round(sum(denivele([p[2] for p in l]) for l in g["lignes"]))
        g["descente"] = round(sum(denivele([p[2] for p in l[::-1]]) for l in g["lignes"]))
    return sorted(sortie, key=lambda g: (g["genre"], g["nom"] or ""))


def poser_parcours(source_axes, source_sens, sentiers, emprise, court=40):
    """Parcours de la balade à vélo : axes des sentiers peints sur le sol, bout à bout, dans le sens permis.

    Positions en décimètres depuis le coin nord-ouest. Les bouts de moins de `court` mètres sont écartés."""
    ouest, nord = emprise[:2]
    usages = {g["nom"]: g["usage"] for g in sentiers if g["genre"] == "sentier"}
    sens = {(e["nom"], e["usage"]): e["sens"] for e in json.loads(source_sens.read_text())["sentiers"]} if source_sens else {}
    suites = []
    for a in json.loads(source_axes.read_text())["axes"]:
        nom, ligne = a.get("nom"), [[p[0] - ouest, nord - p[1]] for p in a["ligne"]]
        if nom not in usages:
            continue
        if suites and suites[-1][0] == nom and np.hypot(*np.subtract(suites[-1][1][-1], ligne[0])) < 3:
            suites[-1][1].extend(ligne)
        else:
            suites.append((nom, ligne))
    sortie = []
    for nom, ligne in suites:
        p = np.array(ligne)
        p = p[np.r_[True, np.hypot(*np.diff(p, axis=0).T) > .05]]
        longueur = np.hypot(*np.diff(p, axis=0).T).sum()
        if longueur < court:
            continue
        g = {"nom": nom, "usage": usages[nom], "longueur": round(float(longueur))}
        if (nom, usages[nom]) in sens:
            g["sens_unique"] = True
            p = np.array(orienter(p.tolist(), sens[nom, usages[nom]]))
        sortie.append({**g, "ligne": np.round(p * 10).astype(int).ravel().tolist()})
    for nom in {g["nom"] for g in sortie}:
        parties = [g for g in sortie if g["nom"] == nom]
        for i, g in enumerate(parties):
            if len(parties) > 1:
                g["partie"] = [i + 1, len(parties)]
    return sortie


def poser_barrieres(source, crs, emprise, mnt, vide):
    """Place les barrières sur le sol : [x, y, altitude]. Celles hors du secteur sont écartées."""
    ouest, nord, largeur, hauteur = emprise
    vers = Transformer.from_crs(4326, crs, always_xy=True)
    sortie = []
    for b in json.loads(source.read_text())["barrieres"]:
        e, n = vers.transform(b["lon"], b["lat"])
        x, y = e - ouest, nord - n
        if 0 <= x < largeur and 0 <= y < hauteur and not vide[int(y), int(x)]:
            z = echantillon(mnt, np.array([x]), np.array([y]))[0]
            sortie.append({"lieu": b["lieu"], "position": [round(float(v), 2) for v in (x, y, z)]})
    return sortie


def main(args=None):
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("laz", nargs="+", type=Path)
    a.add_argument("--sortie", type=Path, default=Path("docs/donnees"))
    a.add_argument("--osm", type=Path, default=Path(__file__).parent.parent / "sources/chemins-osm.json")
    a.add_argument("--fatbike", type=Path, default=Path(__file__).parent.parent / "sources/sentiers-fatbike.json")
    a.add_argument("--gps", type=Path, default=Path(__file__).parent.parent / "sources/sentiers-gps.json")
    a.add_argument("--sens", type=Path, default=Path(__file__).parent.parent / "sources/sens-uniques.json")
    a.add_argument("--barrieres", type=Path, default=Path(__file__).parent.parent / "sources/barrieres.json")
    a.add_argument("--axes", type=Path, default=Path(__file__).parent.parent / "sources/axes-sentiers.json")
    a.add_argument("--points", type=int, default=6_000_000, help="nombre maximal de points gardés")
    a.add_argument("--epsg", type=int, default=2948, help="utilisé si le fichier LAZ ne déclare rien")
    a = a.parse_args(args)

    fichiers = sorted(a.laz)
    emprise, crs, declare, total, lire = lire_tuiles(fichiers, a.epsg, 2_000_000)
    ouest, nord, largeur, hauteur = emprise
    print(f"{len(fichiers)} tuile(s), {total:,} points, {largeur} x {hauteur} m, {crs.name}"
          + ("" if declare else " (supposé, absent des fichiers)"))
    mnt, mesure, vide, eau, classes, intensite, vues = faire_terrain(lire, largeur, hauteur)
    print("Points par classe :", {i: int(n) for i, n in enumerate(classes) if n})
    print(f"Sol mesuré sur {mesure.mean():.0%} des cellules de 1 m, vide sur {vide.mean():.1%}")

    points = a.sortie / "points"
    shutil.rmtree(points, ignore_errors=True)
    a.sortie.mkdir(parents=True, exist_ok=True)
    alt_min = float(np.floor(mnt[~vide].min()) - 5)

    # sommets du maillage aux coins des cellules : moyenne des quatre cellules voisines
    coins = np.pad(mnt, 1, mode="edge")
    coins = (coins[:-1, :-1] + coins[1:, :-1] + coins[:-1, 1:] + coins[1:, 1:]) / 4
    trous = np.pad(vide, 1, mode="edge")
    trous = trous[:-1, :-1] | trous[1:, :-1] | trous[:-1, 1:] | trous[1:, 1:]
    z = np.where(trous, VIDE, np.clip(np.round((coins - alt_min) * 100), 0, VIDE - 1)).astype("<u2")
    (a.sortie / "terrain.bin").write_bytes(z[::PAS, ::PAS].tobytes())
    Image.fromarray(np.dstack([(ombrer(mnt) * 255).astype("u1"), coder(bord(eau)),
                               (~mesure).astype("u1") * 255])).save(a.sortie / "ombrage.png")
    Image.fromarray((intensite * 255).astype("u1")).reduce(2).save(a.sortie / "intensite.png")
    # sans sentier classé dans les tuiles, pas de sentier sur la surface
    axes = a.axes and a.axes.exists() and vues[SENTIER].any()
    sentier = bord_axes(a.axes, emprise, mnt.shape) if axes else bord(vues[SENTIER])
    Image.fromarray(np.dstack([coder(sentier), coder(bord(bande(vues[ROUTE]))), coder(bord(bande(vues[SKI])))])
                    ).save(a.sortie / "nature.png")

    meta = {"ouest": ouest, "nord": nord, "largeur": largeur, "hauteur": hauteur, "pas": PAS, "bloc": BLOC,
            "alt_min": alt_min, "alt": [round(float(v), 2) for v in (mnt[~vide].min(), mnt[~vide].max())],
            "epsg": crs.to_epsg(), "crs": crs.name, "crs_declare": declare,
            "tuiles": [f.stem for f in fichiers], "points_source": int(total),
            "classes": {int(c): int(classes[c]) for c in np.flatnonzero(classes)}}
    meta["blocs"], meta["points_hors_sol"] = ecrire_points(lire, mnt, meta, points, a.points)
    meta["points_gardes"] = sum(sum(b["n"]) for b in meta["blocs"])
    sentiers = poser_sentiers(a.osm, a.fatbike, a.gps, a.sens, crs, emprise, mnt, vide)
    (a.sortie / "sentiers.json").write_text(json.dumps(sentiers, ensure_ascii=False, separators=(",", ":")))
    parcours = poser_parcours(a.axes, a.sens, sentiers, emprise) if a.axes and a.axes.exists() else []
    (a.sortie / "parcours.json").write_text(json.dumps(parcours, ensure_ascii=False, separators=(",", ":")))
    (a.sortie / "barrieres.json").write_text(json.dumps(
        poser_barrieres(a.barrieres, crs, emprise, mnt, vide), ensure_ascii=False, separators=(",", ":")))
    (a.sortie / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, separators=(",", ":")))
    poids = sum(f.stat().st_size for f in a.sortie.rglob("*") if f.is_file())
    print(f"{meta['points_gardes']:,} points gardés sur {meta['points_hors_sol']:,} hors de la surface, {poids / 1e6:.0f} Mo dans {a.sortie}")


if __name__ == "__main__":
    main()
