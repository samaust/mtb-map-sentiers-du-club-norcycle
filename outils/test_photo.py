"""Essais du découpage de la photo aérienne, sans réseau."""
import io
import json
import urllib.request
from email.message import Message

import pytest
from PIL import Image

import photo

META = {"ouest": 381000.0, "nord": 5576000.0, "largeur": 500, "hauteur": 500, "bloc": 500, "epsg": 2948}


def couleur(emprise):
    return (int(emprise[0] - 381000) // 2 + 20, int(5576000 - emprise[3]) // 2 + 20, 90)


@pytest.fixture
def sortie(tmp_path):
    (tmp_path / "donnees").mkdir()
    (tmp_path / "donnees/meta.json").write_text(json.dumps(META))
    return tmp_path


def lancer(sortie):
    photo.main(["--sortie", str(sortie / "donnees"), "--source", str(sortie / "source")])


def test_carres_au_bon_endroit(sortie, monkeypatch):
    monkeypatch.setattr(photo, "demander", lambda e, epsg, cote: Image.new("RGB", (cote, cote), couleur(e)))
    lancer(sortie)
    ensemble = Image.open(sortie / "donnees/photo/ensemble.webp").convert("RGB")
    assert ensemble.size == (500, 500)
    for c, r, emprise in photo.carres(META):
        attendu = couleur(emprise)
        for im, x, y in ((Image.open(sortie / f"donnees/photo/{c}-{r}.webp").convert("RGB"), 600, 600), (ensemble, c * 250 + 125, r * 250 + 125)):
            assert max(abs(a - b) for a, b in zip(im.getpixel((x, y)), attendu)) < 6
    # une reprise se sert des copies, sans rien redemander
    monkeypatch.setattr(photo, "demander", lambda *a: pytest.fail("déjà reçu"))
    lancer(sortie)


def test_hors_couverture(sortie, monkeypatch):
    monkeypatch.setattr(photo, "demander", lambda e, epsg, cote: Image.new("RGB", (cote, cote), "white"))
    with pytest.raises(RuntimeError, match="Aucune photo"):
        lancer(sortie)


def test_decoupage_impossible():
    with pytest.raises(ValueError):
        list(photo.carres(META | {"largeur": 600}))


def test_nouvel_essai_apres_une_erreur(monkeypatch):
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(image, "PNG")
    reponses = [("text/xml", b"<ServiceException>"), ("image/png", image.getvalue())]
    adresses = []

    class Reponse(io.BytesIO):
        def __init__(self, genre, corps):
            super().__init__(corps)
            self.headers = Message()
            self.headers["Content-Type"] = genre

    def ouvrir(adresse, timeout):
        adresses.append(adresse)
        return Reponse(*reponses.pop(0))
    monkeypatch.setattr(urllib.request, "urlopen", ouvrir)
    monkeypatch.setattr(photo.time, "sleep", lambda s: None)
    assert photo.demander((381000.0, 5575750.0, 381250.0, 5576000.0), 2948, 4).size == (4, 4)
    assert adresses[0] == adresses[1] and "bbox=381000%2C5575750%2C381250%2C5576000" in adresses[0]
