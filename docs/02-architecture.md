# Architecture de l'extension

## Principe

```
dossier du workspace ──► Project
                          │
                          ├─ scanProject : fichiers test*.py / *_test.py, conftest.py, config pytest, venvs
                          ├─ PythonExtension + chooseInterpreter : venv de la racine, sinon sélection, sinon PATH
                          ├─ decideFramework : pytest / unittest / rien
                          │
                          ├─ pytest   : python -m pytest -p ptzc_pytest --collect-only -q   (depuis la racine)
                          ├─ unittest : python ptzc_unittest.py discover   (un processus par racine d'import)
                          │                     │
                          │              événements JSON, un par ligne, dans un fichier du stockage de l'extension
                          │                     ▼
                          ├─ buildPytestTree / buildUnittestTree ──► TestTree ──► TestItems (panneau Testing)
                          │
                          └─ run : planPytestRun / planUnittestRun ──► même helpers en mode run
                                   (processus simple, ou session debugpy pour Debug)
                                   ──► événements start / result ──► TestRun.passed / failed / …
```

`PythonTests` crée un `Project` par dossier du workspace, les découvre l'un après l'autre au
démarrage, et les redécouvre quand un fichier utile change, quand l'interpréteur change, quand un
réglage change. Le clic droit **Run Tests** de l'explorateur est celui de VS Code : il trouve les
éléments par leur URI et appelle le même profil.

## Organisation du code

| Fichier | Rôle | Dépend de `vscode` ? |
| --- | --- | --- |
| `python/ptzc_pytest.py` | plugin pytest : tests collectés, erreurs de collecte, résultat de chaque test, sélection | (Python) |
| `python/ptzc_unittest.py` | découverte et lancement unittest depuis une racine d'import | (Python) |
| `src/core/protocol.ts` | types des événements écrits par les deux helpers | non |
| `src/core/jsonLines.ts` | lecture d'un flux JSON-lines coupé n'importe où | non |
| `src/core/projectScan.ts` | parcours du dossier, sections pytest, fichiers qui ressemblent à unittest | non |
| `src/core/importRoots.ts` | racine d'import et nom de module d'un fichier de test | non |
| `src/core/framework.ts` | choix du framework d'un dossier | non |
| `src/core/testTree.ts` | arbre dossiers → fichiers → classes → tests, index pour les résultats | non |
| `src/core/runPlan.ts` | arguments pytest et noms unittest d'une sélection | non |
| `src/python/processRunner.ts` | lance un programme sans shell, tue l'arbre de processus à l'annulation | non |
| `src/python/reportFile.ts` | fichiers de rapport lus pendant que le helper écrit | non |
| `src/python/interpreter.ts` | venvs de la racine, choix de l'interpréteur | non |
| `src/python/helpers.ts` | commandes et environnement des helpers, découverte et lancement | non |
| `src/vscode/pythonExtension.ts` | interpréteur d'un dossier par l'API de `ms-python.python` | oui |
| `src/vscode/settings.ts` | réglage `framework`, `python.testing.*Enabled` | oui |
| `src/vscode/project.ts` | un dossier : découverte, éléments de test, lancement, résultats | oui |
| `src/vscode/debugLauncher.ts` | lancement sous debugpy, sortie et code de sortie par le protocole DAP | oui |
| `src/vscode/pythonTests.ts` | contrôleur, profils Run et Debug, observateurs, avertissements | oui |
| `src/extension.ts` | point d'entrée | oui |

## Choix

- **Aucun fichier dans les projets.** Les rapports et les sélections vont dans
  `globalStorage/thongvanalexis.python-tests-zero-config/reports/` et sont effacés après chaque processus.
  Ceux d'une session interrompue sont effacés au démarrage suivant (plus d'un jour). Les caches
  ordinaires des outils (`__pycache__`, `.pytest_cache`) restent, comme avec PyCharm.
- **Aucune option qui contredise le projet.** pytest lit sa configuration. Seules options ajoutées :
  `-p ptzc_pytest`, `--collect-only -q` pour la découverte, `--continue-on-collection-errors` pour
  les lancements. Variables ajoutées : `PYTHONPATH` (le dossier des helpers en tête),
  `PYTHONIOENCODING=utf-8`, `PY_COLORS=1` pour les lancements, et l'activation du venv (`VIRTUAL_ENV`,
  son dossier `Scripts` en tête du PATH).
- **Découverte unittest prudente.** Seuls les fichiers dont le texte contient une classe `TestCase`
  (ou une classe et un `import unittest`) sont importés. Un script nommé `*_test.py` qui appelle un
  serveur à l'import n'est jamais exécuté par la découverte.
- **Grands arbres.** Les 15 563 tests de GitPane : un fichier de rapport de 6,7 Mo lu une fois, des
  éléments réutilisés d'une découverte à l'autre, une pause tous les 500 éléments pour laisser
  l'hôte d'extensions respirer.
- **Une découverte à la fois au démarrage**, pour ne pas lancer quatre pytest en même temps. Une
  découverte demandée pendant qu'une autre tourne arrête celle-ci et repart.
- **Résultats non reçus.** Un test demandé qui ne rend aucun résultat est marqué « skipped » si le
  processus s'est terminé normalement (le projet l'a désélectionné), « errored » avec la fin de la
  sortie sinon.

## Tests

- `test/unit/` (vitest, `npm run check`) : tout ce qui ne dépend pas de `vscode`. Les helpers Python
  sont lancés pour de vrai sur les projets de `test/fixture/projects.ts`, écrits dans un dossier
  temporaire dont le chemin contient une espace. Vérifié avec Python 3.8, 3.10 et 3.14 (unittest),
  pytest 9.0 et 9.1.
- `test/integration/` (`npm run test:integration`) : un vrai VS Code sur un workspace de ces projets,
  avec les extensions Python copiées dans un profil jetable. La liste des vérifications est dans le
  README. Avec `PTZC_ACCEPTANCE_FOLDERS`, les vérifications d'acceptation sur de vrais projets,
  `git status` comparé avant et après.
