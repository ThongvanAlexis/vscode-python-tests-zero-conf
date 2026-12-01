# Python Tests, zéro config, pour VS Code

Les tests Python de chaque dossier du workspace, dans le panneau **Testing** natif de VS Code, comme
dans PyCharm : on ouvre le workspace, les tests sont là, on les lance. Aucun réglage à écrire, et
l'extension n'écrit rien dans les projets (ni `.vscode/settings.json`, ni `conftest.py`, ni
`__init__.py`).

Pourquoi elle existe : l'extension Python de Microsoft ne cherche aucun test tant que
`python.testing.pytestEnabled` ou `unittestEnabled` n'est pas activé dans chaque dossier, et même
activée, sa découverte `unittest` ne voit pas un dossier `tests/` sans `__init__.py` (depuis
Python 3.11, `unittest discover` n'entre plus dans un tel dossier).

## Installer

Prérequis : VS Code 1.109 ou plus récent, Node.js et la commande `code` dans le PATH. L'extension
Python (`ms-python.python`) est conseillée mais pas obligatoire. Le Python Debugger
(`ms-python.debugpy`) est nécessaire pour **Debug**.

```powershell
cd C:\claude_checkouts\python-tests-zero-config
npm install            # une seule fois : récupère les outils de compilation
npm run install-local  # vérifie, compile, crée python-tests-zero-config.vsix et l'installe dans VS Code
```

Ensuite, dans VS Code : `Ctrl+Shift+P` puis **Developer: Reload Window**.

- **Mettre à jour** après une modification du code : relancer `npm run install-local`.
- **Désinstaller** : `code --uninstall-extension local.python-tests-zero-config`.

## Utiliser

Rien à faire : au démarrage, chaque dossier du workspace est examiné l'un après l'autre, et ses tests
apparaissent dans le panneau **Testing** (icône de fiole), sous un nœud au nom du dossier suivi du
framework (`pytest` ou `unittest`).

| Action | Où |
| --- | --- |
| Lancer un test, une classe, un fichier, un dossier, tout un projet | panneau Testing, bouton ▷ sur la ligne |
| Lancer un fichier ou un dossier de tests depuis l'explorateur | clic droit → **Run Tests** (entrée de VS Code) |
| Lancer le test ou la classe sous le curseur | bouton ▷ dans la gouttière, ou `Ctrl+;` puis `C` |
| Lancer les tests du fichier ouvert | `Ctrl+;` puis `F` |
| Déboguer (points d'arrêt) | les mêmes, avec **Debug Test** / clic droit → **Debug Tests** |
| Tout chercher de nouveau | bouton ↻ du panneau Testing, ou **Python Tests: Find Tests Again** |
| Voir ce que fait l'extension | **Python Tests: Show Log** |

- **Résultats** : un statut par test, et le message d'échec (traceback complet) posé sur la ligne qui
  a échoué. La sortie brute de pytest ou d'unittest est dans **Test Results**.
- **Mise à jour automatique** : un fichier de test, un `conftest.py`, un `__init__.py` ou la
  configuration pytest qui change, et le dossier est réexaminé 1,5 s plus tard. Pareil quand
  l'interpréteur du dossier change, ou quand un dossier est ajouté au workspace.
- **Fichier qui ne s'importe pas** : il reste dans l'arbre, en rouge, avec le message d'import. Il ne
  bloque pas les autres tests quand on lance tout le dossier.

### Quel framework

Pour chaque dossier :

1. `python.testing.pytestEnabled` ou `unittestEnabled` mis à `true` par l'utilisateur : l'extension
   **laisse ce dossier** à l'extension Python, pour ne pas avoir deux arbres.
2. **pytest** si le dossier le dit : section `[tool.pytest.ini_options]` ou `[tool.pytest]` dans
   `pyproject.toml`, `pytest.ini`, `.pytest.ini`, `[tool:pytest]` dans `setup.cfg`, `[pytest]` dans
   `tox.ini`, ou un `conftest.py`. pytest est lancé depuis la racine du dossier et lit sa propre
   configuration (`testpaths`, `addopts`, désélections, plugins). Si pytest n'est pas installé dans
   l'interpréteur, un message le dit (rien n'est installé à sa place).
3. Sinon **unittest**, si des fichiers `test*.py` ou `*_test.py` contiennent des classes `TestCase`.
   Pas besoin d'`__init__.py` : chaque dossier de tests est importé depuis lui-même, avec la racine du
   projet dans `sys.path` (comme un clic droit → Run dans PyCharm).
4. Sinon rien.

Un fichier nommé comme un test mais sans classe `TestCase` (un script) n'est **jamais importé** par la
découverte : un script qui ferait son travail à l'import ne tourne pas tout seul.

### Quel interpréteur

1. Le **venv à la racine du dossier**, quel que soit son nom (le dossier qui contient
   `pyvenv.cfg`). S'il y en a plusieurs : celui que l'extension Python a sélectionné s'il en fait
   partie, sinon `.venv`, sinon `venv`, sinon le premier par ordre alphabétique.
2. Sinon l'interpréteur que l'extension Python a sélectionné pour le dossier (global, conda, venv
   rangé ailleurs).
3. Sinon `python` du PATH.

Si l'interpréteur sélectionné dans l'extension Python **n'existe plus** (projet déplacé), un
avertissement nomme le chemin mort et celui utilisé à la place, avec un bouton **Select
Interpreter**.

Pourquoi le venv du dossier passe avant la sélection de l'extension Python : pour un dossier que
personne n'a configuré, cette extension répond avec l'interpréteur global, qui n'a pas les paquets du
projet (vérifié : 0 test pour GitPane au lieu de 15 563).

### Réglage

Un seul, pour forcer un dossier (rarement utile) :

| Réglage | Défaut | Rôle |
| --- | --- | --- |
| `pythonTestsZeroConfig.framework` | `auto` | `auto`, `pytest`, `unittest`, ou `off` pour laisser le dossier |

## Limites

- **Pas de couverture de code** (profil Coverage).
- **Autres frameworks** (nose2, doctest seuls) : non gérés.
- **Lancer tout un gros projet pytest** se fait dans un seul processus pytest, comme en ligne de
  commande. Les options du projet (`-n` de pytest-xdist dans `addopts`, par exemple) s'appliquent.
- La découverte pytest d'un gros projet prend le temps de `pytest --collect-only` (8 s pour les
  15 563 tests de GitPane), et elle est relancée à chaque enregistrement d'un fichier de test.
- **unittest** : une classe de tests importée d'un autre module apparaît sous le fichier qui
  l'importe, comme `unittest` la trouve.

## Développer

```powershell
npm run check             # vérification des types + tests unitaires (vitest, avec un vrai Python)
npm run test:integration  # un VS Code séparé sur un workspace de projets de test
npm run watch             # recompile à chaque modification
```

`F5` dans VS Code ouvre une seconde fenêtre avec l'extension chargée depuis les sources.

`npm run test:integration` construit dans `.vscode-test\fixture workspace\` cinq petits projets (un
pytest, un unittest sans `__init__.py`, un projet « déplacé », un dossier confié à l'extension Python,
un dossier sans test), ouvre le VS Code installé dessus avec un profil jetable dans lequel il copie
les extensions Python, Python Environments et Python Debugger, puis vérifie découverte, lancement,
débogage, menu de l'explorateur (clic droit envoyé par le protocole DevTools : la souris de la
machine ne bouge pas), mise à jour automatique et absence d'écriture dans les projets. Les captures
vont dans `.vscode-test\screenshots\`.

Les vérifications d'acceptation sur de vrais projets, ouverts tels quels (rien n'est écrit dans
le profil VS Code habituel) :

```powershell
$env:PTZC_ACCEPTANCE_FOLDERS = 'C:\checkouts3\gem_website;C:\checkouts3\factory;C:\claude_checkouts\my_linux_setip;C:\claude_checkouts\GitPane'
npm run test:integration
```

`$env:PTZC_ONLY = 'debug'` ne lance que les vérifications dont le nom contient ce texte.
`$env:PTZC_TEST_PYTHON` choisit le Python des tests (par défaut `python`, qui doit avoir pytest).

## Documentation

- `docs/01-vscode-api.md` : ce que VS Code et les extensions Python permettent, ce qui a été vérifié
- `docs/02-architecture.md` : organisation du code
