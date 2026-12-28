"""Inscrit dans docs/index.html l'empreinte des fichiers que la page charge.

GitHub Pages laisse les navigateurs garder chaque fichier dix minutes, sans qu'on puisse
régler ce délai. Au retour d'un visiteur, d'anciens fichiers peuvent donc se mêler aux
nouveaux. Avec son empreinte dans l'adresse, un fichier modifié est toujours redemandé,
et un fichier inchangé reste en mémoire.

À lancer après tout changement dans docs :  python outils/versions.py
"""
import hashlib
import json
import re
from pathlib import Path

DOCS = Path(__file__).parent.parent / "docs"
PAGE = ("style.css", "app.js", "balade.js", "decodeur.js", "carte-droits-fonciers.png")
DONNEES = ("meta.json", "terrain.bin", "ombrage.png", "nature.png", "intensite.png", "sentiers.json", "barrieres.json", "parcours.json", "velo.json", "arbres", "photo")


def empreinte(chemin):
    h = hashlib.sha256()
    for f in sorted(chemin.rglob("*")) if chemin.is_dir() else [chemin]:
        if f.is_file():
            h.update(f.name.encode() + f.read_bytes())
    return h.hexdigest()[:10]


def remplacer(motif, texte, html):
    html, n = re.subn(motif, lambda _: texte, html)
    if n != 1:
        raise ValueError(f"{motif} trouvé {n} fois dans index.html")
    return html


def inscrire(docs=DOCS):
    """Renvoie index.html avec les empreintes à jour."""
    html = (docs / "index.html").read_text(encoding="utf-8")
    for nom in PAGE:
        html = remplacer(rf'(?<="){re.escape(nom)}(\?v=\w*)?(?=")', f"{nom}?v={empreinte(docs / nom)}", html)
    donnees = json.dumps({nom: empreinte(docs / "donnees" / nom) for nom in DONNEES})
    html = remplacer(r'(?<=id="versions">)[^<]*', donnees, html)
    html = remplacer(r'data-version="\w*"', 'data-version=""', html)
    version = hashlib.sha256(html.encode()).hexdigest()[:10]
    return html.replace('data-version=""', f'data-version="{version}"')


if __name__ == "__main__":
    (DOCS / "index.html").write_text(inscrire(), encoding="utf-8", newline="\n")
