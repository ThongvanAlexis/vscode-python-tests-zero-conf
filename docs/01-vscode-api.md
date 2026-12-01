# Ce que VS Code et les extensions Python permettent

Constats faits le 2026-12-01 sur VS Code 1.148.0, Windows 10, avec `ms-python.python` 2026.10.0,
`ms-python.vscode-python-envs` 1.44.0 et `ms-python.debugpy` 2026.6.0. Une partie a été lue dans le
code installé (`%LOCALAPPDATA%\Programs\Microsoft VS Code\<commit>\resources\app\out\`), le reste
vérifié dans un vrai VS Code piloté par `npm run test:integration`.

## L'API Testing

- `vscode.tests.createTestController` puis `createRunProfile(…, TestRunProfileKind.Run, …)` suffisent
  pour avoir le panneau Testing, les boutons ▷ de la gouttière (il faut `uri` et `range` sur chaque
  élément) et les raccourcis `Ctrl+;`.
- Un `TestItem` a un `id` unique **parmi ses frères** seulement. L'extension utilise l'URI du dossier
  pour la racine, puis des ids stables (`folder:tests`, `file:tests/test_a.py`,
  `pytest:<node id>`, `test:<fichier>::<Classe>.<méthode>`) : VS Code garde les résultats d'une
  découverte à l'autre.
- `TestItem.error` affiche un nœud en rouge avec un message : c'est là que vont les fichiers qui ne
  s'importent pas. `run.errored(item, …)` marche aussi sur un tel nœud sans enfant.
- `TestRun.appendOutput` attend des fins de ligne `\r\n` : la sortie est convertie.
- `TestRun.token` est annulé par le bouton Stop de VS Code, en plus du jeton passé au gestionnaire.
- **Le contrôleur de l'extension Python s'appelle aussi « Python Tests »** : celui-ci s'appelle
  « Python Tests (zero config) », sinon les deux groupes se confondent quand un dossier est confié à
  l'extension Python.

## Clic droit → Run Tests dans l'explorateur : déjà fourni par VS Code

VS Code 1.148 ajoute lui-même **Run Tests**, **Debug Tests** et **Run Tests with Coverage** au menu
contextuel de l'explorateur (commandes `testing.run.uri`, `testing.debug.uri`,
`testing.coverage.uri`, groupe `6.5_testing`). Chaque entrée n'apparaît que si un contrôleur a un
profil du type correspondant. La commande parcourt les éléments de test depuis les racines et garde
ceux dont l'URI est le dossier ou le fichier cliqué, ou se trouve dessous. Sans test, elle affiche
« No tests found ». Elle passe ensuite par le service de test de VS Code : vue Test Results, bouton
Stop, même chemin qu'un clic dans le panneau Testing.

Une première version ajoutait sa propre entrée « Run Tests », affichée seulement sur les dossiers et
fichiers qui ont des tests (clé de contexte `resourcePath in …`). Elle marchait, mais le menu avait
alors **deux** « Run Tests ». Elle a été retirée : l'entrée de VS Code fait la même chose dès que
chaque élément porte l'URI de son dossier ou de son fichier, ce que fait l'extension (racine = le
dossier du workspace, puis dossiers, fichiers, classes, tests).

## L'interpréteur : l'API publique de l'extension Python

`extensions.getExtension('ms-python.python').exports.environments` (ce que décrit le paquet npm
`@vscode/python-extension`, recopié en quelques lignes dans `src/vscode/pythonExtension.ts`) :
`getActiveEnvironmentPath(uri)`, `resolveEnvironment(…)`, `onDidChangeActiveEnvironmentPath`. La base
`state.vscdb` n'est jamais lue.

Constats :

- **Pour un dossier que personne n'a configuré, la réponse est souvent l'interpréteur global**
  (`C:\Python314\python.exe` ici), même quand le dossier a son `.venv`. Dans un profil neuf, GitPane
  et my_linux_setip ont reçu le Python global (0 et 36 tests au lieu de 15 563 et 54), gem_website
  son `.venv-probe`. Dans le profil réel, seul gem_website a une sélection enregistrée (le chemin
  mort d'avant son déplacement). D'où la règle de l'extension : le venv à la racine du dossier
  d'abord, quel que soit son nom, puis la sélection de l'extension Python, puis `python` du PATH
  (README, « Quel interpréteur »).
- `updateActiveEnvironmentPath(chemin, uri)` accepte un chemin qui n'existe pas, et
  `getActiveEnvironmentPath` le renvoie ensuite tel quel : c'est ce qui reproduit un projet
  déplacé dans les tests d'intégration.
- `resolveEnvironment` d'un chemin mort ne répond pas toujours vite : il est borné à 10 s.

## Débogage : debugpy

Le profil Debug lance la même commande (`python -m pytest …` ou `ptzc_unittest.py run …`) par
`vscode.debug.startDebugging(dossier, { type: 'debugpy', request: 'launch', … }, { testRun })`.

- **`env` ne doit pas contenir deux écritures d'un même nom.** debugpy refuse
  `Found duplicate in "env": PATH` : l'extension debugpy écrit `PATH` à côté du `Path` de Windows.
  Seules les variables changées sont passées, sous le nom qu'elles ont déjà, et PATH est laissé à
  debugpy.
- La sortie du programme et son code de sortie se lisent avec un `DebugAdapterTracker` (événements
  DAP `output` et `exited`) : la sortie va dans Test Results comme pour Run.
- Le profil Debug n'existe que si `ms-python.debugpy` est installé, pour que VS Code ne propose pas un
  Debug qui ne peut pas marcher.

## pytest

- `--collect-only` avec un fichier qui ne s'importe pas : pytest appelle quand même
  `pytest_collection_finish` avec les autres tests, puis s'arrête avec le code 2
  (« Interrupted: 1 error during collection »). La découverte garde donc ces tests et l'erreur.
- **En exécution, le même fichier empêcherait tout test de tourner.** Les lancements ajoutent
  `--continue-on-collection-errors` : les autres tests tournent, le fichier cassé est signalé en
  erreur dans le run. C'est la seule option ajoutée à celles du projet, avec `-p ptzc_pytest` (et
  `--collect-only -q` pour la découverte).
- La sortie texte n'est jamais lue : GitPane y ajoute ses propres lignes (`Headless batch: …`). Le
  plugin `python/ptzc_pytest.py` écrit un JSON par ligne dans un fichier du stockage de l'extension.
  Sous pytest-xdist, seul le processus principal écrit : xdist lui renvoie les rapports de ses
  processus par les mêmes hooks.
- Windows limite une ligne de commande à 32 767 caractères : au-delà de 20 000, seuls les fichiers
  sont passés en arguments et le plugin garde les tests demandés (`PTZC_SELECTION`).
- `python -m pytest` (et non `pytest`) : la racine du projet est dans `sys.path`, comme avec
  `python -m pytest` lancé à la main depuis la racine.

## unittest

- Depuis Python 3.11, `unittest discover` n'entre plus dans un dossier sans `__init__.py`. Le runner
  `python/ptzc_unittest.py` ne s'en sert pas : l'extension trouve les fichiers elle-même et importe
  chacun par son nom depuis sa **racine d'import**, le premier dossier au-dessus du fichier qui n'a pas
  d'`__init__.py`, comme le mode `prepend` de pytest. `tests/func/__init__.py` donne ainsi le module
  `func.test_x` importé depuis `tests/`, et ses imports relatifs marchent.
- `TestLoader` range les méthodes d'une classe par ordre alphabétique.
- Un échec de `setUpClass` arrive comme un `_ErrorHolder` dont la description est
  `setUpClass (module.Classe)` : les tests de la classe sont marqués en erreur avec ce message.

## Le profil jetable des tests d'intégration

VS Code lit la liste des extensions d'un dossier `--extensions-dir` dans son `extensions.json`. Un
dossier d'extension copié à côté sans y figurer est **supprimé** au démarrage suivant (« Deleted
marked for removal extension from disk »). `runTest.ts` écrit donc lui-même ce fichier pour les trois
extensions Python copiées.
