"""Essais sur un petit relief artificiel. Rien d'artificiel n'est publié."""
import json

import laspy
import numpy as np
import pytest
from PIL import Image
from pyproj import CRS

import preparer
import versions


def ecrire(chemin, x, y, z, classe, epsg=2948):
    e = laspy.LasHeader(point_format=6, version="1.4")
    e.scales, e.offsets = [.01] * 3, [x.min() // 1, y.min() // 1, 0]
    if epsg:
        e.add_crs(CRS.from_epsg(epsg))
    las = laspy.LasData(e)
    las.x, las.y, las.z, las.classification = x, y, z, classe
    las.intensity = np.arange(len(x)) % 1000
    las.write(chemin)


@pytest.fixture
def donnees(tmp_path):
    r = np.random.default_rng(1)
    x0, y0 = 382000, 5574000
    x, y = r.uniform(0, 500, 400_000), r.uniform(0, 500, 400_000)
    z = 50 + x * .1 + y * .05                       # plan incliné : monte vers l'est et le nord
    c = np.full(len(x), 2, "u1")
    arbre = r.random(len(x)) < .3
    z[arbre] += 10
    c[arbre] = 5
    z[:50], c[:50] = 900, 7                         # bruit
    autres = np.flatnonzero((c == 2) & (np.hypot(x - 250, y - 250) >= 60))[:400]   # hors du trou, au sol, sauf le bâtiment
    c[autres] = np.repeat([64, 11, 65, 6], 100)
    z[autres[300:]] += 4
    garde = ~((c == 2) & (np.hypot(x - 250, y - 250) < 60))   # grand trou sans sol
    ecrire(tmp_path / "a.laz", x[garde] + x0, y[garde] + y0, z[garde], c[garde])
    osm = tmp_path / "osm.json"
    from pyproj import Transformer
    v = Transformer.from_crs(2948, 4326, always_xy=True)
    pts = [dict(zip(("lon", "lat"), v.transform(x0 + a, y0 + 50))) for a in (-100, 100, 400)]
    osm.write_text(json.dumps({"elements": [{"id": 1, "geometry": pts, "tags":
        {"highway": "path", "name": "Essai", "mtb:scale:imba": "2"}},
        {"id": 793635172, "geometry": pts, "tags": {"highway": "path", "name": "Sentier à Jo"}},
        *({"id": i, "geometry": pts, "tags": {"highway": "path", "name": n, "mtb:scale:imba": "1"}}
          for i, n in ((2, "Corrigé"), (3, "Fermé")))]}))
    fat = tmp_path / "fat.json"
    fat.write_text(json.dumps({"sentiers": [{"nom": "Neige", "nom_ete": "Roche", "niveau": 3, "ete": "oui",
        "lignes": [[(p["lon"], p["lat"]) for p in pts[1:]]]}]}))
    trace = [[v.transform(x0 + a, y0 + 150) for a in (100, 300)]]
    gps = tmp_path / "gps.json"
    gps.write_text(json.dumps({"retires": ["Fermé"], "chemins": trace, "sentiers": [
        {"nom": "Corrigé", "usage": "vtt", "lignes": trace}, {"nom": "Ajouté", "usage": "vtt", "niveau": 3, "lignes": trace}]}))
    sens = tmp_path / "sens.json"
    sens.write_text(json.dumps({"sentiers": [{"nom": "Ajouté", "usage": "vtt", "sens": "sud-ouest"}]}))
    bar = tmp_path / "bar.json"
    bar.write_text(json.dumps({"barrieres": [{"lieu": n, **p} for n, p in zip(("dehors", "dedans"), pts)]}))
    axes = tmp_path / "axes.json"
    axes.write_text(json.dumps({"axes": [{"largeur": 4, "ligne": [[x0 + 100, y0 + 200], [x0 + 300, y0 + 200]]}]}))
    preparer.main([str(tmp_path / "a.laz"), "--sortie", str(tmp_path / "s"), "--osm", str(osm),
                   "--fatbike", str(fat), "--gps", str(gps), "--sens", str(sens), "--barrieres", str(bar), "--axes", str(axes), "--points", "50000"])
    s = tmp_path / "s"
    return s, json.loads((s / "meta.json").read_text())


def test_terrain(donnees):
    s, m = donnees
    assert (m["largeur"], m["hauteur"], m["epsg"], m["crs_declare"]) == (500, 500, 2948, True)
    t = np.fromfile(s / "terrain.bin", "<u2").reshape(251, 251)
    assert t[125, 125] == preparer.VIDE              # le trou n'est pas inventé
    alt = t / 100 + m["alt_min"]
    # ligne 25 = 450 m au nord du bord sud, colonne 50 = 100 m à l'est
    assert alt[25, 50] == pytest.approx(50 + 10 + 22.5, abs=.15)


def test_points(donnees):
    s, m = donnees
    assert 48_000 < m["points_gardes"] < 52_000 < m["points_hors_sol"]
    b = next(b for b in m["blocs"] if b["x"] == 0 and b["y"] == 0)
    n = b["n"][2]
    brut = (s / "points" / f"{b['id']}-2.bin").read_bytes()
    assert len(brut) == n * 9
    p = np.frombuffer(brut[:n * 6], "<u2").reshape(-1, 3)
    x, y, z = p[:, 0] / 100, 500 - p[:, 1] / 100, p[:, 2] / 100 + m["alt_min"]
    # seulement les arbres : ni sol, ni bruit
    assert np.abs(z - (50 + x * .1 + y * .05 + 10)).max() < .05
    assert set(brut[n * 8:]) == {5}
    h = np.frombuffer(brut[n * 6:n * 8], "u1").reshape(-1, 2)[:, 0] / 5
    mesure = np.hypot(x - 250, y - 250) > 65        # hors du trou, où le sol est interpolé
    assert np.abs(h - 10)[mesure].max() < .5


def test_classes(donnees):
    """Les bâtiments sont tous dans le premier niveau de détail ; sentiers, routes et pistes de ski sont dans la surface."""
    s, m = donnees
    assert m["classes"]["64"] == m["classes"]["11"] == m["classes"]["65"] == m["classes"]["6"] == 100
    vus = {}
    for b in m["blocs"]:
        for k, n in enumerate(b["n"]):
            for c in (s / "points" / f"{b['id']}-{k}.bin").read_bytes()[n * 8:]:
                vus[k, c] = vus.get((k, c), 0) + 1
    assert vus[0, 6] == 100
    assert {c for _, c in vus} == {5, 6}


def test_surface(donnees):
    """La surface porte l'eau, les voies et l'intensité ; le sentier vient de son axe et de sa largeur."""
    s, _ = donnees
    n, o, i = (np.asarray(Image.open(s / f"{f}.png")) for f in ("nature", "ombrage", "intensite"))
    assert n.shape == o.shape == (500, 500, 3) and i.shape == (250, 250)
    # axe à 200 m au nord du bord sud, de 100 à 300 m, large de 4 m
    assert (n[298:302, 105:295, 0] > 128).all() and (n[[296, 303], 105:295, 0] < 128).all()
    assert (n[:, 310:, 0] < 128).all()
    assert (o[..., 1] < 128).all()                   # pas d'eau


def test_bord():
    m = np.zeros((40, 40), bool)
    m[10:30, 10:30] = True
    d = preparer.coder(preparer.bord(m))
    assert (d > 128)[m].all() and not (d > 128)[~m].any()
    assert (preparer.coder(preparer.bord(np.zeros_like(m))) == 0).all()
    vue = m & (np.indices(m.shape).sum(0) % 3 == 0)  # quelques cellules touchées seulement
    assert preparer.bande(vue)[13:27, 13:27].all() and not preparer.bande(vue)[:8].any()


def test_sentier(donnees):
    s, _ = donnees
    tous = {g["nom"]: g for g in json.loads((s / "sentiers.json").read_text())}
    assert {n: g["usage"] for n, g in tous.items() if n} == {"Essai": "vtt", "Neige": "fatbike", "Roche": "vtt",
                                                         "Corrigé": "vtt", "Ajouté": "vtt"}
    assert tous["Neige"]["longueur"] == pytest.approx(300, abs=2)
    g = tous["Essai"]
    assert (g["nom"], g["niveau"], g["genre"]) == ("Essai", 2, "sentier")
    assert g["longueur"] == pytest.approx(400, abs=5)     # découpé au bord ouest
    assert g["montee"] == pytest.approx(40, abs=1)
    assert g["descente"] == 0
    x, y, z = g["lignes"][0][-1]
    assert z == pytest.approx(50 + 40 + 2.5, abs=.3)


def test_traces_gps(donnees):
    """Un tracé GPS remplace la ligne du même nom sans perdre son niveau, ou ajoute le sentier."""
    s, _ = donnees
    tous = {g["nom"]: g for g in json.loads((s / "sentiers.json").read_text())}
    assert (tous[None]["genre"], tous[None]["longueur"]) == ("secondaire", 200)
    assert "Fermé" not in tous
    for nom, niveau in ("Corrigé", 1), ("Ajouté", 3):
        g = tous[nom]
        assert (g["niveau"], g["longueur"]) == (niveau, 200)
        # « Ajouté » est à sens unique vers l'ouest : son tracé est retourné
        assert g.get("sens_unique", False) == (nom == "Ajouté")
        assert g["lignes"][0][-1 if nom == "Ajouté" else 0][:2] == pytest.approx([100, 350], abs=.1)


def test_orienter():
    horaire = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 1]]     # y va vers le sud
    assert preparer.orienter(horaire, "horaire") == horaire
    assert preparer.orienter(horaire[::-1], "horaire") == horaire
    assert preparer.orienter([[0, 0], [5, 9]], "nord-ouest") == [[5, 9], [0, 0]]
    assert preparer.orienter([[0, 0], [5, 9]], "ouest") == [[5, 9], [0, 0]]


def test_parcours(tmp_path):
    ligne = lambda *x: [[1000 + v, 2000 - 10] for v in x]
    axes = tmp_path / "axes.json"
    axes.write_text(json.dumps({"axes": [{"nom": n, "largeur": 1.2, "ligne": l} for n, l in (
        ("A", ligne(0, 30)), ("A", ligne(31, 60)),       # se touchent : un seul parcours
        ("A", ligne(200, 260)), ("A", ligne(300, 310)),  # deuxième partie, puis un bout trop court
        ("B", ligne(0, 50)), ("Inconnu", ligne(0, 90)))]}))
    sens = tmp_path / "sens.json"
    sens.write_text(json.dumps({"sentiers": [{"nom": "B", "usage": "fatbike", "sens": "ouest"}]}))
    sentiers = [{"genre": "sentier", "nom": "A", "usage": "vtt"}, {"genre": "sentier", "nom": "B", "usage": "fatbike"}]
    a1, a2, b = preparer.poser_parcours(axes, sens, sentiers, (1000, 2000))
    assert (a1["nom"], a1["longueur"], a1["partie"], a2["partie"]) == ("A", 60, [1, 2], [2, 2])
    assert a1["ligne"] == [0, 100, 300, 100, 310, 100, 600, 100]     # décimètres
    assert b["sens_unique"] and b["ligne"] == [500, 100, 0, 100] and "partie" not in b


def test_barrieres(donnees):
    s, _ = donnees
    (b,) = json.loads((s / "barrieres.json").read_text())
    assert b["lieu"] == "dedans"
    assert b["position"] == pytest.approx([100, 450, 50 + 10 + 2.5], abs=.3)


def test_denivele_ignore_le_bruit():
    assert preparer.denivele([0, 1, 0, 1, 0]) == 0
    assert preparer.denivele([0, 10, 5, 8]) == 13


def test_rabouter():
    a, b, c = [[0, 0, 1], [5, 0, 2]], [[9, 0, 4], [5, 0, 2]], [[50, 0, 0], [60, 0, 0]]
    assert preparer.rabouter([a, c, b]) == [[[0, 0, 1], [5, 0, 2], [9, 0, 4]], c]


def test_grand_trou_sur_l_eau():
    x, y = (a.ravel() + .5 for a in np.meshgrid(np.arange(200.), np.arange(200.)))
    for classe, attendu in ((9, 0), (2, 1)):
        g = np.hypot(x - 100, y - 100) > 50
        n = int(g.sum())
        lire = lambda: [(x[g], y[g], np.full(n, 77.), np.full(n, classe), np.full(n, 100.))]
        mnt, _, vide, eau, *_ = preparer.faire_terrain(lire, 200, 200)
        assert vide[100, 100] == attendu and eau[100, 100] == 1 - attendu
        assert mnt[100, 100] == pytest.approx(77)


def test_versions_a_jour():
    """index.html porte l'empreinte des fichiers publiés ; sinon, lancer python outils/versions.py."""
    assert (versions.DOCS / "index.html").read_text(encoding="utf-8") == versions.inscrire()
