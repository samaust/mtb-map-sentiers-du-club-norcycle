# mtb-map-sentiers-du-club-norcycle

**[Voir la carte en ligne](https://samaust.github.io/mtb-map-sentiers-du-club-norcycle/)**

Carte 3D des sentiers du club Norcycle, à Sept-Îles, dans un navigateur. Le relief et les arbres viennent des données Lidar du gouvernement du Québec, les tracés viennent de traces GPS et d'OpenStreetMap.

## Refaire les données

Les tuiles LAZ (1 km sur 1 km) se téléchargent dans la version [lidar-v1](https://github.com/samaust/mtb-map-sentiers-du-club-norcycle/releases/tag/lidar-v1) du dépôt, ou à la source, sur la [carte Lidar du ministère](https://lidar-telechargement.portailcartographique.gouv.qc.ca/). Le secteur complet, 3 km sur 2 km, compte six tuiles :

| Tuile | Dates du relevé |
| --- | --- |
| 24_3815574F06_DC | 3 et 13 juillet 2024 |
| 24_3825574F06_DC | 3 et 13 juillet 2024 |
| 24_3835574F06_DC | 3 et 13 juillet 2024 |
| 24_3815575F06_DC | 13 juillet 2024 |
| 24_3825575F06_DC | 13 juillet 2024 |
| 24_3835575F06_DC | 13 juillet 2024 |

Ces dates viennent de l'heure GPS des points. L'en-tête des fichiers donne une autre date, le 14 janvier 2025 : c'est celle de leur création.

La carte part de ces tuiles reclassées avec les scripts de [pcd-classification](https://github.com/samaust/pcd-classification), qui séparent la végétation en trois hauteurs, les bâtiments, les routes, les sentiers et les pistes de ski. `preparer.py` accepte aussi les tuiles d'origine : la carte montre alors les points hors sol comme « non classés », sans niveaux de détail.

Placer les tuiles dans `tuiles-laz`, puis, avec Python 3 :

    pip install -r outils/requirements.txt
    python outils/preparer.py tuiles-laz/*.laz

Le résultat va dans `docs/donnees`, qui est déjà dans le dépôt : cette étape ne sert qu'à le refaire. Tous les points de végétation et de bâtiment sont gardés ; l'option `--points` ne limite que les points non classés (1 million par défaut).

La photo aérienne du sol se refait à part, une fois `docs/donnees/meta.json` en place :

    python outils/photo.py

Ce script lit l'orthomosaïque 2024 de l'inventaire écoforestier dans le [service Web du ministère](https://www.donneesquebec.ca/recherche/dataset/imagerie-orthorectifiee-du-quebec), carré par carré, et garde les originaux dans `photos-source` (environ 230 Mo, hors du dépôt).

Après tout changement dans `docs`, données comprises, lancer aussi :

    python outils/versions.py

Ce script inscrit dans `docs/index.html` l'empreinte de chaque fichier. Sans lui, un visiteur qui revient peut voir un mélange d'anciens et de nouveaux fichiers gardés par son navigateur.

## Voir la carte

    python -m http.server -d docs

Puis ouvrir http://localhost:8000. La page charge three.js depuis jsDelivr, il faut donc être en ligne. Le dossier `docs` est publié tel quel avec GitHub Pages.

## Ce que montre la carte

- **Le sol** est une surface au pas de 2 m, ombrée à 1 m, faite des points classés sol (2), eau (9), route (11), sentier (64) et piste de ski (65). Dans la couleur « Classes », celle du départ, les sentiers, les routes, les pistes de ski et l'eau y sont peints avec des bords nets, sur un sol nuancé par l'intensité du retour Lidar ; une case cache chacune des trois voies. Les petits trous sont interpolés, et la couleur « Sol mesuré ou interpolé » montre où. À plus de 25 m d'un point mesuré, la surface est laissée vide, sauf sur l'eau, prolongée à plat.
- **La photo aérienne** est une couleur du sol, au choix. Prise le 30 août 2024, à 20 cm par pixel, elle couvre tout le secteur, dans la même projection que le Lidar : les routes et les rives s'y superposent à un ou deux mètres près. La page charge une image d'ensemble à 1 m par pixel (1,4 Mo), puis des carrés de 250 m à pleine résolution là où la vue s'approche ; rien n'est téléchargé tant que cette couleur n'est pas choisie. Les arbres y sont à plat sur le sol et cachent la plupart des sentiers ; pendant la balade, le sentier est donc peint par-dessus. Les points peuvent prendre la même couleur : chacun reçoit celle de la photo juste au-dessus de lui, et le pied des arbres, que la photo ne voit pas, est assombri. Les couleurs de la photo, un peu voilées, sont ravivées à l'affichage. Pendant la balade, vus de trop près pour la photo, les arbres gardent les couleurs des classes.
- **Les points** montrent ce qui dépasse du sol, coloré par classe : bâtiment (6), végétation basse, moyenne et haute (3, 4, 5). Les points non classés (1) n'apparaissent qu'à plus de 60 cm du sol, et leur case est décochée au départ. Le bruit (classes 7 et 18) est écarté.
- **Les arbres** y sont tous : les 31,2 millions de points de végétation, arrondis à 5 cm, sans leur intensité. `outils/arbres.py` les range en cubes emboîtés (octree), de 3,2 m à 5 cm de côté, où chaque niveau ne fait que découper le précédent : environ 2 octets par point avec la classe, 66 Mo en tout dans `docs/donnees/arbres`. La page choisit pour chaque carré de 205 m le niveau dont les cubes font environ un pixel, et ne télécharge que ce niveau et les précédents. L'image reste ainsi proche de celle de tous les points : environ 2,5 Mo d'arbres pour la vue d'ensemble sur un ordinateur, 0,5 Mo sur un téléphone. `docs/decodeur.js` décode les cubes hors du fil d'affichage.
- **La fluidité** : vu de loin, le sol a environ six fois moins de triangles, mais les sentiers, les routes, les pistes de ski et l'eau y gardent toujours au moins un pixel de large. Pendant un mouvement, si l'appareil peine, la page dessine moins de points, puis une image moins fine ; tout revient à l'arrêt. « Quantité » fixe le nombre maximal de points d'arbres : 2, 5 ou 12 millions.
- **Le classement** vient de règles et de cartes, sans vérification sur le terrain. Un sentier visible dans le Lidar y est suivi à sa vraie place ; sinon, il suit le GPS. Sa largeur et son axe sont dans `sources/axes-sentiers.json`, tiré du `trails.geojson` de pcd-classification. Les routes suivent aussi le Lidar, avec une largeur mesurée. Les pistes de ski de fond ont été reconnues sur les plans du club Rapido (2019) ; celles qui servent aussi de chemin ou de sentier de vélo restent dans ces classes. Le sentier peint sur le sol peut donc s'écarter de quelques mètres de la ligne dessinée.
- **Les sentiers** sont posés sur le sol Lidar. Leur tracé vient de la médiane de plusieurs sorties GPS, et d'OpenStreetMap là où aucune sortie ne passe. Il peut s'écarter de quelques mètres du vrai sentier. Les noms des sentiers absents d'OpenStreetMap et les niveaux de difficulté d'été viennent de Trailforks et du panneau du club : vert pour facile, bleu pour intermédiaire, noir pour difficile. Longueur, montée et descente sont calculées sur ce tracé, sans compter les bosses de moins de 2 m.
- **Les flèches** montrent le sens des sentiers à sens unique : Le Sommet, Descente des Raquettes, Le Trait de scie et La ris-ou-bêche, et l'hiver Sommet, Blizzard et Oupelaï. Les sens sont dans `sources/sens-uniques.json`.
- **La balade à vélo** suit un sentier de derrière un cycliste. Le profil d'altitude sert de barre de lecture : pause, vitesse, sens inverse, position au clic. On la lance en haut du panneau ou à partir du profil d'un sentier ; elle commence alors au point choisi sur ce profil, qui reste marqué sur la carte. Elle suit l'axe peint sur le sol, pas la ligne dessinée, et part dans le sens permis sur les sentiers à sens unique. Les parcours (`docs/donnees/parcours.json`) viennent de `sources/axes-sentiers.json` ; un sentier dont l'axe est interrompu est offert en parties, et les bouts de moins de 40 m sont écartés. Les couleurs y sont plus naturelles, et les tracés, les noms et les barrières sont cachés. Pendant la balade, Ensemble, Dessus et Nord tournent autour du vélo et gardent le nord en haut ; les tracés reviennent quand on regarde de loin. Le vélo et le cycliste sont dans `docs/donnees/velo.json`.
- **Les routes et les chemins** viennent aussi d'OpenStreetMap et s'affichent séparément : routes (`unclassified`, `service`), chemins secondaires (`track` sans nom), autres chemins (le reste, sans nom).
- **Le fatbike** a ses propres sentiers, affichés ou cachés séparément. Ils suivent aussi les traces GPS, avec le même tracé que le sentier d'été quand les deux se confondent. Le reste a été relevé sur la carte d'hiver du club : Oupelaï et quelques courts raccords, où l'écart peut atteindre 15 m.
- **Les barrières** sont placées là où plusieurs traces GPS montrent un ralentissement pour les passer à pied. L'écart peut atteindre une dizaine de mètres. Celle du chemin du Lac-des-Rapides a été relevée par Samuel Austin sur une photo satellite. Les positions sont dans `sources/barrieres.json`.
- **La carte des droits fonciers** s'ouvre à part, avec le bouton du panneau : c'est l'image `docs/carte-droits-fonciers.png`, et non une couche de la vue 3D. Elle est sans portée légale et plusieurs limites y sont approximatives.

Les tracés sont dans `sources/chemins-osm.json`, avec la requête Overpass qui les a produits, et dans `sources/sentiers-fatbike.json`. Ceux de `sources/sentiers-gps.json` les remplacent ou les complètent. Le Sentier à Jo et le Sentier du belvédère abandonné, des sentiers de marche, sont exclus dans `outils/preparer.py`. Les noms et le découpage suivent le panneau du club affiché sur place. Le tracé « La Crève Yeux » d'OpenStreetMap n'y est pas : « La Crève-yeux » est la petite boucle à côté, et ce tracé est « Banquise (été) », le segment de Banquise qui reste ouvert l'été. Les bouts de chemin absents du panneau sont montrés comme chemins secondaires.

## Essais

    pip install pytest
    cd outils && python -m pytest

## Licences

- Lidar : © Gouvernement du Québec, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.fr). Données modifiées : reclassées, filtrées, arrondies et converties.
- Photo aérienne : [imagerie orthorectifiée](https://www.donneesquebec.ca/recherche/dataset/imagerie-orthorectifiee-du-quebec) de l'inventaire écoforestier 2024, © Gouvernement du Québec, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.fr). Images modifiées : découpées et recomprimées.
- Tracés : © contributeurs OpenStreetMap, [ODbL](https://opendatacommons.org/licenses/odbl/) ; Samuel Austin pour les données GPS des sentiers et des barrières.
- Carte des droits fonciers : MRNF, © Gouvernement du Québec ; rôle d'évaluation 2026 ; Ville de Sept-Îles, règlement 2022-528 et matrice graphique (Géocentralis) ; mêmes tracés que ci-dessus. Consulté le 26 décembre 2026.
- Code : Apache 2.0.
- Librairie chargée par la page : [three.js](https://threejs.org/) 0.180.0 et ses modules complémentaires, © three.js authors, [MIT](https://github.com/mrdoob/three.js/blob/r180/LICENSE).
- Vélo de la balade : [Mountain Bike (MTB) Low Poly](https://sketchfab.com/3d-models/mountain-bike-mtb-low-poly-853eacaf1a4f4f99816aa2dd54dd2ae5) de guillaumemariette156 ; cycliste : [Low-poly test dummy.](https://sketchfab.com/3d-models/low-poly-test-dummy-2f0d22a321d846eb80bf7497a527c5d2) de HipDaMaster. Tous deux [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.fr), modifiés : mis à l'échelle, pédales et rayons ajoutés, cycliste articulé, bras allongés, couleurs ajustées.
- Icône des barrières : « barrier » de [Maki](https://github.com/mapbox/maki) 8.2.0, par Mapbox, [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/deed.fr) (domaine public). Couleur modifiée.
- Polices chargées par la page : [Barlow et Barlow Semi Condensed](https://github.com/jpt/barlow), © The Barlow Project Authors, [SIL OFL 1.1](https://openfontlicense.org/).
