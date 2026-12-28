"""Prépare la photo aérienne posée sur le sol de la carte, dans docs/donnees/photo.

Source : orthomosaïque 2024 de l'inventaire écoforestier, 20 cm par pixel, © Gouvernement du
Québec, CC BY 4.0, lue dans le service Web (WMS) du ministère. Ce service découpe l'image
dans la même projection et le même rectangle que le relief : rien n'est à recaler.

  ensemble.webp   tout le secteur, 1 m par pixel
  C-R.webp        carré de 250 m à 20 cm par pixel ; C vers l'est, R vers le sud

À lancer après preparer.py, puis lancer versions.py :  python outils/photo.py
Les images reçues sont gardées dans photos-source ; une reprise ne redemande que celles qui manquent.
"""
import argparse
import io
import json
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image

RACINE = Path(__file__).parent.parent
SERVICE = "https://servicesmatriciels.mern.gouv.qc.ca/erdas-iws/ogc/wms/Imagerie_Aeroportee_Forestiere_Historique"
COUCHE = "Inventaire_Ecoforestier_2024_2024_Inv_Ecofor_20cm_RVB"
CARRE = 250        # m ; même valeur que COTE et le shader du sol dans docs/app.js ; doit diviser la largeur, la hauteur et les blocs du relief
PAR_METRE = 5      # pixels : la résolution de la source


def carres(meta, cote=CARRE):
    """(colonne, rangée, emprise ouest-sud-est-nord) de chaque carré, depuis le coin nord-ouest."""
    if meta["largeur"] % cote or meta["hauteur"] % cote or meta["bloc"] % cote:
        raise ValueError(f"Le secteur ne se découpe pas en carrés de {cote} m")
    for r in range(meta["hauteur"] // cote):
        for c in range(meta["largeur"] // cote):
            o, n = meta["ouest"] + c * cote, meta["nord"] - r * cote
            yield c, r, (o, n - cote, o + cote, n)


def demander(emprise, epsg, cote_px, essais=12):
    """Image RVB de l'emprise. Le service répond parfois par une erreur, au hasard : la même demande passe ensuite."""
    adresse = SERVICE + "?" + urllib.parse.urlencode({
        "service": "WMS", "version": "1.1.1", "request": "GetMap", "layers": COUCHE, "styles": "", "srs": f"EPSG:{epsg}",
        "bbox": ",".join(f"{v:.0f}" for v in emprise), "width": cote_px, "height": cote_px, "format": "image/png"})
    for essai in range(essais):
        try:
            with urllib.request.urlopen(adresse, timeout=60) as r:
                corps, genre = r.read(), r.headers.get_content_type()
            if genre.startswith("image/"):
                return Image.open(io.BytesIO(corps)).convert("RGB")
            erreur = corps.decode(errors="replace")[-200:]
        except OSError as e:
            erreur = str(e)
        time.sleep(1 + essai / 2)
    raise RuntimeError(f"Photo refusée pour {emprise} : {erreur}")


def main(args=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--sortie", type=Path, default=RACINE / "docs/donnees")
    p.add_argument("--source", type=Path, default=RACINE / "photos-source")
    p.add_argument("--qualite", type=int, default=80)
    a = p.parse_args(args)
    meta = json.loads((a.sortie / "meta.json").read_text(encoding="utf-8"))
    dossier = a.sortie / "photo"
    dossier.mkdir(exist_ok=True)
    a.source.mkdir(exist_ok=True)
    cote = CARRE * PAR_METRE

    def faire(carre):
        c, r, emprise = carre
        copie = a.source / f"{emprise[0]:.0f}-{emprise[3]:.0f}.png"
        if copie.exists():
            im = Image.open(copie).convert("RGB")
        else:
            im = demander(emprise, meta["epsg"], cote)
            im.save(copie)
        if min(im.convert("L").getextrema()) > 250:      # hors de la couverture, le service répond du blanc
            raise RuntimeError(f"Aucune photo pour {emprise}")
        im.save(dossier / f"{c}-{r}.webp", quality=a.qualite, method=6)
        return c, r, im.reduce(PAR_METRE)

    ensemble = Image.new("RGB", (meta["largeur"], meta["hauteur"]))
    with ThreadPoolExecutor(3) as f:                     # peu de demandes à la fois, par égard pour le service
        for c, r, im in f.map(faire, carres(meta)):
            ensemble.paste(im, (c * CARRE, r * CARRE))
    ensemble.save(dossier / "ensemble.webp", quality=a.qualite, method=6)
    poids = sum(f.stat().st_size for f in dossier.iterdir())
    print(f"{len(list(dossier.glob('*-*.webp')))} carrés, {poids / 1e6:.1f} Mo")


if __name__ == "__main__":
    main()
