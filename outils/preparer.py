#!/usr/bin/env python3
"""Prépare les tuiles Lidar LAZ pour la page 3D.

Usage : python outils/preparer.py TUILE.laz [TUILE.laz ...] --sortie docs/donnees

Produit, à partir des vrais points seulement :
  meta.json       emprise, quantification, liste des blocs, provenance
  terrain.bin     altitudes du sol (uint16, cm au-dessus de alt_min), 65535 = pas de mesure
  ombrage.png     R = relief ombré à 1 m, V = eau, B = sol interpolé
  points/*.bin    points au-dessus du sol, de route, de sentier et de piste de ski, avec leur classe, par bloc et niveau de détail
  sentiers.json   chemins OpenStreetMap et sentiers de fatbike posés sur le sol Lidar
  barrieres.json  barrières posées sur le sol Lidar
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

BRUIT = (7, 18)
SOL, BATIMENT, EAU, ROUTE, SENTIER, SKI = 2, 6, 9, 11, 64, 65
VEGETATION = (3, 4, 5)
SURFACE = (SOL, EAU, ROUTE, SENTIER, SKI)     # classes qui forment le terrain
ENTIERES = (BATIMENT, ROUTE, SENTIER, SKI)    # classes gardées sans échantillonnage, dès le premier niveau de détail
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
    somme, nombre, eau = (np.zeros(largeur * hauteur) for _ in range(3))
    classes = np.zeros(256, dtype=np.int64)
    for x, y, z, classe, _ in lire():
        classes += np.bincount(classe, minlength=256)
        sol = np.isin(classe, SURFACE)
        i = np.clip(x[sol].astype(int), 0, largeur - 1) + largeur * np.clip(y[sol].astype(int), 0, hauteur - 1)
        somme += np.bincount(i, z[sol], largeur * hauteur)
        nombre += np.bincount(i, minlength=largeur * hauteur)
        eau += np.bincount(i, classe[sol] == EAU, largeur * hauteur)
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
    return combler(mnt), mesure, (distance > TROU_MAX) & ~eau, eau, classes


def ecrire_points(lire, mnt, meta, dossier, budget):
    """Garde environ `budget` points hors de la surface, choisis au hasard, en blocs et en niveaux.

    Bâtiments, routes, sentiers et pistes de ski sont gardés en entier."""
    hauteur, largeur = mnt.shape
    alea = np.random.default_rng(29)
    colonnes = int(np.ceil(largeur / BLOC))
    alt = meta["alt_min"]
    morceaux = []
    for x, y, z, classe, intensite in lire():
        g = (classe != SOL) & (classe != EAU)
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
        t["c"] = np.where(classe <= SKI, classe, 1)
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
    a.add_argument("--points", type=int, default=6_000_000, help="nombre maximal de points gardés")
    a.add_argument("--epsg", type=int, default=2948, help="utilisé si le fichier LAZ ne déclare rien")
    a = a.parse_args(args)

    fichiers = sorted(a.laz)
    emprise, crs, declare, total, lire = lire_tuiles(fichiers, a.epsg, 2_000_000)
    ouest, nord, largeur, hauteur = emprise
    print(f"{len(fichiers)} tuile(s), {total:,} points, {largeur} x {hauteur} m, {crs.name}"
          + ("" if declare else " (supposé, absent des fichiers)"))
    mnt, mesure, vide, eau, classes = faire_terrain(lire, largeur, hauteur)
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
    Image.fromarray(np.dstack([(ombrer(mnt) * 255).astype("u1"), eau.astype("u1") * 255,
                               (~mesure).astype("u1") * 255])).save(a.sortie / "ombrage.png")

    meta = {"ouest": ouest, "nord": nord, "largeur": largeur, "hauteur": hauteur, "pas": PAS, "bloc": BLOC,
            "alt_min": alt_min, "alt": [round(float(v), 2) for v in (mnt[~vide].min(), mnt[~vide].max())],
            "epsg": crs.to_epsg(), "crs": crs.name, "crs_declare": declare,
            "tuiles": [f.stem for f in fichiers], "points_source": int(total),
            "classes": {int(c): int(classes[c]) for c in np.flatnonzero(classes)}}
    meta["blocs"], meta["points_hors_sol"] = ecrire_points(lire, mnt, meta, points, a.points)
    meta["points_gardes"] = sum(sum(b["n"]) for b in meta["blocs"])
    (a.sortie / "sentiers.json").write_text(json.dumps(
        poser_sentiers(a.osm, a.fatbike, a.gps, a.sens, crs, emprise, mnt, vide), ensure_ascii=False, separators=(",", ":")))
    (a.sortie / "barrieres.json").write_text(json.dumps(
        poser_barrieres(a.barrieres, crs, emprise, mnt, vide), ensure_ascii=False, separators=(",", ":")))
    (a.sortie / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, separators=(",", ":")))
    poids = sum(f.stat().st_size for f in a.sortie.rglob("*") if f.is_file())
    print(f"{meta['points_gardes']:,} points gardés sur {meta['points_hors_sol']:,} hors de la surface, {poids / 1e6:.0f} Mo dans {a.sortie}")


if __name__ == "__main__":
    main()
